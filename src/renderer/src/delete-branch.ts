import type { BranchSelection } from '../../main/git/ops'
import { confirmOverBlur } from './confirm'
import { hiddenBranches, setHiddenBranches } from './prefs'

const api = window.bettergit

type Unmerged = { tip: string; into: string }

const unmergedMessage = (name: string, { tip, into }: Unmerged) => `${name} has commits not merged into ${into}. Delete it anyway?\n\nIts commits not on ${into} are lost unless another branch or tag has them. Its tip is ${tip}: to get it back, create a branch from ${tip} before Git cleans it up. No remote branch is deleted.`

// The branch picker's and History's Delete share this. It asks once: a branch Git's safe delete would refuse is named
// unmerged, with its tip commit, and then force deleted. If the check fails, or the branch lost its merge since, the safe
// delete refuses it and only then is the user asked again. Returns whether it was deleted.
export async function deleteLocalBranch(repo: string, name: string, selection: BranchSelection,
  run: (key: string, action: () => Promise<unknown>) => Promise<boolean>): Promise<boolean> {
  // A failed check falls back to the safe delete, which reports a stale branch and refuses an unmerged one.
  const unmerged: Unmerged | null = await api.branchUnmerged(repo, selection).catch(() => null)
  if (!(await confirmOverBlur(unmerged ? unmergedMessage(name, unmerged) : `Delete the local branch ${name}?\n\nNo remote branch is deleted.`))) return false
  let refused = null as Unmerged | null
  if (!(await run('delete-branch', async () => { refused = (await api.deleteBranch(repo, selection, unmerged !== null)).unmerged }))) return false
  if (refused) {
    if (!(await confirmOverBlur(unmergedMessage(name, refused)))) return false
    if (!(await run('delete-branch', () => api.deleteBranch(repo, selection, true)))) return false
  }
  setHiddenBranches(repo, hiddenBranches(repo).filter((ref) => ref !== selection.fullRef))
  return true
}
