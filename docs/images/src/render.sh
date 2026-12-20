#!/bin/sh
# Render each static diagram page to a 2x PNG next to this folder: sh docs/images/src/render.sh
set -e
cd "$(dirname "$0")"
CHROME=${CHROME:-$(command -v google-chrome || command -v chromium || command -v chromium-browser)}
for page in *.html; do
  [ "$page" = "animation.html" ] && continue
  name=${page%.html}
  width=$(sed -n 's/.*class="canvas"[^>]*width:\([0-9]*\)px.*/\1/p' "$page" | head -n 1)
  height=$(sed -n 's/.*class="canvas"[^>]*height:\([0-9]*\)px.*/\1/p' "$page" | head -n 1)
  width=${width:-1080}
  height=${height:-540}
  "$CHROME" --headless=new --no-sandbox --hide-scrollbars --force-device-scale-factor=2 \
    --window-size="$width,$height" --screenshot="../$name.png" "file://$PWD/$page" 2>/dev/null
  echo "$name.png ${width}x${height} (@2x)"
done
