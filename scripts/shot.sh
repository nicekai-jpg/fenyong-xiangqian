#!/usr/bin/env bash
# 无头 Chrome 截图：验证游戏在真实浏览器里能跑起来。
# 用法：scripts/shot.sh <输出png> <url参数> [等待毫秒]
# 例：scripts/shot.sh /tmp/title.png "?fast=1&screen=title" 2500
set -euo pipefail
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
OUT="${1:-/tmp/shot.png}"
QS="${2:-?fast=1&screen=title}"
BUDGET="${3:-3000}"
URL="http://127.0.0.1:8123/${QS}"
mkdir -p "$(dirname "$OUT")"
PROFILE="$(mktemp -d /tmp/chrome-swm-XXXXXX)"
"$CHROME" \
  --headless=new --disable-gpu --hide-scrollbars --mute-audio \
  --no-first-run --no-default-browser-check \
  --user-data-dir="$PROFILE" \
  --window-size=1600,900 \
  --virtual-time-budget="$BUDGET" \
  --screenshot="$OUT" \
  --dump-dom \
  "$URL" 2>/dev/null | sed -n 's/.*<title>\(.*\)<\/title>.*/TITLE: \1/p' | head -3
rm -rf "$PROFILE"
echo "SHOT: $OUT"
