import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, screen, shell } from 'electron'
import os from 'node:os'
import path from 'node:path'
import { mkdirSync, statSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createBookmarkAccess, loadConfig, normalizeConfig, pruneBookmarks, saveConfig, saveConfigSync, type AppConfig, type SandboxAccessKind, type WindowState } from './config'
import { configureGitRuntime, resolveGitRuntime } from './git/exec'
import { openFileInApp, openRepoInApp, readWorkingFile, resolveFileTarget, writeWorkingFile } from './editor'
import { customApp, installedApps, isAppBundle, mergeApps, resolveApp } from './apps'
import { flattenRepos, isRepo, repoNode, scanFolder, type TreeNode } from './scan'
import { SourceWatcher } from './watch'
import { buildMenu } from './menu'
import { commandLogPath, logAction, openCommandLog } from './command-log'
import { createUpdater } from './updater'
import { BackgroundFetcher, type FetchReport } from './background'
import { canonicalRepoPath, registerRepoLockPaths, repoLockSnapshot, subscribeRepoLocks, withCloneActivity, withRepoLock } from './repo-lock'
import { commitDiff, compare, detectMoves, filePatch, listOnly, readImage, workingDiff } from './git/diff'
import { readHistory, commitDetails, commitRefs, searchHistory, readAuthors, fileHistory, assertHash, stashParts } from './git/history'
import { readStagedFile, writeStagedFile } from './git/index-file'
import { avatars } from './avatar'
import { readStatus } from './git/status'
import { DirtyCounter } from './git/dirty'
import * as ops from './git/ops'
import { readCommitIdentity, setCommitIdentity } from './git/identity'
import { applyHunk, parseHunk } from './git/hunks'
import { loadConflict, previewConflict, resetConflict, saveConflict, takeConflictSide } from './git/conflict'
import { parseConflictReset, parseConflictSave, parseConflictTake } from '../shared/conflict'
import { isAppKind } from '../shared/editors'
import { extensionDetails, extensionImage, extensionMetadata, installFromOpenVsx, installVsixFile, listExtensions, loadColorTheme, loadIconTheme, removeExtension, searchOpenVsx } from './extensions'

// Dev runs use the Electron binary, so the menu and userData need the product name set explicitly.
app.setName('BetterGit')
// A test run passes --user-data-dir so its config, logs and single-instance lock stay apart from the user's own BetterGit.
// Set after setName, which names the default userData folder, and before anything reads userData or logs.
const userDataDir = app.commandLine.getSwitchValue('user-data-dir')
if (userDataDir) {
  const dir = path.resolve(userDataDir)
  mkdirSync(dir, { recursive: true })
  app.setPath('userData', dir)
  app.setAppLogsPath(path.join(dir, 'logs'))
}

// One BetterGit per user: a second launch focuses the existing window instead of opening another.
if (!app.requestSingleInstanceLock()) app.exit(0)
app.on('second-instance', () => {
  if (!config) return
  if (!mainWindow) return createWindow()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

const configFile = () => path.join(app.getPath('userData'), 'config.json')
let config: AppConfig
const bookmarkAccess = typeof createBookmarkAccess === 'function'
  ? createBookmarkAccess((bookmark) => (app as { startAccessingSecurityScopedResource?: (data: string) => unknown }).startAccessingSecurityScopedResource?.(bookmark))
  : { activate: () => false, activateAll: () => {}, release: () => {}, releaseAll: () => {}, count: () => 0 }
const pendingFolderBookmarks = new Map<string, string>()

function realHomeDir(): string {
  try {
    return os.userInfo().homedir || os.homedir()
  } catch {
    return os.homedir()
  }
}

function syncGitRuntime() {
  if (typeof configureGitRuntime !== 'function' || typeof resolveGitRuntime !== 'function') return
  const base = resolveGitRuntime()
  const mas = Boolean((process as { mas?: boolean }).mas)
  if (!mas && !base) return configureGitRuntime(null)
  configureGitRuntime({
    bin: base?.bin ?? 'git',
    execPath: base?.execPath ?? '',
    ...(base?.templateDir ? { templateDir: base.templateDir } : {}),
    knownHostsFile: path.join(app.getPath('userData'), 'known_hosts'),
    ...(config?.sandboxAccess?.ssh?.path ? { sshDir: config.sandboxAccess.ssh.path } : {}),
    ...(config?.sandboxAccess?.gitconfig?.path ? { gitConfigGlobal: config.sandboxAccess.gitconfig.path } : {}),
  })
}
let fetcher: BackgroundFetcher | null = null
let mainWindow: BrowserWindow | null = null
const updater = createUpdater((state) => sendToRenderer('update:state', state))
const dirty = new DirtyCounter((repo, counts) => sendToRenderer('repos:dirty', { path: repo, ...counts }))
const watcher = new SourceWatcher((event) => {
  sendToRenderer('repos:changed', event)
  if (event.repos.length) dirty.invalidate(event.repos)
})

function sendToRenderer(channel: string, payload: unknown) {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, payload)
}

async function allRepoPaths(): Promise<string[]> {
  return flattenRepos({ kind: 'folder', path: '', name: '', children: await buildTree() })
    .map((repo) => repo.path)
    .filter((repoPath) => !config.hidden.includes(repoPath))
}

let fetchSchedule = ''

// Restarts the watcher whenever config changes. The background fetcher restarts only when its own settings change:
// sidebar writes such as collapsing a folder would otherwise push the next fetch back every time.
async function applyRuntime() {
  await watcher.watch(config.sources)
  const { backgroundFetch, fetchIntervalMinutes, idleThresholdSeconds } = config.settings
  const schedule = JSON.stringify([backgroundFetch, fetchIntervalMinutes, idleThresholdSeconds])
  if (fetcher && schedule === fetchSchedule) return
  fetchSchedule = schedule
  fetcher?.stop()
  fetcher = new BackgroundFetcher({
    enabled: backgroundFetch,
    intervalMinutes: fetchIntervalMinutes,
    idleThresholdSeconds,
    repos: allRepoPaths,
    onReport: (report: FetchReport) => {
      // Every fetched repo gets fresh ahead and behind counts in the sidebar, not only the open one.
      dirty.invalidate(report.fetched)
      sendToRenderer('fetch:report', report)
    },
  })
  fetcher.start()
}

// The native menu mirrors config (the Appearance radio), so it is rebuilt on every change.
function installMenu() {
  Menu.setApplicationMenu(buildMenu({
    send: (action) => sendToRenderer('menu:action', action),
    // A menu click has no caller to reject to, so a failed save goes to the renderer's error popup.
    setTheme: (theme) => persist({ ...config, settings: { ...config.settings, theme } }).catch((failure: unknown) =>
      sendToRenderer('app:error', { action: 'Changing the appearance', reason: failure instanceof Error ? failure.message : String(failure) })),
    currentTheme: () => config.settings.theme,
    checkForUpdates: () => void updater.check(true),
    mas: Boolean((process as { mas?: boolean }).mas),
    // Opens in the Mac's default viewer for .log files, Console, which follows new lines while commands run.
    showCommandLog: () => {
      const file = commandLogPath()
      if (!file) return sendToRenderer('app:error', { action: 'Opening the command log', reason: 'The command log could not be created.' })
      void shell.openPath(file).then((reason) => { if (reason) sendToRenderer('app:error', { action: 'Opening the command log', reason }) })
    },
  }))
}

async function persist(next: AppConfig) {
  config = next
  await saveConfig(configFile(), config)
  for (const window of BrowserWindow.getAllWindows()) window.webContents.setZoomFactor(config.settings.textZoom)
  nativeTheme.themeSource = config.settings.theme
  installMenu()
  await applyRuntime()
}

async function addSource(target: string, bookmark?: string): Promise<AppConfig> {
  const resolved = path.resolve(target)
  const nextSources = config.sources.includes(resolved) ? config.sources : [...config.sources, resolved]
  let nextBookmarks = config.bookmarks
  if (bookmark) {
    bookmarkAccess.activate(resolved, bookmark)
    nextBookmarks = { ...(config.bookmarks ?? {}), [resolved]: bookmark }
  }
  if (nextSources === config.sources && nextBookmarks === config.bookmarks) return config
  await persist({ ...config, sources: nextSources, ...(nextBookmarks ? { bookmarks: nextBookmarks } : {}) })
  return config
}

async function buildTree(): Promise<TreeNode[]> {
  const nodes: TreeNode[] = []
  for (const source of config.sources) {
    if (await isRepo(source)) {
      nodes.push(await repoNode(source))
      continue
    }
    const scanned = await scanFolder(source)
    nodes.push(scanned ?? { kind: 'folder', path: source, name: path.basename(source), children: [] })
  }
  registerRepoLockPaths(nodes.flatMap(flattenRepos).map((repo) => repo.path))
  return nodes
}

// Renderer requests carry paths; the main process checks them against the sidebar before running git.
function assertKnownRepo(repoPath: string) {
  const resolved = path.resolve(repoPath)
  const known = config.sources.some((source) => resolved === source || resolved.startsWith(source + path.sep))
  if (!known) throw new Error(`Not a repository in the sidebar: ${repoPath}`)
  return resolved
}

// An author filter from the renderer: plain names only. Anything else is dropped, so a bad argument cannot reach git.
function authorList(authors: unknown): string[] {
  return Array.isArray(authors) ? authors.filter((name): name is string => typeof name === 'string' && name !== '' && !/[\n<>]/.test(name)) : []
}

// Branches hidden in the renderer, by full ref. History only compares them with Git's own ref list, so a bad entry hides nothing.
function refList(refs: unknown): string[] {
  return Array.isArray(refs) ? refs.filter((ref): ref is string => typeof ref === 'string' && /^refs\/(heads|remotes)\//.test(ref)) : []
}

// The files a diff is limited to, from the renderer: one path or a list. Git reads each as a literal name after `--`, so
// only non-empty strings pass. Undefined when none do, which asks for the whole diff.
function fileList(paths: unknown): string[] | undefined {
  const list = (Array.isArray(paths) ? paths : [paths]).filter((item): item is string => typeof item === 'string' && item !== '')
  return list.length ? list : undefined
}

// One repo-relative file path from the renderer. Git reads it after `--`, so it never becomes an option.
function filePathArg(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.includes('\0') || path.isAbsolute(value)) throw new Error('Invalid file path.')
  return value
}

// Validate both the selected path and its destination before opening or locking a repo.
function assertKnownWriteRepo(repoPath: string): string {
  const resolved = assertKnownRepo(repoPath)
  const canonical = canonicalRepoPath(resolved)
  const trusted = config.sources.some((source) => {
    try {
      const root = canonicalRepoPath(source)
      return canonical === root || canonical.startsWith(root + path.sep)
    } catch {
      return false
    }
  })
  const marker = statSync(path.join(canonical, '.git'), { throwIfNoEntry: false })
  if (!trusted || !(marker?.isDirectory() || marker?.isFile())) {
    throw new Error(`Not a repository in the sidebar: ${repoPath}`)
  }
  return canonical
}

// Git writes to one repo collide on its index lock, so a write is refused while another one holds the repo.
function handleWrite(channel: string, handler: (...args: any[]) => unknown) {
  ipcMain.handle(channel, async (event, repoPath: string, ...args: unknown[]) => {
    const repo = assertKnownWriteRepo(repoPath)
    return logAction(channel, repo, () => withRepoLock(repo, channel, (canonical) => handler(event, canonical, ...args), path.resolve(repoPath)))
  })
}

const appIcons = new Map<string, Promise<string | null>>()

const extensionsDir = () => path.join(app.getPath('userData'), 'extensions')
// Loaded themes by kind and ref. Installs and removals clear it, since either can change what a ref points at.
const themes = new Map<string, Promise<unknown>>()
function loadTheme(kind: 'color' | 'icons', ref: unknown) {
  const key = `${kind}:${String(ref)}`
  if (!themes.has(key)) {
    const load = kind === 'color' ? loadColorTheme(extensionsDir(), ref) : loadIconTheme(extensionsDir(), ref)
    themes.set(key, load.catch((error) => { themes.delete(key); throw error }))
  }
  return themes.get(key)
}
const changingExtensions = <T>(change: Promise<T>) => change.finally(() => themes.clear())

function assertMainFrame(event: Electron.IpcMainInvokeEvent) {
  const window = mainWindow
  if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new Error('Extension data must be requested from the BetterGit main window.')
  }
}

function registerIpc() {
  ipcMain.handle('repo:locks', () => repoLockSnapshot())
  ipcMain.handle('update:state', () => updater.state())
  ipcMain.handle('update:check', () => updater.check(true))
  ipcMain.handle('update:download', () => updater.update())
  ipcMain.handle('update:install', () => updater.install())
  ipcMain.handle('update:page', () => updater.openPage())
  const offLocks = subscribeRepoLocks((snapshot) => sendToRenderer('repo:locks', snapshot))
  app.once('will-quit', offLocks)
  ipcMain.handle('config:get', () => config)
  ipcMain.handle('config:update', async (_event, patch: Partial<AppConfig>) => {
    // Custom apps come only from the picker, so an update can drop entries but never add or edit one.
    const kept = patch.settings?.customApps
    const customApps = Array.isArray(kept)
      ? config.settings.customApps?.filter((entry) => kept.some((other) => other?.path === entry.path))
      : config.settings.customApps
    // Appearance merges too, so a one-field patch keeps the other saved fields. normalizeConfig validates each field.
    const appearance = { ...config.settings.appearance, ...(patch.settings?.appearance ?? {}) }
    // Security-scoped bookmarks are issued only by native open dialogs in main, never accepted from the renderer.
    const { bookmarks: _ignoredBookmarks, sandboxAccess: _ignoredSandbox, ...safePatch } = patch
    await persist(normalizeConfig({
      ...config,
      ...safePatch,
      bookmarks: config.bookmarks,
      sandboxAccess: config.sandboxAccess,
      settings: { ...config.settings, ...(patch.settings ?? {}), customApps, appearance },
    }))
    return config
  })
  ipcMain.handle('sandbox:pick', async (event, kind: unknown) => {
    if (kind !== 'ssh' && kind !== 'gitconfig') throw new Error('Unknown sandbox access kind.')
    const window = BrowserWindow.fromWebContents(event.sender)
    const home = realHomeDir()
    const picked = await dialog.showOpenDialog(window!, kind === 'ssh'
      ? {
          defaultPath: path.join(home, '.ssh'),
          properties: ['openDirectory', 'showHiddenFiles'],
          securityScopedBookmarks: true,
          message: 'Select your .ssh folder to let BetterGit read SSH config, known_hosts, and keys inside the App Sandbox.',
        }
      : {
          defaultPath: path.join(home, '.gitconfig'),
          properties: ['openFile', 'showHiddenFiles'],
          securityScopedBookmarks: true,
          message: 'Select your .gitconfig file to let BetterGit use your global Git configuration inside the App Sandbox.',
        })
    if (picked.canceled || !picked.filePaths[0]) return config
    const chosen = path.resolve(picked.filePaths[0])
    const bookmark = picked.bookmarks?.[0] ?? ''
    if (bookmark) bookmarkAccess.activate(`sandbox:${kind}`, bookmark)
    const nextSandbox = { ...(config.sandboxAccess ?? {}), [kind]: { path: chosen, bookmark } }
    await persist(normalizeConfig({ ...config, sandboxAccess: nextSandbox }))
    syncGitRuntime()
    return config
  })
  ipcMain.handle('sandbox:clear', async (_event, kind: unknown) => {
    if (kind !== 'ssh' && kind !== 'gitconfig') throw new Error('Unknown sandbox access kind.')
    bookmarkAccess.release(`sandbox:${kind}`)
    const nextSandbox = { ...(config.sandboxAccess ?? {}) }
    delete nextSandbox[kind as SandboxAccessKind]
    const { sandboxAccess: _dropped, ...rest } = config
    await persist(normalizeConfig({ ...rest, ...(nextSandbox.ssh || nextSandbox.gitconfig ? { sandboxAccess: nextSandbox } : {}) }))
    syncGitRuntime()
    return config
  })
  ipcMain.handle('sources:tree', async () => {
    const tree = await buildTree()
    // Hidden repos are counted too, so their count is ready when they are shown again.
    dirty.request(tree.flatMap(flattenRepos).map((repo) => repo.path))
    return tree
  })
  // Rejects when Git cannot read the repo, so a sidebar Refresh can name it.
  ipcMain.handle('repo:refresh', (_event, repoPath: string) => dirty.recount(assertKnownRepo(repoPath)))
  ipcMain.handle('folder:pick', async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(window!, { properties: ['openDirectory', 'createDirectory'], securityScopedBookmarks: true })
    if (picked.canceled || !picked.filePaths[0]) return null
    const chosen = picked.filePaths[0]
    const bookmark = picked.bookmarks?.[0]
    if (bookmark) {
      const resolved = path.resolve(chosen)
      bookmarkAccess.activate(resolved, bookmark)
      pendingFolderBookmarks.set(resolved, bookmark)
    }
    return chosen
  })
  ipcMain.handle('fetch:now', () => fetcher?.runOnce() ?? null)
  ipcMain.handle('sources:pick', async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(window!, { properties: ['openDirectory', 'multiSelections'], securityScopedBookmarks: true })
    if (!picked.canceled) {
      for (let i = 0; i < picked.filePaths.length; i++) await addSource(picked.filePaths[i], picked.bookmarks?.[i])
    }
    return config
  })
  ipcMain.handle('sources:add', async (_event, paths: string[]) => {
    for (const folder of paths) await addSource(folder)
    return config
  })
  ipcMain.handle('sources:remove', async (_event, sourcePath: string) => {
    // Removing from the sidebar never touches files on disk.
    const nextSources = config.sources.filter((source) => source !== sourcePath)
    const nextBookmarks = pruneBookmarks(config.bookmarks, nextSources, config.lastCloneDirectory)
    for (const oldKey of Object.keys(config.bookmarks ?? {})) {
      if (!nextBookmarks?.[oldKey]) bookmarkAccess.release(oldKey)
    }
    const { bookmarks: _dropped, ...rest } = config
    await persist({ ...rest, sources: nextSources, ...(nextBookmarks ? { bookmarks: nextBookmarks } : {}) })
    return config
  })
  ipcMain.handle('repo:status', async (_event, repoPath: string) => readStatus(assertKnownRepo(repoPath)))
  ipcMain.handle('repo:history', (_event, repoPath: string, skip: number, limit: number, authors?: unknown, hidden?: unknown, focus?: unknown, base?: unknown) =>
    readHistory(assertKnownRepo(repoPath), skip, limit, authorList(authors), refList(hidden), refList([focus])[0], refList([base])[0]))
  ipcMain.handle('repo:authors', (_event, repoPath: string) => readAuthors(assertKnownRepo(repoPath)))
  // The picture is decoded and re-encoded here, so only an image that macOS can read ever reaches the renderer.
  const avatarFor = avatars((data) => {
    const image = nativeImage.createFromBuffer(data)
    return image.isEmpty() ? null : image.resize({ width: 64, height: 64, quality: 'best' }).toDataURL()
  })
  ipcMain.handle('avatar:get', (_event, email: unknown) => avatarFor(email))
  ipcMain.handle('repo:commit-refs', (_event, repoPath: string, hash: string) => commitRefs(assertKnownRepo(repoPath), hash))
  // The whitespace flag is strict: only a literal true turns it on, so a malformed IPC argument cannot change the diff.
  ipcMain.handle('repo:commit', async (_event, repoPath: string, hash: string, context: number, ignoreWhitespace?: boolean) => {
    const repo = assertKnownRepo(repoPath)
    assertHash(hash)
    // Read once, for both the diff and the details.
    const stash = await stashParts(repo, hash)
    const [files, details] = await Promise.all([commitDiff(repo, hash, context, ignoreWhitespace === true, undefined, stash), commitDetails(repo, hash, stash)])
    return { ...listOnly(files), details }
  })
  // One file of a commit, whole: a large commit's list comes without hunks, and a file's load when it is picked.
  ipcMain.handle('repo:commit-files', async (_event, repoPath: string, hash: string, context: number, ignoreWhitespace: unknown, paths: unknown) => {
    const only = fileList(paths)
    if (!only) throw new Error('Pick a file to load.')
    const files = await commitDiff(assertKnownRepo(repoPath), hash, context, ignoreWhitespace === true, only)
    return { files, moves: detectMoves(files) }
  })
  // With a path, its file whole; without one, every file, or a large diff's file list only.
  ipcMain.handle('repo:working', async (_event, repoPath: string, staged: boolean, context: number, path?: unknown, ignoreWhitespace?: boolean) => {
    const only = fileList(path)
    const files = await workingDiff(assertKnownRepo(repoPath), staged, context, only, ignoreWhitespace === true)
    return only ? { files, moves: detectMoves(files) } : listOnly(files)
  })
  // One side of a binary image diff. `at` is 'worktree', 'index' or a commit ref, which resolves here; a missing one, such as
  // a root commit's parent, shows no image.
  ipcMain.handle('repo:image', async (_event, repoPath: string, at: unknown, relPath: unknown) => {
    const repo = assertKnownRepo(repoPath)
    if (typeof at !== 'string' || typeof relPath !== 'string') throw new Error('Pick an image to show.')
    const resolved = at === 'worktree' || at === 'index' ? at : await ops.resolveCommit(repo, at).catch(() => null)
    return resolved ? readImage(repo, resolved, relPath) : null
  })
  handleWrite('repo:stage', (_event, repoPath: string, paths: string[]) => ops.stagePaths(repoPath, paths))
  handleWrite('repo:unstage', async (_event, repoPath: string, paths: string[]) => {
    const repo = repoPath
    const hasHead = (await readStatus(repo)).headHash !== null
    return ops.unstagePaths(repo, paths, hasHead)
  })
  ipcMain.handle('repo:identity', (_event, repoPath: string) => readCommitIdentity(assertKnownRepo(repoPath)))
  handleWrite('repo:identity-set', (_event, repoPath: string, name: unknown, email: unknown, scope: unknown) => setCommitIdentity(repoPath, name, email, scope))
  handleWrite('repo:commit-changes', (_event, repoPath: string, message: unknown, amend: unknown, noVerify: unknown, expectedHead: unknown) => {
    if (typeof message !== 'string') throw new Error('The commit message must be text.')
    return ops.commit(repoPath, message, amend === true, noVerify === true, expectedHead)
  })
  ipcMain.handle('repo:branches', async (_event, repoPath: string) => ops.readBranches(assertKnownRepo(repoPath)))
  handleWrite('repo:switch', (_event, repoPath: string, selection: ops.BranchSelection) => ops.switchBranch(repoPath, selection))
  handleWrite('repo:create-branch', (_event, repoPath: string, name: string, base: ops.BranchSelection) =>
    ops.createBranch(repoPath, name, base))
  // The branch menu. Each names its branch by the exact ref and commit the picker showed; main refuses stale ones.
  ipcMain.handle('repo:branch-unmerged', async (_event, repoPath: string, selection: ops.BranchSelection) => ops.branchUnmerged(assertKnownRepo(repoPath), selection))
  handleWrite('repo:delete-branch', (_event, repoPath: string, selection: ops.BranchSelection, force?: unknown) => ops.deleteBranch(repoPath, selection, force))
  handleWrite('repo:delete-remote-branch', (_event, repoPath: string, selection: ops.BranchSelection) => ops.deleteRemoteBranch(repoPath, selection))
  handleWrite('repo:rename-branch', (_event, repoPath: string, selection: ops.BranchSelection, name: string) =>
    ops.renameBranch(repoPath, selection, name))
  handleWrite('repo:set-upstream', (_event, repoPath: string, selection: ops.BranchSelection, upstream: ops.BranchSelection) =>
    ops.setUpstream(repoPath, selection, upstream))
  handleWrite('repo:unset-upstream', (_event, repoPath: string, selection: ops.BranchSelection) => ops.unsetUpstream(repoPath, selection))
  handleWrite('repo:fetch', async (_event, repoPath: string, mode?: ops.FetchMode) => {
    try {
      return await ops.fetchAll(repoPath, mode)
    } finally {
      // Linked worktrees can update refs outside watched sources; recount each display alias even after a partial fetch.
      dirty.invalidate(Object.entries(repoLockSnapshot().identities ?? {})
        .filter(([, canonical]) => canonical === repoPath).map(([display]) => display))
    }
  })
  handleWrite('repo:pull', (_event, repoPath: string, mode?: ops.PullMode) => ops.pull(repoPath, mode))
  handleWrite('repo:pull-from', (_event, repoPath: string, remote: string, branch: string) =>
    ops.pullFrom(repoPath, remote, branch))
  ipcMain.handle('repo:remotes', (_event, repoPath: string) => ops.readRemotes(assertKnownRepo(repoPath)))
  handleWrite('repo:reset-upstream', (_event, repoPath: string) => ops.resetToUpstream(repoPath))
  handleWrite('repo:checkout-detached', (_event, repoPath: string, hash: string) =>
    ops.checkoutDetached(repoPath, hash))
  handleWrite('repo:branch-from', (_event, repoPath: string, name: string, hash: string) =>
    ops.branchFromCommit(repoPath, name, hash))
  handleWrite('repo:tag-from', (_event, repoPath: string, name: string, hash: string) =>
    ops.tagFromCommit(repoPath, name, hash))
  handleWrite('repo:cherry-pick', (_event, repoPath: string, hash: string) => ops.cherryPick(repoPath, hash))
  handleWrite('repo:revert', (_event, repoPath: string, hash: string) => ops.revertCommit(repoPath, hash))
  // History and branch menus. Merge and rebase name the branch by the exact ref and commit shown; continue and abort
  // name the operation shown, and main refuses either when the repo has moved on.
  handleWrite('repo:merge-branch', (_event, repoPath: string, selection: ops.BranchSelection) => ops.mergeBranch(repoPath, selection))
  handleWrite('repo:rebase-branch', (_event, repoPath: string, selection: ops.BranchSelection) => ops.rebaseBranch(repoPath, selection))
  handleWrite('repo:continue-operation', (_event, repoPath: string, operation: unknown) => ops.continueOperation(repoPath, operation))
  handleWrite('repo:abort-operation', (_event, repoPath: string, operation: unknown) => ops.abortOperation(repoPath, operation))
  handleWrite('repo:amend-message', (_event, repoPath: string, message: string, expectedHash: string) =>
    ops.amendMessage(repoPath, message, expectedHash))
  ipcMain.handle('repo:merge-base', (_event, repoPath: string, a: string, b: string) =>
    ops.mergeBase(assertKnownRepo(repoPath), a, b))
  ipcMain.handle('repo:compare', async (_event, repoPath: string, from: string, to: string, ignoreWhitespace?: boolean, paths?: unknown) => {
    const repo = assertKnownRepo(repoPath)
    return compare(repo, await ops.resolveCommit(repo, from), await ops.resolveCommit(repo, to), ignoreWhitespace === true, fileList(paths))
  })
  ipcMain.handle('system:open-url', (_event, url: string) => {
    // Only web links leave the app; file:, javascript:, credentials and custom schemes stay closed.
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Refusing to open an unsafe web link.')
    return shell.openExternal(parsed.href)
  })
  handleWrite('repo:push', async (_event, repoPath: string, mode?: ops.PushMode, confirmed?: { branch?: unknown; upstream?: unknown }) => {
    const repo = repoPath
    const status = await readStatus(repo)
    if (!status.head) throw new Error('Push needs a branch, not a detached HEAD.')
    // A force push only goes ahead for the branch and upstream the user confirmed, in case either changed since.
    if ((mode === 'force' || mode === 'force-with-lease') && (confirmed?.branch !== status.head || confirmed?.upstream !== status.upstream)) {
      throw new Error('The branch or its upstream changed since you confirmed. Nothing was pushed.')
    }
    await ops.push(repo, status.upstream !== null, status.head, mode)
  })
  ipcMain.handle('repo:tags', (_event, repoPath: string) => ops.readTags(assertKnownRepo(repoPath)))
  ipcMain.handle('repo:worktrees', (_event, repoPath: string) => ops.readWorktrees(assertKnownRepo(repoPath)))
  ipcMain.handle('repo:stashes', async (_event, repoPath: string) => ops.readStashes(assertKnownRepo(repoPath)))
  handleWrite('repo:stash', (_event, repoPath: string, message: string) =>
    ops.stashPush(repoPath, message, true))
  handleWrite('repo:stash-action', (_event, repoPath: string, action: 'pop' | 'apply' | 'drop', ref: string, hash?: string) =>
    ops.stashAction(repoPath, action, ref, hash))
  handleWrite('repo:backup', (_event, repoPath: string, label: string) =>
    ops.createBackupRef(repoPath, label))
  handleWrite('repo:restore', (_event, repoPath: string, ref: string) =>
    ops.restoreBackup(repoPath, ref))
  handleWrite('repo:discard', (_event, repoPath: string, paths: string[]) => ops.discardPaths(repoPath, paths))
  // One untracked file. Main checks again that it is still untracked before removing it.
  handleWrite('repo:delete-untracked', (_event, repoPath: string, filePath: string) => ops.deleteUntracked(repoPath, filePath))
  // One hunk of one file. Main validates the request and cuts the patch from its own fresh diff.
  handleWrite('repo:hunk', (_event, repoPath: string, action: unknown, request: unknown) => applyHunk(repoPath, ...parseHunk(action, request)))
  ipcMain.handle('repo:search', (_event, repoPath: string, query: string, authors?: unknown, hidden?: unknown, focus?: unknown, base?: unknown) =>
    searchHistory(assertKnownRepo(repoPath), query, authorList(authors), refList(hidden), refList([focus])[0], refList([base])[0]))
  // Reads take no lock. The save runs under the repo lock, and it checks the fingerprint the renderer got at load.
  ipcMain.handle('repo:conflict-load', (_event, repoPath: string, filePath: string) => loadConflict(assertKnownRepo(repoPath), filePath))
  ipcMain.handle('repo:conflict-preview', (_event, repoPath: string, filePath: string, save: unknown) =>
    previewConflict(assertKnownRepo(repoPath), filePath, parseConflictSave(save)))
  handleWrite('repo:conflict-save', (_event, repoPath: string, filePath: string, save: unknown) =>
    saveConflict(repoPath, filePath, parseConflictSave(save)))
  handleWrite('repo:conflict-reset', (_event, repoPath: string, filePath: string, request: unknown) =>
    resetConflict(repoPath, filePath, parseConflictReset(request)))
  handleWrite('repo:conflict-take', (_event, repoPath: string, filePath: string, request: unknown) =>
    takeConflictSide(repoPath, filePath, parseConflictTake(request)))
  // The diff's inline editor. The write holds the repo lock, so it never lands in the middle of a Git write.
  // The read takes no lock, but it checks the repo's real path against the sources, as the write does through handleWrite.
  ipcMain.handle('repo:file-read', (_event, repoPath: string, filePath: string) => readWorkingFile(assertKnownWriteRepo(repoPath), filePath))
  // A changed file's menu. History and blame only read, so they take no lock. A staged edit writes the index only.
  ipcMain.handle('repo:file-history', (_event, repoPath: string, filePath: unknown) => fileHistory(assertKnownRepo(repoPath), filePathArg(filePath)))
  ipcMain.handle('repo:blame', (_event, repoPath: string, filePath: unknown) => ops.blame(assertKnownRepo(repoPath), filePathArg(filePath)))
  ipcMain.handle('repo:staged-read', (_event, repoPath: string, filePath: unknown) => readStagedFile(assertKnownWriteRepo(repoPath), filePathArg(filePath)))
  handleWrite('repo:staged-write', (_event, repoPath: string, filePath: unknown, expectedBlob: unknown, text: unknown) =>
    writeStagedFile(repoPath, filePathArg(filePath), expectedBlob, text))
  handleWrite('repo:file-write', (_event, repoPath: string, filePath: string, expected: string, text: string) =>
    writeWorkingFile(repoPath, filePath, expected, text))
  // Launching an app does not write Git state, so it stays available while the repo is busy.
  ipcMain.handle('repo:open-in-editor', async (_event, repoPath: string, filePath?: string) => {
    const repo = assertKnownWriteRepo(repoPath)
    const editor = await resolveApp('editor', config.settings.editorApp, config.settings.customApps ?? [])
    return filePath === undefined ? openRepoInApp(editor, repo) : openFileInApp(editor, repo, filePath)
  })
  ipcMain.handle('repo:open-in-terminal', async (_event, repoPath: string) => {
    const repo = assertKnownWriteRepo(repoPath)
    return openRepoInApp(await resolveApp('terminal', config.settings.terminalApp, config.settings.customApps ?? []), repo)
  })
  // Listing rescans the app folders, so apps installed since the last list show up. It is a few directory reads.
  ipcMain.handle('apps:list', async (_event, kind: unknown) => {
    if (!isAppKind(kind)) throw new Error('Unknown app kind.')
    return mergeApps(await installedApps(true), config.settings.customApps ?? [], kind)
  })
  // Icons are served only for listed apps, so the renderer cannot probe arbitrary paths.
  ipcMain.handle('apps:icon', async (_event, appPath: unknown) => {
    const listed = [...await installedApps(), ...(config.settings.customApps ?? [])].find((entry) => entry.path === appPath)
    if (typeof appPath !== 'string' || !listed) return null
    // A custom path is checked again on each request, so a bundle replaced since it was picked is never thumbnailed.
    if (listed.custom && !appIcons.has(appPath) && !await isAppBundle(appPath)) return null
    // getFileIcon gives every .app the same blank document icon on macOS. The Quick Look thumbnail is the real app icon.
    // Only icons are kept. A failed or empty thumbnail is dropped, so the next request asks Quick Look again.
    if (!appIcons.has(appPath)) {
      const icon = nativeImage.createThumbnailFromPath(appPath, { width: 64, height: 64 })
        .then((image) => (image.isEmpty() ? null : image.toDataURL()), () => null)
      appIcons.set(appPath, icon)
      icon.then((url) => { if (!url) appIcons.delete(appPath) })
    }
    return appIcons.get(appPath)
  })
  ipcMain.handle('apps:pick', async (event, kind: unknown) => {
    if (!isAppKind(kind)) throw new Error('Unknown app kind.')
    const window = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(window!, {
      defaultPath: '/Applications', properties: ['openFile'], filters: [{ name: 'Applications', extensions: ['app'] }],
    })
    if (picked.canceled || !picked.filePaths[0]) return null
    const chosen = await customApp(kind, picked.filePaths[0])
    const listed = mergeApps(await installedApps(), config.settings.customApps ?? [], kind).find((entry) => entry.path === chosen.path)
    if (listed) return listed
    await persist({ ...config, settings: { ...config.settings, customApps: [...(config.settings.customApps ?? []), chosen] } })
    return chosen
  })
  ipcMain.handle('extensions:list', () => listExtensions(extensionsDir(), (id, reason) =>
    sendToRenderer('app:error', { action: `Reading installed extension ${id}`, reason })))
  ipcMain.handle('extensions:search', (_event, query: unknown) => searchOpenVsx(query))
  ipcMain.handle('extensions:metadata', (event, namespace: unknown, name: unknown) => {
    assertMainFrame(event)
    return extensionMetadata(namespace, name)
  })
  ipcMain.handle('extensions:details', (event, namespace: unknown, name: unknown) => {
    assertMainFrame(event)
    return extensionDetails(namespace, name)
  })
  ipcMain.handle('extensions:image', (event, url: unknown) => {
    assertMainFrame(event)
    return extensionImage(url)
  })
  ipcMain.handle('extensions:install', (_event, namespace: unknown, name: unknown) =>
    changingExtensions(installFromOpenVsx(extensionsDir(), namespace, name)))
  // The file comes from the open panel here, never from the renderer, so the page cannot make main read a path it chose.
  ipcMain.handle('extensions:install-file', async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(window!, { properties: ['openFile'], filters: [{ name: 'VS Code extension', extensions: ['vsix'] }] })
    if (picked.canceled || !picked.filePaths[0]) return null
    return changingExtensions(installVsixFile(extensionsDir(), picked.filePaths[0]))
  })
  ipcMain.handle('extensions:remove', (_event, id: unknown) => changingExtensions(removeExtension(extensionsDir(), id)))
  ipcMain.handle('themes:color', (_event, ref: unknown) => loadTheme('color', ref))
  ipcMain.handle('themes:icons', (_event, ref: unknown) => loadTheme('icons', ref))
  // A file inside the repo is checked like the editor's, so a path never reveals anything outside it.
  ipcMain.handle('repo:reveal', async (_event, repoPath: string, filePath?: unknown) => shell.showItemInFolder(filePath === undefined
    ? assertKnownRepo(repoPath)
    : await resolveFileTarget(assertKnownWriteRepo(repoPath), filePath as string)))
  // Reads only, so it takes no repo lock. Resolves to the saved file's path, or null when the save dialog is cancelled.
  ipcMain.handle('repo:save-patch', async (event, repoPath: string, staged: unknown, paths: unknown) => {
    const repo = assertKnownWriteRepo(repoPath)
    const only = fileList(paths)
    if (!only) throw new Error('No file to save a patch for.')
    const patch = await filePatch(repo, staged === true, only)
    if (!patch.length) throw new Error(`${only[0]} has no ${staged === true ? 'staged' : 'unstaged'} changes to save.`)
    const window = BrowserWindow.fromWebContents(event.sender)
    const options = { defaultPath: `${path.basename(only[only.length - 1])}.patch`, filters: [{ name: 'Patch', extensions: ['patch', 'diff'] }] }
    const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
    if (picked.canceled || !picked.filePath) return null
    await writeFile(picked.filePath, patch)
    return picked.filePath
  })
  ipcMain.handle('clone', (_event, url: string, parent: string) => withCloneActivity(async () => {
    const destination = path.join(parent, path.basename(url.replace(/\.git$/, '')))
    const resolvedParent = path.resolve(parent)
    const parentBookmark = pendingFolderBookmarks.get(resolvedParent)
    await ops.clone(url, destination)
    await addSource(destination)
    const nextBookmarks = parentBookmark
      ? { ...(config.bookmarks ?? {}), [resolvedParent]: parentBookmark }
      : config.bookmarks
    const { bookmarks: _dropped, ...rest } = config
    await persist({
      ...rest,
      lastCloneDirectory: parent,
      ...(nextBookmarks ? { bookmarks: pruneBookmarks(nextBookmarks, config.sources, parent) } : {}),
    })
    return destination
  }))
}

// A saved position can point at a display that was unplugged since the last launch.
function isOnScreen({ x, y, width, height }: WindowState) {
  return screen.getAllDisplays().some(({ workArea }) =>
    x < workArea.x + workArea.width && x + width > workArea.x &&
    y < workArea.y + workArea.height && y + height > workArea.y)
}

let windowSaveTimer: ReturnType<typeof setTimeout> | undefined

function windowState(window: BrowserWindow): WindowState {
  const maximized = window.isMaximized()
  // Normal bounds are the restored size, so a maximized window comes back at its normal size.
  return { ...(maximized ? window.getNormalBounds() : window.getBounds()), maximized }
}

// Debounced so a drag writes once, not on every move event.
function saveWindowState(window: BrowserWindow) {
  // Events can arrive before config loads.
  if (!config) return
  clearTimeout(windowSaveTimer)
  // Read the bounds now: the window may be gone by the time the timer fires.
  const state = windowState(window)
  windowSaveTimer = setTimeout(async () => {
    config.window = state
    try {
      await saveConfig(configFile(), config)
    } catch (error) {
      console.error('Could not save window state:', error)
    }
  }, 500)
}

// On close the app may quit before an async write finishes, so this one writes synchronously and atomically.
function flushWindowState(window: BrowserWindow) {
  if (!config) return
  clearTimeout(windowSaveTimer)
  config.window = windowState(window)
  saveConfigSync(configFile(), config)
}

function createWindow() {
  const saved = config.window && isOnScreen(config.window) ? config.window : undefined
  const window = new BrowserWindow({
    width: saved?.width ?? 1280,
    height: saved?.height ?? 820,
    x: saved?.x,
    y: saved?.y,
    minWidth: 900,
    minHeight: 560,
    title: 'BetterGit',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    // Opaque native backing in the built-in --window color; the page still paints its own opaque --window behind the glass panels.
    // No native vibrancy: with the under-window material, swiping between Spaces lagged on an external display.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1d23' : '#e6e8ee',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // The sandboxed preload cannot read app.isPackaged or app.getVersion(), so main hands them over as launch flags.
      additionalArguments: [
        ...(app.isPackaged ? ['--bettergit-packaged'] : []),
        `--bettergit-version=${app.getVersion()}`,
      ],
    },
  })
  mainWindow = window
  // Without a usable saved position, center on launch: the default position may be off-screen.
  if (!saved) window.center()
  if (saved?.maximized) window.maximize()
  const save = () => saveWindowState(window)
  window.on('move', save).on('resize', save).on('maximize', save).on('unmaximize', save)
  window.on('close', () => flushWindowState(window))
  window.once('closed', () => { mainWindow = null })
  updater.watch(window.webContents)
  // Text size is a page zoom, so every row, gutter, and divider scales together and stays aligned.
  window.webContents.on('did-finish-load', () => window.webContents.setZoomFactor(config.settings.textZoom))
  if (process.env.ELECTRON_RENDERER_URL) window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else window.loadFile(path.join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(async () => {
  // Dev runs the stock Electron bundle, so the Dock and Stage Manager show Electron's icon. A packaged app uses its own .icns.
  if (!app.isPackaged) app.dock?.setIcon(path.join(__dirname, '../../build/icon.png'))
  try {
    openCommandLog(path.join(app.getPath('logs'), 'git-commands.log'))
  } catch (error) {
    console.error('Could not open the command log:', error)
  }
  config = await loadConfig(configFile())
  bookmarkAccess.activateAll(config.bookmarks)
  if (config.sandboxAccess?.ssh?.bookmark) bookmarkAccess.activate('sandbox:ssh', config.sandboxAccess.ssh.bookmark)
  if (config.sandboxAccess?.gitconfig?.bookmark) bookmarkAccess.activate('sandbox:gitconfig', config.sandboxAccess.gitconfig.bookmark)
  syncGitRuntime()
  nativeTheme.themeSource = config.settings.theme
  // The renderer waits for the icon theme before its first frame, so its files start loading now, alongside the window.
  if (config.settings.appearance?.iconTheme) loadTheme('icons', config.settings.appearance.iconTheme)?.catch(() => {})
  registerIpc()
  nativeTheme.themeSource = config.settings.theme
  installMenu()
  createWindow()
  // The window never waits on the watcher or fetcher: a slow or failing source must not leave the app windowless.
  applyRuntime().catch((error) => console.error('Could not start the watcher or background fetch:', error))
  updater.start()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => {
  bookmarkAccess.releaseAll()
})

app.on('window-all-closed', () => {
  void watcher.stop()
  fetcher?.stop()
  bookmarkAccess.releaseAll()
  app.quit()
})
