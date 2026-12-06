# Privacy Policy for BetterGit

Last updated: 2026-12-06

BetterGit is an open-source, local-first Git client for macOS. We do not collect, store, track, or sell your personal data.

## Data Storage & Local Access
- **Repositories and settings:** All Git repositories, diffs, commit drafts, and application settings stay locally on your Mac.
- **App Sandbox:** Mac App Store builds run inside Apple's App Sandbox and access only the folders and files you explicitly select (such as repository directories, clone destinations, and optional `~/.ssh` or `~/.gitconfig` access), persisted via macOS Security-Scoped Bookmarks.
- **No stored tokens:** BetterGit runs Git locally and never stores GitHub, GitLab, or SSH credentials on external servers.

## Analytics & Telemetry
- BetterGit contains **no** analytics, telemetry, advertising SDKs, or third-party tracking.

## Network Requests
BetterGit makes network requests only to carry out features you use:
- **Git remotes:** Fetching, pulling, pushing, and cloning connect directly to the remote URLs configured in your repositories.
- **Commit author avatars:** When viewing commit history, BetterGit may request public author avatar images from Gravatar or GitHub based on the author email address in a commit.
- **VS Code Theme & Icon Extensions:** If you browse or install themes in Settings, BetterGit queries the Open VSX registry (and any README image hosts allowed by the app's image policy).
- **App Updates:** Direct (non–App Store) builds check GitHub Releases for newer versions; Mac App Store builds disable update checks and receive updates exclusively through the App Store.

## Contact & Support
If you have questions about this privacy policy or BetterGit, please open an issue at:
https://github.com/wrick17/bettergit/issues
