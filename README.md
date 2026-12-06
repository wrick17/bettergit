<div align="center">

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/overview-light.png">
  <img alt="BetterGit showing the repository sidebar, the Changes list, and a stacked diff of three files" src="docs/screenshots/overview-dark.png" width="100%">
</picture>

# BetterGit

**A fast, keyboard-friendly Git® client for macOS, built for people who keep a lot of repositories open.**

Electron · React · TypeScript · Bun · macOS only

</div>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/git-logo/Git-Icon-White.svg"><img alt="Git logo" src="docs/git-logo/Git-Icon-Black.svg" width="16" height="16"></picture> BetterGit is a third-party client for Git. It runs the `git` CLI you already have, with your SSH keys and credential helpers. It stores no tokens.

> [!NOTE]
> Personal project in active development. Unsigned, no packaged release, runs from source.

## Features

- **One sidebar for every repository.** Add a folder and BetterGit scans it. Each repository shows its branch and uncommitted file count. Hide repositories, drop in folders, or clone from a URL.
- **Background fetch.** Fetches every few minutes while you're active. It never pulls or pushes.
- **Stacked diff.** Every changed file's diff in one scrolling pane, with per-file staging, discard, and commit.
- **Edit in the diff.** Click an unstaged file to edit it in place. <kbd>⌘</kbd> <kbd>S</kbd> saves, <kbd>Esc</kbd> discards.
- **Diff options.** Unified or split, 3 to all lines of context, word wrap, hide whitespace, moved-code detection, Shiki syntax highlighting.
- **Formatted Markdown diffs** that keep the source line numbers.
- **Find in the diff** across collapsed files and folded lines.
- **History graph** of all branches, with message search, author filter, and a commit menu: checkout, branch, tag, cherry-pick, revert, amend, compare.
- **Branch switcher** for local and remote branches.
- **Conflict resolver** with accept current, incoming, or both per conflict. It writes the file but never stages it.
- **Safe repository actions.** Fetch, pull, push, stash, and reset to upstream. Reset, cherry-pick, and revert write a backup ref first.
- **Mac look.** Glass panels, light and dark themes, resizable panes, Reduce Motion support.

<img alt="An unstaged file being edited inside the diff, with the caret at the end of an added line and the save and revert buttons in the file header" src="docs/screenshots/edit-in-diff.png" width="100%">

<img alt="The History tab with a commit graph of merged branches, the selected commit's details, and its diff" src="docs/screenshots/history-graph.png" width="100%">

<img alt="A file with two merge conflicts, each with Accept current, Accept incoming, and Accept both buttons, and a 0 of 2 resolved counter" src="docs/screenshots/conflict-resolver.png" width="100%">

## Keyboard shortcuts

| Action | Shortcut |
| --- | --- |
| Find in diff, next, previous | <kbd>⌘</kbd> <kbd>F</kbd>, <kbd>⌘</kbd> <kbd>G</kbd>, <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>G</kbd> |
| Search History | <kbd>⌥</kbd> <kbd>⌘</kbd> <kbd>F</kbd> |
| Changes, History | <kbd>⌘</kbd> <kbd>1</kbd>, <kbd>⌘</kbd> <kbd>2</kbd> |
| Commit | <kbd>⌘</kbd> <kbd>Enter</kbd> |
| Save, revert an edit | <kbd>⌘</kbd> <kbd>S</kbd>, <kbd>Esc</kbd> |
| Commit menu | <kbd>Shift</kbd> <kbd>F10</kbd> |
| Refresh | <kbd>⌘</kbd> <kbd>R</kbd> |
| Fetch, pull, push | <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>F</kbd>, <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>L</kbd>, <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>P</kbd> |
| Stash | <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>H</kbd> |
| Toggle sidebar | <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>S</kbd> |
| Add folder, clone | <kbd>⌘</kbd> <kbd>O</kbd>, <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>N</kbd> |
| Reveal in Finder | <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>R</kbd> |
| Settings | <kbd>⌘</kbd> <kbd>,</kbd> |

## Run from source

Requires macOS, [Bun](https://bun.sh) 1.4+, and `git` on your `PATH`. **Open in VS Code** needs VS Code.

```sh
git clone https://github.com/wrick17/bettergit.git
cd bettergit
bun install
bun run dev
```

| Command | What it does |
| --- | --- |
| `bun run build` | Build into `out/` |
| `bun run start` | Run the built app |
| `bun run test` | Run tests |
| `bun run typecheck` | Type-check |
| `bun run sample` | Create throwaway repositories in `fixtures/sample-workspace` |

## Limitations

- Unsaved edits in the diff are lost on quit or reload.
- Only unstaged files are editable. Formatted Markdown is read-only.
- History search matches commit messages only. **Load more** is manual.
- VS Code is the only external editor.
- Licensed under the [Apache License 2.0](LICENSE).

## Contributing

Issues and pull requests are welcome. Run `bun run typecheck` and `bun run test` before you open a pull request.

## Credits and trademarks

The app icon and in-app icons are from [Lucide](https://lucide.dev) (the app icon uses [`git-branch-plus`](https://lucide.dev/icons/git-branch-plus)), licensed under the [ISC License](https://github.com/lucide-icons/lucide/blob/main/LICENSE). Copyright (c) 2026 Lucide Icons and Contributors.

<details>
<summary>Lucide license (ISC)</summary>

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

</details>

The [Git logo](https://git-scm.com/community/logos) by [Jason Long](https://bsky.app/profile/jasonlong.me) is licensed under the [Creative Commons Attribution 3.0 Unported License](https://creativecommons.org/licenses/by/3.0/). This README uses the unmodified black and white logomarks to refer to Git.

Git and the Git logo are either registered trademarks or trademarks of Software Freedom Conservancy, Inc., corporate home of the Git Project, in the United States and/or other countries. BetterGit is not affiliated with or endorsed by the Git Project or Software Freedom Conservancy.
