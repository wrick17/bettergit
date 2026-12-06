#!/usr/bin/env bash
# Builds a Mac App Store (mas) or local sandbox test (mas-dev) arm64 package.
# Usage: scripts/build-mas.sh [dev|store] [expected-version]
set -euo pipefail
cd "$(dirname "$0")/.."

mode="${1:-store}"
expected_version="${2:-}"
signing_dir="${SIGNING_DIR:-$HOME/.bettergit-signing}"

case "$mode" in
  dev)
    target="mas-dev"
    default_profile="$signing_dir/BetterGit_Mac_Dev.provisionprofile"
    ;;
  store)
    target="mas"
    default_profile="$signing_dir/BetterGit_Mac_App_Store.provisionprofile"
    ;;
  *)
    echo "usage: scripts/build-mas.sh [dev|store]" >&2
    exit 1
    ;;
esac

profile="${MAS_PROVISIONING_PROFILE:-$default_profile}"
if [[ ! -f "$profile" ]]; then
  echo "error: provisioning profile not found at $profile" >&2
  echo "error: pass MAS_PROVISIONING_PROFILE=/path/to/file.provisionprofile or place it in $signing_dir" >&2
  exit 1
fi

version="$(bun -p 'require("./package.json").version')"
if [[ -n "$expected_version" && "$expected_version" != "$version" ]]; then
  echo "error: expected version '$expected_version' but package.json has '$version'. Bump package.json and commit before tagging." >&2
  exit 1
fi
scripts/fetch-mas-git.sh
scripts/build-mas-icons.sh
rm -rf dist
bun run build
bunx electron-builder --mac "$target" --arm64 --publish never \
  -c.forceCodeSigning=true \
  -c.mas.provisioningProfile="$profile"

if [[ "$target" == "mas-dev" ]]; then
  app="dist/mas-dev-arm64/BetterGit.app"
  codesign --verify --deep --strict --verbose=2 "$app"
  echo "Sandboxed dev app ready: $app"
else
  app="dist/mas-arm64/BetterGit.app"
  pkg="dist/mas-arm64/BetterGit-$version-arm64.pkg"
  codesign --verify --deep --strict --verbose=2 "$app"
  pkgutil --check-signature "$pkg"
  echo "Mac App Store package ready: $pkg"
fi
