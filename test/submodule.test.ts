import { afterAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveOpenTarget } from '../src/main/editor'
import { discardPaths } from '../src/main/git/ops'
import { parseStatus, readStatus } from '../src/main/git/status'
import { cleanup } from './helpers'

const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'bettergit-submodule-')))
afterAll(() => cleanup(root))

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' })
}

function makeSubmoduleRepo(name: string) {
  const dir = path.join(root, name)
  const sub = path.join(dir, 'sub')
  const main = path.join(dir, 'main')
  mkdirSync(sub, { recursive: true })
  mkdirSync(main, { recursive: true })
  git(sub, 'init', '-q')
  git(sub, 'config', 'user.email', 'test@example.com')
  git(sub, 'config', 'user.name', 'Test')
  writeFileSync(path.join(sub, 'file.txt'), 'initial\n')
  git(sub, 'add', '.')
  git(sub, 'commit', '-q', '-m', 'init sub')

  git(main, 'init', '-q')
  git(main, 'config', 'user.email', 'test@example.com')
  git(main, 'config', 'user.name', 'Test')
  writeFileSync(path.join(main, 'app.txt'), 'hello\n')
  git(main, 'add', '.')
  git(main, 'commit', '-q', '-m', 'init main')
  git(main, 'submodule', 'add', '-q', sub, 'mysub')
  git(main, 'commit', '-q', '-m', 'add submodule')
  return { dir, sub, main, subPath: path.join(main, 'mysub') }
}

test('parseStatus marks submodule entries and leaves regular files unmarked', () => {
  const out = [
    '1 .M SC.. 160000 160000 160000 aaaa aaaa mysub',
    '1 .D S... 160000 160000 000000 bbbb bbbb deleted-sub',
    '1 .M N... 100644 100644 100644 cccc cccc src/app.ts',
    '',
  ].join('\0')
  const status = parseStatus(out)
  expect(status.changes).toEqual([
    { path: 'mysub', originalPath: undefined, kind: 'modified', staged: false, unstaged: true, conflicted: false, submodule: true },
    { path: 'deleted-sub', originalPath: undefined, kind: 'deleted', staged: false, unstaged: true, conflicted: false, submodule: true },
    { path: 'src/app.ts', originalPath: undefined, kind: 'modified', staged: false, unstaged: true, conflicted: false },
  ])
})

test('discardPaths resets moved, dirty, and deleted submodules alongside regular files', async () => {
  const { main, subPath } = makeSubmoduleRepo('discard')
  const pinnedHead = git(subPath, 'rev-parse', 'HEAD').trim()

  // Moved submodule HEAD + dirty regular file in one discard call.
  writeFileSync(path.join(subPath, 'file.txt'), 'next commit\n')
  git(subPath, 'add', '.')
  git(subPath, 'commit', '-q', '-m', 'advance sub')
  writeFileSync(path.join(main, 'app.txt'), 'edited\n')
  expect((await readStatus(main)).changes.find((c) => c.path === 'mysub')?.submodule).toBe(true)

  await discardPaths(main, ['mysub', 'app.txt'])
  expect(git(subPath, 'rev-parse', 'HEAD').trim()).toBe(pinnedHead)
  expect(readFileSync(path.join(main, 'app.txt'), 'utf8')).toBe('hello\n')
  expect((await readStatus(main)).changes).toEqual([])

  // Dirty tracked file inside submodule.
  writeFileSync(path.join(subPath, 'file.txt'), 'dirty\n')
  await discardPaths(main, ['mysub'])
  expect(readFileSync(path.join(subPath, 'file.txt'), 'utf8')).toBe('initial\n')
  expect((await readStatus(main)).changes).toEqual([])

  // Deleted submodule working tree folder.
  rmSync(subPath, { recursive: true, force: true })
  expect((await readStatus(main)).changes.find((c) => c.path === 'mysub')?.kind).toBe('deleted')
  await discardPaths(main, ['mysub'])
  expect(readFileSync(path.join(subPath, 'file.txt'), 'utf8')).toBe('initial\n')
  expect((await readStatus(main)).changes).toEqual([])
})

test('resolveOpenTarget allows tracked submodule folders and rejects plain dirs, untracked nested repos, and deleted submodules', async () => {
  const { main, subPath } = makeSubmoduleRepo('open-target')
  expect(await resolveOpenTarget(main, 'mysub')).toBe(subPath)

  mkdirSync(path.join(main, 'plain-dir'), { recursive: true })
  await expect(resolveOpenTarget(main, 'plain-dir')).rejects.toThrow('Not a regular file')

  const nested = path.join(main, 'untracked-repo')
  mkdirSync(nested, { recursive: true })
  git(nested, 'init', '-q')
  await expect(resolveOpenTarget(main, 'untracked-repo')).rejects.toThrow('Not a regular file')

  rmSync(subPath, { recursive: true, force: true })
  await expect(resolveOpenTarget(main, 'mysub')).rejects.toThrow('Not in the working copy')
})

test('discardPaths reports untracked files left inside a submodule without deleting them', async () => {
  const { main, subPath } = makeSubmoduleRepo('untracked-inside')
  const untracked = path.join(subPath, 'keep-me.txt')
  writeFileSync(untracked, 'do not delete\n')
  await expect(discardPaths(main, ['mysub'])).rejects.toThrow('untracked files')
  expect(readFileSync(untracked, 'utf8')).toBe('do not delete\n')
})

test('discardPaths reports a clear error for a gitlink missing from .gitmodules', async () => {
  const { main, subPath } = makeSubmoduleRepo('orphan')
  rmSync(path.join(main, '.gitmodules'))
  git(main, 'add', '-A')
  git(main, 'commit', '-q', '-m', 'drop gitmodules')
  writeFileSync(path.join(subPath, 'file.txt'), 'orphan commit\n')
  git(subPath, 'add', '.')
  git(subPath, 'commit', '-q', '-m', 'advance orphan')
  await expect(discardPaths(main, ['mysub'])).rejects.toThrow('.gitmodules')
})
