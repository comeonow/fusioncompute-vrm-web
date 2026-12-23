# 登入頁 / 主畫面 HTML（由 server.py 直接 serve，唔係獨立檔案）
INDEX_HTML = r"""<!DOCTYPE html>
<html lang="zh-Hant-HK">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FusionCompute VRM 控制台</title>
<link rel="stylesheet" href="/static/style.css?v=1.37.1">
</head>
<body>
<header class="topbar">
  <div>
    <h1>FusionCompute VRM 控制台</h1>
    <p class="subtitle">FusionCompute 8.9 · VRM API（7443）· 1.37.1 性能頁修復</p>
  </div>
  <div id="sessionBox" class="session-box" hidden>
    <span id="sessionInfo"></span>
    <button id="refreshBtn" type="button">重新整理</button>
    <button id="logoutBtn" type="button" class="danger-outline">登出</button>
  </div>
</header>

<main>
  <div id="appError" class="error" role="alert" hidden></div>
  <section id="loginCard" class="card login-card">
    <h2>連接 VRM</h2>
    <p class="hint">
      API 地址用 <strong>7443</strong> port（8443 係 Portal 網頁，唔係 API）。
      建議用專門嘅「接口對接用戶」登入，唔好用 admin 本人帳號。
      密碼只會傳去你部機嘅本地後端再轉去 VRM；唔剔下面「記住憑證」就唔會儲存。
    </p>
    <form id="loginForm">
      <label>VRM API 地址
        <input id="baseUrl" type="text" placeholder="https://192.168.1.10:7443"
               autocomplete="off" required>
      </label>
      <div class="row">
        <label>用戶名
          <input id="username" type="text" placeholder="接口對接用戶" autocomplete="username" required>
        </label>
        <label>密碼
          <input id="password" type="password" autocomplete="current-password" required>
        </label>
      </div>
      <div class="row">
        <label>用戶類型（X-Auth-UserType）
          <select id="userType">
            <option value="2" selected>2 · 接口對接用戶</option>
            <option value="1">1 · 域用戶（LDAP/AD，密碼自動明文傳送）</option>
            <option value="0">0 · 本地用戶</option>
          </select>
        </label>
        <label>API 接口版本（文件 1.2：8.9.0 產品用 8.1）
          <input id="apiVersion" type="text" value="8.1" autocomplete="off">
        </label>
        <label>密碼傳送方式
          <select id="passwordMode">
            <option value="sha256" selected>SHA-256（X-ENCRYPT-ALGORITHM: 0，官方文件）</option>
            <option value="plain">明文（X-ENCRYPT-ALGORITHM: 1）</option>
          </select>
        </label>
      </div>
      <label class="check">
        <input id="rememberCredentials" type="checkbox">
        記住憑證俾定時快照無人值守執行（加密儲存：Windows 用 DPAPI 綁定
        你嘅 Windows 帳號；唔剔就唔儲存，排程要保持登入先執行到）
      </label>
      <label class="check">
        <input id="skipTlsVerify" type="checkbox" checked>
        唔驗證 TLS 證書（VRM 用自簽證書，預設唔驗證；有正式 CA 先取消剔選）
      </label>
      <div id="loginError" class="error" role="alert" hidden></div>
      <div class="actions">
        <button id="loginBtn" type="submit" class="primary">登入並載入資源</button>
        <button id="demoBtn" type="button">睇示範數據</button>
      </div>
    </form>
  </section>

  <section id="dashboard" hidden>
    <div id="demoBanner" class="banner" hidden>示範模式：以下係假數據，冇連去任何 VRM。</div>
    <div class="toolbar card">
      <label>站點（Site）
        <select id="siteSelect"></select>
      </label>
      <label class="grow">搜尋目前分頁
        <input id="searchInput" type="search" placeholder="輸入名稱 / 狀態 / 主機…">
        <button type="button" id="exportCsvBtn" class="ghost">匯出 CSV</button>
      </label>
      <label>狀態篩選
        <select id="statusFilter"><option value="">全部狀態</option></select>
      </label>
      <span id="loadStatus" class="hint"></span>
    </div>

    <div id="summary" class="summary"></div>

    <nav class="tabs" id="tabs">
      <button type="button" data-tab="vms" class="active">虛擬機</button>
      <button type="button" data-tab="snapshots">快照管理</button>
      <button type="button" data-tab="performance">性能圖表</button>
      <button type="button" data-tab="optimize">系統優化建議</button>
      <button type="button" data-tab="hosts">主機</button>
      <button type="button" data-tab="clusters">集群</button>
      <button type="button" data-tab="datastores">數據存儲</button>
      <button type="button" data-tab="tasks">任務</button>
      <button type="button" data-tab="raw">原始 JSON</button>
    </nav>

    <section class="card">
      <div id="tabError" class="error" role="alert" hidden></div>
      <div id="snapshotWrap" hidden>
        <p class="hint">
          快照係短期回滾點，唔係備份（同 VM 喺同一個數據存儲，存儲壞咗一齊冇）。
          每部 VM 一般最多 32 個快照；共享磁碟、IDE 總線磁碟可能唔支援。
          備份／安全快照（type = backup / CBTbackup / secure）喺呢度會鎖住，唔俾還原／刪除，驚整斷備份鏈。
        </p>
        <div class="actions" role="tablist" aria-label="快照顯示模式">
          <button id="snapModeSingleBtn" type="button" class="primary">單一 VM</button>
          <button id="snapModeAllBtn" type="button">全部 VM 快照清單</button>
          <button id="snapModeSchedBtn" type="button">定時快照</button>
        </div>
        <div id="snapAllWrap" hidden>
          <p class="hint">
            一頁睇晒所有 VM 嘅快照，可以勾選多個一齊刪除。
            載入時用官方 batchquerysnapshot 接口一次過攞晒，唔得先逐部 VM 查；
            備份／安全快照（backup / CBTbackup / secure）鎖定，唔可以勾選。
          </p>
          <div class="actions">
            <button id="snapAllRefreshBtn" type="button">重新載入全部快照</button>
            <button id="snapAllCancelBtn" type="button" hidden>取消載入</button>
            <button id="snapDeleteSelectedBtn" type="button" class="danger" disabled>刪除已選（0）</button>
            <span id="snapAllStatus" class="hint" role="status"></span>
          </div>
          <div id="snapAllTableWrap" class="table-wrap"></div>
          <details>
            <summary class="hint">載入方式紀錄（邊個接口成功）</summary>
            <ul id="snapAllAttempts" class="op-log"></ul>
          </details>
        </div>
        <div id="snapSchedWrap" hidden>
          <p class="hint">
            定時自動為揀咗嘅 VM 建立快照（名稱：排程名-日期時間），
            可以設定每部 VM 只保留最新 N 個排程快照，舊嘅自動刪
            （只刪本排程建立、描述帶標記嘅普通快照，唔會掂其他快照）。
            <strong>重要：排程靠後端程式執行，server.py 要開住。</strong>
            登入時剔咗「記住憑證」就會加密儲存，到鐘自動登入執行，
            唔使保持登入；冇剔就要保持登入狀態先執行到，
            到鐘冇登入等 15 分鐘後標記「錯過」。
          </p>
          <form id="schedForm">
            <div class="row">
              <label>排程名（快照名前綴）
                <input id="schedName" type="text" maxlength="100" required
                       placeholder="例如：daily-backup">
              </label>
              <label>頻率
                <select id="schedFreq">
                  <option value="daily" selected>每日</option>
                  <option value="hourly">每小時</option>
                  <option value="weekly">每星期</option>
                </select>
              </label>
              <label id="schedWeekdayWrap" hidden>星期幾
                <select id="schedWeekday">
                  <option value="0">星期一</option>
                  <option value="1">星期二</option>
                  <option value="2">星期三</option>
                  <option value="3">星期四</option>
                  <option value="4">星期五</option>
                  <option value="5">星期六</option>
                  <option value="6">星期日</option>
                </select>
              </label>
              <label>時間（每小時只用分鐘）
                <input id="schedTime" type="time" value="02:00" required>
              </label>
              <label>快照類型
                <select id="schedType">
                  <option value="normal" selected>普通快照（磁碟）</option>
                  <option value="memory">記憶體快照</option>
                  <option value="consistency">一致性快照</option>
                </select>
              </label>
              <label>每部 VM 保留最新（0 = 唔自動刪）
                <input id="schedKeep" type="number" min="0" max="32" value="7">
              </label>
            </div>
            <div class="row">
              <label>揀 VM（可多選）
                <select id="schedVms" multiple size="6"></select>
              </label>
              <label>&nbsp;
                <button id="schedCreateBtn" type="submit" class="primary">新增排程</button>
              </label>
            </div>
          </form>
          <div id="credStatus" class="hint" role="status"></div>
          <div class="actions">
            <button id="credDeleteBtn" type="button" class="danger" hidden>刪除已儲存憑證</button>
          </div>
          <div id="schedMessage" class="hint" role="status"></div>
          <div class="actions">
            <button id="schedRefreshBtn" type="button">重新整理排程</button>
          </div>
          <div id="schedTableWrap" class="table-wrap"></div>
        </div>
        <div id="snapSingleWrap">
        <div class="row">
          <label>虛擬機
            <select id="snapVmSelect"></select>
          </label>
          <label>&nbsp;
            <button id="snapRefreshBtn" type="button">重新整理快照</button>
          </label>
        </div>
        <form id="snapCreateForm">
          <div class="row">
            <label>新快照名稱
              <input id="snapName" type="text" maxlength="256" required>
            </label>
            <label>描述
              <input id="snapDesc" type="text" maxlength="1024" placeholder="例如：打 patch 之前">
            </label>
            <label>類型
              <select id="snapType">
                <option value="normal" selected>普通快照（磁碟）</option>
                <option value="memory">記憶體快照（磁碟＋記憶體）</option>
                <option value="consistency">一致性快照（刷緩存後影）</option>
              </select>
            </label>
            <label>&nbsp;
              <button id="snapCreateBtn" type="submit" class="primary">建立快照</button>
            </label>
          </div>
        </form>
        <div id="snapMessage" class="hint" role="status"></div>
        <div id="snapTableWrap" class="table-wrap"></div>
        </div>
        <h3>今次操作紀錄</h3>
        <ul id="opLog" class="op-log"><li>暫時冇操作</li></ul>
      </div>
      <div id="optimizeWrap" hidden></div>
    <div id="perfWrap" hidden>
        <p class="hint">
          先試 VRM 性能接口攞歷史曲線；攞唔到就自動改用本地採樣
          （定時重新查主機／VM 清單嘅即時使用率，喺瀏覽器累積畫圖，關頁就冇）。
          邊個來源成功、試過邊啲接口，下面會寫明。
        </p>
        <div class="row">
          <label>對象類型
            <select id="perfType">
              <option value="hosts" selected>主機</option>
              <option value="vms">虛擬機</option>
            </select>
          </label>
          <label>對象
            <select id="perfEntity"></select>
          </label>
          <label>歷史範圍
            <select id="perfRange">
              <option value="3600000" selected>最近 1 小時</option>
              <option value="21600000">最近 6 小時</option>
              <option value="86400000">最近 24 小時</option>
              <option value="604800000">最近 7 日</option>
              <option value="2592000000">最近 30 日</option>
            </select>
          </label>
          <label>自動更新
            <select id="perfInterval">
              <option value="0">關</option>
              <option value="10000">每 10 秒</option>
              <option value="30000" selected>每 30 秒</option>
              <option value="60000">每 60 秒</option>
            </select>
          </label>
          <label>&nbsp;
            <button id="perfRefreshBtn" type="button" class="primary">立即更新</button>
          </label>
        </div>
        <div id="perfStatus" class="hint" role="status"></div>
        <div class="chart-grid">
          <div class="chart-card">
            <div class="chart-head"><span>CPU 使用率</span><span id="stat-cpu" class="hint"></span></div>
            <canvas id="chart-cpu" class="chart"></canvas>
          </div>
          <div class="chart-card">
            <div class="chart-head"><span>記憶體使用率</span><span id="stat-mem" class="hint"></span></div>
            <canvas id="chart-mem" class="chart"></canvas>
          </div>
          <div class="chart-card">
            <div class="chart-head"><span>網絡流量（入／出）</span><span id="stat-net" class="hint"></span></div>
            <canvas id="chart-net" class="chart"></canvas>
          </div>
          <div class="chart-card">
            <div class="chart-head"><span>磁碟 I/O（讀／寫）</span><span id="stat-disk" class="hint"></span></div>
            <canvas id="chart-disk" class="chart"></canvas>
          </div>
        </div>
        <details>
          <summary class="hint">接口嘗試紀錄（連唔通時俾返我睇）</summary>
          <ul id="perfAttempts" class="op-log"></ul>
        </details>
      </div>
      <div id="tableWrap" class="table-wrap"></div>
      <div id="rawWrap" hidden>
        <div class="row">
          <label>資源
            <select id="rawSelect">
              <option value="sites">sites</option>
              <option value="vms">vms</option>
              <option value="hosts">hosts</option>
              <option value="clusters">clusters</option>
              <option value="datastores">datastores</option>
              <option value="tasks">tasks</option>
              <option value="snapshots">snapshots（目前 VM）</option>
              <option value="performance">performance（圖表原始回應）</option>
            </select>
          </label>
          <button id="copyRawBtn" type="button">複製 JSON</button>
        </div>
        <pre id="rawJson"></pre>
      </div>
    </section>
  </section>
</main>

<footer>
  <p>資源查詢係唯讀；快照建立／還原／刪除同定時快照會寫入 VRM；還原同單一刪除要打 VM 名確認，批量刪除要打 DELETE 確認。快照唔等於備份。Token 只存喺本地後端記憶體；官方文件寫有效期 600,000 ms（10 分鐘），過期要重新登入，demo 前先登入、快照示範盡早做。</p>
</footer>

<div id="confirmModal" class="modal" hidden>
  <div class="modal-box" role="dialog" aria-modal="true" aria-labelledby="confirmTitle">
    <h3 id="confirmTitle">確認操作</h3>
    <p id="confirmText"></p>
    <label id="confirmLabel">打 VM 名確認
      <input id="confirmInput" type="text" autocomplete="off">
    </label>
    <div class="actions">
      <button id="confirmCancelBtn" type="button">取消</button>
      <button id="confirmOkBtn" type="button" class="danger" disabled>確認執行</button>
    </div>
  </div>
</div>

<div id="chartModal" hidden>
          <div class="chart-modal-head">
            <span id="chartModalTitle"></span>
            <span id="stat-full" class="hint"></span>
            <button id="chartModalClose" type="button" class="ghost">關閉 ✕</button>
          </div>
          <canvas id="chart-full" class="chart-full"></canvas>
          <p class="hint">撳一下放大／Shift+撳縮細／拖曳框選／滾輪縮放／雙擊還原／Esc 關閉</p>
        </div>
<script src="/static/app.js?v=1.37.1"></script>
</body>
</html>
"""
