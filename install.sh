#!/usr/bin/env bash
# Installs the Nemo Drop Shadow Control Cinnamon extension for the current user.
set -euo pipefail

UUID="nemo-drop-shadow-control@mfreeman72"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/$UUID/files/$UUID"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/cinnamon/extensions/$UUID"

mkdir -p "$DEST"
cp -f "$SRC/metadata.json" "$SRC/extension.js" "$SRC/settings-schema.json" "$SRC/icon.png" "$DEST/"

echo "Installed to $DEST"
echo
echo "Next: System Settings > Extensions > Nemo Drop Shadow Control > enable it,"
echo "then click the gear button to open its settings."
echo "Or from a terminal:  cinnamon-settings extensions $UUID"
