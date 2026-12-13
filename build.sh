#!/usr/bin/env bash
# Build a release zip for UseableTube.
#
# Produces dist/useabletube-<version>.zip containing exactly the files the
# extension needs - no tests, no docs, no stray files.
#
# The API key lives directly in content.js, so the packaged build always has it.
set -euo pipefail

cd "$(dirname "$0")"

VERSION=$(python3 -c "import json;print(json.load(open('manifest.json'))['version'])")
OUT="dist/useabletube-${VERSION}.zip"

mkdir -p dist
rm -f "$OUT"

if grep -q "AIzaSy" content.js; then
  echo "note: packaging with the API key baked into content.js (public in this build)"
else
  echo "warning: no API key in content.js - the popular column and search will need one entered by hand"
fi

# Only ship what the extension actually loads, derived from the manifest so it
# cannot drift out of sync.
FILES=$(python3 - <<'PY'
import json, os
d = json.load(open("manifest.json"))
files = {"manifest.json"}
cs = d["content_scripts"][0]
files.update(cs.get("js", []))
files.update(cs.get("css", []))
popup = d.get("action", {}).get("default_popup")
if popup:
    files.add(popup)
    files.add("popup.js")
for f in sorted(files):
    if not os.path.exists(f):
        raise SystemExit(f"missing file referenced by manifest: {f}")
    print(f)
PY
)

zip -q "$OUT" -@ < <(printf '%s\n' $FILES)

echo "built $OUT"
echo "contents:"
unzip -l "$OUT" | sed 's/^/  /'
echo
echo "Install: unzip, then chrome://extensions -> Developer mode -> Load unpacked"
