#!/usr/bin/env python3
"""Demo 前自我檢查：唔使連 VRM，檢查檔案齊唔齊、後端起唔起到、頁面載唔載到。

用法：python demo-check.py
全部 PASS 先好去 demo；有 FAIL 就跟住提示修。
"""
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

ROOT = Path(__file__).resolve().parent
REQUIRED = ["server.py", "templates.py", "static/app.js", "static/style.css",
            "README.md", "start-windows.bat", "start-mac-linux.sh",
            "requirements.txt", "LICENSE"]
PORT = 18765


def check(name, ok, hint=""):
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  -> {hint}" if not ok and hint else ""))
    return ok


def main():
    results = []
    results.append(check(f"Python 版本 {sys.version.split()[0]}",
                         sys.version_info >= (3, 9), "請裝 Python 3.9 或以上"))
    try:
        import requests
        ver = tuple(int(x) for x in requests.__version__.split(".")[:2])
        results.append(check("requests module 已安裝（>=2.31）",
                             ver >= (2, 31),
                             "行 pip install -U requests 再試"))
    except ImportError:
        results.append(check("requests module 已安裝", False,
                             "行 pip install requests 再試"))
    for rel in REQUIRED:
        results.append(check(f"檔案 {rel}", (ROOT / rel).is_file(),
                             "重新解壓成個 zip，唔好只抽部分檔案"))
    if not all(results):
        print("\n有檔案唔齊，修好先再試。")
        return 1

    # 隔離排程/憑證：demo-check 唔可以觸發真排程自動登入影快照
    import tempfile
    _tmp = tempfile.mkdtemp(prefix="fc-demo-check-")
    env = dict(os.environ, PORT=str(PORT), HOST="127.0.0.1",
               SCHEDULES_FILE=f"{_tmp}/schedules.json",
               CREDENTIALS_FILE=f"{_tmp}/credentials.enc.json",
               CREDENTIALS_KEY_FILE=f"{_tmp}/credentials.key")
    proc = subprocess.Popen([sys.executable, "server.py"], cwd=ROOT, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True)
    try:
        health = None
        for _ in range(50):
            if proc.poll() is not None:
                break
            try:
                with urllib.request.urlopen(
                        f"http://127.0.0.1:{PORT}/api/health", timeout=2) as r:
                    health = json.load(r)
                break
            except Exception:
                time.sleep(0.2)
        results.append(check("後端啟動 + health", bool(health and health.get("ok")),
                             f"port {PORT} 可能被佔用，關咗舊視窗再試"))
        results.append(check(
            "版本係 1.37.1（唔係舊版 server 喺度回應）",
            bool(health and health.get("version") == "1.37.1"),
            f"port {PORT} 有舊版行緊，關咗舊視窗再試"))
        if health:
            print(f"      版本 {health.get('version')}")
            with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/", timeout=5) as r:
                html = r.read().decode("utf-8")
            results.append(check("登入頁 + 示範按鈕",
                                 "睇示範數據" in html and "快照管理" in html
                                 and "性能圖表" in html))
            results.append(check("副標題版本 1.37.1", "1.37.1" in html,
                                 "開緊舊版，關咗舊視窗再試"))
            # 1.36 教訓：script 必須喺所有 id 元素之後，唔係頂層
            # addEventListener 會爆，之後成段初始化唔執行
            script_pos = html.find("/static/app.js")
            last_id_pos = html.rfind('id="')
            results.append(check("app.js script 喺所有元素之後",
                                 0 < last_id_pos < script_pos,
                                 "script 太早載入，會令後段初始化死晒"))
            results.append(check("冇 inline style（CSP 會擋）",
                                 'style="' not in html))
            for asset in ("/static/app.js?v=1.37.1", "/static/style.css?v=1.37.1"):
                with urllib.request.urlopen(
                        f"http://127.0.0.1:{PORT}{asset}", timeout=5) as r:
                    body = r.read().decode("utf-8", "replace")
                    results.append(check(f"靜態檔案 {asset}", r.status == 200))
                    if "app.js" in asset:
                        # 1.31 曾誤刪呢段，demo-check 要捉得返
                        for marker in ('$("perfType").addEventListener',
                                       '$("perfEntity").addEventListener',
                                       '$("perfRange").addEventListener',
                                       '$("perfInterval").addEventListener',
                                       '$("perfRefreshBtn").addEventListener',
                                       "function startPerfTimer",
                                       "function stopPerfTimer",
                                       '"/api/session"'):
                            results.append(check(f"app.js 有 {marker}",
                                                 marker in body,
                                                 "app.js 唔完整，重新解壓"))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()

    if all(results):
        print("\n全部 PASS。可以 demo：雙擊 start-windows.bat（Windows）"
              "或行 ./start-mac-linux.sh，")
        print("入到登入頁先撳「睇示範數據」行一次，再連真 VRM。")
        return 0
    print("\n有 FAIL，修好先好 demo。")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
