#!/usr/bin/env bash
# Build a release zip for YousableTube.
#
# Produces dist/yousabletube-<version>.zip containing exactly the files the
# extension needs - no tests, no docs, no stray files.
#
# If keys/local.key exists it is injected into the PACKAGED copy only, so a
# local build arrives with the API key ready and the tracked source stays clean.
set -euo pipefail

cd "$(dirname "$0")"

VERSION=$(python3 -c "import json;print(json.load(open('manifest.json'))['version'])")
OUT="dist/yousabletube-${VERSION}.zip"

mkdir -p dist
rm -f "$OUT"

# Work on a copy so the source tree is never modified by the build.
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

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

for f in $FILES; do
  cp "$f" "$STAGE/$f"
done

# ---- refuse to ship a key that is baked into the SOURCE ----
if grep -q "AIzaSy" content.js 2>/dev/null; then
  echo "REFUSING TO BUILD: an API key is committed in content.js." >&2
  echo "The key belongs in keys/local.key, which is gitignored." >&2
  exit 1
fi

# ---- inject the local key into the STAGED copy only ----
if [ -f keys/local.key ]; then
  KEY=$(tr -d '[:space:]' < keys/local.key)
  if [[ "$KEY" == AIza* ]]; then
    python3 - "$STAGE/content.js" "$KEY" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1]); key = sys.argv[2]
s = p.read_text()
ph = 'const BUILTIN_API_KEY = "";'
if ph not in s:
    sys.exit("placeholder missing; refusing to guess")
p.write_text(s.replace(ph, f'const BUILTIN_API_KEY = "{key}";', 1))
print(f"injected local API key ({key[:4]}…) into the packaged build")
PY
  else
    echo "keys/local.key does not look like a Google API key — skipping" >&2
  fi
else
  echo "no keys/local.key — packaging without a built-in key"
fi

( cd "$STAGE" && zip -q "$OLDPWD/$OUT" -@ < <(printf '%s\n' $FILES) )

echo "built $OUT"
echo "contents:"
unzip -l "$OUT" | sed 's/^/  /'
echo
echo "Install: unzip, then chrome://extensions -> Developer mode -> Load unpacked"
