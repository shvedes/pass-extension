#!/usr/bin/env bash
# Build a ZIP for distribution. Pack a CRX only with an explicit signing key.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPTS/.." && pwd)"
cd "$ROOT"

[[ -d dist/chromium ]] || { echo "error: run ./scripts/build.sh first" >&2; exit 1; }
SIGNING_KEY="${CHROMIUM_SIGNING_KEY:-}"
cp manifests/chromium.json dist/chromium/manifest.json

if [[ -n "$SIGNING_KEY" ]]; then
  [[ -f "$SIGNING_KEY" ]] || { echo "error: Chromium signing key not found" >&2; exit 1; }
  SIGNING_KEY="$(cd "$(dirname "$SIGNING_KEY")" && pwd)/$(basename "$SIGNING_KEY")"
  PUBLIC_KEY="$(openssl pkey -in "$SIGNING_KEY" -pubout -outform DER | openssl base64 -A)"
else
  # Keep the unpacked extension ID stable across ZIP imports and build paths.
  DEV_PUBLIC_KEY="$ROOT/keys/chromium-dev-public.pem"
  if [[ ! -s "$DEV_PUBLIC_KEY" ]]; then
    mkdir -p "$ROOT/keys"
    GENERATED_KEY="$(mktemp "$ROOT/keys/.chromium-dev-public.XXXXXX")"
    trap 'rm -f "$GENERATED_KEY"' EXIT
    openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -quiet |
      openssl pkey -pubout > "$GENERATED_KEY"
    mv -n "$GENERATED_KEY" "$DEV_PUBLIC_KEY"
  fi
  PUBLIC_KEY="$(openssl pkey -pubin -in "$DEV_PUBLIC_KEY" -pubout -outform DER | openssl base64 -A)"
fi

python3 - "$PUBLIC_KEY" <<'PY'
import base64, hashlib, json, sys
from pathlib import Path

key = sys.argv[1]
digest = hashlib.sha256(base64.b64decode(key, validate=True)).hexdigest()[:32]
extension_id = digest.translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))
if extension_id == "gaegifmaldkaccnfhfpfijoenjagieok":
    sys.exit("error: the old development signing key is public; use a different key")
path = Path("dist/chromium/manifest.json")
manifest = json.loads(path.read_text(encoding="utf-8"))
manifest["key"] = key
path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
print(f"Chromium extension ID: {extension_id}")
PY

BROWSER="${CHROMIUM_BIN:-}"
if [[ -z "$BROWSER" ]]; then
  for candidate in chromium chromium-browser google-chrome google-chrome-stable; do
    if command -v "$candidate" >/dev/null 2>&1; then
      BROWSER="$(command -v "$candidate")"
      break
    fi
  done
fi

rm -f dist/chromium.crx dist/pass-chromium.crx dist/pass-chromium.zip

if [[ -n "$SIGNING_KEY" ]]; then
  [[ -n "$BROWSER" ]] || { echo "error: set CHROMIUM_BIN to pack a signed CRX" >&2; exit 1; }
  PROFILE="$(mktemp -d)"
  trap 'rm -rf "$PROFILE"' EXIT
  "$BROWSER" --headless --no-sandbox --disable-gpu \
    --user-data-dir="$PROFILE" \
    --pack-extension="$ROOT/dist/chromium" \
    --pack-extension-key="$SIGNING_KEY"
  if [[ -f dist/chromium.crx ]]; then
    mv dist/chromium.crx dist/pass-chromium.crx
    chmod 0644 dist/pass-chromium.crx
    echo "Built dist/pass-chromium.crx using $(basename "$BROWSER")"
  else
    echo "error: Chromium did not produce a CRX" >&2
    exit 1
  fi
fi

# Always emit a zip for reference / manual distribution.
(cd dist/chromium && zip -r -q ../pass-chromium.zip .)
echo "Built dist/pass-chromium.zip"
