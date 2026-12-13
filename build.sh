#!/usr/bin/env bash
# Build a release zip for YousableTube.
#
# Produces dist/yousabletube-<version>.zip containing exactly the files the
# extension needs - no tests, no docs, no stray files.
set -euo pipefail

cd "$(dirname "$0")"

VERSION=$(python3 -c "import json;print(json.load(open('manifest.json'))['version'])")
OUT="dist/yousabletube-${VERSION}.zip"

# Fail loudly if the API key ever creeps back into a shipped file.
if grep -rq "AIzaSy" --include="*.js" --include="*.html" --include="*.json" \
     . --exclude-dir=dist; then
  echo "REFUSING TO BUILD: an API key is present in the source." >&2
  grep -rn "AIzaSy" --include="*.js" --include="*.html" --include="*.json" . \
    --exclude-dir=dist | sed 's/AIza[A-Za-z0-9_-]*/AIza***REDACTED***/' >&2
  exit 1
fi

mkdir -p dist
rm -f "$OUT"

# Only ship what the extension actually loads.  Derived from the manifest so it
# cannot drift out of sync.
python3 - <<'PY' > /tmp/yousabletube_files.txt
import json, os
d = json.load(open("manifest.json"))
files = {"manifest.json"}
cs = d["content_scripts"][0]
files.update(cs.get("js", []))
files.update(cs.get("css", []))
popup = d.get("action", {}).get("default_popup")
if popup:
    files.add(popup)
    # popup.html references popup.js by hand
    files.add("popup.js")
for f in sorted(files):
    if not os.path.exists(f):
        raise SystemExit(f"missing file referenced by manifest: {f}")
    print(f)
PY

zip -q "$OUT" -@ < /tmp/yousabletube_files.txt

echo "built $OUT"
echo "contents:"
unzip -l "$OUT" | sed 's/^/  /'
echo
echo "Install: unzip, then chrome://extensions -> Developer mode -> Load unpacked"
