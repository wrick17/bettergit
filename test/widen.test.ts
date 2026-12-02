import { expect, test } from 'bun:test'
import { detectMoves, parseDiff, type LineRef, type DiffFile } from '../src/main/git/diff'
import { orderFiles, pickFiles, shareFiles, swapFile } from '../src/renderer/src/widen'
import { isTestPath } from '../src/renderer/src/paths'

// Three lines leave a.ts and arrive in b.ts. a.ts is shown again with more context, as a per-file widen does.
const NARROW_A = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -4,5 +4,2 @@
 keep4
-moved one
-moved two
-moved three
 keep8
`
const WIDE_A = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,9 +1,6 @@
 line1
 line2
 line3
 keep4
-moved one
-moved two
-moved three
 keep8
 line9
`
const NARROW_B = `diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,2 +1,5 @@
 top1
+moved one
+moved two
+moved three
 bottom
`

const textAt = (files: DiffFile[], ref: LineRef) => files[ref.file].hunks[ref.hunk].lines[ref.line].text

test('widening a file keeps its move, and each endpoint still points at its own line', () => {
  const [a] = parseDiff(NARROW_A)
  const [b] = parseDiff(NARROW_B)
  const before = { files: [a, b], moves: detectMoves([a, b]) }
  expect(before.moves).toHaveLength(1)

  const after = swapFile(before, 0, parseDiff(WIDE_A)[0])
  expect(after.moves).toHaveLength(1)
  const [move] = after.moves
  const moved = ['moved one', 'moved two', 'moved three']
  expect(move.from.map((ref) => textAt(after.files, ref))).toEqual(moved)
  expect(move.to.map((ref) => textAt(after.files, ref))).toEqual(moved)
  // The widened file's endpoints moved down by the three added context lines. The other file's endpoints are unchanged.
  expect(move.from[0]).toEqual({ file: 0, hunk: 0, line: 4 })
  expect(move.to).toEqual(before.moves[0].to)
})

test('ordering files to match the file list keeps each move on its own lines, and unlisted files go last', () => {
  const [a] = parseDiff(NARROW_A)
  const [b] = parseDiff(NARROW_B)
  const before = { files: [a, b], moves: detectMoves([a, b]) }
  const after = orderFiles(before, ['b.ts', 'a.ts'])
  expect(after.files).toEqual([b, a])
  const moved = ['moved one', 'moved two', 'moved three']
  expect(after.moves[0].from.map((ref) => textAt(after.files, ref))).toEqual(moved)
  expect(after.moves[0].to.map((ref) => textAt(after.files, ref))).toEqual(moved)
  expect(orderFiles(before, ['b.ts']).files).toEqual([b, a])
  expect(orderFiles(before, ['a.ts', 'b.ts'])).toBe(before)
})

test('a reload keeps unchanged files as the same objects, and an unchanged reload keeps the whole result', () => {
  const load = () => ({ files: [...parseDiff(NARROW_A), ...parseDiff(NARROW_B)], moves: [] })
  const first = load()
  expect(shareFiles(first, load())).toBe(first)
  const edited = { files: [...parseDiff(WIDE_A), ...parseDiff(NARROW_B)], moves: [] }
  const shared = shareFiles(first, edited)
  expect(shared.files[0]).toBe(edited.files[0])
  expect(shared.files[1]).toBe(first.files[1])
})

test('test files are told apart by common folder and name conventions', () => {
  const tests = ['test/git.test.ts', 'src/a/__tests__/x.tsx', 'pkg/foo_test.go', 'app/spec/models/user_spec.rb', 'tests/test_api.py',
    'src/Button.spec.jsx', 'Tests/AppTests/LoginTests.swift', 'src/test/java/FooTest.java', 'src/__snapshots__/a.snap']
  const others = ['src/latest.ts', 'src/contest/entry.ts', 'docs/testing.md', 'src/attestation.ts', 'Test.java', 'src/main/git/history.ts']
  expect(tests.filter((path) => !isTestPath(path))).toEqual([])
  expect(others.filter(isTestPath)).toEqual([])
  const file = (path: string) => ({ newPath: path, oldPath: path, status: 'modified', hunks: [] }) as unknown as DiffFile
  expect(pickFiles({ files: [file('a.ts'), file('a.test.ts')], moves: [] }, (path) => !isTestPath(path)).files.map((f) => f.newPath)).toEqual(['a.ts'])
})
