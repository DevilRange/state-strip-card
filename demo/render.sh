#!/usr/bin/env bash
# Renders the README pictures from demo/index.html into images/. Needs Chrome and Python with Pillow.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
profile="$(mktemp -d)"
trap 'rm -rf "$profile"' EXIT
for show in all states slim; do
  for theme in light dark; do
    out="$root/images/$show-$theme.png"
    google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$profile" --hide-scrollbars \
      --force-device-scale-factor=2 --window-size=472,700 --virtual-time-budget=3000 \
      --screenshot="$out" "file://$root/demo/index.html?show=$show&theme=$theme" 2>/dev/null
    # cut the empty page below the last card
    python3 - "$out" <<'PY'
import sys
from PIL import Image, ImageChops
im = Image.open(sys.argv[1]).convert("RGB")
box = ImageChops.difference(im, Image.new("RGB", im.size, im.getpixel((2, 2)))).getbbox()
im.crop((0, 0, im.width, min(im.height, box[3] + 32))).save(sys.argv[1], optimize=True)
PY
  done
done
