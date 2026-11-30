import type { BranchSelection } from '../../main/git/ops'
import { confirmOverBlur } from './confirm'
import { hiddenBranches, setHiddenBranches } from './prefs'

const api = window.bettergit

// The branch picker's and History's Delete share this. Git's safe delete runs first; only when it refuses a branch with
// unmerged commits does a second confirmation, naming the tip commit, force the delete. Returns whether it was deleted.
export async function deleteLocalBranch(repo: string, name: string, selection: BranchSelection,
  run: (key: string, action: () => Promise<unknown>) => Promise<boolean>): Promise<boolean> {
  if (!(await confirmOverBlur(`Delete the local branch ${name}?\n\nIf it has commits not merged into its upstream, or into HEAD when it has none, you are asked again before they are deleted. No remote branch is deleted.`))) return false
  let unmerged = null as { tip: string; into: string } | null
  if (!(await run('delete-branch', async () => { unmerged = (await api.deleteBranch(repo, selection)).unmerged }))) return false
  if (unmerged) {
    const { tip, into } = unmerged
    const message = `${name} has commits not merged into ${into}. Delete it anyway?\n\nIts commits not on ${into} are lost unless another branch or tag has them. Its tip is ${tip}: to get it back, create a branch from ${tip} before Git cleans it up.`
    if (!(await confirmOverBlur(message))) return false
    if (!(await run('delete-branch', () => api.deleteBranch(repo, selection, true)))) return false
  }
  setHiddenBranches(repo, hiddenBranches(repo).filter((ref) => ref !== selection.fullRef))
  return true
}
