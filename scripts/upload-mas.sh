#!/usr/bin/env bash
# Builds, signs, and uploads the Mac App Store arm64 .pkg using ~/.bettergit-signing.
# Reads APPLE_API_KEY_ID and APPLE_API_ISSUER from env or ~/.bettergit-signing/release.env.
# Usage: scripts/upload-mas.sh [expected-version]
set -euo pipefail
cd "$(dirname "$0")/.."

signing_dir="${SIGNING_DIR:-$HOME/.bettergit-signing}"
env_file="$signing_dir/release.env"
if [[ -f "$env_file" ]]; then
  # shellcheck disable=SC1090
  source "$env_file"
fi

version="${1:-$(bun -p 'require("./package.json").version')}"
key_id="${APPLE_API_KEY_ID:-${MAS_APPLE_API_KEY_ID:-}}"
issuer="${APPLE_API_ISSUER:-${MAS_APPLE_API_ISSUER:-}}"

if [[ -z "$key_id" || -z "$issuer" ]]; then
  echo "error: set APPLE_API_KEY_ID and APPLE_API_ISSUER (or add them to $env_file)" >&2
  exit 1
fi

key_src="$signing_dir/AuthKey_${key_id}.p8"
key_dst="$HOME/.appstoreconnect/private_keys/AuthKey_${key_id}.p8"
if [[ ! -f "$key_dst" ]]; then
  [[ -f "$key_src" ]] || { echo "error: API key not found at $key_src or $key_dst" >&2; exit 1; }
  mkdir -p "$(dirname "$key_dst")"
  chmod 700 "$(dirname "$key_dst")"
  cp "$key_src" "$key_dst"
  chmod 600 "$key_dst"
fi

scripts/build-mas.sh store "$version"
xcrun altool --upload-app \
  -f "dist/mas-arm64/BetterGit-${version}-arm64.pkg" \
  -t macos \
  --apiKey "$key_id" \
  --apiIssuer "$issuer"
