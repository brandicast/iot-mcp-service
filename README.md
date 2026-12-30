# IoT MCP Service (`iot_mcp_service`)

以 **Node.js 24（TypeScript ESM）**、**`node:sqlite`**、**`@modelcontextprotocol/sdk`**（Streamable HTTP `/mcp`）與靜態 **RWD Web Dashboard**（`/`）打造的輕量級 All-in-One IoT 中樞服務。

本專案旨在取代舊版 `brandicast/mimosa`，提供以下核心能力：
- **可靠的 TCP `9613` 接收管線**：每個 Socket 採獨立行緩衝區（去除 `\0`、`\n` 斷行、單筆 256 KB 上限防護），並完整遍歷 `eventLog[]` 陣列，解決舊版單封包多筆事件漏接問題。
- **Philio Gateway 雙通道整合**：整合 **Channel A（TCP `9613` 即時推播）** 與 **Channel B（HTTP CGI `/sdk.cgi` & `/network.cgi` 主動同步與控制）**，並內建 Z-Wave RF Busy 串行重試佇列。
- **電表異常過濾與斷電歸零補償**：過濾 Gateway 異常電表欄位與亂序歷史補抓樣本，並透過單調遞增的 `EnergyTotalizer` 自動偵測並接續智慧插座斷電歸零後的累計度數（不設高功率上限，正常支援吹風機、電暖器等高負載家電）。
- **SQLite WAL 混合儲存與 30 天保留策略**：使用 Node 24 內建 `node:sqlite`，保留最新狀態快照與 30 天歷史事件／用電／稽核紀錄，並永久保存裝置別名與 `energy_counters` 計量基準。
- **分角色 Multi-Agent MCP Server & 方案 B Web Dashboard**：區網內提供 `readonly` / `control` / `admin` 分級 Bearer Token MCP 端點；Dashboard 預設區網唯讀瀏覽，寫入與設定操作輸入一次密碼核發簽章 Cookie 解鎖。

---

## 快速開始（本機開發）

1. 安裝相依套件（需 **Node.js 24+**）：
   ```bash
   npm install
   ```

2. 依 [`.env.example`](./.env.example) 建立 `.env`，並填入產生後的金鑰（見下方[產生 `.env` 金鑰與憑證](#產生-env-金鑰與憑證)）以及 Philio Gateway 連線資訊（`PHILIO_GATEWAY_HOST`、`PHILIO_GATEWAY_USER`、`PHILIO_GATEWAY_PASS`）。

3. （選用）執行本機脫敏探測腳本（讀取 `.env` 並自動遮罩敏感資訊，僅輸出裝置結構摘要）：
   ```bash
   npm run probe:gateway
   ```
   若要啟用即時秒級推播，請確認 Philio Gateway 的 Socket 目標 IP 與 Port 已指向本服務主機（見下方[Philio Gateway 設定](#philio-gateway-設定tcp-即時推播與雙通道說明)）。

4. 執行型別檢查、建置與自動化測試：
   ```bash
   npm run typecheck
   npm run build
   npm test
   ```

5. 啟動服務：
   ```bash
   npm run start
   ```

---

## 產生 `.env` 金鑰與憑證

### 1. `DASHBOARD_ADMIN_PASS_HASH`（Dashboard 解鎖密碼雜湊）

用於 Web Dashboard 方案 B 的寫入／管理解鎖驗證。請執行內建腳本產生雜湊（密碼長度至少 4 字元）：

```bash
# 互動式輸入密碼
npm run hash:password

# 或直接以參數傳入密碼
npm run hash:password -- "your-strong-password"
```

將輸出的整行 `DASHBOARD_ADMIN_PASS_HASH=scrypt:<salt>:<hash>` 複製貼入 `.env`。

### 2. `DASHBOARD_COOKIE_SECRET`（Cookie 簽章金鑰）

用於簽署 Dashboard `HttpOnly` 解鎖 Cookie 的 HMAC 金鑰（長度須 **32 字元以上**）。請產生一組獨立的 64 字元十六進位隨機金鑰（**切勿與管理密碼共用**）：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

將輸出結果貼入 `.env` 的 `DASHBOARD_COOKIE_SECRET=` 欄位。更換此金鑰只會讓既有的瀏覽器解鎖 Cookie 失效，使用者重新輸入密碼解鎖即可。

### 3. `MCP_TOKENS`（Multi-Agent Bearer Token）

為每個 MCP Client（`readonly` / `control` / `admin`）產生獨立的高強度隨機 Bearer Token：

```bash
# 產生單一隨機 Token
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

# 或一次產生完整三角色 MCP_TOKENS 設定行
node -e "const c=require('crypto'); const g=()=>c.randomBytes(24).toString('base64url'); console.log('MCP_TOKENS=gemini_agent:readonly:'+g()+';desktop_agent:control:'+g()+';admin_agent:admin:'+g())"
```

`.env` 支援以下兩種格式：
- **分號分隔**：`name:role:token;name2:role2:token2`
- **JSON 陣列**：`[{"name":"gemini_agent","role":"readonly","token":"..."}]`

---

## Philio Gateway 設定（TCP 即時推播與雙通道說明）

本服務採用雙通道架構：
- **Channel B（HTTP CGI 主動輪詢與控制）**：只要 `.env` 設定好 `PHILIO_GATEWAY_HOST` 與帳密，服務啟動時即會主動同步裝置，並每隔 `PHILIO_SYNC_INTERVAL_MS`（預設 `300000` ms = 5 分鐘）透過 `/network.cgi?jsongetevent` 補抓事件與更新 Gateway 狀態。
- **Channel A（TCP `9613` 即時推播）**：若要獲得**秒級即時事件推播**，必須將 Philio Gateway 的 Socket 推播目標指向執行本服務的主機 IP 與 Port（`PHILIO_TCP_PORT`，預設 `9613`）。

依據 Philio Gateway SDK v0.39 第 11.7 節（`Socket`），可透過 HTTP 指令設定 Gateway（Gateway V1.72 以上須帶 HTTP Basic Auth）：

### 1. 查詢目前 Gateway Socket 設定

```bash
curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?getsocketaddr"
curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?getsocketport"
curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?getsocketsec"
```

### 2. 設定 Socket 目標 IP、Port 並寫入套用

1. **設定 Socket 伺服器 IP**（填入運行 `iot_mcp_service` 的主機 IP，例如 `<SERVER_IP>`）：
   ```bash
   curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?setsocketaddr=<SERVER_IP>"
   ```
2. **設定 Socket 伺服器 Port**（須與 `.env` 的 `PHILIO_TCP_PORT` 一致，預設 `9613`）：
   ```bash
   curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?setsocketport=9613"
   ```
3. **送出 Commit（必要步驟，否則新 IP 與 Port 不會生效）**：
   ```bash
   curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?socketcommit"
   ```

> **注意事項：**
> - 也可直接在區網瀏覽器開啟上述 URL（Gateway 會跳出 Basic Auth 登入視窗）。
> - 請確認 `getsocketsec` 回傳為 `0`（明文 TCP；若不是請先執行 `network.cgi?setsocketsec=0` 再執行 `socketcommit`），並確認主機防火牆與 Docker Port 映射已開放 `9613/tcp`。
> - 若從舊版 `mimosa` 切換至本服務，請先停用舊 `mimosa` 容器再啟動 `iot_mcp_service`，避免 `9613` Port 衝突。

---

## MCP Client 設定（Streamable HTTP）

端點位址：`http://<SERVER_IP>:7000/mcp`（僅限區網或 Docker 內部網路使用，**切勿將 `/mcp` 暴露至公網**）。

```json
{
  "mcpServers": {
    "iot-home": {
      "type": "streamable-http",
      "url": "http://<SERVER_IP>:7000/mcp",
      "headers": {
        "Authorization": "Bearer <token-from-MCP_TOKENS>"
      }
    }
  }
}
```

### 角色權限分級（`MCP_TOKENS`）
- `readonly`：可讀取所有 `iot://*` Resources 與唯讀查詢 Tools（`list_devices`、`get_device_state`、`query_events`、`get_alerts`、`get_energy_report`）。
- `control`：包含 `readonly` 權限 + 裝置控制（`control_switch`、`set_dimmer`、`trigger_scene`、`refresh_device_state`）。
- `admin`：包含 `control` 權限 + `set_device_config`（Z-Wave 裝置參數設定）。

更多不同 Client（Antigravity、Claude Desktop、Cursor、OpenClaw / mcporter 等）的詳細設定範例，請參閱 [docs/MCP_CLIENT_INTEGRATION.md](./docs/MCP_CLIENT_INTEGRATION.md)。

---

## Docker 部署（相容 `docker-compose` v1）

```bash
docker-compose up -d --build
```

- `docker-compose.yml` 採用標準 Compose `version: "3.7"` 語法（相容舊版 `docker-compose` v1），並為建置階段設定 `build.network: host`，避免 VM 巢狀虛擬化／PPPoE MTU 限制造成 `npm ci` 下載時出現 TLS `bad record mac` 錯誤。
- 持久化目錄以完整目錄掛載：`./data` → `/app/data`（確保 SQLite WAL 伴生檔 `iot.db-wal`、`iot.db-shm` 正常運作）與 `./logs` → `/app/logs`（大小上限輪替日誌 `app.log`–`app.log.5`，單檔 `10 MB` 最多保留 `5` 份）。
- 容器記憶體上限設為 `256M`（`deploy.resources.limits.memory: 256M`），並限制容器 `json-file` stdout 日誌大小，適合低資源主機長期運行。

---

## 相關文件

- [系統需求與架構規格書（docs/SPEC.md）](./docs/SPEC.md)
- [MCP Client 整合指南（docs/MCP_CLIENT_INTEGRATION.md）](./docs/MCP_CLIENT_INTEGRATION.md)
- [Philio PSC03 Gateway / PAN03 電表異常技術報告（docs/PHILIO_PAN03_METER_ISSUE_REPORT.md）](./docs/PHILIO_PAN03_METER_ISSUE_REPORT.md)
- [QA 回歸測試檢查清單（docs/QA_REGRESSION_CHECKLIST.md）](./docs/QA_REGRESSION_CHECKLIST.md)
- [待辦事項與後續評估（TODO.md）](./TODO.md)

---

## 已知硬體相容性註記（Philio PAN03）

在實機環境（`PSC03` Gateway `1.133.597` 搭配 `PAN03` `0101010F` `App v1.15`）觀察到 Gateway 回傳的 `meter` 物件出現異常結構（`pf: 44494`、`voltage: 0`、`current: 0`、`watt: 1`），且 Gateway 會將即時功率（`0.01 W`）與累計度數（`0.01 kWh`）輪流覆寫進同一個 `meter.kwh` 欄位（`eventCode: 4804`、`dataUnit: 9`）。

為避免誤將此跳動當成斷電歸零造成用電度數灌水，同時在不做定期輪詢、維持裝置主動回報的前提下恢復該插座的即時瓦數與月用電統計，本服務採取以下「**事件驅動分流（從啟動當下開始計算）**」策略：

1. **過濾歷史／損毀結構**：[decoder.ts](./src/providers/philio/decoder.ts) 偵測到此異常結構時不直接採信其原始 `meter` 數值，也不回放啟動前 Gateway 緩衝區的舊混淆事件。
2. **啟動單次基準校準**：服務啟動 `syncDevices()` 時，若偵測到裝置具備此異常結構，會依序呼叫一次 `getmeter(val: 0)` 與 `getmeter(val: 2)` 取得當下的真實累計度數（`kWh`）與即時功率（`W`）作為起算基準（當日 delta 從 `0` 起算）。
3. **平常零輪詢被動分流**：之後裝置主動透過 TCP `9613` 推播 `4804` 事件時（設值為 `X = meter.kwh * 0.01`）：
   - `X < 目前基準 kWh`：必為即時功率 `X W`（**0 次** Gateway 查詢，直接更新即時瓦數）。
   - `X ≈ 目前基準 kWh`：確認累計度數未變（**0 次** Gateway 查詢）。
   - `X > 目前基準 kWh`（例如接上吹風機／電暖器等高負載，或真正累積電量增加）：僅於該瞬間補發一次 `getmeter(val: 0)` 向 Gateway 核對真實 `kWh`，藉此精準區分「高功率負載」與「實際用電增量」。

詳細實測紀錄、原始 Payload 證據與版本資訊請參閱 [docs/PHILIO_PAN03_METER_ISSUE_REPORT.md](./docs/PHILIO_PAN03_METER_ISSUE_REPORT.md)。
