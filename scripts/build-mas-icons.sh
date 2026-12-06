#!/usr/bin/env bash
# Compiles build/icon.png into a macOS Asset Catalog (build/mas/Assets.car)
# for Mac App Store builds so App Store Connect and Transporter recognize AppIcon.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT_DIR="build/mas"
SRC_ICON="build/icon.png"

if [[ -f "$OUT_DIR/Assets.car" && "$OUT_DIR/Assets.car" -nt "$SRC_ICON" ]]; then
  echo "MAS Assets.car already up to date at $OUT_DIR/Assets.car"
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

iconset="$work/Assets.xcassets/AppIcon.appiconset"
mkdir -p "$iconset" "$OUT_DIR"

cat > "$work/Assets.xcassets/Contents.json" << 'JSON'
{ "info": { "author": "xcode", "version": 1 } }
JSON

cat > "$iconset/Contents.json" << 'JSON'
{
  "images": [
    { "filename": "icon_16x16.png", "idiom": "mac", "scale": "1x", "size": "16x16" },
    { "filename": "icon_16x16@2x.png", "idiom": "mac", "scale": "2x", "size": "16x16" },
    { "filename": "icon_32x32.png", "idiom": "mac", "scale": "1x", "size": "32x32" },
    { "filename": "icon_32x32@2x.png", "idiom": "mac", "scale": "2x", "size": "32x32" },
    { "filename": "icon_128x128.png", "idiom": "mac", "scale": "1x", "size": "128x128" },
    { "filename": "icon_128x128@2x.png", "idiom": "mac", "scale": "2x", "size": "128x128" },
    { "filename": "icon_256x256.png", "idiom": "mac", "scale": "1x", "size": "256x256" },
    { "filename": "icon_256x256@2x.png", "idiom": "mac", "scale": "2x", "size": "256x256" },
    { "filename": "icon_512x512.png", "idiom": "mac", "scale": "1x", "size": "512x512" },
    { "filename": "icon_512x512@2x.png", "idiom": "mac", "scale": "2x", "size": "512x512" }
  ],
  "info": { "author": "xcode", "version": 1 }
}
JSON

resize() {
  local px="$1" name="$2"
  sips -z "$px" "$px" "$SRC_ICON" --out "$iconset/$name" >/dev/null
}

resize 16 icon_16x16.png
resize 32 icon_16x16@2x.png
resize 32 icon_32x32.png
resize 64 icon_32x32@2x.png
resize 128 icon_128x128.png
resize 256 icon_128x128@2x.png
resize 256 icon_256x256.png
resize 512 icon_256x256@2x.png
resize 512 icon_512x512.png
cp "$SRC_ICON" "$iconset/icon_512x512@2x.png"

xcrun actool --compile "$OUT_DIR" \
  --platform macosx \
  --minimum-deployment-target 13.0 \
  --app-icon AppIcon \
  --output-partial-info-plist "$work/partial.plist" \
  "$work/Assets.xcassets" >/dev/null

echo "MAS Assets.car ready at $OUT_DIR/Assets.car ($(du -sh "$OUT_DIR/Assets.car" | cut -f1))"
