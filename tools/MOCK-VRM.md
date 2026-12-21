# Mock FusionCompute VRM API server

俾 [fusioncompute-vrm-web](https://github.com/comeonow/fusioncompute-vrm-web)
做本地測試嘅假 VRM。只用 Python 標準庫，唔使裝任何嘢。
狀態放記憶體：1 個站點、10 部 CNA、1000 部 VM（預設，`--cna`／`--vms` 可改，細 demo 用 `--cna 3 --vms 10`），快照建立／還原／刪除、
定時快照同保留清理都真係會改狀態，性能圖表回合成曲線。

## 用法

開兩個 terminal：

```bash
# Terminal 1：假 VRM
python3 mock_vrm.py            # http://127.0.0.1:18080

# Terminal 2：控制台
python3 server.py              # http://127.0.0.1:8765
```

控制台登入填：

| 欄位 | 值 |
|---|---|
| VRM API 地址 | `http://127.0.0.1:18080` |
| 用戶名 | 任何（例如 `mockuser`） |
| 密碼 | `mockpass` |
| 用戶類型 | 接口對接用戶（2） |
| 接口版本 | `8.1`（填其他會收到 10000022，可以試自動重試） |

## 選項

```bash
python3 mock_vrm.py --port 18080 --password yourpass --token-ttl 600
python3 mock_vrm.py --fail-batch-snapshot   # batchquerysnapshot 回 403，
                                            # 試逐部 VM fallback
```

## 行為跟真 VRM 嘅地方

- 登入 `POST /service/session`，SHA-256（algorithm 0）同明文（1）都支援，
  錯密碼回 401 + errorCode；token 喺 `X-Auth-Token` header，預設 600 秒
- 接口版本唔係 8.1 回 errorCode `10000022`
- VM 清單、hosts、clusters、datastores、tasks、volumes（分頁）
- `batchquerysnapshot` 一次過攞全部快照；逐部 VM 快照樹
- 快照建立／還原（`resumevm`）／刪除，backup／secure 快照示範鎖定
- 性能歷史 `objectmetric-curvedata` 回 CPU／記憶體／網絡／磁碟曲線
- VM 回應故意帶 `vncAcessInfo` 假密碼，驗證控制台後端有剷走

重啟即重置狀態。Ctrl+C 停止。
