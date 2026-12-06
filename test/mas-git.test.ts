import { afterAll, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { chmodSync, promises as fs, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import * as configModule from '../src/main/config'
import { buildMasSshCommand, configureGitRuntime, git, gitRaw, resolveGitRuntime } from '../src/main/git/exec'
import { cleanup } from './helpers'

const roots: string[] = []
afterAll(() => {
  configureGitRuntime(null)
  for (const dir of roots) cleanup(dir)
})

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

test('resolveGitRuntime resolves bundled git only when mas is true and the binary exists', async () => {
  const res = await makeTemp('bettergit-mas-res-')
  expect(resolveGitRuntime(false, res)).toBeNull()
  expect(resolveGitRuntime(true, undefined)).toBeNull()
  expect(resolveGitRuntime(true, res)).toBeNull()

  const binDir = path.join(res, 'git/bin')
  const tplDir = path.join(res, 'git/share/git-core/templates')
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(tplDir, { recursive: true })
  await fs.writeFile(path.join(binDir, 'git'), '#!/bin/sh\n')

  expect(resolveGitRuntime(true, res)).toEqual({
    bin: path.join(binDir, 'git'),
    execPath: path.join(res, 'git/libexec/git-core'),
    templateDir: tplDir,
  })
})

test('buildMasSshCommand handles container-only and user-granted ~/.ssh modes safely', async () => {
  const dir = await makeTemp('bettergit-mas-ssh-')
  const knownHosts = path.join(dir, 'user data/known_hosts')
  expect(buildMasSshCommand({})).toBeNull()
  expect(buildMasSshCommand({ knownHostsFile: knownHosts })).toBe(
    `/usr/bin/ssh -F /dev/null -o UserKnownHostsFile='${knownHosts}' -o StrictHostKeyChecking=accept-new`,
  )

  const sshDir = path.join(dir, "user's .ssh")
  await fs.mkdir(sshDir, { recursive: true })
  const quotedSshDir = sshDir.replace(/'/g, `'\\''`)
  await fs.writeFile(path.join(sshDir, 'id_ed25519'), '')
  expect(buildMasSshCommand({ knownHostsFile: knownHosts, sshDir })).toBe(
    `/usr/bin/ssh -F /dev/null -o UserKnownHostsFile='${knownHosts}' -o StrictHostKeyChecking=accept-new -i '${path.join(quotedSshDir, 'id_ed25519')}'`,
  )

  await fs.writeFile(path.join(sshDir, 'config'), '')
  await fs.writeFile(path.join(sshDir, 'known_hosts'), '')
  expect(buildMasSshCommand({ knownHostsFile: knownHosts, sshDir })).toBe(
    `/usr/bin/ssh -F '${path.join(quotedSshDir, 'config')}' -o UserKnownHostsFile='${path.join(quotedSshDir, 'known_hosts')}'`,
  )
})

test('configureGitRuntime routes git and gitRaw through bundled git and MAS environment variables', async () => {
  const dir = await makeTemp('bettergit-mas-exec-')
  const binDir = path.join(dir, 'git/bin')
  const execDir = path.join(dir, 'git/libexec/git-core')
  const tplDir = path.join(dir, 'git/share/git-core/templates')
  const repoDir = path.join(dir, 'repo')
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(execDir, { recursive: true })
  await fs.mkdir(tplDir, { recursive: true })
  await fs.mkdir(repoDir, { recursive: true })

  const fakeGit = path.join(binDir, 'git')
  await fs.writeFile(
    fakeGit,
    '#!/bin/sh\nprintf "%s|%s|%s|%s\\n" "$GIT_EXEC_PATH" "$GIT_TEMPLATE_DIR" "$GIT_CONFIG_GLOBAL" "$GIT_SSH_COMMAND"\n',
  )
  chmodSync(fakeGit, 0o755)

  configureGitRuntime({
    bin: fakeGit,
    execPath: execDir,
    templateDir: tplDir,
    knownHostsFile: path.join(dir, 'known_hosts'),
    gitConfigGlobal: path.join(dir, '.gitconfig'),
  })

  try {
    const out = (await git(repoDir, ['--version'])).trim()
    expect(out).toBe(
      `${execDir}|${tplDir}|${path.join(dir, '.gitconfig')}|/usr/bin/ssh -F /dev/null -o UserKnownHostsFile='${path.join(dir, 'known_hosts')}' -o StrictHostKeyChecking=accept-new`,
    )
    const raw = await gitRaw(repoDir, ['--version'])
    expect(raw.code).toBe(0)
    expect(raw.stdout.toString('utf8').trim()).toBe(out)
  } finally {
    configureGitRuntime(null)
  }
})

test('main process manages sandbox:pick, sandbox:clear, and rejects forged sandboxAccess in config:update', async () => {
  const root = await makeTemp('bettergit-mas-ipc-')
  const sshDir = path.join(root, '.ssh')
  const gitconfigFile = path.join(root, '.gitconfig')
  await fs.mkdir(sshDir, { recursive: true })
  await fs.writeFile(gitconfigFile, '[user]\n\tname = Test\n')

  const active = new Set<string>()
  const stopped: string[] = []
  const runtimes: unknown[] = []
  const dialogReplies = [
    { canceled: false, filePaths: [sshDir], bookmarks: ['bm-ssh'] },
    { canceled: false, filePaths: [gitconfigFile], bookmarks: ['bm-gitconfig'] },
  ]
  const handlers = new Map<string, (...args: any[]) => Promise<unknown>>()
  const app = Object.assign(new EventEmitter(), {
    setName: () => {},
    commandLine: { getSwitchValue: () => '' },
    getPath: () => root,
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise<void>(() => {}),
    startAccessingSecurityScopedResource: (bookmark: string) => {
      active.add(bookmark)
      return () => {
        active.delete(bookmark)
        stopped.push(bookmark)
      }
    },
  })

  const compiled = await Bun.build({
    entrypoints: [new URL('../src/main/index.ts', import.meta.url).pathname],
    format: 'cjs', target: 'node', external: ['*'],
  })
  expect(compiled.success).toBe(true)
  const module = { exports: {} }
  const updaterStub = { state: () => ({ kind: 'idle' }), check: async () => {}, update: async () => {}, install: () => null, openPage: async () => {}, watch: () => {}, start: () => {} }
  const imports: Record<string, unknown> = {
    electron: {
      app,
      ipcMain: { handle: (channel: string, handler: (...args: any[]) => Promise<unknown>) => handlers.set(channel, handler) },
      dialog: { showOpenDialog: async () => dialogReplies.shift() ?? { canceled: true, filePaths: [] } },
      BrowserWindow: { fromWebContents: () => ({}), getAllWindows: () => [] },
      Menu: { setApplicationMenu: () => {} },
      nativeTheme: {},
    },
    'node:os': { homedir: () => root, userInfo: () => ({ homedir: root }) },
    'node:path': path,
    'node:fs': { statSync, mkdirSync: () => {} },
    'node:fs/promises': { writeFile: fs.writeFile },
    './config': configModule,
    './git/exec': {
      configureGitRuntime: (runtime: unknown) => runtimes.push(runtime),
      resolveGitRuntime: () => ({ bin: '/res/git/bin/git', execPath: '/res/git/libexec/git-core' }),
    },
    './repo-lock': { canonicalRepoPath: (p: string) => p, registerRepoLockPaths: () => {}, repoLockSnapshot: () => ({ seq: 0, holders: {} }), subscribeRepoLocks: () => () => {}, withCloneActivity: (fn: () => Promise<unknown>) => fn(), withRepoLock: () => {} },
    './git/ops': {},
    './git/dirty': { DirtyCounter: class {} },
    './watch': { SourceWatcher: class { async watch() {} async stop() {} } },
    './background': { BackgroundFetcher: class { start() {} stop() {} } },
    './menu': { buildMenu: () => [] },
    './avatar': { avatars: () => async () => null },
    './updater': { createUpdater: () => updaterStub },
    './command-log': { commandLogPath: () => null, logAction: (_c: string, _r: string, fn: () => unknown) => fn(), openCommandLog: () => {} },
    './scan': { flattenRepos: () => [], isRepo: async () => false, repoNode: async () => ({}), scanFolder: async () => null },
  }

  runInNewContext(await compiled.outputs[0].text() + '\nconfig = testConfig; registerIpc()', {
    process: { argv: [], mas: true },
    module,
    exports: module.exports,
    testConfig: configModule.normalizeConfig({}),
    require: (id: string) => imports[id] ?? {},
  })

  await handlers.get('sandbox:pick')!({}, 'ssh')
  await handlers.get('sandbox:pick')!({}, 'gitconfig')
  expect([...active]).toEqual(['bm-ssh', 'bm-gitconfig'])

  // Renderer cannot overwrite sandboxAccess via config:update.
  await handlers.get('config:update')!({}, { sandboxAccess: { ssh: { path: '/etc', bookmark: 'forged' } } })
  const saved = await configModule.loadConfig(path.join(root, 'config.json'))
  expect(saved.sandboxAccess).toEqual({
    ssh: { path: sshDir, bookmark: 'bm-ssh' },
    gitconfig: { path: gitconfigFile, bookmark: 'bm-gitconfig' },
  })
  expect(runtimes.at(-1)).toMatchObject({
    bin: '/res/git/bin/git',
    sshDir,
    gitConfigGlobal: gitconfigFile,
  })

  await handlers.get('sandbox:clear')!({}, 'ssh')
  expect(stopped).toContain('bm-ssh')
  const cleared = await configModule.loadConfig(path.join(root, 'config.json'))
  expect(cleared.sandboxAccess).toEqual({
    gitconfig: { path: gitconfigFile, bookmark: 'bm-gitconfig' },
  })
  expect(runtimes.at(-1)).not.toHaveProperty('sshDir')
})
