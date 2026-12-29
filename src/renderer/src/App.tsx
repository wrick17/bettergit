import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react'
import { applyAppearance } from './appearance'
import { applyMode, useThemesReady } from './themes'
import { createPortal } from 'react-dom'
import type { AppConfig, ConfigPatch } from '../../main/config'
import { EditorContext } from './editor-launch'
import { OpenInAppButton, useSelectedApp } from './OpenInAppButton'
import type { FolderNode, TreeNode, RepoNode } from '../../main/scan'
import type { RepoCounts } from '../../main/git/dirty'
import { confirmOverBlur } from './confirm'
import type { RepoOperation, RepoStatus } from '../../main/git/status'
import type { Branch } from '../../main/git/ops'
import { Icon, IconButton, toggleLabel } from './Icons'
import { Sidebar } from './Sidebar'
import type { MenuAction } from '../../main/menu'
import type { FetchReport } from '../../main/background'
import { ChangesView } from './ChangesView'
import { HistoryView, type ShowInHistory } from './HistoryView'
import { ActionsMenu } from './OverflowBar'
import { RepoDialogs, repoItems, type RepoDialog } from './RepoMenu'
import { CloneDialog, SettingsDialog } from './Dialogs'
import { BranchPicker } from './BranchPicker'
import { useResizable } from './Splitter'
import { GUTTER, SIDEBAR_STRIP_WIDTH, useFolded, useFoldHold } from './fold'
import { ActionError, blockedReason, busyKey, connectRepoLocks, failureReason, repoIdentity, runRepoWrite, useRepoBusy, workingLabel, type RepoLockSnapshot } from './repo-busy'
import { runBatch, runRefresh } from './batch-status'
import { notify, notifyFailure, resolveFetchFailures, TOAST_MS } from './notifications'
import { NotificationHub } from './NotificationHub'
import { UpdateStatus } from './UpdateStatus'
import type { UpdateState } from '../../main/update'
import { setLanguageOverrides } from './prefs'
import { loadSession, saveSession } from './session'
import { FindBar } from './FindBar'
import { OPEN_FIND_EVENT } from './find'

const api = window.bettergit
// The repo pane's tab panels fill the pane height, as the grid inside them expects.
const PANEL_STYLE: CSSProperties = { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }

export function App() {
  const [initial] = useState(loadSession)
  const [config, setConfig] = useState<AppConfig | null>(null)
  const themesReady = useThemesReady()
  const [tree, setTree] = useState<TreeNode[]>([])
  const [selected, setSelected] = useState<string | null>(initial.selected)
  const [tab, setTab] = useState<'changes' | 'history'>(initial.tab)
  // Uncommitted-file and ahead/behind counts by repo path. The main process fills these in the background.
  const [dirty, setDirty] = useState<Record<string, RepoCounts>>({})
  const [revision, setRevision] = useState(0)
  const [refreshes, setRefreshes] = useState(0)
  const [sidebarOpen, setSidebarOpen] = useState(initial.sidebarOpen)
  const [listOpen, setListOpen] = useState(initial.listOpen)
  const [detailOpen, setDetailOpen] = useState(initial.detailOpen)
  const [diffOpen, setDiffOpen] = useState(initial.diffOpen)
  const [panelPins, setPanelPins] = useState(initial.panelPins ?? {})
  const [cloneOpen, setCloneOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // The find bar, and a counter bumped by each ⌘F so an open bar takes focus again.
  const [find, setFind] = useState({ open: false, focus: 0 })
  const openFind = () => setFind((prev) => ({ open: true, focus: prev.focus + 1 }))
  const openFindRef = useRef(openFind)
  openFindRef.current = openFind
  // A file header's Find button narrows find to its file (find.ts), then asks for the bar here.
  useEffect(() => {
    const open = () => openFindRef.current()
    window.addEventListener(OPEN_FIND_EVENT, open)
    return () => window.removeEventListener(OPEN_FIND_EVENT, open)
  }, [])
  // The titlebar band's element. The repo toolbar is portalled into it.
  const [titlebar, setTitlebar] = useState<HTMLElement | null>(null)
  // True while the open repo is clean on the Changes tab. The sidebar then stays open instead of folding.
  const [repoClean, setRepoClean] = useState(false)
  const { size: sidebarWidth, handle: sidebarHandle } = useResizable('bettergit.sidebarWidth', 264, 200, 420)
  const autoSidebar = useFolded('sidebar')
  const autoList = useFolded('list')
  const autoDetails = useFolded('details')
  const sidebarExpanded = sidebarOpen && (!autoSidebar || repoClean || !!panelPins.sidebar)
  const listExpanded = listOpen && (!autoList || repoClean || !!panelPins.list)
  const detailExpanded = detailOpen && (tab === 'changes' ? !autoList || repoClean || !!panelPins.details : !autoDetails || !!panelPins.details)
  const toggleDetail = () => {
    setDetailOpen(!detailExpanded)
    setPanelPins((pins) => ({ ...pins, details: true }))
  }
  const sidebarFold = useFoldHold<HTMLElement>(!sidebarExpanded, '[role="treeitem"][tabindex="0"]')
  const toggleSidebar = useRef(() => {})
  toggleSidebar.current = () => {
    setSidebarOpen(!sidebarExpanded)
    setPanelPins((pins) => ({ ...pins, sidebar: true }))
  }

  const refreshTree = useCallback(async () => setTree(await api.getTree()), [])
  // Failures go to the notification hub. `action` names what the user tried and `repo` where, for a failure that does not
  // carry its own (see ActionError).
  const reportError = (failure: unknown, action = 'An action', repo?: string) => notifyFailure(action, failure, repo)
  const reportErrorRef = useRef(reportError)
  reportErrorRef.current = reportError
  const fetchRepo = async (path: string) => {
    const startedAt = Date.now()
    await api.fetch(path)
    resolveFetchFailures([path], startedAt)
  }
  // A refused sidebar batch, or each repo that failed in one. Its per-repo detail stays in the sidebar status too.
  const reportBatch = (title: string, failures: { repo: string; reason: string }[] | null) => {
    if (failures === null) reportError(new Error('Wait for the running Refresh, Fetch All or Pull All to finish.'), `Starting ${title}`)
    else for (const { repo, reason } of failures) notify({ action: `${title}: ${repo.split('/').pop()}`, reason, repo })
  }
  const reportBatchRef = useRef(reportBatch)
  reportBatchRef.current = reportBatch
  // One write in one repo, from the app menu, a sidebar row or a notification. A refused write says what is running instead
  // of starting. Resolves to whether the write ran and succeeded.
  const runInRepo = (path: string, key: string, action: () => Promise<unknown>): Promise<boolean> => {
    const reason = blockedReason(busyKey(path))
    if (reason) {
      reportErrorRef.current(new ActionError(`${workingLabel(key).replace('…', '')} in ${path.split('/').pop()}`, reason, path))
      return Promise.resolve(false)
    }
    return runRepoWrite(path, key, action, { onError: reportErrorRef.current, reload: () => setRevision((value) => value + 1) })
  }

  // A promise nobody handled is still a failure the user should see. Aborts are cancellations, not failures.
  useEffect(() => {
    const onRejection = (event: PromiseRejectionEvent) => {
      if (event.reason instanceof DOMException && event.reason.name === 'AbortError') return
      reportErrorRef.current(event.reason)
    }
    window.addEventListener('unhandledrejection', onRejection)
    return () => window.removeEventListener('unhandledrejection', onRejection)
  }, [])

  useEffect(() => {
    saveSession({ selected, tab, sidebarOpen, listOpen, detailOpen, diffOpen, panelPins })
  }, [selected, tab, sidebarOpen, listOpen, detailOpen, diffOpen, panelPins])

  useEffect(() => connectRepoLocks({
    snapshot: () => api.repoLocks(),
    subscribe: (listener) => api.onEvent('repo:locks', (payload) => listener(payload as RepoLockSnapshot)),
  }, reportError), [])

  const [updateState, setUpdateState] = useState<UpdateState>({ kind: 'idle' })

  useEffect(() => {
    if (typeof api.onEvent !== 'function' || typeof api.updateState !== 'function') return
    const off = api.onEvent('update:state', (payload) => setUpdateState(payload as UpdateState))
    void api.updateState().then(setUpdateState).catch(() => {})
    return off
  }, [])

  const handleUpdateAction = useCallback(() => {
    if (updateState.kind === 'ready') {
      void api.installUpdate().then((refused) => { if (refused) reportError(refused, 'Installing update') })
      return
    }
    if (updateState.kind !== 'available') return
    if (updateState.source === 'appstore' || api.mas || updateState.blocked) {
      void api.openUpdatePage().catch((failure: unknown) => reportError(failure, 'Opening update page'))
    } else {
      void api.downloadUpdate().catch((failure: unknown) => reportError(failure, 'Downloading update'))
    }
  }, [updateState, reportError])

  useEffect(() => {
    api.getConfig().then(setConfig).then(refreshTree).catch((failure: unknown) => reportError(failure, 'Loading repositories'))
  }, [refreshTree])

  const selectedRef = useRef<string | null>(null)
  selectedRef.current = selected
  useEffect(() => {
    // Live file changes and background fetch results both mean "the open repo may have new data".
    const offChanged = api.onEvent('repos:changed', (payload) => {
      const event = payload as { repos: string[]; tree: boolean }
      if (event.tree) refreshTree().catch((failure: unknown) => reportErrorRef.current(failure, 'Rescanning repositories'))
      // A path is a repo root, or a sources root when a working file changed, so it covers the repos under it.
      const repo = selectedRef.current
      if (event.tree || (repo && event.repos.some((root) => repo === root || repo.startsWith(root + '/')))) setRevision((value) => value + 1)
    })
    // Each failed repo is its own notification. The same failure next time raises its count without announcing again.
    const offFetch = api.onEvent('fetch:report', (payload) => {
      setRevision((value) => value + 1)
      resolveFetchFailures((payload as FetchReport).fetched ?? [], (payload as FetchReport).startedAt)
      for (const { repo, reason } of (payload as FetchReport).failed ?? []) {
        // '*' is a failure to list the repos at all, so it has no repo to go to.
        notify(repo === '*' ? { action: 'Background fetch', reason: failureReason(reason) }
          : { action: `Background fetch: ${repo.split('/').pop()}`, reason: failureReason(reason), repo }, true)
      }
    })
    const offAppError = api.onEvent('app:error', (payload) => {
      const { action, reason } = payload as { action: string; reason: string }
      reportErrorRef.current(new Error(reason), action)
    })
    const offDirty = api.onEvent('repos:dirty', (payload) => {
      const { path, count, ahead, behind } = payload as RepoCounts & { path: string }
      setDirty((prev) => {
        const old = prev[path]
        return old && old.count === count && old.ahead === ahead && old.behind === behind ? prev : { ...prev, [path]: { count, ahead, behind } }
      })
    })
    return () => { offChanged(); offFetch(); offAppError(); offDirty() }
  }, [refreshTree])

  // Coming back to the window reloads the open repo, for changes the watcher missed: events macOS dropped, or a stopped
  // merge resolved in a linked worktree whose git dir is outside the sources.
  useEffect(() => {
    const onFocus = () => setRevision((value) => value + 1)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  // Rescans every source, recounts each repo's changes and commits to push and pull from local refs, and reloads the open
  // repo's views. A repo Git cannot read is reported and the rest still count. While a sidebar batch runs, the views still
  // reload but the rescan waits for the batch.
  const refreshAll = () => void runRefresh(null, async () => {
    const next: TreeNode[] = await api.getTree()
    setTree(next)
    // Four at a time, as main's own counter runs.
    const queue = flatten(next)
    const failures: { repo: string; reason: string }[] = []
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let node = queue.shift(); node; node = queue.shift()) {
        const { path } = node
        await api.refreshRepo(path).catch((failure: unknown) => failures.push({ repo: path, reason: failureReason(failure) }))
      }
    }))
    return failures
  }).then((failures) => { if (failures) reportBatchRef.current('Refresh', failures) }, (failure: unknown) => reportErrorRef.current(failure, 'Refresh'))
    .finally(() => { setRefreshes((value) => value + 1); setRevision((value) => value + 1) })

  // Menu commands that need the open repo or the sidebar are handled here, where that state lives.
  useEffect(() => {
    const off = api.onEvent('menu:action', (payload) => {
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
      const repo = selectedRef.current
      // Menu writes take the same repo slot as the toolbar.
      const runRepo = (key: string, action: () => Promise<unknown>) => {
        if (!repo) return reportErrorRef.current(new Error('Select a repository first.'), workingLabel(key).replace('…', ''))
        return void runInRepo(repo, key, action)
      }
      switch (payload as MenuAction) {
        case 'add-folder': return void api.pickSources().then(async (next: AppConfig) => { setConfig(next); await refreshTree() }).catch((failure: unknown) => reportErrorRef.current(failure, 'Adding a folder'))
        case 'clone': return setCloneOpen(true)
        case 'open-settings': return setSettingsOpen(true)
        case 'refresh': return refreshAll()
        case 'fetch': return void runRepo('fetch', () => api.fetch(repo!))
        case 'pull': return void runRepo('pull-merge', () => api.pull(repo!))
        case 'push': return void runRepo('push', () => api.push(repo!))
        case 'stash': return void runRepo('stash', () => api.stash(repo!, 'BetterGit stash'))
        case 'show-changes': return setTab('changes')
        case 'show-history': return setTab('history')
        case 'find': return openFindRef.current()
        case 'search-history': setTab('history'); return requestAnimationFrame(() => document.querySelector<HTMLInputElement>('input[aria-label="Search commit messages"]')?.focus())
        case 'toggle-sidebar': return toggleSidebar.current()
        case 'reveal-repo': return repo ? void api.reveal(repo).catch((failure: unknown) => reportErrorRef.current(failure, `Reveal ${repo.split('/').pop()} in Finder`, repo)) : undefined
        case 'fetch-all': return void runBatch(null, 'Fetch All', 'fetching', 'fetch', async () => flatten(await api.getTree()),
          fetchRepo, () => setRevision((value) => value + 1), config?.settings.batchConcurrency)
          .then((failures) => reportBatchRef.current('Fetch All', failures), (failure: unknown) => reportErrorRef.current(failure, 'Fetch All'))
      }
    })
    return off
  }, [refreshTree, config?.settings.batchConcurrency])

  // Keep the page in step with macOS light/dark when the setting is "system". Until the config arrives, the mode restored
  // at launch stays.
  const themeMode = config?.settings.theme
  useLayoutEffect(() => {
    if (!themeMode) return
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => applyMode(themeMode)
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [themeMode])

  // Before paint, so the first frame with the config already has the chosen fonts, themes and density. While Settings is
  // open it applies its own changes, and the config echo of a quick change can arrive after a newer one, so it is skipped.
  const settingsOpenRef = useRef(settingsOpen)
  settingsOpenRef.current = settingsOpen
  useLayoutEffect(() => {
    if (config && !settingsOpenRef.current) applyAppearance(config.settings.appearance)
  }, [config?.settings.appearance])

  useEffect(() => {
    // Selections dim when the window is not key, as they do in Finder. The CSS reads this attribute.
    const root = document.documentElement
    const setWindowState = (state: 'active' | 'inactive') => { root.dataset.window = state }
    setWindowState(document.hasFocus() ? 'active' : 'inactive')
    const onFocus = () => setWindowState('active')
    const onBlur = () => setWindowState('inactive')
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    setLanguageOverrides(config?.settings.languages ?? {})
  }, [config?.settings.languages])

  const repos = useMemo(() => flatten(tree), [tree])
  const repo = repos.find((node) => node.path === selected) ?? null

  // Go to repository in the notification hub opens the repo in this window, as a sidebar click does. False when the repo
  // is no longer in the sidebar, so the hub can say so instead of opening an empty pane.
  const goToRepo = (path: string) => {
    const known = repos.find((node) => node.path === path || repoIdentity(node.path) === repoIdentity(path))?.path
    if (!known) return false
    setSelected(known)
    setTab('changes')
    return true
  }

  // Clean state belongs to the open repo, so it resets when no repo is open.
  useEffect(() => {
    if (!repo) setRepoClean(false)
  }, [repo])

  const update = async (patch: ConfigPatch) => {
    setConfig(await api.updateConfig(patch))
  }

  const addPaths = async (paths: string[]) => {
    setConfig(await api.addSources(paths))
    await refreshTree()
  }

  const handleDrop = async (event: DragEvent) => {
    event.preventDefault()
    const paths = Array.from(event.dataTransfer.files).map((file) => api.pathForFile(file)).filter(Boolean)
    if (paths.length) await addPaths(paths).catch((failure: unknown) => reportError(failure, 'Adding dropped folders'))
  }

  // ⌘F also opens find from the page, which matters where the app menu is absent (such as a test harness). Opening is
  // idempotent, so the menu accelerator firing as well does no harm.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.metaKey || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'f') return
      event.preventDefault()
      openFindRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  if (!config || !themesReady) return <div className="boot">Loading…</div>

  return (
    <div
      className="shell"
      style={{
        gridTemplateColumns: `${sidebarFold.collapsed ? SIDEBAR_STRIP_WIDTH : sidebarWidth}px ${sidebarFold.collapsed ? 0 : GUTTER}px minmax(0, 1fr)`,
        '--sidebar-width': `${sidebarWidth}px`,
      } as CSSProperties}
    >
      <header className="titlebar" ref={setTitlebar} />
      <FindBar open={find.open} focusKey={find.focus} onClose={() => setFind((prev) => ({ ...prev, open: false }))} />
        <Sidebar
          fold={sidebarFold}
          version={api.version}
          isDev={api.packaged !== true}
          update={updateState}
          onUpdateAction={handleUpdateAction}
          tree={tree}
          dirty={dirty}
          config={config}
          selected={selected}
          onSelect={(path) => { setSelected(path); setTab('changes') }}
          onToggleCollapsed={(path) => update({
            collapsed: config.collapsed.includes(path)
              ? config.collapsed.filter((item) => item !== path)
              : [...config.collapsed, path],
          }).catch((failure: unknown) => reportError(failure, 'Collapsing a folder'))}
          onToggleHidden={(path) => update({
            hidden: config.hidden.includes(path)
              ? config.hidden.filter((item) => item !== path)
              : [...config.hidden, path],
          }).catch((failure: unknown) => reportError(failure, config.hidden.includes(path) ? 'Showing in the sidebar' : 'Hiding in the sidebar'))}
          onAddFolder={() => api.pickSources().then((next: AppConfig) => { setConfig(next); return refreshTree() }).catch((failure: unknown) => reportError(failure, 'Adding a folder'))}
          onClone={() => setCloneOpen(true)}
          onReveal={(path) => api.reveal(path).catch((failure: unknown) => reportError(failure, `Reveal ${path.split('/').pop()} in Finder`, path))}
          onRemoveSource={(path) => api.removeSource(path).then(async (next: AppConfig) => {
            setConfig(next)
            if (selected === path) setSelected(null)
            await refreshTree()
          }).catch((failure: unknown) => reportError(failure, `Removing ${path.split('/').pop()} from the sidebar`))}
          onDrop={handleDrop}
          onRefresh={(folder: FolderNode) => void runRefresh(folder.path, refreshTree)
            .then((started) => { if (started) setRevision((value) => value + 1); else reportBatch('Refresh', null) })
            .catch((failure: unknown) => reportError(failure, 'Refresh'))}
          onSyncFolder={(folder: FolderNode, kind: 'fetch' | 'pull') => void (async () => {
            // Repos hidden in the sidebar, or inside a hidden folder, are left alone.
            const shown = flatten([folder]).filter((node) => !config.hidden.some((path) => node.path === path || node.path.startsWith(path + '/')))
            const reload = () => setRevision((value) => value + 1)
            const title = `${kind === 'fetch' ? 'Fetch All' : 'Pull All'} in ${folder.name}`
            if (kind === 'fetch') return reportBatch(title, await runBatch(folder.path, title, 'fetching', 'fetch', shown, fetchRepo, reload, config.settings.batchConcurrency))
            // Fast-forward only: a bulk pull never makes merge commits or leaves conflicts. A diverged repo is refused and named.
            const message = `Pull ${shown.length} ${shown.length === 1 ? 'repository' : 'repositories'} in ${folder.name}?\n\nEach fast-forwards its current branch to its upstream. A repo that has diverged, has no upstream, or would overwrite local files is left unchanged and reported.`
            if (!shown.length || await confirmOverBlur(message)) reportBatch(title, await runBatch(folder.path, title, 'pulling', 'pull-ff', shown, (path) => api.pull(path, 'ff-only'), reload, config.settings.batchConcurrency))
          })().catch((failure: unknown) => reportError(failure, kind === 'fetch' ? 'Fetch All' : 'Pull All'))}
          onRefreshAll={refreshAll}
          onRepoAction={(node: RepoNode, action) => {
            if (action === 'fetch') return void runInRepo(node.path, 'fetch', () => api.fetch(node.path))
            // Pull merges, as the toolbar's Pull does.
            if (action === 'pull') return void runInRepo(node.path, 'pull-merge', () => api.pull(node.path, 'merge'))
            // A read, so it does not wait for a write: the row's counts and branch, and the views when the repo is open.
            void Promise.all([api.refreshRepo(node.path), refreshTree()]).then(() => {
              if (node.path !== selectedRef.current) return
              setRefreshes((value) => value + 1)
              setRevision((value) => value + 1)
            }).catch((failure: unknown) => reportError(failure, `Refreshing ${node.name}`, node.path))
          }}
          onSettings={() => setSettingsOpen(true)}
          stripLabel={repo?.name ?? 'Repositories'}
        />
        <div className={`splitter gap${sidebarFold.collapsed ? ' off' : ''}`} {...sidebarHandle} {...sidebarFold.splitterHandlers} />
      <NotificationHub onGo={goToRepo} onRetryFetch={(path) => runInRepo(path, 'fetch', () => api.fetch(path))}>
        <UpdateStatus />
      </NotificationHub>
      <main className="pane">
        {!repo && (
          <Empty
            hasSources={config.sources.length > 0}
            onAddFolder={() => api.pickSources().then((next: AppConfig) => { setConfig(next); return refreshTree() }).catch((failure: unknown) => reportError(failure, 'Adding a folder'))}
            onClone={() => setCloneOpen(true)}
          />
        )}
        {repo && (
          <RepoPane
            key={repo.path}
            titlebar={titlebar}
            repo={repo}
            editorApp={config.settings.editorApp}
            terminalApp={config.settings.terminalApp}
            tab={tab}
            onTab={setTab}
            sidebarOpen={sidebarExpanded}
            onToggleSidebar={() => toggleSidebar.current()}
            listOpen={listExpanded}
            onToggleList={() => {
              setListOpen(!listExpanded)
              setPanelPins((pins) => ({ ...pins, list: true }))
            }}
            detailOpen={detailExpanded}
            onToggleDetail={toggleDetail}
            diffOpen={diffOpen}
            onToggleDiff={() => setDiffOpen((open) => !open)}
            onShowDiff={() => setDiffOpen(true)}
            revision={revision}
            refreshes={refreshes}
            onChanged={() => setRevision((value) => value + 1)}
            onError={(failure) => reportError(failure, `An action in ${repo.name}`, repo.path)}
            onCleanChange={setRepoClean}
            // A worktree picked in the branch picker opens like a sidebar repo, added as a source first if it is not one.
            // Its path is canonical, so a sidebar entry reached through a symlink is matched by identity, not added twice.
            onOpenRepo={(path) => {
              const known = repos.find((node) => node.path === path || repoIdentity(node.path) === path)?.path
              ;(known ? Promise.resolve() : addPaths([path]))
                .then(() => { setSelected(known ?? path); setTab('changes') }).catch((failure: unknown) => reportError(failure, `Opening ${path.split('/').pop()}`))
            }}
          />
        )}
      </main>
      {cloneOpen && (
        <CloneDialog
          defaultParent={config.lastCloneDirectory ?? config.sources[0] ?? ''}
          onClose={() => setCloneOpen(false)}
          onCloned={(destination) => {
            setCloneOpen(false)
            setSelected(destination)
            refreshTree().catch((failure: unknown) => reportError(failure, `Cloned into ${destination}, but showing it in the sidebar`))
          }}
        />
      )}
      {settingsOpen && (
        <SettingsDialog config={config} onUpdate={(patch) => update(patch).catch((failure: unknown) => reportError(failure, 'Saving settings'))} onClose={() => setSettingsOpen(false)} />
      )}
    </div>
  )
}

function Empty({ hasSources, onAddFolder, onClone }: {
  hasSources: boolean
  onAddFolder: () => void
  onClone: () => void
}) {
  return (
    <div className="empty">
      <Icon name="brand" className="empty-mark" />
      <h1>BetterGit</h1>
      <p>{hasSources ? 'Select a repository in the sidebar to see its changes and history.' : 'Add a folder of projects, or drop one into the sidebar.'}</p>
      <div className="empty-actions">
        <button className="primary" onClick={onAddFolder}>Add folder…</button>
        <button onClick={onClone}>Clone from URL…</button>
      </div>
    </div>
  )
}

function RepoPane({ titlebar, repo, editorApp, terminalApp, tab, onTab, sidebarOpen, onToggleSidebar, listOpen, onToggleList, detailOpen, onToggleDetail, diffOpen, onToggleDiff, onShowDiff, revision, refreshes, onChanged, onError, onCleanChange, onOpenRepo }: {
  titlebar: HTMLElement | null
  repo: RepoNode
  // The Open in … apps chosen in Settings (InstalledApp ids). Unset means the default.
  editorApp?: string
  terminalApp?: string
  tab: 'changes' | 'history'
  onTab: (tab: 'changes' | 'history') => void
  sidebarOpen: boolean
  onToggleSidebar: () => void
  listOpen: boolean
  onToggleList: () => void
  detailOpen: boolean
  onToggleDetail: () => void
  // The code diff inside the detail pane, shown or hidden on its own. A file picked while it is hidden shows it.
  diffOpen: boolean
  onToggleDiff: () => void
  onShowDiff: () => void
  revision: number
  refreshes: number
  onChanged: () => void
  onError: (error: unknown) => void
  onCleanChange: (clean: boolean) => void
  onOpenRepo: (path: string) => void
}) {
  // Names what failed for the notification hub. A write's own name (ActionError) is kept.
  const failed = (action: string) => (failure: unknown) => onError(failure instanceof ActionError ? failure : new ActionError(action, failure, repo.path))
  // Resolved once here, so the toolbar and every file's open button name the same app with the same icon.
  const editor = useSelectedApp('editor', editorApp, failed('Listing editor apps'))
  const terminal = useSelectedApp('terminal', terminalApp, failed('Listing terminal apps'))
  // Stable across this pane's own renders: History reloads when its onError changes.
  const viewErrors = useMemo(() => ({ changes: failed(`Loading changes in ${repo.name}`), history: failed(`Loading history in ${repo.name}`) }),
    [onError, repo.path, repo.name])
  const [status, setStatus] = useState<RepoStatus | null>(null)
  const [branches, setBranches] = useState<Branch[]>([])
  // The write running in this repo, from any surface. It is held in the repo-busy store, not in this pane.
  const busy = useRepoBusy(repo.path)
  const [note, setNote] = useState<string | null>(null)
  const [dialog, setDialog] = useState<RepoDialog | null>(null)
  const [branchPickerOpen, setBranchPickerOpen] = useState(false)
  // The branch the picker last asked History to show, for this repo, until History takes it.
  const [showInHistory, setShowInHistory] = useState<(ShowInHistory & { repo: string }) | null>(null)
  useEffect(() => {
    if (!note) return
    const timer = window.setTimeout(() => setNote(null), TOAST_MS)
    return () => window.clearTimeout(timer)
  }, [note])

  // The revision the status on screen was read for. Changes reloads on it, after the status, so its rows and diffs land together.
  const [statusRevision, setStatusRevision] = useState(revision)
  const loadId = useRef(0)
  const load = useCallback(async (loading: number) => {
    const id = ++loadId.current
    try {
      const [nextStatus, nextBranches] = await Promise.all([api.status(repo.path), api.branches(repo.path)])
      if (id !== loadId.current) return
      // An unchanged answer keeps the old object, so the views under it do not reload for nothing.
      setStatus((prev) => JSON.stringify(prev) === JSON.stringify(nextStatus) ? prev : nextStatus)
      setBranches((prev) => JSON.stringify(prev) === JSON.stringify(nextBranches) ? prev : nextBranches)
    } catch (failure) {
      if (id === loadId.current) throw failure
    } finally {
      if (id === loadId.current) setStatusRevision((prev) => Math.max(prev, loading))
    }
  }, [repo.path])

  useEffect(() => {
    load(revision).catch((failure: unknown) => onError(new ActionError(`Loading ${repo.name}`, failure, repo.path)))
    return () => { loadId.current++ }
  }, [load, revision])

  // A clean repo opens on History, and Changes hands over to History when its last change goes (after a commit, say).
  // A user who picks Changes on a clean repo stays there: only the first status and a dirty-to-clean change switch.
  const changeCount = useRef<number | null>(null)
  useEffect(() => {
    if (!status) return
    const before = changeCount.current
    changeCount.current = status.changes.length
    if (status.changes.length === 0 && before !== 0) onTab('history')
  }, [status, onTab])

  // Only a loaded status counts, so switching repos keeps the last answer until the new status arrives.
  useEffect(() => {
    if (status) onCleanChange(tab === 'changes' && status.changes.length === 0)
  }, [status, tab, onCleanChange])

  // Resolves to whether the write succeeded, so dialogs can stay open on failure. The reload runs only after a success.
  const run = (label: string, action: () => Promise<unknown>): Promise<boolean> => {
    const reason = blockedReason(busyKey(repo.path))
    if (reason) {
      onError(new ActionError(`${workingLabel(label).replace('…', '')} in ${repo.name}`, reason, repo.path))
      return Promise.resolve(false)
    }
    return runRepoWrite(repo.path, label, action, { onError, reload: onChanged })
  }

  const operation = status?.operation ?? null

  // Continue and Abort reload on failure too: a failed continue can stop again at the next conflict.
  const settle = (label: string, action: () => Promise<unknown>) => {
    const reason = blockedReason(busyKey(repo.path))
    if (reason) return onError(new ActionError(`${workingLabel(label).replace('…', '')} in ${repo.name}`, reason, repo.path))
    void runRepoWrite(repo.path, label, action, { onError, reload: onChanged, always: true })
  }
  const conflicts = status?.changes.filter((change) => change.conflicted).length ?? 0

  const headLabel = status ? (status.head ?? (status.headHash ? `detached at ${status.headHash.slice(0, 7)}` : 'no commits yet')) : '…'

  return (
    <EditorContext.Provider value={{
      app: editor,
      openFile: (path) => api.openInEditor(repo.path, path),
      onError: failed(`Opening a file from ${repo.name}`),
      source: tab === 'history' ? 'commit' : 'working',
    }}>
      {/* The toolbar lives in the titlebar band beside the traffic lights, not in the pane below it. */}
      {titlebar && createPortal(
        <header className="toolbar">
          <div className="repo-title">
            <h1 className="repo-name">{repo.name}</h1>
            <button type="button" className="branch-pill" title={blockedReason(busy) ?? 'Switch or create branch'}
              aria-label="Switch or create branch" aria-haspopup="dialog" aria-expanded={branchPickerOpen}
              aria-busy={busy === 'switch' || busy === 'create-branch' || undefined}
              disabled={busy !== null || !status} onClick={() => setBranchPickerOpen(true)}>
              <Icon name={busy === 'switch' || busy === 'create-branch' ? 'loader' : 'branch'} className={busy === 'switch' || busy === 'create-branch' ? 'action-spin' : undefined} />
              <span>{headLabel}</span>
              <Icon name="chevronDown" className="chevron-down" />
            </button>
            {/* A zero count says nothing, as in the sidebar: only commits to push or pull show. */}
            {status?.upstream && (status.ahead > 0 || status.behind > 0) && (
              <span className="sync">
                {status.ahead > 0 && <span role="img" title={`${status.ahead} commit${status.ahead === 1 ? '' : 's'} to push to ${status.upstream}`} aria-label={`${status.ahead} commit${status.ahead === 1 ? '' : 's'} to push to ${status.upstream}`}><Icon name="arrowUp" /><b>{status.ahead}</b></span>}
                {status.behind > 0 && <span role="img" title={`${status.behind} commit${status.behind === 1 ? '' : 's'} to pull from ${status.upstream}`} aria-label={`${status.behind} commit${status.behind === 1 ? '' : 's'} to pull from ${status.upstream}`}><Icon name="arrowDown" /><b>{status.behind}</b></span>}
              </span>
            )}
          </div>
          <div className="toolbar-actions">
            <ActionsMenu items={repoItems({
              repo: repo.path, status, busy, run, onTab, onNote: setNote, onError, onDialog: setDialog,
            })} />
            {/* Read-only launches, so they stay usable while a Git write runs. */}
            <span className="toolbar-divider" aria-hidden="true" />
            <OpenInAppButton kind="editor" app={editor} repoPath={repo.path} onError={failed(`Opening ${repo.name} in ${editor?.name ?? 'the editor'}`)} />
            <OpenInAppButton kind="terminal" app={terminal} repoPath={repo.path} onError={failed(`Opening ${repo.name} in ${terminal?.name ?? 'the terminal'}`)} />
            <RepoDialogs
              repo={repo.path}
              branch={status?.head ?? ''}
              dialog={dialog}
              run={run}
              onError={onError}
              onClose={() => setDialog(null)}
            />
          </div>
        </header>,
        titlebar,
      )}
      {branchPickerOpen && <BranchPicker repo={repo.path} branches={branches} headHash={status?.headHash ?? null}
        conflicts={conflicts}
        onRefresh={() => load(revision)} onChanged={onChanged} onClose={() => setBranchPickerOpen(false)} onOpenRepo={onOpenRepo}
        onShowInHistory={(picked) => { setShowInHistory({ repo: repo.path, ref: picked.fullRef, name: picked.name, hash: picked.hash }); onTab('history') }} />}
      {note && <p className="repo-note" role="status" onClick={() => setNote(null)}>{note}</p>}
      {operation && <OperationBar operation={operation} conflicts={conflicts} busy={busy}
        onContinue={() => settle('continue-operation', () => api.continueOperation(repo.path, operation))}
        onAbort={async () => {
          if (await confirmOverBlur(`Abort the ${OPERATION_NAMES[operation]}?\n\nGit puts the branch and files back as they were before it started. Conflict resolutions made so far are lost.`)) {
            settle('abort-operation', () => api.abortOperation(repo.path, operation))
          }
        }} />}
      <div className="tab-row">
        <nav
          className="tabs"
          role="tablist"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            const next = tab === 'changes' ? 'history' : 'changes'
            onTab(next)
            document.getElementById(`tab-${next}`)?.focus()
          }}
        >
          <button id="tab-changes" role="tab" tabIndex={tab === 'changes' ? 0 : -1} aria-selected={tab === 'changes'} aria-controls={tab === 'changes' ? 'panel-changes' : undefined} onClick={() => onTab('changes')}>
            Changes
            {status && status.changes.length > 0 && <span className="tab-count">{status.changes.length}</span>}
          </button>
          <button id="tab-history" role="tab" tabIndex={tab === 'history' ? 0 : -1} aria-selected={tab === 'history'} aria-controls={tab === 'history' ? 'panel-history' : undefined} onClick={() => onTab('history')}>History</button>
        </nav>
        <div className="pane-toggles">
          <IconButton icon="panelLeft" label={paneLabel('Sidebar', sidebarOpen)} active={sidebarOpen} onClick={onToggleSidebar} />
          {tab === 'history' && <IconButton icon="paneCommits" label={paneLabel('Commit list', listOpen)} active={listOpen} onClick={onToggleList} />}
          <IconButton icon="paneFiles" label={paneLabel(tab === 'changes' ? 'File list' : 'Commit files', detailOpen)} active={detailOpen} onClick={onToggleDetail} />
          <IconButton icon="diff" label={paneLabel('Code diff', diffOpen)} active={diffOpen} onClick={onToggleDiff} />
        </div>
      </div>
      {tab === 'changes' && (
        <div id="panel-changes" role="tabpanel" aria-labelledby="tab-changes" style={PANEL_STYLE}>
          {status && <ChangesView repo={repo.path} status={status} revision={statusRevision} listOpen={detailOpen} detailOpen={true} diffOpen={diffOpen} onShowDiff={onShowDiff} onChanged={onChanged} onError={viewErrors.changes} />}
        </div>
      )}
      {tab === 'history' && (
        <div id="panel-history" role="tabpanel" aria-labelledby="tab-history" style={PANEL_STYLE}>
          <HistoryView repo={repo.path} head={status?.headHash ?? null} branch={status?.head ?? null} revision={revision} refreshes={refreshes}
            listOpen={listOpen} detailOpen={detailOpen} diffOpen={diffOpen} onShowDiff={onShowDiff} onError={viewErrors.history} onChanged={onChanged}
            show={showInHistory?.repo === repo.path ? showInHistory : null} onShown={() => setShowInHistory(null)} />
        </div>
      )}
    </EditorContext.Provider>
  )
}

const OPERATION_NAMES: Record<RepoOperation, string> = { rebase: 'rebase', merge: 'merge', 'cherry-pick': 'cherry-pick', revert: 'revert' }

// Shown above both tabs while Git is stopped part way, so it stays reachable when Changes has no files left.
function OperationBar({ operation, conflicts, busy, onContinue, onAbort }: {
  operation: RepoOperation
  conflicts: number
  busy: string | null
  onContinue: () => void
  onAbort: () => void
}) {
  const name = OPERATION_NAMES[operation]
  const waiting = conflicts > 0 ? `Resolve and stage ${conflicts} conflicted file${conflicts === 1 ? '' : 's'} in Changes before continuing.` : undefined
  const blocked = blockedReason(busy)
  return (
    <div className="operation-bar" role="region" aria-label={`${name} in progress`}>
      <Icon name="warning" />
      <span>
        <strong>{name[0].toUpperCase() + name.slice(1)} in progress.</strong>{' '}
        {waiting ?? 'Every conflict is resolved. Continue to finish it, or abort to go back.'}
      </span>
      <button type="button" onClick={onAbort} disabled={busy !== null} title={blocked}
        aria-busy={busy === 'abort-operation' || undefined}>{busy === 'abort-operation' ? 'Aborting…' : `Abort ${name}`}</button>
      <button type="button" className="primary" onClick={onContinue} disabled={busy !== null || conflicts > 0} title={blocked ?? waiting}
        aria-busy={busy === 'continue-operation' || undefined}>{busy === 'continue-operation' ? 'Continuing…' : `Continue ${name}`}</button>
    </div>
  )
}

// A pane toggle's label: whether the pane shows now, and what a click does.
function paneLabel(pane: string, shown: boolean) {
  return toggleLabel(`${pane}: ${shown ? 'expanded' : 'collapsed'}`, shown ? 'collapse to a rail' : 'pin open')
}

function flatten(nodes: TreeNode[]): RepoNode[] {
  return nodes.flatMap((node) => (node.kind === 'repo' ? [node] : flatten(node.children)))
}
