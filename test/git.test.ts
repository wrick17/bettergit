import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { git, gitRaw } from '../src/main/git/exec'
import { logAction, openCommandLog } from '../src/main/command-log'
import { applyHunk, parseHunk, type HunkRequest } from '../src/main/git/hunks'
import { loadConflict, previewConflict, saveConflict } from '../src/main/git/conflict'
import { commitDiff, compare, detectMoves, filePatch, LARGE_DIFF_FILES, listOnly, parseDiff, readImage, workingDiff, type DiffFile } from '../src/main/git/diff'
import { readStagedFile, writeStagedFile } from '../src/main/git/index-file'
import { DirtyCounter } from '../src/main/git/dirty'
import { readHistory, fileHistory, readAuthors, searchHistory, commitDetails, commitRefs, parseNumstat } from '../src/main/git/history'
import { readStatus } from '../src/main/git/status'
import { readBranches, switchBranch, createBranch, branchFromCommit, readStashes, createBackupRef, restoreBackup, stagePaths, unstagePaths, commit, readWorktrees, checkoutDetached, pull, pullFrom, resetToUpstream, cherryPick, stashAction } from '../src/main/git/ops'
import { deleteUntracked, deleteWithWitness, discardPaths, fetchAll, push, stashPush } from '../src/main/git/ops'
import { branchUnmerged, deleteBranch, renameBranch, setUpstream, unsetUpstream } from '../src/main/git/ops'
import { abortOperation, continueOperation, deleteRemoteBranch, mergeBranch, rebaseBranch } from '../src/main/git/ops'
import { DEFAULT_CONFIG, saveConfig } from '../src/main/config'
import { cleanup, freshSample } from './helpers'
import type { ConflictFingerprint } from '../src/shared/conflict'

let root: string
const repo = (...parts: string[]) => path.join(root, ...parts)

beforeAll(async () => {
  root = await freshSample()
})
afterAll(() => cleanup(root))

describe('command log', () => {
  test('logs each command as it starts and ends, with failures, but no output, input or credentials', async () => {
    const dir = repo('work/acme/web-app')
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'bettergit-log-')), 'logs', 'git-commands.log')
    openCommandLog(file)
    try {
      await git(dir, ['hash-object', '--stdin'], { input: 'secret file body' })
      await expect(git(dir, ['rev-parse', 'https://me:hunter2@example.com/x.git', 'a\nb'])).rejects.toThrow()
      expect((await gitRaw(dir, ['cat-file', '-e', 'ghp_' + 'a'.repeat(36)])).code).not.toBe(0)
      await expect(logAction('repo:stage', dir, () => Promise.reject(new Error('doc.txt still has conflict markers.')))).rejects.toThrow()
    } finally {
      openCommandLog(null)
    }
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n')
    // Ids count across the process, so only their kind and the start or end of each are compared.
    expect(lines.map((line) => line.split(' ').slice(1, 3).join(' ').replace(/#\d+/, ''))).toEqual([
      'git start', 'git exit=0', 'git start', 'git exit=128', 'git start', 'git exit=128', 'action start', 'action failed',
    ])
    const log = lines.join('\n')
    expect(log).toContain('args=["hash-object","--stdin"] in=16B')
    expect(log).toContain('args=["rev-parse","https://***@example.com/x.git","a\\nb"]')
    expect(log).toMatch(/err=\d+B/)
    expect(log).toContain('start repo:stage')
    expect(log).toMatch(/failed \d+ms err=\d+B/)
    for (const secret of ['secret file body', 'hunter2', 'ghp_aaaa']) expect(log).not.toContain(secret)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  test('keeps commit messages and failing hook output out of command and action records', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-log-private-'))
    const file = path.join(dir, 'git-commands.log')
    try {
      await git(dir, ['init', '-q'])
      await git(dir, ['config', 'user.name', 'Test'])
      await git(dir, ['config', 'user.email', 'test@example.com'])
      await git(dir, ['config', 'core.hooksPath', path.join(dir, '.git/hooks')])
      writeFileSync(path.join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\nprintf "private source body\\n" >&2\nexit 1\n', { mode: 0o755 })
      openCommandLog(file)
      await expect(logAction('repo:commit', dir, () => git(dir, ['commit', '--allow-empty', '-m', 'private commit message']))).rejects.toThrow('private source body')
    } finally {
      openCommandLog(null)
    }
    try {
      const log = readFileSync(file, 'utf8')
      expect(log).toContain('"-m","***"')
      expect(log).toContain('exit=1')
      expect(log).toMatch(/action#\d+ failed \d+ms err=\d+B/)
      expect(log).not.toContain('private commit message')
      expect(log).not.toContain('private source body')
    } finally {
      cleanup(dir)
    }
  })
})

describe('status', () => {
  test('reports staged, unstaged, deleted, untracked, and paths with spaces', async () => {
    const status = await readStatus(repo('work/acme/web-app'))
    const summary = status.changes.map((change) => `${change.kind}:${change.staged ? 'S' : ''}${change.unstaged ? 'U' : ''}:${change.path}`)
    expect(summary).toContain('modified:S:src/app.ts')
    expect(summary).toContain('modified:U:src/app.ts')
    expect(summary).toContain('deleted:U:CHANGELOG.md')
    expect(summary).toContain('untracked:U:src/scratch.ts')
    expect(status.head).toBe('main')
  })

  test('reads ahead and behind counts against the upstream', async () => {
    const status = await readStatus(repo('work/acme/api-service'))
    expect(status.upstream).toBe('origin/main')
    expect([status.ahead, status.behind]).toEqual([2, 1])
  })

  test('marks merge conflicts and detached and unborn HEADs', async () => {
    const conflict = await readStatus(repo('work/acme/conflict-demo'))
    expect(conflict.changes.some((change) => change.conflicted && change.path === 'config.txt')).toBe(true)
    expect((await readStatus(repo('work/personal/detached-head'))).detached).toBe(true)
    const unborn = await readStatus(repo('work/personal/empty-repo'))
    expect(unborn.headHash).toBeNull()
  })
})

describe('history and diffs', () => {
  test('pages history and includes refs and merges', async () => {
    const first = await readHistory(repo('work/acme/web-app'), 0, 10)
    expect(first).toHaveLength(10)
    const merge = (await readHistory(repo('work/acme/web-app'), 0, 100)).find((commit) => commit.subject.startsWith('Merge branch'))
    expect(merge?.parents).toHaveLength(2)
    const second = await readHistory(repo('work/acme/web-app'), 10, 10)
    expect(second[0].hash).not.toBe(first[0].hash)
  })

  test('file history follows a rename', async () => {
    const commits = await fileHistory(repo('work/acme/web-app'), 'docs-readme.md')
    expect(commits.map((commit) => commit.subject)).toContain('docs: rename readme')
    expect(commits.map((commit) => commit.subject)).toContain('docs: fix typo in readme')
  })

  test('detects a block moved across files in one commit', async () => {
    const history = await readHistory(repo('work/acme/web-app'), 0, 5)
    const refactor = history.find((commit) => commit.subject === 'refactor: move formatTime into app')
    expect(refactor).toBeDefined()
    const moves = detectMoves(await commitDiff(repo('work/acme/web-app'), refactor!.hash))
    expect(moves.length).toBeGreaterThan(0)
    const [move] = moves
    const fromFile = move.from[0].file
    const toFile = move.to[0].file
    expect(fromFile).not.toBe(toFile)
  })

  test('detects an uncommitted move from app.ts to format.ts', async () => {
    const files = await workingDiff(repo('work/acme/web-app'), false)
    const moves = detectMoves(files)
    expect(moves.length).toBeGreaterThan(0)
  })

  test('commitDiff parses a root commit as additions only', async () => {
    const root0 = (await readHistory(repo('work/personal/detached-head'), 0, 10)).at(-1)!
    const files = await commitDiff(repo('work/personal/detached-head'), root0.hash)
    expect(files[0].status).toBe('added')
  })

  test('filters history by exact author names, with paging, search, and regex characters kept literal', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-authors-'))
    await git(dir, ['init', '-q', '-b', 'main'])
    for (const [name, subject] of [['Ann', 'fix: one'], ['JoAnn', 'fix: two'], ['A.n (x)', 'feat: three'], ['Ann', 'feat: four']]) {
      await git(dir, ['-c', `user.name=${name}`, '-c', 'user.email=a@example.com', '-c', 'grep.patternType=perl', 'commit', '-q', '--allow-empty', '-m', subject])
    }
    const subjects = (commits: { subject: string }[]) => commits.map((commit) => commit.subject)
    // "Ann" must not match "JoAnn", and "A.n" must not match "Ann" as a regex would.
    expect(subjects(await readHistory(dir, 0, 10, ['Ann']))).toEqual(['feat: four', 'fix: one'])
    expect(subjects(await readHistory(dir, 1, 10, ['Ann']))).toEqual(['fix: one'])
    expect(subjects(await readHistory(dir, 0, 10, ['A.n (x)', 'JoAnn']))).toEqual(['feat: three', 'fix: two'])
    expect(subjects(await searchHistory(dir, 'FIX', ['Ann', 'A.n (x)']))).toEqual(['fix: one'])
    expect(await readAuthors(dir)).toEqual([{ name: 'Ann', count: 2 }, { name: 'A.n (x)', count: 1 }, { name: 'JoAnn', count: 1 }])
  })

  test('lists each stash once directly above its base, never its index or untracked commits, and pages by commits only', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-stash-history-'))
    try {
      const write = (text: string, file = 'a.txt') => writeFileSync(path.join(dir, file), text)
      const head = async () => (await git(dir, ['rev-parse', 'HEAD'])).trim()
      await git(dir, ['init', '-q', '-b', 'main'])
      await git(dir, ['config', 'user.name', 'Ann'])
      await git(dir, ['config', 'user.email', 'a@example.com'])
      write('one\n')
      await git(dir, ['add', '.'])
      await git(dir, ['commit', '-qm', 'c1'])
      await git(dir, ['checkout', '-qb', 'side'])
      write('side\n')
      await git(dir, ['commit', '-qam', 's1'])
      const s1 = await head()
      write('stash a\n')
      await git(dir, ['stash', 'push', '-q', '-m', 'A'])
      await git(dir, ['checkout', '-q', 'main'])
      await git(dir, ['-c', 'user.name=Bob', 'commit', '-q', '--allow-empty', '-m', 'c2'])
      const c2 = await head()
      // B has an index commit and an untracked-files commit, which must stay out of History.
      write('staged\n')
      await git(dir, ['add', 'a.txt'])
      write('unstaged\n')
      write('new\n', 'new.txt')
      await git(dir, ['-c', 'user.name=Bob', 'stash', 'push', '-q', '-u', '-m', 'B'])
      const internal = [(await git(dir, ['rev-parse', 'stash@{0}^2'])).trim(), (await git(dir, ['rev-parse', 'stash@{0}^3'])).trim()]

      const rows = await readHistory(dir, 0, 10)
      const stashes = rows.filter((row) => row.stash)
      expect(stashes.map((row) => [row.stash, row.subject, row.parents]).sort()).toEqual([['stash@{0}', 'On main: B', [c2]], ['stash@{1}', 'On side: A', [s1]]])
      for (const stash of stashes) expect(rows[rows.indexOf(stash) + 1].hash).toBe(stash.parents[0])
      expect(rows.filter((row) => !row.stash)).toHaveLength(3)
      expect(rows.some((row) => internal.includes(row.hash) || /^(index on|untracked files on) /.test(row.subject))).toBe(false)

      // Offsets count Git's commits, so two pages hold every commit and every stash exactly once.
      const pages = [...await readHistory(dir, 0, 1), ...await readHistory(dir, 1, 10)]
      expect(pages.filter((row) => !row.stash).map((row) => row.hash)).toEqual(rows.filter((row) => !row.stash).map((row) => row.hash))
      expect(pages.filter((row) => row.stash).map((row) => row.stash).sort()).toEqual(['stash@{0}', 'stash@{1}'])

      // A stash shows only with its base: hiding the branch that alone reaches it hides it too.
      expect((await readHistory(dir, 0, 10, [], ['refs/heads/side'])).filter((row) => row.stash).map((row) => row.stash)).toEqual(['stash@{0}'])
      expect((await readHistory(dir, 0, 10, ['Bob'])).map((row) => row.subject)).toEqual(['On main: B', 'c2'])
      expect((await searchHistory(dir, 'On')).some((row) => row.stash)).toBe(false)

      const [b, a] = ['stash@{0}', 'stash@{1}'].map((name) => stashes.find((row) => row.stash === name)!.hash)
      // A stash's diff and stats run from its base to its saved files, one patch per file, with untracked files added.
      const changes = async (hash: string) => (await commitDiff(dir, hash)).map((file) => [file.newPath ?? file.oldPath, file.status])
      expect(await changes(b)).toEqual([['a.txt', 'modified'], ['new.txt', 'added']])
      expect(await commitDetails(dir, b)).toMatchObject({ parents: [c2], stats: { files: 2, additions: 2, deletions: 1 } })

      // Apply, pop and drop act only on the stash History listed, and every call takes only a real stash action and a
      // stash@{n} name. A refused pop or drop keeps every stash.
      for (const action of ['apply', 'pop', 'drop'] as const) await expect(stashAction(dir, action, 'stash@{0}', a)).rejects.toThrow('changed since History listed it')
      await expect(stashAction(dir, 'apply', 'stash@{0}', 'HEAD')).rejects.toThrow('Invalid commit hash.')
      expect((await readStashes(dir)).map((stash) => stash.message)).toEqual(['On main: B', 'On side: A'])
      await expect(stashAction(dir, 'show' as 'pop', 'stash@{0}')).rejects.toThrow('Unknown stash action')
      for (const ref of ['stash@{0}^', '--index', 'HEAD']) await expect(stashAction(dir, 'apply', ref)).rejects.toThrow('Invalid stash')
      await stashAction(dir, 'apply', 'stash@{0}', b)
      expect(readFileSync(path.join(dir, 'new.txt'), 'utf8')).toBe('new\n')
      expect((await readStashes(dir)).map((stash) => stash.message)).toEqual(['On main: B', 'On side: A'])
      await git(dir, ['stash', 'drop', '-q', 'stash@{0}'])

      // A stash of untracked files only shows them as added, not deleted.
      await git(dir, ['checkout', '--', 'a.txt'])
      await git(dir, ['stash', 'push', '-q', '-u', '-m', 'C'])
      const untrackedOnly = (await git(dir, ['rev-parse', 'stash@{0}'])).trim()
      expect(await changes(untrackedOnly)).toEqual([['new.txt', 'added']])
      expect((await commitDetails(dir, untrackedOnly)).stats).toEqual({ files: 1, additions: 1, deletions: 0 })

      // One commit listed twice in the stash list is one row, named by its newest entry.
      await git(dir, ['stash', 'store', '-m', 'again', a])
      expect((await git(dir, ['stash', 'list', '--format=%H'])).split('\n').filter(Boolean)).toEqual([a, untrackedOnly, a])
      expect((await readHistory(dir, 0, 10)).filter((row) => row.stash).map((row) => [row.stash, row.hash]).sort()).toEqual([['stash@{0}', a], ['stash@{1}', untrackedOnly]])

      // An untracked image in a stash is read from the stash's untracked-files commit.
      writeFileSync(path.join(dir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      await git(dir, ['stash', 'push', '-q', '-u', '-m', 'image'])
      const image = (await git(dir, ['rev-parse', 'stash@{0}'])).trim()
      expect(await readImage(dir, image, 'pic.png')).toBe('data:image/png;base64,iVBORw==')

      // A path deleted from the index and recreated untracked is one modified file, counted once.
      await git(dir, ['rm', '-q', '--cached', 'a.txt'])
      write('recreated\n')
      await git(dir, ['stash', 'push', '-q', '-u', '-m', 'recreated'])
      const recreated = (await git(dir, ['rev-parse', 'stash@{0}'])).trim()
      expect(await changes(recreated)).toEqual([['a.txt', 'modified']])
      expect((await commitDetails(dir, recreated)).stats).toEqual({ files: 1, additions: 1, deletions: 1 })
      // With whitespace ignored, a whitespace-only change there hides as the tracked change does, rather than showing as added.
      await git(dir, ['rm', '-q', '--cached', 'a.txt'])
      write('one \n')
      await git(dir, ['stash', 'push', '-q', '-u', '-m', 'spaced'])
      expect(await commitDiff(dir, (await git(dir, ['rev-parse', 'stash@{0}'])).trim(), 3, true)).toEqual([])

      // A branch's merge commit listed by git stash store stays one ordinary row with both parents.
      await git(dir, ['merge', '-q', '--no-ff', 'side', '-m', 'merge side'])
      const merge = await head()
      await git(dir, ['stash', 'store', '-m', 'merge', merge])
      const merged = await readHistory(dir, 0, 20)
      expect(merged.filter((row) => row.hash === merge).map((row) => [row.stash, row.parents.length])).toEqual([[undefined, 2]])
      expect((await commitDetails(dir, merge)).parents).toHaveLength(2)
    } finally {
      cleanup(dir)
    }
  })
})

describe('ignore whitespace', () => {
  let dir: string
  const names = (files: { newPath: string | null; oldPath: string | null }[]) => files.map((file) => file.newPath ?? file.oldPath)
  const sha = async (rev: string) => (await git(dir, ['rev-parse', rev])).trim()

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'bettergit-ws-'))
    await git(dir, ['init', '-q'])
    await git(dir, ['config', 'user.email', 'test@example.com'])
    await git(dir, ['config', 'user.name', 'Test'])
    const write = (name: string, text: string) => writeFileSync(path.join(dir, name), text)
    write('indent.ts', 'export const one = 1\nexport const two = 2\n')
    write('mixed.ts', 'export function run() {\n  return 1\n}\n')
    write('source.ts', 'export function a() {\n  return 1\n}\n\nexport function block() {\n  const x = compute(1)\n  const y = compute(2)\n  const z = compute(3)\n  return x + y + z\n}\n')
    write('target.ts', 'export const keep = true\n')
    await git(dir, ['add', '-A'])
    await git(dir, ['commit', '-qm', 'base'])
    // Whitespace-only reindent, a real edit beside a whitespace-only edit, and a block moved to another file with deeper indentation.
    write('indent.ts', '  export const one = 1\n  export const two = 2\n')
    write('mixed.ts', 'export function run(flag) {\n\treturn 1\n}\n')
    write('source.ts', 'export function a() {\n  return 1\n}\n')
    write('target.ts', 'export const keep = true\n\nexport function block() {\n    const x = compute(1)\n    const y = compute(2)\n    const z = compute(3)\n    return x + y + z\n}\n')
  })
  afterAll(() => cleanup(dir))

  test('working tree: whitespace-only files drop out, real lines stay with correct numbers, and moves still resolve', async () => {
    expect(names(await workingDiff(dir, false))).toEqual(['indent.ts', 'mixed.ts', 'source.ts', 'target.ts'])
    const on = await workingDiff(dir, false, 3, undefined, true)
    expect(names(on)).toEqual(['mixed.ts', 'source.ts', 'target.ts'])

    const mixed = on.find((file) => file.newPath === 'mixed.ts')!
    const lines = mixed.hunks.flatMap((hunk) => hunk.lines)
    expect(lines.filter((line) => line.type !== 'context').map((line) => `${line.type}:${line.text}`))
      .toEqual(['del:export function run() {', 'add:export function run(flag) {'])
    expect(lines.find((line) => line.text === '\treturn 1')).toMatchObject({ type: 'context', newNo: 2 })

    const moves = detectMoves(on)
    expect(moves).toHaveLength(1)
    const [move] = moves
    expect(on[move.from[0].file].newPath).toBe('source.ts')
    expect(on[move.to[0].file].newPath).toBe('target.ts')
    const fromLine = on[move.from[0].file].hunks[move.from[0].hunk].lines[move.from[0].line]
    expect(fromLine.text).toBe('export function block() {')
    expect(detectMoves(await workingDiff(dir, false))).toHaveLength(1)
  })

  test('staged: the same option hides a whitespace-only staged file', async () => {
    await git(dir, ['add', 'indent.ts'])
    expect(names(await workingDiff(dir, true))).toEqual(['indent.ts'])
    expect(await workingDiff(dir, true, 3, undefined, true)).toEqual([])
  })

  test('commit and compare apply the same option', async () => {
    await git(dir, ['commit', '-qm', 'real edits', '--', 'mixed.ts', 'source.ts', 'target.ts'])
    await git(dir, ['commit', '-qm', 'whitespace only', '--', 'indent.ts'])
    const real = await sha('HEAD~1')
    const whitespace = await sha('HEAD')
    expect(await commitDiff(dir, whitespace, 3, true)).toEqual([])
    expect(names(await commitDiff(dir, whitespace))).toEqual(['indent.ts'])
    expect(names(await commitDiff(dir, real, 3, true))).toEqual(['mixed.ts', 'source.ts', 'target.ts'])
    expect((await compare(dir, real, whitespace, true)).files).toEqual([])
    expect(names((await compare(dir, real, whitespace)).files)).toEqual(['indent.ts'])
  })
})

// Past LARGE_DIFF_FILES files a diff goes to the views as its file list only, and a picked file loads alone by its literal
// paths. Both sides of a rename are passed, so it stays a rename.
describe('large diffs and one-file loads', () => {
  let dir: string
  let base: string
  let head: string
  const names = (files: DiffFile[]) => files.map((file) => `${file.status}:${file.oldPath}>${file.newPath}`)
  const counted = (file: DiffFile) => ({ adds: file.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.type === 'add').length, dels: file.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.type === 'del').length })
  const rename = ['[ab].txt', 'new [ab].txt']
  const QUOTED = ['a"b.txt', 'back\\slash.txt', 'tab\tname.txt', 'line\nbreak.txt', 'ctl\x01.txt']
  const QUOTED_RENAME = ['old"\\q.txt', 'new\tü"q.txt']

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'bettergit-large-'))
    await git(dir, ['init', '-q'])
    await git(dir, ['config', 'user.email', 'test@example.com'])
    await git(dir, ['config', 'user.name', 'Test'])
    const write = (name: string, text: string) => writeFileSync(path.join(dir, name), text)
    const lines = (count: number, tag = '') => Array.from({ length: count }, (_, index) => `line ${index}${tag && index % 3 === 0 ? tag : ''}`).join('\n') + '\n'
    mkdirSync(path.join(dir, 'many'))
    for (let index = 0; index < LARGE_DIFF_FILES; index++) write(`many/f${index}.txt`, lines(6))
    // `[ab].txt` is also a pattern that matches a.txt, which changes in the same commit.
    write('[ab].txt', lines(40))
    write('a.txt', 'a\n')
    // Names git quotes even with core.quotepath=off: a quote, a backslash, control bytes, and a rename between two of them.
    for (const name of QUOTED) write(name, lines(8))
    write(QUOTED_RENAME[0], lines(30))
    await git(dir, ['add', '-A'])
    await git(dir, ['commit', '-qm', 'base'])
    for (let index = 0; index < LARGE_DIFF_FILES; index++) write(`many/f${index}.txt`, lines(6, ' edited'))
    await git(dir, ['mv', '[ab].txt', 'new [ab].txt'])
    write('new [ab].txt', lines(40) + 'one more\n')
    write('a.txt', 'a changed\n')
    for (const name of QUOTED) write(name, lines(8, ' edited'))
    await git(dir, ['mv', QUOTED_RENAME[0], QUOTED_RENAME[1]])
    write(QUOTED_RENAME[1], lines(30) + 'renamed tail\n')
    await git(dir, ['add', '-A'])
    await git(dir, ['commit', '-qm', 'large'])
    base = (await git(dir, ['rev-parse', 'HEAD~1'])).trim()
    head = (await git(dir, ['rev-parse', 'HEAD'])).trim()
  })
  afterAll(() => cleanup(dir))

  test('a diff past the threshold keeps every file and its counts but no hunks; one at the threshold stays whole', async () => {
    const whole = await commitDiff(dir, head)
    expect(whole).toHaveLength(LARGE_DIFF_FILES + 3 + QUOTED.length)
    const list = listOnly(whole)
    expect(list.large).toBe(true)
    expect(list.moves).toEqual([])
    expect(names(list.files)).toEqual(names(whole))
    expect(list.files.every((file) => file.hunks.length === 0)).toBe(true)
    expect(list.files.map((file) => file.counts)).toEqual(whole.map(counted))
    expect(list.files.find((file) => file.newPath === 'new [ab].txt')).toMatchObject({ status: 'renamed', oldPath: '[ab].txt', counts: { adds: 1, dels: 0 } })
    const small = listOnly(whole.slice(0, LARGE_DIFF_FILES))
    expect(small.large).toBeUndefined()
    expect(small.files).toEqual(whole.slice(0, LARGE_DIFF_FILES))
    expect(small.files.some((file) => file.counts)).toBe(false)
    // Compare and the working tree go through the same list.
    expect((await compare(dir, base, head)).large).toBe(true)
    expect(names((await compare(dir, base, head)).files)).toEqual(names(whole))
  })

  test('one file of a commit, a compare or the staged tree loads alone, a rename by both paths, a pattern name literally', async () => {
    const one = (files: DiffFile[]) => names(files)
    expect(one(await commitDiff(dir, head, 3, false, rename))).toEqual(['renamed:[ab].txt>new [ab].txt'])
    expect(one(await commitDiff(dir, head, 3, false, ['[ab].txt']))).toEqual(['deleted:[ab].txt>[ab].txt'])
    expect(one(await commitDiff(dir, head, 3, false, ['a.txt']))).toEqual(['modified:a.txt>a.txt'])
    const picked = await compare(dir, base, head, false, rename)
    expect(picked.large).toBeUndefined()
    expect(one(picked.files)).toEqual(['renamed:[ab].txt>new [ab].txt'])
    expect(picked.files[0].hunks.flatMap((hunk) => hunk.lines).filter((line) => line.type === 'add').map((line) => line.text)).toEqual(['one more'])
    await git(dir, ['reset', '-q', '--soft', base])
    try {
      expect(listOnly(await workingDiff(dir, true)).large).toBe(true)
      expect(one(await workingDiff(dir, true, 3, rename))).toEqual(['renamed:[ab].txt>new [ab].txt'])
      expect(one(await workingDiff(dir, true, 3, 'a.txt'))).toEqual(['modified:a.txt>a.txt'])
    } finally {
      await git(dir, ['reset', '-q', '--soft', head])
    }
    // Quoted names decode to the real names, so a file picked from a large list loads alone by them, a rename by both.
    const listed = listOnly(await commitDiff(dir, head)).files
    for (const name of QUOTED) {
      expect(listed.find((file) => file.newPath === name)).toMatchObject({ status: 'modified', oldPath: name, counts: { adds: 3, dels: 3 } })
      expect(one(await commitDiff(dir, head, 3, false, [name]))).toEqual([`modified:${name}>${name}`])
      expect(one((await compare(dir, base, head, false, [name])).files)).toEqual([`modified:${name}>${name}`])
    }
    expect(listed.find((file) => file.newPath === QUOTED_RENAME[1])).toMatchObject({ status: 'renamed', oldPath: QUOTED_RENAME[0], counts: { adds: 1, dels: 0 } })
    expect(one(await commitDiff(dir, head, 3, false, QUOTED_RENAME))).toEqual([`renamed:${QUOTED_RENAME[0]}>${QUOTED_RENAME[1]}`])
    // With core.quotepath on, git also writes UTF-8 as octal bytes; they decode to the same names.
    const octal = parseDiff(await git(dir, ['-c', 'core.quotepath=on', 'diff-tree', '-p', '--find-renames', '--no-color', head, '--', ...QUOTED_RENAME]))
    expect(octal.map((file) => [file.status, file.oldPath, file.newPath])).toEqual([['renamed', ...QUOTED_RENAME]])
    // An untracked file named like a pattern loads alone, not the file the pattern matches.
    writeFileSync(path.join(dir, '[cd].txt'), 'pattern\n')
    writeFileSync(path.join(dir, 'c.txt'), 'plain\n')
    expect(one(await workingDiff(dir, false, 3, ['[cd].txt']))).toEqual(['added:null>[cd].txt'])
  })

  test('a commit diff only takes a full commit hash, so renderer text never reaches git as an option', async () => {
    await expect(commitDiff(dir, '--output=x')).rejects.toThrow('Invalid commit hash.')
    await expect(commitDiff(dir, 'HEAD')).rejects.toThrow('Invalid commit hash.')
  })
})

describe('operations', () => {
  test('stage, unstage, and commit a file', async () => {
    const dir = repo('work/personal/with-stash')
    writeFileSync(path.join(dir, 'new.ts'), 'export {}\n')
    await stagePaths(dir, ['new.ts'])
    expect((await readStatus(dir)).changes.some((change) => change.path === 'new.ts' && change.staged)).toBe(true)
    await unstagePaths(dir, ['new.ts'], true)
    expect((await readStatus(dir)).changes.some((change) => change.path === 'new.ts' && change.staged)).toBe(false)
    await stagePaths(dir, ['new.ts'])
    await commit(dir, 'feat: add new file\n\nBody text')
    expect((await readHistory(dir, 0, 1))[0].subject).toBe('feat: add new file')
  })

  test('commit --no-verify skips the hooks, and --amend replaces HEAD, keeping its message when none is given', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-amend-'))
    try {
      await git(dir, ['init', '-q'])
      await git(dir, ['config', 'user.email', 'test@example.com'])
      await git(dir, ['config', 'user.name', 'Test'])
      // A global hooks path would hide the repository's own hook.
      await git(dir, ['config', 'core.hooksPath', '.git/hooks'])
      await git(dir, ['config', 'commit.gpgsign', 'false'])
      writeFileSync(path.join(dir, 'a.txt'), 'one\n')
      await git(dir, ['add', 'a.txt'])
      await commit(dir, 'first')
      writeFileSync(path.join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      writeFileSync(path.join(dir, 'a.txt'), 'two\n')
      await git(dir, ['add', 'a.txt'])
      await expect(commit(dir, 'second')).rejects.toThrow()
      await commit(dir, 'second', false, true)
      const count = async () => (await git(dir, ['rev-list', '--count', 'HEAD'])).trim()
      expect(await count()).toBe('2')
      writeFileSync(path.join(dir, 'b.txt'), 'new\n')
      await git(dir, ['add', 'b.txt'])
      const second = (await git(dir, ['rev-parse', 'HEAD'])).trim()
      await expect(commit(dir, '', true, false, second)).rejects.toThrow()
      await commit(dir, '', true, true, second)
      expect(await count()).toBe('2')
      expect((await git(dir, ['log', '-1', '--format=%B'])).trim()).toBe('second')
      expect((await git(dir, ['show', '--name-only', '--format=', 'HEAD'])).trim().split('\n')).toEqual(['a.txt', 'b.txt'])
      rmSync(path.join(dir, '.git/hooks/pre-commit'))
      const amended = (await git(dir, ['rev-parse', 'HEAD'])).trim()
      await commit(dir, 'reworded', true, false, amended)
      expect(await count()).toBe('2')
      expect((await git(dir, ['log', '-1', '--format=%B'])).trim()).toBe('reworded')
      // A commit made elsewhere after the pane read HEAD is never the one amended, and an amend that names no HEAD is refused.
      const shown = (await git(dir, ['rev-parse', 'HEAD'])).trim()
      writeFileSync(path.join(dir, 'c.txt'), 'external\n')
      await git(dir, ['add', 'c.txt'])
      await git(dir, ['commit', '-qm', 'external'])
      const external = (await git(dir, ['rev-parse', 'HEAD'])).trim()
      writeFileSync(path.join(dir, 'a.txt'), 'staged for amend\n')
      await git(dir, ['add', 'a.txt'])
      await expect(commit(dir, 'stale', true, false, shown)).rejects.toThrow(`HEAD is now ${external.slice(0, 7)}, not ${shown.slice(0, 7)}`)
      await expect(commit(dir, 'stale', true)).rejects.toThrow('HEAD is now')
      expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).toBe(external)
      expect((await git(dir, ['log', '-1', '--format=%B'])).trim()).toBe('external')
      expect((await git(dir, ['diff', '--cached', '--name-only'])).trim()).toBe('a.txt')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('unstaging a staged rename restores its original path literally and leaves other staged files', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-rename-'))
    try {
      await git(dir, ['init', '-q'])
      await git(dir, ['config', 'user.email', 'test@example.com'])
      await git(dir, ['config', 'user.name', 'Test'])
      // The original name is also a glob matching a.txt, whose staged edit must stay staged.
      writeFileSync(path.join(dir, '[ab].txt'), 'renamed content\n')
      writeFileSync(path.join(dir, 'a.txt'), 'base\n')
      await git(dir, ['add', '-A'])
      await git(dir, ['commit', '-qm', 'base'])
      writeFileSync(path.join(dir, 'a.txt'), 'staged edit\n')
      await git(dir, ['add', '--', 'a.txt'])
      await git(dir, ['mv', '[ab].txt', 'new.txt'])
      expect((await readStatus(dir)).changes).toContainEqual(expect.objectContaining({ path: 'new.txt', originalPath: '[ab].txt', kind: 'renamed', staged: true }))
      const mode = statSync(path.join(dir, 'new.txt')).mode
      await unstagePaths(dir, ['new.txt'], true)
      expect((await git(dir, ['diff', '--cached', '--name-status'])).trim()).toBe('M\ta.txt')
      expect(readFileSync(path.join(dir, 'new.txt'), 'utf8')).toBe('renamed content\n')
      expect(statSync(path.join(dir, 'new.txt')).mode).toBe(mode)
      expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('staged edit\n')
    } finally {
      cleanup(dir)
    }
  })

  test('stage, unstage, discard and a widened diff act only on a file whose name is also a pattern', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-literal-'))
    const names = ['[ab].txt', 'a.txt', 'b.txt']
    const contents = () => names.map((name) => readFileSync(path.join(dir, name), 'utf8'))
    const cached = async () => (await git(dir, ['diff', '--cached', '--name-only'])).trim()
    try {
      await git(dir, ['init', '-q'])
      await git(dir, ['config', 'user.email', 'test@example.com'])
      await git(dir, ['config', 'user.name', 'Test'])
      for (const name of names) writeFileSync(path.join(dir, name), 'original\n')
      // Before the first commit, unstaging removes index entries.
      await git(dir, ['add', '-A'])
      await unstagePaths(dir, ['[ab].txt'], false)
      expect((await git(dir, ['ls-files'])).trim().split('\n')).toEqual(['a.txt', 'b.txt'])
      await git(dir, ['add', '-A'])
      await git(dir, ['commit', '-qm', 'base'])
      for (const name of names) writeFileSync(path.join(dir, name), 'valuable edit\n')
      expect((await workingDiff(dir, false, 3, '[ab].txt')).map((file) => file.newPath)).toEqual(['[ab].txt'])
      await stagePaths(dir, ['[ab].txt'])
      expect(await cached()).toBe('[ab].txt')
      await git(dir, ['add', 'a.txt', 'b.txt'])
      await unstagePaths(dir, ['[ab].txt'], true)
      expect(await cached()).toBe('a.txt\nb.txt')
      await discardPaths(dir, ['[ab].txt'])
      expect(contents()).toEqual(['original\n', 'valuable edit\n', 'valuable edit\n'])
    } finally {
      cleanup(dir)
    }
  })

  test('delete removes only a file that is still untracked, never a tracked file, folder, ignored file or a path through a symlink', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bettergit-delete-')))
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'bettergit-outside-')))
    try {
      await git(dir, ['init', '-q'])
      await git(dir, ['config', 'user.email', 'test@example.com'])
      await git(dir, ['config', 'user.name', 'Test'])
      writeFileSync(path.join(dir, 'tracked.txt'), 'kept\n')
      writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n')
      await git(dir, ['add', '-A'])
      await git(dir, ['commit', '-qm', 'base'])
      mkdirSync(path.join(dir, 'sub'))
      writeFileSync(path.join(dir, 'sub', 'new [x].txt'), 'scratch\n')
      writeFileSync(path.join(dir, 'ignored.txt'), 'local\n')
      writeFileSync(path.join(outside, 'target.txt'), 'outside\n')
      symlinkSync(outside, path.join(dir, 'linked-dir'))
      symlinkSync(path.join(outside, 'target.txt'), path.join(dir, 'link.txt'))
      await deleteUntracked(dir, 'sub/new [x].txt')
      expect(existsSync(path.join(dir, 'sub', 'new [x].txt'))).toBe(false)
      expect(existsSync(path.join(dir, 'sub'))).toBe(true)
      // A symlink is removed itself, and its target stays.
      await deleteUntracked(dir, 'link.txt')
      expect(existsSync(path.join(dir, 'link.txt'))).toBe(false)
      expect(readFileSync(path.join(outside, 'target.txt'), 'utf8')).toBe('outside\n')
      for (const [file, reason] of [['tracked.txt', /no longer an untracked file/], ['ignored.txt', /no longer an untracked file/],
        ['sub', /no longer an untracked file/], ['linked-dir/target.txt', /untracked file|symbolic link/],
        ['../outside.txt', /inside this repository/], ['./tracked.txt', /inside this repository/], [path.join(dir, 'tracked.txt'), /Invalid file path/]] as const) {
        await expect(deleteUntracked(dir, file)).rejects.toThrow(reason)
      }
      expect(readFileSync(path.join(dir, 'tracked.txt'), 'utf8')).toBe('kept\n')
      expect(readFileSync(path.join(dir, 'ignored.txt'), 'utf8')).toBe('local\n')
      expect(readFileSync(path.join(outside, 'target.txt'), 'utf8')).toBe('outside\n')
    } finally {
      cleanup(dir)
      cleanup(outside)
    }
  })

  test('branches count commits to push and to pull from fetched refs, and mark a gone upstream', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-track-'))
    try {
      await git(dir, ['init', '-q', '-b', 'main'])
      await git(dir, ['config', 'user.email', 'test@example.com'])
      await git(dir, ['config', 'user.name', 'Test'])
      await git(dir, ['commit', '-q', '--allow-empty', '-m', 'base'])
      await git(dir, ['remote', 'add', 'origin', dir])
      await git(dir, ['switch', '-q', '-c', 'theirs'])
      await git(dir, ['commit', '-q', '--allow-empty', '-m', 'fetched'])
      await git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
      await git(dir, ['update-ref', 'refs/remotes/origin/old', 'HEAD'])
      await git(dir, ['switch', '-q', 'main'])
      await git(dir, ['commit', '-q', '--allow-empty', '-m', 'local'])
      for (const [name, merge] of [['main', 'main'], ['old', 'old']]) {
        if (name !== 'main') await git(dir, ['branch', name])
        await git(dir, ['config', `branch.${name}.remote`, 'origin'])
        await git(dir, ['config', `branch.${name}.merge`, `refs/heads/${merge}`])
      }
      await git(dir, ['update-ref', '-d', 'refs/remotes/origin/old'])
      const track = (await readBranches(dir)).map(({ name, upstream, ahead, behind, gone }) => ({ name, upstream, ahead, behind, gone }))
      expect(track).toEqual([
        { name: 'main', upstream: 'origin/main', ahead: 1, behind: 1, gone: false },
        { name: 'old', upstream: 'origin/old', ahead: 0, behind: 0, gone: true },
        { name: 'theirs', upstream: null, ahead: 0, behind: 0, gone: false },
        { name: 'origin/main', upstream: null, ahead: 0, behind: 0, gone: false },
      ])
    } finally {
      cleanup(dir)
    }
  })

  test('lists branches with upstreams and stashes with messages', async () => {
    const branches = await readBranches(repo('work/acme/api-service'))
    expect(branches.find((branch) => branch.name === 'main')).toMatchObject({ current: true, upstream: 'origin/main', ahead: 2, behind: 1, gone: false })
    expect(branches.some((branch) => branch.name === 'origin/main' && branch.remote)).toBe(true)
    const stashes = await readStashes(repo('work/personal/with-stash'))
    expect(stashes.map((stash) => stash.message)).toEqual(expect.arrayContaining([expect.stringContaining('session draft'), expect.stringContaining('wip on login')]))
  })

  test('a backup ref restores HEAD after a history rewrite', async () => {
    const dir = repo('work/acme/api-service')
    const before = (await git(dir, ['rev-parse', 'HEAD'])).trim()
    const backup = await createBackupRef(dir, 'reset')
    await git(dir, ['reset', '-q', '--hard', 'HEAD~1'])
    expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).not.toBe(before)
    await restoreBackup(dir, backup)
    expect((await git(dir, ['rev-parse', 'HEAD'])).trim()).toBe(before)
  })

  test('restoring a backup refuses to discard local edits', async () => {
    const dir = repo('work/acme/api-service')
    const backup = await createBackupRef(dir, 'guard')
    // Two commits back, so server.ts differs between HEAD and the backup and the edit would be overwritten.
    await git(dir, ['reset', '-q', '--hard', 'HEAD~2'])
    writeFileSync(path.join(dir, 'server.ts'), 'local edit\n')
    await expect(restoreBackup(dir, backup)).rejects.toThrow()
    expect(readFileSync(path.join(dir, 'server.ts'), 'utf8')).toBe('local edit\n')
  })

  test('lists linked worktrees', async () => {
    const worktrees = await readWorktrees(repo('work/acme/web-app'))
    expect(worktrees.map((entry) => entry.branch)).toEqual(expect.arrayContaining(['main', 'release/1.0']))
  })
})

describe('unmerged working marker safety', () => {
  let dir: string
  let indexRecords: string
  beforeAll(async () => {
    dir = repo('work/acme/conflict-demo')
    indexRecords = await git(dir, ['ls-files', '-u', '--', 'config.txt'])
    expect(indexRecords.trim().split('\n')).toHaveLength(3)
  })

  // Reuse the sample's real merge and restore its original stages so each regression is independent.
  const prepare = async () => {
    await git(dir, ['update-index', '--index-info'], { input: `0 ${'0'.repeat(40)}\tconfig.txt\n${indexRecords}` })
    writeFileSync(path.join(dir, '.gitattributes'), 'config.txt conflict-marker-size=7\n')
    await git(dir, ['checkout', '--conflict=merge', '--', 'config.txt'])
    const model = await loadConflict(dir, 'config.txt')
    if (!model.supported) throw new Error(model.message)
    return model.fingerprint
  }

  const assertRefused = async (fingerprint: ConflictFingerprint) => {
    const file = path.join(dir, 'config.txt')
    const before = readFileSync(file)
    const staging = await stagePaths(dir, ['config.txt']).then(() => null, (error: unknown) => error)
    expect(await git(dir, ['ls-files', '-u', '--', 'config.txt'])).toBe(indexRecords)
    expect(staging).toMatchObject({ message: expect.stringContaining('still has conflict markers') })
    expect(await loadConflict(dir, 'config.txt')).toMatchObject({ supported: false, message: expect.stringContaining('marker') })
    const save = { fingerprint: { ...fingerprint, working: createHash('sha256').update(before).digest('hex') }, choices: [] }
    await expect(previewConflict(dir, 'config.txt', save)).rejects.toThrow('marker')
    await expect(saveConflict(dir, 'config.txt', save)).rejects.toThrow('marker')
    expect(readFileSync(file)).toEqual(before)
    expect(await git(dir, ['ls-files', '-u', '--', 'config.txt'])).toBe(indexRecords)
  }

  test('orphan markers after deleting only the opening line cannot clear the unmerged index', async () => {
    const fingerprint = await prepare()
    const file = path.join(dir, 'config.txt')
    const marked = readFileSync(file, 'utf8')
    expect(marked).toContain('<<<<<<< ')
    writeFileSync(file, marked.replace(/^<<<<<<< .*\n/m, ''))
    await assertRefused(fingerprint)
  })

  test('unsupported marker bytes remain refused after the configured width changes back to seven', async () => {
    const fingerprint = await prepare()
    writeFileSync(path.join(dir, '.gitattributes'), 'config.txt conflict-marker-size=8\n')
    await git(dir, ['checkout', '--conflict=merge', '--', 'config.txt'])
    expect(readFileSync(path.join(dir, 'config.txt'), 'utf8')).toContain('<<<<<<<< ')
    writeFileSync(path.join(dir, '.gitattributes'), 'config.txt conflict-marker-size=7\n')
    await assertRefused(fingerprint)
  })

  test('a manual resolution containing ordinary Markdown separators can still be saved and staged', async () => {
    await prepare()
    const resolved = '﻿Title\r\n=======\r\n> quoted café 😀\r\nAnother title\r\n========\r\n'
    writeFileSync(path.join(dir, 'config.txt'), resolved)
    const model = await loadConflict(dir, 'config.txt')
    if (!model.supported) throw new Error(model.message)
    const save = { fingerprint: model.fingerprint, choices: [] }
    expect(await previewConflict(dir, 'config.txt', save)).toEqual({ text: resolved, unresolved: 0 })
    await saveConflict(dir, 'config.txt', save)
    expect(readFileSync(path.join(dir, 'config.txt'), 'utf8')).toBe(resolved)
    expect(await git(dir, ['ls-files', '-u', '--', 'config.txt'])).toBe(indexRecords)
    await stagePaths(dir, ['config.txt'])
    expect(await git(dir, ['ls-files', '-u', '--', 'config.txt'])).toBe('')
  })
})

describe('config saves', () => {
  test('overlapping saves all succeed, and the last one requested is on disk', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-config-'))
    try {
      const file = path.join(dir, 'config.json')
      const saves = Array.from({ length: 20 }, (_, i) => saveConfig(file, { ...DEFAULT_CONFIG, lastCloneDirectory: `/clone/${i}` }))
      await Promise.all(saves)
      expect(JSON.parse(readFileSync(file, 'utf8')).lastCloneDirectory).toBe('/clone/19')
    } finally {
      cleanup(dir)
    }
  })
})

describe('dirty counter', () => {
  test('counts every file in an untracked folder, and re-sends cached counts to a new window', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-dirty-'))
    try {
      await git(dir, ['init', '-q'])
      mkdirSync(path.join(dir, 'folder'))
      writeFileSync(path.join(dir, 'folder/a.txt'), 'a')
      writeFileSync(path.join(dir, 'folder/b.txt'), 'b')
      const counts: number[] = []
      const counter = new DirtyCounter((_path, { count }) => counts.push(count))
      counter.request([dir])
      while (counts.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
      expect(counts).toEqual([2])
      // A reloaded window asks again. The cached count is sent without running git.
      counter.request([dir])
      expect(counts).toEqual([2, 2])
    } finally {
      cleanup(dir)
    }
  })

  test('reports commits to push and to pull, so a repo that is not open shows what a fetch brought', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-dirty-'))
    try {
      await git(dir, ['init', '-q', '-b', 'main'])
      await git(dir, ['config', 'user.name', 'Test'])
      await git(dir, ['config', 'user.email', 'test@example.com'])
      await git(dir, ['commit', '-q', '--allow-empty', '-m', 'base'])
      await git(dir, ['branch', 'upstream'])
      await git(dir, ['commit', '-q', '--allow-empty', '-m', 'local'])
      await git(dir, ['switch', '-q', 'upstream'])
      await git(dir, ['commit', '-q', '--allow-empty', '-m', 'remote 1'])
      await git(dir, ['commit', '-q', '--allow-empty', '-m', 'remote 2'])
      await git(dir, ['switch', '-q', 'main'])
      await git(dir, ['branch', '-q', '--set-upstream-to', 'upstream'])
      const reports: unknown[] = []
      const counter = new DirtyCounter((_path, counts) => reports.push(counts))
      counter.request([dir])
      while (reports.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
      expect(reports).toEqual([{ count: 0, ahead: 1, behind: 2 }])
      // An explicit Refresh recounts past the cache, and rejects for a folder Git cannot read.
      await git(dir, ['commit', '-q', '--allow-empty', '-m', 'local 2'])
      await counter.recount(dir)
      expect(reports.at(-1)).toEqual({ count: 0, ahead: 2, behind: 2 })
      await expect(counter.recount(path.dirname(dir))).rejects.toThrow()
    } finally {
      cleanup(dir)
    }
  })
})


describe('branch picker operations with real Git', () => {
  const repos: string[] = []
  afterAll(() => repos.forEach(cleanup))
  const sha = async (dir: string, ref = 'HEAD') => (await git(dir, ['rev-parse', ref])).trim()
  const select = async (dir: string, fullRef: string) => {
    const branch = (await readBranches(dir)).find((entry) => entry.fullRef === fullRef)
    expect(branch).toBeDefined()
    return { fullRef, hash: branch!.hash }
  }
  const fixture = async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-branches-'))
    repos.push(dir)
    await git(dir, ['init', '-q', '-b', 'main'])
    await git(dir, ['config', 'user.name', 'Branch Test'])
    await git(dir, ['config', 'user.email', 'branch@example.com'])
    writeFileSync(path.join(dir, 'file.txt'), 'base\n')
    await git(dir, ['add', '.'])
    await git(dir, ['commit', '-qm', 'base'])
    const base = await sha(dir)
    await git(dir, ['switch', '-q', '-c', 'local-base'])
    writeFileSync(path.join(dir, 'file.txt'), 'topic\n')
    writeFileSync(path.join(dir, 'new.txt'), 'tracked on topic\n')
    await git(dir, ['add', '.'])
    await git(dir, ['commit', '-qm', 'topic'])
    const tip = await sha(dir)
    await git(dir, ['switch', '-q', 'main'])
    await git(dir, ['remote', 'add', 'origin', dir])
    await git(dir, ['update-ref', 'refs/remotes/origin/topic', tip])
    return { dir, base, tip }
  }

  test('a detached tag checkout refuses to overwrite an ignored local file the tag tracks', async () => {
    const { dir } = await fixture()
    await git(dir, ['switch', '-q', '-c', 'with-env'])
    writeFileSync(path.join(dir, '.env'), 'TRACKED=1\n')
    await git(dir, ['add', '-f', '.env'])
    await git(dir, ['commit', '-qm', 'track env'])
    await git(dir, ['tag', 'v1'])
    await git(dir, ['switch', '-q', 'main'])
    writeFileSync(path.join(dir, '.gitignore'), '.env\n')
    writeFileSync(path.join(dir, '.env'), 'SECRET=local\n')
    const head = await sha(dir)
    await expect(checkoutDetached(dir, await sha(dir, 'v1'))).rejects.toThrow(/\.env/)
    expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe('SECRET=local\n')
    expect(await sha(dir)).toBe(head)
  })

  test('keeps full identities and upstreams, skips symbolic remote aliases and keeps literal /HEAD names', async () => {
    const { dir, tip } = await fixture()
    await git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/topic'])
    await git(dir, ['update-ref', 'refs/remotes/origin/review/HEAD', tip])
    await git(dir, ['branch', 'review/HEAD'])
    await switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))
    const branches = await readBranches(dir)
    expect(branches.find((entry) => entry.current)).toMatchObject({ name: 'topic', fullRef: 'refs/heads/topic', upstreamRef: 'refs/remotes/origin/topic' })
    expect(branches.some((entry) => entry.fullRef === 'refs/remotes/origin/HEAD')).toBe(false)
    expect(branches.filter((entry) => entry.name.endsWith('/HEAD'))).toHaveLength(2)
  })

  test('creates tracking branches, then reuses a renamed ahead tracker without changing its tip or config', async () => {
    const { dir, tip } = await fixture()
    const remote = await select(dir, 'refs/remotes/origin/topic')
    await switchBranch(dir, remote)
    expect(await sha(dir)).toBe(tip)
    expect((await git(dir, ['config', 'branch.topic.remote'])).trim()).toBe('origin')
    await git(dir, ['branch', '-m', 'my-topic'])
    await git(dir, ['commit', '--allow-empty', '-qm', 'local only'])
    const ahead = await sha(dir)
    const config = await git(dir, ['config', '--get-regexp', '^branch\\.my-topic\\.'])
    await git(dir, ['switch', 'main'])
    await switchBranch(dir, remote)
    expect((await readStatus(dir)).head).toBe('my-topic')
    expect(await sha(dir)).toBe(ahead)
    expect(await git(dir, ['config', '--get-regexp', '^branch\\.my-topic\\.'])).toBe(config)
  })

  test('refuses multiple trackers and names the local choices', async () => {
    const { dir } = await fixture()
    await git(dir, ['branch', '--track=direct', 'one', 'refs/remotes/origin/topic'])
    await git(dir, ['branch', '--track=direct', 'two', 'refs/remotes/origin/topic'])
    await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))).rejects.toThrow('one, two')
    expect((await readStatus(dir)).head).toBe('main')
  })

  test('a unique existing tracker is reused before a new-branch fetch mapping is required, without overwriting ignored files', async () => {
    const { dir, tip } = await fixture()
    const remote = await select(dir, 'refs/remotes/origin/topic')
    await switchBranch(dir, remote)
    await git(dir, ['branch', '-m', 'my-topic'])
    writeFileSync(path.join(dir, 'build.log'), 'tracked on my-topic\n')
    await git(dir, ['add', 'build.log'])
    await git(dir, ['commit', '-qm', 'local only'])
    const ahead = await sha(dir)
    await git(dir, ['switch', 'main'])
    // A duplicate refspec leaves no single mapping for a new branch, but Git still resolves the existing tracker's upstream.
    await git(dir, ['config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'])
    expect((await readBranches(dir)).find((entry) => entry.name === 'my-topic')!.upstreamRef).toBe(remote.fullRef)
    // An ignored file that the switch would overwrite is kept, and the switch is refused.
    mkdirSync(path.join(dir, '.git', 'info'), { recursive: true })
    writeFileSync(path.join(dir, '.git', 'info', 'exclude'), 'build.log\n')
    writeFileSync(path.join(dir, 'build.log'), 'ignored on main\n')
    const snapshot = async () => [
      await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
      readFileSync(path.join(dir, '.git', 'config'), 'utf8'), readFileSync(path.join(dir, 'build.log'), 'utf8'),
    ]
    const before = await snapshot()
    await expect(switchBranch(dir, remote)).rejects.toThrow('would be overwritten')
    expect(await snapshot()).toEqual(before)
    unlinkSync(path.join(dir, 'build.log'))
    await switchBranch(dir, remote)
    expect((await readStatus(dir)).head).toBe('my-topic')
    expect(await sha(dir)).toBe(ahead)
    // A new branch still needs exactly one mapping, and a second tracker still makes the choice explicit.
    await git(dir, ['switch', 'main'])
    await git(dir, ['update-ref', 'refs/remotes/origin/later', tip])
    await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/later'))).rejects.toThrow('Ambiguous or unsupported')
    expect((await readBranches(dir)).some((entry) => entry.name === 'later')).toBe(false)
    await git(dir, ['branch', 'second', tip])
    await git(dir, ['config', 'branch.second.remote', 'origin'])
    await git(dir, ['config', 'branch.second.merge', 'refs/heads/topic'])
    await expect(switchBranch(dir, remote)).rejects.toThrow('my-topic, second')
    expect((await readStatus(dir)).head).toBe('main')
  })

  test('an existing tracker whose upstream settings only apply on the current branch is refused before switching', async () => {
    const { dir, tip } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const remote = await select(dir, 'refs/remotes/origin/topic')
    await git(dir, ['switch', '-q', '-c', 'my-topic', tip])
    await git(dir, ['commit', '--allow-empty', '-qm', 'local only'])
    const ahead = await sha(dir)
    await git(dir, ['switch', '-q', 'main'])
    // The tracker's upstream comes only from a file that applies while main is checked out.
    writeFileSync(path.join(gitDir, 'main-upstream.config'), '[branch "my-topic"]\n\tremote = origin\n\tmerge = refs/heads/topic\n')
    await git(dir, ['config', 'includeIf.onbranch:main.path', 'main-upstream.config'])
    expect((await readBranches(dir)).find((entry) => entry.name === 'my-topic')!.upstreamRef).toBe(remote.fullRef)
    mkdirSync(path.join(gitDir, 'info'), { recursive: true })
    writeFileSync(path.join(gitDir, 'info', 'exclude'), 'build.log\n')
    // Work that Git would carry across the switch, so only the new check can stop it.
    writeFileSync(path.join(dir, 'staged.txt'), 'staged\n')
    await git(dir, ['add', 'staged.txt'])
    writeFileSync(path.join(dir, 'staged.txt'), 'unstaged\n')
    writeFileSync(path.join(dir, 'notes.txt'), 'untracked\n')
    writeFileSync(path.join(dir, 'build.log'), 'ignored\n')
    const files = ['staged.txt', 'notes.txt', 'build.log'].map((file) => path.join(dir, file))
    const snapshot = async () => [
      await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
      await git(dir, ['status', '--porcelain=v2', '--ignored']),
      ...[path.join(gitDir, 'config'), path.join(gitDir, 'main-upstream.config'), ...files].map((file) => readFileSync(file, 'utf8')),
      ...files.map((file) => statSync(file).mode),
    ]
    const before = await snapshot()
    await expect(switchBranch(dir, remote)).rejects.toThrow('branch.my-topic.remote')
    expect(await snapshot()).toEqual(before)
    // Git itself switches, and the tracker then has no upstream.
    await git(dir, ['switch', '-q', 'my-topic'])
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'my-topic', upstreamRef: null })
    await git(dir, ['switch', '-q', 'main'])
    // The same settings in the repository config are reused, keeping the ahead tip and the upstream.
    await git(dir, ['config', '--unset', 'includeIf.onbranch:main.path'])
    await git(dir, ['config', 'branch.my-topic.remote', 'origin'])
    await git(dir, ['config', 'branch.my-topic.merge', 'refs/heads/topic'])
    await switchBranch(dir, remote)
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'my-topic', hash: ahead, upstreamRef: remote.fullRef })
  })

  test('a command-line gitdir include for another repository does not block branch operations, but one for this repository does', async () => {
    const { dir, base, tip } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const remote = await select(dir, 'refs/remotes/origin/topic')
    await git(dir, ['switch', '-q', '--track=direct', '-c', 'my-topic', remote.fullRef])
    await git(dir, ['commit', '--allow-empty', '-qm', 'local only'])
    const ahead = await sha(dir)
    await git(dir, ['switch', '-q', 'main'])
    for (const name of ['later', 'refused']) await git(dir, ['update-ref', `refs/remotes/origin/${name}`, tip])
    const external = mkdtempSync(path.join(tmpdir(), 'bettergit-command-'))
    repos.push(external)
    const upstreamFile = path.join(external, 'upstream.config')
    const upstream = (name: string, merge = 'unrelated') => `[branch "${name}"]\n\tremote = origin\n\tmerge = refs/heads/${merge}\n`
    writeFileSync(upstreamFile, ['independent', 'from-commit', 'later', 'refused'].map((name) => upstream(name)).join('') + upstream('my-topic', 'topic'))
    // Process-scoped command-line config, as an app launched with GIT_CONFIG_COUNT would pass to every Git command.
    const keys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1']
    const previous = keys.map((key) => process.env[key])
    const scope = (gitdir: string) => Object.assign(process.env, {
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `includeIf.gitdir:${gitdir}.path`, GIT_CONFIG_VALUE_0: upstreamFile,
      GIT_CONFIG_KEY_1: 'core.abbrev', GIT_CONFIG_VALUE_1: '12',
    })
    try {
      scope(`${dir}-other/.git`)
      expect(await git(dir, ['config', '--show-origin', '--get-all', `includeIf.gitdir:${dir}-other/.git.path`])).toBe(`command line:\t${upstreamFile}\n`)
      await expect(git(dir, ['config', 'branch.independent.remote'])).rejects.toThrow()
      await createBranch(dir, 'independent', { fullRef: 'HEAD', hash: base })
      expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'independent', upstreamRef: null })
      await git(dir, ['switch', '-q', 'main'])
      await branchFromCommit(dir, 'from-commit', tip)
      expect((await readBranches(dir)).find((entry) => entry.name === 'from-commit')).toMatchObject({ hash: tip, upstreamRef: null })
      await switchBranch(dir, await select(dir, 'refs/remotes/origin/later'))
      expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'later', upstreamRef: 'refs/remotes/origin/later' })
      await git(dir, ['switch', '-q', 'main'])
      await switchBranch(dir, remote)
      expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'my-topic', hash: ahead, upstreamRef: remote.fullRef })
      await git(dir, ['switch', '-q', 'main'])
      // The same include for this repository applies, so Git sees those settings and every operation is refused before writing.
      scope(gitDir)
      expect((await git(dir, ['config', 'branch.refused.remote'])).trim()).toBe('origin')
      mkdirSync(path.join(gitDir, 'info'), { recursive: true })
      writeFileSync(path.join(gitDir, 'info', 'exclude'), 'build.log\n')
      writeFileSync(path.join(dir, 'staged.txt'), 'staged\n')
      await git(dir, ['add', 'staged.txt'])
      writeFileSync(path.join(dir, 'staged.txt'), 'unstaged\n')
      writeFileSync(path.join(dir, 'notes.txt'), 'untracked\n')
      writeFileSync(path.join(dir, 'build.log'), 'ignored\n')
      const files = [path.join(gitDir, 'config'), upstreamFile, ...['staged.txt', 'notes.txt', 'build.log'].map((file) => path.join(dir, file))]
      const snapshot = async () => [
        await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
        await git(dir, ['status', '--porcelain=v2', '--ignored']),
        ...files.map((file) => readFileSync(file, 'utf8')), ...files.map((file) => statSync(file).mode),
      ]
      const before = await snapshot()
      await expect(createBranch(dir, 'refused', { fullRef: 'HEAD', hash: base })).rejects.toThrow('branch.refused.remote')
      await expect(branchFromCommit(dir, 'refused', base)).rejects.toThrow('branch.refused.remote')
      await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/refused'))).rejects.toThrow('branch.refused.remote')
      await expect(switchBranch(dir, remote)).rejects.toThrow('branch.my-topic.remote')
      expect(await snapshot()).toEqual(before)
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key]
        else process.env[key] = previous[index]
      })
    }
  })

  test('refuses existing names and ref-directory collisions without changing upstreams', async () => {
    const { dir, base } = await fixture()
    await git(dir, ['branch', 'topic'])
    const remote = await select(dir, 'refs/remotes/origin/topic')
    await expect(switchBranch(dir, remote)).rejects.toThrow('Branch already exists')
    await expect(createBranch(dir, 'topic', remote)).rejects.toThrow('Branch already exists')
    await expect(createBranch(dir, 'topic/child', remote)).rejects.toThrow('name conflicts')
    expect(await sha(dir, 'refs/heads/topic')).toBe(base)
    expect((await readBranches(dir)).find((entry) => entry.name === 'topic')!.upstreamRef).toBeNull()
    await git(dir, ['branch', 'nested/child'])
    await expect(createBranch(dir, 'nested', remote)).rejects.toThrow('name conflicts')
  })

  test('two remotes with the same suffix stay explicit and a local collision never retargets tracking', async () => {
    const { dir, base, tip } = await fixture()
    await git(dir, ['remote', 'add', 'upstream', dir])
    await git(dir, ['update-ref', 'refs/remotes/upstream/topic', base])
    const origin = await select(dir, 'refs/remotes/origin/topic')
    const upstream = await select(dir, 'refs/remotes/upstream/topic')
    await switchBranch(dir, origin)
    expect(await sha(dir)).toBe(tip)
    await git(dir, ['switch', 'main'])
    await expect(switchBranch(dir, upstream)).rejects.toThrow('Branch already exists')
    await git(dir, ['branch', '-m', 'topic', 'origin-topic'])
    await switchBranch(dir, upstream)
    expect(await sha(dir)).toBe(base)
    expect((await readBranches(dir)).find((entry) => entry.current)!.upstreamRef).toBe(upstream.fullRef)
  })

  test('rejects ambiguous remote mappings before creating or attaching any branch', async () => {
    const { dir } = await fixture()
    await git(dir, ['remote', 'add', 'alias', dir])
    await git(dir, ['config', 'remote.alias.fetch', '+refs/heads/*:refs/remotes/origin/*'])
    await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))).rejects.toThrow('Ambiguous or unsupported')
    expect((await readBranches(dir)).some((entry) => entry.fullRef === 'refs/heads/topic')).toBe(false)
  })

  test('rejects literal invalid names including previous-checkout expansion at both creation boundaries', async () => {
    const { dir, base } = await fixture()
    const start = await select(dir, 'refs/heads/main')
    for (const name of ['@{-1}', '@', '-', '--force', 'topic~1', 'main...local-base', 'HEAD', 'bad name']) {
      await expect(createBranch(dir, name, start)).rejects.toThrow('Invalid branch name')
      await expect(branchFromCommit(dir, name, base)).rejects.toThrow('Invalid branch name')
    }
    await branchFromCommit(dir, 'commit-action', base)
    expect((await readStatus(dir)).head).toBe('main')
  })

  test('independent creation from local, remote and current HEAD bases never configures an upstream', async () => {
    const { dir, base, tip } = await fixture()
    await git(dir, ['config', 'branch.autoSetupMerge', 'always'])
    const choices = [
      ['from-local', await select(dir, 'refs/heads/local-base'), tip],
      ['from-remote', await select(dir, 'refs/remotes/origin/topic'), tip],
      ['from-current', { fullRef: 'HEAD', hash: base }, base],
    ] as const
    for (const [name, start, expected] of choices) {
      await git(dir, ['switch', 'main'])
      await createBranch(dir, name, start)
      expect(await sha(dir)).toBe(expected)
      expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name, upstreamRef: null })
    }
  })

  test('new branch names with leftover upstream settings are refused without touching the settings', async () => {
    const { dir, base } = await fixture()
    for (const name of ['orphan-topic', 'topic']) {
      await git(dir, ['config', `branch.${name}.remote`, 'origin'])
      await git(dir, ['config', `branch.${name}.merge`, 'refs/heads/topic'])
    }
    await expect(createBranch(dir, 'orphan-topic', { fullRef: 'HEAD', hash: base })).rejects.toThrow('upstream settings')
    await expect(branchFromCommit(dir, 'orphan-topic', base)).rejects.toThrow('upstream settings')
    await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))).rejects.toThrow('upstream settings')
    expect((await readStatus(dir)).head).toBe('main')
    expect((await readBranches(dir)).some((entry) => !entry.remote && ['orphan-topic', 'topic'].includes(entry.name))).toBe(false)
    expect((await git(dir, ['config', '--get-regexp', '^branch\\.(orphan-topic|topic)\\.'])).trim().split('\n')).toEqual([
      'branch.orphan-topic.remote origin', 'branch.orphan-topic.merge refs/heads/topic',
      'branch.topic.remote origin', 'branch.topic.merge refs/heads/topic',
    ])
  })

  test('upstream settings that only apply once the new branch is checked out are refused before creating it', async () => {
    const { dir, base } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const write = (file: string, text: string) => writeFileSync(path.join(gitDir, file), text)
    const upstream = (name: string) => `[branch "${name}"]\n\tremote = origin\n\tmerge = refs/heads/topic\n`
    write('orphan.config', upstream('orphan-topic'))
    write('topic.config', '[includeIf "onbranch:topic"]\n\tpath = topic-mid.config\n')
    write('topic-mid.config', `[includeIf "gitdir:${gitDir}"]\n\tpath = topic-upstream.config\n`)
    write('topic-upstream.config', upstream('topic'))
    write('plain.config', '[core]\n\tabbrev = 12\n')
    await git(dir, ['config', 'includeIf.onbranch:orphan-*.path', 'orphan.config'])
    await git(dir, ['config', 'includeIf.onbranch:topic.path', 'topic.config'])
    await git(dir, ['config', 'includeIf.onbranch:plain.path', 'plain.config'])
    writeFileSync(path.join(dir, 'file.txt'), 'dirty\n')
    await git(dir, ['add', 'file.txt'])
    writeFileSync(path.join(dir, 'file.txt'), 'dirtier\n')
    const snapshot = async () => [
      await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
      await git(dir, ['status', '--porcelain=v2']), readFileSync(path.join(gitDir, 'config'), 'utf8'), readFileSync(path.join(dir, 'file.txt'), 'utf8'),
    ]
    const before = await snapshot()
    await expect(createBranch(dir, 'orphan-topic', { fullRef: 'HEAD', hash: base })).rejects.toThrow('upstream settings')
    await expect(branchFromCommit(dir, 'orphan-topic', base)).rejects.toThrow('upstream settings')
    await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))).rejects.toThrow('upstream settings')
    expect(await snapshot()).toEqual(before)
    await createBranch(dir, 'plain', { fullRef: 'HEAD', hash: base })
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'plain', upstreamRef: null })
    // An onbranch include that cannot be read fails closed instead of counting as absent.
    write('broken.config', '[branch "broken\n')
    await git(dir, ['config', 'includeIf.onbranch:broken-*.path', 'broken.config'])
    await expect(createBranch(dir, 'broken-topic', { fullRef: 'HEAD', hash: base })).rejects.toThrow('Could not read')
    expect((await readStatus(dir)).head).toBe('plain')
  })

  test('upstream settings behind a nested condition that needs the whole repository config are refused before creating it', async () => {
    const { dir, base } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const write = (file: string, text: string) => writeFileSync(path.join(gitDir, file), text)
    // hasconfig only sees the remote URLs in .git/config when Git reads the whole repository config.
    write('context.config', `[includeIf "hasconfig:remote.*.url:${dir}"]\n\tpath = context-upstream.config\n`)
    write('context-upstream.config', ['topic', 'context-topic'].map((name) => `[branch "${name}"]\n\tremote = origin\n\tmerge = refs/heads/topic\n`).join(''))
    await git(dir, ['config', 'includeIf.onbranch:*topic.path', 'context.config'])
    // Git ignores a missing include file, so it does not block other names.
    await git(dir, ['config', 'includeIf.gitdir:/nowhere/.path', 'missing.config'])
    // Git allows a remote URL alongside a hasconfig include when only plain include.path reaches it.
    write('plain-url.config', '[remote "plain"]\n\turl = https://plain.example.invalid/repo.git\n')
    await git(dir, ['config', 'include.path', 'plain-url.config'])
    writeFileSync(path.join(dir, 'file.txt'), 'dirty\n')
    await git(dir, ['add', 'file.txt'])
    writeFileSync(path.join(dir, 'file.txt'), 'dirtier\n')
    const snapshot = async () => [
      await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
      await git(dir, ['status', '--porcelain=v2']), readFileSync(path.join(dir, 'file.txt'), 'utf8'),
      ...['config', 'context.config', 'context-upstream.config'].map((file) => readFileSync(path.join(gitDir, file), 'utf8')),
    ]
    const before = await snapshot()
    await expect(createBranch(dir, 'context-topic', { fullRef: 'HEAD', hash: base })).rejects.toThrow('upstream settings')
    await expect(branchFromCommit(dir, 'context-topic', base)).rejects.toThrow('upstream settings')
    await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))).rejects.toThrow('upstream settings')
    expect(await snapshot()).toEqual(before)
    await createBranch(dir, 'context-free', { fullRef: 'HEAD', hash: base })
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'context-free', upstreamRef: null })
    // Git exits 1 with only a warning for an include file it cannot open, which must not count as absent.
    write('locked.config', '')
    chmodSync(path.join(gitDir, 'locked.config'), 0o000)
    await git(dir, ['config', '--add', 'includeIf.gitdir:/nowhere/.path', 'locked.config'])
    await expect(createBranch(dir, 'locked', { fullRef: 'HEAD', hash: base })).rejects.toThrow('Could not read')
    expect((await readStatus(dir)).head).toBe('context-free')
  })

  test('include paths are read as Git opens them, through symlinked folders and literal names', async () => {
    const { dir, base } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const external = mkdtempSync(path.join(tmpdir(), 'bettergit-include-'))
    repos.push(external)
    mkdirSync(path.join(external, 'child'))
    symlinkSync(path.join(external, 'child'), path.join(gitDir, 'link'))
    const upstream = (name: string) => `[branch "${name}"]\n\tremote = origin\n\tmerge = refs/heads/topic\n`
    // The kernel follows link before applying .., so Git reads the external file, not .git/upstream.config.
    writeFileSync(path.join(external, 'upstream.config'), upstream('symlink-topic') + upstream('topic'))
    // Git does not apply :(optional) to include paths, so this names a file literally.
    writeFileSync(path.join(gitDir, ':(optional)literal.config'), upstream('literal-topic'))
    await git(dir, ['config', 'includeIf.onbranch:*topic.path', 'link/../upstream.config'])
    await git(dir, ['config', '--add', 'includeIf.onbranch:*topic.path', ':(optional)literal.config'])
    writeFileSync(path.join(dir, 'file.txt'), 'dirty\n')
    await git(dir, ['add', 'file.txt'])
    writeFileSync(path.join(dir, 'file.txt'), 'dirtier\n')
    const snapshot = async () => [
      await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
      await git(dir, ['status', '--porcelain=v2']), readFileSync(path.join(dir, 'file.txt'), 'utf8'),
      ...[path.join(gitDir, 'config'), path.join(external, 'upstream.config'), path.join(gitDir, ':(optional)literal.config')]
        .map((file) => readFileSync(file, 'utf8')),
    ]
    const before = await snapshot()
    await expect(createBranch(dir, 'symlink-topic', { fullRef: 'HEAD', hash: base })).rejects.toThrow('upstream settings')
    await expect(branchFromCommit(dir, 'symlink-topic', base)).rejects.toThrow('upstream settings')
    await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))).rejects.toThrow('upstream settings')
    await expect(createBranch(dir, 'literal-topic', { fullRef: 'HEAD', hash: base })).rejects.toThrow('upstream settings')
    expect(await snapshot()).toEqual(before)
    await createBranch(dir, 'symlink-free', { fullRef: 'HEAD', hash: base })
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'symlink-free', upstreamRef: null })
  })

  test('a remote URL behind a gitdir include for another repository does not block creation beside a hasconfig include', async () => {
    const { dir, base, tip } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const write = (file: string, text: string) => writeFileSync(path.join(gitDir, file), text)
    write('harmless.config', '[core]\n\tabbrev = 12\n')
    write('other-urls.config', '[remote "other"]\n\turl = https://other.example.invalid/repo.git\n')
    await git(dir, ['config', 'includeIf.hasconfig:remote.*.url:**.path', 'harmless.config'])
    await git(dir, ['config', `includeIf.gitdir:${dir}-other/.git.path`, 'other-urls.config'])
    await createBranch(dir, 'independent', { fullRef: 'HEAD', hash: base })
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'independent', upstreamRef: null })
    await git(dir, ['switch', 'main'])
    await branchFromCommit(dir, 'from-commit', tip)
    expect(await sha(dir, 'refs/heads/from-commit')).toBe(tip)
    await switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'topic', upstreamRef: 'refs/remotes/origin/topic' })
    // Git reads the config without error and applies the hasconfig include, but not the other repository's URL.
    expect((await git(dir, ['config', 'core.abbrev'])).trim()).toBe('12')
    expect(await git(dir, ['config', '--includes', '--list'])).not.toContain('other.example.invalid')
    // A gitdir include for this repository still counts once a hasconfig include applies after the switch.
    await git(dir, ['config', '--unset', 'includeIf.hasconfig:remote.*.url:**.path'])
    write('later.config', '[includeIf "hasconfig:remote.*.url:**"]\n\tpath = harmless.config\n')
    await git(dir, ['config', 'includeIf.onbranch:refused*.path', 'later.config'])
    await git(dir, ['config', `includeIf.gitdir:${gitDir}.path`, 'other-urls.config'])
    expect(await git(dir, ['config', '--includes', '--list'])).toContain('other.example.invalid')
    await expect(createBranch(dir, 'refused', { fullRef: 'HEAD', hash: base })).rejects.toThrow('Could not read')
    expect((await readBranches(dir)).some((entry) => entry.name === 'refused')).toBe(false)
    // Git itself writes that branch and then fails on its config.
    await git(dir, ['switch', '-q', '-c', 'refused-native'])
    await expect(git(dir, ['config', '--includes', '--list'])).rejects.toThrow('remote URLs cannot be configured')
  })

  test('a plain include of the same file does not make an inactive gitdir include count', async () => {
    const { dir, base, tip } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const write = (file: string, text: string) => writeFileSync(path.join(gitDir, file), text)
    write('harmless.config', '[core]\n\tabbrev = 12\n')
    write('urls.config', '[remote "extra"]\n\turl = https://extra.example.invalid/repo.git\n')
    await git(dir, ['config', 'includeIf.hasconfig:remote.*.url:**.path', 'harmless.config'])
    await git(dir, ['config', `includeIf.gitdir:${dir}-other/.git.path`, 'urls.config'])
    await git(dir, ['config', 'include.path', 'urls.config'])
    expect(await git(dir, ['config', '--includes', '--list'])).toContain('extra.example.invalid')
    await createBranch(dir, 'independent', { fullRef: 'HEAD', hash: base })
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'independent', upstreamRef: null })
    await git(dir, ['switch', 'main'])
    await branchFromCommit(dir, 'from-commit', tip)
    expect(await sha(dir, 'refs/heads/from-commit')).toBe(tip)
    await switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'topic', upstreamRef: 'refs/remotes/origin/topic' })
    expect((await git(dir, ['config', 'core.abbrev'])).trim()).toBe('12')
    expect(await git(dir, ['config', '--includes', '--list'])).toContain('extra.example.invalid')
  })

  test('an inactive gitdir include of its own file or of a file Git would fail on does not block creation', async () => {
    const { dir, base, tip } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const write = (file: string, text: string) => writeFileSync(path.join(gitDir, file), text)
    write('harmless.config', '[core]\n\tabbrev = 12\n')
    // Git never reads a file behind a gitdir include for another repository, even this config file itself.
    await git(dir, ['config', `includeIf.gitdir:${dir}-other/.git.path`, 'config'])
    await git(dir, ['config', 'remote.extra.url', 'https://extra.example.invalid/repo.git'])
    await git(dir, ['config', 'includeIf.hasconfig:remote.*.url:**.path', 'harmless.config'])
    expect(await git(dir, ['config', '--includes', '--list'])).toContain('extra.example.invalid')
    await createBranch(dir, 'independent', { fullRef: 'HEAD', hash: base })
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'independent', upstreamRef: null })
    await git(dir, ['switch', 'main'])
    await branchFromCommit(dir, 'from-commit', tip)
    expect(await sha(dir, 'refs/heads/from-commit')).toBe(tip)
    await switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'topic', upstreamRef: 'refs/remotes/origin/topic' })
    expect((await git(dir, ['config', 'core.abbrev'])).trim()).toBe('12')
    expect(await git(dir, ['config', '--includes', '--list'])).toContain('extra.example.invalid')
    // A valueless include in such a file is never read either.
    write('valueless.config', '[include]\n\tpath\n')
    await git(dir, ['config', `includeIf.gitdir:${dir}-elsewhere/.git.path`, 'valueless.config'])
    await git(dir, ['config', '--includes', '--list'])
    await branchFromCommit(dir, 'valueless-free', base)
    expect(await sha(dir, 'refs/heads/valueless-free')).toBe(base)
    // A self include that applies to this repository once the new branch is checked out makes Git fail, so it is refused.
    write('later.config', `[includeIf "gitdir:${gitDir}"]\n\tpath = later.config\n`)
    await git(dir, ['config', 'includeIf.onbranch:refused*.path', 'later.config'])
    await git(dir, ['update-ref', 'refs/remotes/origin/refused', tip])
    const snapshot = async () => [
      await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
      await git(dir, ['status', '--porcelain=v2']), readFileSync(path.join(gitDir, 'config'), 'utf8'),
    ]
    const before = await snapshot()
    await expect(createBranch(dir, 'refused', { fullRef: 'HEAD', hash: base })).rejects.toThrow('Could not read')
    await expect(branchFromCommit(dir, 'refused', base)).rejects.toThrow('Could not read')
    await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/refused'))).rejects.toThrow('Could not read')
    expect(await snapshot()).toEqual(before)
    await git(dir, ['switch', '-q', '-c', 'refused-native'])
    await expect(git(dir, ['config', '--includes', '--list'])).rejects.toThrow('maximum include depth')
  })

  test('upstream settings behind a gitdir include for another repository do not block creation unless the file is also on an applying path', async () => {
    const { dir, base, tip } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const upstream = (name: string) => `[branch "${name}"]\n\tremote = origin\n\tmerge = refs/heads/unrelated\n`
    writeFileSync(path.join(gitDir, 'other-upstream.config'), ['independent', 'from-commit', 'topic', 'later-topic', 'mine'].map(upstream).join(''))
    await git(dir, ['config', `includeIf.gitdir:${dir}-other/.git.path`, 'other-upstream.config'])
    await createBranch(dir, 'independent', { fullRef: 'HEAD', hash: base })
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'independent', upstreamRef: null })
    await git(dir, ['switch', 'main'])
    await branchFromCommit(dir, 'from-commit', tip)
    expect((await readBranches(dir)).find((entry) => entry.name === 'from-commit')).toMatchObject({ hash: tip, upstreamRef: null })
    await switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'topic', upstreamRef: 'refs/remotes/origin/topic' })
    expect(await git(dir, ['config', '--get-all', 'branch.topic.merge'])).toBe('refs/heads/topic\n')
    // The same file still blocks a name once it is reached through a path that applies after the switch, or already does.
    await git(dir, ['config', 'includeIf.onbranch:later-*.path', 'other-upstream.config'])
    await git(dir, ['update-ref', 'refs/remotes/origin/later-topic', tip])
    const snapshot = async () => [
      await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
      await git(dir, ['status', '--porcelain=v2']), readFileSync(path.join(gitDir, 'config'), 'utf8'),
    ]
    const before = await snapshot()
    await expect(createBranch(dir, 'later-topic', { fullRef: 'HEAD', hash: tip })).rejects.toThrow('upstream settings')
    await expect(branchFromCommit(dir, 'later-topic', base)).rejects.toThrow('upstream settings')
    await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/later-topic'))).rejects.toThrow('upstream settings')
    expect(await snapshot()).toEqual(before)
    await git(dir, ['config', `includeIf.gitdir:${gitDir}.path`, 'other-upstream.config'])
    await expect(branchFromCommit(dir, 'mine', base)).rejects.toThrow('upstream settings')
    expect((await readBranches(dir)).some((entry) => entry.name === 'mine')).toBe(false)
  })

  test('tracking creation is refused before writing when the remote fetch mapping depends on an include that can change with the branch', async () => {
    const { dir, base, tip } = await fixture()
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
    const write = (file: string, text: string) => writeFileSync(path.join(gitDir, file), text)
    // Another remote's settings in such an include do not block tracking through origin.
    write('other-remote.config', `[remote "other"]\n\turl = ${dir}\n\tfetch = +refs/heads/*:refs/remotes/other/*\n`)
    await git(dir, ['config', 'includeIf.onbranch:main.path', 'other-remote.config'])
    await switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'topic', upstreamRef: 'refs/remotes/origin/topic' })
    await git(dir, ['switch', 'main'])
    // Origin's mapping only applies while main is checked out.
    await git(dir, ['config', '--unset-all', 'remote.origin.fetch'])
    write('main-remote.config', '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n')
    await git(dir, ['config', '--add', 'includeIf.onbranch:main.path', 'main-remote.config'])
    await git(dir, ['update-ref', 'refs/remotes/origin/later', tip])
    const snapshot = async () => [
      await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
      await git(dir, ['status', '--porcelain=v2']), readFileSync(path.join(gitDir, 'config'), 'utf8'),
    ]
    const before = await snapshot()
    const later = await select(dir, 'refs/remotes/origin/later')
    await expect(switchBranch(dir, later)).rejects.toThrow('remote.origin.fetch')
    expect(await snapshot()).toEqual(before)
    // Git itself creates the branch, but its upstream stops resolving once main is no longer checked out.
    await git(dir, ['switch', '-q', '--no-guess', '--no-overwrite-ignore', '--track=direct', '-c', 'later', later.fullRef, '--'])
    await expect(git(dir, ['rev-parse', '--symbolic-full-name', 'later@{upstream}'])).rejects.toThrow('upstream')
    // Back on main the mapping applies again, but reusing that tracker would lose its upstream the same way, so it is refused.
    // Creation without tracking still works.
    await git(dir, ['switch', 'main'])
    const reuse = await snapshot()
    await expect(switchBranch(dir, later)).rejects.toThrow('remote.origin.fetch')
    expect(await snapshot()).toEqual(reuse)
    await createBranch(dir, 'independent', { fullRef: 'HEAD', hash: base })
    expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name: 'independent', upstreamRef: null })
    await branchFromCommit(dir, 'from-commit', tip)
    expect((await readBranches(dir)).find((entry) => entry.name === 'from-commit')).toMatchObject({ hash: tip, upstreamRef: null })
  })

  const invalidIncludes: Record<string, Record<string, string>> = {
    // Each pass of this self-include grows its path until Git fails on an 11th nested include.
    loop: { 'loop.config': '[include]\n\tpath = ./loop.config\n' },
    // Git fails on an include with no value.
    valueless: { 'valueless.config': '[include]\n\tpath\n' },
    // Once a hasconfig include applies, Git fails on a remote URL in any file it reached through includeIf.
    'remote-url': {
      'remote-url.config': '[includeIf "hasconfig:remote.*.url:**"]\n\tpath = urls.config\n',
      'urls.config': '[remote "extra"]\n\turl = https://extra.example.invalid/repo.git\n',
    },
  }
  for (const [name, files] of Object.entries(invalidIncludes)) {
    test(`a ${name} include that Git would fail on after the switch is refused before writing the branch`, async () => {
      const { dir, base } = await fixture()
      const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim()
      const write = (file: string, content: string) => writeFileSync(path.join(gitDir, file), content)
      for (const [file, content] of Object.entries(files)) write(file, content)
      await git(dir, ['config', `includeIf.onbranch:${name}.path`, `${name}.config`])
      writeFileSync(path.join(dir, 'file.txt'), 'dirty\n')
      await git(dir, ['add', 'file.txt'])
      writeFileSync(path.join(dir, 'file.txt'), 'dirtier\n')
      const snapshot = async () => [
        await git(dir, ['for-each-ref']), await git(dir, ['symbolic-ref', 'HEAD']), await git(dir, ['ls-files', '--stage']),
        await git(dir, ['status', '--porcelain=v2']), readFileSync(path.join(dir, 'file.txt'), 'utf8'),
        ...['config', ...Object.keys(files)].map((file) => readFileSync(path.join(gitDir, file), 'utf8')),
      ]
      const before = await snapshot()
      await expect(createBranch(dir, name, { fullRef: 'HEAD', hash: base })).rejects.toThrow('Could not read')
      await expect(branchFromCommit(dir, name, base)).rejects.toThrow('Could not read')
      await expect(switchBranch(dir, await select(dir, 'refs/remotes/origin/topic'))).rejects.toThrow('Could not read')
      expect(await snapshot()).toEqual(before)
      // Pointing the same include at a valid chain of exactly 10 nested includes, Git's limit, lets the same creation through.
      for (let level = 1; level < 10; level++) write(`deep${level}.config`, `[include]\n\tpath = deep${level + 1}.config\n`)
      write('deep10.config', '[core]\n\tabbrev = 12\n')
      await git(dir, ['config', `includeIf.onbranch:${name}.path`, 'deep1.config'])
      await createBranch(dir, name, { fullRef: 'HEAD', hash: base })
      expect((await readBranches(dir)).find((entry) => entry.current)).toMatchObject({ name, upstreamRef: null })
      expect((await git(dir, ['config', 'core.abbrev'])).trim()).toBe('12')
    })
  }

  test('refuses moved or disappeared selected refs, changed HEAD and revision expressions', async () => {
    const { dir, base } = await fixture()
    const remote = await select(dir, 'refs/remotes/origin/topic')
    await git(dir, ['update-ref', remote.fullRef, base])
    await expect(switchBranch(dir, remote)).rejects.toThrow('disappeared or changed')
    await expect(createBranch(dir, 'stale', remote)).rejects.toThrow('disappeared or changed')
    const current = { fullRef: 'HEAD', hash: base }
    await git(dir, ['switch', 'local-base'])
    await expect(createBranch(dir, 'stale-head', current)).rejects.toThrow('HEAD changed')
    await git(dir, ['update-ref', '-d', remote.fullRef])
    await expect(switchBranch(dir, remote)).rejects.toThrow('disappeared or changed')
    await expect(switchBranch(dir, { fullRef: 'HEAD~1', hash: base })).rejects.toThrow('disappeared or changed')
  })

  test('preserves staged, unstaged and untracked work on checkout refusal without leaving a new branch', async () => {
    for (const dirty of ['staged', 'unstaged', 'untracked']) {
      const { dir, base } = await fixture()
      const file = dirty === 'untracked' ? 'new.txt' : 'file.txt'
      writeFileSync(path.join(dir, file), 'precious draft\n')
      if (dirty === 'staged') await git(dir, ['add', file])
      const before = await git(dir, ['status', '--porcelain=v1'])
      const remote = await select(dir, 'refs/remotes/origin/topic')
      await expect(createBranch(dir, 'new-branch', remote)).rejects.toThrow(/overwritten/)
      await expect(switchBranch(dir, remote)).rejects.toThrow(/overwritten/)
      expect(await git(dir, ['status', '--porcelain=v1'])).toBe(before)
      expect(readFileSync(path.join(dir, file), 'utf8')).toBe('precious draft\n')
      expect(await sha(dir)).toBe(base)
      expect((await readBranches(dir)).some((entry) => ['new-branch', 'topic'].includes(entry.name))).toBe(false)
    }
  })

  for (const checkout of ['local', 'tracking', 'create'] as const) {
    test(`ignored files survive ${checkout} checkout refusal without changing HEAD, status, index or refs`, async () => {
      const { dir } = await fixture()
      await git(dir, ['switch', 'local-base'])
      writeFileSync(path.join(dir, '.env'), 'FIXTURE_MODE=tracked-destination\n')
      await git(dir, ['add', '.env'])
      await git(dir, ['commit', '-qm', 'track dummy fixture configuration'])
      const destination = await sha(dir)
      await git(dir, ['update-ref', 'refs/remotes/origin/topic', destination])
      await git(dir, ['switch', 'main'])
      const exclude = path.join(dir, '.git/info/exclude')
      writeFileSync(exclude, readFileSync(exclude, 'utf8') + '\n.env\n')
      const ignored = path.join(dir, '.env')
      writeFileSync(ignored, 'FIXTURE_MODE=ignored-local\n')
      writeFileSync(path.join(dir, 'staged.txt'), 'unrelated staged fixture content\n')
      await git(dir, ['add', 'staged.txt'])
      expect((await git(dir, ['check-ignore', '.env'])).trim()).toBe('.env')
      const status = await git(dir, ['status', '--porcelain=v1'])
      expect(status).toContain('A  staged.txt')
      const head = await sha(dir)
      const branches = await readBranches(dir)
      const index = path.join(dir, '.git/index')
      const indexBytes = readFileSync(index)
      const ignoredBytes = readFileSync(ignored)
      const selection = await select(dir, checkout === 'local' ? 'refs/heads/local-base' : 'refs/remotes/origin/topic')
      const action = () => checkout === 'create'
        ? createBranch(dir, 'ignored-copy', selection)
        : switchBranch(dir, selection)
      await expect(action()).rejects.toMatchObject({
        code: 1, stderr: expect.stringContaining('.env'), message: expect.stringContaining('would be overwritten'),
      })
      expect(readFileSync(ignored)).toEqual(ignoredBytes)
      expect(readFileSync(index)).toEqual(indexBytes)
      expect(await sha(dir)).toBe(head)
      expect(await git(dir, ['status', '--porcelain=v1'])).toBe(status)
      expect(await readBranches(dir)).toEqual(branches)

      // Removing only the dummy ignored collision lets the same checkout proceed with the staged work intact.
      unlinkSync(ignored)
      await action()
      expect(await sha(dir)).toBe(destination)
      expect(readFileSync(ignored, 'utf8')).toBe('FIXTURE_MODE=tracked-destination\n')
      expect(await git(dir, ['status', '--porcelain=v1'])).toBe(status)
      expect((await readBranches(dir)).find((branch) => branch.current)).toMatchObject({
        name: checkout === 'local' ? 'local-base' : checkout === 'tracking' ? 'topic' : 'ignored-copy',
        upstreamRef: checkout === 'tracking' ? 'refs/remotes/origin/topic' : null,
      })
    })
  }

  test('safe dirty switching succeeds and a branch checked out elsewhere retains Git refusal', async () => {
    const { dir } = await fixture()
    writeFileSync(path.join(dir, 'unrelated.txt'), 'keep\n')
    await switchBranch(dir, await select(dir, 'refs/heads/local-base'))
    expect(readFileSync(path.join(dir, 'unrelated.txt'), 'utf8')).toBe('keep\n')
    await git(dir, ['switch', 'main'])
    const linked = path.join(dir, 'linked')
    await git(dir, ['worktree', 'add', '-q', linked, 'local-base'])
    await expect(switchBranch(dir, await select(dir, 'refs/heads/local-base'))).rejects.toThrow(/already (used|checked out)/)
    expect((await readStatus(dir)).head).toBe('main')
  })
  test('an unborn current base refuses creation but an explicit fetched base works', async () => {
    const { dir: source, tip } = await fixture()
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-unborn-'))
    repos.push(dir)
    await git(dir, ['init', '-q', '-b', 'unborn'])
    await git(dir, ['remote', 'add', 'origin', source])
    await git(dir, ['fetch', '-q', 'origin', 'refs/heads/local-base:refs/remotes/origin/topic'])
    await expect(createBranch(dir, 'no-commit', { fullRef: 'HEAD', hash: '0'.repeat(40) })).rejects.toThrow('Create a commit first')
    await createBranch(dir, 'from-fetched', await select(dir, 'refs/remotes/origin/topic'))
    expect(await sha(dir)).toBe(tip)
    expect((await readBranches(dir)).find((entry) => entry.current)!.upstreamRef).toBeNull()
  })

  test('external index locks are retained and a failed branch write releases the application lock', async () => {
    const { withRepoLock, repoLockHolder } = await import('../src/main/repo-lock')
    const { dir } = await fixture()
    const remote = await select(dir, 'refs/remotes/origin/topic')
    const lock = path.join(dir, '.git/index.lock')
    writeFileSync(lock, 'external lock owner')
    await expect(withRepoLock(dir, 'repo:create-branch', () => createBranch(dir, 'after-lock', remote))).rejects.toThrow('index.lock')
    expect(repoLockHolder(dir)).toBeNull()
    expect(readFileSync(lock, 'utf8')).toBe('external lock owner')
    expect((await readBranches(dir)).some((entry) => entry.name === 'after-lock')).toBe(false)
    unlinkSync(lock)
    await withRepoLock(dir, 'repo:create-branch', () => createBranch(dir, 'after-lock', remote))
    expect((await readStatus(dir)).head).toBe('after-lock')
  })

  test('branch menu writes act on the exact local branch shown, never force, overwrite, self-track or touch the remote', async () => {
    const { dir, base, tip } = await fixture()
    const topic = await select(dir, 'refs/heads/local-base')
    // Unmerged into HEAD with no upstream: the safe delete refuses, keeps the commit and names its tip. So do the checked-out
    // branch and an identity whose commit changed since it was shown.
    // The read-only check predicts the same refusal, so the delete asks once (#86), and a merged branch passes it.
    expect(await branchUnmerged(dir, topic)).toEqual({ tip: tip.slice(0, 7), into: 'HEAD' })
    await git(dir, ['branch', 'merged', 'HEAD'])
    const merged = await select(dir, 'refs/heads/merged')
    expect(await branchUnmerged(dir, merged)).toBeNull()
    expect(await deleteBranch(dir, merged)).toEqual({ unmerged: null })
    expect(await deleteBranch(dir, topic)).toEqual({ unmerged: { tip: tip.slice(0, 7), into: 'HEAD' } })
    expect(await sha(dir, 'refs/heads/local-base')).toBe(tip)
    await expect(deleteBranch(dir, topic, 'yes')).rejects.toThrow('Invalid force flag')
    // With force, after the user confirmed, the same refusal deletes the branch with -D.
    await git(dir, ['branch', 'extra', tip])
    const extra = await select(dir, 'refs/heads/extra')
    expect((await deleteBranch(dir, extra)).unmerged).not.toBeNull()
    // Forced, it still deletes only at the confirmed commit, then drops the branch's settings as git branch -D does.
    await expect(deleteBranch(dir, { ...extra, hash: base }, true)).rejects.toThrow('disappeared or changed')
    // A bisect (or rebase) that will check the branch out again keeps it, as git branch -D would.
    writeFileSync(path.join(dir, '.git', 'BISECT_START'), 'extra\n')
    await expect(deleteBranch(dir, extra, true)).rejects.toThrow('in use')
    unlinkSync(path.join(dir, '.git', 'BISECT_START'))
    await git(dir, ['config', 'branch.extra.remote', 'origin'])
    expect(await deleteBranch(dir, extra, true)).toEqual({ unmerged: null })
    expect((await readBranches(dir)).some((entry) => entry.fullRef === 'refs/heads/extra')).toBe(false)
    expect(await git(dir, ['config', '--get-regexp', '^branch\\.extra\\.']).catch(() => '')).toBe('')
    await git(dir, ['branch', 'extra', tip])
    expect(await deleteBranch(dir, await select(dir, 'refs/heads/extra'), true)).toEqual({ unmerged: null })
    await expect(deleteBranch(dir, await select(dir, 'refs/heads/main'))).rejects.toThrow('checked out')
    await expect(renameBranch(dir, { ...topic, hash: base }, 'stale')).rejects.toThrow('disappeared or changed')
    await expect(setUpstream(dir, topic, topic)).rejects.toThrow('itself')
    await setUpstream(dir, topic, await select(dir, 'refs/remotes/origin/topic'))
    // A rename never replaces another branch, and carries the upstream to the new name.
    await expect(renameBranch(dir, topic, 'main')).rejects.toThrow('already exists')
    await renameBranch(dir, topic, 'renamed')
    const renamed = (await readBranches(dir)).find((entry) => entry.name === 'renamed')!
    expect(renamed).toMatchObject({ hash: tip, upstreamRef: 'refs/remotes/origin/topic' })
    await unsetUpstream(dir, await select(dir, 'refs/heads/renamed'))
    await expect(unsetUpstream(dir, await select(dir, 'refs/heads/renamed'))).rejects.toThrow('no upstream')
    await git(dir, ['merge', '-q', '--ff-only', 'renamed'])
    await deleteBranch(dir, await select(dir, 'refs/heads/renamed'))
    expect((await readBranches(dir)).map((entry) => entry.fullRef)).toEqual(['refs/heads/main', 'refs/remotes/origin/topic'])
    expect(await sha(dir, 'refs/remotes/origin/topic')).toBe(tip)
  })

  test('renaming refuses upstream settings in an included config without changing the branch or tracking', async () => {
    const { dir, tip } = await fixture()
    const included = path.join(dir, '.git', 'included-tracking.config')
    const content = '[branch "local-base"]\n\tremote = origin\n\tmerge = refs/heads/topic\n'
    writeFileSync(included, content)
    await git(dir, ['config', 'include.path', included])
    const topic = await select(dir, 'refs/heads/local-base')
    await expect(renameBranch(dir, topic, 'renamed')).rejects.toThrow('outside the repository config')
    expect((await readBranches(dir)).find((entry) => entry.fullRef === topic.fullRef))
      .toMatchObject({ hash: tip, upstreamRef: 'refs/remotes/origin/topic' })
    expect((await readBranches(dir)).some((entry) => entry.name === 'renamed')).toBe(false)
    expect(readFileSync(included, 'utf8')).toBe(content)
  })

  test('hidden branches leave History without taking ancestry a shown branch reaches', async () => {
    const { dir, base, tip } = await fixture()
    // A remote HEAD alias of a hidden branch must not bring it back.
    await git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/topic'])
    const hashes = async (hidden: string[]) => (await readHistory(dir, 0, 10, [], hidden)).map((entry) => entry.hash)
    const both = ['refs/heads/local-base', 'refs/remotes/origin/topic']
    expect(await hashes([])).toEqual([tip, base])
    expect(await hashes([both[0]])).toEqual([tip, base])
    expect(await hashes(both)).toEqual([base])
    expect(await searchHistory(dir, 'topic', [], both)).toEqual([])
    expect(await hashes([...both, 'refs/heads/main'])).toEqual([])
    // Focus (Show in History) lists one branch and HEAD, whatever is hidden, and never another branch's commits.
    const focused = async (focus: string, hidden: string[] = []) => (await readHistory(dir, 0, 10, [], hidden, focus)).map((entry) => entry.hash)
    expect(await focused('refs/heads/local-base', both)).toEqual([tip, base])
    expect(await focused('refs/heads/main')).toEqual([base])
    await expect(focused('refs/heads/gone')).rejects.toThrow('gone no longer exists')
    // A base leaves out every commit that branch has, HEAD included, as `git log base..focus`.
    const over = async (focus: string, base: string) => (await readHistory(dir, 0, 10, [], [], focus, base)).map((entry) => entry.hash)
    expect(await over('refs/heads/local-base', 'refs/heads/main')).toEqual([tip])
    expect(await over('refs/heads/main', 'refs/heads/local-base')).toEqual([])
    expect((await searchHistory(dir, 'topic', [], [], 'refs/heads/local-base', 'refs/heads/main')).map((entry) => entry.hash)).toEqual([tip])
    expect(await searchHistory(dir, 'topic', [], [], 'refs/heads/local-base', 'refs/heads/local-base')).toEqual([])
    await expect(over('refs/heads/local-base', 'refs/heads/gone')).rejects.toThrow('gone no longer exists')
  })

})

describe('writes that could overwrite untracked or ignored files', () => {
  const dirs: string[] = []
  afterAll(() => dirs.forEach(cleanup))
  const sha = async (dir: string, ref = 'HEAD') => (await git(dir, ['rev-parse', ref])).trim()
  const read = (dir: string, file: string) => readFileSync(path.join(dir, file), 'utf8')
  // A local clone and a second clone that pushes to the same bare remote. `.env` and `*.secret` are ignored in both.
  const fixture = async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-ignored-'))
    dirs.push(dir)
    const remote = path.join(dir, 'remote.git'), local = path.join(dir, 'local'), other = path.join(dir, 'other')
    await git(dir, ['init', '-q', '--bare', '-b', 'main', remote])
    await git(dir, ['clone', '-q', remote, other])
    for (const clone of [other]) {
      await git(clone, ['config', 'user.name', 'Guard Test'])
      await git(clone, ['config', 'user.email', 'guard@example.com'])
    }
    writeFileSync(path.join(other, '.gitignore'), '.env\n*.secret\n')
    await git(other, ['add', '.gitignore'])
    await git(other, ['commit', '-qm', 'base'])
    await git(other, ['push', '-q', '-u', 'origin', 'main'])
    await git(dir, ['clone', '-q', remote, local])
    await git(local, ['config', 'user.name', 'Guard Test'])
    await git(local, ['config', 'user.email', 'guard@example.com'])
    return { dir, local, other }
  }
  // Writes files in the pushing clone (null removes one), force-adds them past .gitignore, commits and pushes.
  const publish = async (other: string, files: Record<string, string | null>, message: string) => {
    for (const [file, text] of Object.entries(files)) {
      if (text === null) await git(other, ['rm', '-rq', '--', file])
      else {
        mkdirSync(path.dirname(path.join(other, file)), { recursive: true })
        writeFileSync(path.join(other, file), text)
        await git(other, ['add', '-f', '--', file])
      }
    }
    await git(other, ['commit', '-qm', message])
    await git(other, ['push', '-q', 'origin', 'main'])
    return sha(other)
  }

  for (const mode of ['merge', 'rebase'] as const) {
    test(`a ${mode} pull integrates only what its one fetch saw, and refuses a later commit that tracks an ignored file`, async () => {
      const { dir, local, other } = await fixture()
      const seen = await publish(other, { 'b.txt': 'b\n' }, 'b')
      writeFileSync(path.join(local, '.env'), 'SECRET=local\n')
      // The remote advances the moment the fetch updates origin/main, before any merge or rebase runs.
      const hooks = path.join(dir, 'hooks')
      mkdirSync(hooks)
      writeFileSync(path.join(hooks, 'reference-transaction'), [
        '#!/bin/sh',
        '[ "$1" = committed ] || exit 0',
        'grep -q refs/remotes/origin/main || exit 0',
        `[ -e '${dir}/advanced' ] && exit 0`,
        `touch '${dir}/advanced'`,
        `cd '${other}' && env -i PATH="$PATH" HOME="$HOME" sh -c 'echo REMOTE=1 > .env && git add -f .env && git commit -qm late && git push -q origin main'`,
      ].join('\n'))
      chmodSync(path.join(hooks, 'reference-transaction'), 0o755)
      await git(local, ['config', 'core.hooksPath', hooks])
      await pull(local, mode)
      const late = await sha(other)
      expect(late).not.toBe(seen)
      expect(await sha(local)).toBe(seen)
      expect(read(local, '.env')).toBe('SECRET=local\n')
      // The next pull sees the late commit and refuses it, Git's flag for a merge and the guard for a rebase.
      await expect(pull(local, mode)).rejects.toThrow(/\.env/)
      expect(read(local, '.env')).toBe('SECRET=local\n')
      expect(await sha(local)).toBe(seen)
    })
  }

  test('a merge pull with pull.ff=only merges diverged branches, as git pull --no-rebase does', async () => {
    const { local, other } = await fixture()
    await publish(other, { 'b.txt': 'b\n' }, 'b')
    writeFileSync(path.join(local, 'c.txt'), 'c\n')
    await git(local, ['add', 'c.txt'])
    await git(local, ['commit', '-qm', 'c'])
    await git(local, ['config', 'pull.ff', 'only'])
    await pull(local, 'merge')
    expect((await git(local, ['rev-list', '--parents', '-n1', 'HEAD'])).trim().split(' ')).toHaveLength(3)
  })

  // HEAD and the upstream both track .env; the user untracks it with git rm --cached and keeps a secret in it.
  const untracked = async () => {
    const { local, other } = await fixture()
    await publish(other, { '.env': 'COMMITTED=1\n' }, 'env')
    await git(local, ['pull', '-q'])
    await git(local, ['rm', '-q', '--cached', '.env'])
    writeFileSync(path.join(local, '.env'), 'SECRET=local\n')
    return { local, other }
  }
  const refused = /untracked or ignored files: \.env\b/

  test('reset to upstream keeps a file untracked with git rm --cached, even when the upstream did not change it', async () => {
    const { local } = await untracked()
    const head = await sha(local)
    await expect(resetToUpstream(local)).rejects.toThrow(refused)
    expect(read(local, '.env')).toBe('SECRET=local\n')
    expect(await sha(local)).toBe(head)
  })

  test('pull and cherry-pick refuse to write back a file untracked with git rm --cached', async () => {
    const pulled = await untracked()
    const head = await sha(pulled.local)
    await publish(pulled.other, { 'b.txt': 'b\n' }, 'b')
    await expect(pull(pulled.local, 'merge')).rejects.toThrow(refused)
    expect(read(pulled.local, '.env')).toBe('SECRET=local\n')
    expect(await sha(pulled.local)).toBe(head)
    const picked = await untracked()
    const commit = await publish(picked.other, { 'b.txt': 'b\n' }, 'b')
    await git(picked.local, ['fetch', '-q'])
    await expect(cherryPick(picked.local, commit)).rejects.toThrow(refused)
    expect(read(picked.local, '.env')).toBe('SECRET=local\n')
  })

  test('a folder of tracked files may become a file, but not while it holds an ignored file', async () => {
    const { local, other } = await fixture()
    await publish(other, { 'config/old.txt': 'old\n' }, 'folder')
    await git(local, ['pull', '-q'])
    await publish(other, { config: null }, 'drop folder')
    await publish(other, { config: 'FILE\n' }, 'file')
    await git(local, ['fetch', '-q'])
    writeFileSync(path.join(local, 'config', '.env'), 'SECRET=local\n')
    await expect(resetToUpstream(local)).rejects.toThrow('config/.env')
    expect(read(local, 'config/.env')).toBe('SECRET=local\n')
    unlinkSync(path.join(local, 'config', '.env'))
    await resetToUpstream(local)
    expect(read(local, 'config')).toBe('FILE\n')
  })

  test('a renamed path with spaces and non-ASCII letters is checked under its new name', async () => {
    const { local, other } = await fixture()
    await publish(other, { 'docs/old name.txt': 'tracked\n' }, 'doc')
    await git(local, ['pull', '-q'])
    mkdirSync(path.join(other, 'dócs'))
    await git(other, ['mv', 'docs/old name.txt', 'dócs/nëw näme.secret'])
    const renamed = await publish(other, {}, 'rename')
    await git(local, ['fetch', '-q'])
    mkdirSync(path.join(local, 'dócs'))
    writeFileSync(path.join(local, 'dócs', 'nëw näme.secret'), 'local\n')
    await expect(cherryPick(local, renamed)).rejects.toThrow('dócs/nëw näme.secret')
    expect(read(local, 'dócs/nëw näme.secret')).toBe('local\n')
    unlinkSync(path.join(local, 'dócs', 'nëw näme.secret'))
    await cherryPick(local, renamed)
    expect(read(local, 'dócs/nëw näme.secret')).toBe('tracked\n')
  })

  const index = (dir: string) => git(dir, ['ls-files', '-s'])
  // Runs `run` with a git on PATH that fails like an older Git on any argument matching `reject`.
  const withOlderGit = async <T>(dir: string, reject: string | undefined, run: () => Promise<T>) => {
    if (!reject) return run()
    const bin = path.join(dir, 'older-git')
    mkdirSync(bin)
    writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor arg do case "$arg" in ${reject}) echo "error: unknown option $arg" >&2; exit 129;; esac; done\nexec '${Bun.which('git')}' "$@"\n`)
    chmodSync(path.join(bin, 'git'), 0o755)
    const saved = process.env.PATH
    process.env.PATH = `${bin}:${saved}`
    try { return await run() } finally { process.env.PATH = saved }
  }

  // Git 2.38 and 2.39 have merge-tree --write-tree but not --merge-base; Git before 2.38 can't preview at all.
  for (const [git_, reject, refused] of [['this', undefined, 'E/new.secret'], ['2.39', '--merge-base=*', 'E/new.secret'], ['2.37', '--write-tree', 'needs Git 2.38']] as const) {
    test(`a cherry-pick into a folder HEAD renamed is checked where Git puts the file, with Git ${git_}`, async () => {
      const { dir, local, other } = await fixture()
      await publish(other, { 'D/a.txt': 'a\n', 'D/b.txt': 'b\n' }, 'folder')
      await git(local, ['pull', '-q'])
      const added = await publish(other, { 'D/new.secret': 'COMMITTED=1\n' }, 'add')
      await git(local, ['fetch', '-q'])
      await git(local, ['mv', 'D', 'E'])
      await git(local, ['commit', '-qm', 'rename'])
      writeFileSync(path.join(local, 'E', 'new.secret'), 'SECRET=local\n')
      const head = await sha(local), staged = await index(local)
      await expect(withOlderGit(dir, reject, () => cherryPick(local, added))).rejects.toThrow(refused)
      expect(read(local, 'E/new.secret')).toBe('SECRET=local\n')
      expect(await sha(local)).toBe(head)
      expect(await index(local)).toBe(staged)
    })
  }

  test('a rebase pull checks where its replayed local commits write, as into a folder the upstream renamed', async () => {
    const { local, other } = await fixture()
    await publish(other, { 'D/a.txt': 'a\n', 'D/b.txt': 'b\n' }, 'folder')
    await git(local, ['pull', '-q'])
    writeFileSync(path.join(local, 'D', 'new.secret'), 'COMMITTED=1\n')
    await git(local, ['add', '-f', 'D/new.secret'])
    await git(local, ['commit', '-qm', 'local adds secret'])
    await git(other, ['mv', 'D', 'E'])
    await publish(other, {}, 'rename')
    mkdirSync(path.join(local, 'E'))
    writeFileSync(path.join(local, 'E', 'new.secret'), 'SECRET=local\n')
    const head = await sha(local), staged = await index(local)
    await expect(pull(local, 'rebase')).rejects.toThrow('E/new.secret')
    expect(read(local, 'E/new.secret')).toBe('SECRET=local\n')
    expect(await sha(local)).toBe(head)
    expect(await index(local)).toBe(staged)
    expect(await git(local, ['status', '--porcelain'])).toBe('')
  })

  // The apply backend replays the commit that adds D/new.secret as a patch, at D/new.secret, not where a merge puts it.
  test('a rebase pull under rebase.backend=apply is refused before it replays a commit as a patch', async () => {
    const { local, other } = await fixture()
    await git(local, ['config', 'rebase.backend', 'apply'])
    const folder = await publish(other, { 'D/a': 'a\n', 'D/b': 'b\n' }, 'folder')
    await pull(local, 'rebase')
    expect(await sha(local)).toBe(folder)
    writeFileSync(path.join(local, 'D', 'new.secret'), 'COMMITTED=1\n')
    await git(local, ['add', '-f', 'D/new.secret'])
    await git(local, ['commit', '-qm', 'add secret'])
    await git(local, ['rm', '-q', 'D/new.secret'])
    await git(local, ['commit', '-qm', 'remove secret'])
    const ahead = await sha(local)
    await pull(local, 'rebase')
    expect(await sha(local)).toBe(ahead)
    await git(other, ['mv', 'D', 'E'])
    await publish(other, {}, 'rename')
    writeFileSync(path.join(local, 'D', 'new.secret'), 'SECRET=local\n')
    const head = await sha(local), staged = await index(local), status = await git(local, ['status', '--porcelain=v2', '--ignored'])
    await expect(pull(local, 'rebase')).rejects.toThrow('rebase.backend')
    expect(read(local, 'D/new.secret')).toBe('SECRET=local\n')
    expect(await sha(local)).toBe(head)
    expect(await index(local)).toBe(staged)
    expect(await git(local, ['status', '--porcelain=v2', '--ignored'])).toBe(status)
    expect(existsSync(path.join(local, '.git', 'rebase-apply'))).toBe(false)
    expect(existsSync(path.join(local, '.git', 'rebase-merge'))).toBe(false)
    expect((await git(local, ['config', '--get', 'rebase.backend'])).trim()).toBe('apply')
  })

  // macOS disks match names across case and Unicode form, and Git does too under core.ignorecase and precomposeUnicode.
  test('a tracked file under another case and Unicode form is not untracked, but an untracked one in either form is', async () => {
    const { local, other } = await fixture()
    const nfc = 'café.txt'.normalize('NFC'), secret = 'clé.secret'.normalize('NFC')
    await publish(other, { [nfc]: 'tracked\n' }, 'cafe')
    await git(local, ['pull', '-q'])
    // The upstream renames it by case only, and adds a file the local clone keeps as an ignored secret.
    const blob = (await git(other, ['rev-parse', `HEAD:${nfc}`])).trim()
    await git(other, ['rm', '-q', '--cached', nfc])
    await git(other, ['update-index', '--add', '--cacheinfo', `100644,${blob},CAFÉ.txt`.normalize('NFC')])
    await publish(other, { [secret]: 'COMMITTED=1\n' }, 'rename')
    await git(local, ['fetch', '-q'])
    // The local clone's tracked file becomes NFD on disk, which Git still sees as unchanged.
    renameSync(path.join(local, nfc), path.join(local, 'moving'))
    renameSync(path.join(local, 'moving'), path.join(local, nfc.normalize('NFD')))
    expect(await git(local, ['status', '--porcelain'])).toBe('')
    writeFileSync(path.join(local, secret.normalize('NFD')), 'SECRET=local\n')
    await expect(resetToUpstream(local)).rejects.toThrow(`files: ${secret}. Move`)
    await git(local, ['config', 'core.precomposeUnicode', 'false'])
    await expect(resetToUpstream(local)).rejects.toThrow(secret)
    expect(read(local, secret)).toBe('SECRET=local\n')
    await git(local, ['config', 'core.precomposeUnicode', 'true'])
    unlinkSync(path.join(local, secret))
    await resetToUpstream(local)
    expect(read(local, 'CAFÉ.txt')).toBe('tracked\n')
  })

  // HEAD has a folder `slot` where the change adds a file, so Git moves that file aside to slot~<label>, a label only the
  // operation picks: a commit's abbreviated hash and subject, or Stashed changes.
  for (const kind of ['cherry-pick', 'root cherry-pick', 'stash apply'] as const) {
    test(`a ${kind} keeps an ignored file where Git moves a conflicting file aside`, async () => {
      const { local } = await fixture()
      writeFileSync(path.join(local, '.git', 'info', 'exclude'), 'slot~*\n')
      writeFileSync(path.join(local, 'slot'), 'COMMITTED=1\n')
      await git(local, ['add', 'slot'])
      let target = 'stash@{0}'
      if (kind === 'stash apply') await git(local, ['stash', 'push', '-qm', 'add slot'])
      else {
        await git(local, ['commit', '-qm', 'add slot'])
        target = kind === 'cherry-pick' ? await sha(local)
          : (await git(local, ['commit-tree', '-m', 'add slot', 'HEAD^{tree}'])).trim()
        await git(local, ['reset', '-q', '--hard', 'HEAD^'])
      }
      const aside = kind === 'stash apply' ? 'slot~Stashed changes' : `slot~${(await git(local, ['rev-parse', '--short', target])).trim()} (add slot)`
      mkdirSync(path.join(local, 'slot'))
      writeFileSync(path.join(local, 'slot', 'a'), 'a\n')
      await git(local, ['add', 'slot/a'])
      await git(local, ['commit', '-qm', 'add folder'])
      writeFileSync(path.join(local, aside), 'SECRET=local\n')
      const head = await sha(local), staged = await index(local), stashes = await git(local, ['stash', 'list'])
      const run = () => kind === 'stash apply' ? stashAction(local, 'apply', target) : cherryPick(local, target)
      await expect(run()).rejects.toThrow(`files: ${aside}. Move`)
      expect(read(local, aside)).toBe('SECRET=local\n')
      expect(await sha(local)).toBe(head)
      expect(await index(local)).toBe(staged)
      expect(await git(local, ['stash', 'list'])).toBe(stashes)
      expect(await git(local, ['status', '--porcelain'])).toBe('')
      // With the name free, Git's own conflict goes ahead as usual.
      unlinkSync(path.join(local, aside))
      await expect(run()).rejects.toThrow()
      expect(read(local, aside)).toBe('COMMITTED=1\n')
    })
  }

  test('a rebase pull that rebase.rebaseMerges would redo merges for is refused before it writes', async () => {
    const { local, other } = await fixture()
    await publish(other, { 'f.txt': 'base\n', 'D/a': 'a\n', 'D/b': 'b\n' }, 'common base')
    await git(local, ['pull', '-q'])
    // A side branch edits f.txt and adds D/new.secret while main edits f.txt and renames D to E. Their merge puts the
    // secret at E/new.secret and a later commit removes it, so only redoing that merge writes it.
    await git(local, ['switch', '-qc', 'side'])
    writeFileSync(path.join(local, 'f.txt'), 'side\n')
    await git(local, ['commit', '-qam', 'side edits f'])
    writeFileSync(path.join(local, 'D', 'new.secret'), 'COMMITTED=1\n')
    await git(local, ['add', '-f', 'D/new.secret'])
    await git(local, ['commit', '-qm', 'side adds secret'])
    await git(local, ['switch', '-q', 'main'])
    writeFileSync(path.join(local, 'f.txt'), 'main\n')
    await git(local, ['commit', '-qam', 'main edits f'])
    await git(local, ['mv', 'D', 'E'])
    await git(local, ['commit', '-qm', 'main renames D'])
    await expect(git(local, ['merge', '-q', '--no-edit', 'side'])).rejects.toThrow()
    writeFileSync(path.join(local, 'f.txt'), 'resolved\n')
    await git(local, ['add', '-f', '.'])
    await git(local, ['commit', '-qm', 'merge side'])
    await git(local, ['rm', '-q', 'E/new.secret'])
    await git(local, ['commit', '-qm', 'remove secret'])
    await publish(other, { 'up.txt': 'up\n' }, 'upstream advances')
    await git(local, ['config', 'rebase.rebaseMerges', 'true'])
    writeFileSync(path.join(local, 'E', 'new.secret'), 'SECRET=local\n')
    const head = await sha(local), staged = await index(local)
    await expect(pull(local, 'rebase')).rejects.toThrow('rebase.rebaseMerges')
    expect(read(local, 'E/new.secret')).toBe('SECRET=local\n')
    expect(await sha(local)).toBe(head)
    expect(await index(local)).toBe(staged)
    expect(await git(local, ['status', '--porcelain'])).toBe('')
    expect(existsSync(path.join(local, '.git', 'rebase-merge'))).toBe(false)
    // A branch with no merges has none to redo, so the setting changes nothing there.
    const linear = await fixture()
    await git(linear.local, ['config', 'rebase.rebaseMerges', 'true'])
    writeFileSync(path.join(linear.local, 'c.txt'), 'c\n')
    await git(linear.local, ['add', 'c.txt'])
    await git(linear.local, ['commit', '-qm', 'c'])
    const upstream = await publish(linear.other, { 'b.txt': 'b\n' }, 'b')
    await pull(linear.local, 'rebase')
    expect(await sha(linear.local, 'HEAD^')).toBe(upstream)
    expect(read(linear.local, 'c.txt')).toBe('c\n')
  })

  // A branch with no commits yet that tracks the populated remote, as after git init, git remote add and a fetch.
  for (const mode of ['merge', 'rebase', 'named'] as const) {
    test(`a ${mode} pull into a branch with no commits checks out the remote, but not over an ignored file it tracks`, async () => {
      const { dir, other } = await fixture()
      const fresh = path.join(dir, 'fresh')
      await git(dir, ['init', '-q', '-b', 'main', fresh])
      await git(fresh, ['remote', 'add', 'origin', path.join(dir, 'remote.git')])
      await git(fresh, ['fetch', '-q', 'origin'])
      await git(fresh, ['config', 'branch.main.remote', 'origin'])
      await git(fresh, ['config', 'branch.main.merge', 'refs/heads/main'])
      const remote = await publish(other, { '.env': 'COMMITTED=1\n' }, 'env')
      writeFileSync(path.join(fresh, '.git', 'info', 'exclude'), '.env\n')
      writeFileSync(path.join(fresh, '.env'), 'SECRET=local\n')
      const run = () => mode === 'named' ? pullFrom(fresh, 'origin', 'main') : pull(fresh, mode)
      await expect(run()).rejects.toThrow('files: .env. Move')
      expect(read(fresh, '.env')).toBe('SECRET=local\n')
      await expect(sha(fresh)).rejects.toThrow()
      expect(await index(fresh)).toBe('')
      unlinkSync(path.join(fresh, '.env'))
      await run()
      expect(await sha(fresh)).toBe(remote)
      expect(read(fresh, '.env')).toBe('COMMITTED=1\n')
      expect(await git(fresh, ['status', '--porcelain'])).toBe('')
    })
  }

  // The toolbar's Fetch and Push dropdown modes, against a local bare remote.
  const commitFile = async (dir: string, file: string, text: string) => {
    writeFileSync(path.join(dir, file), text)
    await git(dir, ['add', file])
    await git(dir, ['commit', '-qm', file])
    return sha(dir)
  }

  test('pull --ff-only fast-forwards a branch that is only behind, leaves one only ahead, and refuses a diverged one without writing', async () => {
    const { local, other } = await fixture()
    const upstream = await publish(other, { 'b.txt': 'b\n' }, 'b')
    await pull(local, 'ff-only')
    expect(await sha(local)).toBe(upstream)
    expect((await git(local, ['rev-list', '--parents', '-n1', 'HEAD'])).trim().split(' ')).toHaveLength(2)
    const mine = await commitFile(local, 'c.txt', 'c\n')
    await pull(local, 'ff-only')
    expect(await sha(local)).toBe(mine)
    await publish(other, { 'd.txt': 'd\n' }, 'd')
    await expect(pull(local, 'ff-only')).rejects.toThrow(/fast-forward/)
    expect(await sha(local)).toBe(mine)
  })

  test('pull --rebase --autostash rebases over uncommitted edits and puts them back, beside ignored files', async () => {
    const { local, other } = await fixture()
    await commitFile(local, 'c.txt', 'c\n')
    const upstream = await publish(other, { 'b.txt': 'b\n' }, 'b')
    writeFileSync(path.join(local, 'c.txt'), 'c edited\n')
    writeFileSync(path.join(local, '.env'), 'SECRET=local\n')
    // Without autostash, Git refuses to rebase a dirty tree.
    await expect(pull(local, 'rebase')).rejects.toThrow()
    await pull(local, 'rebase-autostash')
    expect(await sha(local, 'HEAD^')).toBe(upstream)
    expect(read(local, 'c.txt')).toBe('c edited\n')
    expect(read(local, '.env')).toBe('SECRET=local\n')
    expect(await git(local, ['stash', 'list'])).toBe('')
  })

  test('pull --rebase --autostash refuses before writing when putting the stash back would replace an ignored file', async () => {
    const { local, other } = await fixture()
    await publish(other, { 'D/a': 'a\n' }, 'folder')
    await git(local, ['pull', '-q'])
    await git(other, ['mv', 'D', 'E'])
    await publish(other, {}, 'rename')
    // Only the stash holds D/new.secret. Reapplied after the upstream rename, Git puts it at E/new.secret.
    writeFileSync(path.join(local, 'D', 'new.secret'), 'STAGED=1\n')
    await git(local, ['add', '-f', 'D/new.secret'])
    mkdirSync(path.join(local, 'E'))
    writeFileSync(path.join(local, 'E', 'new.secret'), 'SECRET=local\n')
    const head = await sha(local), staged = await index(local)
    await expect(pull(local, 'rebase-autostash')).rejects.toThrow('files: E/new.secret. Move')
    expect(read(local, 'E/new.secret')).toBe('SECRET=local\n')
    expect(read(local, 'D/new.secret')).toBe('STAGED=1\n')
    expect(await sha(local)).toBe(head)
    expect(await index(local)).toBe(staged)
    expect(await git(local, ['stash', 'list'])).toBe('')

    // A rebase that stops on a conflict would put the stash back onto a tree no one can check yet.
    const stops = await fixture()
    await commitFile(stops.local, 'f.txt', 'local\n')
    await publish(stops.other, { 'f.txt': 'upstream\n' }, 'f')
    writeFileSync(path.join(stops.local, 'c.txt'), 'uncommitted\n')
    await git(stops.local, ['add', 'c.txt'])
    const stopsHead = await sha(stops.local)
    await expect(pull(stops.local, 'rebase-autostash')).rejects.toThrow('stop on a conflict')
    expect(await sha(stops.local)).toBe(stopsHead)
    expect(read(stops.local, 'c.txt')).toBe('uncommitted\n')
    expect(await git(stops.local, ['stash', 'list'])).toBe('')
    expect(existsSync(path.join(stops.local, '.git', 'rebase-merge'))).toBe(false)
  })

  test('fetch --tags brings tags the default fetch skips, and fetch --prune drops deleted remote branches', async () => {
    const { local, other } = await fixture()
    await git(local, ['config', 'fetch.prune', 'false'])
    await git(other, ['tag', 'v1'])
    await git(other, ['push', '-q', 'origin', 'v1', 'HEAD:refs/heads/gone'])
    await fetchAll(local)
    expect(await git(local, ['tag', '--list'])).toBe('')
    await fetchAll(local, 'tags')
    expect((await git(local, ['tag', '--list'])).trim()).toBe('v1')
    await fetchAll(local, 'fetch')
    expect((await git(local, ['branch', '-r'])).includes('origin/gone')).toBe(true)
    await git(other, ['push', '-q', 'origin', ':gone'])
    await fetchAll(local, 'fetch')
    expect((await git(local, ['branch', '-r'])).includes('origin/gone')).toBe(true)
    await fetchAll(local, 'prune')
    expect((await git(local, ['branch', '-r'])).includes('origin/gone')).toBe(false)
  })

  test('fetch --prune deletes local branches whose upstream is gone only when no commit is lost; other fetches keep them', async () => {
    const { dir, local } = await fixture()
    const branch = async (name: string, unique = false) => {
      await git(local, ['branch', name, 'main'])
      if (unique) {
        await git(local, ['switch', '-q', name])
        await commitFile(local, `${name}.txt`, `${name}\n`)
        await git(local, ['switch', '-q', 'main'])
      }
      await git(local, ['push', '-q', '-u', 'origin', name])
    }
    await branch('merged')
    await branch('squashed', true)
    // Two gone branches on one unpushed commit: the first can go, as the second still has it; the second then cannot.
    await branch('twin-a', true)
    await git(local, ['branch', '-f', 'twin-b', 'twin-a'])
    await git(local, ['push', '-q', '-u', 'origin', 'twin-b'])
    await branch('in-worktree')
    await git(local, ['worktree', 'add', '-q', path.join(dir, 'wt'), 'in-worktree'])
    // A branch mid-rebase shows as detached in the worktree list, but Git checks it out again when the rebase ends.
    await branch('rebasing', true)
    await git(local, ['tag', 'keep-rebasing', 'rebasing'])
    await git(local, ['worktree', 'add', '-q', path.join(dir, 'wt-rebase'), 'rebasing'])
    await expect(git(path.join(dir, 'wt-rebase'), ['rebase', '-q', '--no-ff', '--exec', 'false', 'main'])).rejects.toThrow()
    // rebase --update-refs moves every branch in the range when it ends, so those count as in use too.
    await branch('stacked', true)
    await git(local, ['tag', 'keep-stacked', 'stacked'])
    await git(local, ['branch', 'stack-top', 'stacked'])
    await git(local, ['worktree', 'add', '-q', path.join(dir, 'wt-stack'), 'stack-top'])
    await commitFile(path.join(dir, 'wt-stack'), 'top.txt', 'top\n')
    await expect(git(path.join(dir, 'wt-stack'), ['rebase', '-q', '--update-refs', '--no-ff', '--exec', 'false', 'main'])).rejects.toThrow()
    // A symbolic ref only aliases the branch, so it never vouches for the branch's commits.
    await branch('aliased', true)
    await git(local, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/aliased'])
    // A replace graft makes main appear to contain this commit, but the real history decides.
    await branch('grafted', true)
    // On a case-insensitive disk, switching to CASED checks out the ref file cased, and worktree list reports CASED.
    const caseless = existsSync(path.join(local, '.GIT'))
    if (caseless) {
      await branch('cased')
      await git(local, ['worktree', 'add', '-q', '--detach', path.join(dir, 'wt-case')])
      await git(path.join(dir, 'wt-case'), ['switch', '-q', 'CASED'])
    }
    // A legacy info/grafts file fakes the same history and must not count either.
    await branch('legacy-grafted', true)
    // A worktree whose HEAD names a symbolic branch has its target checked out. The alias's own upstream is gone too, and
    // deleting it would leave the worktree on a missing branch and hide that via-alias is checked out.
    await branch('via-alias')
    await git(local, ['symbolic-ref', 'refs/heads/head-alias', 'refs/heads/via-alias'])
    await git(local, ['config', 'branch.head-alias.remote', 'origin'])
    await git(local, ['config', 'branch.head-alias.merge', 'refs/heads/via-alias'])
    await git(local, ['worktree', 'add', '-q', '--detach', path.join(dir, 'wt-alias')])
    await git(path.join(dir, 'wt-alias'), ['symbolic-ref', 'HEAD', 'refs/heads/head-alias'])
    await branch('current')
    await git(local, ['branch', 'no-upstream', 'main'])
    // Settings from an included file outlive the delete, as Git only edits the repository's own config.
    writeFileSync(path.join(dir, 'included.cfg'), '[branch "merged"]\n\tpushRemote = origin\n')
    await git(local, ['config', 'include.path', path.join(dir, 'included.cfg')])
    const goneNames = ['aliased', ...caseless ? ['cased'] : [], 'current', 'grafted', 'in-worktree', 'legacy-grafted', 'merged', 'rebasing', 'squashed', 'stacked', 'twin-a', 'twin-b', 'via-alias']
    await git(local, ['push', '-q', 'origin', '--delete', ...goneNames])
    await git(local, ['replace', '--graft', await sha(local, 'main'), await sha(local, 'grafted')])
    writeFileSync(path.join(local, '.git', 'info', 'grafts'), `${await sha(local, 'main')} ${await sha(local, 'legacy-grafted')}\n`)
    await git(local, ['switch', '-q', 'current'])
    const heads = async () => (await git(local, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).trim().split('\n')
    const all = await heads()

    // The default fetch, as the background fetch runs it, prunes remote refs only.
    expect(await fetchAll(local)).toBeUndefined()
    expect((await readBranches(local)).filter((b) => b.gone).map((b) => b.name).sort())
      .toEqual([...goneNames, 'head-alias'].sort())
    expect(await fetchAll(local, 'fetch')).toBeUndefined()
    expect(await heads()).toEqual(all)

    expect(await fetchAll(local, 'prune')).toEqual({
      deleted: ['merged', 'twin-a'],
      kept: [
        { name: 'aliased', reason: 'unmerged' },
        ...caseless ? [{ name: 'cased', reason: 'worktree' as const }] : [],
        { name: 'current', reason: 'current' },
        { name: 'grafted', reason: 'unmerged' },
        { name: 'head-alias', reason: 'worktree' },
        { name: 'in-worktree', reason: 'worktree' },
        { name: 'legacy-grafted', reason: 'unmerged' },
        { name: 'rebasing', reason: 'worktree' },
        { name: 'squashed', reason: 'unmerged' },
        { name: 'stacked', reason: 'worktree' },
        { name: 'twin-b', reason: 'unmerged' },
        { name: 'via-alias', reason: 'worktree' },
      ],
      settingsLeft: ['merged'],
    })
    expect(await heads()).toEqual(all.filter((name) => name !== 'merged' && name !== 'twin-a'))
    // Like git branch -d, the deleted branch's tracking settings go with it.
    expect(await git(local, ['config', '--local', '--no-includes', '--get-regexp', '^branch\\.(merged|twin-a)\\.']).catch(() => '')).toBe('')
    // Nothing gone is left, so a second prune reports nothing to delete.
    expect((await fetchAll(local, 'prune'))!.deleted).toEqual([])

    // The delete and the witness check are one transaction, so a witness that moved since the check refuses the delete.
    const base = await sha(local, 'main')
    await git(local, ['branch', 'raced', base])
    await git(local, ['tag', 'raced-witness', await sha(local, 'twin-b')])
    expect(await deleteWithWitness(local, 'refs/heads/raced', base, 'refs/tags/raced-witness', base)).toBe('moved')
    expect(await sha(local, 'refs/heads/raced')).toBe(base)
    // A held ref lock is a failure, not a moved branch.
    writeFileSync(path.join(local, '.git', 'refs', 'heads', 'raced.lock'), '')
    expect(await deleteWithWitness(local, 'refs/heads/raced', base, 'refs/heads/main', base)).toBe('failed')
    unlinkSync(path.join(local, '.git', 'refs', 'heads', 'raced.lock'))
    expect(await deleteWithWitness(local, 'refs/heads/raced', base, 'refs/heads/main', base)).toBe('deleted')
    expect(await git(local, ['show-ref', 'refs/heads/raced']).catch(() => '')).toBe('')
  })

  test('fetches from linked worktrees of one repo run one at a time, so they never collide on ref locks', async () => {
    const { dir, local } = await fixture()
    const linked = path.join(dir, 'linked')
    await git(local, ['worktree', 'add', '-q', '-b', 'side', linked])
    // A slow upload-pack that logs when each fetch talks to the remote. Overlapping fetches log start, start.
    const log = path.join(dir, 'upload.log'), script = path.join(dir, 'slow-upload-pack')
    writeFileSync(script, `#!/bin/sh\necho start >> '${log}'\nsleep 0.3\necho end >> '${log}'\nexec git-upload-pack "$@"\n`)
    chmodSync(script, 0o755)
    await git(local, ['config', 'remote.origin.uploadpack', script])
    await Promise.all([fetchAll(linked), pull(local, 'ff-only')])
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['start', 'end', 'start', 'end'])
  })

  // An upload-pack that logs each fetch attempt, then runs `body` (which may fail) before the real one.
  const uploadPack = (dir: string, local: string, body: string) => {
    const log = path.join(dir, 'attempts.log'), script = path.join(dir, 'upload-pack')
    writeFileSync(script, `#!/bin/sh\necho attempt >> '${log}'\n${body}\nexec git-upload-pack "$@"\n`)
    chmodSync(script, 0o755)
    return git(local, ['config', 'remote.origin.uploadpack', script]).then(() => () => readFileSync(log, 'utf8').trim().split('\n').length)
  }

  test('fetch retries a transient failure twice, then reports its error, and never retries a failed login', async () => {
    const { dir, local } = await fixture()
    const attempts = await uploadPack(dir, local, `echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128`)
    await expect(fetchAll(local)).rejects.toThrow('the remote end hung up unexpectedly')
    expect(attempts()).toBe(3)
    const { dir: authDir, local: auth } = await fixture()
    const logins = await uploadPack(authDir, auth, `echo 'fatal: Authentication failed for origin' >&2; exit 128`)
    await expect(fetchAll(auth)).rejects.toThrow('Authentication failed')
    expect(logins()).toBe(1)
  }, 15_000)

  // A case-sensitive host keeps merge/ and Merge/ apart (here in packed-refs). On a case-insensitive disk the clone
  // stores both in one folder, and once both are deleted upstream, Git's own prune fails on its own lock every time.
  const caseCollision = async () => {
    const { dir, other } = await fixture()
    const remote = path.join(dir, 'remote.git'), local = path.join(dir, 'case')
    const base = await sha(other), moved = await publish(other, { 'a.txt': 'a\n' }, 'a'), main = await publish(other, { 'b.txt': 'b\n' }, 'b')
    const pack = (refs: Record<string, string>) => {
      const lines = Object.entries({ main, ...refs }).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, oid]) => `${oid} refs/heads/${name}`)
      writeFileSync(path.join(remote, 'packed-refs'), ['# pack-refs with: peeled fully-peeled sorted ', ...lines, ''].join('\n'))
    }
    await git(remote, ['pack-refs', '--all'])
    pack({ 'Merge/BENE-6450': base, 'merge/BENE-6318-dev': base })
    await git(dir, ['clone', '-q', remote, local])
    pack({ 'Merge/BENE-6450': moved, 'merge/BENE-6318-dev': main })
    await git(local, ['fetch', '-q'])
    pack({})
    const remotes = () => git(local, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes'])
    return { dir, local, base, moved, remotes }
  }
  const caseInsensitive = (() => {
    const probe = mkdtempSync(path.join(tmpdir(), 'bettergit-case-'))
    dirs.push(probe)
    writeFileSync(path.join(probe, 'x'), '')
    return existsSync(path.join(probe, 'X'))
  })()

  test.skipIf(!caseInsensitive)('fetch clears remote branches that differ only in case, one ref at a time, and keeps local branches', async () => {
    const { local, remotes } = await caseCollision()
    await git(local, ['branch', 'merge/BENE-6318-dev', 'HEAD'])
    const branch = await sha(local, 'refs/heads/merge/BENE-6318-dev')
    await expect(git(local, ['fetch', '--prune'])).rejects.toThrow(/could not delete references: cannot lock ref .*File exists/)
    await fetchAll(local)
    expect(await remotes()).not.toMatch(/merge\//i)
    expect(await sha(local, 'refs/heads/merge/BENE-6318-dev')).toBe(branch)
    await git(local, ['fetch', '--prune'])
  }, 15_000)

  test.skipIf(!caseInsensitive)('fetch leaves case-colliding refs to Git when it cannot be sure which refs Git meant', async () => {
    const cases: Record<string, (fixture: Awaited<ReturnType<typeof caseCollision>>) => Promise<unknown>> = {
      // Git shows a pruned refs/heads/origin/x as origin/x, the same as refs/remotes/origin/x.
      'custom refspec': ({ local }) => git(local, ['config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/heads/origin/*']),
      'branch with the shown name': ({ local }) => git(local, ['branch', 'origin/merge/BENE-6318-dev', 'HEAD']),
      // Another Git writes through the shared file during every fetch, so no attempt sees the value it read before.
      'ref changed during fetch': async ({ dir, local, base, moved }) => {
        const ref = 'refs/remotes/origin/Merge/BENE-6318-dev'
        await uploadPack(dir, local, `unset GIT_DIR; now=$(git -C '${local}' rev-parse ${ref}); [ "$now" = ${base} ] && next=${moved} || next=${base}; git -C '${local}' update-ref ${ref} $next`)
      },
    }
    // Settled, so a failing case cannot leave the others writing fixtures after cleanup.
    const results = await Promise.allSettled(Object.entries(cases).map(async ([name, setup]) => {
      const collision = await caseCollision()
      await setup(collision)
      const before = await collision.remotes()
      const ran = git(collision.local, ['fetch', '--prune'])
      if (name !== 'ref changed during fetch') { expect(`${name}: ${await ran.then(() => 'fetched', (error: Error) => error.message)}`).toContain('cannot lock ref'); expect(await collision.remotes()).toBe(before) }
      else await ran.catch(() => undefined)
      const fetched = await fetchAll(collision.local).then(() => 'fetched', (error: Error) => error.message)
      expect(`${name}: ${fetched}`).toMatch(new RegExp(`^${name}: [^]*could not delete references: cannot lock ref`))
      if (name !== 'ref changed during fetch') expect(`${name}: ${await collision.remotes()}`).toBe(`${name}: ${before}`)
      else expect(await collision.remotes()).toMatch(/refs\/remotes\/origin\/Merge\/BENE-6318-dev/)
    }))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }, 20_000)

  test('force with lease refuses an upstream that moved since the fetch, and force replaces it', async () => {
    const { local, other } = await fixture()
    await commitFile(local, 'c.txt', 'c\n')
    await git(local, ['commit', '-q', '--amend', '-m', 'rewritten'])
    const theirs = await publish(other, { 'b.txt': 'b\n' }, 'b')
    await expect(push(local, true, 'main')).rejects.toThrow()
    await expect(push(local, true, 'main', 'force-with-lease')).rejects.toThrow()
    expect(await sha(other, 'origin/main')).toBe(theirs)
    await push(local, true, 'main', 'force')
    expect(await git(local, ['ls-remote', 'origin', 'refs/heads/main'])).toStartWith(await sha(local))
    // After a fetch the lease holds, so a rewrite of the now-known upstream goes through.
    await git(local, ['fetch', '-q'])
    await git(local, ['commit', '-q', '--amend', '-m', 'again'])
    await push(local, true, 'main', 'force-with-lease')
    expect(await git(local, ['ls-remote', 'origin', 'refs/heads/main'])).toStartWith(await sha(local))
  })

  test('push --no-verify skips a failing pre-push hook, and a force push needs an upstream', async () => {
    const { dir, local } = await fixture()
    const hooks = path.join(dir, 'push-hooks')
    mkdirSync(hooks)
    writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\nexit 1\n')
    chmodSync(path.join(hooks, 'pre-push'), 0o755)
    await git(local, ['config', 'core.hooksPath', hooks])
    const mine = await commitFile(local, 'c.txt', 'c\n')
    await expect(push(local, true, 'main')).rejects.toThrow()
    await push(local, true, 'main', 'no-verify')
    expect(await git(local, ['ls-remote', 'origin', 'refs/heads/main'])).toStartWith(mine)
    await expect(push(local, false, 'main', 'force')).rejects.toThrow(/no upstream/)
  })

  test('unknown sync modes are refused before Git runs', async () => {
    const { local, other } = await fixture()
    const head = await sha(local)
    await publish(other, { 'b.txt': 'b\n' }, 'b')
    await expect(pull(local, '--autostash' as never)).rejects.toThrow('Unknown pull mode')
    await expect(fetchAll(local, '--upload-pack=x' as never)).rejects.toThrow('Unknown fetch mode')
    await expect(push(local, true, 'main', '--mirror' as never)).rejects.toThrow('Unknown push mode')
    expect(await sha(local)).toBe(head)
    expect(await git(local, ['rev-parse', 'origin/main'])).toStartWith(head)
  })
})

describe('hunk staging', () => {
  const base = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`)
  const edited = base.map((line, index) => (index === 1 ? 'first change' : index === 17 ? 'second change' : line))
  const text = (lines: string[]) => lines.join('\n') + '\n'

  const dirs: string[] = []
  afterAll(() => dirs.forEach(cleanup))
  async function hunkRepo(committed: string | Buffer, working: string | Buffer, file = 'a.txt') {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-hunks-'))
    dirs.push(dir)
    await git(dir, ['init', '-q', '-b', 'main'])
    await git(dir, ['config', 'user.email', 't@example.com'])
    await git(dir, ['config', 'user.name', 'T'])
    writeFileSync(path.join(dir, file), committed)
    await git(dir, ['add', '--', file])
    await git(dir, ['commit', '-qm', 'base'])
    writeFileSync(path.join(dir, file), working)
    return dir
  }
  const shownHunks = async (dir: string, staged: boolean, ignoreWhitespace = false, context = 3) =>
    (await workingDiff(dir, staged, context, undefined, ignoreWhitespace))[0]?.hunks ?? []
  const requestOf = (hunk: { header: string; lines: { type: 'context' | 'add' | 'del' | 'note'; text: string }[]; id?: string }, staged: boolean, file = 'a.txt', context = 3): HunkRequest =>
    ({ path: file, staged, context, header: hunk.header, lines: hunk.lines.map(({ type, text }) => ({ type, text })), id: hunk.id ?? '' })
  const indexBytes = async (dir: string, file = 'a.txt') => (await gitRaw(dir, ['show', `:${file}`])).stdout

  test('stages only the chosen hunk of two, and unstages it again', async () => {
    const dir = await hunkRepo(text(base), text(edited))
    const hunks = await shownHunks(dir, false)
    expect(hunks).toHaveLength(2)
    await applyHunk(dir, 'stage', requestOf(hunks[0], false))
    expect((await indexBytes(dir)).toString()).toBe(text(base.map((line, index) => (index === 1 ? 'first change' : line))))
    expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(text(edited))
    expect((await shownHunks(dir, false)).map((hunk) => hunk.lines.filter((line) => line.type === 'add').map((line) => line.text))).toEqual([['second change']])
    const staged = await shownHunks(dir, true)
    await applyHunk(dir, 'unstage', requestOf(staged[0], true))
    expect((await indexBytes(dir)).toString()).toBe(text(base))
    expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(text(edited))
  })

  test('discards only the chosen hunk from the working file', async () => {
    const dir = await hunkRepo(text(base), text(edited))
    await applyHunk(dir, 'discard', requestOf((await shownHunks(dir, false))[1], false))
    expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(text(base.map((line, index) => (index === 1 ? 'first change' : line))))
    expect((await indexBytes(dir)).toString()).toBe(text(base))
  })

  test('a hunk changed since it was shown, or shown with whitespace hidden, is refused and changes nothing', async () => {
    const dir = await hunkRepo(text(base), text(edited))
    const shown = (await shownHunks(dir, false))[0]
    const later = text(edited.map((line, index) => (index === 2 ? 'typed since' : line)))
    writeFileSync(path.join(dir, 'a.txt'), later)
    await expect(applyHunk(dir, 'stage', requestOf(shown, false))).rejects.toThrow('changed since it was shown')
    await expect(applyHunk(dir, 'discard', requestOf(shown, false))).rejects.toThrow('changed since it was shown')
    expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(later)
    expect((await indexBytes(dir)).toString()).toBe(text(base))

    const spaced = await hunkRepo(text(base), text(edited.map((line, index) => (index === 2 ? 'line  3' : line))))
    const hidden = (await shownHunks(spaced, false, true))[0]
    await expect(applyHunk(spaced, 'stage', requestOf(hidden, false))).rejects.toThrow('changed since it was shown')
    expect((await indexBytes(spaced)).toString()).toBe(text(base))
  })

  test('refuses untracked, added, binary and conflicted files, and malformed requests', async () => {
    const dir = await hunkRepo(text(base), text(edited))
    writeFileSync(path.join(dir, 'new.txt'), 'fresh\n')
    const added = { path: 'new.txt', staged: false, context: 3, header: '@@ -0,0 +1 @@', lines: [{ type: 'add' as const, text: 'fresh' }], id: '' }
    await expect(applyHunk(dir, 'stage', added)).rejects.toThrow('changed since it was shown')
    await git(dir, ['add', 'new.txt'])
    await expect(applyHunk(dir, 'unstage', { ...added, staged: true })).rejects.toThrow('not a modified text file')
    const binary = await hunkRepo(Buffer.from([0, 1, 2, 10]), Buffer.from([0, 1, 3, 10]), 'b.bin')
    await expect(applyHunk(binary, 'stage', { ...added, path: 'b.bin' })).rejects.toThrow('not a modified text file')
    const conflicted = await hunkRepo('base\n', 'base\n')
    await git(conflicted, ['checkout', '-qb', 'side'])
    writeFileSync(path.join(conflicted, 'a.txt'), 'side\n')
    await git(conflicted, ['commit', '-qam', 'side'])
    await git(conflicted, ['checkout', '-q', 'main'])
    writeFileSync(path.join(conflicted, 'a.txt'), 'main\n')
    await git(conflicted, ['commit', '-qam', 'main'])
    await expect(git(conflicted, ['merge', '-q', 'side'])).rejects.toThrow()
    await expect(applyHunk(conflicted, 'stage', { ...added, path: 'a.txt' })).rejects.toThrow('merge conflict')

    const request = requestOf((await shownHunks(dir, false))[0], false)
    expect(() => parseHunk('stage', { ...request, staged: true })).toThrow('cannot be staged')
    expect(() => parseHunk('unstage', request)).toThrow('cannot be unstaged')
    expect(() => parseHunk('reset', request)).toThrow('Unknown hunk action')
    for (const bad of ['../a.txt', '/etc/passwd', 'a//b', '', 'a\0b']) expect(() => parseHunk('stage', { ...request, path: bad })).toThrow('Invalid file path')
    for (const bad of [-1, 1.5, 100001, '3']) expect(() => parseHunk('stage', { ...request, context: bad })).toThrow('Invalid context')
    expect(() => parseHunk('stage', { ...request, lines: [{ type: 'weird', text: '' }] })).toThrow('Invalid hunk lines')
    expect(() => parseHunk('stage', { ...request, id: undefined })).toThrow('Invalid hunk id')
    expect(parseHunk('discard', request)).toEqual(['discard', request])
  })

  // 0xe9 and 0xf1 are invalid UTF-8 alone, so both show as U+FFFD and the shown hunk reads the same before and after.
  for (const [ending, end] of [['a final newline', '\n'], ['no final newline', '']] as const) {
    test(`a hunk whose raw bytes changed to text that reads the same is refused for every action, with ${ending}`, async () => {
      const bytes = (byte: number) => Buffer.concat([Buffer.from(text(base.slice(0, 19))), Buffer.from([byte]), Buffer.from(end)])
      const dir = await hunkRepo(bytes(0x61), bytes(0xe9))
      const shown = (await shownHunks(dir, false))[0]
      writeFileSync(path.join(dir, 'a.txt'), bytes(0xf1))
      const fresh = (await shownHunks(dir, false))[0]
      expect({ header: fresh.header, lines: fresh.lines }).toEqual({ header: shown.header, lines: shown.lines })
      for (const action of ['stage', 'discard'] as const) {
        await expect(applyHunk(dir, action, requestOf(shown, false))).rejects.toThrow('changed since it was shown')
      }
      expect(readFileSync(path.join(dir, 'a.txt')).equals(bytes(0xf1))).toBe(true)
      expect((await indexBytes(dir)).equals(bytes(0x61))).toBe(true)

      writeFileSync(path.join(dir, 'a.txt'), bytes(0xe9))
      await git(dir, ['add', 'a.txt'])
      const staged = (await shownHunks(dir, true))[0]
      writeFileSync(path.join(dir, 'a.txt'), bytes(0xf1))
      await git(dir, ['add', 'a.txt'])
      await expect(applyHunk(dir, 'unstage', requestOf(staged, true))).rejects.toThrow('changed since it was shown')
      expect((await indexBytes(dir)).equals(bytes(0xf1))).toBe(true)
      // The current hunk still applies, byte for byte.
      await applyHunk(dir, 'unstage', requestOf((await shownHunks(dir, true))[0], true))
      expect((await indexBytes(dir)).equals(bytes(0x61))).toBe(true)
      expect(readFileSync(path.join(dir, 'a.txt')).equals(bytes(0xf1))).toBe(true)
    })
  }

  test('keeps Latin-1 bytes and a missing final newline exact', async () => {
    const latin = (words: string[]) => Buffer.concat(words.map((word, index) => Buffer.concat([Buffer.from(word, 'latin1'), index < words.length - 1 ? Buffer.from('\n') : Buffer.alloc(0)])))
    const before = [...base.slice(0, 19), 'café']
    const after = [...base.slice(0, 19), 'naïve']
    after[1] = 'résumé'
    const dir = await hunkRepo(latin(before), latin(after))
    const hunks = await shownHunks(dir, false)
    const last = hunks[hunks.length - 1]
    expect(last.lines.some((line) => line.type === 'note')).toBe(true)
    await applyHunk(dir, 'stage', requestOf(last, false))
    expect((await indexBytes(dir)).equals(latin([...base.slice(0, 19), 'naïve']))).toBe(true)
    expect(readFileSync(path.join(dir, 'a.txt')).equals(latin(after))).toBe(true)
  })
})

describe('commit details', () => {
  test('reads identity, parents, unfiltered first-parent stats, exact message, signature state and current refs', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-details-'))
    try {
      await git(dir, ['init', '-q', '-b', 'main'])
      await git(dir, ['config', 'user.email', 'ann@example.com'])
      await git(dir, ['config', 'user.name', 'Ann'])
      await git(dir, ['config', 'commit.gpgsign', 'false'])
      writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n')
      await git(dir, ['add', '-A'])
      await git(dir, ['commit', '-qm', 'root'])
      writeFileSync(path.join(dir, 'a.txt'), 'one\nTWO\nthree\n')
      writeFileSync(path.join(dir, 'b.bin'), Buffer.from([0, 1, 2, 0, 255]))
      await git(dir, ['add', '-A'])
      // A field separator in the message must not shift the fields before it.
      const message = 'second\n\nbody with \x1f inside\nand more'
      await git(dir, ['-c', 'user.name=Cy', '-c', 'user.email=cy@example.com', 'commit', '-q', '--author=Bo <bo@example.com>', '-m', message])
      const head = (await git(dir, ['rev-parse', 'HEAD'])).trim()
      const rootHash = (await git(dir, ['rev-parse', 'HEAD~1'])).trim()
      const details = await commitDetails(dir, head)
      expect(details.hash).toBe(head)
      expect(details.tree).toBe((await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim())
      expect(details.parents).toEqual([rootHash])
      expect(details.author).toEqual({ name: 'Bo', email: 'bo@example.com' })
      expect(details.committer).toEqual({ name: 'Cy', email: 'cy@example.com' })
      expect(Number.isNaN(Date.parse(details.authorDate))).toBe(false)
      expect(details.body).toBe(message)
      expect(details.signature).toEqual({ code: 'N', signer: '' })
      expect(details.stats).toEqual({ files: 2, additions: 2, deletions: 1 })
      // A root commit counts against the empty tree.
      expect((await commitDetails(dir, rootHash)).stats).toEqual({ files: 1, additions: 2, deletions: 0 })
      expect(parseNumstat('-\t-\tb.bin\n3\t1\ta.txt\n')).toEqual({ files: 2, additions: 3, deletions: 1 })

      await git(dir, ['branch', 'topic'])
      await git(dir, ['tag', '-a', 'v1', '-m', 'v1'])
      await git(dir, ['update-ref', 'refs/remotes/origin/main', head])
      await git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
      expect(await commitRefs(dir, head)).toEqual({ branches: ['main', 'topic'], remotes: ['origin/main'], tags: ['v1'] })
      // The same hash after a branch moves away reads its refs again.
      await git(dir, ['branch', '-f', 'topic', rootHash])
      expect((await commitRefs(dir, head)).branches).toEqual(['main'])
      await expect(commitRefs(dir, '--all')).rejects.toThrow('Invalid commit hash.')
      await expect(commitDetails(dir, 'HEAD')).rejects.toThrow('Invalid commit hash.')
    } finally {
      cleanup(dir)
    }
  })

  test('a bounded read fails on time even when a helper keeps git\'s output open', async () => {
    const started = Date.now()
    await expect(git(tmpdir(), ['-c', 'alias.stall=!sleep 5 & sleep 5', 'stall'], { timeoutMs: 200 })).rejects.toThrow('timed out')
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test('tells a good SSH signature apart from one git cannot check', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-signed-'))
    try {
      const key = path.join(dir, 'key')
      const made = Bun.spawnSync(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'ann', '-f', key])
      if (made.exitCode !== 0) return
      await git(dir, ['init', '-q', '-b', 'main', 'repo'])
      const work = path.join(dir, 'repo')
      await git(work, ['config', 'user.email', 'ann@example.com'])
      await git(work, ['config', 'user.name', 'Ann'])
      await git(work, ['config', 'gpg.format', 'ssh'])
      await git(work, ['config', 'user.signingkey', `${key}.pub`])
      await git(work, ['commit', '-q', '-S', '--allow-empty', '-m', 'signed'])
      const head = (await git(work, ['rev-parse', 'HEAD'])).trim()
      const signers = path.join(dir, 'allowed')
      writeFileSync(signers, `ann@example.com ${readFileSync(`${key}.pub`, 'utf8')}`)
      await git(work, ['config', 'gpg.ssh.allowedSignersFile', signers])
      expect((await commitDetails(work, head)).signature?.code).toBe('G')
      // No signer list: the signature cannot be checked, which is not the same as a bad one.
      await git(work, ['config', '--unset', 'gpg.ssh.allowedSignersFile'])
      const unchecked = (await commitDetails(work, head)).signature
      expect(unchecked?.code === 'B').toBe(false)
    } finally {
      cleanup(dir)
    }
  })
})


test('commit identity follows effective author precedence and writes only the selected isolated config scope', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'bettergit-identity-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && key !== 'EMAIL'))
  const script = String.raw`
    import assert from 'node:assert/strict'
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
    import { git } from './src/main/git/exec'
    import { commit } from './src/main/git/ops'
    import { readCommitIdentity, setCommitIdentity } from './src/main/git/identity'
    const repo = process.env.HOME + '/repo'
    mkdirSync(repo)
    await git(repo, ['init', '-q'])
    await git(repo, ['config', '--global', 'user.useConfigOnly', 'true'])
    assert.ok((await readCommitIdentity(repo)).error)
    assert.deepEqual(await setCommitIdentity(repo, 'Global Author', 'global@example.test', 'global'), { name: 'Global Author', email: 'global@example.test', error: null })
    assert.deepEqual(await setCommitIdentity(repo, 'Local Author', 'local@example.test', 'local'), { name: 'Local Author', email: 'local@example.test', error: null })
    assert.equal((await git(repo, ['config', '--global', 'user.name'])).trim(), 'Global Author')
    // Global updates cannot claim to replace a repository override.
    assert.equal((await setCommitIdentity(repo, 'New Global', 'new-global@example.test', 'global')).name, 'Local Author')
    writeFileSync(process.env.HOME + '/author.inc', '[user]\nname = Included Author\nemail = included@example.test\n')
    await git(repo, ['config', '--local', 'include.path', process.env.HOME + '/author.inc'])
    assert.equal((await readCommitIdentity(repo)).name, 'Included Author')
    process.env.GIT_AUTHOR_NAME = 'Environment Author'
    process.env.GIT_AUTHOR_EMAIL = 'env@example.test'
    assert.deepEqual(await readCommitIdentity(repo), { name: 'Environment Author', email: 'env@example.test', error: null })
    await setCommitIdentity(repo, 'Saved Local', 'saved@example.test', 'local')
    assert.equal((await readCommitIdentity(repo)).name, 'Environment Author')
    await git(repo, ['commit', '--allow-empty', '-qm', 'identity check'])
    assert.equal((await git(repo, ['log', '-1', '--format=%an <%ae>'])).trim(), 'Environment Author <env@example.test>')
    writeFileSync(repo + '/conflict.txt', 'base\n')
    await git(repo, ['add', 'conflict.txt'])
    await git(repo, ['commit', '-qm', 'base'])
    await git(repo, ['switch', '-qc', 'picked'])
    writeFileSync(repo + '/conflict.txt', 'picked\n')
    await git(repo, ['commit', '-qam', 'original change', '--author=Original Author <original@example.test>'])
    const picked = (await git(repo, ['rev-parse', 'HEAD'])).trim()
    await git(repo, ['switch', '--detach', 'HEAD~1'])
    writeFileSync(repo + '/conflict.txt', 'current\n')
    await git(repo, ['commit', '-qam', 'current change'])
    await assert.rejects(git(repo, ['cherry-pick', picked]), /conflict/i)
    assert.deepEqual(await readCommitIdentity(repo), { name: 'Original Author', email: 'original@example.test', error: null })
    assert.equal((await setCommitIdentity(repo, 'New Default', 'default@example.test', 'local')).name, 'Original Author')
    writeFileSync(repo + '/conflict.txt', 'resolved\n')
    await git(repo, ['add', 'conflict.txt'])
    await commit(repo, 'resolved cherry-pick', false)
    assert.equal((await git(repo, ['log', '-1', '--format=%an <%ae>'])).trim(), 'Original Author <original@example.test>')
    const before = readFileSync(repo + '/.git/config', 'utf8')
    for (const [name, email, scope] of [['Bad\nName', 'valid@example.test', 'local'], ['Valid', 'bad\nmail@example.test', 'global'], ['Valid', 'valid@example.test', '--system']]) {
      await assert.rejects(setCommitIdentity(repo, name, email, scope))
    }
    assert.equal(readFileSync(repo + '/.git/config', 'utf8'), before)
  `
  try {
    const child = Bun.spawnSync([process.execPath, '-e', script], { cwd: path.resolve(import.meta.dir, '..'), env: { ...env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' }, stderr: 'pipe' })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
  } finally { cleanup(home) }
})

describe('stopped operations and branch merge or rebase', () => {
  const dirs: string[] = []
  afterAll(() => dirs.forEach(cleanup))
  const sha = async (dir: string, ref = 'HEAD') => (await git(dir, ['rev-parse', ref])).trim()
  const subjects = async (dir: string, range: string) => (await git(dir, ['log', '--format=%s', range])).trim().split('\n').filter(Boolean)
  const select = async (dir: string, fullRef: string) => {
    const branch = (await readBranches(dir)).find((entry) => entry.fullRef === fullRef)
    expect(branch).toBeDefined()
    return { fullRef, hash: branch!.hash }
  }
  const save = async (dir: string, files: Record<string, string>, message: string) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text)
    await git(dir, ['add', '-f', '--', ...Object.keys(files)])
    await git(dir, ['commit', '-qm', message])
    return sha(dir)
  }
  // main and topic both change f.txt from base, so replaying either onto the other stops on a conflict.
  // topic's second commit tracks .env, which .gitignore ignores, so only a continue can reach it.
  const fixture = async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-operation-'))
    dirs.push(dir)
    await git(dir, ['init', '-q', '-b', 'main'])
    await git(dir, ['config', 'user.name', 'Operation Test'])
    await git(dir, ['config', 'user.email', 'operation@example.com'])
    await save(dir, { '.gitignore': '.env\n', 'f.txt': 'base\n' }, 'base')
    await git(dir, ['switch', '-q', '-c', 'topic'])
    const conflicting = await save(dir, { 'f.txt': 'topic\n' }, 'topic edit')
    const tracksEnv = await save(dir, { '.env': 'FROM_TOPIC=1\n' }, 'track env')
    await git(dir, ['switch', '-q', 'main'])
    await save(dir, { 'f.txt': 'main\n' }, 'main edit')
    return { dir, conflicting, tracksEnv }
  }
  // Takes the HEAD side of the conflict, so the resolution leaves no file changed.
  const resolveAsHead = async (dir: string) => {
    await git(dir, ['checkout', '--ours', '--', 'f.txt'])
    await git(dir, ['add', '--', 'f.txt'])
  }

  test('a rebase stopped on a conflict stays detected with no changed files, and continue checks the commits left to replay', async () => {
    const { dir } = await fixture()
    await git(dir, ['switch', '-q', 'topic'])
    const onto = await sha(dir, 'main')
    await expect(rebaseBranch(dir, await select(dir, 'refs/heads/main'))).rejects.toThrow()
    await resolveAsHead(dir)
    const status = await readStatus(dir)
    expect(status.changes).toEqual([])
    expect(status.operation).toBe('rebase')
    // A stale button for another operation is refused.
    await expect(continueOperation(dir, 'merge')).rejects.toThrow('A rebase is in progress, not a merge')
    // The next todo step tracks .env, so an ignored local .env must stop the continue before Git replaces it.
    writeFileSync(path.join(dir, '.env'), 'LOCAL=1\n')
    await expect(continueOperation(dir, 'rebase')).rejects.toThrow(/\.env/)
    expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe('LOCAL=1\n')
    expect((await readStatus(dir)).operation).toBe('rebase')
    unlinkSync(path.join(dir, '.env'))
    await continueOperation(dir, 'rebase')
    // The emptied commit is dropped and the next one is replayed onto main.
    expect((await readStatus(dir)).operation).toBeNull()
    expect(await subjects(dir, `${onto}..HEAD`)).toEqual(['track env'])
    expect(await sha(dir, 'HEAD^')).toBe(onto)
  })

  test('an emptied cherry-pick in a sequence is skipped, and the pick after it is checked before it writes', async () => {
    const { dir, conflicting, tracksEnv } = await fixture()
    const start = await sha(dir)
    expect((await gitRaw(dir, ['cherry-pick', conflicting, tracksEnv])).code).not.toBe(0)
    await resolveAsHead(dir)
    expect((await readStatus(dir)).changes).toEqual([])
    expect((await readStatus(dir)).operation).toBe('cherry-pick')
    // The stopped pick heads Git's todo list; the check skips it and reaches the .env pick behind it.
    writeFileSync(path.join(dir, '.env'), 'LOCAL=1\n')
    await expect(continueOperation(dir, 'cherry-pick')).rejects.toThrow(/\.env/)
    expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe('LOCAL=1\n')
    unlinkSync(path.join(dir, '.env'))
    await continueOperation(dir, 'cherry-pick')
    expect((await readStatus(dir)).operation).toBeNull()
    expect(await subjects(dir, `${start}..HEAD`)).toEqual(['track env'])
  })

  test('merge and rebase refuse an ignored file the branch tracks, continue refuses unresolved files, and abort restores HEAD', async () => {
    const { dir } = await fixture()
    const start = await sha(dir)
    writeFileSync(path.join(dir, '.env'), 'LOCAL=1\n')
    const topic = await select(dir, 'refs/heads/topic')
    await expect(mergeBranch(dir, topic)).rejects.toThrow(/\.env/)
    await expect(rebaseBranch(dir, topic)).rejects.toThrow(/\.env/)
    expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe('LOCAL=1\n')
    expect((await readStatus(dir)).operation).toBeNull()
    unlinkSync(path.join(dir, '.env'))
    // A selection whose commit moved since it was shown is refused.
    await expect(mergeBranch(dir, { ...topic, hash: start })).rejects.toThrow('Selected branch disappeared or changed')

    await expect(mergeBranch(dir, topic)).rejects.toThrow()
    expect((await readStatus(dir)).operation).toBe('merge')
    await expect(continueOperation(dir, 'merge')).rejects.toThrow('Resolve and stage every conflicted file first.')
    await abortOperation(dir, 'merge')
    expect((await readStatus(dir)).operation).toBeNull()
    expect(await sha(dir)).toBe(start)

    await expect(rebaseBranch(dir, topic)).rejects.toThrow()
    expect((await readStatus(dir)).operation).toBe('rebase')
    await abortOperation(dir, 'rebase')
    expect((await readStatus(dir)).operation).toBeNull()
    expect(await sha(dir)).toBe(start)
    expect((await git(dir, ['branch', '--show-current'])).trim()).toBe('main')
    await expect(abortOperation(dir, 'rebase')).rejects.toThrow('No rebase is in progress')
  })

  for (const operation of ['rebase', 'merge'] as const) {
    test(`a ${operation} started with --autostash is left for the terminal, so its stash never replaces a recreated ignored file`, async () => {
      const { dir } = await fixture()
      // side changes f.txt from base like main does, so either replay stops on a conflict.
      await git(dir, ['switch', '-q', '-c', 'side', 'main^'])
      await save(dir, { 'f.txt': 'side\n' }, 'side edit')
      if (operation === 'merge') await git(dir, ['switch', '-q', 'main'])
      writeFileSync(path.join(dir, '.env'), 'STASHED=1\n')
      await git(dir, ['add', '-f', '--', '.env'])
      const head = await sha(dir)
      expect((await gitRaw(dir, operation === 'rebase' ? ['rebase', '--autostash', 'main'] : ['merge', '--autostash', 'side'])).code).not.toBe(0)
      writeFileSync(path.join(dir, '.env'), 'NEW=1\n')
      await resolveAsHead(dir)
      const stopped = await sha(dir)
      const stash = operation === 'rebase' ? readFileSync(path.join(dir, '.git/rebase-merge/autostash'), 'utf8') : await sha(dir, 'MERGE_AUTOSTASH')
      for (const act of [continueOperation, abortOperation]) {
        await expect(act(dir, operation)).rejects.toThrow(`git ${operation} --continue or git ${operation} --abort`)
      }
      expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe('NEW=1\n')
      expect((await readStatus(dir)).operation).toBe(operation)
      expect(await sha(dir)).toBe(stopped)
      expect(operation === 'rebase' ? readFileSync(path.join(dir, '.git/rebase-merge/autostash'), 'utf8') : await sha(dir, 'MERGE_AUTOSTASH')).toBe(stash)
      if (operation === 'merge') expect(stopped).toBe(head)
    })
  }

  test('continuing a cherry-pick sequence refuses a merge commit left to replay, whose -m parent it cannot model', async () => {
    const { dir } = await fixture()
    // M adds .env relative to its second parent only, so a first-parent check would miss what -m 2 writes.
    await git(dir, ['switch', '-q', '-c', 'p2', 'main^'])
    await save(dir, { 'y.txt': 'y\n' }, 'p2')
    await git(dir, ['switch', '-q', '-c', 'p1', 'main^'])
    await save(dir, { '.env': 'FROM_MERGE=1\n' }, 'p1')
    await git(dir, ['merge', '-q', '--no-ff', '-m', 'M', 'p2'])
    const merge = await sha(dir)
    // X changes f.txt relative to its second parent, against main's edit, so the sequence stops on it first.
    await git(dir, ['switch', '-q', '-c', 'x2', 'main^'])
    await save(dir, { 'z.txt': 'z\n' }, 'x2')
    await git(dir, ['switch', '-q', '-c', 'x1', 'main^'])
    await save(dir, { 'f.txt': 'x1\n' }, 'x1')
    await git(dir, ['merge', '-q', '--no-ff', '-m', 'X', 'x2'])
    const conflicting = await sha(dir)
    await git(dir, ['switch', '-q', 'main'])
    expect((await gitRaw(dir, ['cherry-pick', '-m', '2', conflicting, merge])).code).not.toBe(0)
    await resolveAsHead(dir)
    writeFileSync(path.join(dir, '.env'), 'LOCAL=1\n')
    const stopped = await sha(dir)
    await expect(continueOperation(dir, 'cherry-pick')).rejects.toThrow('a commit left to replay is a merge')
    expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe('LOCAL=1\n')
    expect((await readStatus(dir)).operation).toBe('cherry-pick')
    expect(await sha(dir)).toBe(stopped)
  })

  test('deleting a remote branch is refused once someone pushed to it after it was shown', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-remote-delete-'))
    dirs.push(dir)
    const remote = path.join(dir, 'remote.git'), local = path.join(dir, 'local'), other = path.join(dir, 'other')
    await git(dir, ['init', '-q', '--bare', '-b', 'main', remote])
    await git(dir, ['clone', '-q', remote, other])
    await git(other, ['config', 'user.name', 'Remote Test'])
    await git(other, ['config', 'user.email', 'remote@example.com'])
    await save(other, { 'a.txt': 'one\n' }, 'one')
    await git(other, ['push', '-q', 'origin', 'main', 'main:feature'])
    await git(dir, ['clone', '-q', remote, local])
    const shown = await select(local, 'refs/remotes/origin/feature')
    await save(other, { 'a.txt': 'two\n' }, 'two')
    await git(other, ['push', '-q', 'origin', 'main:feature'])
    await expect(deleteRemoteBranch(local, shown)).rejects.toThrow(/stale info/)
    expect(await sha(remote, 'refs/heads/feature')).toBe(await sha(other))
    await expect(deleteRemoteBranch(local, await select(local, 'refs/heads/main'))).rejects.toThrow('is a local branch')
    await git(local, ['fetch', '-q'])
    await deleteRemoteBranch(local, await select(local, 'refs/remotes/origin/feature'))
    expect((await gitRaw(remote, ['rev-parse', '--verify', '--quiet', 'refs/heads/feature'])).code).not.toBe(0)
    expect((await readBranches(local)).some((branch) => branch.fullRef === 'refs/remotes/origin/feature')).toBe(false)
  })
})

describe('changed-file menu', () => {
  const fixture = async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bettergit-file-menu-'))
    await git(dir, ['init', '-q'])
    await git(dir, ['config', 'user.name', 'Test'])
    await git(dir, ['config', 'user.email', 'test@example.test'])
    return dir
  }

  test('saved patches apply exactly: staged, unstaged, untracked, binary and renamed', async () => {
    const dir = await fixture()
    const copy = mkdtempSync(path.join(tmpdir(), 'bettergit-file-menu-apply-'))
    try {
      writeFileSync(path.join(dir, 'f.txt'), 'a\nb\n')
      writeFileSync(path.join(dir, 'old [x].txt'), 'moved\n')
      writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2]))
      await git(dir, ['add', '.'])
      await git(dir, ['commit', '-qm', 'base'])
      writeFileSync(path.join(dir, 'f.txt'), 'a\nB\n')
      writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 9, 9, 9]))
      await git(dir, ['mv', 'old [x].txt', 'new [x].txt'])
      await git(dir, ['add', 'f.txt', 'bin.dat'])
      writeFileSync(path.join(dir, 'f.txt'), 'a\nB\nc\n')
      writeFileSync(path.join(dir, 'u.txt'), 'untracked\n')
      await git(copy, ['clone', '-q', dir, '.'])
      // Diff settings that change what git diff prints must not reach a saved patch.
      writeFileSync(path.join(dir, '.git/info/attributes'), '*.txt diff=upper\n')
      await git(dir, ['config', 'diff.upper.textconv', 'tr a-z A-Z'])
      await git(dir, ['config', 'diff.noprefix', 'true'])
      await git(dir, ['config', 'diff.mnemonicPrefix', 'true'])
      const apply = async (patch: Buffer, index: boolean) => {
        const result = await gitRaw(copy, ['apply', ...(index ? ['--index'] : []), '-'], patch)
        expect(result.stderr).toBe('')
        expect(result.code).toBe(0)
      }
      // Staged patches apply to the index; each file matches the source repo's staged copy.
      await apply(await filePatch(dir, true, ['f.txt', 'bin.dat']), true)
      await apply(await filePatch(dir, true, ['old [x].txt', 'new [x].txt']), true)
      for (const file of ['f.txt', 'bin.dat', 'new [x].txt']) {
        expect((await gitRaw(copy, ['cat-file', 'blob', `:${file}`])).stdout).toEqual((await gitRaw(dir, ['cat-file', 'blob', `:${file}`])).stdout)
      }
      expect(existsSync(path.join(copy, 'old [x].txt'))).toBe(false)
      // Unstaged and untracked patches then bring the working copy to the source's.
      await apply(await filePatch(dir, false, ['f.txt']), false)
      await apply(await filePatch(dir, false, ['u.txt']), false)
      for (const file of ['f.txt', 'u.txt']) expect(readFileSync(path.join(copy, file), 'utf8')).toBe(readFileSync(path.join(dir, file), 'utf8'))
      // Untracked symlinks, to a folder or to a file, show and save as their link text, never their target. (#76)
      mkdirSync(path.join(dir, 'skills/guide'), { recursive: true })
      writeFileSync(path.join(dir, 'skills/guide/SKILL.md'), 'skill\n')
      mkdirSync(path.join(dir, 'links'))
      symlinkSync('../skills/guide', path.join(dir, 'links/guide'))
      symlinkSync('../u.txt', path.join(dir, 'links/u'))
      const shown = (await workingDiff(dir, false, 3, ['links/guide', 'links/u'])).map((file) => [file.newPath, file.hunks[0]?.lines.map((line) => line.text)])
      expect(shown).toEqual([['links/guide', ['../skills/guide']], ['links/u', ['../u.txt']]])
      await apply(await filePatch(dir, false, ['links/guide', 'links/u']), false)
      for (const link of ['links/guide', 'links/u']) expect(readlinkSync(path.join(copy, link))).toBe(readlinkSync(path.join(dir, link)))
    } finally {
      cleanup(dir)
      cleanup(copy)
    }
  })

  test('editing staged contents changes only the index, keeps the file mode, and refuses a changed index', async () => {
    const dir = await fixture()
    try {
      writeFileSync(path.join(dir, 'run.sh'), 'echo one\n')
      chmodSync(path.join(dir, 'run.sh'), 0o755)
      await git(dir, ['add', '.'])
      await git(dir, ['commit', '-qm', 'base'])
      writeFileSync(path.join(dir, 'run.sh'), 'echo two\n')
      await git(dir, ['add', 'run.sh'])
      writeFileSync(path.join(dir, 'run.sh'), 'echo three\n')
      const loaded = await readStagedFile(dir, 'run.sh')
      expect(loaded.text).toBe('echo two\n')
      await writeStagedFile(dir, 'run.sh', loaded.blob, 'echo edited\n')
      expect(await git(dir, ['show', ':run.sh'])).toBe('echo edited\n')
      expect((await git(dir, ['ls-files', '--stage', '--', 'run.sh'])).split(' ')[0]).toBe('100755')
      expect(readFileSync(path.join(dir, 'run.sh'), 'utf8')).toBe('echo three\n')
      // The editor still holds the first read, so its save is refused and the index keeps the newer text.
      await expect(writeStagedFile(dir, 'run.sh', loaded.blob, 'echo stale\n')).rejects.toThrow('changed since it was opened')
      expect(await git(dir, ['show', ':run.sh'])).toBe('echo edited\n')
      await expect(readStagedFile(dir, 'missing.txt')).rejects.toThrow('is not in the index')
      // A refused save leaves neither Git's lock nor a scratch index behind.
      const gitDir = path.join(dir, '.git')
      expect(readdirSync(gitDir).filter((name) => name.startsWith('index') && name !== 'index')).toEqual([])
    } finally {
      cleanup(dir)
    }
  })

  test('a staged edit holds Git\'s index lock, keeps other staged files, and writes a linked worktree\'s own index', async () => {
    const dir = await fixture()
    const linked = path.join(mkdtempSync(path.join(tmpdir(), 'bettergit-file-menu-wt-')), 'wt')
    try {
      writeFileSync(path.join(dir, 'a.txt'), 'a\n')
      writeFileSync(path.join(dir, 'b.txt'), 'b\n')
      await git(dir, ['add', '.'])
      await git(dir, ['commit', '-qm', 'base'])
      writeFileSync(path.join(dir, 'a.txt'), 'a staged\n')
      writeFileSync(path.join(dir, 'b.txt'), 'b staged\n')
      await git(dir, ['add', '.'])
      const loaded = await readStagedFile(dir, 'a.txt')
      // Another Git process holds the index: nothing is written, and its lock is left alone.
      const lock = path.join(dir, '.git/index.lock')
      writeFileSync(lock, '')
      await expect(writeStagedFile(dir, 'a.txt', loaded.blob, 'a edited\n')).rejects.toThrow('Another Git process is changing the index')
      expect(existsSync(lock)).toBe(true)
      expect(await git(dir, ['show', ':a.txt'])).toBe('a staged\n')
      unlinkSync(lock)
      await writeStagedFile(dir, 'a.txt', loaded.blob, 'a edited\n')
      expect(await git(dir, ['show', ':a.txt'])).toBe('a edited\n')
      expect(await git(dir, ['show', ':b.txt'])).toBe('b staged\n')
      expect(existsSync(lock)).toBe(false)
      // A linked worktree has its own index; the main checkout's stays as it was.
      await git(dir, ['worktree', 'add', '-q', linked])
      writeFileSync(path.join(linked, 'b.txt'), 'b in worktree\n')
      await git(linked, ['add', 'b.txt'])
      await writeStagedFile(linked, 'b.txt', (await readStagedFile(linked, 'b.txt')).blob, 'b worktree edit\n')
      expect(await git(linked, ['show', ':b.txt'])).toBe('b worktree edit\n')
      expect(await git(dir, ['show', ':b.txt'])).toBe('b staged\n')
    } finally {
      cleanup(dir)
      cleanup(path.dirname(linked))
    }
  })

  test('file history reads the path literally and still follows renames', async () => {
    const dir = await fixture()
    try {
      writeFileSync(path.join(dir, 'a.txt'), 'a\n')
      await git(dir, ['add', '.'])
      await git(dir, ['commit', '-qm', 'add a'])
      writeFileSync(path.join(dir, '[ab].txt'), 'glob\n')
      await git(dir, ['add', '.'])
      await git(dir, ['commit', '-qm', 'add glob'])
      await git(dir, ['mv', '[ab].txt', 'renamed.txt'])
      await git(dir, ['commit', '-qm', 'rename glob'])
      expect((await fileHistory(dir, '[ab].txt')).map((commit) => commit.subject)).toEqual(['rename glob', 'add glob'])
      expect((await fileHistory(dir, 'renamed.txt')).map((commit) => commit.subject)).toEqual(['rename glob', 'add glob'])
    } finally {
      cleanup(dir)
    }
  })

  test('the toolbar stash keeps tracked and untracked changes, leaves ignored files, and pops them back', async () => {
    const dir = await fixture()
    try {
      writeFileSync(path.join(dir, '.gitignore'), 'ignored.log\n')
      writeFileSync(path.join(dir, 'tracked.txt'), 'base\n')
      await git(dir, ['add', '.'])
      await git(dir, ['commit', '-qm', 'base'])
      writeFileSync(path.join(dir, 'tracked.txt'), 'changed\n')
      writeFileSync(path.join(dir, 'new.txt'), 'new\n')
      writeFileSync(path.join(dir, 'ignored.log'), 'log\n')
      await stashPush(dir, 'BetterGit stash', true)
      expect(await git(dir, ['status', '--porcelain'])).toBe('')
      expect(existsSync(path.join(dir, 'new.txt'))).toBe(false)
      expect(readFileSync(path.join(dir, 'ignored.log'), 'utf8')).toBe('log\n')
      await stashAction(dir, 'pop', 'stash@{0}')
      expect(readFileSync(path.join(dir, 'tracked.txt'), 'utf8')).toBe('changed\n')
      expect(readFileSync(path.join(dir, 'new.txt'), 'utf8')).toBe('new\n')
      expect(await git(dir, ['stash', 'list'])).toBe('')
    } finally {
      cleanup(dir)
    }
  })
})

describe('binary image previews', () => {
  test('reads each side from its commit, the index or the working copy, and never through a symlink', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bettergit-image-')))
    try {
      const png = (byte: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, byte])
      const url = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`
      await git(dir, ['init', '-q'])
      writeFileSync(path.join(dir, 'pic.png'), png(1))
      await git(dir, ['add', '.'])
      await git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'])
      const first = (await git(dir, ['rev-parse', 'HEAD'])).trim()
      writeFileSync(path.join(dir, 'pic.png'), png(2))
      await git(dir, ['add', '.'])
      writeFileSync(path.join(dir, 'pic.png'), png(3))
      expect(await readImage(dir, first, 'pic.png')).toBe(url(png(1)))
      expect(await readImage(dir, 'index', 'pic.png')).toBe(url(png(2)))
      expect(await readImage(dir, 'worktree', 'pic.png')).toBe(url(png(3)))
      expect(await readImage(dir, first, 'gone.png')).toBeNull()
      symlinkSync(path.join(dir, 'pic.png'), path.join(dir, 'link.png'))
      expect(await readImage(dir, 'worktree', 'link.png')).toBeNull()
      await expect(readImage(dir, 'worktree', 'notes.txt')).rejects.toThrow()
      await expect(readImage(dir, 'worktree', '/etc/x.png')).rejects.toThrow()
      expect(await readImage(dir, 'worktree', '../x.png')).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
