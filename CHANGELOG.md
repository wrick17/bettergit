# Changelog

Each release publishes its section below as the GitHub Release notes. Add the section before you push the `v<version>` tag.

## [0.2.2] - 2026-12-29

### Fixed
- Discard now resets unstaged Git submodules (moved HEAD, dirty tracked files, or deleted folders) using `git submodule update --force --checkout`, leaves untracked files inside submodules untouched, and reports clear errors when a gitlink has no `.gitmodules` entry or cannot be restored. (#96)
- Opening a tracked Git submodule folder in an external editor now works while plain directories and untracked nested repositories remain rejected. (#96)
- Fixed Mac App Store `.pkg` upload validation error (`90255`) in CI by making the embedded provisioning profile world-readable (`0644`). (#97)

### New
- Added `bun run mas:upload` helper script to build, sign, and upload Mac App Store packages locally. (#97)

## [0.2.1] - 2026-12-29

### New
- Show the BetterGit app version centered at the bottom of the left sidebar, moving the `Dev` badge out of the top-right toolbar for development builds.
- Show a compact reload/update button beside the sidebar version with release details on hover when an update is available on GitHub or the Mac App Store.
- Add an **About** section in Settings with Oglinx developer details, website, copyable contact email, license, source and support links, and privacy policy.

## [0.2.0] - 2026-12-06

### New
- Mac App Store sandbox support with persistent security-scoped bookmarks for added repository folders and cloned destinations.
- Bundled relocatable Git runtime for Mac App Store builds, plus optional Settings → General **Sandbox access** controls to grant access to `~/.ssh` and `~/.gitconfig`.
- Apache License 2.0 (`LICENSE`) and privacy policy (`PRIVACY.md`).

### Changed
- Updated the macOS application bundle identifier to `com.oglinx.bettergit` and disabled the GitHub self-updater in Mac App Store builds.

## [0.1.32] - 2026-12-03

### Fixed
- Changes no longer shows an old diff after a file changes on disk. When macOS drops file events during heavy disk activity, such as a build or an install, BetterGit now rescans the folder and reloads its repos instead of missing the change. Switching back to the BetterGit window also reloads the open repo. (#89)

## [0.1.31] - 2026-12-02

### New
- Not on…, in History's focus bar, shows only the commits the focused branch has that another branch lacks, like `git log dev..feat/x`. Pick the other branch from the searchable branch list. The close button next to it brings back the branch and HEAD.
- A test-files toggle next to the list and tree toggle in History's Files panel hides test files from the commit's file list and diff. The summary counts the hidden files, and a commit that only changes tests says so. The setting is remembered between launches.

## [0.1.30] - 2026-12-02

### New
- Show in History, in a branch's right-click menu in the branch picker, selects that branch's tip commit in History without checking it out. This works for hidden branches and for tips further down the graph than History has loaded.
- Focus, in the bar that Show in History adds above the commit list, lists only that branch and HEAD. The bar says when History is focused. Show all branches or its close button brings the full graph back. Focus never changes which branches you have hidden.

### Changed
- A failed action, such as a fetch, pull, delete or rebase, opens the notifications list on its own and shows what failed, instead of only adding to the bell's count. Focus stays where you are, and a failure inside a dialog waits until the dialog closes.
- The toolbar no longer shows a Release pill. A development build shows a small Dev label in its place, and an installed release shows nothing.

### Fixed
- Deleting a branch asks once. A branch with unmerged commits gets a single confirmation that names its tip commit, instead of a general confirmation followed by a second one. (#86)

## [0.1.29] - 2026-11-30

### Improved
- Pull from… lists the chosen remote's fetched branches with a search box, in place of a plain text field. Pick a branch, or type the name of one that has not been fetched yet, and the dialog shows what it will pull. (#84)

## [0.1.28] - 2026-11-30

### New
- Pop and Drop a stash from its row in History, beside Apply. Each acts only on the stash History listed, and Drop asks first. (#82)
- Force delete a local branch with unmerged commits. Delete still tries the safe delete first. If Git refuses, a second confirmation names the branch's tip commit, so you can get it back, before the branch is deleted. (#81)

### Changed
- Background fetch is one setting with a Never option, in place of the checkbox and the interval list. (#80)

### Improved
- In Settings, a checkbox with a note lines up with its title instead of the middle of the title and note.

## [0.1.27] - 2026-11-25

### New
- Stashes show in History. Each stash is its own row with a stash badge, branching off the commit it was made on. Select one to see its changes, or right-click it to apply it. A stash on a commit that only hidden branches reach stays hidden, and a search leaves stashes out. (#78)

## [0.1.26] - 2026-11-21

### Fixed
- Untracked symlinks show in Changes again, including links to folders, which were missing. Each one shows its link text, as Git records it, instead of the linked file's contents, and Save Patch includes them. (#76)

## [0.1.25] - 2026-11-18

### Fixed
- fetch --prune now also deletes local branches whose remote branch is gone, when none of their commits would be lost. It keeps the checked-out branch, branches open in another worktree, and branches with commits found nowhere else, and tells you which branches it deleted or kept. (#73)

## [0.1.24] - 2026-11-18

### Fixed
- Right-clicking a commit in History opens its menu at the pointer again, at its normal size and with its background. It no longer spreads across the left of the window with its items overlapping the sidebar. (#72)

## [0.1.23] - 2026-11-17

### New
- Changed images show as pictures instead of "Binary file." A modified image shows before and after side by side; an added or deleted image shows on its own. This covers PNG, JPEG, GIF, WebP, AVIF, BMP and ICO files in Changes, History and compares. (#70)

## [0.1.22] - 2026-11-12

### Improved
- Diffs are easier to read. A line that changed almost entirely keeps a plain red or green tint, with no word highlights on top. A line with a small edit gets a lighter tint and highlights only the changed words. Added lines use a softer green. (#68)

## [0.1.21] - 2026-11-11

### Fixed
- Save Patch on the unstaged edits of a staged rename saves only those edits. It no longer adds an untracked file that sits at the rename's old path. (#66)

## [0.1.20] - 2026-11-06

### New
- A right-click menu on changed files: stage or unstage, discard, save a patch, view file history and blame, edit staged contents, open in your editor, reveal in Finder, and copy the path. (#62)
- A Stash button in the main toolbar. Its dropdown holds Stash Changes, View Stash, Apply Stash, Pop Stash and Pop Latest Stash, which moved there from the Actions menu. (#63)

### Improved
- File headers in the diff have a tinted background, and clicking anywhere on a header collapses or expands the file. (#61)
- Picking a file in the list opens it in the diff if it was collapsed. (#61)

### Changed
- Staging or unstaging the picked file keeps you in the same section and selects the next file, rather than jumping to the other section. (#61)

### Fixed
- The history graph no longer draws a line that starts from nothing above the checked-out commit when newer branch tips are listed above it. (#64)

## [0.1.19] - 2026-11-04

### New

- Amend the previous commit or commit without running hooks from the commit options menu.
- See whether BetterGit is running a development or release build in the toolbar.

### Fixed

- Show the resulting diff when a conflict has no markers left, before staging it as resolved.

## [0.1.18] - 2026-11-04

### New

- Amend the previous commit or commit without running hooks from the commit options menu.
- See whether BetterGit is running a development or release build in the toolbar.

### Fixed

- Show the resulting diff when a conflict has no markers left, before staging it as resolved.

## [0.1.17] - 2026-11-03

### Improved

- Browse large changes, commits, and comparisons by loading the selected file's diff when more than 300 files change.

### Fixed

- Retry background fetches after transient failures and handle case conflicts when pruning remote refs.
- Center the dismiss button in the update notification.
- Remove the unnecessary scrollbar from the empty checkout list.
- Keep diff code from overlapping line numbers while scrolling.

## [0.1.16] - 2026-11-03

### Fixed

- Keep History commit controls separate from Changes files, and make file and diff controls independent.
- Show supported GitHub README images inline in extension details, including previews in expandable sections, without oversized blank spacers.
- Group the built-in theme choices under Included.

## [0.1.15] - 2026-11-03

### Fixed

- Keep History commit controls separate from Changes files, and make file and diff controls independent.
- Show supported README images inline in extension details, including previews inside expandable sections.
- Group the built-in theme choices under Included.

## [0.1.14] - 2026-11-03

### Improved

- Create, merge, rebase and delete remote branches from History refs.
- Select text in diffs, see complete file paths without gaps, and search Changes by filename or within a file.
- Pull directly from the toolbar and use a compact checkout picker that opens on the current branch.
- Dismiss toast messages after five seconds.

### Fixed

- Open BetterGit when saved folders are missing and reopen its single window.
- Continue or abort a rebase even when there are no changes.
- Refuse to continue or abort a merge or rebase with a pending Git autostash, so Git cannot overwrite ignored files when restoring it. Complete the operation in a terminal instead.
- Refuse to continue a replay that has a pending merge commit, rather than checking it against the wrong parent.

## [0.1.13] - 2026-10-30

### Improved

- Choose how many repositories Fetch All and Pull All run at once in General settings. The saved setting defaults to four.

## [0.1.12] - 2026-10-30

### Improved

- Fetch repositories in a folder concurrently while serializing fetches for linked worktrees that share refs.
- Show Stage and Unstage controls for diff hunks, with an action to show whitespace.
- Use the BetterGit app icon in development builds.

### Fixed

- Clear stale default fetch errors and identify the remote that failed.
- Align and color deleted lines correctly, and update Find highlighting when diff colors change.

## [0.1.11] - 2026-10-30

### Changed

- Confirm destructive file actions inline with two clicks. The first click turns the button red and shows "Click again to confirm"; the second runs it. This covers file and hunk discard, untracked-file deletion, draft discard, conflict reset, and Use Ours or Use Theirs.
- Staging a file with unsaved editor changes also asks for a second click. Ordinary staging remains one click.
- Moving away, losing focus, or pressing Escape cancels an armed action.

### Fixed

- Keep unchanged lines plain when small edits are spread across a large file. Both the diff preview and inline editor now preserve matching whole lines before comparing changed text, preventing a large false replacement block.

## [0.1.10] - 2026-10-29

### New

- See the effective commit author and edit Git identity for the current repository or globally.

### Improved

- Background fetches back off after transient failures and avoid duplicate requests for the same repository.

### Fixed

- Load extension marketplace details and downloads through the system network connection.
- Show fully staged files only in Staged and unstaged files only in Changes; partially staged files appear in both.
- Keep the visible diff position when staging or unstaging files.

## [0.1.9] - 2026-10-28

### New

- Resolve a conflicted file with one whole side using Use Ours or Use Theirs in its conflict bar. BetterGit asks first, then replaces the file with that side's version from Git. The file stays unmerged until you stage it.
- Choose Help > Show Command Log to see each Git command and action BetterGit runs, with its exit code, timing and failure status. The log updates while commands run. It records output sizes and hides messages and credentials. Error details remain in BetterGit's notifications.

### Fixed

- Show a Stage button on a conflicted file once no conflict markers remain, so you can mark it resolved from the conflict view.

## [0.1.8] - 2026-10-28

### New

- Refresh all repositories from the button in the repository list heading. The refresh updates the sidebar and the open repository without changing your selection.
- Fetch, Pull, and Refresh an individual repository from its sidebar actions menu or right-click menu.
- BetterGit checks for updates when it opens and once a day. Choose BetterGit > Check for Updates… to check now. Click Update to download, then Restart to Update when you are ready; BetterGit replaces itself where it is installed. It does not restart while a Git action runs or while you have unsaved edits.

### Improved

- Repository and folder menu items have icons. Git errors explain what happened and suggest next steps, with the original details and a retry action where available.

### Fixed

- Hide the toolbar's push and pull arrows when their counts are zero.

## [0.1.7] - 2026-10-28

### Fixed

- Restore fetch, fetch with tags, and fetch with prune, along with pull using merge, fast-forward only, rebase, and rebase with autostash.

### Changed

- Remove the standalone Pull and Merge toolbar button. Pull remains available in the Fetch dropdown and through the Actions shortcut.

## [0.1.6] - 2026-10-28

### New

- Failed actions now collect in a notification list. A bell in the bottom-right corner shows how many are unread. Each entry says what failed, in which repository and why. **Go to repository** opens that repository, and **Mark as read** or **Mark all as read** clears entries. Unread entries are kept after you restart BetterGit.
- A short message announces each new failure without taking focus, including while a dialog is open.
- Failures inside dialogs, such as cloning, choosing apps, installing extensions and branch actions, still show in the dialog and also go to the notification list, so they stay after the dialog closes.

### Improved

- A folder's **Refresh**, **Fetch All** and **Pull All** show their progress. The folder's **⋯** button spins while the action runs. The bottom of the sidebar shows how many repositories are done and which one is running, then a summary of how many succeeded, were skipped or failed. **Fetch All Repositories** in the app menu shows the same status.
- When **Fetch All** or **Pull All** fails in several repositories, each repository gets its own notification.
- Error messages no longer start with "Error invoking remote method".

### Fixed

- A second Refresh, Fetch All or Pull All can no longer start while one is running.
- Background fetch failures, a failed refresh from the app menu, choosing a clone folder, copying from menus, failing to list installed apps or extensions, an installed extension that cannot be read, a chosen theme that does not load, and changing the appearance from the app menu now report the error. Before, they failed silently.

## [0.1.5] - 2026-10-28

### New

- Each repository in the sidebar shows commits to push (↑) and to pull (↓), so a repository you have not opened shows what a fetch brought.
- Folders in the sidebar have **Refresh**, **Fetch All** and **Pull All**. Right-click a folder or click its **⋯** button. Pull All asks first and only fast-forwards. A repository that has diverged, has no upstream, or would overwrite local files is left unchanged and named in the error.

### Changed

- The toolbar's Fetch dropdown now lists two choices: **fetch** and **pull**.

### Fixed

- Background fetch runs every 10 minutes again. Collapsing folders, hiding repositories or other sidebar changes no longer restart its timer.
- A repository moved into or out of a sidebar folder appears or disappears without restarting BetterGit.

## [0.1.4] - 2026-10-27

### Improved

- The toolbar shows commits to push and to pull with ↑ and ↓ arrows next to the branch name.

### Fixed

- A fetch or pull that gets no response for two minutes now stops with an error, instead of showing **Fetching…** forever and blocking other Git actions.
- The toolbar no longer loses the ↑ and ↓ counts, or shows an older status, when an earlier refresh finishes after a newer one.
- Staging or unstaging a file no longer redraws its diff in Changes. The file keeps its rows, and the files below it stay in place.

## [0.1.3] - 2026-10-27

### New

- The branch picker shows tracking status. Local branches show commits to push (↑) and to pull (↓), and **gone** when their upstream branch was deleted. Remote branches that a local branch tracks show **Local**. The current branch shows its count of unresolved conflicts.
- Branch actions in the picker. Right-click a branch, click its **⋯** button, or press Shift+F10 to check it out, create a branch from it, rename or delete it, or set or unset its upstream. Delete refuses a branch that is checked out here or in another worktree.
- Hide branches from History and the branch picker with **Hide** or **Hide All Branches Except**. History shows how many branches are hidden, and **Show all branches** brings them back.
- Delete an untracked file from Changes. BetterGit first checks that the file is still untracked and inside the repository.

### Improved

- Changes and History highlight the file whose diff is on screen as you scroll.
- The file list and the diff pane show files in the same order in flat and tree views, including staged-only files.
- The commit stats summary takes less room.
- The window has an opaque native background, which makes Spaces swipes smoother.

## [0.1.2] - 2026-10-26

### Fixed

- Fetch/Pull and Push menu icons line up with the option title when its description wraps onto more lines.

## [0.1.1] - 2026-10-26

### Improved

- **Actions** opens on hover, like the Fetch/Pull and Push menus.
- Editor and terminal app icons in the toolbar are the same size.

### Fixed

- Hovering a toolbar menu no longer takes focus from the field you are typing in.
- Moving the pointer from one folded panel to another closes the first panel's preview at once.

## [0.1.0] - 2026-10-23

### Fixed

- The built-in light and dark themes have an opaque window background again. Since 0.0.8 the window showed other apps through it.

## [0.0.8] - 2026-10-23

### New

- Changes has 3, 10, 25 and All lines of context. Changing it keeps open editors, unsaved text, selection, undo and scroll.
- Settings combines theme choices and extension management in one **Themes** section. Extensions show their logo, Open VSX downloads and rating.
- **Details** opens an extension's README in the app, with images, badges and highlighted code blocks. It never downloads the extension.

### Improved

- Spaces swipes are smoother on external displays. BetterGit no longer uses native window vibrancy.
- History graph lanes are slightly wider, so crowded graphs are easier to follow.
- Light diffs use clearer green (`#C6F5C5`) and red (`#F7C7C8`) row fills, also under custom themes. Changed-word highlights run unbroken across syntax colors.
- Diff file headers span the pane, use the Files pane background and sit 8px apart.
- Long branch names in the sidebar expand on hover or keyboard focus.
- Refresh, Reload UI and Reveal in Finder have separate shortcuts.
- Open VSX search retries once after a brief network failure.

### Fixed

- Stage and Discard hunk actions are back on files you saved from the diff editor.
- A saved **All** context setting from an older version resets to 3 lines.

## [0.0.7] - 2026-10-22

### Improved

- Folded panels leave a thin rail at the window edge that expands when you hover or focus it.
- History shows the commit's files in the middle pane and its details above the diff on the right.
- Split diffs switch to unified when the pane is narrower than 900px and switch back when it widens.
- Authors with a GitHub noreply address show their GitHub picture. Other authors still use Gravatar.

## [0.0.6] - 2026-10-22

### New

- **Collapse all** and **Expand all** for the diff pane.
- Author pictures from Gravatar, with initials as the fallback.
- Commit details show the full hash, author and committer, date, parents, signature status, branches and tags that point at the commit, stats and the full message.

### Improved

- Fully added or deleted lines stand out more in unified and split diffs, including in the editor.
- A file with both staged and unstaged changes appears once in Changes and once in Staged. Stage all changes stages only unstaged files.
- Conflicted files are listed before Changes and Staged.

## [0.0.5] - 2026-10-20

### New

- Fetch/Pull and Push menus open on hover, click or keyboard, with every mode. Force push asks for confirmation.
- Stage, unstage or discard a single hunk. Each file has compact **+** and **−** buttons.
- Reorder repositories in the sidebar by dragging or with Alt+Arrow. The order is saved.
- Hide code diffs while keeping the changed-file list and comparison controls.

### Improved

- History follows the checked-out branch's HEAD and keeps search visible while you scroll.
- Graph lanes narrow toward the right, so wide graphs take less room.

## [0.0.4] - 2026-10-20

### Fixed

- Files in the commit tree sit right after the tree connector, without the extra gap.

## [0.0.3] - 2026-10-19

### Changed

- Settings no longer previews themes and icon themes before you install them. Search, install, replace, remove and theme selection still work.

### Fixed

- The commit tree in History uses the same file and folder spacing as Changes.

## [0.0.2] - 2026-10-19

### New

- The checkout picker groups branches, remotes, tags, stashes and worktrees into sections you can collapse and filter. Tags check out detached, stashes apply without being dropped, and worktrees open in the sidebar.
- VS Code color themes and file icon themes from Open VSX or a local `.vsix` file, with separate light and dark choices. BetterGit never runs extension code.
- Commit details have a list view and a folder tree view. BetterGit remembers your choice.
- New app icon.

### Improved

- History draws a marker for every commit, even past ten lanes. Merges are hollow, branch tips are larger and HEAD has a ring.
- App icons in the toolbar retry after a failed load.

### Fixed

- Pull, merge, rebase and tag checkout refuse to overwrite ignored or untracked local files.

## [0.0.1] - 2026-10-19

First release.

- One sidebar for every repository. Add a folder and BetterGit finds the repositories in it, with each one's branch and count of uncommitted files.
- Background fetch every few minutes while you are active. It never pulls or pushes.
- A stacked diff of every changed file in one scrolling pane, with staging, discard and commit.
- Edit working-tree files in the diff. Click an unstaged file's diff to edit it, ⌘S saves, Esc discards.
- Unified or split diffs, context lines, word wrap, hide whitespace, moved-code detection and syntax highlighting. Markdown diffs can render formatted.
- ⌘F finds text across the diff, including collapsed files and folded lines.
- History graph of all branches, with message search, an author filter and a commit menu to check out, branch, tag, cherry-pick, revert, amend and compare.
- Branch switcher for local and remote branches.
- Conflict resolver with accept current, incoming or both for each conflict, inline or side by side. It saves the file without staging it.
- Fetch, pull, push, stash and reset to upstream. Reset, cherry-pick and revert save a backup ref first.
- Open files in VS Code.
- Light and dark themes, resizable panes that fold away, and Reduce Motion support.
