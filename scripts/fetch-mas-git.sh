#!/usr/bin/env bash
# Downloads and builds a minimal, relocatable arm64 git binary for Mac App Store builds.
# Standard dev and DMG builds use the user's system git and never run this script.
set -euo pipefail
cd "$(dirname "$0")/.."

GIT_VERSION="2.49.1"
GIT_SHA256="84a8383ffc77146133bc128a544450cf8ce5166cbea5056c98033d2f0c454794"
GIT_URL="https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.gz"
OUT_DIR="build/mas-git"

if [[ "${1:-}" != "--force" && -x "$OUT_DIR/bin/git" && "$(cat "$OUT_DIR/.version" 2>/dev/null || true)" == "$GIT_VERSION" ]]; then
  echo "MAS git $GIT_VERSION already built at $OUT_DIR"
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo "Fetching git ${GIT_VERSION} source..."
curl -fsSL "$GIT_URL" -o "$work/git.tar.gz"
echo "$GIT_SHA256  $work/git.tar.gz" | shasum -a 256 -c -

mkdir -p "$work/src" "$work/stage"
tar -xzf "$work/git.tar.gz" -C "$work/src" --strip-components=1

build_flags=(
  CC="xcrun cc"
  CFLAGS="-O2 -arch arm64 -mmacosx-version-min=13.0"
  LDFLAGS="-arch arm64 -mmacosx-version-min=13.0"
  prefix=/
  RUNTIME_PREFIX=YesPlease
  APPLE_COMMON_CRYPTO=YesPlease
  NO_OPENSSL=YesPlease
  NO_GETTEXT=YesPlease
  NO_TCLTK=YesPlease
  NO_PERL=YesPlease
  NO_PYTHON=YesPlease
  NO_INSTALL_HARDLINKS=YesPlease
)

make -C "$work/src" -j"$(sysctl -n hw.ncpu)" "${build_flags[@]}" DESTDIR="$work/stage" install
make -C "$work/src/contrib/credential/osxkeychain" \
  CC="xcrun cc" \
  CFLAGS="-O2 -arch arm64 -mmacosx-version-min=13.0" \
  LDFLAGS="-arch arm64 -mmacosx-version-min=13.0"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/bin" "$OUT_DIR/libexec/git-core" "$OUT_DIR/share/git-core"

cp "$work/stage/bin/git" "$OUT_DIR/bin/git"
cp "$work/stage/libexec/git-core/git-remote-http" "$OUT_DIR/libexec/git-core/git-remote-http"
cp "$work/stage/libexec/git-core/git-remote-http" "$OUT_DIR/libexec/git-core/git-remote-https"
cp "$work/stage/libexec/git-core/git-http-fetch" "$OUT_DIR/libexec/git-core/git-http-fetch"
cp "$work/stage/libexec/git-core/git-http-push" "$OUT_DIR/libexec/git-core/git-http-push"
cp "$work/stage/libexec/git-core/git-sh-i18n--envsubst" "$OUT_DIR/libexec/git-core/git-sh-i18n--envsubst"
cp "$work/src/contrib/credential/osxkeychain/git-credential-osxkeychain" "$OUT_DIR/libexec/git-core/git-credential-osxkeychain"

for script in git-sh-i18n git-sh-setup git-submodule git-merge-octopus git-merge-one-file git-merge-resolve; do
  if [[ -f "$work/stage/libexec/git-core/$script" ]]; then
    cp "$work/stage/libexec/git-core/$script" "$OUT_DIR/libexec/git-core/$script"
  fi
done

cp -R "$work/stage/share/git-core/templates" "$OUT_DIR/share/git-core/templates"

for bin in \
  "$OUT_DIR/bin/git" \
  "$OUT_DIR/libexec/git-core/git-remote-http" \
  "$OUT_DIR/libexec/git-core/git-remote-https" \
  "$OUT_DIR/libexec/git-core/git-http-fetch" \
  "$OUT_DIR/libexec/git-core/git-http-push" \
  "$OUT_DIR/libexec/git-core/git-sh-i18n--envsubst" \
  "$OUT_DIR/libexec/git-core/git-credential-osxkeychain"; do
  strip -x "$bin"
  chmod 0755 "$bin"
done

printf '%s\n' "$GIT_VERSION" > "$OUT_DIR/.version"
echo "MAS git ${GIT_VERSION} ready at $OUT_DIR ($(du -sh "$OUT_DIR" | cut -f1))"
