#!/usr/bin/env python3
"""FusionCompute VRM 網頁控制台（1.22：requests Session 連線池版）。

依賴：requests（pip install requests）；其餘只用 Python 標準庫。
架構：瀏覽器 -> 本地後端（127.0.0.1）-> VRM API（https://<VRM>:7443）
咁做係因為瀏覽器直接 fetch VRM 會撞 CORS、自簽證書同 token 暴露問題。

安全要點：
- 預設只 bind 127.0.0.1，唔好隨便改做 0.0.0.0 對外開放。
- VRM token 只存喺後端記憶體，唔會俾返瀏覽器；密碼唔儲存、唔寫 log。
- 通用代理只准 GET /service/... 路徑（唯讀），唔會俾人亂打其他 URL。
- 寫入只准快照三個固定操作（建立 / 還原 / 刪除），路徑用 regex 白名單驗證，
  唔係通用寫入代理；還原同刪除喺前端要打 VM 名確認先會送出。
- VRM 用自簽證書，TLS 驗證預設唔開（登入頁可取消剔選改用 CA 驗證，
  或用環境變數 VRM_CA_FILE）。唔驗證即係內網有人冒充 VRM 可以截到
  登入 hash，只限可信內網使用。
- Host header 白名單（localhost/127.0.0.1）擋 DNS rebinding。
"""
import hashlib
import json
import os
import re
import secrets
import sys
import threading
import time
import urllib.parse
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import webbrowser

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

try:
    import requests
    import urllib3
    from requests.adapters import HTTPAdapter
except ImportError:
    print("缺少 requests module，請先行：pip install requests", file=sys.stderr)
    raise SystemExit(1)
urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

# 共用 Session：connection pooling + keep-alive，唔使每個 API call
# 重新 TCP/TLS handshake。headers 逐次傳，唔改 session.headers，
# 多執行緒共用都安全。
class _NoCookieSession(requests.Session):
    # VRM 認證係 header token，唔用 cookie。唔儲存/重播任何 cookie，
    # 避免一個 VRM/用戶嘅 cookie 漏去另一個（cookie 唔分 port）。
    def extract_cookies_to_jar(self, jar, request, response):
        pass


HTTP = _NoCookieSession()
HTTP.trust_env = False  # 唔好俾環境變數 proxy 截走去 VRM 嘅連線
_adapter = HTTPAdapter(pool_connections=4, pool_maxsize=32)
HTTP.mount("https://", _adapter)
HTTP.mount("http://", _adapter)

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from templates import INDEX_HTML  # noqa: E402

STATIC = {
    "/static/app.js": (ROOT / "static" / "app.js", "text/javascript; charset=utf-8"),
    "/static/style.css": (ROOT / "static" / "style.css", "text/css; charset=utf-8"),
}
HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "0"))  # 0 = 隨機 10000-20000
CA_FILE = os.environ.get("VRM_CA_FILE", "").strip()
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "") == "1"
SESSION_TTL = 30 * 60  # 秒；本地 session 上限。VRM token 有效期跟官方文件
# 6.1.2 係 600,000 ms（10 分鐘），登入回應 validity 欄位會再確認，見 login。
UPSTREAM_TIMEOUT = 20
MAX_UPSTREAM_BYTES = 10 * 1024 * 1024
MAX_REQUEST_BYTES = 64 * 1024

# sid -> session dict（只存記憶體，重啟即失效）
SESSIONS = {}


def validate_base_url(raw):
    """回傳 (base_url, error)。只准 https；http 只准 localhost（俾本地 mock 測試）。"""
    raw = (raw or "").strip().rstrip("/")
    if not raw:
        return None, "請輸入 VRM API 地址，例如 https://192.168.1.10:7443"
    parsed = urllib.parse.urlparse(raw)
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        return None, "VRM 地址唔好包含帳號、密碼、query 或 fragment"
    if not parsed.hostname:
        return None, "VRM 地址格式唔啱，例如 https://192.168.1.10:7443"
    try:
        _ = parsed.port
    except ValueError:
        return None, "VRM 地址 port 唔啱，例如 https://192.168.1.10:7443"
    if parsed.path not in ("", "/"):
        return None, "VRM 地址只入到 port 就得，唔好加路徑，例如 https://192.168.1.10:7443"
    if parsed.scheme == "http":
        if parsed.hostname not in ("localhost", "127.0.0.1", "::1"):
            return None, "為安全起見，非 localhost 嘅 VRM 必須用 https"
    elif parsed.scheme != "https":
        return None, "VRM 地址必須以 https:// 開頭"
    return raw, None


def validate_service_path(raw):
    """通用代理只准 /service/... 唯讀路徑。回傳 (path, error)。"""
    if not raw or not raw.startswith("/service/"):
        return None, "只准存取 /service/ 開頭嘅 VRM API 路徑"
    if "\\" in raw or "#" in raw or "//" in raw or ";" in raw:
        return None, "API 路徑格式唔啱"
    if any(ord(c) < 32 for c in raw):
        return None, "API 路徑格式唔啱"
    decoded = urllib.parse.unquote(raw)
    if any(ord(c) < 32 for c in decoded) or ";" in decoded:
        return None, "API 路徑格式唔啱"
    if "\\" in decoded or "//" in decoded.split("?", 1)[0]:
        return None, "API 路徑格式唔啱"
    parts = decoded.split("?", 1)[0].split("/")
    if ".." in parts:
        return None, "API 路徑唔可以包含 .."
    return raw, None


ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
SNAPSHOT_URI_RE = re.compile(
    r"^/service/sites/([A-Za-z0-9][A-Za-z0-9._-]{0,127})"
    r"/vms/([A-Za-z0-9][A-Za-z0-9._-]{0,127})"
    r"/snapshots/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")



def accept_header(api_version):
    """官方文件：Accept: application/json;version=<version>; charset=UTF-8"""
    if api_version:
        return f"application/json;version={api_version}; charset=UTF-8"
    return "application/json; charset=UTF-8"


def upstream_request(method, base_url, path, headers, verify_tls, data=None):
    """打去 VRM，回傳 (status, headers_dict, body_obj_or_text)。
    data 唔係 None 時以 JSON body 送出。
    唔跟 redirect（allow_redirects=False）：避免 X-Auth-Token 被帶去
    另一個主機；3xx 照回傳俾呼叫方顯示。"""
    headers = dict(headers)
    body_bytes = None
    if data is not None:
        body_bytes = json.dumps(data, ensure_ascii=False).encode("utf-8")
        headers.setdefault("Content-Type", "application/json;charset=UTF-8")
    verify = (CA_FILE or True) if verify_tls else False
    with HTTP.request(method, base_url + path, headers=headers,
                      data=body_bytes, timeout=UPSTREAM_TIMEOUT,
                      verify=verify, allow_redirects=False,
                      stream=True) as resp:
        status = resp.status_code
        resp_headers = {k.lower(): v for k, v in resp.headers.items()}
        # 總時限 60 秒：timeout 只係單次讀取唔活躍時限，慢速滴水
        # 回應唔可以無限期揸住 handler/scheduler thread。
        deadline = time.monotonic() + 60
        chunks, total = [], 0
        for chunk in resp.iter_content(chunk_size=65536):
            if time.monotonic() > deadline:
                raise ValueError("VRM 回應太慢（超過 60 秒），已中止")
            total += len(chunk)
            chunks.append(chunk)
            if total > MAX_UPSTREAM_BYTES:
                break
        raw = b"".join(chunks)
    if len(raw) > MAX_UPSTREAM_BYTES:
        raise ValueError("VRM 回應太大（超過 10MB），已中止")
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        return status, resp_headers, {}
    try:
        return status, resp_headers, json.loads(text)
    except json.JSONDecodeError:
        return status, resp_headers, {"raw": text[:2000]}


def upstream_error_message(body):
    if isinstance(body, dict):
        for key in ("errorDes", "errorDescription", "errorMsg", "message", "raw"):
            if body.get(key):
                code = body.get("errorCode") or body.get("error_code")
                prefix = f"[{code}] " if code else ""
                return prefix + str(body[key])
    return "VRM 回傳錯誤，但冇詳細訊息"


def body_error_code(body):
    """官方文件 2.1.3：錯誤 body 帶 errorCode / errorDes。
    部分接口 HTTP 200 都會帶非零 errorCode（例如登入密碼過期），要當錯誤。"""
    if isinstance(body, dict):
        code = body.get("errorCode")
        if code not in (None, 0, "0", ""):
            return str(code)
    return None


SENSITIVE_KEY_RE = re.compile(
    r"password|secret|token|privatekey|credential", re.I)


def scrub_sensitive(obj):
    """VM detail=2 回應帶 vncAcessInfo（含 VNC 密碼）同 osOptions.password，
    唔好俾佢哋去到瀏覽器 / 原始 JSON 分頁，後端先剷走。"""
    if isinstance(obj, dict):
        return {k: scrub_sensitive(v) for k, v in obj.items()
                if k != "vncAcessInfo"
                and not SENSITIVE_KEY_RE.search(str(k))}
    if isinstance(obj, list):
        return [scrub_sensitive(v) for v in obj]
    return obj




# ---------- 無人值守憑證（加密儲存，定時快照自動登入） ----------
# Windows：用 DPAPI（CryptProtectData）加密，綁定目前 Windows 用戶帳號，
# 其他用戶／其他機解唔開。非 Windows：隨機金鑰檔 credentials.key +
# HMAC-SHA256 串流加密（encrypt-then-MAC）；只防單一檔案外洩／隨手翻睇，
# 攞齊兩個檔嘅人解得開——要更強保護請用 Windows DPAPI 或唔好儲存。
import base64
import hmac as _hmac

LOGIN_PREFS_FILE = Path(os.environ.get(
    "LOGIN_PREFS_FILE", str(ROOT / "login-prefs.json")))
CREDENTIALS_FILE = Path(os.environ.get(
    "CREDENTIALS_FILE", str(ROOT / "credentials.enc.json")))
CREDENTIALS_KEY_FILE = Path(os.environ.get(
    "CREDENTIALS_KEY_FILE", str(ROOT / "credentials.key")))


def _dpapi(data, protect=True):
    """Windows DPAPI 加/解密；非 Windows 或失敗回 None。"""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class DATA_BLOB(ctypes.Structure):
            _fields_ = [("cbData", wintypes.DWORD),
                        ("pbData", ctypes.POINTER(ctypes.c_char))]

        buf = ctypes.create_string_buffer(data, len(data))
        blob_in = DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
        blob_out = DATA_BLOB()
        fn = (ctypes.windll.crypt32.CryptProtectData if protect
              else ctypes.windll.crypt32.CryptUnprotectData)
        if not fn(ctypes.byref(blob_in), None, None, None, None, 0,
                  ctypes.byref(blob_out)):
            return None
        out = ctypes.string_at(blob_out.pbData, blob_out.cbData)
        ctypes.windll.kernel32.LocalFree(blob_out.pbData)
        return out
    except Exception:
        return None


def _cred_key(create=True):
    """讀金鑰檔；損壞（長度唔啱）唔好靜默覆寫，否則舊憑證永遠解唔開。"""
    try:
        key = CREDENTIALS_KEY_FILE.read_bytes()
    except OSError:
        key = None
    if key is not None:
        if len(key) == 32:
            return key
        raise RuntimeError(
            "credentials.key 已損壞（長度唔啱），唔會覆寫；"
            "請刪除 credentials.enc.json 同 credentials.key 後重新儲存憑證")
    if not create:
        return None
    key = secrets.token_bytes(32)
    fd = os.open(CREDENTIALS_KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(key)
    return key


def _hmac_crypt(key, nonce, data):
    out = bytearray()
    counter = 0
    while len(out) < len(data):
        out += _hmac.new(key, nonce + counter.to_bytes(4, "big"),
                         hashlib.sha256).digest()
        counter += 1
    return bytes(a ^ b for a, b in zip(data, out))


def save_credentials(cred):
    """cred: dict（含 password）。加密寫入，永不明文落碟。"""
    plain = json.dumps(cred, ensure_ascii=False).encode("utf-8")
    blob = _dpapi(plain, protect=True)
    if blob is not None:
        payload = {"method": "dpapi",
                   "data": base64.b64encode(blob).decode()}
    else:
        key = _cred_key()
        nonce = secrets.token_bytes(16)
        cipher = _hmac_crypt(key, nonce, plain)
        mac = _hmac.new(key, b"mac" + nonce + cipher,
                        hashlib.sha256).digest()
        payload = {"method": "hmac",
                   "nonce": base64.b64encode(nonce).decode(),
                   "data": base64.b64encode(cipher).decode(),
                   "mac": base64.b64encode(mac).decode()}
    payload["baseUrl"] = cred["baseUrl"]      # 非敏感，俾介面顯示
    payload["username"] = cred["username"]
    payload["savedAt"] = time.time()
    tmp = CREDENTIALS_FILE.with_name(
        CREDENTIALS_FILE.name + f".tmp-{secrets.token_hex(4)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(json.dumps(payload, ensure_ascii=False))
    tmp.replace(CREDENTIALS_FILE)
    AUTH_COOLDOWN.pop((cred["baseUrl"], cred["username"]), None)
    try:
        os.chmod(CREDENTIALS_FILE, 0o600)
    except OSError:
        pass
    return payload["method"]


def load_credentials():
    try:
        payload = json.loads(CREDENTIALS_FILE.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"憑證檔讀唔到（{CREDENTIALS_FILE}）：{e}", flush=True)
        return None
    try:
        if payload.get("method") == "dpapi":
            plain = _dpapi(base64.b64decode(payload["data"]), protect=False)
            if plain is None:
                print("DPAPI 解密失敗（可能換咗 Windows 用戶），請重新儲存憑證",
                      flush=True)
                return None
        else:
            key = _cred_key(create=False)
            if key is None:
                print("憑證金鑰檔唔見咗，儲存嘅憑證解唔開，請重新儲存",
                      flush=True)
                return None
            nonce = base64.b64decode(payload["nonce"])
            cipher = base64.b64decode(payload["data"])
            mac = _hmac.new(key, b"mac" + nonce + cipher,
                            hashlib.sha256).digest()
            if not _hmac.compare_digest(
                    mac, base64.b64decode(payload["mac"])):
                print("憑證檔驗證失敗（可能俾人改過或金鑰唔啱），唔使用",
                      flush=True)
                return None
            plain = _hmac_crypt(key, nonce, cipher)
        cred = json.loads(plain.decode("utf-8"))
        return cred if isinstance(cred, dict) and cred.get("password") else None
    except Exception as e:
        print(f"讀取儲存憑證失敗：{e}", flush=True)
        return None


def credentials_status():
    try:
        payload = json.loads(CREDENTIALS_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {"saved": False}
    if load_credentials() is None:
        return {"saved": False, "broken": True,
                "baseUrl": payload.get("baseUrl", ""),
                "username": payload.get("username", "")}
    return {"saved": True, "method": payload.get("method", ""),
            "baseUrl": payload.get("baseUrl", ""),
            "username": payload.get("username", ""),
            "savedAt": payload.get("savedAt", 0),
            "authFailedAt": payload.get("authFailedAt", 0)}


def mark_credentials_auth_failed():
    """登入被拒後持久記低，重新儲存憑證之前唔再自動登入（防長期鎖帳號）。"""
    try:
        payload = json.loads(CREDENTIALS_FILE.read_text(encoding="utf-8"))
        payload["authFailedAt"] = time.time()
        tmp = CREDENTIALS_FILE.with_name(
            CREDENTIALS_FILE.name + f".tmp-{secrets.token_hex(4)}")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps(payload, ensure_ascii=False))
        tmp.replace(CREDENTIALS_FILE)
    except Exception:
        pass


def delete_credentials():
    for f in (CREDENTIALS_FILE, CREDENTIALS_KEY_FILE):
        try:
            f.unlink()
        except OSError:
            pass


def auto_login_session(base_url, username):
    """用儲存憑證自動登入，回傳 (session, 錯誤訊息, 可否重試)。

    可否重試只俾網絡類錯誤（VRM 重啟緊、暫時連唔到）；
    冇憑證／憑證唔一致／登入被拒（密碼可能已改）重試都冇用，
    而且連續登入失敗會鎖帳號，唔可以狂試。
    """
    cred = load_credentials()
    if not cred:
        return None, "未儲存無人值守憑證", False
    if cred.get("baseUrl") != base_url or cred.get("username") != username:
        return None, "儲存嘅憑證同排程嘅 VRM／用戶唔一致", False
    status_info = credentials_status()
    if status_info.get("authFailedAt"):
        return None, ("儲存嘅憑證之前登入被拒，已停止自動登入"
                      "（防鎖帳號）；請重新登入並剔「記住憑證」"), False
    headers = {"Accept": accept_header(cred.get("apiVersion", "8.1")),
               "X-Auth-User": cred["username"],
               "X-Auth-UserType": cred.get("userType", "2")}
    if cred.get("passwordMode") == "plain":
        headers["X-Auth-Key"] = cred["password"]
        headers["X-ENCRYPT-ALGORITHM"] = "1"
    else:
        headers["X-Auth-Key"] = hashlib.sha256(
            cred["password"].encode("utf-8")).hexdigest()
        headers["X-ENCRYPT-ALGORITHM"] = "0"
    try:
        status, resp_headers, resp_body = upstream_request(
            "POST", base_url, "/service/session", headers,
            cred.get("verifyTls", True))
    except (requests.exceptions.SSLError, UnicodeEncodeError) as e:
        return None, f"自動登入設定錯誤（證書／編碼），唔重試：{e}", False
    except OSError as e:
        # CA 檔路徑錯等本機設定問題，重試都唔會好
        return None, f"自動登入本機設定錯誤，唔重試：{e}", False
    except Exception as e:
        return None, f"自動登入連唔到 VRM：{e}", True
    token = resp_headers.get("x-auth-token")
    if status >= 300 or not token or body_error_code(resp_body):
        # 5xx/429 係 VRM 暫時問題（重啟緊/限流），可以隔陣重試；
        # 401/403 同 body errorCode 先係登入被拒，唔可以狂試鎖帳號。
        retryable = status == 429 or status >= 500
        if not retryable:
            mark_credentials_auth_failed()
        return None, ("自動登入失敗：" + upstream_error_message(resp_body)
                      + ("" if retryable else
                         "（密碼可能已更改，請重新登入並剔「記住憑證」）")), retryable
    return {"base_url": base_url, "username": username,
            "user_type": cred.get("userType", "2"),
            "api_version": cred.get("apiVersion", "8.1"),
            "verify_tls": cred.get("verifyTls", False),
            "token": token,
            "token_expires_at": time.time() + 600}, "", False


def upstream_logout(sess):
    try:
        _sched_call(sess, "DELETE", "/service/session")
    except Exception:
        pass


# ---------- 定時快照（schedule snapshot） ----------
# 排程存 schedules.json（同 server.py 同一資料夾，可用 SCHEDULES_FILE 改）。
# 執行靠登入緊嘅 session token（唔儲存密碼）：到鐘時要有用戶登入緊
# （token 10 分鐘有效，keepalive 會續）；冇登入會等 15 分鐘，過咗標記
# 「錯過」並排下一次，唔會補打一堆。後端要開住先會執行。
import datetime as _dt

SCHEDULES_FILE = Path(os.environ.get(
    "SCHEDULES_FILE", str(ROOT / "schedules.json")))
SCHED_LOCK = threading.Lock()
SCHED_GRACE = 15 * 60
# 自動登入失敗唔可以每 20 秒狂試：連續登入失敗會鎖接口帳號。
# 網絡類錯誤先重試，隔 5 分鐘一次、最多 3 次（喺 15 分鐘寬限期內）；
# 登入被拒（密碼已改等）即刻標記錯過，唔再試。
SCHED_AUTO_LOGIN_RETRY = 5 * 60
SCHED_AUTO_LOGIN_MAX = 3


def load_schedules():
    try:
        raw = SCHEDULES_FILE.read_text(encoding="utf-8")
    except OSError:
        return []
    try:
        data = json.loads(raw)
        if not isinstance(data, list):
            raise ValueError("schedules.json 唔係清單")
        valid = []
        for x in data:
            if not isinstance(x, dict):
                continue
            if (not all(x.get(k) for k in
                        ("id", "name", "siteId", "freq", "time",
                         "baseUrl", "username"))
                    or not isinstance(x.get("vms"), list)
                    or x.get("freq") not in ("hourly", "daily", "weekly")
                    or not ID_RE.match(str(x.get("siteId", "")))
                    or validate_base_url(str(x.get("baseUrl", "")))[1]
                    or not all(isinstance(v, dict)
                               and ID_RE.match(str(v.get("id", "")))
                               for v in x.get("vms") or [])
                    or not (0 <= int(x.get("keep") or 0) <= 100)):
                # 爛記錄停用隔離，唔好令 tick 永遠重試/操作拋例外
                x["enabled"] = False
                x["lastStatus"] = "error"
                x["lastMessage"] = "排程資料唔完整，已自動停用，請刪除重建"
                print(f"排程資料唔完整，已停用：{x.get('name') or x.get('id')}",
                      flush=True)
            valid.append(x)
        return valid
    except Exception as e:
        # 爛檔唔好靜默當冇排程再俾下一次 save 覆蓋晒：先備份原檔。
        backup = SCHEDULES_FILE.with_name(
            f"schedules.corrupt-{int(time.time())}.json")
        try:
            SCHEDULES_FILE.replace(backup)
            print(f"schedules.json 損壞（{e}），已備份做 {backup.name}",
                  flush=True)
        except OSError:
            print(f"schedules.json 損壞（{e}），備份失敗", flush=True)
        return []


def save_schedules(items):
    tmp = SCHEDULES_FILE.with_name(
        SCHEDULES_FILE.name + f".tmp-{secrets.token_hex(4)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(json.dumps(items, ensure_ascii=False, indent=1))
    tmp.replace(SCHEDULES_FILE)


def next_run_ts(freq, hhmm, weekday, after=None):
    """下一次執行時間（本地時間，epoch 秒）。hourly 用 hhmm 嘅分鐘。"""
    now = _dt.datetime.fromtimestamp(after or time.time())
    hh, mm = (int(x) for x in hhmm.split(":"))
    if freq == "hourly":
        cand = now.replace(minute=mm, second=0, microsecond=0)
        if cand <= now:
            cand += _dt.timedelta(hours=1)
        return cand.timestamp()
    cand = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    if freq == "daily":
        if cand <= now:
            cand += _dt.timedelta(days=1)
        return cand.timestamp()
    # weekly：weekday 0=星期一 … 6=星期日
    delta = (int(weekday) - now.weekday()) % 7
    cand += _dt.timedelta(days=delta)
    if cand <= now:
        cand += _dt.timedelta(days=7)
    return cand.timestamp()


def _sched_call(sess, method, path, data=None):
    headers = {"Accept": accept_header(sess["api_version"]),
               "X-Auth-Token": sess["token"]}
    return upstream_request(method, sess["base_url"], path, headers,
                            sess["verify_tls"], data=data)


def execute_schedule(sched, sess):
    """為排程入面每部 VM 建立快照，再按 keep 清理舊嘅排程快照。"""
    stamp = _dt.datetime.now().strftime("%Y%m%d-%H%M")
    marker = f"[fc-schedule:{sched['id']}]"
    results = []
    failures = []
    for vm in sched["vms"]:
        name = f"{sched['name']}-{stamp}"[:256]
        payload = {"name": name, "type": "normal",
                   "description": f"定時快照 {marker}",
                   "needMemoryShot": sched["snapshotType"] == "memory",
                   "isConsistent": sched["snapshotType"] == "consistency"}
        path = (f"/service/sites/{sched['siteId']}/vms/{vm['id']}/snapshots")
        try:
            status, _, body = _sched_call(sess, "POST", path, payload)
            if status >= 300 or body_error_code(body):
                failures.append(vm["name"])
                results.append(f"{vm['name']}：失敗 "
                               f"{upstream_error_message(body)}")
            else:
                results.append(f"{vm['name']}：已建立 {name}")
        except Exception as e:
            failures.append(vm["name"])
            results.append(f"{vm['name']}：失敗 {e}")
    keep = int(sched.get("keep") or 0)
    if keep > 0:
        try:
            pruned, prune_failed = _prune_schedule_snapshots(
                sched, sess, marker, keep)
            results += pruned
            if prune_failed:
                failures.append("清理")
        except Exception as e:
            failures.append("清理")
            results.append(f"清理舊快照失敗：{e}")
    return not failures, "；".join(results)


def _prune_schedule_snapshots(sched, sess, marker, keep):
    """只刪描述帶本排程 marker、type=normal 嘅快照，每部 VM 保留 keep 個。

    分頁要按 URI 去重兼「冇新增就停」：如果 VRM 唔理 offset 重複俾
    同一頁，唔去重會將本應保留嘅快照都刪埋。刪除前驗證 URI 格式
    同 site/VM 一致，唔信回傳嘅任意路徑。
    回傳 (訊息清單, 有冇失敗)。
    """
    all_snaps = []
    seen_uris = set()
    offset = 0
    while offset < 10000:
        path = (f"/service/sites/{sched['siteId']}"
                f"/action/batchquerysnapshot?limit=200&offset={offset}")
        status, _, body = _sched_call(sess, "GET", path)
        if status >= 300 or not isinstance(body, dict):
            raise RuntimeError(upstream_error_message(body))
        page = body.get("vmSnapshots") or body.get("vmSnapShots") or []
        if not page:
            break
        added = 0
        for snap in page:
            uri = snap.get("uri") if isinstance(snap, dict) else None
            if uri and uri not in seen_uris:
                seen_uris.add(uri)
                all_snaps.append(snap)
                added += 1
        if not added:
            break  # VRM 重複俾同一頁，再攞都係重複
        offset += len(page)
        if len(page) < 200:
            break
    out = []
    failed = False
    for vm in sched["vms"]:
        mine = []
        for snap in all_snaps:
            if (str(snap.get("vmUrn", "")).split(":")[-1] != vm["id"]
                    or marker not in str(snap.get("description", ""))
                    or str(snap.get("type", "normal")).lower() != "normal"
                    or not snap.get("uri")):
                continue
            m = SNAPSHOT_URI_RE.match(str(snap["uri"]))
            if not m or m.group(1) != sched["siteId"] or m.group(2) != vm["id"]:
                out.append(f"{vm['name']}：快照 {snap.get('name')} URI "
                           "唔符合預期格式，已跳過唔刪")
                failed = True
                continue
            mine.append(snap)
        if any(str(x.get("status", "ready")).lower() == "creating"
               for x in mine):
            out.append(f"{vm['name']}：有排程快照仲建立緊，今次跳過清理")
            continue
        mine = [x for x in mine
                if str(x.get("status", "ready")).lower() == "ready"]
        mine.sort(key=lambda x: str(x.get("createTime", "")), reverse=True)
        for old in mine[keep:]:
            status, _, body = _sched_call(sess, "DELETE", old["uri"])
            if status >= 300 or body_error_code(body):
                failed = True
                out.append(f"{vm['name']}：刪舊快照 {old.get('name')} 失敗 "
                           f"{upstream_error_message(body)}")
            else:
                out.append(f"{vm['name']}：已刪舊快照 {old.get('name')}"
                           f"（保留最新 {keep} 個）")
    return out, failed


def _find_session(base_url, username):
    now = time.time()
    for sess in list(SESSIONS.values()):
        if (sess["base_url"] == base_url and sess["username"] == username
                and sess.get("token_expires_at", 0) > now + 120):
            return sess
    return None


def _mark_schedule_missed(sched, message):
    sched["lastStatus"] = "missed"
    sched["lastMessage"] = message
    sched["lastRun"] = time.time()
    sched["nextRun"] = next_run_ts(
        sched["freq"], sched["time"], sched.get("weekday", 0))
    sched["autoLoginAttempts"] = 0
    sched["autoLoginLastAttempt"] = 0
    sched["autoLoginError"] = ""


SCHED_RUNNING = set()          # 執行緊嘅排程 id，防重入
AUTH_COOLDOWN = {}             # (baseUrl, username) -> 冷卻到期時間
LOGIN_FAILS = {}               # (baseUrl, username) -> (失敗次數, 下次可試時間)
AUTH_COOLDOWN_SECONDS = 60 * 60


def _update_schedule(sched_id, mutate):
    with SCHED_LOCK:
        items = load_schedules()
        sched = next((x for x in items if x.get("id") == sched_id), None)
        if sched is None:
            return None
        mutate(sched)
        save_schedules(items)
        return sched


def scheduler_tick():
    """檢查一次到期排程（scheduler_loop 每 20 秒叫一次）。

    鎖內只讀寫狀態；網絡執行喺鎖外做，唔阻塞排程 API。
    每個排程獨立 try/except，一條爛資料唔卡死其他排程。
    """
    with SCHED_LOCK:
        items = load_schedules()
        due_ids = []
        changed = False
        now = time.time()
        for sched in items:
            try:
                if not sched.get("enabled") or sched.get("id") in SCHED_RUNNING:
                    continue
                due = float(sched.get("nextRun") or 0)
                if due > now:
                    continue
                if now - due > SCHED_GRACE:
                    detail = sched.get("autoLoginError") or ""
                    _mark_schedule_missed(
                        sched, "已過期超過 15 分鐘，唔補打，已錯過"
                        + (f"；{detail}" if detail else ""))
                    print(f"排程 {sched.get('name')} 已過期，標記錯過，唔補打",
                          flush=True)
                    changed = True
                    continue
                due_ids.append(sched["id"])
                SCHED_RUNNING.add(sched["id"])
            except Exception as e:
                print(f"排程檢查出錯（跳過一條）：{e}", flush=True)
        if changed:
            save_schedules(items)
    for sched_id in due_ids:
        try:
            _run_due_schedule(sched_id)
        except Exception as e:
            print(f"排程執行出錯：{e}", flush=True)
        finally:
            with SCHED_LOCK:
                SCHED_RUNNING.discard(sched_id)


def _run_due_schedule(sched_id):
    with SCHED_LOCK:
        items = load_schedules()
        sched = next((x for x in items if x.get("id") == sched_id), None)
        if sched is None or not sched.get("enabled"):
            return
        sched = dict(sched)
    if time.time() - float(sched.get("nextRun") or 0) > SCHED_GRACE:
        _update_schedule(sched_id, lambda x: _mark_schedule_missed(
            x, "排隊等執行期間已過期超過 15 分鐘，唔補打，已錯過"))
        return
    sess = _find_session(sched["baseUrl"], sched["username"])
    auto_sess = None
    if sess is None:
        now = time.time()
        cooldown_until = AUTH_COOLDOWN.get(
            (sched["baseUrl"], sched["username"]), 0)
        if cooldown_until > now:
            _update_schedule(sched_id, lambda x: _mark_schedule_missed(
                x, "到鐘時未能登入，已錯過；同一帳號早前自動登入被拒，"
                   "冷卻中唔再試（防鎖帳號），請檢查密碼後重新儲存憑證"))
            return
        attempts = int(sched.get("autoLoginAttempts") or 0)
        last_attempt = float(sched.get("autoLoginLastAttempt") or 0)
        if attempts >= SCHED_AUTO_LOGIN_MAX:
            return  # 等寬限期過，tick 會標記錯過
        if attempts and now - last_attempt < SCHED_AUTO_LOGIN_RETRY:
            return  # 未夠 5 分鐘，唔好狂試登入
        # 先落碟記低今次嘗試：server 重啟都唔會重置計數狂試。
        _update_schedule(sched_id, lambda x: x.update(
            autoLoginAttempts=attempts + 1, autoLoginLastAttempt=now))
        auto_sess, auto_err, retryable = auto_login_session(
            sched["baseUrl"], sched["username"])
        sess = auto_sess
        if sess is None:
            print(f"排程 {sched.get('name')} 未能執行：{auto_err}",
                  flush=True)
            if not retryable:
                # 全域冷卻：其他排程唔好逐個再試登入失敗鎖帳號
                AUTH_COOLDOWN[(sched["baseUrl"], sched["username"])] = (
                    time.time() + AUTH_COOLDOWN_SECONDS)
                _update_schedule(sched_id, lambda x: _mark_schedule_missed(
                    x, "到鐘時未能登入，已錯過；" + auto_err))
            else:
                _update_schedule(
                    sched_id, lambda x: x.update(autoLoginError=auto_err))
            return
    print(f"定時快照執行：{sched.get('name')}", flush=True)
    ok, message = execute_schedule(sched, sess)
    if auto_sess is not None:
        upstream_logout(auto_sess)
        message += "（無人值守自動登入執行）"

    def finish(x):
        x["lastStatus"] = "ok" if ok else "error"
        x["lastMessage"] = message
        x["lastRun"] = time.time()
        x["runCount"] = int(x.get("runCount") or 0) + 1
        x["nextRun"] = next_run_ts(x["freq"], x["time"],
                                   x.get("weekday", 0))
        x["autoLoginAttempts"] = 0
        x["autoLoginLastAttempt"] = 0
        x["autoLoginError"] = ""
    _update_schedule(sched_id, finish)


_SCHED_LOCK_FD = None


def acquire_scheduler_lock():
    """跨程序鎖：兩個 server 同時行，唔可以兩個都執行排程。"""
    global _SCHED_LOCK_FD
    lock_path = SCHEDULES_FILE.with_name("schedules.lock")
    try:
        fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError:
        return True
    try:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return False
    _SCHED_LOCK_FD = fd
    return True


def scheduler_loop():
    while True:
        time.sleep(20)
        try:
            scheduler_tick()
        except Exception as e:
            # 排程迴圈唔可以死；下輪再試。印低錯誤方便跟進（唔含密碼/token）
            print(f"定時快照排程檢查出錯：{e}", flush=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "FusionComputeVRMWeb/1.22"
    timeout = 30

    def host_allowed(self):
        # DNS rebinding 防禦：Host 唔係本機名就拒絕，惡意網站將域名
        # rebind 去 127.0.0.1 都入唔到（Origin/Host 都係攻擊者控制）。
        host = (self.headers.get("Host") or "").strip().lower()
        name = host.rsplit(":", 1)[0].strip("[]") if ":" in host else host
        return name in ("localhost", "127.0.0.1", "::1")

    # 只印 method + path（唔印 query / headers / body），避免洩漏資料
    def log_message(self, fmt, *args):
        path = urllib.parse.urlparse(self.path).path
        print(f"{self.command} {path}", flush=True)

    def send_json(self, status, obj, extra_headers=None):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass  # 瀏覽器已斷開，唔好噴 traceback

    def read_json_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        if length <= 0 or length > MAX_REQUEST_BYTES:
            return None
        raw = self.rfile.read(length)
        try:
            obj = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
        return obj if isinstance(obj, dict) else None

    def check_same_origin(self):
        """POST 要同源（有 Origin 就驗）兼帶自訂 header，擋 CSRF。"""
        if self.headers.get("X-Requested-With") != "fc-vrm-web":
            return False
        origin = self.headers.get("Origin")
        if origin:
            host = self.headers.get("Host", "")
            if urllib.parse.urlparse(origin).netloc != host:
                return False
        return True

    def get_session(self):
        jar = cookies.SimpleCookie(self.headers.get("Cookie", ""))
        morsel = jar.get("fc_session")
        if not morsel:
            return None, None
        sid = morsel.value
        sess = SESSIONS.get(sid)
        if not sess:
            return None, None
        if (time.time() > sess["expires_at"]
                or time.time() - sess.get("created_at", 0) > 8 * 3600):
            SESSIONS.pop(sid, None)
            return None, None
        sess["expires_at"] = time.time() + SESSION_TTL  # 滑動續期
        return sid, sess

    def session_cookie(self, sid, max_age):
        parts = [f"fc_session={sid}", "Path=/", "HttpOnly", "SameSite=Strict",
                 f"Max-Age={max_age}"]
        if COOKIE_SECURE:
            parts.append("Secure")
        return "; ".join(parts)

    # ---------- GET ----------
    def do_GET(self):
        if not self.host_allowed():
            return self.send_json(403, {"error": "Host 唔啱，已拒絕"})
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/" or path in STATIC:
            if path == "/":
                data = INDEX_HTML.encode("utf-8")
                content_type = "text/html; charset=utf-8"
            else:
                file_path, content_type = STATIC[path]
                try:
                    data = file_path.read_bytes()
                except OSError:
                    return self.send_json(500, {"error": "靜態檔案唔見咗，請確認 static/ 資料夾完整"})
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy",
                             "default-src 'self'; script-src 'self'; style-src 'self'; "
                             "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'")
            self.end_headers()
            if self.command != "HEAD":
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass
            return

        if path == "/favicon.ico":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if path == "/api/login-prefs":
            try:
                prefs = json.loads(LOGIN_PREFS_FILE.read_text(encoding="utf-8"))
                if not isinstance(prefs, dict):
                    prefs = {}
            except Exception:
                prefs = {}
            return self.send_json(200, {k: prefs.get(k, "") for k in
                ("baseUrl", "username", "userType", "apiVersion",
                 "skipTlsVerify")})

        if path == "/api/health":
            return self.send_json(200, {"ok": True, "app": "fusioncompute-vrm-web", "version": "1.22"})

        if path == "/api/session":
            sid, sess = self.get_session()
            if not sess:
                return self.send_json(200, {"authenticated": False})
            return self.send_json(200, {
                "authenticated": True,
                "baseUrl": sess["base_url"],
                "username": sess["username"],
                "userType": sess["user_type"],
                "apiVersion": sess["api_version"],
                "tokenSecondsLeft": max(
                    0, int(sess.get("token_expires_at", 0) - time.time())),
            }, {"Set-Cookie": self.session_cookie(sid, SESSION_TTL)})

        if path == "/api/credentials":
            sid, sess = self.get_session()
            if not sess:
                return self.send_json(401, {"error": "未登入或 session 已過期，請重新登入"})
            status = credentials_status()
            if status.get("saved") and (
                    status.get("baseUrl") != sess["base_url"]
                    or status.get("username") != sess["username"]):
                return self.send_json(200, {"saved": False,
                                            "otherAccount": True})
            return self.send_json(200, status)

        if path == "/api/schedules":
            sid, sess = self.get_session()
            if not sess:
                return self.send_json(401, {"error": "未登入或 session 已過期，請重新登入"})
            with SCHED_LOCK:
                items = [x for x in load_schedules()
                         if x.get("baseUrl") == sess["base_url"]
                         and x.get("username") == sess["username"]]
            return self.send_json(200, {"schedules": items})

        if path == "/api/vrm":
            sid, sess = self.get_session()
            if not sess:
                return self.send_json(401, {"error": "未登入或 session 已過期，請重新登入"})
            qs = urllib.parse.parse_qs(parsed.query)
            service_path, err = validate_service_path((qs.get("path") or [""])[0])
            if err:
                return self.send_json(400, {"error": err})
            headers = {"Accept": accept_header(sess["api_version"]),
                       "X-Auth-Token": sess["token"]}
            try:
                status, _, body = upstream_request(
                    "GET", sess["base_url"], service_path, headers, sess["verify_tls"])
            except Exception as e:  # 網絡 / TLS / timeout
                return self.send_json(502, {"error": f"連唔到 VRM：{e}"})
            cookie = {"Set-Cookie": self.session_cookie(sid, SESSION_TTL)}
            if status >= 300 or body_error_code(body):
                # errorCode 10000002 = 未登入/登入逾時（7.1），統一回 401
                # 俾前端觸發重新登入流程。
                out_status = status if status >= 300 else (
                    401 if body_error_code(body) == "10000002" else 400)
                return self.send_json(out_status, {
                    "error": upstream_error_message(body), "upstream": body}, cookie)
            return self.send_json(200, scrub_sensitive(body), cookie)

        return self.send_json(404, {"error": "Not found"})

    do_HEAD = do_GET

    def _method_not_allowed(self):
        return self.send_json(405, {"error": "Method not allowed"})

    do_PUT = _method_not_allowed
    do_DELETE = _method_not_allowed
    do_PATCH = _method_not_allowed
    do_OPTIONS = _method_not_allowed

    # ---------- 快照寫入（白名單，唔係通用代理） ----------
    def handle_snapshot(self, path):
        _, sess = self.get_session()
        if not sess:
            return self.send_json(401, {"error": "未登入或 session 已過期，請重新登入"})
        body = self.read_json_body()
        if body is None:
            return self.send_json(400, {"error": "請求格式唔啱"})
        headers = {"Accept": accept_header(sess["api_version"]),
                   "X-Auth-Token": sess["token"]}

        def call(method, upath, data=None):
            return upstream_request(method, sess["base_url"], upath,
                                    headers, sess["verify_tls"], data=data)

        def fail(status, label, resp_body, endpoint):
            return self.send_json(status if 300 <= status < 600 else 502, {
                "error": f"{label}失敗：" + upstream_error_message(resp_body),
                "upstream": resp_body, "endpointUsed": endpoint})

        def succeed(action, resp_body, endpoint):
            # 部分 FC 接口 HTTP 200 但 body 帶 errorCode，當失敗處理
            if isinstance(resp_body, dict):
                code = resp_body.get("errorCode")
                if code not in (None, 0, "0", ""):
                    return fail(502, action, resp_body, endpoint)
            return self.send_json(200, {"ok": True, "action": action,
                                        "endpointUsed": endpoint,
                                        "upstream": resp_body})

        try:
            if path == "/api/snapshot/create":
                if not all(isinstance(body.get(k, ""), str) for k in
                           ("siteId", "vmId", "name", "description", "snapshotType")):
                    return self.send_json(400, {"error": "請求格式唔啱"})
                site_id = body.get("siteId", "").strip()
                vm_id = body.get("vmId", "").strip()
                name = body.get("name", "").strip()
                description = body.get("description", "").strip()
                snap_type = body.get("snapshotType", "normal").strip()
                if not ID_RE.match(site_id) or not ID_RE.match(vm_id):
                    return self.send_json(400, {"error": "站點或 VM ID 格式唔啱"})
                if not name or len(name) > 256 or any(ord(c) < 32 for c in name):
                    return self.send_json(400, {"error": "快照名稱要 1–256 字，唔可以有控制字元"})
                if len(description) > 1024:
                    return self.send_json(400, {"error": "描述最多 1024 字"})
                if snap_type not in ("normal", "memory", "consistency"):
                    return self.send_json(400, {"error": "快照類型唔啱"})
                # 官方 8.9 文件欄位：needMemoryShot / isConsistent / type
                payload = {"name": name, "type": "normal",
                           "needMemoryShot": snap_type == "memory",
                           "isConsistent": snap_type == "consistency"}
                if description:
                    payload["description"] = description
                upath = f"/service/sites/{site_id}/vms/{vm_id}/snapshots"
                status, _, resp_body = call("POST", upath, payload)
                if status >= 300:
                    return fail(status, "建立快照", resp_body, f"POST {upath}")
                return succeed("建立快照", resp_body, f"POST {upath}")

            # restore / delete 共用 snapshotUri 白名單驗證
            if not isinstance(body.get("snapshotUri", ""), str):
                return self.send_json(400, {"error": "請求格式唔啱"})
            uri = body.get("snapshotUri", "").strip()
            if not SNAPSHOT_URI_RE.match(uri):
                return self.send_json(400, {"error":
                    "快照 URI 格式唔啱，應該係 /service/sites/{site}/vms/{vm}/snapshots/{id}"})

            if path == "/api/snapshot/delete":
                status, _, resp_body = call("DELETE", uri)
                if status >= 300:
                    return fail(status, "刪除快照", resp_body, f"DELETE {uri}")
                return succeed("刪除快照", resp_body, f"DELETE {uri}")

            if path == "/api/snapshot/restore":
                # 官方 8.9 文件 3.4.34：POST {snapshot_uri}/action/resumevm，
                # 明講 No request body，唔好送 {}。
                status, _, resp_body = call("POST", uri + "/action/resumevm")
                if status >= 300:
                    return fail(status, "還原快照", resp_body,
                                f"POST {uri}/action/resumevm")
                return succeed("還原快照", resp_body,
                               f"POST {uri}/action/resumevm")
        except Exception as e:  # 網絡 / TLS / timeout
            return self.send_json(502, {"error": f"連唔到 VRM：{e}"})
        return self.send_json(404, {"error": "Not found"})


    # ---------- 性能歷史（官方 monitors 接口，白名單） ----------
    def handle_perf_history(self):
        _, sess = self.get_session()
        if not sess:
            return self.send_json(401, {"error": "未登入或 session 已過期，請重新登入"})
        body = self.read_json_body()
        if body is None:
            return self.send_json(400, {"error": "請求格式唔啱"})
        site_id = body.get("siteId", "")
        urn = body.get("urn", "")
        metric_ids = body.get("metricIds", [])
        start_time = body.get("startTime")
        _et = body.get("endTime")
        if (isinstance(start_time, bool) or isinstance(_et, bool)
                or not isinstance(start_time, (int, float))
                or not isinstance(_et, (int, float))
                or _et <= start_time or _et - start_time > 31 * 86400):
            return self.send_json(400, {"error": "性能時間範圍唔啱（最多 31 日）"})
        end_time = body.get("endTime")
        interval = body.get("interval")
        if not isinstance(site_id, str) or not ID_RE.match(site_id):
            return self.send_json(400, {"error": "站點 ID 格式唔啱"})
        if not isinstance(urn, str) or not re.match(
                r"^urn:sites:[A-Za-z0-9._-]+:(hosts|vms):[A-Za-z0-9._-]+$", urn):
            return self.send_json(400, {"error": "對象 URN 格式唔啱"})
        if (not isinstance(metric_ids, list) or not metric_ids
                or len(metric_ids) > 12
                or not all(isinstance(m, str)
                           and re.match(r"^[a-z0-9_]+$", m)
                           for m in metric_ids)):
            return self.send_json(400, {"error": "metricIds 格式唔啱"})
        if not all(isinstance(v, int) and v > 0
                   for v in (start_time, end_time, interval)):
            return self.send_json(400, {"error": "時間參數唔啱"})
        if interval not in (60, 300, 1800, 3600, 86400):
            return self.send_json(400, {"error": "時間粒度唔啱"})
        # 官方文件 6.3.2：POST /service/sites/{site}/monitors/objectmetric-curvedata
        # body 係陣列，每個 metric 一項，時間係秒字串。
        # 文件只出現過 cpu_usage / mem_usage 兩個 metricId；網絡/磁碟係候選名，
        # 分開第二個請求打，候選名唔啱都唔會拖冧 CPU/記憶體曲線。
        headers = {"Accept": accept_header(sess["api_version"]),
                   "X-Auth-Token": sess["token"]}
        upath = f"/service/sites/{site_id}/monitors/objectmetric-curvedata"

        def query(ids):
            payload = [{
                "urn": urn, "metricId": m,
                "startTime": str(start_time), "endTime": str(end_time),
                "interval": str(interval), "statisticMethod": "average",
            } for m in ids]
            return upstream_request("POST", sess["base_url"], upath, headers,
                                    sess["verify_tls"], data=payload)

        documented = [m for m in metric_ids if m in ("cpu_usage", "mem_usage")]
        guessed = [m for m in metric_ids if m not in ("cpu_usage", "mem_usage")]
        items = []
        warnings = []
        try:
            for ids, required in ((documented, True), (guessed, False)):
                if not ids:
                    continue
                status, _, resp_body = query(ids)
                if status >= 300 or body_error_code(resp_body):
                    if required:
                        return self.send_json(
                            status if 300 <= status < 600 else 502,
                            {"error": "查詢性能歷史失敗："
                             + upstream_error_message(resp_body),
                             "upstream": resp_body,
                             "endpointUsed": f"POST {upath}"})
                    warnings.append(
                        "網絡/磁碟 metricId 查詢失敗（候選名可能唔啱）："
                        + upstream_error_message(resp_body))
                    continue
                if isinstance(resp_body, dict) and isinstance(
                        resp_body.get("items"), list):
                    items.extend(resp_body["items"])
        except Exception as e:
            return self.send_json(502, {"error": f"連唔到 VRM：{e}"})
        return self.send_json(200, {"ok": True,
                                    "endpointUsed": f"POST {upath}",
                                    "warnings": warnings,
                                    "upstream": {"items": items}})


    # ---------- 定時快照排程 ----------
    def handle_schedules(self, path):
        _, sess = self.get_session()
        if not sess:
            return self.send_json(401, {"error": "未登入或 session 已過期，請重新登入"})
        body = self.read_json_body()
        if body is None:
            return self.send_json(400, {"error": "請求格式唔啱"})
        if path == "/api/schedules/action":
            return self._schedule_action(sess, body)
        # 建立排程
        name = str(body.get("name", "")).strip()
        site_id = str(body.get("siteId", ""))
        vms = body.get("vms") or []
        freq = body.get("freq")
        hhmm = str(body.get("time", ""))
        weekday = body.get("weekday", 0)
        snap_type = body.get("snapshotType", "normal")
        keep = body.get("keep", 0)
        if not name or len(name) > 100 or any(ord(c) < 32 for c in name):
            return self.send_json(400, {"error": "排程名要 1–100 字"})
        if not ID_RE.match(site_id):
            return self.send_json(400, {"error": "站點 ID 格式唔啱"})
        if (not isinstance(vms, list) or not vms or len(vms) > 50
                or not all(isinstance(v, dict)
                           and ID_RE.match(str(v.get("id", "")))
                           and isinstance(v.get("name"), str) for v in vms)):
            return self.send_json(400, {"error": "請至少揀一部 VM（最多 50 部）"})
        if freq not in ("hourly", "daily", "weekly"):
            return self.send_json(400, {"error": "頻率唔啱"})
        if not re.match(r"^([01]\d|2[0-3]):[0-5]\d$", hhmm):
            return self.send_json(400, {"error": "時間格式要 HH:MM"})
        if (not isinstance(weekday, int) or isinstance(weekday, bool)
                or not 0 <= weekday <= 6):
            return self.send_json(400, {"error": "星期幾唔啱"})
        if snap_type not in ("normal", "memory", "consistency"):
            return self.send_json(400, {"error": "快照類型唔啱"})
        if (not isinstance(keep, int) or isinstance(keep, bool)
                or not 0 <= keep <= 32):
            return self.send_json(400, {"error": "保留數量要 0–32（0 = 唔自動刪）"})
        sched = {
            "id": secrets.token_hex(8), "name": name, "siteId": site_id,
            "vms": list({str(v["id"]): {"id": str(v["id"]),
                                        "name": v["name"][:128]}
                         for v in vms}.values()),
            "freq": freq, "time": hhmm, "weekday": weekday,
            "snapshotType": snap_type, "keep": keep, "enabled": True,
            "baseUrl": sess["base_url"], "username": sess["username"],
            "createdAt": time.time(), "lastRun": 0, "lastStatus": "",
            "lastMessage": "", "runCount": 0,
            "nextRun": next_run_ts(freq, hhmm, weekday),
        }
        with SCHED_LOCK:
            items = load_schedules()
            items.append(sched)
            save_schedules(items)
        return self.send_json(200, {"ok": True, "schedule": sched})

    def _schedule_action(self, sess, body):
        action = body.get("action")
        sched_id = str(body.get("id", ""))
        with SCHED_LOCK:
            items = load_schedules()
            sched = next((x for x in items if x.get("id") == sched_id
                          and x.get("baseUrl") == sess["base_url"]
                          and x.get("username") == sess["username"]), None)
            if sched is None:
                return self.send_json(404, {"error": "搵唔到呢個排程"})
            if action in ("delete", "disable") and sched_id in SCHED_RUNNING:
                return self.send_json(409, {
                    "error": "呢個排程執行緊，等佢完成先再刪除／停用"})
            if action == "delete":
                items.remove(sched)
                save_schedules(items)
                return self.send_json(200, {"ok": True})
            if action in ("enable", "disable"):
                sched["enabled"] = action == "enable"
                if sched["enabled"]:
                    sched["nextRun"] = next_run_ts(
                        sched["freq"], sched["time"], sched.get("weekday", 0))
                    sched["autoLoginAttempts"] = 0
                    sched["autoLoginLastAttempt"] = 0
                    sched["autoLoginError"] = ""
                save_schedules(items)
                return self.send_json(200, {"ok": True, "schedule": sched})
            if action == "run":
                if sched_id in SCHED_RUNNING:
                    return self.send_json(409, {
                        "error": "呢個排程執行緊，等佢完成先再試"})
                SCHED_RUNNING.add(sched_id)
                run_sched = dict(sched)
        if action == "run":
            try:
                ok, message = execute_schedule(run_sched, sess)
            finally:
                with SCHED_LOCK:
                    SCHED_RUNNING.discard(sched_id)
            def finish(x):
                x["lastStatus"] = "ok" if ok else "error"
                x["lastMessage"] = message
                x["lastRun"] = time.time()
                x["runCount"] = int(x.get("runCount") or 0) + 1
            updated = _update_schedule(sched_id, finish)
            return self.send_json(200, {"ok": ok, "message": message,
                                        "schedule": updated or run_sched})
        return self.send_json(400, {"error": "動作唔啱"})

    # ---------- POST ----------
    def do_POST(self):
        if not self.host_allowed():
            return self.send_json(403, {"error": "Host 唔啱，已拒絕"})
        path = urllib.parse.urlparse(self.path).path
        if path not in ("/api/login", "/api/logout",
                        "/api/snapshot/create", "/api/snapshot/restore",
                        "/api/snapshot/delete", "/api/perf/history",
                        "/api/schedules", "/api/schedules/action",
                        "/api/credentials/delete", "/api/login-prefs"):
            return self.send_json(404, {"error": "Not found"})
        if not self.check_same_origin():
            return self.send_json(403, {"error": "請求來源唔啱，已拒絕"})
        if path.startswith("/api/snapshot/"):
            return self.handle_snapshot(path)
        if path == "/api/perf/history":
            return self.handle_perf_history()
        if path in ("/api/schedules", "/api/schedules/action"):
            return self.handle_schedules(path)
        if path == "/api/login-prefs":
            body = self.read_json_body()
            if body is None:
                return self.send_json(400, {"error": "請求格式唔啱"})
            prefs = {k: str(body.get(k, ""))[:300] for k in
                     ("baseUrl", "username", "userType", "apiVersion")}
            prefs["skipTlsVerify"] = body.get("skipTlsVerify") is True
            try:
                tmp = LOGIN_PREFS_FILE.with_name(
                    LOGIN_PREFS_FILE.name + f".tmp-{secrets.token_hex(4)}")
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(json.dumps(prefs, ensure_ascii=False))
                tmp.replace(LOGIN_PREFS_FILE)
            except OSError:
                return self.send_json(500, {"error": "儲存登入設定失敗"})
            return self.send_json(200, {"ok": True})
        if path == "/api/credentials/delete":
            _, sess = self.get_session()
            if not sess:
                return self.send_json(401, {"error": "未登入或 session 已過期，請重新登入"})
            status = credentials_status()
            if status.get("saved") and (
                    status.get("baseUrl") != sess["base_url"]
                    or status.get("username") != sess["username"]):
                return self.send_json(403, {
                    "error": "已儲存憑證屬於另一個 VRM／用戶，唔可以喺呢個登入刪除"})
            delete_credentials()
            AUTH_COOLDOWN.pop((sess["base_url"], sess["username"]), None)
            return self.send_json(200, {"ok": True})

        if path == "/api/logout":
            sid, sess = self.get_session()
            if sess:
                headers = {"Accept": accept_header(sess["api_version"]),
                           "X-Auth-Token": sess["token"]}
                try:
                    upstream_request("DELETE", sess["base_url"], "/service/session",
                                     headers, sess["verify_tls"])
                except Exception:
                    pass  # 登出失敗都照清本地 session
                SESSIONS.pop(sid, None)
            return self.send_json(200, {"ok": True},
                                  {"Set-Cookie": self.session_cookie("", 0)})

        # /api/login
        body = self.read_json_body()
        if body is None:
            return self.send_json(400, {"error": "請求格式唔啱"})
        if not all(isinstance(body.get(k, ""), str) for k in
                   ("baseUrl", "username", "password", "userType",
                    "apiVersion", "passwordMode")):
            return self.send_json(400, {"error": "請求格式唔啱"})
        base_url, err = validate_base_url(body.get("baseUrl", ""))
        if err:
            return self.send_json(400, {"error": err})
        username = body.get("username", "").strip()
        password = body.get("password", "")
        user_type = body.get("userType", "2").strip()
        api_version = body.get("apiVersion", "8.1").strip()
        password_mode = body.get("passwordMode", "sha256").strip()
        verify_tls = body.get("verifyTls") is True  # VRM 自簽證書，預設唔驗證
        if not username or not password:
            return self.send_json(400, {"error": "請輸入用戶名同密碼"})
        if user_type not in ("0", "1", "2"):
            return self.send_json(400, {"error": "用戶類型唔啱"})
        if password_mode not in ("sha256", "plain"):
            return self.send_json(400, {"error": "密碼模式唔啱"})

        headers = {
            "Accept": accept_header(api_version),
            "X-Auth-User": username,
            "X-Auth-UserType": user_type,
        }
        if password_mode == "sha256":
            headers["X-Auth-Key"] = hashlib.sha256(password.encode("utf-8")).hexdigest()
            headers["X-ENCRYPT-ALGORITHM"] = "0"
        else:
            headers["X-Auth-Key"] = password
            headers["X-ENCRYPT-ALGORITHM"] = "1"  # 官方文件：1 = 明文
        fail_key = (base_url, username)
        fails, next_try = LOGIN_FAILS.get(fail_key, (0, 0))
        if time.time() < next_try:
            return self.send_json(429, {"error":
                f"登入失敗次數太多，請等 {int(next_try - time.time()) + 1} 秒再試"})
        remember = body.get("rememberCredentials") is True
        cred_password = password if remember else None
        password = None  # 盡快放低明文引用

        # 官方文件 1.2：接口版本 8.1 對應 FusionCompute 8.1.0 或之後，
        # 產品版本 8.9.0 唔等於接口版本 8.9；version 唔啱會回
        # errorCode 10000022（7.1）。用戶填錯就自動用 8.1 重試一次
        # （唔係密碼錯誤，唔會觸發帳號鎖定計數嘅風險相對低）。
        versions_to_try = [api_version]
        if api_version != "8.1":
            versions_to_try.append("8.1")
        status = resp_headers = resp_body = None
        try:
            for version in versions_to_try:
                headers["Accept"] = accept_header(version)
                status, resp_headers, resp_body = upstream_request(
                    "POST", base_url, "/service/session", headers, verify_tls)
                if body_error_code(resp_body) != "10000022":
                    api_version = version
                    break
                api_version = version
        except requests.exceptions.SSLError as e:
            return self.send_json(502, {"error":
                f"TLS 證書驗證失敗：{e}。如果 VRM 用自簽證書，請用 VRM_CA_FILE 指定 CA，"
                "或者喺登入頁剔「唔驗證證書」（只限可信內網）。"})
        except Exception as e:
            return self.send_json(502, {"error":
                f"連唔到 VRM（{base_url}）：{e}。請檢查 IP、7443 port 同防火牆。"})

        if status >= 300:
            fails += 1
            LOGIN_FAILS[fail_key] = (
                fails, time.time() + min(60, 2 ** min(fails, 6)))
            return self.send_json(status, {
                "error": "登入失敗：" + upstream_error_message(resp_body),
                "upstream": scrub_sensitive(resp_body)})
        # 官方文件 6.1.2：密碼要改/已過期會 HTTP 200 + errorCode
        # 10100108 / 10100109，唔處理會誤報做 version 問題。
        login_code = body_error_code(resp_body)
        if login_code in ("10100108", "10100109"):
            return self.send_json(403, {
                "error": "登入被擋：" + upstream_error_message(resp_body)
                + "。請先喺 Portal 改密碼，或者將接口用戶嘅"
                "「首次登入/重置後強制改密碼」政策設為否，再重新登入。",
                "upstream": resp_body})
        token = resp_headers.get("x-auth-token")
        if not token:
            detail = upstream_error_message(resp_body)
            return self.send_json(502, {"error":
                "VRM 回應冇 X-Auth-Token header"
                + (f"（{detail}）" if login_code else "")
                + "。請檢查 API version（官方文件 1.2：8.9.0 產品用接口版本 8.1）"
                "同用戶類型再登入。",
                "upstream": resp_body})

        validity_ms = resp_body.get("validity") if isinstance(resp_body, dict) else None
        try:
            token_ttl = int(validity_ms) / 1000 if validity_ms else 600
        except (TypeError, ValueError):
            token_ttl = 600
        now = time.time()
        for old_sid in [k for k, v in SESSIONS.items() if now > v["expires_at"]]:
            SESSIONS.pop(old_sid, None)
        LOGIN_FAILS.pop(fail_key, None)
        while len(SESSIONS) >= 20:
            SESSIONS.pop(next(iter(SESSIONS)), None)
        sid = secrets.token_urlsafe(32)
        SESSIONS[sid] = {
            "base_url": base_url,
            "username": username,
            "user_type": user_type,
            "api_version": api_version,
            "verify_tls": verify_tls,
            "token": token,
            "token_expires_at": now + token_ttl,
            "expires_at": time.time() + SESSION_TTL,
            "created_at": now,
        }
        cred_method = ""
        if cred_password:
            existing = credentials_status()
            if (existing.get("saved")
                    and (existing.get("baseUrl") != base_url
                         or existing.get("username") != username)):
                cred_method = "kept-existing"
            else:
              try:
                cred_method = save_credentials({
                    "baseUrl": base_url, "username": username,
                    "password": cred_password, "userType": user_type,
                    "apiVersion": api_version,
                    "passwordMode": password_mode,
                    "verifyTls": verify_tls})
              except Exception:
                cred_method = "failed"
            cred_password = None
        return self.send_json(200, {
            "ok": True, "baseUrl": base_url, "username": username,
            "credentialsSaved": cred_method,
            "userType": user_type, "apiVersion": api_version,
            "tokenTtlSeconds": token_ttl,
            "passwordWarning": (upstream_error_message(resp_body)
                                if login_code == "10100110" else ""),
        }, {"Set-Cookie": self.session_cookie(sid, SESSION_TTL)})


def main():
    # 冇指定 PORT 時隨機用 10000-20000 之間嘅 port，撞咗就再抽；
    # 有指定 PORT 就照用，失敗即刻講明。
    if os.environ.get("PORT"):
        candidates = [PORT]
    else:
        candidates = [10000 + secrets.randbelow(10001) for _ in range(50)]
    server = None
    last_error = None
    for port in candidates:
        try:
            server = ThreadingHTTPServer((HOST, port), Handler)
            break
        except OSError as e:
            last_error = e
            continue
    if server is None:
        print(f"啟動失敗：{HOST}:{candidates[0]}"
              + (f"–{candidates[-1]}" if len(candidates) > 1 else "")
              + f" 全部用唔到（{last_error}）。")
        print("可能舊版仲行緊，請先關咗舊視窗，或者用 PORT=12345 python server.py 指定 port。")
        raise SystemExit(1)
    if acquire_scheduler_lock():
        threading.Thread(target=scheduler_loop, daemon=True,
                         name="snapshot-scheduler").start()
    else:
        print("注意：另一個 server 程序已負責定時快照，呢個程序唔會執行排程"
              "（避免重複影快照）。")
    actual_port = server.server_address[1]
    url = f"http://{HOST}:{actual_port}"
    print(f"FusionCompute VRM 網頁控制台：{url}")
    if os.environ.get("PORT") and actual_port != PORT:
        print(f"注意：{PORT} 已被佔用，今次用 {actual_port}，請開上面條 URL。")
    if HOST not in ("127.0.0.1", "localhost", "::1"):
        print("警告：HOST 唔係本機地址，登入密碼同 session 會經網絡明文傳送，"
              "只限可信網絡，唔好對互聯網開放！")
    print("按 Ctrl+C 停止。預設只限本機存取。")
    if os.environ.get("OPEN_BROWSER") == "1":
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")


if __name__ == "__main__":
    main()
