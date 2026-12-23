# FusionCompute VRM 網頁控制台（1.37.1：全屏/性能頁徹底修復）

> 非官方社群工具，與華為（Huawei）無關。FusionCompute 為其商標。
> 快照還原／刪除同定時快照會改動真實 VM，請先用測試 VM 驗證，
> 並用專門嘅接口對接用戶，唔好用 admin 本人帳號。

俾 FusionCompute 8.9 用嘅網頁：透過 VRM 北向 REST API（7443 port）連去 VRM，
睇站點、虛擬機、主機、集群、數據存儲同任務，可以管理 VM 快照
（建立／還原／刪除），仲有主機／VM 性能圖表
（CPU、記憶體、網絡、磁碟 I/O）。資源查詢係唯讀；
只有快照操作會寫入 VRM（包括定時快照建立同保留清理刪除），還原同刪除要打 VM 名確認。

> ⚠️ 未喺真實 FusionCompute 8.9 VRM 上實測過（我冇你嘅 VRM 環境）。
> API 路徑、欄位同登入方式已逐項對過官方《FusionCompute 8.9.0 VRM APIs》
> 文件（見文末 v10 審核紀錄）；第一次連唔通都唔出奇，
> 跟下面「連唔通點查」逐項試，將錯誤訊息（遮住密碼/token）俾返我，我再修。

## 點解唔係一個 HTML 檔直接開？

瀏覽器直接 `fetch` 去 VRM 會撞三樣嘢：

1. **CORS**：VRM API 唔會俾跨域網頁讀回應（尤其帶 `X-Auth-*` 自訂 header）。
2. **自簽證書**：VRM 多數用自簽 TLS 證書，瀏覽器會直接擋。
3. **Token 暴露**：登入 token 放喺前端 JS，任何人開 DevTools 都攞到。

所以架構係：

```
瀏覽器 ──> 本地後端 server.py（127.0.0.1:8765）──> VRM API https://<VRM浮動IP>:7443
              （token 只存後端記憶體）                    POST /service/session 登入
                                                           GET  /service/sites/...
```

後端需要 **requests** module（`pip install requests`，或者 `pip install -r requirements.txt`）；其餘只用 Python 標準庫。

## 點行

前提：部機要連到 VRM 管理網絡（7443 port 通），裝咗 Python 3.9+。

最簡單：Windows 雙擊 `start-windows.bat`，macOS/Linux 行 `./start-mac-linux.sh（GitHub clone 冇執行權限就先行 chmod +x start-mac-linux.sh，或者 sh start-mac-linux.sh）`，
會自動開瀏覽器。或者手動：

```bash
# Windows（PowerShell / CMD）
python server.py

# macOS / Linux
python3 server.py
```

然後瀏覽器開 <http://127.0.0.1:8765>（如果 8765 俾舊版佔住，
會自動用 8766 起，啟動視窗會顯示實際 URL，跟住開就得），填：

| 欄位 | 填咩 |
|---|---|
| VRM API 地址 | `https://<VRM浮動IP或域名>:7443`（8443 係 Portal，唔係 API） |
| 用戶名 / 密碼 | 建議用專門嘅「接口對接用戶」，唔好用 admin 本人帳號 |
| 用戶類型 | 接口對接用戶 = `2`（預設）；域用戶 = `1`；本地用戶 = `0` |
| API 接口版本 | 預設 `8.1`。官方文件 1.2：接口版本 8.1 對應 FusionCompute 8.1.0 或之後，產品 8.9.0 唔等於接口版本 8.9；填錯回 errorCode `10000022` 時後端會自動用 8.1 重試一次 |
| 密碼傳送方式 | 預設 SHA-256 + `X-ENCRYPT-ALGORITHM: 0`（文件 6.1.2）；連唔通先試「明文」（`1`） |
| 唔驗證 TLS 證書 | VRM 自簽證書又冇 CA 檔時先剔（只限可信內網） |

未有 VRM 俾你試？撳「睇示範數據」可以先睇介面長相（假數據）。

## Demo 俾老闆睇：開會前 checklist

1. **前一晚或開會前 30 分鐘**，喺 demo 用嗰部機解壓 1.37.1，先行一次
   `python demo-check.py`（Windows）或 `python3 demo-check.py`，
   全部 PASS 先好繼續；有 FAIL 跟提示修。
2. 雙擊 `start-windows.bat`（或 `./start-mac-linux.sh`），
   確認瀏覽器開到登入頁、副標題寫住 **1.37.1**。
3. 先撳「**睇示範數據**」行一次全流程：虛擬機 → 快照管理
   （建立一個快照、試還原確認彈窗、取消、全部 VM 快照清單勾選兩個試批量刪除確認）→ 性能圖表
   （主機／VM 切換）→ 主機 → 原始 JSON。示範模式完全唔使網絡，
   係真 VRM 連唔通時嘅後備方案，介面同真模式一樣。
4. 登出示範模式，連真 VRM 登入一次，確認站點同 VM 清單出到，
   性能圖表有曲線（歷史接口唔通會自動轉本地採樣，開住等 1–2 分鐘曲線會長）。
   **注意 token 有效期**：官方文件 6.1.2 寫 600,000 ms（10 分鐘）。
   頁面每 4 分鐘會自動查詢一次保活（閒置逾時的話可以續命），
   但如果係絕對到期，10 分鐘後會自動返登入頁要重新登入。
   所以正式 demo 前先登入，快照建立/還原示範盡量喺頭 10 分鐘做完，
   或者預咗中途重新登入一次（唔使重啟後端）。
5. 快照還原／刪除**只好用測試 VM 示範**，唔好喺生產 VM 上撳；
   建立快照可以即場做，安全好多。
6. 準備後備：zip 檔放 USB／雲端一份；記住接口用戶密碼；
   如果現場網絡唔通 VRM，立即轉示範模式照講，唔好喺老闆面前 debug。
7. Demo 完先關啟動視窗（Ctrl+C）；demo 期間唔好關，關咗網頁就連唔到後端。

## VRM 嗰邊要準備咩

1. 喺 FusionCompute Portal（8443）建立**接口對接用戶**（系統管理 → 權限管理 → 用戶管理），
   俾夠查詢所需權限（部分環境要 administrator 角色先查到齊；按你哋安全政策俾最少權限）。
2. 密碼策略：「接口對接用戶密碼重置/首次登入是否強制修改密碼」要設為**否**，
   否則 API 登入會俾強制改密碼擋住。
3. 防火牆放行：運行 `server.py` 嗰部機 → VRM 浮動 IP **TCP 7443**。
4. 如果 VRM 用自簽證書又想正規驗證：將 CA 證書檔放喺部機，
   用環境變數指定，唔使剔「唔驗證」：
   ```bash
   # Windows PowerShell
   $env:VRM_CA_FILE="C:\path\to\vrm-ca.pem"; python server.py
   # macOS / Linux
   VRM_CA_FILE=/path/to/vrm-ca.pem python3 server.py
   ```

## API 對照（後端實際點打）

登入：

```http
POST https://<VRM>:7443/service/session
Accept: application/json;version=8.1; charset=UTF-8
X-Auth-User: <用戶名>
X-Auth-Key: <密碼嘅 SHA-256 hex>
X-ENCRYPT-ALGORITHM: 0
X-Auth-UserType: 2
```

成功後 token 喺回應 header `X-Auth-Token`，之後每個查詢帶住佢：

```http
GET /service/sites
GET /service/sites/{siteId}/vms?limit=100&offset=0&detail=2&isTemplate=false
                                                        （自動分頁攞晒）
GET /service/sites/{siteId}/hosts
GET /service/sites/{siteId}/clusters
GET /service/sites/{siteId}/datastores
GET /service/sites/{siteId}/tasks?limit=50&offset=0
POST   /service/sites/{siteId}/monitors/objectmetric-curvedata
                                                        （性能歷史，文件 6.3.2）
GET    /service/sites/{siteId}/vms/{vmId}/snapshots      （快照樹 rootSnapshots）
GET    /service/sites/{siteId}/action/batchquerysnapshot?limit=50&offset=0
                                                        （全部 VM 快照，文件 3.4.34）
POST   /service/sites/{siteId}/vms/{vmId}/snapshots      （建立快照）
DELETE /service/sites/{siteId}/vms/{vmId}/snapshots/{snapshotId}  （刪除快照）
POST   .../snapshots/{snapshotId}/action/resumevm        （還原，冇 body）
DELETE /service/session                                  （登出）
```

Token 有效期跟官方文件 6.1.2 係 600,000 ms（10 分鐘，登入回應 `validity` 欄位）；過期（errorCode `10000002`，HTTP 401）頁面會自動返登入頁，重新登入就得。

## v4 bug 修復（自己檢查出嚟）

- 性能圖表：CPU／記憶體 1.2% 之前會被誤判做 120%，已修正
  （只有接口明講 unit 係 ratio 先乘 100）；數據點太多會抽稀，唔會拖慢畫圖。
- 快照／性能：載入途中轉 VM／主機，舊結果唔會再蓋住新選擇；
  快照操作進行中唔可以重複撳還原／刪除／建立。
- Session：滑動續期會更新瀏覽器 cookie；VRM token 本身有效期 10 分鐘
  （見 v10 審核），真係過期會自動返登入頁講明。登入失敗唔會再入到空白主畫面。
- 登出／重新登入會清走舊 VRM 嘅數據、採樣同操作紀錄，唔會撈亂。
- VM 清單分頁：如果 API 唔理 offset 重複俾同一頁，會停，唔會無限累積；
  性能本地採樣重新查 VM 時會分頁攞齊，唔會令清單縮水。
- 後端：VRM 地址加咗路徑／port 唔啱會即刻報錯；唔跟 HTTP redirect
  （避免 token 被帶去其他主機）；錯誤格式請求唔會整冧連線。

## 性能圖表（v3 新增）

- 「性能圖表」分頁揀主機或 VM、歷史範圍（1／6／24 小時），
  畫 CPU、記憶體、網絡（入／出）、磁碟 I/O（讀／寫）四張圖，
  每張顯示而家／平均／最高值，可設定每 10／30／60 秒自動更新。
- 歷史曲線用官方文件 6.3.2 接口
  `POST /service/sites/{siteId}/monitors/objectmetric-curvedata`，
  body 陣列逐 metric 一項（urn、metricId、startTime/endTime 秒字串、
  interval、statisticMethod=average）。
  `cpu_usage` / `mem_usage` 係文件有例嘅 metricId；
  網絡/磁碟用候選名 `nic_byte_in/out`、`disk_io_in/out`，
  分開第二個請求打，候選名唔啱只會冇嗰兩張圖，唔會拖冧 CPU/記憶體。
- 如果性能接口攞唔到（例如你嗰版路徑唔同），會自動改用**本地採樣**：
  定時重新查主機／VM 清單嘅即時 CPU／記憶體使用率，喺瀏覽器累積畫圖。
  本地採樣冇網絡／磁碟數據，關頁或重新整理就會重新累積。
- 圖表下面有「接口嘗試紀錄」，列出試過嘅 URL 同回應；
  連唔通時將嗰段俾返我，我可以對返你嗰版嘅接口改。
  「原始 JSON」分頁亦可以揀 `performance` 睇原始回應。

## 全部 VM 快照清單 + 批量刪除（v7 新增）

- 「快照管理」分頁頂部撳「**全部 VM 快照清單**」，一頁列晒所有 VM 嘅快照
  （VM、快照名稱、狀態、類型、建立時間、描述），上面搜尋框可以即時過濾。
- 載入用官方文件 3.4.34 嘅接口一次過攞晒：
  `GET /service/sites/{siteId}/action/batchquerysnapshot?limit=50&offset=0`
  （逐頁攞到空頁為止；文件話回傳 `total` 係 VM 總數唔係快照數，
  所以唔用 total 判斷攞齊未），回傳 `vmSnapshots` 帶 `vmUrn`、快照 URI、類型、
  建立時間（UTC）、`snapProvisionSize` 佔用 MB；VM 名由 `vmUrn` 對返 VM 清單。
  接口失敗先自動改逐部 VM 查 `GET {VM URI}/snapshots` 保底。
  清單下面「載入方式紀錄」會寫明用咗邊個來源。
- 勾選多個快照（表頭全選只選目前顯示嘅可刪除快照），
  撳「刪除已選」後要打 **DELETE** 確認，先會逐個刪除
  （子快照、較新快照先刪），進度同每個結果會寫入操作紀錄，
  失敗嘅會保留勾選俾你重試。
- 備份／安全快照（backup / CBTbackup / secure）同冇 URI 嘅快照唔可以勾選，永遠唔會被批量刪除。
- 刪除任務可能仲喺 VRM 執行緊；清單會自動重新載入，
  如果個別快照仲喺度，等一陣再重新載入睇任務分頁。

## 快照管理（v2 新增）

- 喺「快照管理」分頁揀 VM，會列出快照樹（子快照縮排顯示）。
- 建立：填名稱（預設 `snap-日期-時間`）、描述、類型。
  跟官方文件 3.4.34 送 `name` / `description` / `type: "normal"` /
  `needMemoryShot` / `isConsistent`。
- 還原／刪除：彈窗警告之後，要打啱 VM 名先撳到「確認執行」。
  還原會覆蓋 VM 而家嘅狀態，之後嘅快照可能失效；VM 運行中可能要先停機。
- 備份系統快照（`type` 係 `backup` / `CBTbackup`）會鎖定，
  唔俾喺呢度還原／刪除，避免整斷備份鏈。
- 操作提交後，如果 VRM 回傳任務 URI，頁面會每 3 秒查一次任務狀態，
  完成後自動重新整理快照同任務清單；「今次操作紀錄」會留低每步結果。
- 快照唔係備份：同 VM 喺同一個數據存儲。每部 VM 一般最多 32 個；
  共享磁碟、IDE 總線磁碟可能唔支援建立快照。

## 連唔通點查

| 症狀 | 可能原因 / 試法 |
|---|---|
| 連唔到 VRM / timeout | IP 錯、7443 未放行、部機唔喺管理網絡。先喺部機試 `curl -k https://<VRM>:7443/service/sites` 睇吓通唔通（會回 401 都算通）。 |
| TLS 證書驗證失敗 | 自簽證書。正式做法用 `VRM_CA_FILE`；臨時試可以剔「唔驗證 TLS 證書」。 |
| 登入失敗 400/401 | 用戶類型揀錯（接口用戶要揀 2）、密碼模式唔啱（SHA-256 ↔ 明文互換試）、API 接口版本唔啱（預設 8.1，見文件 1.2；errorCode `10000022` 會自動用 8.1 重試）、接口用戶被強制改密碼、帳號鎖定（連續失敗會鎖，唔好狂試）。 |
| 入咗 8443 | 嗰個係 Portal。API 用 7443。 |
| 登入成功但冇站點 / 某分頁載入失敗 | 接口用戶權限不足。去「原始 JSON」分頁睇實際回傳同錯誤碼。 |
| 表格欄位空白 | 你嗰版 API 回傳欄位名同預設唔同。去「原始 JSON」複製一份（遮住敏感資料）俾我，我幫你對返欄位。 |
| 建立快照失敗 | 接口用戶冇快照權限、快照已達 32 個上限、共享／IDE 磁碟唔支援、VM 狀態唔啱（只限 running / stopped / hibernated），或者記憶體／一致性快照欄位名同你嗰版唔同——先用普通快照試，錯誤訊息俾返我。 |
| 性能圖表只有本地採樣 | 性能接口路徑／metricId 同你嗰版唔同。開圖表下面「接口嘗試紀錄」俾返我；期間 CPU／記憶體圖照用，開住頁等幾分鐘曲線會長。 |
| 還原快照失敗 | VM 運行中要先停機（文件錯誤碼 `10300320`）；CBT 快照唔可以還原（`10301045`）。還原接口係官方 `POST .../action/resumevm`，錯誤訊息俾返我跟進。 |
| 登入後約 10 分鐘被登出 | 正常：token 有效期 600,000 ms（文件 6.1.2）。重新登入就得；demo 前先登入。 |
| 登入話密碼要改/已過期 | 接口用戶被強制改密碼（errorCode `10100108`/`10100109`）。先喺 Portal 改密碼，或者將強制改密碼政策設為否。 |

## 安全注意事項

- 後端預設只 bind `127.0.0.1`，只有本機用到。**唔好**隨便改 `HOST=0.0.0.0`
  對成個網絡開放——呢個版本冇自己嘅登入保護，邊個連到邊個就可以用你嘅 VRM session。
  真係要俾多人用，要放喺有認證嘅反向代理後面，並設 `COOKIE_SECURE=1`。
- 密碼預設唔儲存、唔寫 log；只有登入時剔「記住憑證」先會加密儲存
  （見 v12 無人值守模式）。token 只存後端記憶體，重啟即失效。
- 運行時生成嘅 `schedules.json`、`credentials.enc.json`、`credentials.key`
  含排程同加密憑證，唔好打包分享俾人。
- 通用代理只准 `GET /service/...`，唔可以借佢打其他內網地址。
- 寫入只准快照建立／還原／刪除（包括定時快照建立同保留清理刪除），後端用白名單驗證
  站點、VM 同快照 URI 格式，唔係通用寫入代理。
- 改 port：`PORT=9000 python3 server.py`。

## 檔案

```
server.py          本地後端（登入、token 保管、API 代理）
templates.py       網頁 HTML
static/app.js      前端邏輯（分頁、搜尋、示範數據）
static/style.css   樣式
start-windows.bat  Windows 一鍵啟動（自動開瀏覽器）
start-mac-linux.sh macOS/Linux 一鍵啟動
demo-check.py      Demo 前自我檢查（唔使連 VRM）
README.md          本文件
```

## 下一步可以加（話我知想要邊樣）

- VM 開機 / 關機 / 重啟（加確認彈窗 + 操作紀錄）
- 快照改名／改描述
- 由範本克隆新 VM
- 性能圖表加集群／數據存儲、匯出圖表數據做 CSV
- 多個 VRM 切換、定時自動重新整理
- 匯出 VM 清單做 Excel / CSV

## v9 跟官方文件校正（FusionCompute 8.9.0 VRM APIs）

Kwok 提供官方文件後校正咗之前估錯嘅地方：

- **登入加密**：`X-ENCRYPT-ALGORITHM: 0` 先係 SHA-256，`1` 係明文
  （之前寫反咗，係最重要嘅修正）；version 改用官方格式
  `Accept: application/json;version=<接口版本>`（接口版本數值見 v10 修正）；
  token 有效期 600,000 ms（10 分鐘）。
  用戶類型 0 本地 / 1 域 / 2 接口對接，同之前一致。
- **全部快照**：`GET /service/sites/{siteId}/action/batchquerysnapshot`
  一次過攞晒（分頁），唔使逐部 VM 查。
- **建立快照**欄位：`needMemoryShot` / `isConsistent` / `type: "normal"`
  （之前估嘅 needMemorySnapshot / needConsistentSnapshot 係錯名）。
- **還原快照**：`POST {snapshot_uri}/action/resumevm`
  （之前估嘅 /restore、/action 都唔啱）。
- **刪除快照**：`DELETE {snapshot_uri}`，同之前一致；回傳 taskUri。
  文件另有批量刪除接口，但係按同一個快照名跨 VM 刪
  （`POST /service/sites/{siteId}/snapshot/action/multi-delete`），
  唔啱任意勾選唔同名快照，所以批量刪除繼續逐個 DELETE。
- **性能歷史**：`POST /service/sites/{siteId}/monitors/objectmetric-curvedata`，
  body 陣列逐 metric 一項（urn、metricId、startTime/endTime 秒字串、
  interval、statisticMethod）；`cpu_usage` / `mem_usage` 文件有例，
  網絡／磁碟 metricId 喺另一份 KPI 清單文件，呢度用候選名，
  攞唔到嗰張圖就空白，CPU／記憶體唔受影響。
- 快照類型多咗 `secure`（保護期內唔刪得），同 backup 一齊鎖定。

## v10 全面審核（對官方 8.9.0 文件逐項核對）

v9 之後再獨立審核所有原本估嘅接口/欄位，搵到並修正：

- **接口版本唔係 8.9**：文件 1.2 對照表寫接口版本 `8.1` 對應
  FusionCompute 8.1.0 或之後；2.1.1 話 version 要填啱，填錯回
  errorCode `10000022`（7.1）。v9 預設 `version=8.9` 有機會成個登入俾人拒。
  v10 預設改 `8.1`，兼且收到 `10000022` 會自動用 8.1 重試一次。
- **VM 清單要 detail=2**：文件 3.4.13 `detail` 預設 1 只回簡單資料，
  冇 vCPU/記憶體數量（vmConfig）同 cpuUsage/memUsage，
  v9 喺真 VRM 會出空白欄、VM 本地採樣亦冇數據。
  v10 加 `detail=2&isTemplate=false`；detail=2 帶嘅
  `vncAcessInfo`（含 VNC 密碼）同 `osOptions.password`
  後端會剷走先俾瀏覽器，原始 JSON 分頁都睇唔到。
- **batchquerysnapshot 分頁**：文件 3.4.34 `limit` 預設 50、冇寫上限，
  `total` 係 VM 總數唔係快照數。v9 用 limit=200 兼用 total 判斷停，
  有機會漏快照。v10 用 limit=50 逐頁攞到空頁/冇新快照先停，兼去重。
- **性能 metricId 隔離**：成份文件只出現過 `cpu_usage` / `mem_usage`
  （6.3.1/6.3.2/6.3.24 等），網絡/磁碟 metricId 冇喺呢份文件。
  v9 六個 metric 同一個請求打，候選名唔啱有機會拖冧成個請求。
  v10 分開兩個請求，候選名失敗只冇網絡/磁碟圖。
- **登入 HTTP 200 錯誤碼**：文件 6.1.2 密碼要改/已過期回 HTTP 200 +
  errorCode `10100108`/`10100109`，就快過期係 `10100110`。
  v10 會講明原因，唔再誤報 version 問題；查詢接口 HTTP 200 帶非零
  errorCode 亦當錯誤處理（`10000002` 統一回 401 觸發重新登入）。
- **Token 10 分鐘落地**：登入回應 `validity` 會讀返嚟顯示；
  頁面每 4 分鐘自動查詢保活；介面同 README 唔再寫 30 分鐘。
- **還原快照唔送 body**：文件 3.4.34 明講 No request body，v9 送 `{}`，v10 跟文件。
- **顯示欄位對文件**：集群清單（3.2.6）冇 status，改顯示描述/CPU/記憶體總量；
  數據存儲（4.5.2）`capacityGB`/`freeSizeGB` 已標 discarded，改優先
  `actualCapacityGB`/`actualFreeSizeGB`；任務加「對象」`entityName`；
  多站點預設揀 `isSelf` 站點（3.1.2）；狀態標籤補返文件枚舉
  （resuming/waiting/cancelling 等）。

審核確認冇問題嘅（跟文件）：登入/登出路徑同 header（6.1.2/6.1.3）、
站點清單（3.1.2 `sites[]`）、主機清單（3.3.4，唔帶 limit 回全部，
欄位 cpuUsedCores/memUsedSizeMB/cpuMuxRatio/cpuUsage/memUsage 齊）、
集群清單路徑（3.2.6 `clusters[]`）、數據存儲路徑（4.5.2，唔帶 limit 回全部）、
任務清單（3.7.1 limit 上限 100，狀態 waiting/running/success/failed/cancelling）、
單 VM 快照樹（3.4.34 `rootSnapshots`/`childSnapshots`）、建立/刪除快照欄位、
性能歷史 payload 同回應解析（6.3.2 `items[].metricValue[{time,value}]`，
time 係 epoch 秒字串）、錯誤 body 格式（2.1.3 `errorCode`/`errorDes`）。

仍然未驗證（文件冇寫，要真 VRM 先知）：網絡/磁碟 metricId 候選名、
token 係閒置逾時定絕對到期、batchquerysnapshot 分頁單位、
`version=8.9` 實際會唔會俾 VRM 拒（v10 已避開）。

## v11 定時快照（schedule snapshot）

快照管理多咗「定時快照」模式：

- 揀一部或多部 VM（最多 50 部）、排程名（快照名前綴）、頻率
  （每小時／每日／每星期幾）、時間、快照類型（普通／記憶體／一致性）。
- 快照名自動加日期時間，例如 `daily-20261218-0200`；描述帶標記
  `[fc-schedule:<id>]`。
- 可設定每部 VM 只保留最新 N 個排程快照（0 = 唔自動刪）；
  清理只刪本排程建立、帶標記嘅普通快照，唔會掂人手影或其他快照。
- 排程清單顯示下次執行、上次結果；可以立即執行（試跑）、停用／啟用、刪除。
- 排程存喺同資料夾嘅 `schedules.json`（可用環境變數 `SCHEDULES_FILE` 改路徑），
  重啟後端唔會唔見。

**限制（重要）**：排程靠後端程式執行，`server.py` 要開住，而且要保持登入
狀態——密碼唔會儲存，執行用登入緊嘅 token（10 分鐘有效，頁面開住會自動續期）。
到鐘時冇登入會等 15 分鐘，過咗標記「錯過」並排下一次，唔會補打。
即係話：想凌晨 2 點自動影，要部機開住呢個程式兼登入住（或者 demo 時用
「立即執行」示範）。真係要無人值守，應該用 FusionCompute 本身嘅備份／
快照策略，或者俾我知，我再加「儲存加密憑證自動登入」模式。

## v12 無人值守模式（加密儲存憑證自動登入）

登入時剔「記住憑證俾定時快照無人值守執行」，登入成功後憑證會加密儲存
喺 `credentials.enc.json`；之後定時快照到鐘會自動登入、執行、登出，
唔使保持登入狀態（server.py 仍然要開住）。

- **Windows**：用 DPAPI（CryptProtectData）加密，綁定你嘅 Windows
  用戶帳號；其他用戶或者抄去另一部機都解唔開。
- **非 Windows**：隨機金鑰檔 `credentials.key` + HMAC-SHA256 加密
  （encrypt-then-MAC，檔案俾人改過會拒絕使用）。呢種只防單一檔案
  外洩／隨手翻睇；攞齊兩個檔嘅人解得開，保護弱過 DPAPI。
- 密碼永不明文落碟、唔寫 log；介面只顯示儲存狀態（用戶／VRM／方式）。
- 定時快照頁可以刪除已儲存憑證；密碼更改後自動登入會失敗並喺排程
  結果寫明，重新登入剔多次「記住憑證」即可更新。
- 唔剔「記住憑證」就同 v11 一樣：唔儲存，排程要保持登入先執行到。

## v13 自動登入重試加固

v12 交付後再獨立審核，搵到兩個無人值守排程問題，v13 修好：

- **唔再狂試登入**：v12 喺 15 分鐘寬限期內每 20 秒重試一次自動登入，
  密碼改咗嘅話會試四十幾次，有機會鎖死接口帳號。v13 改做：
  登入被拒（密碼已改、冇儲存憑證、憑證唔一致）即刻標記「錯過」唔再試；
  只有網絡類錯誤（連唔到 VRM）先隔 5 分鐘重試，最多 3 次。
  重試計數會落碟，server 重啟都唔會重置狂試。
- **過期唔補打**：排程過期超過 15 分鐘（例如 server 停咗幾日先開返），
  v13 只標記「錯過」並排下一次，唔會一開 server 就即刻登入補打執行。

## 1.14 十輪檢查修復（版本號改用 1.x，bug fix 加 minor）

由 v13 改名 1.13 起計，今次十輪獨立檢查搵到並修好：

- **保留清理防刪錯**：分頁按 URI 去重、冇新增即停（VRM 唔理 offset
  重複俾同一頁都唔會刪多）；刪除前驗證 URI 格式同 site/VM 一致。
- **自動登入全域冷卻**：一次登入被拒，同一帳號 1 小時內其他排程唔再
  逐個試登入，防多排程鎖帳號；VRM 回 5xx/429 當網絡錯誤重試。
- **排程執行唔再揸住鎖**：執行期間排程清單／新增／停用唔會阻塞；
  一條爛排程資料唔卡死其他排程；schedules.json 損壞會備份原檔。
- **憑證加固**：金鑰檔損壞唔靜默覆寫；憑證狀態／刪除要同登入帳號一致。
- **前端卡死修復**：全部快照取消／切站後按鈕還原；登出／轉 demo 清走
  排程同殘留區塊（demo 唔會顯示真排程）；開頁 session 恢復唔蓋過
  用戶已撳嘅 demo／登入；確認框 placeholder 唔再直接俾答案；
  排程表單防重複提交。
- **demo-check 隔離**：用臨時排程／憑證檔，檢查本身唔會觸發真排程；
  同時驗證版本係 1.14，舊版 server 佔 port 會報錯唔會假 PASS。

## 1.15 磁碟實際佔用 + filter / sorting

- 虛擬機頁新增兩欄：
  - **磁碟實際佔用 / 總容量**：總容量來自 VM `vmConfig.disks[].quantityGB`
    加總；實際佔用來自官方文件 4.6.3 volume 查詢
    `GET /service/sites/{site}/volumes?limit=100&offset=` 嘅
    `volProvisionSize`（MB，thin 盤實際食咗 datastore 幾多），
    按 `volumeUrn` 對返每部 VM 嘅磁碟加總，附百分比同 thin 標記。
  - **VM 內已用**：同一個 volume 查詢嘅 `userUsedSize`（MB）。
  - volumes 載入失敗唔拖冧成頁，嗰兩欄顯示 `-` 並喺表底寫明原因。
- **Filter**：工具列新增「狀態篩選」下拉（按目前分頁實際狀態自動生成），
  同搜尋框一齊用；切分頁自動清除。
- **Sorting**：所有資源表（虛擬機／主機／集群／數據存儲／任務）表頭
  可以撳一下排序、再撳反轉，箭嘴顯示方向；磁碟欄按實際 MB 數值排，
  唔係按文字排。

## 1.16 示範模式擴充

示範模式改為 3 部 CNA 主機（CNA-01～03）、10 部 VM
（web/db/app/file/mail/dc/proxy/monitor 運行中，test/backup 已停止），
分佈喺三部 CNA，每部有齊 vCPU／記憶體／IP／磁碟實際佔用數據；
集群同數據存儲亦補齊描述、資源總量同第二個 datastore，
filter／sorting 同全部快照清單示範時有足夠數據睇效果。

## 1.17 改用 requests Session

後端由 urllib 改做 `requests.Session`：connection pooling + keep-alive，
唔使每個 API call 重新 TCP/TLS handshake，載入資源、全部快照分頁、
性能圖刷新都快啲。代價係要裝 requests（`pip install requests`），
冇裝嘅話 server 同 demo-check 都會明確提示。安全行為不變：
唔跟 redirect（token 唔會被帶去另一個主機）、唔用環境變數 proxy、
TLS 驗證預設開、`VRM_CA_FILE` 指定 CA、回應大小上限照舊。

## 1.18 四路檢查修復

- requests Session 唔儲存 cookie（防跨 VRM/用戶洩漏）、連線池加大、
  回應總時限 60 秒防慢速滴水；自動登入證書/設定錯誤唔重試。
- 排程：登入被拒持久停止自動登入（重新儲存憑證先解除，防長期鎖帳號）；
  重新儲存憑證即清冷卻；跨程序鎖（兩個 server 同時行只有一個執行排程）；
  排隊過寬限期唔補打；prune 只計/刪 ready 快照、creating 時跳過；
  爛排程記錄自動停用；執行中唔俾刪/停用；排程 ID 加長防撞。
- 前端：切站更新定時快照 VM 清單（防用舊 VM 建錯排程）、批量刪除失敗
  保留勾選、狀態篩選唔卡死、登出後分頁高亮正確、登入/demo 競態、
  性能舊結果唔寫入、磁碟欄 null/部分對到有標示。
- 注意：後端唔用環境變數 proxy 連 VRM（防 token 被截）；只可以經
  公司 proxy 先去到 VRM 嘅環境唔適用。

## 1.19

- VRM 用自簽證書：登入頁「唔驗證 TLS 證書」預設剔選，後端預設亦唔驗證；
  有正式 CA 證書先取消剔選（或用 `VRM_CA_FILE`）。
- 記低 VRM API 地址（連用戶名、用戶類型、接口版本）喺瀏覽器
  localStorage，下次開頁自動填返，唔使次次打；密碼唔會記。

## 1.20 保安檢查修復

- Host header 白名單擋 DNS rebinding（惡意網站將域名指向 127.0.0.1
  都入唔到後端）。
- 登入失敗指數退避（防經後端暴力試密碼／鎖帳號）。
- 排程檔載入時完整驗證、寫入用隨機 tmp＋0600（防 symlink 覆寫）。
- 憑證唔會俾另一個 VRM／用戶嘅登入靜默覆蓋。
- 回傳敏感欄位（password/secret/token 等）一律剷走；代理路徑擋
  `;` 同控制字元；session 上限同 8 小時絕對過期；性能範圍上限 31 日；
  HOST 開去非本機地址會出警告；登入失敗都清走密碼欄。
- 已知取捨：TLS 唔驗證（自簽）即係內網冒充 VRM 可以截到登入 hash，
  只限可信內網；日後可加證書指紋釘住（TOFU）。

## 1.21 大量 VM 載入加速

600–1000 部 VM 環境：VM 同 volumes 清單改平行分頁（先攞第一頁知
總數，其餘最多 6 頁同時攞），載入狀態顯示進度；搜尋文字快取，
打字過濾唔使每次重新序列化全部 VM。

## 1.23 全域搜尋匯出＋快照治理＋系統優化建議

- 搜尋欄旁「匯出 CSV」：目前分頁（連搜尋/狀態篩選）匯出 CSV，
  全部快照頁匯出快照清單；搜尋本身已涵蓋 IP/MAC/主機等欄位。
- 新增「系統優化建議」分頁（唯讀）：疑似閒置、CPU/記憶體超配、
  已停止 VM 清單連可回收資源；快照治理總覽（總數、總佔用、
  超過 30/90 日數量、佔用最高 VM）。CPU/記憶體係即時取樣，
  落決定前請用性能圖表確認。

## 1.24 全日最高用量確認

「系統優化建議」初步篩選用即時取樣；撳「全日最高用量確認」會查
候選 VM 過去 24 小時 CPU/記憶體最高值（5 分鐘粒度平均值），
全日最高都低先保留喺清單，有忙過嘅自動剔走。

## 1.25 閒置門檻放寬

疑似閒置初步門檻由 CPU<5%＋記憶體<20% 放寬到記憶體<30%，
篩多啲候選，再靠全日最高用量確認剔走誤判。

## 本地測試（Mock VRM）

`tools/mock_vrm.py` 係假 VRM API server（預設 10 CNA／1000 VM），用法見 `tools/MOCK-VRM.md`。

## 1.26 優化建議誤判修復

背景檢查發現：「系統優化建議」讀唔到 CPU/記憶體用量欄位時，
空值會被當成 0%，冇用量數據嘅 running VM 會被誤判做疑似閒置；
遷移中、啟動中等非運行狀態亦會被計入「已停止」。1.26 修好：
缺欄位當冇數據（唔入閒置/超配清單）、用量欄位同性能頁共用同一套
讀法、非運行狀態分開標「非運行中」，唔再冒充已停止。

## 1.27 漸進載入

登入成功即刻出主畫面，資源喺背景慢慢載：邊樣到邊樣顯示
（主機/集群等通常先到，VM 清單連進度後到），唔使等齊先入到頁。

## 1.28 漸進載入競態修復

背景檢查發現：1.27 登入後即刻出主畫面，載入期間撳登出／示範模式／
重新整理，舊載入結果有機會覆蓋新畫面（例如示範數據俾舊載入清走）；
登入時嘅憑證提示亦會俾載入進度蓋住。1.28 加載入代數作廢舊結果，
提示等載入完先顯示。

## 1.29 性能圖表加長範圍

性能圖表時間範圍加「最近 7 日」同「最近 30 日」（粒度自動用
30 分鐘）。真 VRM 有冇保留咁耐歷史視乎佢嘅監控設定。

## 1.30 圖表放大縮細

性能圖表可以撳一下放大、Shift+撳縮細、拖曳框選放大、
滾輪縮放、雙擊還原全圖；統計數字跟住顯示範圍。

## 1.32 修復登入錯誤

修復 1.31 誤刪 startPerfTimer/stopPerfTimer 導致登入時
「Can't find variable: stopPerfTimer」。

## 1.33 性能頁修復

登入/示範切換時清走舊性能對象同曲線，唔再出現類型同對象唔夾、
舊圖殘留；網絡/磁碟圖 Y 軸標籤唔再俾切走。

## 1.34 載入狀態修復

重新整理後唔再卡住「載入磁碟中… N/N」：磁碟背景載入完成後
狀態正確顯示「最後更新」時間。

## 1.35 性能頁修復（背景檢查發現）

1.31 全屏圖表改版誤刪咗一整段：性能頁對象類型／對象／歷史範圍／
自動更新／「立即更新」嘅事件，同埋重新整理頁面後恢復登入 session
嘅程式。1.32 只補返計時器，所以 1.32–1.34 揀 VM、揀 30 日都唔會
即刻更新，重新整理頁面亦要重新登入。1.35 補返全部；順手修埋
登入提示俾磁碟載入完成狀態蓋住、全屏圖表喺登出/session 過期時
唔識關、視窗 resize 細圖唔重畫。版本標記（副標題/health）亦
由停留嘅 1.30 更新返做 1.35，demo-check 加咗檢查防止再刪漏。

## 1.36 全屏圖表修復

全屏圖表彈窗搬到頁面最外層、顯示狀態由 JS 直接控制，
靜態檔加版本參數避免瀏覽器用舊 CSS/JS；切換分頁會自動關閉全屏。

## 1.37.1 全屏/性能頁徹底修復

徹底審計後修復：全屏圖表彈窗搬到 script 之前（1.36 擺錯位，
令性能頁控制、session 恢復、匯出 CSV、撳圖全屏全部失效）；
拎走被 CSP 擋嘅 inline style；優化建議峰值唔再跨登入殘留；
demo-check 加檢查，script 位置錯會即刻 FAIL。

## 1.37.1 域用戶登入修復

LDAP/AD 域用戶（用戶類型 1）密碼自動用明文傳送
（X-ENCRYPT-ALGORITHM: 1）：VRM 要攞明文去 AD 做 bind，
SHA-256 hash 驗證唔到，之前會永遠話密碼錯。
