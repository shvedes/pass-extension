#!/usr/bin/env bash
# Build the installable Firefox XPI from dist/firefox/.
#   ./scripts/build-firefox.sh              unsigned .xpi (temporary/dev install)
#   ./scripts/build-firefox.sh --signed     AMO-signed .xpi (needs AMO credentials)
set -euo pipefail
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPTS/.." && pwd)"
cd "$ROOT"

[[ -d dist/firefox ]] || { echo "error: run ./scripts/build.sh first" >&2; exit 1; }

rm -f dist/pass-firefox.xpi
(cd dist/firefox && zip -r -q ../pass-firefox.xpi .)
echo "Built dist/pass-firefox.xpi"

if [[ "${1:-}" == "--signed" ]]; then
  : "${AMO_API_KEY:?set AMO_API_KEY}"
  : "${AMO_API_SECRET:?set AMO_API_SECRET}"
  mkdir -p dist/signed
  npx --yes web-ext@latest sign \
    --source-dir dist/firefox \
    --api-key "$AMO_API_KEY" \
    --api-secret "$AMO_API_SECRET" \
    --output-dir dist/signed
  echo "Signed XPI written to dist/signed/"
fi
