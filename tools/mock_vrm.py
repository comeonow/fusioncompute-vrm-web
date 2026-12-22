#!/usr/bin/env python3
"""Mock FusionCompute VRM API server — for testing fusioncompute-vrm-web.

Stdlib only. Stateful in-memory: 1 site, 10 CNA hosts, 1000 VMs by default
(--cna/--vms to change, e.g. --cna 3 --vms 10 for the small demo),
snapshots you create/restore/delete really change, scheduled snapshots
and retention pruning work end to end, performance history returns
synthetic curves.

Usage:
    python3 mock_vrm.py [--port 18080] [--password mockpass]
                         [--token-ttl 600] [--fail-batch-snapshot]

Then start the console (python3 server.py) and log in with:
    VRM API address : http://127.0.0.1:18080
    Username        : mockuser        (any username works)
    Password        : mockpass        (or your --password)
    User type       : interface user (2)
    API version     : 8.1             (other versions get error 10000022,
                                       so you can test the auto-retry)

Notes:
- The console only allows http:// for localhost, which is exactly this.
- --fail-batch-snapshot makes batchquerysnapshot return 403, to test
  the per-VM fallback path.
- Wrong password returns 401 with an errorCode body, like the real VRM.
- State resets on restart. Ctrl+C to stop.
"""
import argparse
import datetime as dt
import hashlib
import json
import math
import random
import re
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

SITE = "MOCK0001"
LOCK = threading.Lock()
TOKENS = {}          # token -> expiry epoch
ARGS = None

# name, status, host, vcpu, memGB, cpu%, mem%, ip, disks[(GB, thin, provGB, userGB)]
VM_DEFS = [
    ("web-01", "running", "CNA-01", 4, 8, 23.5, 61.2, "192.168.10.11",
     [(60, True, 22, 20), (100, True, 70, 65)]),
    ("db-01", "running", "CNA-02", 8, 32, 57.8, 78.4, "192.168.10.12",
     [(80, False, 80, 72), (500, False, 500, 450)]),
    ("app-01", "running", "CNA-01", 4, 16, 41.2, 66.0, "192.168.10.13",
     [(60, True, 35, 32), (200, True, 120, 110)]),
    ("file-01", "running", "CNA-03", 2, 8, 12.4, 48.9, "192.168.10.14",
     [(60, True, 28, 25), (1000, True, 640, 610)]),
    ("mail-01", "running", "CNA-02", 4, 16, 33.7, 71.5, "192.168.10.15",
     [(60, True, 40, 38), (300, True, 210, 198)]),
    ("dc-01", "running", "CNA-03", 2, 4, 8.9, 55.3, "192.168.10.10",
     [(60, False, 60, 41)]),
    ("proxy-01", "running", "CNA-01", 2, 4, 18.6, 44.1, "192.168.10.16",
     [(40, True, 15, 13)]),
    ("monitor-01", "running", "CNA-03", 2, 8, 26.3, 59.8, "192.168.10.17",
     [(60, True, 33, 30), (100, True, 58, 52)]),
    ("test-01", "stopped", "CNA-02", 2, 4, 0, 0, "",
     [(40, True, 6, 5)]),
    ("backup-01", "stopped", "CNA-03", 4, 8, 0, 0, "",
     [(60, True, 30, 28), (2000, True, 1250, 1200)]),
]

VMS = []
VOLUMES = []
SNAPSHOTS = {}       # vm_id -> [snapshot dict]
TASKS = []
_next_snap = [100]
_next_task = [2000]


def profile_curve(idx, metric):
    """每部 VM 一日曲線參數（idx = VM 編號）：閒置/低用量/正常/繁忙。
    即時 cpuUsage/memUsage 同性能歷史共用，令「系統優化建議」嘅
    初步篩選同全日最高確認喺 mock 度真係試得到。"""
    rng = random.Random(idx * 7919 + sum(ord(c) for c in metric))
    profile = idx % 10
    if profile == 0:        # 閒置：全日最高都好低
        peak = rng.uniform(4, 14) if metric == "cpu_usage" \
            else rng.uniform(12, 30)
        floor = peak * rng.uniform(0.3, 0.6)
    elif profile in (1, 2):  # 低用量
        peak = rng.uniform(18, 35) if metric == "cpu_usage" \
            else rng.uniform(35, 55)
        floor = peak * rng.uniform(0.25, 0.5)
    elif profile == 9:       # 繁忙
        peak = rng.uniform(82, 98)
        floor = rng.uniform(35, 55)
    else:                    # 正常
        peak = rng.uniform(45, 78) if metric == "cpu_usage" \
            else rng.uniform(55, 85)
        floor = peak * rng.uniform(0.2, 0.45)
    return peak, floor, rng.uniform(9, 16), rng.uniform(2.5, 5)


def curve_value(idx, metric, t):
    # 一日形狀 × 日與日之間變化：週末低啲、每日峰值有出入、
    # 偶爾有特別忙嘅日子，查一個月都部部唔同、唔會日日一樣。
    peak, floor, peak_hour, width = profile_curve(idx, metric)
    lt = time.localtime(t)
    hour = lt.tm_hour + lt.tm_min / 60
    shape = math.exp(-((hour - peak_hour) ** 2) / (2 * width ** 2))
    day_rng = random.Random(idx * 31 + lt.tm_yday * 7 + lt.tm_year)
    day_factor = day_rng.uniform(0.75, 1.15)
    if lt.tm_wday >= 5:            # 週末
        day_factor *= day_rng.uniform(0.35, 0.6)
    if day_rng.random() < 0.04:    # 特別忙嘅日子（月結、跑批…）
        day_factor *= day_rng.uniform(1.3, 1.7)
    return floor + (peak * day_factor - floor) * shape


def vm_defs():
    defs = list(VM_DEFS)
    prefixes = ["web", "app", "db", "file", "mail", "proxy", "cache", "api"]
    i = len(defs)
    while len(defs) < ARGS.vms:
        i += 1
        name = f"{prefixes[i % len(prefixes)]}-{i:04d}"
        status = "stopped" if i % 9 == 0 else "running"
        host = f"CNA-{i % ARGS.cna + 1:02d}"
        vcpu = [2, 4, 4, 8][i % 4]
        mem = [4, 8, 16, 32][i % 4]
        cpu = round((i * 37) % 85 + 3.5, 1) if status == "running" else 0
        memu = round((i * 53) % 70 + 20.5, 1) if status == "running" else 0
        ip = f"192.168.{10 + i // 250}.{i % 250 + 1}" if status == "running" else ""
        disks = [(60, True, 20 + i % 30, 18 + i % 28)]
        if i % 3 == 0:
            disks.append((200, i % 2 == 0, 80 + i % 90, 70 + i % 80))
        defs.append((name, status, host, vcpu, mem, cpu, memu, ip, disks))
    return defs[:ARGS.vms]


def build_state():
    vol_id = 0
    for i, (name, status, host, vcpu, mem, cpu, memu, ip, disks) in \
            enumerate(vm_defs(), 1):
        vm_id = f"i-{i:08d}"
        disk_objs = []
        for gb, thin, prov, user in disks:
            vol_id += 1
            urn = f"urn:sites:{SITE}:volumes:{vol_id}"
            disk_objs.append({"quantityGB": gb, "volumeUrn": urn,
                              "isThin": thin, "sequenceNum": len(disk_objs) + 1})
            VOLUMES.append({
                "urn": urn, "uri": f"/service/sites/{SITE}/volumes/{vol_id}",
                "name": f"{name}-disk{len(disk_objs)}", "quantityGB": gb,
                "status": "USE", "isThin": thin, "type": "normal",
                "datastoreUrn": f"urn:sites:{SITE}:datastores:1",
                "datastoreName": "DS-SSD-01",
                "volProvisionSize": prov * 1024, "userUsedSize": user * 1024,
                "bindToVm": 3,
            })
        if i > len(VM_DEFS) and status == "running":
            # 即時用量跟返自己條一日曲線而家呢一刻嘅值
            cpu = round(curve_value(i, "cpu_usage", time.time()), 1)
            memu = round(curve_value(i, "mem_usage", time.time()), 1)
        VMS.append({
            "name": name, "status": status, "cpuUsage": cpu, "memUsage": memu,
            "hostName": host, "clusterName": "Cluster-A",
            "uri": f"/service/sites/{SITE}/vms/{vm_id}",
            "urn": f"urn:sites:{SITE}:vms:{vm_id}",
            "uuid": f"mock-uuid-{i:04d}", "isTemplate": False,
            "vmConfig": {"cpu": {"quantity": vcpu},
                         "memory": {"quantityMB": mem * 1024},
                         "disks": disk_objs},
            "nics": [{"ip": ip}] if ip else [],
            # deliberately included: console backend must strip these
            "vncAcessInfo": {"vncPassword": "should-be-stripped"},
        })
        SNAPSHOTS[vm_id] = []
    seed_snapshots()


def _snap(vm_id, name, snap_type="normal", desc="", hours_ago=24,
          status="ready", size_mb=2048):
    _next_snap[0] += 1
    created = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=hours_ago)
    snap = {
        "name": name, "type": snap_type, "description": desc,
        "status": status, "snapProvisionSize": size_mb,
        "createTime": created.strftime("%Y-%m-%d %H:%M:%S"),
        "uri": f"/service/sites/{SITE}/vms/{vm_id}/snapshots/{_next_snap[0]}",
        "urn": f"urn:sites:{SITE}:vms:{vm_id}:snapshots:{_next_snap[0]}",
        "vmUrn": f"urn:sites:{SITE}:vms:{vm_id}",
        "childSnapshots": [],
    }
    SNAPSHOTS[vm_id].append(snap)
    return snap


def seed_snapshots():
    _snap("i-00000001", "before-patch", desc="打 patch 之前", hours_ago=48)
    _snap("i-00000001", "after-patch", hours_ago=46)
    _snap("i-00000001", "backup-20261217", snap_type="CBTbackup",
          desc="備份系統快照（鎖定示範）", hours_ago=5, size_mb=8192)
    _snap("i-00000001", "secure-keep", snap_type="secure",
          desc="安全快照（鎖定示範）", hours_ago=72)
    _snap("i-00000002", "before-upgrade", desc="升級資料庫之前", hours_ago=96,
          size_mb=16384)
    _snap("i-00000002", "weekly-keep", hours_ago=12)
    _snap("i-00000003", "clean-install", hours_ago=240)


def add_task(name, entity):
    _next_task[0] += 1
    task = {"name": name, "entityName": entity, "status": "success",
            "progress": 100,
            "startTime": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "uri": f"/service/sites/{SITE}/tasks/{_next_task[0]}"}
    TASKS.insert(0, task)
    return task["uri"]


def build_hosts():
    return [
        {"name": f"CNA-{i:02d}", "status": "normal",
         "ip": f"192.168.1.{20 + i}",
         "cpuUsedCores": 10 + (i * 3) % 18, "cpuTotalCores": 32,
         "memUsedSizeMB": (64 + (i * 7) % 56) * 1024,
         "memTotalSizeMB": 131072,
         "cpuUsage": round(25 + (i * 11) % 55 + 0.5, 1),
         "memUsage": round(45 + (i * 9) % 45 + 0.5, 1),
         "cpuMuxRatio": round(1.2 + (i % 5) * 0.3, 1),
         "uri": f"/service/sites/{SITE}/hosts/{i}",
         "urn": f"urn:sites:{SITE}:hosts:{i}"}
        for i in range(1, ARGS.cna + 1)]


HOSTS = []


class Handler(BaseHTTPRequestHandler):
    server_version = "MockVRM/1.0"

    def log_message(self, fmt, *args):
        print(f"{self.command} {urlparse(self.path).path}", flush=True)

    def send_json(self, status, obj, headers=None):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json;charset=UTF-8")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def error(self, status, code, msg):
        self.send_json(status, {"errorCode": code, "errorDes": msg})

    def body_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            return {}

    def authed(self):
        token = self.headers.get("X-Auth-Token", "")
        return token in TOKENS and TOKENS[token] > time.time()

    # ---------- session ----------
    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/service/session":
            return self.login()
        if not self.authed():
            return self.error(401, "10000001", "token invalid or expired")
        with LOCK:
            return self.route_post(path)

    def login(self):
        accept = self.headers.get("Accept", "")
        m = re.search(r"version=([0-9.]+)", accept)
        if m and m.group(1) != "8.1":
            return self.error(400, "10000022",
                              "interface version not supported")
        key = self.headers.get("X-Auth-Key", "")
        algo = self.headers.get("X-ENCRYPT-ALGORITHM", "0")
        expected = (ARGS.password if algo == "1" else
                    hashlib.sha256(ARGS.password.encode()).hexdigest())
        if not self.headers.get("X-Auth-User") or key != expected:
            return self.error(401, "10000003",
                              "username or password incorrect")
        token = secrets.token_hex(16)
        TOKENS[token] = time.time() + ARGS.token_ttl
        self.send_json(200, {"validity": ARGS.token_ttl * 1000},
                       {"X-Auth-Token": token})

    def route_post(self, path):
        m = re.match(rf"^/service/sites/{SITE}/vms/([\w-]+)/snapshots$", path)
        if m:
            return self.create_snapshot(m.group(1))
        m = re.match(rf"^/service/sites/{SITE}/vms/([\w-]+)/snapshots/"
                     r"(\d+)/action/resumevm$", path)
        if m:
            snap = self.find_snap(m.group(1), m.group(2))
            if not snap:
                return self.error(404, "10300109", "snapshot not exist")
            uri = add_task(f"Restore VM snapshot {snap['name']}",
                           self.vm_name(m.group(1)))
            return self.send_json(200, {"taskUri": uri})
        if path == f"/service/sites/{SITE}/monitors/objectmetric-curvedata":
            return self.perf()
        return self.error(404, "10000008", f"no such POST {path}")

    def create_snapshot(self, vm_id):
        if vm_id not in SNAPSHOTS:
            return self.error(404, "10000008", "VM not exist")
        body = self.body_json()
        name = str(body.get("name") or "snapshot")
        snap = _snap(vm_id, name, desc=str(body.get("description") or ""),
                     hours_ago=0, size_mb=1024)
        uri = add_task(f"Create VM snapshot {name}", self.vm_name(vm_id))
        self.send_json(200, {"taskUri": uri, "uri": snap["uri"],
                             "urn": snap["urn"]})

    def perf(self):
        # 每部 VM 有自己嘅一日曲線：用 VM 編號做種子定 profile
        # （閒置/低用量/正常/繁忙），加辦公時間高峰形狀，部部唔同。
        body = self.body_json()
        items = []
        for req in body if isinstance(body, list) else []:
            metric = req.get("metricId", "")
            urn = req.get("urn", "")
            start = int(req.get("startTime") or time.time() - 3600)
            end = int(req.get("endTime") or time.time())
            interval = max(60, int(req.get("interval") or 300))
            # 查一個月都得：點數太多就自動拉疏粒度，最多約 2000 點
            while (end - start) // interval > 2000:
                interval *= 2
            m_idx = re.search(r"(\d+)$", str(urn).rstrip("/"))
            idx = int(m_idx.group(1)) if m_idx else \
                sum(ord(c) for c in str(urn))
            rng = random.Random(idx * 104729
                                + sum(ord(c) for c in metric))
            if metric in ("cpu_usage", "mem_usage"):
                points = []
                t = start
                while t <= end:
                    v = curve_value(idx, metric, t) + rng.uniform(-3, 3)
                    points.append({"time": t,
                                   "value": round(min(100, max(0, v)), 2)})
                    t += interval
                unit = "%"
            else:
                base = {"nic_byte_in": (5000, 4000),
                        "nic_byte_out": (3000, 2500),
                        "disk_io_in": (800, 600),
                        "disk_io_out": (500, 400)}
                mid, amp = base.get(metric, (10, 5))
                mid *= rng.uniform(0.3, 2.5)
                points = []
                t = start
                while t <= end:
                    v = mid + amp * math.sin((t / 900) + idx)
                    points.append({"time": t,
                                   "value": round(max(0, v), 2)})
                    t += interval
                unit = "KB/s"
            items.append({"urn": urn, "metricId": metric,
                          "unit": unit, "metricValue": points})
        self.send_json(200, {"items": items})

    # ---------- GET / DELETE ----------
    def do_GET(self):
        parsed = urlparse(self.path)
        path, qs = parsed.path, parse_qs(parsed.query)
        if not self.authed():
            return self.error(401, "10000001", "token invalid or expired")
        with LOCK:
            return self.route_get(path, qs)

    def route_get(self, path, qs):
        def page(items, key):
            limit = int(qs.get("limit", ["100"])[0])
            offset = int(qs.get("offset", ["0"])[0])
            return self.send_json(200, {"total": len(items),
                                        key: items[offset:offset + limit]})
        if path == "/service/sites":
            return self.send_json(200, {"sites": [{
                "name": "MockSite", "uri": f"/service/sites/{SITE}",
                "urn": f"urn:sites:{SITE}", "isSelf": True}]})
        if path == f"/service/sites/{SITE}/vms":
            return page(VMS, "vms")
        if path == f"/service/sites/{SITE}/hosts":
            return self.send_json(200, {"total": len(HOSTS), "hosts": HOSTS})
        if path == f"/service/sites/{SITE}/clusters":
            return self.send_json(200, {"clusters": [{
                "name": "Cluster-A", "description": f"生產集群（{ARGS.cna} 部 CNA）",
                "uri": f"/service/sites/{SITE}/clusters/10",
                "urn": f"urn:sites:{SITE}:clusters:10",
                "cpuResource": {"totalSizeMHz": 288000},
                "memResource": {"totalSizeMB": 393216}}]})
        if path == f"/service/sites/{SITE}/datastores":
            return self.send_json(200, {"datastores": [
                {"name": "DS-SSD-01", "status": "normal", "capacityGB": 4096,
                 "usedSizeGB": 2450, "freeSizeGB": 1646,
                 "uri": f"/service/sites/{SITE}/datastores/1"},
                {"name": "DS-HDD-01", "status": "normal", "capacityGB": 8192,
                 "usedSizeGB": 3100, "freeSizeGB": 5092,
                 "uri": f"/service/sites/{SITE}/datastores/2"}]})
        if path == f"/service/sites/{SITE}/tasks":
            return page(TASKS, "tasks")
        if path == f"/service/sites/{SITE}/volumes":
            return page(VOLUMES, "volumes")
        if path == f"/service/sites/{SITE}/action/batchquerysnapshot":
            if ARGS.fail_batch_snapshot:
                return self.error(403, "10000002",
                                  "batchquerysnapshot not permitted (mock)")
            all_snaps = [dict(s, vmName=self.vm_name(vm_id))
                         for vm_id, snaps in SNAPSHOTS.items()
                         for s in snaps]
            limit = int(qs.get("limit", ["50"])[0])
            offset = int(qs.get("offset", ["0"])[0])
            return self.send_json(200, {
                "total": len(VMS),
                "vmSnapshots": all_snaps[offset:offset + limit]})
        m = re.match(rf"^/service/sites/{SITE}/vms/([\w-]+)/snapshots$", path)
        if m:
            snaps = SNAPSHOTS.get(m.group(1))
            if snaps is None:
                return self.error(404, "10000008", "VM not exist")
            return self.send_json(200, {"rootSnapshots": snaps,
                                        "currentSnapshot": None})
        m = re.match(rf"^/service/sites/{SITE}/tasks/(\d+)$", path)
        if m:
            task = next((t for t in TASKS
                         if t["uri"].endswith("/" + m.group(1))), None)
            if task:
                return self.send_json(200, task)
            return self.error(404, "10000008", "task not exist")
        return self.error(404, "10000008", f"no such GET {path}")

    def do_DELETE(self):
        path = urlparse(self.path).path
        if path == "/service/session":
            TOKENS.pop(self.headers.get("X-Auth-Token", ""), None)
            return self.send_json(200, {})
        if not self.authed():
            return self.error(401, "10000001", "token invalid or expired")
        with LOCK:
            m = re.match(rf"^/service/sites/{SITE}/vms/([\w-]+)/snapshots/"
                         r"(\d+)$", path)
            if m:
                snap = self.find_snap(m.group(1), m.group(2))
                if not snap:
                    return self.error(404, "10300109", "snapshot not exist")
                SNAPSHOTS[m.group(1)].remove(snap)
                uri = add_task(f"Delete VM snapshot {snap['name']}",
                               self.vm_name(m.group(1)))
                return self.send_json(200, {"taskUri": uri})
            return self.error(404, "10000008", f"no such DELETE {path}")

    def find_snap(self, vm_id, snap_id):
        return next((s for s in SNAPSHOTS.get(vm_id, [])
                     if s["uri"].endswith("/" + snap_id)), None)

    def vm_name(self, vm_id):
        vm = next((v for v in VMS if v["uri"].endswith("/" + vm_id)), None)
        return vm["name"] if vm else vm_id


def main():
    global ARGS
    ap = argparse.ArgumentParser(description="Mock FusionCompute VRM API")
    ap.add_argument("--port", type=int, default=18080)
    ap.add_argument("--password", default="mockpass")
    ap.add_argument("--token-ttl", type=int, default=600,
                    help="token validity seconds (default 600)")
    ap.add_argument("--fail-batch-snapshot", action="store_true",
                    help="batchquerysnapshot returns 403 (test fallback)")
    ap.add_argument("--cna", type=int, default=10, help="CNA hosts (default 10)")
    ap.add_argument("--vms", type=int, default=1000, help="VMs (default 1000)")
    ARGS = ap.parse_args()
    HOSTS.extend(build_hosts())
    build_state()
    server = ThreadingHTTPServer(("127.0.0.1", ARGS.port), Handler)
    print(f"Mock VRM: http://127.0.0.1:{ARGS.port}  "
          f"({ARGS.cna} CNA, {ARGS.vms} VMs, site {SITE})")
    print(f"Login: any username / password {ARGS.password!r} / "
          f"interface user / API version 8.1")
    print("Ctrl+C to stop. State resets on restart.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
