// Splits a repo-relative path so the file name can lead and the folder can truncate behind it.
export function splitPath(path: string): { name: string; dir: string } {
  const slash = path.lastIndexOf('/')
  return { name: path.slice(slash + 1), dir: slash === -1 ? '' : path.slice(0, slash) }
}

// Lock files churn without being read, so the list shows their status marker but not their line counts.
const LOCK_NAMES = new Set(['package-lock.json', 'pnpm-lock.yaml'])
export function isLockFile(name: string): boolean {
  return name.endsWith('.lock') || LOCK_NAMES.has(name)
}

// shortcut: test files are known by common path conventions only (test folders, *.test.*, *_test.*, test_*.py,
// FooTest.java and the like); a repo with another layout would need its own pattern setting.
const TEST_DIR = /(^|\/)(__tests__|__snapshots__|__mocks__|tests?|specs?)\//i
const TEST_FILE = /[._-](test|spec)s?\.[^/]+$|(^|\/)test_[^/]*\.py$|[A-Za-z0-9](Tests?|Spec)\.(java|kt|swift|cs|scala|php)$/
export const isTestPath = (path: string): boolean => TEST_DIR.test(path) || TEST_FILE.test(path)
