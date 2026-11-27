#!/usr/bin/env bash
# Assemble both browser builds from the shared src/ tree and package them.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPTS/.." && pwd)"
cd "$ROOT"

rm -rf dist/firefox dist/chromium
mkdir -p dist/firefox dist/chromium

cp -R src/. dist/firefox/
cp -R src/. dist/chromium/
cp manifests/firefox.json dist/firefox/manifest.json
cp manifests/chromium.json dist/chromium/manifest.json

# The host is installed by install.sh, not shipped inside the browser package.
rm -rf dist/firefox/native dist/chromium/native
find dist -name '__pycache__' -type d -exec rm -rf {} + 2>/dev/null || true

"$SCRIPTS/build-firefox.sh" "${1:-}"
"$SCRIPTS/build-chromium.sh"

echo
echo "Outputs:"
echo "  dist/pass-firefox.xpi      Firefox extension"
if [[ -f dist/pass-chromium.crx ]]; then
  echo "  dist/pass-chromium.crx     Signed Chromium package"
fi
echo "  dist/pass-chromium.zip     Chrome/Chromium distribution archive"
echo "  dist/firefox/              Firefox unpacked source"
echo "  dist/chromium/             Chrome unpacked source (Load unpacked)"
