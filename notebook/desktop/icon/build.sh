#!/bin/bash
set -euo pipefail
source_png="$(dirname "$0")/worktablet.png"
temp="$(mktemp -d "${TMPDIR:-/tmp}/worktablet-icons.XXXXXX")"
trap 'rm -rf "$temp"' EXIT
iconset="$temp/worktablet.iconset"
mkdir "$iconset"
for size in 16 32 128 256 512; do
    for scale in 1 2; do
        suffix=""
        if [ "$scale" = 2 ]; then suffix="@2x"; fi
        pixels=$((size * scale))
        sips -z "$pixels" "$pixels" "$source_png" --out "$iconset/icon_${size}x${size}${suffix}.png" >/dev/null
    done
done
iconutil -c icns -o "$1" "$iconset"
