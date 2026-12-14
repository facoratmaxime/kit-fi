#!/usr/bin/env bash
# Bump the app version and production date before a deploy:
# updates APP in index.html and the service-worker cache name in sw.js.
set -euo pipefail
cd "$(dirname "$0")/.."
cur=$(grep -oE "var APP = \{v: [0-9]+" index.html | grep -oE "[0-9]+$")
next=$((cur + 1)); today=$(date +%F)
sed -i.bak -E "s/var APP = \{v: [0-9]+, date: '[0-9-]+'\}/var APP = {v: $next, date: '$today'}/" index.html
sed -i.bak -E "s/kitfi-v[0-9]+/kitfi-v$next/" sw.js
rm -f index.html.bak sw.js.bak
echo "v$next · $today"
