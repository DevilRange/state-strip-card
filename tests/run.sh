#!/usr/bin/env bash
# Runs tests/test.html in headless Chrome (no Node needed) and prints the results.
# Exits non-zero unless every check passes. Extra Chrome flags: CHROME_FLAGS="--no-sandbox".
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
chrome="${CHROME:-$(command -v google-chrome || command -v chromium || command -v chromium-browser)}"
profile="$(mktemp -d)"
trap 'rm -rf "$profile"' EXIT
# shellcheck disable=SC2086
out="$("$chrome" --headless=new --disable-gpu --no-first-run ${CHROME_FLAGS:-} --user-data-dir="$profile" \
  --virtual-time-budget=20000 --dump-dom "file://$here/test.html" 2>/dev/null)"
echo "$out" | sed -n '/<pre id="out">/,/<\/pre>/p' | sed -e 's/<[^>]*>//g' -e 's/&gt;/>/g' -e 's/&lt;/</g' -e 's/&amp;/\&/g'
echo "$out" | grep -q "RESULT OK"
