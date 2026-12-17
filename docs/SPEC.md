# IoT MCP Service 系統需求與架構規格書（SPEC）

- **專案名稱**：`iot_mcp_service`
- **文件版本**：v1.0.2-draft（以 Philio Gateway SDK v0.39 / V1.117+ 為基準，補齊持久化目錄與日誌輪替規格）
- **最後更新**：2026-12-13
- **目標運行主機**：低資源 Linux VM / 迷你主機（約 2 vCPU / 2 GiB RAM，Ubuntu LTS + Docker）
- **技術棧**：Node.js 24+（TypeScript ESM）+ `@modelcontextprotocol/sdk` + `node:sqlite` + 原生 `fetch` + `zod`

---

## 1. 專案概述與目標（Overview & Goals）

本專案旨在取代既有的 `brandicast/mimosa`（`2.5/mimosa`），重新打造一個**輕量、可擴充、具備狀態持久化與雙向控制能力**的現代化 IoT 中樞服務，同時對外提供 **Multi-Agent MCP Server** 與 **RWD Web Dashboard**。

### 1.1 解決舊版 `2.5/mimosa` 的核心痛點

| 舊版問題 | 新版解法 |
| :--- | :--- |
| TCP `9613` `data` 事件直接 `split("\n")`，未處理拆包／黏包 | 實作 per-socket line buffer（`\0` 去除、`\n` 斷行、單筆上限防護） |
| 僅處理 `dataJson.eventLog[0]`，單封包多筆事件會漏接 | 完整遍歷 `eventLog[]` 陣列並逐筆正規化與去重 |
| 僅被動等待 Gateway 推播，無主動查詢與控制能力 | 整合 Philio HTTP CGI（`/sdk.cgi` & `/network.cgi`）與 RF Busy 串行佇列 |
| 無狀態記憶與歷史儲存，無法回答歷史與用電查詢 | 導入 SQLite Hybrid Schema（最新快照 + 30 天歷史 + 斷電歸零補償計量） |
| 舊映像檔逾 1.1 GB，不利於 1.9 GiB RAM 主機長期維運 | 採 `node:24-alpine` Multi-stage build，目標映像檔 `< 200 MB`、執行期記憶體 `60–120 MB` |

### 1.2 核心設計目標

1. **All-in-One 單一輕量服務**：在單一 Node.js 行程內整合 Philio 雙通道接入、SQLite 儲存、MCP Streamable HTTP 端點，以及純靜態打包的 RWD Web Dashboard。
2. **從第一天內建 Multi-Home + Provider 抽象**：Phase 1 先完整支援主家（Philio Gateway），資料模型與介面預先抽象，讓 Phase 2 透過 MQTT 接入第二個家（SmartThings Cloud）時無需重構資料庫、API 或 UI。
3. **安全與便利平衡**：LAN 內多個 AI Agent 透過分角色靜態 Bearer Token 無感連線；Dashboard 採用「預設 LAN 唯讀檢視、寫入／設定輸入一次密碼解鎖」模式；Philio Gateway 帳密全程以 `.env` 隔離且日誌強制脫敏。

---

## 2. 目標環境與資源約束（Target Environment & Constraints）

考量目標主機總記憶體僅約 **2 GiB**，且常駐反向代理（如 Nginx / Tunnel）、AI Agent、MQTT Broker（Mosquitto）與通知服務等既有容器，因此資源控管為第一優先：

### 2.1 技術棧與資源預算

- **執行環境**：Node.js 24+（已驗證本機 `v24.21.0`）、TypeScript（ESM 編譯產物運行）。
- **核心依賴極簡化**：
  - MCP：`@modelcontextprotocol/sdk`
  - 資料庫：Node.js 24 內建 **`node:sqlite`**（免 C++ native addon 編譯，Windows / Alpine Linux 行為一致）
  - 驗證與 HTTP Client：`zod` + Node 24 原生 `fetch`
  - Web Dashboard 前端：編譯為純靜態資源（HTML / CSS / JS），由同一 Node.js HTTP Server 直接託管，**禁止多開前端容器**。
- **容器預算**：
  - `Dockerfile`：Multi-stage build，最終運行基底為 `node:24-alpine`（目標映像檔 `< 200 MB`）。
  - `docker-compose.yml`：設定 `mem_limit: 256m`（常駐目標 `60–120 MB`）。

### 2.2 Port 規劃與現有服務共存策略

| Port / 網路 | 用途 | 備註 |
| :--- | :--- | :--- |
| **TCP `9613`** | Philio Gateway 主動事件推播接收 | 新舊服務驗證穩定後，停用舊 `mimosa` 容器並由本服務接手 |
| **HTTP `7000`**（可於 `.env` 調整） | `/mcp`、`/api/*`、`/api/events/stream`（SSE）、`/`（Dashboard） | 可透過 .env 調整以避免與同主機既有服務衝突 |
| **Mosquitto `1883`** | **保留不動** | 持續提供 VM 其他服務使用；Phase 2 由 `MqttProvider` 訂閱 |
| **Docker 網路** | 接入共用的內部網路（如 `proxy_net`） | 讓同主機 AI Agent 與反向代理容器可內網互通 |

### 2.3 Graceful Shutdown 生命週期

收到 `SIGINT` 或 `SIGTERM` 時依序執行：
1. 停止接收新的 HTTP / MCP / TCP 連線，關閉 SSE 串流。
2. 排空進行中的 Gateway HTTP Command Queue（或等待至 timeout 上限）。
3. 呼叫所有已註冊 Provider 的 `dispose()` 釋放計時器、Socket 與連線。
4. 執行 SQLite WAL checkpoint 並關閉資料庫連線，最後 flush 日誌安全退出。

### 2.4 持久化目錄、日誌輪替與 Docker Bind Mount 規劃

為配合 VM 48 GB 磁碟空間與容器重建／更新不遺失狀態，所有具狀態資料與日誌一律落於專案根目錄下的實體目錄並透過 Docker Bind Mount 持久化：

| 實體目錄（Host） | 容器掛載路徑 | 用途與設定鍵 | 設計與安全性說明 |
| :--- | :--- | :--- | :--- |
| `./data` | `/app/data` | SQLite 資料庫持久化（`DB_PATH=/app/data/iot.db`） | **必須以整個目錄掛載**，不可只掛載單一 `.db` 檔；因 SQLite WAL 模式會同目錄產生 `iot.db-wal` 與 `iot.db-shm`，單檔掛載將導致 WAL 異常或資料遺失。啟動時自動建立目錄。 |
| `./logs` | `/app/logs` | 應用程式輪替日誌（`LOG_DIR=/app/logs`） | 存放結構化日誌檔 `app.log` 與輪替歷史檔（`app.log.1`–`app.log.5`）。啟動時自動建立目錄。 |

#### 日誌大小限制與輪替（Size-Based Log Rotation）

- **應用程式檔案輪替**：
  - `LOG_LEVEL`：預設 `info`（可選 `debug` / `info` / `warn` / `error`）。
  - `LOG_MAX_SIZE_MB`：單一 `app.log` 大小上限，預設 `10` MB；達上限即自動輪替。
  - `LOG_MAX_FILES`：最多保留的歷史輪替檔數量，預設 `5`（即 `app.log` + 最多 5 個歷史檔，總日誌空間鎖定約 `<= 60 MB`）。
  - 寫入前一律經第 9 節憑證脫敏處理，並於 Graceful Shutdown 階段 flush 緩衝區。
- **Docker Stdout 容器日誌限制**：
  - 於 `docker-compose.yml` 同步設定 `json-file` driver 的 `max-size` 與 `max-file`，避免容器 `stdout` 長期累積撐爆 VM 磁碟。
- **Git 隔離**：`.gitignore` 須排除 `data/*`（保留 `!data/.gitkeep`）與 `logs/*`（保留 `!logs/.gitkeep`）。

#### 參考 `docker-compose.yml` 掛載配置

```yaml
version: "3.7"

services:
  iot_mcp_service:
    build:
      context: .
      network: host
    container_name: iot_mcp_service
    restart: unless-stopped
    env_file:
      - .env
    ports:
      - "9613:9613"
      - "7000:7000"
    volumes:
      - ./data:/app/data
      - ./logs:/app/logs
    deploy:
      resources:
        limits:
          memory: 256M
    logging:
      driver: "json-file"
      options:
        max-size: "10m"
        max-file: "3"
```

---

## 3. 系統架構與模組分層（System Architecture & Module Boundaries）

### 3.1 整體系統拓撲

```mermaid
flowchart LR
    subgraph HOME1 ["主家 LAN (192.168.x.x)"]
        PGW["Philio Gateway (<GATEWAY_IP>)"]
    end

    subgraph VM57 ["Docker 主機 (<SERVER_IP>, ~2 GiB RAM)"]
        subgraph CORE_SVC ["iot_mcp_service (單一容器 :9613 / :7000)"]
            P_ADAPTER["PhilioProvider (TCP:9613 + HTTP CGI Queue)"]
            M_ADAPTER["Phase 2: MqttProvider (選配外掛)"]
            BUS["Normalized Event Pipeline & EnergyTotalizer"]
            DB[("SQLite WAL (Hybrid Schema / 30天保留)")]
            HTTP_MCP["/mcp (Streamable HTTP)"]
            HTTP_UI["/ & /api/* & SSE (RWD Dashboard)"]
        end

        MOSQ["Mosquitto :1883 (保留共用)"]
        GEMINI["LAN AI Agent"]
        ST_BRIDGE["Phase 2: smartthings-bridge (僅對外收 Webhook)"]
        OUT_P3["Phase 3: 選配 ntfy / Outbound MQTT"]
    end

    subgraph CLIENTS ["LAN AI Agents & 使用者"]
        IDE["本機 IDE / Antigravity Desktop"]
        BROWSER["手機 / 桌機瀏覽器"]
    end

    subgraph CLOUD ["Phase 2: 異地第二個家"]
        ST_CLOUD["SmartThings Cloud"]
        CF["Cloudflare Tunnel / Nginx"]
    end

    PGW -->|TCP Push :9613| P_ADAPTER
    P_ADAPTER -->|HTTP POST /sdk.cgi & /network.cgi| PGW
    P_ADAPTER --> BUS
    M_ADAPTER -.-> BUS
    BUS --> DB
    DB --> HTTP_MCP
    DB --> HTTP_UI
    BUS -.-> OUT_P3

    GEMINI -->|LAN Bearer Token| HTTP_MCP
    IDE -->|LAN Bearer Token| HTTP_MCP
    BROWSER -->|預設唯讀 / Cookie 解鎖控制| HTTP_UI

    ST_CLOUD -.->|HTTPS Webhook| CF
    CF -.->|僅轉發 /webhooks/smartthings| ST_BRIDGE
    ST_BRIDGE <-.->|MQTT Pub/Sub QoS 1| MOSQ
    MOSQ <-.->|訂閱狀態 / 發佈指令| M_ADAPTER
```

### 3.2 單向依賴分層與目錄規劃

依賴方向嚴格限制為 **外層（Entry / HTTP / MCP / Providers）→ 內層（Services / Storage / Domain）→ 最底層純函式（Shared）**，嚴禁循環依賴或 import-time 副作用：

```text
iot_mcp_service/
├── docs/
│   └── SPEC.md                      # 本系統規格書
├── src/
│   ├── index.ts                     # 入口：載入全域設定、組裝 DI、啟動服務、graceful shutdown
│   ├── shared/                      # 最底層純函式工具（日期、脫敏 redactor、錯誤型別、驗證器）
│   ├── config/                      # 全域核心設定（Port、DB 路徑、Retention、Auth Token 設定）
│   ├── domain/
│   │   ├── models.ts                # Home / Device / Channel / NormalizedEvent / Capability 型別
│   │   └── provider.ts              # 標準 IoTProvider 介面、ProviderRegistry 與 Command 契約
│   ├── providers/
│   │   ├── philio/                  # Phase 1：Philio 專屬目錄
│   │   │   ├── config.ts            # loadPhilioConfig(env) 專屬設定解析
│   │   │   ├── lookup-tables.ts     # SDK v0.39 (V1.117+) / PAT05 / PST02 對照表
│   │   │   ├── decoder.ts           # 純函式事件與裝置狀態解碼器
│   │   │   ├── tcp-receiver.ts      # TCP 9613 server（per-socket buffer + 完整 eventLog[]）
│   │   │   ├── cgi-client.ts        # /sdk.cgi & /network.cgi Client（Basic Auth + 脫敏）
│   │   │   ├── command-queue.ts     # Z-Wave RF Busy 串行排程與重試佇列
│   │   │   └── philio-provider.ts   # 實作 IoTProvider 介面
│   │   └── mqtt/                    # Phase 2 預留：MqttProvider（對接 smartthings-bridge）
│   ├── storage/
│   │   ├── sqlite.ts                # node:sqlite 初始化、WAL、migration、retention 排程
│   │   ├── device-repo.ts           # homes / devices / device_channels 存取
│   │   ├── event-repo.ts            # events 增量寫入、去重與區間查詢
│   │   ├── energy-repo.ts           # energy_counters / energy_samples 存取
│   │   └── audit-repo.ts            # audit_logs 存取
│   ├── services/
│   │   ├── ingestion-service.ts     # 統一事件管線：去重、更新快照、觸發計量、推送 SSE
│   │   ├── energy-totalizer.ts      # 外接插座斷電歸零補償演算法
│   │   ├── command-service.ts       # 權限分級檢查、透過 ProviderRegistry 派送指令、寫 Audit Log
│   │   └── query-service.ts         # 裝置查詢、電量報表、異常告警彙整
│   ├── http/
│   │   ├── server.ts                # HTTP Server 路由分派、靜態檔託管、Auth Middleware
│   │   ├── auth.ts                  # LAN Token 驗證、Dashboard Cookie 解鎖與登入/登出
│   │   ├── api-routes.ts            # Dashboard REST API（/api/*）
│   │   └── sse.ts                   # 即時事件與狀態 SSE 推播（/api/events/stream）
│   └── mcp/
│       ├── server.ts                # Streamable HTTP MCP Server（/mcp）與 Session 管理
│       ├── tools/                   # 查詢、歷史、用電、告警與控制 Tools
│       ├── resources/               # iot:// Resources
│       └── prompts/                 # 日報與健康巡檢 Prompts
├── web/                             # RWD Dashboard 前端原始碼（建置後輸出至 dist/public）
├── data/                            # SQLite 持久化目錄（Docker bind mount 至 /app/data，.gitignore 排除）
├── logs/                            # 輪替日誌目錄（Docker bind mount 至 /app/logs，.gitignore 排除）
├── scripts/
│   └── probe-gateway.ts             # 本機自跑脫敏探測腳本（npm run probe:gateway）
├── tests/                           # 單元與整合測試
├── .env.example
├── .gitignore
├── Dockerfile
└── docker-compose.yml
```

---

## 4. Multi-Home 與 Pluggable Provider 抽象設計

### 4.1 明確領域語意（Explicit Semantics）

系統嚴格區分識別碼語意，禁止以單一欄位名稱混用不同概念：

| 欄位名稱 | 意義與格式範例 | 說明 |
| :--- | :--- | :--- |
| `home_id` | `home-main`、`home-remote` | 邏輯家庭／場域識別碼 |
| `provider` | `philio`、`mqtt-smartthings` | 資料來源 Provider 識別名稱 |
| `external_id` | Philio：`mac:uid`（如 `001122334455:260`）；SmartThings：`deviceUuid` | 外部系統原生裝置識別碼 |
| `device_id` | 系統全域主鍵（如 `philio:001122334455:260`） | 跨家庭、跨協定唯一裝置 ID，供 MCP、API 與 DB 外鍵使用 |
| `channel_id` | 整數或字串（Philio 預設 `0`、多路繼電器 `1`/`2`、SmartThings component 如 `main`） | 單一裝置下的子通道識別碼 |

### 4.2 標準化能力模型（Normalized Capabilities）

不論底層來自 Philio Z-Wave 或未來的 SmartThings Cloud，所有通道一律對映至統一能力集合：

- `switch`（開關狀態 `on`/`off`）
- `dimmer`（調光百分比 `0–100`）
- `power_meter`（即時功率 `W`、電壓 `V`、電流 `A`/`mA`、功率因數 `%`）
- `energy_meter`（累積用電 `kWh`，進入 `EnergyTotalizer` 處理斷電補償）
- `temperature`（攝氏 `°C`）
- `humidity`（相對濕度 `%`）
- `illuminance`（照度 `lux` 或 `%`）
- `motion`（PIR 移動偵測 `triggered`/`idle`）
- `contact`（門窗開關 `open`/`closed`）
- `air_quality`（`eco2_ppm`、`tvoc_ppb`、`pm1_0` / `pm2_5` / `pm4_0` / `pm10_0`（`µg/m³`））
- `uv_index`（紫外線指數 `UVI`）
- `gas_meter`（瓦斯錶累計量 `0.001 dm³` / `m³`）
- `tamper`（防拆觸發狀態）
- `battery`（`0–100%`、`low_battery` 旗標、或 `AC_POWER`）

### 4.3 標準 `IoTProvider` 介面契約

所有 Provider 由各自目錄的 `config.ts`（純函式 `loadConfig(env)`）解析設定並透過 Factory 建立，核心編排層不得出現 `if (provider === 'philio')` 之類硬編碼特例：

```typescript
export interface IoTProvider {
  readonly id: string;
  readonly homeId: string;

  start(): Promise<void>;
  dispose(): Promise<void>;

  syncDevices(): Promise<NormalizedDeviceSnapshot[]>;
  refreshDeviceState?(device: DeviceIdentity): Promise<NormalizedDeviceSnapshot | null>;
  executeCommand(command: DeviceCommand): Promise<CommandResult>;
  getHealth(): ProviderHealthStatus;
}
```

---

## 5. Philio Gateway 雙通道整合規格（Phase 1）

依據 PhilioSDK_v0.39_for_V117（**以 v0.39 / Gateway V1.117+ 為主要基準**），並同時參考 PAT05 User Manual 與 PST02 Manual，Philio Provider 採 **TCP 推播 + HTTP CGI 主動存取** 雙通道整合。

### 5.1 Channel A：TCP Event Receiver（Port `9613`）

- 監聽 `0.0.0.0:9613`（設定於 `.env`），接收 Gateway 主動推送的 JSON 封包。
- **Per-Socket 串流緩衝區**：
  - 每個 TCP Socket 維護獨立字串緩衝區，去除 `\0` 後依 `\n` 切割完整 JSON 行。
  - 設定單一緩衝區最大長度上限（如 `256 KB`），防止異常連線導致記憶體溢位（OOM）。
- **多事件陣列處理**：完整遍歷 `dataJson.eventLog` 陣列，結合外層 `dataJson.mac` 逐筆解碼，修正舊版僅讀 `eventLog[0]` 的缺陷（v0.39 第 12.2 節正式包含 `battery`、`home_id`、`timeStamp_ms` 等欄位）。
- **連線狀態與心跳追蹤**：記錄 Gateway TCP 連線狀態、最後封包時間與來源 IP（v0.39 第 11.7 節亦支援 Socket Heartbeat `getsockethbtime`/`setsockethbtime`）。
- **雙通道職責切分說明**：雖然 v0.39 第 11.7 節支援透過同一條 TCP Socket 下發 Control API 與 `network2`（涵蓋全部 `network.cgi` API），但為維持請求／回應語意單純、避免長連線與指令回覆交錯造成解析複雜度，Phase 1 仍採 **TCP 專責即時推播＋心跳監測、HTTP CGI 專責指令與同步** 的雙通道架構。

### 5.2 Channel B：HTTP CGI Client（Philio Gateway）

依據 Philio SDK v0.39 第 5、6、10、11、12 章：
- **認證方式**：依 `.env` 注入的 `PHILIO_GATEWAY_USER` / `PHILIO_GATEWAY_PASS` 組裝 HTTP Basic Auth Header（Gateway V1.72 以上必備）。
- **介面端點**：
  - `POST /sdk.cgi`（表單欄位 `json=...`）：執行裝置控制、查詢、喚醒佇列管理與參數設定。
  - `GET /network.cgi?...`：執行情境（`doscene`）、裝置群組與房間中繼資料讀取（`jsongetall`）、漏接事件補抓（`jsongetevent=seq`）、系統狀態與推播目標查詢（`uptime`、`memusage`、`getswversion`、`getgatewayname`、`getgatewaystartday`、`getsocketaddr`、`getsocketport`、`getsocketsec`、`getsockethbtime`、`getSaveDataWorking`）。註：`checkuimage`/`updateuimage` 已於 v0.37 廢棄；所有 `setsocket*` 寫入指令仍維持禁止。
- **啟動同步流程（Startup Sync）**：
  1. 呼叫 `{"control":{"cmd":"getinterface","uid":0}}` 取得 Gateway 介面、`panid`/`home_id`、`uid`（預設 `256`）與 `hw` 資訊（`mac`、`model` 如 `PSC03`、`revision`、`version`）。
  2. 呼叫 `{"control":{"cmd":"getdevice","uid":interfaceUid}}` 一次拉回所有已納管裝置、通道、目前數值與電量（含 v0.39 新增欄位：`home_id`、`rssi`、`serial`、`lasttampertime_utc`、`lastbeattime_utc`、`response_time`、`type`），確保服務剛啟動即擁有完整裝置清單。
  3. （可選）呼叫 `network.cgi?jsongetall`（第 6.11–6.21 節）自動匯入 Gateway 既有的 `rooms[]`、`targetNames`（如 `"256.<uid>.<chid>"`）與 `scenes[]` 作為初始房間與別名預設值（**嚴格遵守不覆蓋原則：絕不覆蓋使用者於 Dashboard 手動設定的本地別名**）。
- **斷線事件補抓（Catch-up，可選排程／重連觸發）**：
  - 可透過 `network.cgi?jsongetevent=<lastSeq>` 檢查 Gateway 緩衝區事件；若回傳 `gateway_app_star != 0` 代表 Gateway App 曾重啟，系統自動重置追蹤 `seq` 並重新執行一次 `getdevice`。

### 5.3 Z-Wave RF Busy 串行排程佇列（Command Queue）

由於 Z-Wave RF 為半雙工低速網路，Philio SDK v0.39 第 10.2 節明確定義回應碼：
- `100 OK`
- `101 Unknown Command`
- `102 Invalid UID`
- `103 Timeout`
- `104 RF Busy`
- `105 Internal Error`

為避免多個 Agent 或 Dashboard 同時送指令導致 RF 碰撞失敗，**每個 Gateway 實例配有一個串行 Command Queue**：
1. 同一時間只允許一筆控制／設定請求送往 `/sdk.cgi`（設定固定 HTTP Timeout，如 `8000ms`）。
2. 若收到 `104 RF Busy` 或 `103 Timeout`，依設定次數（預設最多 2 次）進行指數退避重試（如 `400ms`、`1000ms`）。
3. 針對 `switch` 控制成功後，對 **AC 供電裝置** 可視情況觸發單次 `getswitch` 或依回傳更新最新狀態。

### 5.4 Philio 裝置電源特性與指令防呆

| 裝置類型 | 代表型號（v0.39 Product Code） | 供電方式 | 行為與系統限制 |
| :--- | :--- | :--- | :--- |
| **Always-Listening 控制／計量** | `PAN03` (`0101010F`)、`PAN15` (`01010128`)、`PAN16` (`01010129`)、`PAN44` (`01010193`)、`PAN04` (`01010101`) | AC 主電源 (`battery=255`) | 支援即時 `switch`、`getswitch`、**`getmeter`**（指定 scale 主動查電表）、**`isfailnode`** 與 `getconfig`/`setconfig`；注意 `PAN04` 雙迴路須帶正確 `chid`（`1`/`2`）。 |
| **Always-Listening 感測** | `PAT05`（`01010252`，Air Quality Multi Sensor） | USB DC 5V (`battery=255`) | 主動回報 eCO2（400–60000 ppm）與 TVOC（0–60000 ppb），預設 60 分鐘定時回報與百分比差異回報；支援 **`getsensorval`**（10.1.55）主動查值與隨時接收 `setconfig`。 |
| **Battery Sleeping 感測** | `PST02-A/B/C` (`0101020C/D/E`) | CR123A 電池 | 預設每日喚醒一次（10 秒）。**SDK 明確規定不可對電池裝置呼叫 `getswitch`**，系統必須在服務層攔截阻擋；`setconfig` 會由 Gateway 排入佇列待下次喚醒套用（可透過 **`packetwait`** 查詢待送指令數、**`cleanwakeupqueue`** 清理佇列、**`wakeupintervalget`/`wakeupintervalset`** 讀寫喚醒週期），並監聽 **`eventCode = 5010`（`Device Wakeup`）** 追蹤休眠感測器健康度。 |

### 5.5 Philio Decoder 解碼規則（依據 SDK v0.39 第 8 與 12.3 節）

SDK v0.39 已正式統一空氣品質、PM、水／瓦斯與喚醒事件碼，Decoder 採第 8 節（`Product Code`、`Function Type`、`Sensor Unit`、`Device Type`）與第 12.3 節（`Event Code`）作為權威定義：

1. **溫度轉換（`eventCode = 4801`，`funcType = 11`）**：
   - `dataUnit === 2`（0.1°F）：`((sensorValue * 0.1) - 32) * 5 / 9` 轉為攝氏並保留 1 位小數。
   - `dataUnit === 1`（0.1°C）：`sensorValue * 0.1`。
2. **照度轉換（`eventCode = 4802`，`funcType = 12`）**：
   - `dataUnit === 3`：單位為 `%`；`dataUnit === 4`（或其他非 3 值）：單位為 `lux`。
3. **電表數值換算與異常欄位過濾（`meter` 物件與 `eventCode = 4804/4810/4811/4812`，SDK 6.5 / 8.4 節）**：
   - `watt`（unit `5`）：`raw * 0.1`（W，合理範圍 `0–100,000 W`）
   - `voltage`（unit `6`）：`raw * 0.01`（V，合理範圍 `50–300 V`，過濾無效 `0 V` 或殘留低值）
   - `current`（unit `7`）：`raw * 1`（mA，合理範圍 `0–100,000 mA`）
   - `pf`（unit `8`）：`raw * 0.01`（%，合理範圍 `0–100%`，過濾 Gateway 未初始化溢位值如 `44494`）
   - `kwh`（unit `9`）：`raw * 0.01`（kWh，`>= 0`）
   - **損毀封包與 PAN03 事件驅動分流**：若偵測到 Gateway 韌體異常結構（`pf > 10000` 且 `voltage == 0`、`current == 0`、`watt <= 1`，如 `PSC03` 對 `PAN03` 混寫即時功率與累計度數之情況），`decoder` 預設略過不直接計量；並由 `PhilioProvider` 在啟動時透過單次 `getmeter(val=0)` / `getmeter(val=2)` 校準基準，之後僅於主動回報值大於基準 `kWh` 時補查一次 `getmeter(val=0)` 進行無上限精準分流（詳見 [PHILIO_PAN03_METER_ISSUE_REPORT.md](./PHILIO_PAN03_METER_ISSUE_REPORT.md)）。非電表狀態事件（`5001`/`5002`/`5102`/`9999`）不重覆解析附帶的快取 `meter` 物件。
4. **空氣品質與環境感測單位（SDK v0.39 第 8.4 / 8.6 節）**：
   - `dataUnit === 10`：`ppm`（`funcType = 19` CO2 Sensor，`eventCode = 4805`）
   - `dataUnit === 11`：`ppbv`（`funcType = 37` Air Sensor / TVOC，`eventCode = 4806`）
   - `dataUnit === 12`：`1UVI`（`funcType = 40` UV Sensor，**`eventCode = 4807` 為 `UV report`**，修正舊版實作將 `4807` 誤標為 VOC 之歷史誤差）
   - `dataUnit === 13`：`µg/m³`（`funcType = 51/53/54/55` PM / PM10 / PM4.0 / PM1.0 Sensor，`eventCode = 4808`）
   - `dataUnit === 14`：`0.001 dm³`（`funcType = 52` Gas Meter，`eventCode = 4809`）
5. **電量正規化（`battery`）**：
   - `255` → `power_source = 'ac'`，`battery_level = null`
   - `238` → `power_source = 'battery'`，`low_battery = true`
   - `0–100` → `power_source = 'battery'`，`battery_level = val`，當 `val <= 20` 標記 `low_battery = true`
6. **系統與健康事件（v0.39 第 12.3 節新增重點）**：
   - `1008`：Device added not complete（入網未完成警示）
   - `4813`：Water report（水錶／用水回報）
   - `5010`：Device Wakeup（電池裝置喚醒回報，可觸發更新 `last_seen_at` 與檢查 `packetwait`）
7. **未知代碼降級**：遇到對照表未定義的 `productCode` 或 `eventCode` 時，絕不拋出例外中斷管線，保留 `raw_json` 並標記 `event_type = 'unknown_' + eventCode`。

---

## 6. 資料庫設計與用電斷電歸零計量規格（SQLite Hybrid Schema）

### 6.1 儲存架構原則

- **資料庫路徑與掛載**：預設路徑為 `./data/iot.db`（容器內 `/app/data/iot.db`，可透過 `.env` 的 `DB_PATH` 調整）；啟動時自動建立父目錄。Docker 部署須以目錄層級 bind mount `./data:/app/data`，確保 WAL 伴生檔（`iot.db-wal`、`iot.db-shm`）完整持久化。
- 採用 Node.js 24 內建 **`node:sqlite`**，開啟 `PRAGMA journal_mode = WAL;`、`PRAGMA synchronous = NORMAL;`、`PRAGMA busy_timeout = 5000;` 與外鍵約束。
- **Hybrid Schema 策略**：查詢、圖表聚合與告警必用欄位抽成強型別欄位並建立索引；完整原始 JSON 保存於 `raw_json TEXT`，可隨時以 SQLite 內建 JSON 函式（`json_extract` / `->>`）回溯檢索，無需引入 MongoDB。

### 6.2 核心資料表定義

1. **`homes`**（場域清單）
   - `home_id TEXT PRIMARY KEY`、`name TEXT`、`provider TEXT`、`timezone TEXT`、`created_at INTEGER`
2. **`devices`**（裝置主檔與最新摘要）
   - `device_id TEXT PRIMARY KEY`、`home_id TEXT`、`provider TEXT`、`external_id TEXT`
   - `product_code TEXT`、`model_name TEXT`、`alias TEXT`、`room TEXT`、`tags_json TEXT`
   - `power_source TEXT`（`'ac' | 'battery' | 'unknown'`）、`battery_level INTEGER`、`low_battery INTEGER`
   - `online_status TEXT`、`last_seen_at INTEGER`、`raw_meta_json TEXT`、`updated_at INTEGER`
   - 唯一索引：`UNIQUE(home_id, provider, external_id)`
3. **`device_channels`**（通道最新狀態快照）
   - `device_id TEXT`、`channel_id TEXT`、`func_type INTEGER`、`ctrl_type INTEGER`、`capability TEXT`
   - `state_text TEXT`、`numeric_value REAL`、`unit TEXT`、`basic_value INTEGER`
   - `raw_channel_json TEXT`、`last_report_at INTEGER`
   - 主鍵：`PRIMARY KEY (device_id, channel_id)`
4. **`events`**（歷史事件流 — 保留 30 天）
   - `id INTEGER PRIMARY KEY AUTOINCREMENT`、`event_uid TEXT UNIQUE`（冪等去重鍵）
   - `device_id TEXT`、`home_id TEXT`、`channel_id TEXT`、`event_code TEXT`、`capability TEXT`
   - `summary TEXT`、`numeric_value REAL`、`unit TEXT`、`raw_json TEXT`、`occurred_at INTEGER`、`received_at INTEGER`
   - 索引：`INDEX idx_events_device_time (device_id, occurred_at DESC)`、`INDEX idx_events_occurred (occurred_at)`
5. **`energy_counters`**（用電計量補償狀態 — **永久保留，不隨 30 天清理刪除**）
   - `device_id TEXT`、`channel_id TEXT`
   - `last_raw_kwh REAL`、`offset_kwh REAL NOT NULL DEFAULT 0`、`lifetime_kwh REAL NOT NULL DEFAULT 0`
   - `reset_count INTEGER NOT NULL DEFAULT 0`、`last_reset_at INTEGER`、`updated_at INTEGER`
   - 主鍵：`PRIMARY KEY (device_id, channel_id)`
6. **`energy_samples`**（每次電表樣本與增量 — 保留 30 天）
   - `id INTEGER PRIMARY KEY AUTOINCREMENT`、`device_id TEXT`、`channel_id TEXT`
   - `watt REAL`、`voltage REAL`、`current_ma REAL`、`pf REAL`
   - `raw_kwh REAL`、`delta_kwh REAL NOT NULL DEFAULT 0`、`lifetime_kwh REAL`
   - `is_reset_detected INTEGER NOT NULL DEFAULT 0`、`sampled_at INTEGER`
   - 索引：`INDEX idx_energy_samples_time (device_id, channel_id, sampled_at DESC)`
7. **`audit_logs`**（操作稽核日誌 — 保留 30 天）
   - `id INTEGER PRIMARY KEY AUTOINCREMENT`、`actor_type TEXT`（`'mcp' | 'dashboard'`）、`actor_name TEXT`（如 `gemini_agent`、`antigravity_desktop`、`web_admin`）
   - `device_id TEXT`、`command TEXT`、`payload_json TEXT`、`result_status TEXT`（`'ok' | 'queued' | 'rejected' | 'error'`）、`resp_code INTEGER`、`error_message TEXT`、`created_at INTEGER`

### 6.3 外接式智慧插座「斷電歸零」計量補償演算法（`EnergyTotalizer`）

> **已知硬體特性註記**：外接式 Smart Plug（如 Philio PAN15 等）若遭遇拔插或市電斷電，硬體內部累積電量（`meter.kwh`）往往會**歸零重新計算**。若直接拿 `raw_kwh` 做區間相減或報表顯示，會導致總用電倒退或出現負值尖峰。

本服務實作 **Monotonic Counter Reset Compensation** 機制（單一交易內原子更新 `energy_counters` 與寫入 `energy_samples`）：

1. 將硬體回報原始值正規化：`new_raw = meter.kwh * 0.01`（單位 `kWh`）。不對單次瓦數或用電增加率設低功率上限，確保高功率家電（如吹風機、電暖器）正常計入。
2. **時序亂序防呆（Stale Sample Guard）**：若進來的樣本 `sampledAt < energy_counters.updated_at - 5000ms`（例如補抓早期緩衝區歷史事件），直接略過不更新 `energy_counters` 也不寫入 `energy_samples`，避免歷史重放逆轉單調計數器或觸發假歸零；`catchUpEvents()` 亦先依時間戳遞增排序後再送入管線。
3. 讀取該 `(device_id, channel_id)` 的 `energy_counters` 紀錄：
   - **首次建立（尚無紀錄）**：
     - `last_raw_kwh = new_raw`、`offset_kwh = 0`、`lifetime_kwh = new_raw`、`delta_kwh = 0`（僅作基準點，避免把插座歷史舊累積算成當日用電）。
   - **正常遞增（`new_raw >= last_raw_kwh - EPSILON`，`EPSILON = 0.005`）**：
     - `delta_kwh = Math.max(0, new_raw - last_raw_kwh)`
     - `last_raw_kwh = new_raw`
     - `lifetime_kwh = offset_kwh + new_raw`
   - **偵測到硬體計數歸零（`new_raw < last_raw_kwh - EPSILON`）**：
     - 為避免插座在低度數區間或異常跳動（如 `0.50 -> 0.30`）造成誤判灌水，僅當 `last_raw_kwh >= 1.0` kWh **且** `new_raw <= Math.max(0.05, last_raw_kwh * 0.1)` 時，才判定硬體計數器真正歸零：
       - `offset_kwh = offset_kwh + last_raw_kwh`
       - 本次歸零後的新增量：`delta_kwh = new_raw`
       - `last_raw_kwh = new_raw`、`lifetime_kwh = offset_kwh + new_raw`
       - `reset_count += 1`、`last_reset_at = now`、`is_reset_detected = 1`
       - 同步寫入一筆系統事件 `meter_reset` 記錄前後數值，供 Dashboard 與 MCP 提示使用者。
     - 若未達上述門檻（屬雜訊回落或部分抖動），則維持既有 `last_raw_kwh` 與 `lifetime_kwh` 不變，該筆樣本記 `delta_kwh = 0`、`is_reset_detected = 0`。
4. **期間用電統計原則**：
   - **今日 / 本週 / 本月 / 自訂區間用電量** 一律透過 `SUM(delta_kwh)` 計算，確保任何斷電重啟均不影響區間用電統計正確性；**設備累計總用電** 則顯示 `lifetime_kwh`；最新即時功率與電壓／電流依 `sampled_at DESC, id DESC` 選取最新樣本。

### 6.4 資料保留策略（Retention Policy）

- 透過 `.env` 設定 `RETENTION_DAYS=30`（預設 **30 天**）。
- 服務啟動時及每 24 小時（使用 `.unref()` 計時器，不阻礙 graceful shutdown）執行清理：
  - **刪除過期資料**：`events`、`energy_samples`、`audit_logs` 中早於 `now - RETENTION_DAYS * 86400s` 的紀錄。
  - **永久保留主檔**：`homes`、`devices`、`device_channels` 與 **`energy_counters`** 永不自動刪除，確保裝置別名設定與累積補償基準（`offset_kwh`）不會遺失。

---

## 7. MCP Server 規格（Streamable HTTP — Multi-Agent）

### 7.1 傳輸協定與多連線支援

- 端點：`POST /mcp`、`GET /mcp`、`DELETE /mcp`（符合 MCP Streamable HTTP 規範）。
- 同時支援多個 LAN Agent 並行存取：VM `gemini_agent`、本機 IDE、Antigravity Desktop。
- 預設綁定區網 / 內部 Docker 網路，**絕不透過 Cloudflare Tunnel 或 Nginx 暴露至公網**。

### 7.2 權限分級與靜態 Bearer Token 設計

透過設定檔或 `.env` 定義多組具名 Token，每個 Client 填入一次即可無感長期連線，並於 `audit_logs` 記錄實際發起者（`clientName`）：

| 角色（`role`） | 適用對象範例 | 權限範圍 |
| :--- | :--- | :--- |
| `readonly` | 僅需查詢居家狀態的 VM Agent | 讀取所有 Resources、所有唯讀查詢 Tools |
| `control` | 本機 IDE、Antigravity Desktop、授權版 `gemini_agent` | 包含 `readonly` 全部權限 + 安全裝置控制（開關、調光、情境、狀態重整） |
| `admin` | 管理者專用自動化腳本 | 包含 `control` 權限 + `set_device_config`（調整 Z-Wave 裝置參數） |

> **永久禁止透過 MCP 暴露的高危指令**：`resethw`、`exclude`、`removefailnode`、`zwnosecure`、`reboot`、`resetappsetting`、`resetconfig`、`restoresysteminfo`、`enabletelnetd`、`enableFtpd`、韌體 OTA/Update、Gateway 網路／Wi-Fi／Socket 目標修改（`setsocketaddr` / `setsocketport` / `socketcommit`）、門鎖密碼管理（`usercodeput` / 舊版 `usercodeset` / `usercodeget` / `usercoderemove`）。

### 7.3 MCP Resources

| Resource URI | 說明 |
| :--- | :--- |
| `iot://homes` | 所有場域清單與線上狀態摘要 |
| `iot://devices` | 所有裝置清單（含 `device_id`、別名、房間、型號、電源類型、電量與即時狀態） |
| `iot://devices/{device_id}/state` | 單一裝置完整通道快照、最後上線時間與用電計數器狀態 |
| `iot://summary/overview` | 全域（或各家）即時摘要：溫濕度／空氣品質、所有開關（`switches` 含 `on`/`off`）與開啟中 `activeSwitches`、低電量／異常告警 |

### 7.4 MCP Tools

| Tool 名稱 | 最低角色 | 參數摘要 | 功能說明 |
| :--- | :--- | :--- | :--- |
| `list_devices` | `readonly` | `home_id?, room?, capability?, low_battery_only?, query?` | 條件篩選裝置清單與最新狀態，支援別名與房間模糊搜尋 |
| `get_device_state` | `readonly` | `device_query`（`device_id`、`uid`、別名或房間） | 取得單一或匹配裝置之所有通道詳細狀態 |
| `query_events` | `readonly` | `home_id?, device_id?, room?, event_code?, capability?, from?, to?, limit?` | 查詢 30 天內歷史事件流 |
| `get_alerts` | `readonly` | `home_id?, stale_hours?` | 彙整低電量、長時間離線、Fail Node（`isfailnode`）、入網異常（`1008`）、`rssi` 訊號弱、Tamper 防拆、過載、煙霧／漏水、休眠裝置 `packetwait` 積壓與近期 `meter_reset` |
| `get_energy_report` | `readonly` | `device_id?, room?, period? ('today'\|'week'\|'month'\|'custom'), from?, to?` | 以 `SUM(delta_kwh)` 計算區間用電量、平均／峰值功率與斷電歸零補償資訊 |
| `control_switch` | `control` | `device_query, state ('on'\|'off'), channel_id?` | 開關控制（如 PAN03/PAN15/PAN04），經 RF Busy 佇列執行並寫入 Audit Log |
| `set_dimmer` | `control` | `device_query, level (0-100), channel_id?` | 調光設備亮度設定 |
| `trigger_scene` | `control` | `home_id?, scene_title` | 執行 Philio Gateway 內建情境（`doscene`） |
| `refresh_device_state` | `control` | `device_query` | 對非電池供電裝置發起即時狀態同步（透過 `getswitch` / `getmeter` / `getsensorval`；電池裝置將回傳提示不支援主動喚醒） |
| `set_device_config` | `admin` | `device_query, param_key, value, size` | 修改 Z-Wave 參數（若為電池休眠裝置會明確回報已進入 Gateway 喚醒佇列） |

### 7.5 MCP Prompts

- `daily_home_report`：統整今日各房間溫濕度／空氣品質趨勢、異常觸發（PIR / 門窗）與用電摘要。
- `energy_usage_analysis`：分析各智慧插座用電分佈、異常待機功耗與是否發生斷電計量重設。
- `device_health_audit`：巡檢全屋電池電量、超時未回報感測器與近期 Gateway 連線穩定度。

---

## 8. RWD Web Dashboard 與安全規格

### 8.1 存取與驗證機制（方案 B：LAN 預設唯讀，寫入解鎖）

1. **預設唯讀瀏覽**：區網內打開 `http://<SERVER_IP>:7000/`（或對應網址）即可直接檢視即時裝置卡片、事件流與用電圖表，無須登入。
2. **一鍵密碼解鎖控制／管理**：
   - 當點擊任何開關按鈕、編輯裝置別名／房間或執行 Gateway 同步時，若尚未解鎖，介面彈出精簡密碼框（驗證 `.env` 設定的 `DASHBOARD_ADMIN_PASS_HASH`）。
   - 驗證通過後核發 `HttpOnly; SameSite=Lax` 長效簽章 Cookie（預設 30 天，寫入操作須通過驗證），手機／電腦解鎖一次即可持續操作；介面右上角同步提供「立即鎖定」按鈕。

### 8.2 RWD 頁面與功能規格（Mobile-First 響應式設計）

1. **總覽與即時裝置卡片（Overview）**
   - 支援依 `Home` 與 `Room` 分組過濾；手機單欄、平板雙欄、桌機多欄自適應排版。
   - 卡片即時顯示（透過 SSE 自動更新）：裝置別名與房間標籤、電源圖示（AC 插頭 / 電池 `%` / 低電量紅標）、最後上線相對時間、各感測數值（溫度 `°C`、照度 `lux/%`、門窗開關、PIR 動態、PAT05 `eCO2` / `TVOC` 空氣品質燈號）、插座即時功率 `W` 與快速開關 Toggle。
2. **用電計量面板（Energy Metering）**
   - 彙整各計量插座的即時功率（`W`）、電壓（`V`）、電流（`mA`）、今日用電（`kWh`）、當月累計（`kWh`）與選填電費單價估算。
   - 顯示 `lifetime_kwh` 與「計數歸零次數（`reset_count`，插座拔插歸零後自動接續累計）」標記，並提供 24 小時／7 天／30 天功率與用電趨勢圖表。
3. **即時事件流與稽核紀錄（Events & Audit）**
   - 即時滾動顯示 SSE 推播事件，支援依裝置、房間、事件類型與日期篩選（30 天歷史）。
   - 提供 Audit Log 分頁，清楚檢視是哪一個 MCP Client 或 Dashboard 執行了開關操作。
4. **裝置管理與閘道狀態（Devices & Gateway Health）**
   - 編輯裝置的 `alias`（中文別名）、`room`（房間）與備註標籤。
   - 清楚分區呈現 **Channel A（TCP `9613` 被動接收 Gateway 主動推播，含 Gateway `getsocketaddr:getsocketport` 目標檢查、已連線數與最後封包時間）** 與 **Channel B（HTTP CGI 主動同步／補抓／RF 指令佇列狀態）**，加上 Gateway `uptime`、記憶體使用率、韌體版本，並提供手動觸發 `Sync Devices` 按鈕。

### 8.3 Dashboard REST & SSE API 契約

| Method & Path | 權限 | 用途 |
| :--- | :--- | :--- |
| `GET /api/health` | 公開 (LAN) | 服務與各 Provider 健康狀態 |
| `GET /api/auth/status` | 公開 (LAN) | 回傳目前瀏覽器 Session 是否已解鎖 |
| `POST /api/auth/unlock` | 公開 (LAN) | 驗證管理密碼並核發 `HttpOnly` 長效 Cookie |
| `POST /api/auth/lock` | 公開 (LAN) | 清除解鎖 Cookie |
| `GET /api/homes` | 公開 (LAN) | 取得場域清單 |
| `GET /api/devices` | 公開 (LAN) | 取得所有裝置與通道最新快照 |
| `GET /api/events` | 公開 (LAN) | 查詢歷史事件（30 天內） |
| `GET /api/energy/summary` | 公開 (LAN) | 取得今日／本週／本月用電統計（`SUM(delta_kwh)`）與即時功率 |
| `GET /api/energy/series` | 公開 (LAN) | 取得指定裝置（或省略 `device_id` 取得全部裝置加總）／區間的功率與電量時序資料 |
| `GET /api/audit` | 公開 (LAN) | 查詢控制稽核日誌 |
| `GET /api/events/stream` | 公開 (LAN) | SSE 即時事件與裝置狀態更新串流 |
| `POST /api/devices/:id/command` | **需解鎖** | 發送開關／調光等控制指令 |
| `PATCH /api/devices/:id` | **需解鎖** | 更新裝置 `alias`、`room`、`tags` |
| `POST /api/providers/:id/sync` | **需解鎖** | 手動觸發 `syncDevices()` |

---

## 9. 憑證隔離與零洩漏安全規範

針對 Philio Gateway 帳密、MCP Tokens 與 Dashboard 管理密碼，實作以下強制防護：

1. **`.env` 嚴格隔離**：
   - 版本庫僅保存 `.env.example`（僅含鍵名與佔位說明，無任何實值）；`.env`、`data/*.db*`、`logs/*` 一律列入 `.gitignore`。
   - 所有憑證僅於啟動階段透過 `process.env` 讀取，嚴禁硬編碼或寫入 SQLite。
2. **強制日誌與錯誤脫敏（Redaction）**：
   - 共用 logger（同時涵蓋 `stdout` 與輪替檔案 `./logs/app.log`）與 HTTP Client 錯誤攔截器自動遮罩 `Authorization`、`Cookie`、`password`、`token`、`pass` 等欄位（替換為 `[REDACTED]`），即使 Gateway 回傳 `401` 也不會外洩 Base64 Basic Auth 字串。
3. **本機自跑脫敏探測腳本（`npm run probe:gateway`）**：
   - 在開發與實機對接驗證階段，提供獨立只讀腳本於本機由使用者自行執行；腳本讀取本機 `.env` 向 Philio Gateway 呼叫 `getinterface` 與 `getdevice`，自動遮罩任何可能敏感欄位後，僅輸出裝置型號清單、通道結構與 JSON schema 摘要，確保開發與除錯過程帳密零外洩。

---

## 10. 分期開發路線圖（Phased Roadmap）

### Phase 1：MVP 核心服務（Philio Gateway + MCP + RWD Dashboard）

- 建置 Node.js 24+ TypeScript 專案骨架、`.env.example`、`.gitignore` 與本機 `probe:gateway` 探測腳本。
- 實作 SQLite Hybrid Schema（含 30 天保留排程）與 `EnergyTotalizer`（斷電歸零補償）。
- 實作 `PhilioProvider`（TCP `9613` 完整緩衝與多事件解析 + HTTP CGI Client + RF Busy 串行佇列 + SDK v0.39 (V1.117+) / PAT05 / PST02 Decoder）。
- 實作 Streamable HTTP `/mcp` Server（分角色 Bearer Token + 完整查詢/控制 Tools + Resources + Prompts + Audit Log）。
- 實作 RWD Web Dashboard（方案 B 唯讀預設 + 密碼解鎖 Cookie、即時卡片、用電計量圖表、SSE 事件流、裝置別名管理）。
- 完成 Multi-stage `node:24-alpine` `Dockerfile` 與低資源主機適用的 `docker-compose.yml`（`mem_limit: 256m`、`./data:/app/data` 與 `./logs:/app/logs` 實體目錄 bind mount、大小上限日誌輪替 `10MB × 5` 與 Docker `json-file` logging 限制）。

### Phase 2：異地第二個家接入（SmartThings Cloud via MQTT Relay）

- **前置條件確認**：開工前先確認 Samsung SmartThings Developer 帳號符合 2026 年 API 存取方案並可建立 OAuth2 憑證。
- **獨立極簡 `smartthings-bridge` 容器**：
  - **唯一對外暴露點**：僅透過 VM 現有 Cloudflare Tunnel / Nginx 開放單一路徑 `/webhooks/smartthings`。
  - 負責驗證 SmartThings RSA HTTP Signature、處理 `PING`/`CONFIRMATION`/`EVENT` Lifecycle 並快速回應 `200 OK`。
  - **OAuth2 單一持有者原則**：由 Bridge 唯一負責保管與輪替 SmartThings Access / Refresh Token（避免多處同時 refresh 互相踢失效），同時承擔低頻 REST 狀態校準（Reconcile）與下行控制執行。
  - 透過 VM 現有 `mosquitto`（`:1883`）雙向溝通（上行發布標準化 MQTT 事件/狀態，下行訂閱控制指令 topic）。
- **內建 `MqttProvider` 插件**：
  - 掛載於 `iot_mcp_service` 內（維持 `iot_mcp_service` **100% 純內網、零公網暴露**），以 QoS 1 訂閱 SmartThings 主題並透過 `eventId` 冪等去重入庫，Dashboard 與 MCP 自動呈現第二個家的裝置與跨家查詢。

### Phase 3：選配擴充與延後整合項目

- **延後 — 內建 `ntfy` 告警通知模組**：暫不實作；未來若保留 `ntfy` 服務，可於事件管線掛載選配 Outbound Notifier（低電量、門窗異常、煙霧／漏水推播）；若未來決定停用 `ntfy`，此模組可完全略過。
- **延後 — Outbound MQTT Bridge**：暫不實作；保留現有 `mosquitto` 給 VM 其他既有服務使用，未來若有需要讓外部系統訂閱 Philio 正規化事件時再以選配開關啟用。
- **後續裝置擴充**：依實際添購設備擴充調光器、窗簾、溫控器等專屬 UI 控制元件。
