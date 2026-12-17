#!/bin/sh
cd "$(dirname "$0")" || exit 1
export OPEN_BROWSER=1
echo "FusionCompute VRM 控制台啟動中..."
echo "瀏覽器會自動打開；如果冇，請睇下面顯示嘅 URL 手動開。"
echo "唔好關呢個視窗，demo 完先按 Ctrl+C 停止。"
echo
if command -v python3 >/dev/null 2>&1; then
  python3 server.py
elif command -v python >/dev/null 2>&1 \
    && python -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' 2>/dev/null; then
  python server.py
else
  echo "啟動失敗：搵唔到 Python 3，請先安裝 Python 3。"
  exit 1
fi
