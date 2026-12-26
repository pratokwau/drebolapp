#!/usr/bin/env bash
# Сборка Windows exe: electron-builder win-unpacked + makensis (без wine).
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="${VERSION:-0.1.2}"
for f in windows/core/sing-box.exe windows/core/xray.exe windows/core/geosite-category-ru.srs windows/core/geoip-ru.srs; do
  [ -f "$f" ] || { echo "Нет $f — скачай ядра Windows (sing-box v1.14.11, xray v26.12.22)"; exit 1; }
done
[ -d node_modules ] || npm install
npx electron-builder --win dir --x64 -c.extraMetadata.version="$VERSION"
MAKENSIS="$(command -v makensis || ls ~/.cache/electron-builder/nsis/*/linux/makensis 2>/dev/null | head -1)"
[ -n "$MAKENSIS" ] || { echo "makensis не найден"; exit 1; }
cd windows
"$MAKENSIS" -DVERSION="$VERSION" -DSRC="../dist/win-unpacked" \
  -DOUTFILE="../dist/Drebol-VPN-Windows-$VERSION.exe" installer.nsi
ls -la "../dist/Drebol-VPN-Windows-$VERSION.exe"
