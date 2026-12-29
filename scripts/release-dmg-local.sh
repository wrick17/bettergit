#!/usr/bin/env bash
# Builds, signs, notarizes, and publishes the arm64 DMG as a GitHub Release using ~/.bettergit-signing.
# Reads APPLE_API_KEY_ID and APPLE_API_ISSUER from env or ~/.bettergit-signing/release.env.
# Usage: scripts/release-dmg-local.sh [expected-version]
set -euo pipefail
cd "$(dirname "$0")/.."

signing_dir="${SIGNING_DIR:-$HOME/.bettergit-signing}"
env_file="$signing_dir/release.env"
if [[ -f "$env_file" ]]; then
  # shellcheck disable=SC1090
  source "$env_file"
fi

version="${1:-$(bun -p 'require("./package.json").version')}"
tag="v$version"
p12="$signing_dir/developer-id.p12"
password_file="$signing_dir/p12-password.txt"
key_id="${APPLE_API_KEY_ID:-}"
issuer="${APPLE_API_ISSUER:-}"
api_key="${APPLE_API_KEY:-$signing_dir/AuthKey_${key_id}.p8}"

if [[ -z "$key_id" || -z "$issuer" ]]; then
  echo "error: set APPLE_API_KEY_ID and APPLE_API_ISSUER (or add them to $env_file)" >&2
  exit 1
fi
[[ -f "$p12" ]] || { echo "error: $p12 not found" >&2; exit 1; }
[[ -s "$password_file" ]] || { echo "error: $password_file not found or empty" >&2; exit 1; }
[[ -f "$api_key" ]] || { echo "error: API key not found at $api_key" >&2; exit 1; }

notes="$(mktemp -t bettergit-notes.XXXXXX)"
trap 'rm -f "$notes"' EXIT
scripts/release-notes.sh "$version" > "$notes"

CSC_LINK="$p12" \
CSC_KEY_PASSWORD="$(cat "$password_file")" \
APPLE_API_KEY="$api_key" \
APPLE_API_KEY_ID="$key_id" \
APPLE_API_ISSUER="$issuer" \
scripts/release-mac.sh "$version"

if ! git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  git tag "$tag"
fi
git push origin "$tag"

dmg="dist/BetterGit-${version}-arm64.dmg"
if gh release view "$tag" >/dev/null 2>&1; then
  gh release upload "$tag" "$dmg" --clobber
else
  gh release create "$tag" "$dmg" --verify-tag --generate-notes --notes-file "$notes"
fi
echo "Published GitHub Release $tag"
