"use strict";

const $ = (id) => document.getElementById(id);

function showAppError(message) {
  const box = $("appError");
  if (!box) return;
  box.textContent = `頁面遇到問題：${message}。可以重新整理頁面；demo 前請先用示範數據行一次。`;
  box.hidden = false;
}
window.addEventListener("error", (ev) => {
  if (!ev.message || ev.message.includes("ResizeObserver")) return;
  showAppError(ev.message);
});
window.addEventListener("unhandledrejection", (ev) => {
  showAppError((ev.reason && ev.reason.message) || String(ev.reason || "未知錯誤"));
});
const state = {
  demo: false,
  sites: [],
  siteId: "",
  data: { sites: null, vms: null, hosts: null, clusters: null, datastores: null, tasks: null, snapshots: null, performance: null },
  errors: {},
  tab: "vms",
  warned8443: false,
  snapVmUri: "",
  snapshotsLoadedFor: "",
  opLog: [],
  perfEntityUri: "",
  optPeaks: null,
  optPeakStatus: "",
  loadMainDone: false,
  perfSeries: {},        // chartKey -> [{label, unit, points:[{t,v}]}]
  perfSource: "",
  perfAttempts: [],
  perfTimer: null,
  perfEndpointCache: {}, // type:metricId -> url template that worked
  liveSamples: {},       // entityUri -> {cpu:[{t,v}], mem:[{t,v}]}
  demoSnapshots: {},     // 示範模式每部 VM 各自嘅快照樹
  snapOpBusy: false,
  loadSeq: 0,
  flowSeq: 0, // 載入代數，舊載入唔好覆蓋新畫面
  sessionSeq: 0, // 登入/登出/示範切換代數
  snapMode: "single",        // single | all | sched
  schedules: [],
  volumes: {},           // volumeUrn -> volume（實際佔用 volProvisionSize）
  volumesError: "",
  sortBy: {},            // tab -> {col, dir}
  statusFilter: "",
  allSnapshots: [],          // [{vmUri, vmName, snap}] 全部 VM 快照清單
  allSnapErrors: [],         // [{vmName, message}]
  allSnapLoaded: false,
  allSnapLoading: false,
  allSnapLoadSeq: 0,
  selectedSnapUris: new Set(),
  allSnapEndpoint: "",       // 成功過嘅站點級快照接口
  allSnapAttempts: [],
};

function resetRuntimeState() {
  state.loadSeq++; // 作廢進行中嘅資源載入（漸進載入期間撳到登出/示範）
  state.flowSeq++;
  state.sessionSeq++;
  stopPerfTimer();
  state.data = { sites: null, vms: null, hosts: null, clusters: null,
    datastores: null, tasks: null, snapshots: null, performance: null };
  state.errors = {};
  state.sites = [];
  state.siteId = "";
  state.snapVmUri = "";
  state.snapshotsLoadedFor = "";
  state.opLog = [];
  $("opLog").innerHTML = "<li>暫時冇操作</li>";
  state.perfEntityUri = "";
  state.optPeaks = null;
  state.optPeakStatus = "";
  state.loadMainDone = false;
  state.perfSeries = {};
  // 清走上一手嘅性能下拉同圖表，唔好新登入仲顯示舊對象/舊曲線
  const pe = $("perfEntity");
  if (pe) pe.innerHTML = "";
  const ps = $("perfStatus");
  if (ps) ps.textContent = "";
  for (const k of Object.keys(chartZoom)) delete chartZoom[k];
  const cm = $("chartModal");
  if (cm) cm.hidden = true;
  fullChartKey = null;
  if (typeof drawAllCharts === "function") drawAllCharts();
  state.perfSource = "";
  state.perfAttempts = [];
  state.perfEndpointCache = {};
  state.liveSamples = {};
  state.demoSnapshots = {};
  state.snapOpBusy = false;
  state.warned8443 = false;
  state.snapMode = "single";
  state.schedules = [];
  state.volumes = {};
  state.volumesError = "";
  state.sortBy = {};
  state.statusFilter = "";
  const sf = $("statusFilter");
  if (sf) sf.value = "";
  state.tab = "vms";
  for (const b of $("tabs").querySelectorAll("button")) {
    b.classList.toggle("active", b.dataset.tab === "vms");
  }
  perfLoading = false;
  perfRerun = false;
  const search = $("searchInput");
  if (search) search.value = "";
  state.allSnapshots = [];
  state.allSnapErrors = [];
  state.allSnapLoaded = false;
  state.allSnapLoading = false;
  state.allSnapLoadSeq++;
  state.selectedSnapUris = new Set();
  state.allSnapEndpoint = "";
  state.allSnapAttempts = [];
  const allWrap = $("snapAllWrap");
  if (allWrap) {
    allWrap.hidden = true;
    $("snapSingleWrap").hidden = false;
    $("snapSchedWrap").hidden = true;
    $("snapAllCancelBtn").hidden = true;
    $("snapAllRefreshBtn").disabled = false;
    $("snapModeSingleBtn").classList.add("primary");
    $("snapModeAllBtn").classList.remove("primary");
    $("snapModeSchedBtn").classList.remove("primary");
  }
}

async function apiJson(url, options = {}) {
  let resp;
  try {
    resp = await fetch(url, {
      ...options,
      headers: { "Content-Type": "application/json", "X-Requested-With": "fc-vrm-web", ...(options.headers || {}) },
    });
  } catch (_) {
    throw new Error("連唔到本地後端（server.py 可能已停，或者開錯 port）。請確認啟動視窗仲行緊，再重新整理。");
  }
  let body = {};
  try { body = await resp.json(); } catch (_) { /* 非 JSON 回應 */ }
  if (!resp.ok) {
    const err = new Error(body.error || `HTTP ${resp.status}`);
    err.status = resp.status;
    err.body = body;
    if (resp.status === 401 && !$("dashboard").hidden && !state.demo) {
      stopPerfTimer();
      showLogin();
      const errBox = $("loginError");
      errBox.textContent = "Session 已過期（官方文件：VRM token 有效期 600,000 ms，即 10 分鐘），請重新登入。";
      errBox.hidden = false;
    }
    throw err;
  }
  return body;
}

function vrmGet(path) {
  return apiJson(`/api/vrm?path=${encodeURIComponent(path)}`);
}

function esc(v) {
  if (v !== null && typeof v === "object") return "";
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function pick(obj, paths) {
  for (const p of paths) {
    let cur = obj;
    for (const part of p.split(".")) cur = cur == null ? undefined : cur[part];
    if (cur !== undefined && cur !== null && cur !== "") return cur;
  }
  return "";
}

function asList(body, key) {
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body[key])) return body[key];
  return [];
}

function siteIdOf(site) {
  const uri = pick(site, ["uri"]);
  if (uri) return String(uri).replace(/\/+$/, "").split("/").pop();
  const urn = pick(site, ["urn"]);
  if (urn) return String(urn).split(":").pop();
  return String(pick(site, ["id", "siteId", "name"]));
}

function statusPill(status) {
  const s = String(status || "").toLowerCase();
  let cls = "pill";
  if (["running", "normal", "healthy", "success", "succeeded", "completed", "online", "ready", "available"].includes(s)) cls += " ok";
  else if (["error", "fault", "failed", "failure", "abnormal", "offline", "poweroff", "unknown", "unknow"].includes(s)) cls += " bad";
  else if (["creating", "migrating", "starting", "stopping", "running_task", "processing", "deleting", "restoring", "merging", "resuming", "waiting", "cancelling", "rebooting", "booting", "shutdowning", "hibernating", "fault-resuming", "recycling", "shutting-down", "pause", "hibernated", "stopped"].includes(s)) cls += " warn";
  return `<span class="${cls}">${esc(status || "-")}</span>`;
}

function fmtGBfromMB(mb) {
  const n = Number(mb);
  if (!Number.isFinite(n) || n <= 0) return "";
  return `${(n / 1024).toFixed(n >= 10240 ? 0 : 1)} GB`;
}

function vmIps(vm) {
  const ips = [];
  const direct = pick(vm, ["ip", "ipAddress", "guestIp"]);
  if (direct) ips.push(direct);
  for (const key of ["nics", "nicList", "vmConfig.nics", "config.nics"]) {
    const arr = pick(vm, [key]);
    if (Array.isArray(arr)) for (const nic of arr) {
      const ip = pick(nic, ["ip", "ipAddress", "ipv4"]);
      if (ip && !ips.includes(ip)) ips.push(ip);
      for (const key of ["ipList", "ips6"]) {
        if (Array.isArray(nic[key])) for (const extra of nic[key]) {
          if (extra && !ips.includes(extra)) ips.push(extra);
        }
      }
    }
  }
  return ips.join(", ");
}

function fmtGB(mb) {
  const n = Number(mb);
  if (!Number.isFinite(n)) return "";
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} TB`
    : `${(n / 1024).toFixed(1)} GB`;
}

function vmDiskInfo(v) {
  // 官方文件：VM vmConfig.disks[] 有 quantityGB（總容量）同 volumeUrn；
  // volume 查詢（4.6.3）有 volProvisionSize（實際佔用 MB）同
  // userUsedSize（VM 內已用 MB）。兩邊對埋先知實際用咗幾多碟位。
  const disks = (v && v.vmConfig && Array.isArray(v.vmConfig.disks))
    ? v.vmConfig.disks : [];
  let totalGB = 0, provisionMB = 0, userUsedMB = 0;
  let haveProvision = false, haveUserUsed = false, thin = false, matched = 0;
  for (const d of disks) {
    totalGB += Number(d.quantityGB) || 0;
    if (d.isThin) thin = true;
    const vol = state.volumes[d.volumeUrn];
    if (vol) {
      if (vol.volProvisionSize !== null && vol.volProvisionSize !== ""
          && Number.isFinite(Number(vol.volProvisionSize))) {
        provisionMB += Number(vol.volProvisionSize);
        haveProvision = true;
        matched++;
      }
      if (vol.userUsedSize !== null && vol.userUsedSize !== ""
          && Number.isFinite(Number(vol.userUsedSize))) {
        userUsedMB += Number(vol.userUsedSize);
        haveUserUsed = true;
      }
      if (vol.isThin) thin = true;
    }
  }
  return { count: disks.length, totalGB, provisionMB, userUsedMB,
           haveProvision, haveUserUsed, thin, matched };
}

const COLUMNS = {
  vms: [
    ["名稱", (v) => esc(pick(v, ["name", "vmName"]))],
    ["狀態", (v) => statusPill(pick(v, ["status", "vmStatus", "state"]))],
    ["主機", (v) => esc(pick(v, ["hostName", "locationName", "host"]))],
    ["集群", (v) => esc(pick(v, ["clusterName", "cluster"]))],
    ["vCPU", (v) => esc(pick(v, ["vmConfig.cpu.quantity", "config.cpu.quantity", "cpuQuantity", "vcpu", "cpu"]))],
    ["記憶體", (v) => esc(fmtGBfromMB(pick(v, ["vmConfig.memory.quantityMB", "config.memory.quantityMB", "memoryMB", "memSizeMB"])) || pick(v, ["memory", "memSize"]))],
    ["IP", (v) => esc(vmIps(v))],
    ["磁碟實際佔用 / 總容量", (v) => {
      const d = vmDiskInfo(v);
      if (!d.count) return "-";
      const total = d.totalGB ? `${d.totalGB} GB` : "-";
      if (!d.haveProvision) return `- / ${total}`;
      const pct = d.totalGB
        ? `（${(d.provisionMB / 1024 / d.totalGB * 100).toFixed(0)}%）` : "";
      const partial = d.matched < d.count ? "（部分磁碟未對到）" : "";
      return `${fmtGB(d.provisionMB)} / ${total}${pct}${d.thin ? " thin" : ""}${partial}`;
    }, (v) => vmDiskInfo(v).provisionMB],
    ["VM 內已用", (v) => {
      const d = vmDiskInfo(v);
      return d.haveUserUsed ? fmtGB(d.userUsedMB) : "-";
    }, (v) => vmDiskInfo(v).userUsedMB],
    ["URI", (v) => `<span class="mono">${esc(pick(v, ["uri"]))}</span>`],
  ],
  hosts: [
    ["名稱", (h) => esc(pick(h, ["name", "hostName"]))],
    ["狀態", (h) => statusPill(pick(h, ["status", "state"]))],
    ["IP", (h) => esc(pick(h, ["ip", "ipAddress", "managementIp"]))],
    ["CPU 已用/總核", (h) => esc([pick(h, ["cpuUsedCores"]), pick(h, ["cpuTotalCores"])].filter((x) => x !== "").join(" / "))],
    ["記憶體已用", (h) => esc(fmtGBfromMB(pick(h, ["memUsedSizeMB", "memoryUsedMB"])) || pick(h, ["memUsedSizeMB"]))],
    ["CPU 超分比", (h) => esc(pick(h, ["cpuMuxRatio"]))],
    ["URI", (h) => `<span class="mono">${esc(pick(h, ["uri"]))}</span>`],
  ],
  clusters: [
    // 官方文件 3.2.6 集群清單冇 status 欄位，改顯示描述同資源總量，
    // 唔好喺 demo 出一欄空白。
    ["名稱", (c) => esc(pick(c, ["name", "clusterName"]))],
    ["描述", (c) => esc(pick(c, ["description"]))],
    ["CPU 總量", (c) => {
      const mhz = Number(pick(c, ["cpuResource.totalSizeMHz"]));
      return Number.isFinite(mhz) && mhz > 0 ? `${(mhz / 1000).toFixed(0)} GHz` : "";
    }],
    ["記憶體總量", (c) => esc(fmtGBfromMB(pick(c, ["memResource.totalSizeMB"])))],
    ["URI", (c) => `<span class="mono">${esc(pick(c, ["uri"]))}</span>`],
    ["URN", (c) => `<span class="mono">${esc(pick(c, ["urn"]))}</span>`],
  ],
  datastores: [
    ["名稱", (d) => esc(pick(d, ["name", "datastoreName"]))],
    ["狀態", (d) => statusPill(pick(d, ["status", "state"]))],
    ["總容量 GB", (d) => esc(pick(d, ["actualCapacityGB", "capacityGB", "totalSizeGB", "capacity"]))],
    ["已用 GB", (d) => esc(pick(d, ["usedSizeGB", "usedGB"]))],
    ["可用 GB", (d) => esc(pick(d, ["actualFreeSizeGB", "freeSizeGB", "freeGB"]))],
    ["使用率", (d) => {
      const cap = Number(pick(d, ["actualCapacityGB", "capacityGB", "totalSizeGB"]));
      const used = Number(pick(d, ["usedSizeGB", "usedGB"]));
      return Number.isFinite(cap) && cap > 0 && Number.isFinite(used)
        ? `${((used / cap) * 100).toFixed(1)}%` : "";
    }],
    ["URI", (d) => `<span class="mono">${esc(pick(d, ["uri"]))}</span>`],
  ],
  tasks: [
    ["名稱/類型", (t) => esc(pick(t, ["name", "type", "taskType", "description"]))],
    ["對象", (t) => esc(pick(t, ["entityName"]))],
    ["狀態", (t) => statusPill(pick(t, ["status", "state"]))],
    ["進度", (t) => esc(pick(t, ["progress", "progressPercent"]))],
    ["開始時間", (t) => esc(pick(t, ["startTime", "createTime", "beginTime"]))],
    ["URI", (t) => `<span class="mono">${esc(pick(t, ["uri"]))}</span>`],
  ],
};

const searchTextCache = new WeakMap();
function searchTextOf(row) {
  let text = searchTextCache.get(row);
  if (text === undefined) {
    text = JSON.stringify(row).toLowerCase();
    searchTextCache.set(row, text);
  }
  return text;
}

function rowsOf(tab) {
  return asList(state.data[tab], tab);
}

function renderSummary() {
  const vms = rowsOf("vms");
  const running = vms.filter((v) => String(pick(v, ["status", "state"])).toLowerCase() === "running").length;
  const cards = [
    ["站點", state.sites.length],
    ["虛擬機", vms.length],
    ["運行中 VM", running],
    ["主機", rowsOf("hosts").length],
    ["集群", rowsOf("clusters").length],
    ["數據存儲", rowsOf("datastores").length],
    ["快照（目前 VM）", state.snapshotsLoadedFor ? flattenSnapshots(state.data.snapshots).length : "—"],
  ];
  $("summary").innerHTML = cards.map(([label, n]) =>
    `<div class="summary-card"><div class="summary-num">${esc(n)}</div><div class="summary-label">${esc(label)}</div></div>`
  ).join("");
}

function populateStatusFilter(rows) {
  const sel = $("statusFilter");
  if (!sel) return;
  const statuses = [...new Set(rows.map((r) =>
    String(pick(r, ["status", "vmStatus", "state"]) || "")).filter(Boolean))]
    .sort();
  if (state.statusFilter && !statuses.includes(state.statusFilter)) {
    state.statusFilter = "";
  }
  const current = state.statusFilter;
  sel.innerHTML = `<option value="">全部狀態</option>` + statuses.map((st) =>
    `<option value="${esc(st)}"${st === current ? " selected" : ""}>${esc(st)}</option>`).join("");
  sel.disabled = !statuses.length;
}

function renderTable() {
  const tab = state.tab;
  const searchUsable = !["performance", "raw", "optimize"].includes(tab)
    && !(tab === "snapshots" && state.snapMode === "sched");
  $("searchInput").disabled = !searchUsable;
  $("statusFilter").disabled = ["snapshots", "performance", "raw", "optimize"].includes(tab);
  $("searchInput").placeholder = searchUsable
    ? "輸入名稱 / 狀態 / 主機…" : "呢個分頁唔用搜尋";
  const errBox = $("tabError");
  if (state.errors[tab]) {
    errBox.textContent = `載入失敗：${state.errors[tab]}`;
    errBox.hidden = false;
  } else {
    errBox.hidden = true;
  }
  if (tab === "snapshots") {
    $("tableWrap").hidden = true;
    $("rawWrap").hidden = true;
    $("perfWrap").hidden = true;
    $("optimizeWrap").hidden = true;
    $("snapshotWrap").hidden = false;
    renderSnapshots();
    return;
  }
  if (tab === "optimize") {
    $("tableWrap").hidden = true;
    $("rawWrap").hidden = true;
    $("perfWrap").hidden = true;
    $("snapshotWrap").hidden = true;
    $("optimizeWrap").hidden = false;
    renderOptimize();
    return;
  }
  $("optimizeWrap").hidden = true;
  if (tab === "performance") {
    $("tableWrap").hidden = true;
    $("rawWrap").hidden = true;
    $("snapshotWrap").hidden = true;
    $("perfWrap").hidden = false;
    drawAllCharts();
    return;
  }
  $("snapshotWrap").hidden = true;
  $("perfWrap").hidden = true;
  if (tab === "raw") {
    $("tableWrap").hidden = true;
    $("rawWrap").hidden = false;
    const key = $("rawSelect").value;
    const text = JSON.stringify(state.data[key] ?? state.errors[key] ?? null, null, 2);
    $("rawJson").textContent = text.length > 200000
      ? text.slice(0, 200000) + "\n…（太長，已截斷顯示，唔影響數據本身）"
      : text;
    return;
  }
  $("tableWrap").hidden = false;
  $("rawWrap").hidden = true;

  const query = $("searchInput").value.trim().toLowerCase();
  let rows = rowsOf(tab);
  populateStatusFilter(rows);
  if (state.statusFilter) {
    rows = rows.filter((r) => String(pick(r, ["status", "vmStatus", "state"]))
      === state.statusFilter);
  }
  if (query) rows = rows.filter((r) => searchTextOf(r).includes(query));
  const cols = COLUMNS[tab];
  const sort = state.sortBy[tab];
  if (sort && cols[sort.col]) {
    const [, fn, sortFn] = cols[sort.col];
    const val = (r) => sortFn ? sortFn(r)
      : String(fn(r)).replace(/<[^>]+>/g, "");
    rows = [...rows].sort((a, b) => {
      const va = val(a), vb = val(b);
      const cmp = (typeof va === "number" && typeof vb === "number")
        ? va - vb : String(va).localeCompare(String(vb), "zh-HK",
                                             { numeric: true });
      return cmp * sort.dir;
    });
  }
  if (!rows.length) {
    $("tableWrap").innerHTML = `<p class="hint">冇數據${query ? "（搜尋冇結果）" : ""}。可以去「原始 JSON」睇 VRM 實際回傳咩欄位。</p>`;
    return;
  }
  const head = cols.map(([label], i) => {
    const arrow = sort && sort.col === i ? (sort.dir > 0 ? " ▲" : " ▼") : "";
    return `<th><button type="button" class="th-sort" data-sort-col="${i}"`
      + ` title="撳一下排序，再撳反轉">${esc(label)}${arrow}</button></th>`;
  }).join("");
  const shown = rows.slice(0, 500);
  const body = shown.map((r) => `<tr>${cols.map(([, fn]) => `<td>${fn(r)}</td>`).join("")}</tr>`).join("");
  $("tableWrap").innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
    <p class="hint">共 ${rows.length} 項${rows.length > shown.length ? `，只顯示頭 ${shown.length} 項，用搜尋收窄` : ""}`
    + `${tab === "vms" && state.volumesError ? `；磁碟實際佔用載入失敗：${esc(state.volumesError)}` : ""}</p>`;
}

function renderAll() {
  renderSummary();
  renderTable();
}

async function fetchPaged(siteId, makePath, key, label, seq) {
  // 先攞第一頁知 total，其餘頁平行攞（最多 6 條同時），
  // 600-1000 部 VM 唔使逐頁等。total 唔可信就退回逐頁模式。
  const limit = 100;
  const first = await vrmGet(makePath(0, limit));
  const firstBatch = asList(first, key);
  const total = typeof first.total === "number" ? first.total : null;
  if (total === null || total <= firstBatch.length
      || firstBatch.length < limit) {
    if (total === null && firstBatch.length === limit) {
      // 冇 total：逐頁攞到唔滿一頁或者重複為止
      const all = [...firstBatch];
      const seen = new Set(all.map((v) => pick(v, ["uri", "urn"])).filter(Boolean));
      for (let page = 1; page < 100; page++) {
        const body = await vrmGet(makePath(page * limit, limit));
        const batch = asList(body, key);
        const fresh = batch.filter((v) => !seen.has(pick(v, ["uri", "urn"])));
        fresh.forEach((v) => seen.add(pick(v, ["uri", "urn"])));
        all.push(...fresh);
        if (!batch.length || batch.length < limit || !fresh.length) break;
      }
      return all;
    }
    return firstBatch;
  }
  const pages = Math.ceil(total / limit);
  const results = new Array(pages);
  results[0] = firstBatch;
  let next = 1, done = firstBatch.length;
  async function worker() {
    while (next < pages) {
      const page = next++;
      const body = await vrmGet(makePath(page * limit, limit));
      results[page] = asList(body, key);
      done += results[page].length;
      if ((seq === undefined || seq === state.loadSeq)
          && !(label === "磁碟" && state.loadMainDone)) {
        $("loadStatus").textContent = `載入${label}中… ${Math.min(done, total)}/${total}`;
      }
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(6, pages - 1) }, () => worker()));
  const seen = new Set();
  return results.flat().filter((v) => {
    const id = pick(v, ["uri", "urn"]);
    if (!id || seen.has(id)) return !id;
    seen.add(id);
    return true;
  });
}

async function fetchAllVms(siteId, seq) {
  const site = encodeURIComponent(siteId);
  const vms = await fetchPaged(siteId,
    (offset, limit) => `/service/sites/${site}/vms?limit=${limit}&offset=${offset}&detail=2&isTemplate=false`,
    "vms", "虛擬機", seq);
  return { total: vms.length, vms };
}

async function fetchAllVolumes(siteId, seq) {
  const site = encodeURIComponent(siteId);
  const vols = await fetchPaged(siteId,
    (offset, limit) => `/service/sites/${site}/volumes?limit=${limit}&offset=${offset}`,
    "volumes", "磁碟", seq);
  const map = {};
  for (const vol of vols) {
    if (vol && vol.urn && !map[vol.urn]) map[vol.urn] = vol;
  }
  return map;
}

async function loadSiteResources() {
  if (!state.siteId) return;
  const seq = ++state.loadSeq;
  state.loadMainDone = false;
  const siteIdAtStart = state.siteId;
  $("loadStatus").textContent = "載入中…";
  const site = encodeURIComponent(state.siteId);
  const jobs = {
    vms: () => fetchAllVms(state.siteId, seq),
    hosts: () => vrmGet(`/service/sites/${site}/hosts`),
    clusters: () => vrmGet(`/service/sites/${site}/clusters`),
    datastores: () => vrmGet(`/service/sites/${site}/datastores`),
    tasks: () => vrmGet(`/service/sites/${site}/tasks?limit=50&offset=0`),
  };
  // volumes 失敗唔好拖冧成頁：磁碟實際佔用顯示 - 就算
  fetchAllVolumes(state.siteId, seq).then((map) => {
    if (seq !== state.loadSeq) return;
    state.volumes = map;
    state.volumesError = "";
    if (state.loadMainDone) {
      // 唔好蓋住登入提示（憑證儲存警告等）；只更新載入/更新類狀態
      const cur = $("loadStatus").textContent;
      if (cur.startsWith("載入") || cur.startsWith("最後更新")) {
        $("loadStatus").textContent = `最後更新 ${new Date().toLocaleTimeString("zh-HK")}`;
      }
    }
    if (state.tab === "vms") renderTable();
  }).catch((e) => {
    if (seq !== state.loadSeq) return;
    state.volumes = {};
    state.volumesError = e.message;
    if (state.tab === "vms") renderTable();
  });
  state.errors = {};
  await Promise.all(Object.entries(jobs).map(async ([key, fn]) => {
    try {
      const result = await fn();
      if (seq !== state.loadSeq) return; // 已切去第二個站點，舊結果唔好覆蓋
      state.data[key] = result;
      // 邊樣到邊樣顯示，唔使等齊先出畫面
      if (key === "vms") { populateSnapVmSelect(); populateSchedVms(); }
      if (key === "vms" || key === "hosts") populatePerfEntities();
      renderAll();
    } catch (e) {
      if (seq !== state.loadSeq) return;
      state.data[key] = null;
      state.errors[key] = e.message;
      renderAll();
    }
  }));
  if (seq !== state.loadSeq || siteIdAtStart !== state.siteId) return;
  state.loadMainDone = true;
  $("loadStatus").textContent = `最後更新 ${new Date().toLocaleTimeString("zh-HK")}`;
  state.snapshotsLoadedFor = "";
  state.data.snapshots = null;
  populateSnapVmSelect();
  populatePerfEntities();
  populateSchedVms();
  if (state.tab === "snapshots" && state.snapMode === "sched") loadSchedules();
  sampleLiveUsage();
  state.allSnapLoaded = false;
  state.allSnapshots = [];
  state.selectedSnapUris = new Set();
  if (state.tab === "snapshots" && state.snapMode === "all") loadAllSnapshots();
  renderAll();
  if (state.tab === "snapshots" && state.snapMode === "single") loadSnapshots();
  if (state.tab === "performance") loadPerformance();
}

async function loadSitesAndResources() {
  const flow = ++state.flowSeq;
  const body = await vrmGet("/service/sites");
  if (flow !== state.flowSeq || state.demo) return; // 已登出/轉示範/重新載入，舊結果作廢
  state.data.sites = body;
  state.sites = asList(body, "sites");
  if (!state.sites.length) throw new Error("登入成功，但查唔到任何站點（sites）。請檢查接口用戶權限。");
  const select = $("siteSelect");
  select.innerHTML = state.sites.map((s) => {
    const id = siteIdOf(s);
    const name = pick(s, ["name"]) || id;
    return `<option value="${esc(id)}">${esc(name)}（${esc(id)}）</option>`;
  }).join("");
  // 多站點時預設揀目前站點（isSelf，文件 3.1.2），唔好盲揀清單第一個
  const selfSite = state.sites.find((s) => s && (s.isSelf === true || s.isSelf === "true"));
  state.siteId = selfSite ? siteIdOf(selfSite) : select.value;
  select.value = state.siteId;
  await loadSiteResources();
}

function showDashboard(sessionLabel) {
  $("loginCard").hidden = true;
  $("dashboard").hidden = false;
  $("sessionBox").hidden = false;
  $("sessionInfo").textContent = sessionLabel;
  $("demoBanner").hidden = !state.demo;
}

function showLogin() {
  const cm = $("chartModal");
  if (cm) cm.hidden = true;
  fullChartKey = null;
  state.loadSeq++;
  state.flowSeq++;
  state.sessionSeq++;
  stopKeepalive();
  $("loginCard").hidden = false;
  $("dashboard").hidden = true;
  $("sessionBox").hidden = true;
  state.demo = false;
}

// VRM token 有效期官方文件寫 600,000 ms（10 分鐘）。如果係閒置逾時，
// 定時查詢可以續命；如果係絕對到期，keepalive 收到 401 會即刻
// 帶返登入頁講明，唔好等 demo 中途撳嘢先爆。
let keepaliveTimer = null;
function startKeepalive() {
  stopKeepalive();
  keepaliveTimer = setInterval(async () => {
    if (state.demo || $("dashboard").hidden) return;
    try { await vrmGet("/service/sites"); } catch (_) { /* 401 已由 apiJson 處理 */ }
  }, 4 * 60 * 1000);
}
function stopKeepalive() {
  if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
}

$("loginForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const errBox = $("loginError");
  errBox.hidden = true;
  let baseUrl = $("baseUrl").value.trim().replace(/\/+$/, "");
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
    baseUrl = "https://" + baseUrl + (/:\d+$/.test(baseUrl) ? "" : ":7443");
    $("baseUrl").value = baseUrl;
  }
  if (/:8443(\/|$)/.test(baseUrl) && !state.warned8443) {
    state.warned8443 = true;
    errBox.textContent = "你入咗 8443，嗰個通常係 Portal 網頁 port，API 係 7443。改返 7443 再登入；如果你環境真係用 8443 做 API，再撳多一次登入就會照去。";
    errBox.hidden = false;
    return;
  }
  saveLoginPrefs();
  $("loginBtn").disabled = true;
  $("demoBtn").disabled = true;
  $("loginBtn").textContent = "連接中…";
  try {
    const session = await apiJson("/api/login", {
      method: "POST",
      body: JSON.stringify({
        baseUrl,
        username: $("username").value.trim(),
        password: $("password").value,
        userType: $("userType").value,
        apiVersion: $("apiVersion").value.trim(),
        passwordMode: $("passwordMode").value,
        verifyTls: !$("skipTlsVerify").checked,
        rememberCredentials: $("rememberCredentials").checked,
      }),
    });
    $("password").value = "";
    resetRuntimeState();
    state.demo = false;
    showDashboard(`${session.username} @ ${session.baseUrl}`
      + `（接口版本 ${session.apiVersion}，token 有效期約 `
      + `${Math.round((session.tokenTtlSeconds || 600) / 60)} 分鐘）`);
    $("loadStatus").textContent = "載入資源中…";
    renderAll();
    // 登入提示等載入完先出，唔好俾載入進度/「最後更新」蓋住
    let notice = "";
    if (session.credentialsSaved === "kept-existing") {
      notice = "注意：已儲存嘅無人值守憑證屬於另一個 VRM／用戶，今次冇覆蓋佢。";
    } else if (session.credentialsSaved === "failed") {
      notice = "注意：憑證儲存失敗，無人值守模式未啟用。";
    } else if (session.credentialsSaved) {
      notice = `無人值守憑證已加密儲存（${session.credentialsSaved === "dpapi" ? "Windows DPAPI" : "金鑰檔加密"}），定時快照到鐘會自動登入執行。`;
    }
    if (session.passwordWarning) notice = `注意：${session.passwordWarning}`;
    const sessionAtLogin = state.sessionSeq;
    loadSitesAndResources().then(() => {
      if (notice && state.sessionSeq === sessionAtLogin && !state.demo
          && !$("dashboard").hidden) {
        $("loadStatus").textContent = notice;
      }
    }).catch((e) => {
      if (state.sessionSeq === sessionAtLogin && !state.demo
          && !$("dashboard").hidden) {
        $("loadStatus").textContent = `載入失敗：${e.message}`;
      }
    });
    startKeepalive();
  } catch (e) {
    errBox.textContent = e.message;
    errBox.hidden = false;
  } finally {
    $("password").value = "";
    $("loginBtn").disabled = false;
    $("demoBtn").disabled = false;
    $("loginBtn").textContent = "登入並載入資源";
  }
});

$("baseUrl").addEventListener("input", () => { state.warned8443 = false; });

// 記低 VRM 地址等非敏感登入設定，下次開頁自動填返（唔記密碼）
const LOGIN_PREFS_KEY = "fc-vrm-login-prefs";
function saveLoginPrefs() {
  try {
    localStorage.setItem(LOGIN_PREFS_KEY, JSON.stringify({
      baseUrl: $("baseUrl").value.trim(),
      username: $("username").value.trim(),
      userType: $("userType").value,
      apiVersion: $("apiVersion").value.trim(),
      skipTlsVerify: $("skipTlsVerify").checked,
    }));
  } catch (_) { /* 私隱模式等情況存唔到就算 */ }
}
function restoreLoginPrefs() {
  try {
    const prefs = JSON.parse(localStorage.getItem(LOGIN_PREFS_KEY) || "{}");
    if (prefs.baseUrl) $("baseUrl").value = prefs.baseUrl;
    if (prefs.username) $("username").value = prefs.username;
    if (prefs.userType) $("userType").value = prefs.userType;
    if (prefs.apiVersion) $("apiVersion").value = prefs.apiVersion;
    if (typeof prefs.skipTlsVerify === "boolean") {
      $("skipTlsVerify").checked = prefs.skipTlsVerify;
    }
  } catch (_) { /* 爛資料就用預設 */ }
}
restoreLoginPrefs();

$("demoBtn").addEventListener("click", () => {
  resetRuntimeState();
  state.demo = true;
  state.data = {
    sites: { sites: [{ name: "DemoSite", uri: "/service/sites/DEMO0001", urn: "urn:sites:DEMO0001" }] },
    vms: { total: 10, vms: [
      { name: "web-01", status: "running", cpuUsage: 23.5, memUsage: 61.2, hostName: "CNA-01", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 4 }, memory: { quantityMB: 8192 }, disks: [{ quantityGB: 60, volumeUrn: "urn:sites:DEMO0001:volumes:1", isThin: true }, { quantityGB: 100, volumeUrn: "urn:sites:DEMO0001:volumes:2", isThin: true }] },
        nics: [{ ip: "192.168.10.11" }], uri: "/service/sites/DEMO0001/vms/i-00000001" },
      { name: "db-01", status: "running", cpuUsage: 57.8, memUsage: 78.4, hostName: "CNA-02", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 8 }, memory: { quantityMB: 32768 }, disks: [{ quantityGB: 80, volumeUrn: "urn:sites:DEMO0001:volumes:3" }, { quantityGB: 500, volumeUrn: "urn:sites:DEMO0001:volumes:4" }] },
        nics: [{ ip: "192.168.10.12" }], uri: "/service/sites/DEMO0001/vms/i-00000002" },
      { name: "app-01", status: "running", cpuUsage: 41.2, memUsage: 66.0, hostName: "CNA-01", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 4 }, memory: { quantityMB: 16384 }, disks: [{ quantityGB: 60, volumeUrn: "urn:sites:DEMO0001:volumes:5", isThin: true }, { quantityGB: 200, volumeUrn: "urn:sites:DEMO0001:volumes:6", isThin: true }] },
        nics: [{ ip: "192.168.10.13" }], uri: "/service/sites/DEMO0001/vms/i-00000003" },
      { name: "file-01", status: "running", cpuUsage: 12.4, memUsage: 48.9, hostName: "CNA-03", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 2 }, memory: { quantityMB: 8192 }, disks: [{ quantityGB: 60, volumeUrn: "urn:sites:DEMO0001:volumes:7", isThin: true }, { quantityGB: 1000, volumeUrn: "urn:sites:DEMO0001:volumes:8", isThin: true }] },
        nics: [{ ip: "192.168.10.14" }], uri: "/service/sites/DEMO0001/vms/i-00000004" },
      { name: "mail-01", status: "running", cpuUsage: 33.7, memUsage: 71.5, hostName: "CNA-02", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 4 }, memory: { quantityMB: 16384 }, disks: [{ quantityGB: 60, volumeUrn: "urn:sites:DEMO0001:volumes:9", isThin: true }, { quantityGB: 300, volumeUrn: "urn:sites:DEMO0001:volumes:10", isThin: true }] },
        nics: [{ ip: "192.168.10.15" }], uri: "/service/sites/DEMO0001/vms/i-00000005" },
      { name: "dc-01", status: "running", cpuUsage: 8.9, memUsage: 55.3, hostName: "CNA-03", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 2 }, memory: { quantityMB: 4096 }, disks: [{ quantityGB: 60, volumeUrn: "urn:sites:DEMO0001:volumes:11" }] },
        nics: [{ ip: "192.168.10.10" }], uri: "/service/sites/DEMO0001/vms/i-00000006" },
      { name: "proxy-01", status: "running", cpuUsage: 18.6, memUsage: 44.1, hostName: "CNA-01", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 2 }, memory: { quantityMB: 4096 }, disks: [{ quantityGB: 40, volumeUrn: "urn:sites:DEMO0001:volumes:12", isThin: true }] },
        nics: [{ ip: "192.168.10.16" }], uri: "/service/sites/DEMO0001/vms/i-00000007" },
      { name: "monitor-01", status: "running", cpuUsage: 26.3, memUsage: 59.8, hostName: "CNA-03", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 2 }, memory: { quantityMB: 8192 }, disks: [{ quantityGB: 60, volumeUrn: "urn:sites:DEMO0001:volumes:13", isThin: true }, { quantityGB: 100, volumeUrn: "urn:sites:DEMO0001:volumes:14", isThin: true }] },
        nics: [{ ip: "192.168.10.17" }], uri: "/service/sites/DEMO0001/vms/i-00000008" },
      { name: "test-01", status: "stopped", cpuUsage: 0, memUsage: 0, hostName: "CNA-02", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 2 }, memory: { quantityMB: 4096 }, disks: [{ quantityGB: 40, volumeUrn: "urn:sites:DEMO0001:volumes:15", isThin: true }] },
        nics: [], uri: "/service/sites/DEMO0001/vms/i-00000009" },
      { name: "backup-01", status: "stopped", cpuUsage: 0, memUsage: 0, hostName: "CNA-03", clusterName: "Cluster-A",
        vmConfig: { cpu: { quantity: 4 }, memory: { quantityMB: 8192 }, disks: [{ quantityGB: 60, volumeUrn: "urn:sites:DEMO0001:volumes:16", isThin: true }, { quantityGB: 2000, volumeUrn: "urn:sites:DEMO0001:volumes:17", isThin: true }] },
        nics: [], uri: "/service/sites/DEMO0001/vms/i-00000010" },
    ] },
    hosts: { hosts: [
      { name: "CNA-01", status: "normal", ip: "192.168.1.21", cpuUsedCores: 18, cpuTotalCores: 32,
        memUsedSizeMB: 98304, memTotalSizeMB: 131072, cpuMuxRatio: 1.8, uri: "/service/sites/DEMO0001/hosts/1" },
      { name: "CNA-02", status: "normal", ip: "192.168.1.22", cpuUsedCores: 22, cpuTotalCores: 32,
        memUsedSizeMB: 114688, memTotalSizeMB: 131072, cpuMuxRatio: 2.1, uri: "/service/sites/DEMO0001/hosts/2" },
      { name: "CNA-03", status: "normal", ip: "192.168.1.23", cpuUsedCores: 15, cpuTotalCores: 32,
        memUsedSizeMB: 81920, memTotalSizeMB: 131072, cpuMuxRatio: 1.5, uri: "/service/sites/DEMO0001/hosts/3" },
    ] },
    clusters: { clusters: [
      { name: "Cluster-A", description: "生產集群（3 部 CNA）", uri: "/service/sites/DEMO0001/clusters/10",
        urn: "urn:sites:DEMO0001:clusters:10",
        cpuResource: { totalSizeMHz: 288000 }, memResource: { totalSizeMB: 393216 } },
    ] },
    datastores: { datastores: [
      { name: "DS-SSD-01", status: "normal", capacityGB: 4096, usedSizeGB: 2450, freeSizeGB: 1646,
        uri: "/service/sites/DEMO0001/datastores/1" },
      { name: "DS-HDD-01", status: "normal", capacityGB: 8192, usedSizeGB: 3100, freeSizeGB: 5092,
        uri: "/service/sites/DEMO0001/datastores/2" },
    ] },
    tasks: { tasks: [
      { name: "Start VM web-01", status: "success", progress: 100,
        startTime: new Date(Date.now() - 3600000).toLocaleString("zh-HK"),
        uri: "/service/sites/DEMO0001/tasks/1001" },
    ] },
    snapshots: { rootSnapshots: [
      { name: "before-patch", status: "ready", type: "normal",
        description: "打 patch 之前", createTime: new Date(Date.now() - 86400000).toLocaleString("zh-HK"),
        uri: "/service/sites/DEMO0001/vms/i-00000001/snapshots/1",
        childSnapshots: [
          { name: "after-patch", status: "ready", type: "normal",
            description: "", createTime: new Date(Date.now() - 82800000).toLocaleString("zh-HK"),
            uri: "/service/sites/DEMO0001/vms/i-00000001/snapshots/2",
            childSnapshots: [] },
        ] },
      { name: "backup-20261217", status: "ready", type: "CBTbackup",
        description: "備份系統快照（示範鎖定）", createTime: new Date(Date.now() - 7200000).toLocaleString("zh-HK"),
        uri: "/service/sites/DEMO0001/vms/i-00000001/snapshots/3",
        childSnapshots: [] },
    ] },
  };
  state.demoSnapshots = {
    "/service/sites/DEMO0001/vms/i-00000001": state.data.snapshots,
    "/service/sites/DEMO0001/vms/i-00000002": { rootSnapshots: [
      { name: "before-upgrade", status: "ready", type: "normal",
        description: "升級資料庫之前",
        createTime: new Date(Date.now() - 172800000).toLocaleString("zh-HK"),
        uri: "/service/sites/DEMO0001/vms/i-00000002/snapshots/1", childSnapshots: [] },
      { name: "weekly-keep", status: "ready", type: "normal", description: "",
        createTime: new Date(Date.now() - 43200000).toLocaleString("zh-HK"),
        uri: "/service/sites/DEMO0001/vms/i-00000002/snapshots/2", childSnapshots: [] },
    ] },
    "/service/sites/DEMO0001/vms/i-00000003": { rootSnapshots: [
      { name: "clean-install", status: "ready", type: "normal",
        description: "全新安裝", createTime: new Date(Date.now() - 259200000).toLocaleString("zh-HK"),
        uri: "/service/sites/DEMO0001/vms/i-00000003/snapshots/1", childSnapshots: [] },
    ] },
  };
  state.volumes = {
    "urn:sites:DEMO0001:volumes:1": { volProvisionSize: 22528, userUsedSize: 20480, isThin: true },
    "urn:sites:DEMO0001:volumes:2": { volProvisionSize: 71680, userUsedSize: 66560, isThin: true },
    "urn:sites:DEMO0001:volumes:3": { volProvisionSize: 81920, userUsedSize: 73728 },
    "urn:sites:DEMO0001:volumes:4": { volProvisionSize: 512000, userUsedSize: 460800 },
    "urn:sites:DEMO0001:volumes:5": { volProvisionSize: 35840, userUsedSize: 32768, isThin: true },
    "urn:sites:DEMO0001:volumes:6": { volProvisionSize: 122880, userUsedSize: 112640, isThin: true },
    "urn:sites:DEMO0001:volumes:7": { volProvisionSize: 28672, userUsedSize: 25600, isThin: true },
    "urn:sites:DEMO0001:volumes:8": { volProvisionSize: 655360, userUsedSize: 624640, isThin: true },
    "urn:sites:DEMO0001:volumes:9": { volProvisionSize: 40960, userUsedSize: 38912, isThin: true },
    "urn:sites:DEMO0001:volumes:10": { volProvisionSize: 215040, userUsedSize: 202752, isThin: true },
    "urn:sites:DEMO0001:volumes:11": { volProvisionSize: 61440, userUsedSize: 41984 },
    "urn:sites:DEMO0001:volumes:12": { volProvisionSize: 15360, userUsedSize: 13312, isThin: true },
    "urn:sites:DEMO0001:volumes:13": { volProvisionSize: 33792, userUsedSize: 30720, isThin: true },
    "urn:sites:DEMO0001:volumes:14": { volProvisionSize: 59392, userUsedSize: 53248, isThin: true },
    "urn:sites:DEMO0001:volumes:15": { volProvisionSize: 6144, userUsedSize: 5120, isThin: true },
    "urn:sites:DEMO0001:volumes:16": { volProvisionSize: 30720, userUsedSize: 28672, isThin: true },
    "urn:sites:DEMO0001:volumes:17": { volProvisionSize: 1280000, userUsedSize: 1228800, isThin: true },
  };
  state.errors = {};
  state.sites = state.data.sites.sites;
  state.siteId = "DEMO0001";
  $("siteSelect").innerHTML = `<option value="DEMO0001">DemoSite（DEMO0001）</option>`;
  $("loadStatus").textContent = "示範數據";
  state.snapshotsLoadedFor = "";
  populateSnapVmSelect();
  populatePerfEntities();
  sampleLiveUsage();
  showDashboard("示範模式");
  renderAll();
  loadSnapshots();
  if (state.tab === "performance") loadPerformance();
});

$("logoutBtn").addEventListener("click", async () => {
  stopPerfTimer();
  if (!state.demo) {
    try { await apiJson("/api/logout", { method: "POST", body: "{}" }); } catch (_) { /* 照登出 */ }
  }
  resetRuntimeState();
  showLogin();
});

$("refreshBtn").addEventListener("click", async () => {
  if (state.demo) {
    sampleLiveUsage();
    renderAll();
    if (state.tab === "snapshots" && state.snapMode === "all") loadAllSnapshots();
    else if (state.tab === "snapshots") loadSnapshots();
    if (state.tab === "performance") loadPerformance();
    return;
  }
  try { await loadSitesAndResources(); }
  catch (e) { $("loadStatus").textContent = `重新整理失敗：${e.message}`; }
});

$("siteSelect").addEventListener("change", async () => {
  state.siteId = $("siteSelect").value;
  state.allSnapLoadSeq++;
  state.allSnapLoading = false;
  state.allSnapLoaded = false;
  $("snapAllCancelBtn").hidden = true;
  $("snapAllRefreshBtn").disabled = false;
  if (!state.demo) await loadSiteResources();
});

$("searchInput").addEventListener("input", () => {
  renderTable();
  if (state.tab === "snapshots" && state.snapMode === "all") renderAllSnapshots();
});
$("statusFilter").addEventListener("change", () => {
  state.statusFilter = $("statusFilter").value;
  renderTable();
});
$("tableWrap").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-sort-col]");
  if (!btn) return;
  const col = Number(btn.dataset.sortCol);
  const cur = state.sortBy[state.tab];
  state.sortBy[state.tab] = (cur && cur.col === col)
    ? { col, dir: -cur.dir } : { col, dir: 1 };
  renderTable();
});
$("rawSelect").addEventListener("change", renderTable);
$("copyRawBtn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("rawJson").textContent);
    $("copyRawBtn").textContent = "已複製";
    setTimeout(() => { $("copyRawBtn").textContent = "複製 JSON"; }, 1500);
  } catch (_) { /* clipboard 唔可用就算 */ }
});

$("tabs").addEventListener("click", (ev) => {
  const btn = ev.target.closest("button[data-tab]");
  if (!btn) return;
  if (!$("chartModal").hidden) closeChartFull();
  state.tab = btn.dataset.tab;
  $("searchInput").value = "";
  state.statusFilter = "";
  $("statusFilter").value = "";
  for (const b of $("tabs").querySelectorAll("button")) b.classList.toggle("active", b === btn);
  renderTable();
  if (state.tab === "snapshots" && state.snapMode === "all"
      && !state.allSnapLoaded && !state.allSnapLoading) {
    loadAllSnapshots();
  } else if (state.tab === "snapshots" && state.snapshotsLoadedFor !== state.snapVmUri) {
    loadSnapshots();
  }
  if (state.tab === "performance") {
    loadPerformance();
    startPerfTimer();
  } else {
    stopPerfTimer();
  }
});

// ---------- 快照管理 ----------
function vmUriOf(vm) {
  const uri = pick(vm, ["uri"]);
  if (uri) return String(uri).replace(/\/+$/, "");
  const id = pick(vm, ["id", "vmId", "uuid"]);
  return id && state.siteId ? `/service/sites/${state.siteId}/vms/${id}` : "";
}

function currentSnapVm() {
  return rowsOf("vms").find((v) => vmUriOf(v) === state.snapVmUri) || null;
}

function defaultSnapName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `snap-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function populateSnapVmSelect() {
  const vms = rowsOf("vms");
  const select = $("snapVmSelect");
  const previous = state.snapVmUri;
  select.innerHTML = vms.map((v) => {
    const uri = vmUriOf(v);
    const name = pick(v, ["name", "vmName"]) || uri;
    const status = pick(v, ["status", "state"]);
    return `<option value="${esc(uri)}">${esc(name)}${status ? `（${esc(status)}）` : ""}</option>`;
  }).join("");
  state.snapVmUri = vms.some((v) => vmUriOf(v) === previous)
    ? previous : (vms.length ? vmUriOf(vms[0]) : "");
  select.value = state.snapVmUri;
  if (!$("snapName").value) $("snapName").value = defaultSnapName();
}

function flattenSnapshots(body) {
  const out = [];
  const walk = (snap, depth) => {
    if (!snap || typeof snap !== "object" || out.length >= 200) return;
    out.push({ ...snap, _depth: depth });
    const children = snap.childSnapshots || snap.children || [];
    if (Array.isArray(children)) children.forEach((c) => walk(c, depth + 1));
  };
  if (Array.isArray(body)) body.forEach((s) => walk(s, 0));
  else if (body && Array.isArray(body.rootSnapshots)) body.rootSnapshots.forEach((s) => walk(s, 0));
  else if (body && Array.isArray(body.snapshots)) body.snapshots.forEach((s) => walk(s, 0));
  return out;
}

function isBackupSnapshot(snap) {
  return ["backup", "cbtbackup", "secure"].includes(String(pick(snap, ["type"])).toLowerCase());
}

function logOp(text) {
  state.opLog.unshift(`${new Date().toLocaleTimeString("zh-HK")} ${text}`);
  $("opLog").innerHTML = state.opLog.slice(0, 30)
    .map((line) => `<li>${esc(line)}</li>`).join("");
}

function renderSnapshots() {
  const vm = currentSnapVm();
  const wrap = $("snapTableWrap");
  $("snapCreateBtn").disabled = !vm || state.snapOpBusy;
  if (!vm) {
    wrap.innerHTML = `<p class="hint">未有 VM 可揀。先登入並載入虛擬機，或者用示範數據。</p>`;
    return;
  }
  if (state.errors.snapshots) {
    wrap.innerHTML = `<div class="error">載入快照失敗：${esc(state.errors.snapshots)}</div>`;
    return;
  }
  if (state.snapshotsLoadedFor !== state.snapVmUri) {
    wrap.innerHTML = `<p class="hint">撳「重新整理快照」載入 ${esc(pick(vm, ["name"]))} 嘅快照。</p>`;
    return;
  }
  const query = $("searchInput").value.trim().toLowerCase();
  let snaps = flattenSnapshots(state.data.snapshots);
  if (query) snaps = snaps.filter((s) => JSON.stringify(s).toLowerCase().includes(query));
  if (!snaps.length) {
    wrap.innerHTML = `<p class="hint">呢部 VM 冇快照${query ? "（搜尋冇結果）" : ""}。</p>`;
    return;
  }
  const rows = snaps.map((s) => {
    const uri = pick(s, ["uri"]);
    const name = pick(s, ["name", "snapshotName"]);
    const backup = isBackupSnapshot(s);
    const indent = `<span class="snap-indent">${"└─ ".repeat(s._depth)}</span>`;
    const actions = backup
      ? `<span class="hint">備份快照，已鎖定</span>`
      : !uri
      ? `<span class="hint">冇 URI，唔可以操作</span>`
      : `<button type="button" class="small" data-snap-action="restore"
           data-uri="${esc(uri)}" data-name="${esc(name)}">還原</button>
         <button type="button" class="small danger-outline" data-snap-action="delete"
           data-uri="${esc(uri)}" data-name="${esc(name)}">刪除</button>`;
    return `<tr>
      <td>${indent}${esc(name)}</td>
      <td>${statusPill(pick(s, ["status", "state"]))}</td>
      <td>${esc(pick(s, ["type"]) || "normal")}</td>
      <td>${esc(pick(s, ["createTime", "creationTime", "createdTime", "time"]))}</td>
      <td>${esc(pick(s, ["description", "desc"]))}</td>
      <td><span class="mono">${esc(uri)}</span></td>
      <td>${actions}</td>
    </tr>`;
  }).join("");
  wrap.innerHTML = `<table><thead><tr>
    <th>名稱</th><th>狀態</th><th>類型</th><th>建立時間</th><th>描述</th><th>URI</th><th>操作</th>
    </tr></thead><tbody>${rows}</tbody></table>
    <p class="hint">共 ${snaps.length} 個快照（樹狀顯示，子快照會縮排）</p>`;
}

let snapLoadSeq = 0;
async function loadSnapshots() {
  const seq = ++snapLoadSeq;
  const vm = currentSnapVm();
  const uriAtStart = state.snapVmUri;
  if (!vm || !uriAtStart) { renderSnapshots(); return; }
  $("snapMessage").textContent = "載入快照中…";
  try {
    let body;
    if (state.demo) {
      body = state.demoSnapshots[uriAtStart]
        || (state.demoSnapshots[uriAtStart] = { rootSnapshots: [] });
    } else {
      body = await vrmGet(`${uriAtStart}/snapshots`);
    }
    if (seq !== snapLoadSeq || uriAtStart !== state.snapVmUri) return;
    state.data.snapshots = body;
    delete state.errors.snapshots;
    state.snapshotsLoadedFor = uriAtStart;
    $("snapMessage").textContent =
      `${pick(vm, ["name"])}：${flattenSnapshots(state.data.snapshots).length} 個快照`
      + `（${new Date().toLocaleTimeString("zh-HK")} 更新）`;
  } catch (e) {
    if (seq !== snapLoadSeq || uriAtStart !== state.snapVmUri) return;
    state.errors.snapshots = e.message;
    state.snapshotsLoadedFor = uriAtStart;
    $("snapMessage").textContent = "";
  }
  renderSummary();
  if (state.tab === "snapshots") renderSnapshots();
  if (state.tab === "raw") renderTable();
}


// ---------- 定時快照排程 ----------
function populateSchedVms() {
  const sel = $("schedVms");
  const chosen = new Set([...sel.selectedOptions].map((o) => o.value));
  sel.innerHTML = rowsOf("vms").map((vm) => {
    const uri = vmUriOf(vm);
    const id = uri.split("/").pop();
    const name = pick(vm, ["name", "vmName"]) || id;
    return `<option value="${esc(id)}" data-name="${esc(name)}"`
      + `${chosen.has(id) ? " selected" : ""}>${esc(name)}</option>`;
  }).join("");
}

function schedFreqText(s) {
  if (s.freq === "hourly") return `每小時 :${String(s.time).slice(3)}`;
  if (s.freq === "weekly") {
    return `每星期${"一二三四五六日"[s.weekday] || ""} ${s.time}`;
  }
  return `每日 ${s.time}`;
}

function fmtTs(ts) {
  return ts ? new Date(ts * 1000).toLocaleString("zh-HK") : "-";
}

function renderSchedules() {
  populateSchedVms();
  const items = state.schedules || [];
  if (!items.length) {
    $("schedTableWrap").innerHTML =
      "<p class=\"hint\">暫時冇排程。填上面表格新增第一個。</p>";
    return;
  }
  const rows = items.map((s) => `<tr>
    <td>${esc(s.name)}</td>
    <td>${esc((Array.isArray(s.vms) ? s.vms : [])
      .map((v) => (v && v.name) || "").join("、"))}</td>
    <td>${esc(schedFreqText(s))}</td>
    <td>${Number(s.keep) ? `保留 ${esc(Number(s.keep))} 個` : "唔自動刪"}</td>
    <td>${s.enabled ? "啟用" : "停用"}</td>
    <td>${s.enabled ? esc(fmtTs(s.nextRun)) : "-"}</td>
    <td>${s.lastRun ? `${esc(fmtTs(s.lastRun))}<br>${esc(s.lastMessage || "")}` : "未執行過"}</td>
    <td>
      <button type="button" data-sched-action="run" data-id="${esc(s.id)}">立即執行</button>
      <button type="button" data-sched-action="${s.enabled ? "disable" : "enable"}" data-id="${esc(s.id)}">${s.enabled ? "停用" : "啟用"}</button>
      <button type="button" class="danger" data-sched-action="delete" data-id="${esc(s.id)}">刪除</button>
    </td></tr>`).join("");
  $("schedTableWrap").innerHTML = `<table><thead><tr>
    <th>排程名</th><th>VM</th><th>頻率</th><th>保留</th><th>狀態</th>
    <th>下次執行</th><th>上次結果</th><th>操作</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

async function loadCredStatus() {
  if (state.demo) {
    $("credStatus").textContent = "示範模式：冇儲存任何憑證。";
    $("credDeleteBtn").hidden = true;
    return;
  }
  try {
    const st = await apiJson("/api/credentials");
    if (st.saved) {
      $("credStatus").textContent =
        `無人值守憑證：已加密儲存（${st.username} @ ${st.baseUrl}，`
        + `${st.method === "dpapi" ? "Windows DPAPI" : "金鑰檔加密"}）。`
        + "到鐘會自動登入執行，唔使保持登入。";
      $("credDeleteBtn").hidden = false;
    } else {
      $("credStatus").textContent =
        "無人值守憑證：未儲存。登出後重新登入並剔「記住憑證」即可啟用；"
        + "未啟用時排程要保持登入先執行到。";
      $("credDeleteBtn").hidden = true;
    }
  } catch (_) { /* 狀態攞唔到唔阻排程清單 */ }
}

$("credDeleteBtn").addEventListener("click", async () => {
  if (!window.confirm("刪除已儲存嘅無人值守憑證？之後排程要保持登入先執行到。")) return;
  try {
    await apiJson("/api/credentials/delete", { method: "POST", body: "{}" });
    $("schedMessage").textContent = "已刪除儲存憑證。";
  } catch (e) {
    $("schedMessage").textContent = `刪除憑證失敗：${e.message}`;
  }
  loadCredStatus();
});

async function loadSchedules() {
  loadCredStatus();
  if (state.demo) { renderSchedules(); return; }
  try {
    const body = await apiJson("/api/schedules");
    state.schedules = body.schedules || [];
  } catch (e) {
    $("schedMessage").textContent = `載入排程失敗：${e.message}`;
  }
  renderSchedules();
}

$("schedFreq").addEventListener("change", () => {
  $("schedWeekdayWrap").hidden = $("schedFreq").value !== "weekly";
});
$("schedRefreshBtn").addEventListener("click", loadSchedules);

$("schedForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if ($("schedCreateBtn").disabled) return;
  $("schedCreateBtn").disabled = true;
  try { await submitSchedule(); }
  finally { $("schedCreateBtn").disabled = false; }
});

async function submitSchedule() {
  const vms = [...$("schedVms").selectedOptions].map((o) => ({
    id: o.value, name: o.dataset.name || o.value,
  }));
  if (!vms.length) {
    $("schedMessage").textContent = "請至少揀一部 VM（按住 Ctrl／Cmd 可多選）。";
    return;
  }
  const payload = {
    name: $("schedName").value.trim(), siteId: state.siteId, vms,
    freq: $("schedFreq").value, time: $("schedTime").value,
    weekday: Number($("schedWeekday").value),
    snapshotType: $("schedType").value,
    keep: Number($("schedKeep").value),
  };
  try {
    if (state.demo) {
      state.schedules.push({
        ...payload, id: `demo-${Date.now()}`, enabled: true,
        nextRun: Date.now() / 1000 + 3600, lastRun: 0,
        lastMessage: "", runCount: 0,
      });
      $("schedMessage").textContent =
        "示範模式：排程已加入清單（唔會真執行，撳「立即執行」可睇模擬結果）。";
    } else {
      await apiJson("/api/schedules", {
        method: "POST", body: JSON.stringify(payload),
      });
      $("schedMessage").textContent =
        "排程已建立。記住：server.py 要開住；儲存咗憑證就會自動登入執行。";
      await loadSchedules();
    }
    renderSchedules();
  } catch (e) {
    $("schedMessage").textContent = `新增排程失敗：${e.message}`;
  }
}

$("schedTableWrap").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("[data-sched-action]");
  if (!btn) return;
  const action = btn.dataset.schedAction;
  const id = btn.dataset.id;
  const sched = (state.schedules || []).find((s) => s.id === id);
  if (action === "delete"
      && !window.confirm(`刪除排程「${sched ? sched.name : id}」？已建立嘅快照唔會受影響。`)) {
    return;
  }
  const allBtns = [...$("schedTableWrap").querySelectorAll("[data-sched-action]")];
  allBtns.forEach((b) => { b.disabled = true; });
  try {
    if (state.demo) {
      if (action === "delete") {
        state.schedules = state.schedules.filter((s) => s.id !== id);
      } else if (action === "run" && sched) {
        sched.lastRun = Date.now() / 1000;
        sched.lastMessage = sched.vms.map((v) =>
          `${v.name}：已建立 ${sched.name}-示範`).join("；");
        $("schedMessage").textContent = "示範模式：模擬執行完成。";
      } else if (sched) {
        sched.enabled = action === "enable";
      }
    } else {
      const body = await apiJson("/api/schedules/action", {
        method: "POST", body: JSON.stringify({ action, id }),
      });
      if (action === "run") {
        $("schedMessage").textContent = body.message || "已執行。";
        state.allSnapLoaded = false;
      }
      await loadSchedules();
    }
    renderSchedules();
  } catch (e) {
    $("schedMessage").textContent = `操作失敗：${e.message}`;
  } finally {
    allBtns.forEach((b) => { b.disabled = false; });
  }
});


// ---------- 全部 VM 快照清單 + 批量刪除 ----------
function setSnapMode(mode) {
  state.snapMode = mode;
  $("snapAllWrap").hidden = mode !== "all";
  $("snapSingleWrap").hidden = mode !== "single";
  $("snapSchedWrap").hidden = mode !== "sched";
  $("snapModeSingleBtn").classList.toggle("primary", mode === "single");
  $("snapModeAllBtn").classList.toggle("primary", mode === "all");
  $("snapModeSchedBtn").classList.toggle("primary", mode === "sched");
  if (mode === "all") {
    if (!state.allSnapLoaded && !state.allSnapLoading) loadAllSnapshots();
    else renderAllSnapshots();
  } else if (mode === "sched") {
    loadSchedules();
  } else {
    renderSnapshots();
  }
}
$("snapModeSingleBtn").addEventListener("click", () => setSnapMode("single"));
$("snapModeAllBtn").addEventListener("click", () => setSnapMode("all"));
$("snapModeSchedBtn").addEventListener("click", () => setSnapMode("sched"));
$("snapAllRefreshBtn").addEventListener("click", () => loadAllSnapshots());
$("snapAllCancelBtn").addEventListener("click", () => {
  state.allSnapLoadSeq++;
  state.allSnapLoading = false;
  $("snapAllCancelBtn").hidden = true;
  $("snapAllRefreshBtn").disabled = false;
  $("snapAllStatus").textContent = "已取消載入。撳「重新載入全部快照」再試。";
  renderAllSnapshots();
});

// 站點級一次過攞所有快照：官方 FusionCompute 8.9.0 VRM APIs 文件
// 3.4.34 有 batchquerysnapshot 接口（見 trySiteSnapshots）。
// 接口失敗先跌返逐部 VM 查做保底。
function parseSiteSnapshots(body, vms) {
  const byId = new Map();
  for (const vm of vms) {
    const uri = vmUriOf(vm);
    const id = uri.split("/").pop();
    byId.set(id, { vmUri: uri, vmName: pick(vm, ["name", "vmName"]) || uri });
  }
  const rows = [];
  const seen = new Set();
  const walk = (node, ctx, depth) => {
    if (!node || typeof node !== "object" || rows.length >= 5000) return;
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, ctx, depth));
      return;
    }
    let nextCtx = ctx;
    const ctxVmName = pick(node, ["vmName", "virtualMachineName"]);
    let ctxVmUri = pick(node, ["vmUri", "vmURI"]);
    const vmUrn = pick(node, ["vmUrn"]);
    if (vmUrn) {
      const vmId = String(vmUrn).split(":").pop();
      const knownVm = byId.get(vmId);
      if (knownVm) {
        ctxVmUri = ctxVmUri || knownVm.vmUri;
        if (!ctxVmName) nextCtx = { vmName: knownVm.vmName, vmUri: ctxVmUri };
      }
    }
    if (ctxVmName || ctxVmUri) {
      nextCtx = { vmName: ctxVmName || nextCtx.vmName, vmUri: ctxVmUri || nextCtx.vmUri };
    }
    const uri = pick(node, ["uri"]);
    const name = pick(node, ["name", "snapshotName"]);
    if (uri && name && String(uri).includes("/snapshots/") && !seen.has(uri)) {
      seen.add(uri);
      const vmIdFromUri = (String(uri).match(/\/vms\/([^/]+)\/snapshots\//) || [])[1];
      const known = vmIdFromUri ? byId.get(vmIdFromUri) : null;
      rows.push({
        vmUri: nextCtx.vmUri || (known && known.vmUri) || "",
        vmName: nextCtx.vmName || pick(node, ["vmName"])
          || (known && known.vmName) || vmIdFromUri || "未知 VM",
        snap: { ...node, _depth: depth },
      });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "childSnapshots" || key === "children") {
        walk(value, nextCtx, depth + 1);
      } else if (value && typeof value === "object") {
        walk(value, nextCtx, depth);
      }
    }
  };
  walk(body, { vmName: "", vmUri: "" }, 0);
  return rows;
}

async function trySiteSnapshots(vms, seq) {
  // 官方 8.9 文件 3.4.34「Querying information about all VM snapshots
  // at a site」：GET /service/sites/{site_id}/action/batchquerysnapshot
  // ?limit=&offset=，回傳 {total, vmSnapshots:[{vmUrn, urn, uri, name,
  // type, description, createTime, status, snapProvisionSize, ...}]}
  const siteId = encodeURIComponent(state.siteId);
  // 文件 3.4.34：limit 預設 50，冇寫上限；total 係「VM 總數」唔係快照數，
  // 分頁單位含糊。所以用文件預設 50，逐頁攞到空頁/冇新快照先停，
  // 唔好用 total 判斷完未完（會漏快照）。
  const limit = 50;
  const attempts = [];
  const allRows = [];
  const seenUris = new Set();
  try {
    for (let page = 0; page < 200; page++) {
      if (seq !== state.allSnapLoadSeq) return null;
      const offset = page * limit;
      const url = `/service/sites/${siteId}/action/batchquerysnapshot`
        + `?limit=${limit}&offset=${offset}`;
      const body = await vrmGet(url);
      const list = (body && (body.vmSnapshots || body.vmSnapShots)) || [];
      const rows = parseSiteSnapshots({ snapshots: list }, vms)
        .filter((row) => {
          const uri = pick(row.snap, ["uri"]);
          if (!uri || seenUris.has(uri)) return false;
          seenUris.add(uri);
          return true;
        });
      attempts.push(`${url} → total(VM數)=${body && body.total}，`
        + `本頁 ${Array.isArray(list) ? list.length : 0} 個快照，新增 ${rows.length}`);
      allRows.push(...rows);
      if (Array.isArray(list) && list.length && !rows.length
          && !allRows.length) {
        // 有回傳但一頁都解析唔到（URI 格式唔同預期）：唔好當零快照，
        // 跌返逐部 VM 查。
        attempts.push("回傳解析唔到任何快照，改為逐部 VM 查");
        return { rows: null, attempts, url: "" };
      }
      if (!Array.isArray(list) || !list.length || !rows.length) break;
    }
    // 就算零快照都係可信結果，唔使再逐部 VM 查。
    return { rows: allRows, attempts,
             url: `/service/sites/${siteId}/action/batchquerysnapshot` };
  } catch (e) {
    attempts.push(`GET /service/sites/${siteId}/action/batchquerysnapshot`
      + ` → HTTP ${e.status || "?"} ${e.message}`);
    if (e.status === 401) throw e;
    return { rows: null, attempts, url: "" };
  }
}

function finishAllSnapshots(results, errors, vmCount, sourceLabel) {
  results.sort((a, b) => a.vmName.localeCompare(b.vmName)
    || String(pick(a.snap, ["createTime", "creationTime"]) || "")
      .localeCompare(String(pick(b.snap, ["createTime", "creationTime"]) || "")));
  state.allSnapshots = results;
  state.allSnapErrors = errors;
  state.allSnapLoaded = true;
  state.allSnapLoading = false;
  $("snapAllCancelBtn").hidden = true;
  $("snapAllRefreshBtn").disabled = false;
  $("snapAllStatus").textContent =
    `${vmCount} 部 VM，共 ${results.length} 個快照｜來源：${sourceLabel}`
    + (errors.length ? `；${errors.length} 部 VM 載入失敗` : "")
    + `（${new Date().toLocaleTimeString("zh-HK")} 更新）`;
  $("snapAllAttempts").innerHTML = state.allSnapAttempts
    .map((a) => `<li>${esc(a)}</li>`).join("");
  renderAllSnapshots();
}

async function loadAllSnapshots() {
  if (state.allSnapLoading || state.snapOpBusy) return;
  const vms = rowsOf("vms").filter((v) => vmUriOf(v));
  if (!vms.length) {
    $("snapAllStatus").textContent = "未有 VM。先登入並載入虛擬機，或者用示範數據。";
    state.allSnapshots = [];
    state.allSnapLoaded = true;
    renderAllSnapshots();
    return;
  }
  const seq = ++state.allSnapLoadSeq;
  state.allSnapLoading = true;
  state.selectedSnapUris = new Set();
  $("snapAllCancelBtn").hidden = false;
  $("snapAllRefreshBtn").disabled = true;
  $("snapAllStatus").textContent = "用 batchquerysnapshot 一次過載入全部快照…";
  try {
    let siteResult = null;
    if (state.demo) {
      const body = { snapshots: vms.flatMap((vm) => {
        const vmUri = vmUriOf(vm);
        const tree = state.demoSnapshots[vmUri] || { rootSnapshots: [] };
        return flattenSnapshots(tree).map((snap) => ({
          ...snap, vmName: pick(vm, ["name"]), vmUri,
        }));
      }) };
      siteResult = {
        rows: parseSiteSnapshots(body, vms),
        attempts: ["示範模式：模擬 batchquerysnapshot 一次過回傳全部快照"],
        url: "demo",
      };
    } else {
      siteResult = await trySiteSnapshots(vms, seq);
    }
    if (seq !== state.allSnapLoadSeq) return;
    if (siteResult && siteResult.rows) {
      state.allSnapAttempts = siteResult.attempts;
      finishAllSnapshots(siteResult.rows, [], vms.length,
        "batchquerysnapshot 一次過載入（官方接口）");
      return;
    }
    state.allSnapAttempts = (siteResult && siteResult.attempts) || [];
    state.allSnapAttempts.push("batchquerysnapshot 唔可用，改為逐部 VM 查");
  } catch (e) {
    if (seq !== state.allSnapLoadSeq) return;
    state.allSnapLoading = false;
    $("snapAllCancelBtn").hidden = true;
    $("snapAllRefreshBtn").disabled = false;
    $("snapAllStatus").textContent = `載入全部快照失敗：${e.message}`;
    renderAllSnapshots();
    return;
  }
  const results = [];
  const errors = [];
  let done = 0;
  $("snapAllCancelBtn").hidden = false;
  $("snapAllRefreshBtn").disabled = true;
  const updateProgress = () => {
    $("snapAllStatus").textContent =
      `載入全部快照中… ${done}/${vms.length} 部 VM`;
  };
  updateProgress();
  let index = 0;
  const worker = async () => {
    while (index < vms.length) {
      if (seq !== state.allSnapLoadSeq) return;
      const vm = vms[index++];
      const vmUri = vmUriOf(vm);
      const vmName = pick(vm, ["name", "vmName"]) || vmUri;
      try {
        const body = state.demo
          ? (state.demoSnapshots[vmUri]
             || (state.demoSnapshots[vmUri] = { rootSnapshots: [] }))
          : await vrmGet(`${vmUri}/snapshots`);
        if (seq !== state.allSnapLoadSeq) return;
        for (const snap of flattenSnapshots(body)) {
          results.push({ vmUri, vmName, snap });
        }
      } catch (e) {
        if (seq !== state.allSnapLoadSeq) return;
        errors.push({ vmName, message: e.message });
      }
      done++;
      if (seq === state.allSnapLoadSeq) updateProgress();
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, vms.length) }, worker));
  if (seq !== state.allSnapLoadSeq) return; // 已取消或已登出
  finishAllSnapshots(results, errors, vms.length, "逐部 VM 查");
}

function visibleAllSnapshots() {
  const query = $("searchInput").value.trim().toLowerCase();
  if (!query) return state.allSnapshots;
  return state.allSnapshots.filter((row) =>
    row.vmName.toLowerCase().includes(query)
    || JSON.stringify(row.snap).toLowerCase().includes(query));
}

function renderAllSnapshots() {
  const wrap = $("snapAllTableWrap");
  if (!wrap) return;
  const rows = visibleAllSnapshots();
  const deletable = rows.filter((row) =>
    pick(row.snap, ["uri"]) && !isBackupSnapshot(row.snap));
  const selectedVisible = deletable.filter((row) =>
    state.selectedSnapUris.has(pick(row.snap, ["uri"]))).length;
  const deleteBtn = $("snapDeleteSelectedBtn");
  deleteBtn.disabled = !state.selectedSnapUris.size
    || state.snapOpBusy || state.allSnapLoading;
  deleteBtn.textContent = `刪除已選（${state.selectedSnapUris.size}）`;
  if (!state.allSnapLoaded && !state.allSnapLoading) {
    wrap.innerHTML = `<p class="hint">撳「重新載入全部快照」載入所有 VM 嘅快照。</p>`;
    return;
  }
  if (!rows.length) {
    wrap.innerHTML = `<p class="hint">${state.allSnapLoading
      ? "載入中…" : "冇快照（或者搜尋冇結果）。"}</p>`
      + renderAllSnapErrors();
    return;
  }
  const body = rows.map((row) => {
    const s = row.snap;
    const uri = pick(s, ["uri"]);
    const backup = isBackupSnapshot(s);
    const checkbox = backup
      ? `<span class="hint" title="備份快照已鎖定">鎖定</span>`
      : !uri
      ? `<span class="hint">冇 URI</span>`
      : `<input type="checkbox" data-all-snap-check value="${esc(uri)}"
           ${state.selectedSnapUris.has(uri) ? "checked" : ""}
           ${state.snapOpBusy ? "disabled" : ""} aria-label="選擇快照 ${esc(pick(s, ["name"]))}">`;
    const indent = `<span class="snap-indent">${"└─ ".repeat(s._depth || 0)}</span>`;
    return `<tr>
      <td>${checkbox}</td>
      <td>${esc(row.vmName)}</td>
      <td>${indent}${esc(pick(s, ["name", "snapshotName"]))}</td>
      <td>${statusPill(pick(s, ["status", "state"]))}</td>
      <td>${esc(pick(s, ["type"]) || "normal")}</td>
      <td>${esc(pick(s, ["createTime", "creationTime", "createdTime", "time"]))}</td>
      <td>${pick(s, ["snapProvisionSize"]) !== ""
        ? `${esc(pick(s, ["snapProvisionSize"]))} MB` : "-"}</td>
      <td>${esc(pick(s, ["description", "desc"]))}</td>
    </tr>`;
  }).join("");
  const allChecked = deletable.length > 0 && selectedVisible === deletable.length;
  wrap.innerHTML = `<table><thead><tr>
    <th><input type="checkbox" id="snapAllSelectAll" ${allChecked ? "checked" : ""}
      ${state.snapOpBusy || state.allSnapLoading ? "disabled" : ""}
      aria-label="全選可刪除快照"></th>
    <th>VM</th><th>快照名稱</th><th>狀態</th><th>類型</th><th>建立時間（UTC）</th><th>佔用</th><th>描述</th>
    </tr></thead><tbody>${body}</tbody></table>
    <p class="hint">顯示 ${rows.length} 個快照，其中 ${deletable.length} 個可刪除；
    已選 ${state.selectedSnapUris.size} 個。全選只會選目前顯示（搜尋後）嘅可刪除快照，
    備份快照永遠唔會被選。</p>`
    + renderAllSnapErrors();
  const selectAll = $("snapAllSelectAll");
  if (selectAll) {
    selectAll.indeterminate = selectedVisible > 0 && !allChecked;
    selectAll.addEventListener("change", () => {
      for (const row of deletable) {
        const uri = pick(row.snap, ["uri"]);
        if (selectAll.checked) state.selectedSnapUris.add(uri);
        else state.selectedSnapUris.delete(uri);
      }
      renderAllSnapshots();
    });
  }
}

function renderAllSnapErrors() {
  if (!state.allSnapErrors.length) return "";
  return `<div class="error">以下 VM 載入快照失敗：<br>`
    + state.allSnapErrors.map((e) => `${esc(e.vmName)}：${esc(e.message)}`).join("<br>")
    + `</div>`;
}

$("snapAllTableWrap").addEventListener("change", (ev) => {
  const box = ev.target.closest ? ev.target.closest("[data-all-snap-check]") : null;
  if (!box) return;
  if (box.checked) state.selectedSnapUris.add(box.value);
  else state.selectedSnapUris.delete(box.value);
  renderAllSnapshots();
});

function removeDemoSnapshot(vmUri, snapshotUri) {
  const body = state.demoSnapshots[vmUri];
  if (!body) return;
  const prune = (list) => (list || []).filter((snap) => {
    if (pick(snap, ["uri"]) === snapshotUri) return false;
    snap.childSnapshots = prune(snap.childSnapshots);
    return true;
  });
  body.rootSnapshots = prune(body.rootSnapshots);
}

$("snapDeleteSelectedBtn").addEventListener("click", async () => {
  if (state.snapOpBusy || state.allSnapLoading || !state.selectedSnapUris.size) return;
  const selected = state.allSnapshots.filter((row) =>
    state.selectedSnapUris.has(pick(row.snap, ["uri"]))
    && !isBackupSnapshot(row.snap));
  if (!selected.length) return;
  // 子快照先刪、較新先刪，減少父子鏈合併出問題機會
  selected.sort((a, b) => (b.snap._depth || 0) - (a.snap._depth || 0)
    || String(pick(b.snap, ["createTime", "creationTime"]) || "")
      .localeCompare(String(pick(a.snap, ["createTime", "creationTime"]) || "")));
  const vmNames = [...new Set(selected.map((r) => r.vmName))];
  const ok = await askConfirm(
    `批量刪除 ${selected.length} 個快照`,
    `將會刪除 ${vmNames.length} 部 VM（${vmNames.slice(0, 8).join("、")}`
    + `${vmNames.length > 8 ? " 等" : ""}）合共 ${selected.length} 個快照。`
    + `刪除後唔可以再還原去呢啲時間點，刪除過程會合併快照鏈，可能需時同影響 I/O。`
    + `備份快照唔會被刪除。確定要繼續？`,
    "DELETE", "打 DELETE 確認批量刪除");
  if (!ok) return;
  state.snapOpBusy = true;
  renderAllSnapshots();
  let success = 0;
  const failures = [];
  for (let i = 0; i < selected.length; i++) {
    const row = selected[i];
    const uri = pick(row.snap, ["uri"]);
    const name = pick(row.snap, ["name", "snapshotName"]);
    $("snapAllStatus").textContent =
      `批量刪除中… ${i + 1}/${selected.length}：${row.vmName} / ${name}`;
    try {
      if (state.demo) {
        removeDemoSnapshot(row.vmUri, uri);
      } else {
        await apiJson("/api/snapshot/delete", {
          method: "POST", body: JSON.stringify({ snapshotUri: uri }),
        });
      }
      success++;
      state.selectedSnapUris.delete(uri);
      logOp(`批量刪除快照 ${row.vmName} / ${name} 已提交`);
    } catch (e) {
      failures.push(`${row.vmName} / ${name}：${e.message}`);
      logOp(`批量刪除快照 ${row.vmName} / ${name} 失敗：${e.message}`);
    }
  }
  state.snapOpBusy = false;
  $("snapAllStatus").textContent =
    `批量刪除完成：成功提交 ${success} 個`
    + (failures.length ? `，失敗 ${failures.length} 個（見操作紀錄）` : "")
    + `。刪除任務可能仲喺 VRM 執行緊，清單而家重新載入。`;
  if (state.snapshotsLoadedFor) loadSnapshots();
  const keepSelection = new Set(state.selectedSnapUris);
  await loadAllSnapshots();
  state.selectedSnapUris = keepSelection;
  renderAllSnapshots();
  if (failures.length) {
    $("snapAllStatus").textContent += ` 失敗：${failures.join("；")}`;
  }
});

function taskUriOf(upstream) {
  if (!upstream || typeof upstream !== "object") return "";
  for (const key of ["taskUri", "task_uri", "uri", "taskUrn"]) {
    const v = upstream[key];
    if (typeof v === "string" && v.startsWith("/service/") && v.includes("/tasks/")) return v;
  }
  return "";
}

async function pollTaskAndRefresh(actionLabel, upstream) {
  const taskUri = taskUriOf(upstream);
  if (taskUri && !state.demo) {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const task = await vrmGet(taskUri);
        const status = String(pick(task, ["status", "state"])).toLowerCase();
        const progress = pick(task, ["progress", "progressPercent"]);
        $("snapMessage").textContent =
          `${actionLabel}進行中…狀態 ${status || "?"}${progress !== "" ? `，進度 ${progress}%` : ""}`;
        if (["success", "succeeded", "completed"].includes(status)) {
          logOp(`${actionLabel}任務完成`);
          break;
        }
        if (["failed", "failure", "error"].includes(status)) {
          logOp(`${actionLabel}任務失敗：${JSON.stringify(task).slice(0, 300)}`);
          break;
        }
      } catch (e) {
        logOp(`${actionLabel}任務查詢失敗：${e.message}`);
        break;
      }
    }
  } else {
    await new Promise((r) => setTimeout(r, 2000));
  }
  await loadSnapshots();
  if (!state.demo) {
    try {
      state.data.tasks = await vrmGet(
        `/service/sites/${encodeURIComponent(state.siteId)}/tasks?limit=50&offset=0`);
    } catch (_) { /* 任務分頁更新失敗唔阻快照 */ }
  }
}

let confirmResolve = null;
function askConfirm(title, text, expectedVmName, label) {
  if (confirmResolve) return Promise.resolve(false);
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $("confirmTitle").textContent = title;
    $("confirmText").textContent = text;
    const labelEl = $("confirmLabel");
    if (labelEl && labelEl.firstChild) labelEl.firstChild.textContent = label || "打 VM 名確認";
    $("confirmInput").value = "";
    $("confirmInput").placeholder = label || "請打確認文字";
    $("confirmOkBtn").disabled = true;
    $("confirmOkBtn").dataset.expected = expectedVmName;
    $("confirmModal").hidden = false;
    $("confirmInput").focus();
  });
}
function closeConfirm(result) {
  $("confirmModal").hidden = true;
  if (confirmResolve) confirmResolve(result);
  confirmResolve = null;
}
$("confirmInput").addEventListener("input", () => {
  $("confirmOkBtn").disabled =
    $("confirmInput").value.trim() !== $("confirmOkBtn").dataset.expected;
});
$("confirmCancelBtn").addEventListener("click", () => closeConfirm(false));
$("confirmOkBtn").addEventListener("click", () => closeConfirm(true));
$("confirmModal").addEventListener("click", (ev) => {
  if (ev.target === $("confirmModal")) closeConfirm(false);
});
$("confirmModal").addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") closeConfirm(false);
  if (ev.key === "Enter" && !$("confirmOkBtn").disabled) closeConfirm(true);
});

$("snapVmSelect").addEventListener("change", () => {
  state.snapVmUri = $("snapVmSelect").value;
  loadSnapshots();
});
$("snapRefreshBtn").addEventListener("click", loadSnapshots);

$("snapCreateForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const vm = currentSnapVm();
  if (!vm) return;
  const vmName = pick(vm, ["name", "vmName"]);
  const name = $("snapName").value.trim();
  const description = $("snapDesc").value.trim();
  const snapType = $("snapType").value;
  if (!name || state.snapOpBusy) return;
  state.snapOpBusy = true;
  $("snapCreateBtn").disabled = true;
  try {
    if (state.demo) {
      if (!state.data.snapshots) await loadSnapshots();
      const snaps = state.data.snapshots.rootSnapshots;
      if (flattenSnapshots(state.data.snapshots).some((x) => pick(x, ["name"]) === name)) {
        throw new Error(`快照名稱「${name}」已存在，請改個名`);
      }
      snaps.push({
        name, status: "ready", type: snapType, description,
        createTime: new Date().toLocaleString("zh-HK"),
        uri: `${state.snapVmUri}/snapshots/demo-${Date.now()}`,
        childSnapshots: [],
      });
      logOp(`[示範] 建立快照 ${name}（VM ${vmName}）`);
      $("snapMessage").textContent = "示範模式：已喺本地加咗個假快照，冇連去 VRM。";
      state.snapshotsLoadedFor = state.snapVmUri;
      renderSummary(); renderSnapshots();
    } else {
      const vmId = state.snapVmUri.split("/").pop();
      const result = await apiJson("/api/snapshot/create", {
        method: "POST",
        body: JSON.stringify({
          siteId: state.siteId, vmId, name, description, snapshotType: snapType,
        }),
      });
      logOp(`建立快照 ${name}（VM ${vmName}）已提交：${result.endpointUsed}`);
      $("snapMessage").textContent = "建立快照已提交，等任務完成…";
      await pollTaskAndRefresh("建立快照", result.upstream);
    }
    $("snapName").value = defaultSnapName();
    $("snapDesc").value = "";
  } catch (e) {
    logOp(`建立快照 ${name}（VM ${vmName}）失敗：${e.message}`);
    $("snapMessage").textContent = `建立失敗：${e.message}`;
  } finally {
    state.snapOpBusy = false;
    $("snapCreateBtn").disabled = false;
  }
});

$("snapTableWrap").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button[data-snap-action]");
  if (!btn || state.snapOpBusy) return;
  const vm = currentSnapVm();
  if (!vm) return;
  const vmName = pick(vm, ["name", "vmName"]);
  const vmStatus = String(pick(vm, ["status", "state"])).toLowerCase();
  const action = btn.dataset.snapAction;
  const uri = btn.dataset.uri;
  const snapName = btn.dataset.name;
  const isRestore = action === "restore";
  const warning = isRestore
    ? `還原快照「${snapName}」會將 VM「${vmName}」打返去快照嗰一刻，`
      + `之後嘅資料變更會冇咗，之後建立嘅快照亦可能失效。`
      + (vmStatus === "running"
        ? "注意：VM 而家運行中，FusionCompute 可能要求先停機先還原到。"
        : "")
      + "確定要還原？"
    : `刪除快照「${snapName}」（VM「${vmName}」）？`
      + "刪除後唔可以還原去呢個時間點，系統會做快照合併，可能需時同影響 I/O。";
  const confirmed = await askConfirm(
    isRestore ? "還原快照" : "刪除快照", warning, vmName);
  if (!confirmed) return;

  state.snapOpBusy = true;
  btn.disabled = true;
  try {
    if (state.demo) {
      const remove = (list) => list.filter((s) => {
        if (s.uri === uri) return false;
        s.childSnapshots = remove(s.childSnapshots || []);
        return true;
      });
      if (!isRestore) {
        state.data.snapshots.rootSnapshots =
          remove(state.data.snapshots.rootSnapshots);
      }
      logOp(`[示範] ${isRestore ? "還原" : "刪除"}快照 ${snapName}（VM ${vmName}）`);
      $("snapMessage").textContent = "示範模式：只改本地假數據，冇連去 VRM。";
      renderSummary(); renderSnapshots();
      return;
    }
    const result = await apiJson(`/api/snapshot/${action}`, {
      method: "POST",
      body: JSON.stringify({ snapshotUri: uri }),
    });
    logOp(`${isRestore ? "還原" : "刪除"}快照 ${snapName}（VM ${vmName}）已提交：${result.endpointUsed}`);
    $("snapMessage").textContent =
      `${isRestore ? "還原" : "刪除"}已提交，等任務完成…`;
    await pollTaskAndRefresh(isRestore ? "還原快照" : "刪除快照", result.upstream);
  } catch (e) {
    logOp(`${isRestore ? "還原" : "刪除"}快照 ${snapName}（VM ${vmName}）失敗：${e.message}`);
    $("snapMessage").textContent = `操作失敗：${e.message}`;
  } finally {
    state.snapOpBusy = false;
    btn.disabled = false;
  }
});

// ---------- 性能圖表 ----------
const PERF_METRICS = [
  { key: "cpu", chart: "cpu", label: "CPU", unit: "%", ids: ["cpu_usage", "cpuUsage"] },
  { key: "mem", chart: "mem", label: "記憶體", unit: "%", ids: ["mem_usage", "memUsage", "memory_usage"] },
  { key: "netIn", chart: "net", label: "入", unit: "", ids: ["nic_byte_in", "net_byte_in", "network_byte_in"] },
  { key: "netOut", chart: "net", label: "出", unit: "", ids: ["nic_byte_out", "net_byte_out", "network_byte_out"] },
  { key: "diskRead", chart: "disk", label: "讀", unit: "", ids: ["disk_io_in", "disk_read", "disk_byte_in"] },
  { key: "diskWrite", chart: "disk", label: "寫", unit: "", ids: ["disk_io_out", "disk_write", "disk_byte_out"] },
];
let perfLoading = false;
let perfRerun = false;

function entityUriOf(type, obj) {
  const uri = pick(obj, ["uri"]);
  if (uri) return String(uri).replace(/\/+$/, "");
  const id = pick(obj, ["id", "hostId", "vmId", "uuid"]);
  return id && state.siteId ? `/service/sites/${state.siteId}/${type}/${id}` : "";
}

function populatePerfEntities() {
  const type = $("perfType").value;
  const rows = rowsOf(type);
  const previous = state.perfEntityUri;
  $("perfEntity").innerHTML = rows.map((o) => {
    const uri = entityUriOf(type, o);
    const name = pick(o, ["name", "hostName", "vmName"]) || uri;
    const status = pick(o, ["status", "state"]);
    return `<option value="${esc(uri)}">${esc(name)}${status ? `（${esc(status)}）` : ""}</option>`;
  }).join("");
  state.perfEntityUri = rows.some((o) => entityUriOf(type, o) === previous)
    ? previous : (rows.length ? entityUriOf(type, rows[0]) : "");
  $("perfEntity").value = state.perfEntityUri;
}

function currentPerfEntity() {
  const type = $("perfType").value;
  return rowsOf(type).find((o) => entityUriOf(type, o) === state.perfEntityUri) || null;
}

function normalizePercent(v) {
  // 唔再估：1.2 就係 1.2%（閒置主機好常見），唔係 120%。
  // 只有接口明講 unit 係 ratio/fraction 先喺 parsePerfPoints 乘 100。
  return v;
}

function extractUsage(obj, type) {
  const num = (keys) => {
    for (const k of keys) {
      const raw = pick(obj, [k]);
      if (raw === "") continue;
      const v = typeof raw === "string" ? parseFloat(raw) : Number(raw);
      if (Number.isFinite(v)) return v;
    }
    return null;
  };
  let cpu = num(["cpuUsage", "cpuUtilization", "cpu_usage", "cpuUseRate", "hostCpuUsage"]);
  if (cpu === null) {
    const used = num(["cpuUsedCores", "usedCpuCores"]);
    const total = num(["cpuTotalCores", "totalCpuCores", "cpuCores"]);
    if (used !== null && total) cpu = (used / total) * 100;
  }
  let mem = num(["memUsage", "memoryUsage", "mem_usage", "memUtilization", "memoryUtilization"]);
  if (mem === null) {
    const used = num(["memUsedSizeMB", "memUsedMB", "usedMemMB", "memUsedSize"]);
    const total = num(["memTotalSizeMB", "memTotalMB", "totalMemMB", "memTotalSize", "memoryMB"]);
    if (used !== null && total) mem = (used / total) * 100;
  }
  return { cpu: normalizePercent(cpu), mem: normalizePercent(mem) };
}

function sampleLiveUsage() {
  const now = Date.now();
  for (const type of ["hosts", "vms"]) {
    for (const obj of rowsOf(type)) {
      const uri = entityUriOf(type, obj);
      if (!uri) continue;
      const usage = extractUsage(obj, type);
      if (usage.cpu === null && usage.mem === null) continue;
      const bucket = state.liveSamples[uri] || (state.liveSamples[uri] = { cpu: [], mem: [] });
      for (const key of ["cpu", "mem"]) {
        if (usage[key] === null) continue;
        const arr = bucket[key];
        if (arr.length && now - arr[arr.length - 1].t < 2000) continue;
        arr.push({ t: now, v: usage[key] });
        if (arr.length > 240) arr.splice(0, arr.length - 240);
      }
    }
  }
}

function parsePerfTime(raw) {
  if (typeof raw === "number" || /^\d+$/.test(String(raw || ""))) {
    const n = Number(raw);
    if (n > 1e12) return n;
    if (n > 1e9) return n * 1000;
    return NaN;
  }
  const t = Date.parse(String(raw).replace(" ", "T"));
  return Number.isFinite(t) ? t : NaN;
}

function parsePerfPoints(body, metric) {
  let arr = null;
  if (Array.isArray(body)) arr = body;
  else if (body && typeof body === "object") {
    for (const key of ["metricValue", "metricValues", "values", "data", "points",
                       "performance", "items", "metricData"]) {
      if (Array.isArray(body[key])) { arr = body[key]; break; }
    }
  }
  if (!arr) return { points: [], unit: "" };
  const points = [];
  for (const item of arr) {
    let t, v;
    if (Array.isArray(item)) { t = parsePerfTime(item[0]); v = Number(item[1]); }
    else if (item && typeof item === "object") {
      t = parsePerfTime(pick(item, ["time", "timestamp", "collectTime", "date", "timeStamp"]));
      v = Number(pick(item, ["value", "metricValue", "val", "avgValue"]));
    }
    if (Number.isFinite(t) && Number.isFinite(v)) points.push({ t, v });
  }
  points.sort((a, b) => a.t - b.t);
  let unit = body && !Array.isArray(body) ? String(body.unit || "") : "";
  if ((metric.chart === "cpu" || metric.chart === "mem")
      && ["ratio", "fraction", "1"].includes(unit.toLowerCase())) {
    for (const p of points) p.v *= 100;
    unit = "%";
  }
  // 點太多會拖慢畫圖兼爆 spread 參數上限，抽稀到最多約 1000 點
  let use = points;
  if (points.length > 1000) {
    const stride = Math.ceil(points.length / 1000);
    use = points.filter((_, i) => i % stride === 0 || i === points.length - 1);
  }
  return { points: use, unit: unit || metric.unit };
}

async function fetchPerfHistory(entity, type, uri, siteId, rangeMs) {
  // 官方 8.9 文件：POST /service/sites/{site}/monitors/objectmetric-curvedata
  // body 陣列逐 metric 一項；cpu_usage / mem_usage 文件有例，
  // 網絡/磁碟 metricId 喺另一份 KPI 清單，呢度用候選名，攞唔到就冇嗰張圖。
  let urn = pick(entity, ["urn"]);
  if (!urn) {
    const id = uri.split("/").pop();
    urn = `urn:sites:${siteId}:${type}:${id}`;
  }
  const end = Math.floor(Date.now() / 1000);
  const start = end - Math.floor(rangeMs / 1000);
  const interval = rangeMs <= 3600000 ? 60 : rangeMs <= 21600000 ? 300 : 1800;
  const metricIds = PERF_METRICS.map((m) => m.ids[0]);
  const attempts = [];
  try {
    const resp = await apiJson("/api/perf/history", {
      method: "POST",
      body: JSON.stringify({
        siteId, urn, metricIds, startTime: start, endTime: end, interval,
      }),
    });
    const upstream = resp.upstream || {};
    const items = Array.isArray(upstream.items) ? upstream.items : [];
    const series = { cpu: [], mem: [], net: [], disk: [] };
    const raw = {};
    for (const metric of PERF_METRICS) {
      const item = items.find((i) => i && i.metricId === metric.ids[0]);
      if (!item) {
        attempts.push(`${metric.ids[0]} → 回傳冇呢個 metric`);
        continue;
      }
      const { points, unit } = parsePerfPoints(
        { metricValue: item.metricValue, unit: item.unit }, metric);
      attempts.push(`${metric.ids[0]} → ${points.length} 點`
        + (item.unit ? `（${item.unit}）` : ""));
      if (points.length) {
        raw[metric.key] = item;
        series[metric.chart].push(
          { label: metric.label, unit, points });
      }
    }
    for (const w of resp.warnings || []) attempts.push(w);
    attempts.unshift(`${resp.endpointUsed || "POST monitors/objectmetric-curvedata"}`
      + ` urn=${urn} interval=${interval}s`);
    return { series, raw, attempts,
             ok: series.cpu.length > 0 || series.mem.length > 0 };
  } catch (e) {
    attempts.push(`POST /service/sites/${siteId}/monitors/objectmetric-curvedata`
      + ` → HTTP ${e.status || "?"} ${e.message}`);
    if (e.status === 401) { e.attempts = attempts; throw e; }
    return { series: { cpu: [], mem: [], net: [], disk: [] },
             raw: {}, attempts, ok: false };
  }
}

function demoPerfSeries(rangeMs) {
  const now = Date.now();
  const seed = [...state.perfEntityUri].reduce((a, c) => a + c.charCodeAt(0), 0);
  const gen = (base, amp, phase) => Array.from({ length: 61 }, (_, i) => ({
    t: now - rangeMs + (rangeMs / 60) * i,
    v: Math.max(0, base + Math.sin(i / 6 + phase + seed) * amp
      + Math.sin(i / 2.3 + phase * 2) * amp * 0.35),
  }));
  return {
    cpu: [{ label: "CPU", unit: "%", points: gen(38, 18, 0) }],
    mem: [{ label: "記憶體", unit: "%", points: gen(64, 7, 2) }],
    net: [
      { label: "入", unit: "KB/s", points: gen(4200, 2600, 1) },
      { label: "出", unit: "KB/s", points: gen(2600, 1700, 3) },
    ],
    disk: [
      { label: "讀", unit: "KB/s", points: gen(1800, 1200, 4) },
      { label: "寫", unit: "KB/s", points: gen(950, 700, 5) },
    ],
  };
}

let perfZoomKey = "";
async function loadPerformance() {
  const zk = `${state.perfEntityUri}|${$("perfRange").value}`;
  if (zk !== perfZoomKey) {
    perfZoomKey = zk;
    for (const k of Object.keys(chartZoom)) delete chartZoom[k];
  }
  if (perfLoading) { perfRerun = true; return; }
  const entity = currentPerfEntity();
  if (!entity || !state.perfEntityUri) {
    $("perfStatus").textContent = "未有主機／VM 可揀。先登入載入資源，或者用示範數據。";
    drawAllCharts();
    return;
  }
  perfLoading = true;
  const type = $("perfType").value;
  const uriAtStart = state.perfEntityUri;
  const siteIdAtStart = state.siteId;
  const name = pick(entity, ["name", "hostName", "vmName"]) || uriAtStart;
  const rangeMs = Number($("perfRange").value);
  const keyAtStart = `${type}|${uriAtStart}|${rangeMs}`;
  const demoAtStart = state.demo;
  const loadSeqAtStart = state.loadSeq;
  $("perfStatus").textContent = `載入 ${name} 性能數據中…`;
  try {
    if (state.demo) {
      state.perfSeries = demoPerfSeries(rangeMs);
      state.perfSource = "示範數據";
      state.perfAttempts = ["示範模式，冇連去 VRM"];
      state.data.performance = { source: state.perfSource, entity: name };
    } else {
      const fetched = await fetchPerfHistory(
        entity, type, uriAtStart, siteIdAtStart, rangeMs);
      if (demoAtStart !== state.demo || loadSeqAtStart !== state.loadSeq) {
        return; // 已登出/轉 demo，舊結果唔好寫入 state
      }
      const series = fetched.series;
      const raw = fetched.raw;
      const attempts = fetched.attempts;
      const historyOk = fetched.ok;
      state.perfAttempts = attempts;
      if (historyOk) {
        // 歷史得 CPU 或得記憶體時，缺嗰張用本地採樣補，唔好空白
        sampleLiveUsage();
        const bucket = state.liveSamples[uriAtStart] || { cpu: [], mem: [] };
        if (!series.cpu.length && bucket.cpu.length) {
          series.cpu = [{ label: "CPU（本地採樣）", unit: "%", points: bucket.cpu }];
        }
        if (!series.mem.length && bucket.mem.length) {
          series.mem = [{ label: "記憶體（本地採樣）", unit: "%", points: bucket.mem }];
        }
        state.perfSeries = series;
        state.perfSource = "VRM monitors 接口（官方歷史曲線）";
      } else {
        // 本地採樣 fallback：重新查一次清單攞即時使用率（VM 要分頁攞齊）
        try {
          state.data[type] = type === "vms"
            ? await fetchAllVms(siteIdAtStart)
            : await vrmGet(`/service/sites/${encodeURIComponent(siteIdAtStart)}/hosts`);
          sampleLiveUsage();
        } catch (_) { /* 用現有清單採樣 */ }
        const bucket = state.liveSamples[uriAtStart] || { cpu: [], mem: [] };
        state.perfSeries = {
          cpu: bucket.cpu.length ? [{ label: "CPU", unit: "%", points: bucket.cpu }] : [],
          mem: bucket.mem.length ? [{ label: "記憶體", unit: "%", points: bucket.mem }] : [],
          net: [], disk: [],
        };
        state.perfSource = "本地採樣（性能接口攞唔到歷史，定時查即時使用率累積）";
      }
      state.data.performance = {
        source: state.perfSource, entity: name,
        attempts: state.perfAttempts, raw,
      };
    }
    if (demoAtStart !== state.demo || loadSeqAtStart !== state.loadSeq) {
      return; // 已登出/轉 demo，舊結果唔好寫入新畫面
    }
    const totalPoints = Object.values(state.perfSeries)
      .flat().reduce((a, s) => a + s.points.length, 0);
    $("perfStatus").textContent =
      `${name}｜來源：${state.perfSource}｜共 ${totalPoints} 個數據點｜`
      + `${new Date().toLocaleTimeString("zh-HK")} 更新`
      + (state.perfSource.startsWith("本地採樣")
        ? "。開住呢頁等幾分鐘，曲線會慢慢長；網絡／磁碟圖要性能接口先有。"
        : "");
  } catch (e) {
    state.perfAttempts = e.attempts || [e.message];
    $("perfStatus").textContent = `載入性能數據失敗：${e.message}`;
  } finally {
    perfLoading = false;
    $("perfAttempts").innerHTML = state.perfAttempts
      .map((a) => `<li>${esc(a)}</li>`).join("");
    drawAllCharts();
    const keyNow = `${$("perfType").value}|${state.perfEntityUri}|${$("perfRange").value}`;
    // 只喺選擇變咗先重跑；定時器撞正載入中唔好即刻再打一次 VRM
    if (keyNow !== keyAtStart) {
      perfRerun = false;
      if (state.tab === "performance") loadPerformance();
    }
  }
}

function formatVal(v, unit) {
  if (!Number.isFinite(v)) return "-";
  if (unit === "%") return `${v.toFixed(1)}%`;
  const abs = Math.abs(v);
  const num = abs >= 1000000 ? `${(v / 1000000).toFixed(2)}M`
    : abs >= 10000 ? `${(v / 1000).toFixed(1)}K`
    : abs >= 100 ? v.toFixed(0) : v.toFixed(1);
  return unit ? `${num} ${unit}` : num;
}

const chartZoom = {};   // chartKey -> {t0, t1} 放大範圍
const chartGeom = {};   // chartKey -> {tMin, tMax, padL, iw, w}
let fullChartKey = null;
function drawChart(chartKey, canvasId, statId) {
  const canvas = $(canvasId || `chart-${chartKey}`);
  const statEl = $(statId || `stat-${chartKey}`);
  if (!canvas) return;
  const seriesList = state.perfSeries[chartKey] || [];
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 320;
  const h = canvas.clientHeight || 180;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const zoom = chartZoom[chartKey];
  const visible = seriesList.map((s) => ({
    ...s,
    points: zoom ? s.points.filter((p) => p.t >= zoom.t0 && p.t <= zoom.t1)
                 : s.points,
  }));
  const all = visible.flatMap((s) => s.points);
  if (!all.length) {
    ctx.fillStyle = "#8fa3b5";
    ctx.font = "13px system-ui, sans-serif";
    ctx.fillText("冇數據", 14, 26);
    statEl.textContent = state.perfSource.startsWith("本地採樣")
      && (chartKey === "net" || chartKey === "disk") ? "本地採樣冇呢個指標" : "";
    return;
  }
  const padL = (chartKey === "cpu" || chartKey === "mem") ? 52 : 72, padR = 10, padT = 10, padB = 22;
  const iw = w - padL - padR, ih = h - padT - padB;
  const fullMin = Math.min(...seriesList.flatMap((s) => s.points.map((p) => p.t)));
  const fullMax = Math.max(...seriesList.flatMap((s) => s.points.map((p) => p.t)));
  const tMin = zoom ? zoom.t0 : fullMin;
  const tMax = zoom ? zoom.t1 : fullMax;
  chartGeom[canvas.id] = { fullMin, fullMax, padL, iw, w };
  const isPercent = chartKey === "cpu" || chartKey === "mem";
  const vMax = isPercent ? 100
    : Math.max(...all.map((p) => p.v)) * 1.15 || 1;
  const x = (t) => padL + (tMax === tMin ? iw / 2 : ((t - tMin) / (tMax - tMin)) * iw);
  const y = (v) => padT + ih - (Math.max(0, Math.min(v, vMax)) / vMax) * ih;
  ctx.font = "11px system-ui, sans-serif";
  for (let i = 0; i <= 4; i++) {
    const v = (vMax / 4) * i;
    const yy = y(v);
    ctx.strokeStyle = "#26313d";
    ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(w - padR, yy); ctx.stroke();
    ctx.fillStyle = "#8fa3b5";
    ctx.textAlign = "right";
    ctx.fillText(formatVal(v, seriesList[0].unit), padL - 5, yy + 4);
  }
  ctx.textAlign = "center";
  const timeLabel = (t) => (tMax - tMin > 86400000)
    ? new Date(t).toLocaleDateString("zh-HK", { month: "numeric", day: "numeric" })
      + " " + new Date(t).toLocaleTimeString("zh-HK",
        { hour: "2-digit", minute: "2-digit" })
    : new Date(t).toLocaleTimeString("zh-HK",
        { hour: "2-digit", minute: "2-digit" });
  ctx.fillText(timeLabel(tMin), padL + 14, h - 6);
  if (tMax > tMin) {
    ctx.fillText(timeLabel((tMin + tMax) / 2), padL + iw / 2, h - 6);
    ctx.fillText(timeLabel(tMax), w - padR - 14, h - 6);
  }
  const colors = ["#4da3ff", "#ffb84d"];
  visible.forEach((series, idx) => {
    const color = colors[idx % colors.length];
    if (idx === 0 && series.points.length > 1) {
      ctx.beginPath();
      series.points.forEach((p, i) => {
        if (i === 0) ctx.moveTo(x(p.t), y(p.v)); else ctx.lineTo(x(p.t), y(p.v));
      });
      ctx.lineTo(x(series.points[series.points.length - 1].t), padT + ih);
      ctx.lineTo(x(series.points[0].t), padT + ih);
      ctx.closePath();
      ctx.fillStyle = "rgba(77,163,255,.14)";
      ctx.fill();
    }
    ctx.beginPath();
    series.points.forEach((p, i) => {
      if (i === 0) ctx.moveTo(x(p.t), y(p.v)); else ctx.lineTo(x(p.t), y(p.v));
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
    if (series.points.length <= 40) {
      ctx.fillStyle = color;
      for (const p of series.points) {
        ctx.beginPath(); ctx.arc(x(p.t), y(p.v), 2.4, 0, Math.PI * 2); ctx.fill();
      }
    }
  });
  statEl.textContent = (zoom ? "（已放大，雙擊還原）" : "")
    + visible.map((s) => {
    const vals = s.points.map((p) => p.v);
    const last = vals[vals.length - 1];
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    const max = Math.max(...vals);
    return `${s.label} 而家 ${formatVal(last, s.unit)}／平均 ${formatVal(avg, s.unit)}／最高 ${formatVal(max, s.unit)}`;
  }).join("　");
}

function stopPerfTimer() {
  if (state.perfTimer) { clearInterval(state.perfTimer); state.perfTimer = null; }
}
function startPerfTimer() {
  stopPerfTimer();
  const ms = Number($("perfInterval").value);
  if (!ms) return;
  state.perfTimer = setInterval(() => {
    if (state.tab === "performance") loadPerformance();
  }, ms);
}
function drawAllCharts() {
  for (const key of ["cpu", "mem", "net", "disk"]) drawChart(key);
  if (fullChartKey && !$("chartModal").hidden) {
    drawChart(fullChartKey, "chart-full", "stat-full");
  }
}
const CHART_TITLES = { cpu: "CPU 使用率", mem: "記憶體使用率",
                       net: "網絡流量（入／出）", disk: "磁碟 I/O（讀／寫）" };
function openChartFull(key) {
  fullChartKey = key;
  $("chartModalTitle").textContent = CHART_TITLES[key] || key;
  $("chartModal").hidden = false;
  $("chartModal").style.display = "flex";
  const full = $("chart-full");
  const fresh = full.cloneNode(false);
  full.replaceWith(fresh);
  bindChart(fresh, key, true);
  drawChart(key, "chart-full", "stat-full");
}
function closeChartFull() {
  $("chartModal").hidden = true;
  $("chartModal").style.display = "none";
  if (fullChartKey) drawChart(fullChartKey);
  fullChartKey = null;
}
const chartModalCloseBtn = $("chartModalClose");
if (chartModalCloseBtn) chartModalCloseBtn.addEventListener("click", closeChartFull);
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !$("chartModal").hidden) closeChartFull();
});
window.addEventListener("resize", () => {
  if (state.tab === "performance") drawAllCharts();
});

// 圖表放大縮細：細圖撳一下開全屏；全屏入面撳放大、Shift+撳縮細、
// 拖曳框選、滾輪縮放、雙擊還原
function bindChart(canvas, key, isFull) {
  if (!canvas) return;
  canvas.style.cursor = "zoom-in";
  canvas.title = isFull
    ? "撳一下放大／Shift+撳縮細／拖曳框選／滾輪縮放／雙擊還原"
    : "撳一下全屏顯示";
  const redraw = () => {
    drawChart(key);
    if (fullChartKey === key && !$("chartModal").hidden) {
      drawChart(key, "chart-full", "stat-full");
    }
  };
  const timeAt = (clientX) => {
    const g = chartGeom[canvas.id];
    if (!g) return null;
    const rect = canvas.getBoundingClientRect();
    const frac = (clientX - rect.left - g.padL) / g.iw;
    const zoom = chartZoom[key];
    const t0 = zoom ? zoom.t0 : g.fullMin;
    const t1 = zoom ? zoom.t1 : g.fullMax;
    return t0 + Math.max(0, Math.min(1, frac)) * (t1 - t0);
  };
  const setZoom = (t0, t1) => {
    const g = chartGeom[canvas.id];
    if (!g || !(t1 > t0)) return;
    t0 = Math.max(g.fullMin, t0);
    t1 = Math.min(g.fullMax, t1);
    if (t1 - t0 >= (g.fullMax - g.fullMin) * 0.98) delete chartZoom[key];
    else chartZoom[key] = { t0, t1 };
    redraw();
  };
  let dragStart = null;
  canvas.addEventListener("mousedown", (ev) => { dragStart = ev.clientX; });
  canvas.addEventListener("mouseup", (ev) => {
    if (dragStart === null) return;
    const startX = dragStart;
    dragStart = null;
    const g = chartGeom[canvas.id];
    if (!g) return;
    const zoom = chartZoom[key];
    const cur0 = zoom ? zoom.t0 : g.fullMin;
    const cur1 = zoom ? zoom.t1 : g.fullMax;
    if (Math.abs(ev.clientX - startX) > 12) {
      const a = timeAt(startX), b = timeAt(ev.clientX);
      setZoom(Math.min(a, b), Math.max(a, b));
      if (!isFull) openChartFull(key);
    } else if (!isFull) {
      openChartFull(key);
    } else {
      const center = timeAt(ev.clientX);
      const span = (cur1 - cur0) * (ev.shiftKey ? 2 : 0.5);
      setZoom(center - span / 2, center + span / 2);
    }
  });
  canvas.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const g = chartGeom[canvas.id];
    if (!g) return;
    const zoom = chartZoom[key];
    const cur0 = zoom ? zoom.t0 : g.fullMin;
    const cur1 = zoom ? zoom.t1 : g.fullMax;
    const center = timeAt(ev.clientX);
    const span = (cur1 - cur0) * (ev.deltaY < 0 ? 0.7 : 1.4);
    setZoom(center - span / 2, center + span / 2);
  }, { passive: false });
  canvas.addEventListener("dblclick", () => {
    delete chartZoom[key];
    redraw();
  });
}
for (const key of ["cpu", "mem", "net", "disk"]) {
  bindChart($(`chart-${key}`), key, false);
}
$("perfType").addEventListener("change", () => {
  state.perfEntityUri = "";
  populatePerfEntities();
  loadPerformance();
});
$("perfEntity").addEventListener("change", () => {
  state.perfEntityUri = $("perfEntity").value;
  loadPerformance();
});
$("perfRange").addEventListener("change", loadPerformance);
$("perfInterval").addEventListener("change", startPerfTimer);
$("perfRefreshBtn").addEventListener("click", loadPerformance);

// 已有 session（重新整理頁面）就直接入主畫面；用戶已撳 demo/登入就唔好蓋過
let userStartedFlow = false;
$("demoBtn").addEventListener("click", () => { userStartedFlow = true; });
$("loginForm").addEventListener("submit", () => { userStartedFlow = true; });
(async () => {
  try {
    const session = await apiJson("/api/session");
    if (session.authenticated && !userStartedFlow) {
      showDashboard(`${session.username} @ ${session.baseUrl}`
        + `（接口版本 ${session.apiVersion}）`);
      $("loadStatus").textContent = "載入資源中…";
      renderAll();
      loadSitesAndResources().catch((e) => {
        if (!userStartedFlow) {
          $("loadStatus").textContent = `載入失敗：${e.message}`;
        }
      });
      startKeepalive();
    }
  } catch (e) {
    const errBox = $("loginError");
    errBox.textContent = `恢復登入失敗：${e.message}。請重新登入。`;
    errBox.hidden = false;
  }
})();

// ---------- 系統優化建議（唯讀分析，唔郁任何 VM）----------
function vmNum(vm, keys) {
  const raw = pick(vm, keys);
  if (raw === "") return null; // pick 缺欄位回 ""，Number("") 係 0，唔好當用量 0
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
function vmVcpu(vm) {
  return vmNum(vm, ["vmConfig.cpu.quantity", "config.cpu.quantity",
                    "cpuQuantity", "vcpu"]);
}
function vmMemGB(vm) {
  const mb = vmNum(vm, ["vmConfig.memory.quantityMB",
                        "config.memory.quantityMB", "memoryMB", "memSizeMB"]);
  if (mb) return mb / 1024;
  const gb = vmNum(vm, ["memoryQuantityGB", "memQuantityGB"]);
  return gb;
}
function analyzeVms() {
  const vms = rowsOf("vms");
  const findings = [];
  for (const vm of vms) {
    const name = pick(vm, ["name"]) || vmUriOf(vm);
    const status = String(pick(vm, ["status", "state"]) || "").toLowerCase();
    const usage = extractUsage(vm, "vms");
    const cpu = usage.cpu;
    const mem = usage.mem;
    const vcpu = vmVcpu(vm);
    const memGB = vmMemGB(vm);
    if (status && status !== "running") {
      const stopped = ["stopped", "shutoff", "shutdown"].includes(status);
      findings.push({ vmObj: vm, vm: name,
        type: stopped ? "已停止" : "非運行中", level: "中",
        detail: `狀態 ${status}，磁碟仍佔 datastore`,
        reclaim: stopped ? "磁碟空間（確認無用後刪除）" : "先確認狀態，唔好當已停止處理" });
      continue;
    }
    if (cpu !== null && mem !== null && cpu < 5 && mem < 30) {
      findings.push({ vmObj: vm, vm: name, type: "疑似閒置", level: "高",
        detail: `CPU ${cpu}%、記憶體 ${mem}%（即時取樣）`,
        reclaim: `${vcpu ?? "?"} vCPU / ${memGB ? memGB.toFixed(0) : "?"} GB 記憶體` });
    } else if (vcpu !== null && vcpu >= 8 && cpu !== null && cpu < 10) {
      findings.push({ vmObj: vm, vm: name, type: "CPU 超配", level: "中",
        detail: `${vcpu} vCPU 但 CPU 用量 ${cpu}%（即時取樣）`,
        reclaim: `可考慮減至 ${Math.max(2, Math.ceil(vcpu / 2))} vCPU` });
    } else if (memGB !== null && memGB >= 32 && mem !== null && mem < 25) {
      findings.push({ vmObj: vm, vm: name, type: "記憶體超配", level: "中",
        detail: `${memGB.toFixed(0)} GB 但用量 ${mem}%（即時取樣）`,
        reclaim: `可考慮減至 ${Math.max(4, Math.ceil(memGB / 2))} GB` });
    }
  }
  return findings;
}
function snapshotGovernance() {
  const rows = state.allSnapshots || [];
  const now = Date.now();
  let over30 = 0, over90 = 0, totalMB = 0;
  const byVm = new Map();
  for (const row of rows) {
    const t = Date.parse(pick(row.snap, ["createTime", "createdTime"]) || "");
    if (Number.isFinite(t)) {
      const days = (now - t) / 86400000;
      if (days > 30) over30++;
      if (days > 90) over90++;
    }
    const size = Number(pick(row.snap, ["snapProvisionSize", "sizeMB"])) || 0;
    totalMB += size;
    byVm.set(row.vmName, (byVm.get(row.vmName) || 0) + size);
  }
  const top = [...byVm.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  return { count: rows.length, over30, over90, totalMB, top,
           loaded: state.allSnapLoaded };
}
function renderOptimize() {
  const wrap = $("optimizeWrap");
  if (!wrap) return;
  let findings = analyzeVms();
  if (state.optPeaks) {
    findings = findings.filter((f) => {
      const peak = state.optPeaks[f.vm];
      if (!peak) return true;
      f.detail += `；全日最高 CPU ${peak.cpu}%、記憶體 ${peak.mem}%`;
      if (f.type === "疑似閒置") return peak.cpu < 20 && peak.mem < 50;
      if (f.type === "CPU 超配") return peak.cpu < 20;
      if (f.type === "記憶體超配") return peak.mem < 50;
      return true;
    });
  }
  const gov = snapshotGovernance();
  const vms = rowsOf("vms");
  const stopped = findings.filter((f) => f.type === "已停止" || f.type === "非運行中").length;
  const idle = findings.filter((f) => f.type === "疑似閒置").length;
  const over = findings.filter((f) => f.type.includes("超配")).length;
  const cards = [
    ["VM 總數", vms.length], ["疑似閒置", idle], ["超配", over],
    ["已停止/非運行中", stopped],
    ["快照總數", gov.loaded ? gov.count : "未載入"],
    ["快照 >90 日", gov.loaded ? gov.over90 : "—"],
  ].map(([label, n]) => `<div class="summary-card"><div class="summary-num">${esc(n)}</div><div class="summary-label">${esc(label)}</div></div>`).join("");
  const rows = findings.slice(0, 500).map((f) =>
    `<tr><td>${esc(f.vm)}</td><td>${esc(f.type)}</td><td>${esc(f.level)}</td><td>${esc(f.detail)}</td><td>${esc(f.reclaim)}</td></tr>`).join("");
  const topRows = gov.top.map(([name, mb]) =>
    `<tr><td>${esc(name)}</td><td>${(mb / 1024).toFixed(1)} GB</td></tr>`).join("");
  wrap.innerHTML = `
    <p class="hint">唯讀分析，唔會郁任何 VM。初步篩選用即時取樣；撳「全日最高用量確認」
    會查候選 VM 過去 24 小時 CPU/記憶體最高值，最高都低先算確認閒置/超配，
    全日有忙過嘅會自動剔走。</p>
    <p><button type="button" id="optPeakBtn" class="ghost">全日最高用量確認（24 小時）</button>
    <span id="optPeakStatus" class="hint">${esc(state.optPeakStatus || "")}</span></p>
    <div class="summary">${cards}</div>
    <h3>閒置 / 超配 / 已停止或非運行中 VM（${findings.length} 部）</h3>
    ${findings.length ? `<table><thead><tr><th>VM</th><th>類型</th><th>優先</th><th>依據</th><th>可回收</th></tr></thead><tbody>${rows}</tbody></table>` : "<p class='hint'>冇發現。</p>"}
    <h3>快照治理</h3>
    ${gov.loaded ? `<p class="hint">共 ${gov.count} 個快照，總佔用約 ${(gov.totalMB / 1024).toFixed(1)} GB；
      超過 30 日 ${gov.over30} 個、超過 90 日 ${gov.over90} 個。
      清理請去「快照管理 → 全部 VM 快照」多選刪除。</p>
      ${topRows ? `<table><thead><tr><th>VM（快照佔用最高）</th><th>佔用</th></tr></thead><tbody>${topRows}</tbody></table>` : ""}`
      : `<p class="hint">未載入全部快照。<button type="button" id="optLoadSnapBtn" class="ghost">載入全部快照分析</button></p>`}
    <p><button type="button" id="optExportBtn" class="ghost">匯出優化建議 CSV</button></p>`;
  const loadBtn = $("optLoadSnapBtn");
  if (loadBtn) loadBtn.addEventListener("click", async () => {
    loadBtn.disabled = true;
    await loadAllSnapshots();
    if (state.tab === "optimize") renderOptimize();
  });
  $("optPeakBtn").addEventListener("click", confirmDailyPeaks);
  $("optExportBtn").addEventListener("click", () => {
    downloadCsv("系統優化建議.csv",
      [["VM", "類型", "優先", "依據", "可回收"],
       ...findings.map((f) => [f.vm, f.type, f.level, f.detail, f.reclaim])]);
  });
}
function downloadCsv(filename, rows) {
  const escCell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const text = "\ufeff" + rows.map((r) => r.map(escCell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

$("exportCsvBtn").addEventListener("click", () => {
  const tab = state.tab;
  if (tab === "snapshots" && state.snapMode === "all") {
    downloadCsv("全部快照.csv", [["VM", "快照", "建立時間", "狀態", "類型", "佔用MB"],
      ...visibleAllSnapshots().map((row) => [row.vmName,
        pick(row.snap, ["name"]), pick(row.snap, ["createTime"]),
        pick(row.snap, ["status"]), pick(row.snap, ["type"]),
        pick(row.snap, ["snapProvisionSize"])])]);
    return;
  }
  if (!COLUMNS[tab]) return;
  const query = $("searchInput").value.trim().toLowerCase();
  let rows = rowsOf(tab);
  if (state.statusFilter) {
    rows = rows.filter((r) => String(pick(r, ["status", "vmStatus", "state"]))
      === state.statusFilter);
  }
  if (query) rows = rows.filter((r) => searchTextOf(r).includes(query));
  const cols = COLUMNS[tab];
  const strip = (html) => String(html).replace(/<[^>]+>/g, "").trim();
  downloadCsv(`${tab}.csv`, [cols.map(([label]) => label),
    ...rows.map((r) => cols.map(([, fn]) => strip(fn(r))))]);
});

async function confirmDailyPeaks() {
  const btn = $("optPeakBtn");
  const status = $("optPeakStatus");
  const candidates = analyzeVms().filter((f) => f.type !== "已停止" && f.type !== "非運行中");
  if (!candidates.length) { status.textContent = "冇候選 VM 需要確認。"; return; }
  btn.disabled = true;
  state.optPeaks = {};
  const end = Math.floor(Date.now() / 1000);
  const start = end - 86400;
  let done = 0;
  try {
    for (let i = 0; i < candidates.length; i += 25) {
      const chunk = candidates.slice(i, i + 25);
      const urnOf = (f) => pick(f.vmObj, ["urn"])
        || `urn:sites:${state.siteId}:vms:${vmUriOf(f.vmObj).split("/").pop()}`;
      if (state.demo) {
        for (const f of chunk) {
          const seed = [...f.vm].reduce((a, c) => a + c.charCodeAt(0), 0);
          state.optPeaks[f.vm] = { cpu: seed % 30, mem: seed % 60 };
        }
      } else {
        const resp = await apiJson("/api/perf/history", {
          method: "POST",
          body: JSON.stringify({ siteId: state.siteId,
            urns: chunk.map(urnOf), metricIds: ["cpu_usage", "mem_usage"],
            startTime: start, endTime: end, interval: 300 }),
        });
        const items = (resp.upstream && resp.upstream.items) || [];
        for (const f of chunk) {
          const urn = urnOf(f);
          const peakOf = (metric) => {
            const item = items.find((it) => it && it.urn === urn
              && it.metricId === metric);
            const vals = ((item && item.metricValue) || [])
              .map((pt) => Number(pt && (pt.value ?? pt.metricValue)))
              .filter(Number.isFinite);
            return vals.length ? Math.round(Math.max(...vals) * 10) / 10 : null;
          };
          const cpu = peakOf("cpu_usage"), mem = peakOf("mem_usage");
          if (cpu !== null && mem !== null) state.optPeaks[f.vm] = { cpu, mem };
        }
      }
      done += chunk.length;
      status.textContent = `查全日最高用量中… ${done}/${candidates.length} 部候選 VM`;
    }
    state.optPeakStatus = `已用全日最高用量確認 ${Object.keys(state.optPeaks).length} 部候選 VM（24 小時，5 分鐘粒度平均值嘅最高）`;
  } catch (e) {
    state.optPeakStatus = `全日最高用量查詢失敗：${e.message}（清單維持即時取樣結果）`;
  }
  if (state.tab === "optimize") renderOptimize();
}
