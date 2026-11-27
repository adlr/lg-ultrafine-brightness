#!/bin/bash
# Packs the extension into dist/lgultrafinebrightness@adlr.info.shell-extension.zip.
# Install it with
#   gnome-extensions install --force dist/lgultrafinebrightness@adlr.info.shell-extension.zip
# then click "Grant Access" in the extension's settings.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
uuid=lgultrafinebrightness@adlr.info
src="$here/extension/$uuid"

mkdir -p "$here/dist"
gnome-extensions pack --force --out-dir="$here/dist" \
    --extra-source=access.js \
    --extra-source=ufbrightness.py \
    --extra-source=70-lg-ultrafine-brightness.rules \
    "$src"
echo "Built dist/$uuid.shell-extension.zip"
