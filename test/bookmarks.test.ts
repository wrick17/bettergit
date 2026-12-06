import { afterAll, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { promises as fs, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import * as configModule from '../src/main/config'
import { cleanup } from './helpers'

const roots: string[] = []
afterAll(() => {
  for (const dir of roots) cleanup(dir)
})

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

test('normalizeConfig validates security-scoped bookmarks and ignores invalid entries', () => {
  const normalized = configModule.normalizeConfig({
    sources: ['/tmp/repo'],
    bookmarks: {
      '/tmp/repo': 'Ym9va21hcms=',
      '': 'empty-key',
      '/tmp/null\0': 'bad-key',
      '/tmp/newline': 'bad\nvalue',
      '/tmp/empty': '',
      '/tmp/num': 123,
    },
  })
  expect(normalized.bookmarks).toEqual({ '/tmp/repo': 'Ym9va21hcms=' })
  expect(configModule.normalizeConfig({}).bookmarks).toBeUndefined()
})

test('pruneBookmarks keeps source, ancestor, and lastCloneDirectory bookmarks and drops removed ones', () => {
  const bookmarks = {
    '/Users/dev/Projects': 'parent-bm',
    '/Users/dev/Other': 'other-bm',
    '/Users/dev/Clones': 'clone-bm',
    '/Users/dev/Standalone': 'standalone-bm',
  }
  expect(configModule.pruneBookmarks(
    bookmarks,
    ['/Users/dev/Projects/app', '/Users/dev/Standalone'],
    '/Users/dev/Clones',
  )).toEqual({
    '/Users/dev/Projects': 'parent-bm',
    '/Users/dev/Clones': 'clone-bm',
    '/Users/dev/Standalone': 'standalone-bm',
  })
  expect(configModule.pruneBookmarks({ '/Users/dev/Other': 'other-bm' }, [], null)).toBeUndefined()
})

test('createBookmarkAccess activates, replaces without leaking, and releases all bookmarks', () => {
  const stopped: string[] = []
  const started: string[] = []
  const access = configModule.createBookmarkAccess((bookmark) => {
    started.push(bookmark)
    if (bookmark === 'bad') throw new Error('corrupt bookmark')
    return () => stopped.push(bookmark)
  })

  expect(access.activate('/tmp/a', undefined)).toBe(false)
  expect(access.activate('/tmp/bad', 'bad')).toBe(false)
  expect(access.activate('/tmp/a', 'bm-1')).toBe(true)
  expect(access.activate('/tmp/a', 'bm-2')).toBe(true)
  expect(stopped).toEqual(['bm-1'])
  expect(access.count()).toBe(1)

  access.activateAll({ '/tmp/b': 'bm-b', '/tmp/c': 'bm-c' })
  expect(access.count()).toBe(3)
  access.release('/tmp/b')
  expect(stopped).toEqual(['bm-1', 'bm-b'])
  expect(access.count()).toBe(2)

  access.releaseAll()
  expect(stopped).toEqual(['bm-1', 'bm-b', 'bm-2', 'bm-c'])
  expect(access.count()).toBe(0)
})

test('main process persists and activates security-scoped bookmarks across pick, clone, remove, and config updates', async () => {
  const root = await makeTemp('bettergit-bookmarks-')
  const sourceDir = path.join(root, 'work')
  const cloneParent = path.join(root, 'clones')
  await fs.mkdir(sourceDir, { recursive: true })
  await fs.mkdir(cloneParent, { recursive: true })

  const active = new Set<string>()
  const stopped: string[] = []
  const dialogReplies: Array<{ canceled: boolean; filePaths: string[]; bookmarks?: string[] }> = [
    { canceled: false, filePaths: [sourceDir], bookmarks: ['bm-source'] },
    { canceled: false, filePaths: [cloneParent], bookmarks: ['bm-parent'] },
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
    'node:path': path,
    'node:fs': { statSync, mkdirSync: () => {} },
    'node:fs/promises': { writeFile: fs.writeFile },
    './config': configModule,
    './repo-lock': { canonicalRepoPath: (p: string) => p, registerRepoLockPaths: () => {}, repoLockSnapshot: () => ({ seq: 0, holders: {} }), subscribeRepoLocks: () => () => {}, withCloneActivity: (fn: () => Promise<unknown>) => fn(), withRepoLock: () => {} },
    './git/ops': { clone: async (_url: string, dest: string) => { await fs.mkdir(path.join(dest, '.git'), { recursive: true }) } },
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
    process: { argv: [] },
    module,
    exports: module.exports,
    testConfig: configModule.normalizeConfig({}),
    require: (id: string) => imports[id] ?? {},
  })

  await handlers.get('sources:pick')!({})
  expect([...active]).toEqual(['bm-source'])

  // Renderer cannot overwrite or inject bookmarks via config:update.
  await handlers.get('config:update')!({}, { bookmarks: { '/etc': 'forged' } })
  const savedAfterUpdate = await configModule.loadConfig(path.join(root, 'config.json'))
  expect(savedAfterUpdate.bookmarks).toEqual({ [sourceDir]: 'bm-source' })

  const pickedParent = await handlers.get('folder:pick')!({})
  expect(pickedParent).toBe(cloneParent)
  expect(active.has('bm-parent')).toBe(true)

  const cloned = await handlers.get('clone')!({}, 'https://example.com/demo.git', cloneParent)
  expect(cloned).toBe(path.join(cloneParent, 'demo'))
  const savedAfterClone = await configModule.loadConfig(path.join(root, 'config.json'))
  expect(savedAfterClone.bookmarks).toEqual({
    [sourceDir]: 'bm-source',
    [cloneParent]: 'bm-parent',
  })

  await handlers.get('sources:remove')!({}, sourceDir)
  expect(stopped).toContain('bm-source')
  const savedAfterRemove = await configModule.loadConfig(path.join(root, 'config.json'))
  expect(savedAfterRemove.bookmarks).toEqual({ [cloneParent]: 'bm-parent' })

  app.emit('will-quit')
  expect([...active]).toEqual([])
  expect(stopped).toContain('bm-parent')
})
