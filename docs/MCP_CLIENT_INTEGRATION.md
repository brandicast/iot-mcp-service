# IoT MCP Service — MCP Client 串接開發指南

本文件提供給其他服務（例如 VM 上的 `gemini_agent`、自動化腳本、Node.js / Python 服務或本機 IDE / Antigravity Desktop）實作 **MCP Client**，以連線並操作 `iot_mcp_service`。

---

## 1. 概覽與連線資訊

- **Server 名稱 / 版本**：`iot-mcp-service` / `1.0.0`
- **傳輸協定**：**MCP Streamable HTTP**（基於官方 `@modelcontextprotocol/sdk`）
- **服務端點（依呼叫方位置擇一）**：
  - **同 VM Docker 內部網路**（如 `gemini_agent`）：`http://iot_mcp_service:7000/mcp`
  - **區網（LAN）主機**：`http://192.168.68.57:7000/mcp`
  - **本機開發測試**：`http://localhost:7000/mcp`
- **健康檢查端點（免認證）**：`GET http://<host>:7000/api/health`

> [!IMPORTANT]
> `/mcp` 端點僅供 LAN 或 Docker 內部網路存取，**切勿透過 Cloudflare Tunnel、Ngrok 或 Nginx 對公網暴露**。

---

## 2. 認證、Session 生命週期與錯誤碼

### 2.1 必備 HTTP Headers

所有送往 `/mcp` 的請求（`POST`、`GET`、`DELETE`）都必須攜帶：

| Header | 說明 | 適用請求 |
| :--- | :--- | :--- |
| `Authorization` | `Bearer <MCP_TOKEN>`（對應目標環境 `.env` 中 `MCP_TOKENS` 的任一組有效 Token） | **所有** `POST` / `GET` / `DELETE` |
| `Content-Type` | `application/json` | `POST` |
| `Accept` | `application/json, text/event-stream` | `POST`、`GET` |
| `mcp-session-id` | 伺服器於 `initialize` 回應標頭傳回的 UUID | 初始化之後的所有 `POST` / `GET` / `DELETE` |

### 2.2 Session 生命週期與資源限制

依據 `src/mcp/server.ts` 實作規格：

- **單筆 JSON Body 上限**：`256 KB`
- **同時在線 Session 上限**：`64` 個
- **閒置過期時間（TTL）**：`30 分鐘`（背景每 60 秒清理一次逾期 Session）
- **Token 綁定**：Session 會綁定建立時的 Bearer Token；若拿另一組 Token 沿用同一個 `mcp-session-id` 會被拒絕（`403`）。
- **正常關閉**：Client 結束時建議發送 `DELETE /mcp`（附帶 `mcp-session-id` 與 `Authorization`）釋放資源。

### 2.3 HTTP 與 JSON-RPC 錯誤碼對照

| HTTP Status | JSON-RPC `error.code` | 觸發原因 | Client 端建議處理 |
| :--- | :--- | :--- | :--- |
| `401` | `-32001` | 缺少或無效的 Bearer Token（回應帶 `WWW-Authenticate: Bearer realm="iot-mcp-service"`） | 檢查 Token 設定與環境變數，勿自動重試 |
| `400` | `-32700` / `-32600` | JSON 格式錯誤，或非 `initialize` 請求／`GET`／`DELETE` 缺少 `mcp-session-id` | 修正請求格式或先執行 `initialize` |
| `403` | `-32003` | 嘗試用不同 Bearer Token 操作別人的 `mcp-session-id` | 每個 Token 應維護獨立的 Session |
| `404` | `-32001` | Session 不存在（已逾 30 分鐘閒置或 Server 重啟） | **自動清除本地舊 Session ID，重新執行 `initialize` 後重送該次呼叫** |
| `405` | — | 使用不支援的 HTTP Method（`Allow: GET, POST, DELETE`） | 僅使用 `GET` / `POST` / `DELETE` |
| `503` | `-32000` | 伺服器同時在線 Session 已達 64 上限 | 退避重試或檢查 Client 是否未正確釋放 Session |

### 2.4 角色權限模型（`readonly` < `control` < `admin`）

Server 會於 `tools/list` 回傳全部 11 個 Tools，實際權限檢查在 `tools/call` 時執行：

| 角色（`role`） | 可執行範圍 |
| :--- | :--- |
| `readonly` | 讀取全部 `iot://*` Resources、全部唯讀查詢 Tools（`list_devices`、`get_device_state`、`query_events`、`get_alerts`、`get_energy_report`、`list_routines`）與全部 Prompts |
| `control` | 包含 `readonly` + 安全控制（`control_switch`、`set_dimmer`、`trigger_scene`、`refresh_device_state`） |
| `admin` | 包含 `control` + `set_device_config` |

若權限不足，Server 會回傳標準 MCP Tool 錯誤：
`{ "isError": true, "content": [{ "type": "text", "text": "Forbidden: tool \"...\" requires \"...\" role, but token \"...\" has \"...\" role." }] }`，並於系統 `audit_logs` 記錄一筆 `rejected` 紀錄。

---

## 3. MCP Tools 完整契約

**回傳格式慣例**：
- **成功**：`{ "content": [{ "type": "text", "text": "<JSON 字串>" }] }`，Client 需對 `content[0].text` 執行 `JSON.parse()` 取得結構化資料。
- **失敗**（權限不足、找不到裝置、模糊匹配衝突、電池裝置不支援主動輪詢等）：`{ "isError": true, "content": [{ "type": "text", "text": "<錯誤訊息>" }] }`。

### 3.1 Tool 一覽與參數規格

#### 1. `list_devices`（最低角色：`readonly`）
依條件篩選裝置清單與最新通道快照。
- **Input Schema**：
  - `home_id?: string`
  - `room?: string`
  - `capability?: string`（有效值：`switch`、`dimmer`、`power_meter`、`energy_meter`、`temperature`、`humidity`、`illuminance`、`motion`、`contact`、`air_quality`、`uv_index`、`gas_meter`、`water_meter`、`tamper`、`battery`、`smoke`、`co`、`flood`、`heat`、`glass_break`、`siren`、`curtain`、`thermostat`、`door_lock`、`button`、`device_wakeup`、`system`、`unknown`）
  - `low_battery_only?: boolean`
  - `query?: string`（模糊搜尋 `deviceId` / `alias` / `room` / `modelName`）
- **Output JSON**：`{ "count": number, "devices": DeviceRecord[] }`

#### 2. `get_device_state`（最低角色：`readonly`）
查詢單一裝置的完整通道快照、電量與用電計數器狀態。
- **Input Schema**：
  - `device_query: string`（**必填**，至少 1 字元；可傳入 `deviceId`、Philio 整數 `uid`、中文別名或房間關鍵字）
- **Output JSON**：`{ "device": DeviceRecord }`
- **注意**：若找不到裝置（`NotFoundError`）或關鍵字匹配到多台裝置（`ConflictError`），會回傳 `isError: true`；建議先用 `list_devices` 取得精確 `deviceId`。

#### 3. `query_events`（最低角色：`readonly`）
查詢 30 天保留視窗內的標準化歷史事件。
- **Input Schema**：
  - `home_id?: string`
  - `device_id?: string`
  - `room?: string`
  - `event_code?: string`（如 `"4101"` PIR、`"4102"` 門窗開啟、`"4801"` 溫度、`"4804"` 電表、`"meter_reset"` 斷電歸零補償）
  - `capability?: string`
  - `from?: string | number`（接受 ISO-8601 日期字串、Epoch 秒數 `< 1e11` 或 Epoch 毫秒）
  - `to?: string | number`（同上）
  - `limit?: number`（整數 `1`–`500`，預設 `100`）
- **Output JSON**：`{ "count": number, "events": StoredEventRow[] }`

#### 4. `get_alerts`（最低角色：`readonly`）
彙整目前全屋（或指定場域）的裝置健康度、安全與異常事件警示（依 `critical` → `warning` → `info` 排序）。
- **Input Schema**：
  - `home_id?: string`
  - `stale_hours?: number`（`0.1`–`720`，預設 `24` 小時未回報視為 stale）
- **Output JSON**：`{ "count": number, "alerts": AlertItem[] }`
  - `AlertItem.severity`：`'critical' | 'warning' | 'info'`
  - `AlertItem.type`：`low_battery`、`stale_device`、`fail_node`、`inclusion_incomplete`（事件 `1008`）、`weak_rssi`（`rssi < 30`）、`tamper`（`4001`）、`power_overload`（`4120`）、`safety_hazard`（`4104`/`4105`/`4107`/`4813`）、`packet_wait`、`meter_reset`

#### 5. `get_energy_report`（最低角色：`readonly`）
統計智慧插座與電表裝置的區間用電量、功率與估算電費（使用 `SUM(delta_kwh)`，**已自動補償外接插座斷電／拔插歸零重算問題**）。
- **Input Schema**：
  - `device_id?: string`（可傳入 `device_query`，內部會解析為單一裝置）
  - `room?: string`
  - `home_id?: string`
  - `period?: 'today' | 'week' | 'month' | 'custom'`（預設 `'today'`）
  - `from?: string | number`（當 `period = 'custom'` 時提供起始時間）
  - `to?: string | number`（當 `period = 'custom'` 時提供結束時間，預設當下）
- **Output JSON**：
  ```json
  {
    "period": "today",
    "fromMs": 1765555200000,
    "toMs": 1765612800000,
    "pricePerKwh": 4.0,
    "totalKwh": 1.254,
    "estimatedCost": 5.02,
    "totalLiveWatt": 45.2,
    "items": [
      {
        "deviceId": "philio:001122334455:260",
        "channelId": "0",
        "deviceName": "外接插座",
        "room": "客廳",
        "homeId": "home-main",
        "periodKwh": 1.254,
        "avgWatt": 38.4,
        "maxWatt": 120.5,
        "latestWatt": 45.2,
        "latestVoltage": 111.2,
        "latestCurrentMa": 410,
        "latestPf": 98.5,
        "lifetimeKwh": 15.82,
        "resetCount": 1,
        "lastResetAt": 1765400000000,
        "sampleCount": 42,
        "estimatedCost": 5.02
      }
    ]
  }
  ```

#### 6. `control_switch`（最低角色：`control`）
開啟或關閉 AC 開關／智慧插座（內部經 Z-Wave RF Busy 串行重試佇列執行，並寫入 Audit Log）。
- **Input Schema**：
  - `device_query: string`（**必填**）
  - `state: 'on' | 'off'`（**必填**）
  - `channel_id?: string`（多迴路裝置如 PAN04 可指定 `'1'` 或 `'2'`；未填時自動挑選第一個 `switch`/`dimmer` 通道）
- **Output JSON**：`{ "deviceId": string, "alias": string | null, "result": CommandResult }`

#### 7. `set_dimmer`（最低角色：`control`）
設定調光器亮度百分比。
- **Input Schema**：
  - `device_query: string`（**必填**）
  - `level: number`（**必填**，`0`–`100`）
  - `channel_id?: string`
- **Output JSON**：`{ "deviceId": string, "alias": string | null, "result": CommandResult }`

#### 8. `trigger_scene`（最低角色：`control`）
觸發 Gateway 內預先設定好的情境（`network.cgi?doscene=...`）。
- **Input Schema**：
  - `home_id?: string`
  - `scene_title: string`（**必填**）
- **Output JSON**：`{ "result": CommandResult }`

#### 9. `refresh_device_state`（最低角色：`control`）
主動向 AC／USB 常時在線裝置輪詢最新開關、電表或感測器數值。
- **Input Schema**：
  - `device_query: string`（**必填**）
- **Output JSON**：`{ "deviceId": string, "result": CommandResult }`
- **注意**：若目標為電池休眠裝置（`powerSource === 'battery'`），會直接拒絕並回傳 `isError: true`（提示需等待下一次裝置喚醒事件 `5010`）。

#### 10. `set_device_config`（最低角色：`admin`）
設定 Z-Wave 裝置的 Configuration Parameter。
- **Input Schema**：
  - `device_query: string`（**必填**）
  - `param_key: string`（**必填**）
  - `value: string | number`（**必填**）
  - `size: 1 | 2 | 4`（**必填**，必須為 `1`、`2` 或 `4` bytes）
- **Output JSON**：`{ "deviceId": string, "result": CommandResult }`
- **注意**：電池休眠裝置會將設定排入 Gateway 喚醒佇列，直到下次喚醒才套用（通常 `result.status` 為 `'queued'`）。

#### 11. `list_routines`（最低角色：`readonly`）
查詢 Gateway 已設定的排程（`schedule`）、自動化規則（`macro`）與情境（`scene`），並自動對應本地資料庫的裝置別名（`alias`）、房間（`room`）、觸發條件與執行動作明細。
- **Input Schema**：
  - `home_id?: string`
  - `kind?: 'scene' | 'macro' | 'schedule'`
  - `enabled?: boolean`
  - `query?: string`（模糊搜尋名稱、摘要、關聯情境／自動化、動作或觸發裝置別名／房間）
- **Output JSON**：`{ "count": number, "counts": { "scene": number, "macro": number, "schedule": number }, "routines": RoutineSummary[] }`

### 3.2 核心資料型別結構參考

`DeviceRecord` 與 `CommandResult` 主要欄位如下（源自 `src/domain/models.ts`）：

```json
// DeviceRecord 範例
{
  "deviceId": "philio:001122334455:260",
  "homeId": "home-main",
  "provider": "philio",
  "externalId": "001122334455:260",
  "productCode": "01010128",
  "modelName": "Philio PAN15 Smart Energy Plug-in Switch",
  "alias": "客廳咖啡機插座",
  "room": "客廳",
  "tags": ["coffee", "kitchen"],
  "powerSource": "ac",
  "batteryLevel": null,
  "lowBattery": false,
  "onlineStatus": "online",
  "lastSeenAt": 1765612500000,
  "channels": [
    {
      "channelId": "0",
      "funcType": 22,
      "ctrlType": 22,
      "capability": "switch",
      "stateText": "on",
      "numericValue": 45.2,
      "unit": "W",
      "basicValue": 255,
      "meter": { "watt": 45.2, "voltage": 111.2, "currentMa": 410, "pf": 98.5, "kwh": 3.12 },
      "lastReportAt": 1765612500000
    }
  ],
  "energyCounters": [
    {
      "deviceId": "philio:001122334455:260",
      "channelId": "0",
      "lastRawKwh": 3.12,
      "offsetKwh": 12.7,
      "lifetimeKwh": 15.82,
      "resetCount": 1,
      "lastResetAt": 1765400000000,
      "updatedAt": 1765612500000
    }
  ]
}
```

```json
// CommandResult 結構
{
  "status": "ok",       // "ok" | "queued" | "rejected" | "error"
  "respCode": 100,      // Philio SDK 回應碼 (100=OK, 103=Timeout, 104=RF Busy 等)
  "message": "Switch set to on",
  "updatedSnapshot": null
}
```

---

## 4. MCP Resources 完整契約

所有 Resources 的 `mimeType` 皆為 `application/json`。

| URI / Template | 說明 | 回傳 JSON 結構 |
| :--- | :--- | :--- |
| `iot://homes` | 所有場域清單與 Provider 健康狀態 | `{ "homes": HomeRecord[], "health": { "status", "timestamp", "providers" } }` |
| `iot://devices` | 所有裝置清單與最新通道狀態 | `{ "devices": DeviceRecord[] }` |
| `iot://devices/{device_id}/state` | 單一裝置完整狀態快照（Resource Template，支援 `resources/list` 枚舉） | `{ "device": DeviceRecord }` |
| `iot://summary/overview` | 居家即時總覽（按房間分類環境數值、所有開關 `switches`（含 `on`/`off` 狀態）與開啟中 `activeSwitches`、今日用電、警示） | `{ "homes", "deviceCount", "activeSwitches", "switches", "environmentByRoom", "energyToday", "alerts" }` |
| `iot://routines` | 所有已設定的排程（`schedule`）、自動化規則（`macro`）與情境（`scene`）清單 | `{ "count": number, "routines": RoutineSummary[] }` |

> [!WARNING]
> **`iot://devices/{device_id}/state` 的 URL 編碼注意事項**：由於 `deviceId` 內含冒號（例如 `philio:001122334455:260`），Client 自行組裝 URI 時**必須將 `{device_id}` 做 URL Encode**（例如 Python 用 `urllib.parse.quote(device_id, safe="")`、JS 用 `encodeURIComponent(deviceId)`），送出 `iot://devices/philio%3A001122334455%3A260/state`。

---

## 5. MCP Prompts 完整契約

| Prompt 名稱 | 參數（`argsSchema`） | 用途說明 |
| :--- | :--- | :--- |
| `daily_home_report` | `home_id?: string` | 注入 `overview` 與近 24 小時最多 40 筆事件，引導模型產出每日居家簡報 |
| `energy_usage_analysis` | `period?: 'today' \| 'week' \| 'month'`（預設 `'week'`） | 注入區間用電報表，分析高耗電插座、待機功耗與斷電歸零狀況 |
| `device_health_audit` | `stale_hours?: string`（**字串型別**，如 `"24"`） | 注入健康狀態、警示與所有裝置電源／上線時間清單，執行設備巡檢 |

---

## 6. 各語言與工具實作範例

### 6.1 Python MCP Client（推薦給 `gemini_agent` 等 Python 服務）

使用官方 [`mcp`](https://pypi.org/project/mcp/) SDK（`pip install mcp`），支援 Python `asyncio` 與 Streamable HTTP：

```python
import asyncio
import json
import os
from urllib.parse import quote
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

MCP_URL = os.environ.get("IOT_MCP_URL", "http://iot_mcp_service:7000/mcp")
MCP_TOKEN = os.environ["IOT_MCP_TOKEN"]


async def call_iot_mcp_example() -> None:
    headers = {"Authorization": f"Bearer {MCP_TOKEN}"}

    async with streamablehttp_client(MCP_URL, headers=headers) as (read, write, _):
        async with ClientSession(read, write) as session:
            # 1. 初始化 MCP 連線
            await session.initialize()

            # 2. 取得可用 Tools / Resources
            tools_resp = await session.list_tools()
            print("Available tools:", [t.name for t in tools_resp.tools])

            # 3. 讀取全屋即時總覽 Resource
            overview_res = await session.read_resource("iot://summary/overview")
            overview = json.loads(overview_res.contents[0].text)
            print("Today kWh:", overview["energyToday"]["totalKwh"])

            # 4. 呼叫 Tool（例如查詢所有裝置）
            devices_res = await session.call_tool("list_devices", arguments={})
            if devices_res.isError:
                raise RuntimeError(devices_res.content[0].text)
            devices_data = json.loads(devices_res.content[0].text)
            print("Device count:", devices_data["count"])

            # 5. 讀取單一裝置 Resource（記得對 deviceId 做 URL encode）
            if devices_data["devices"]:
                first_id = devices_data["devices"][0]["deviceId"]
                uri = f"iot://devices/{quote(first_id, safe='')}/state"
                single_res = await session.read_resource(uri)
                print("First device:", json.loads(single_res.contents[0].text)["device"]["alias"])


if __name__ == "__main__":
    asyncio.run(call_iot_mcp_example())
```

> **長駐服務（如 `gemini_agent`）連線模式建議**：
> 若要把 MCP Client 包成常駐元件（每次使用者提問直接呼叫 `call_tool`），建議加上簡單重試邏輯——當捕捉到 HTTP `404`（代表 30 分鐘閒置過期或 `iot_mcp_service` 剛重啟）時，關閉並重建 `streamablehttp_client` + `ClientSession` 並重跑 `initialize()` 後重試該次呼叫 1 次。

### 6.2 TypeScript / Node.js MCP Client

使用官方 `@modelcontextprotocol/sdk`：

```typescript
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const mcpUrl = new URL(process.env.IOT_MCP_URL ?? 'http://localhost:7000/mcp');
const token = process.env.IOT_MCP_TOKEN!;

const transport = new StreamableHTTPClientTransport(mcpUrl, {
  requestInit: {
    headers: {
      Authorization: `Bearer ${token}`
    }
  }
});

const client = new Client({ name: 'external-service-client', version: '1.0.0' });
await client.connect(transport);

const res = await client.callTool({
  name: 'get_energy_report',
  arguments: { period: 'today' }
});

if (res.isError) {
  throw new Error(String((res.content as Array<{ text?: string }>)[0]?.text ?? 'MCP error'));
}

const report = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
console.log(report);

await transport.terminateSession();
await client.close();
```

### 6.3 IDE / Antigravity Desktop 設定檔（JSON）

```json
{
  "mcpServers": {
    "iot-home": {
      "type": "streamable-http",
      "url": "http://192.168.68.57:7000/mcp",
      "headers": {
        "Authorization": "Bearer <token-from-MCP_TOKENS>"
      }
    }
  }
}
```

### 6.4 原生 HTTP / `curl` 協定驗測步驟

若對方服務不透過官方 SDK 而要手寫 HTTP JSON-RPC，可依以下 4 步實測與對照封包：

```bash
# Step 1: Initialize（從回應標頭記下 mcp-session-id）
curl -i -X POST "http://localhost:7000/mcp" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-03-26",
      "capabilities": {},
      "clientInfo": { "name": "curl-test", "version": "1.0.0" }
    }
  }'

# Step 2: 發送 notifications/initialized（帶入上一步取得之 SESSION_ID）
curl -s -X POST "http://localhost:7000/mcp" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "mcp-session-id: <SESSION_ID>" \
  -d '{ "jsonrpc": "2.0", "method": "notifications/initialized" }'

# Step 3: 呼叫 Tool（例如 list_devices）
curl -s -X POST "http://localhost:7000/mcp" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "mcp-session-id: <SESSION_ID>" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": { "name": "list_devices", "arguments": {} }
  }'

# Step 4: 結束 Session
curl -s -X DELETE "http://localhost:7000/mcp" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "mcp-session-id: <SESSION_ID>"
```

---

## 7. 呼叫端實作最佳實務（Best Practices）

1. **先查再控，傳入精確 `deviceId`**：
   - `control_switch`、`set_dimmer` 與 `refresh_device_state` 雖支援模糊比對房間或別名，但若同一房間有多台裝置會觸發衝突錯誤。Agent 執行控制前，建議先讀 `iot://summary/overview` 或呼叫 `list_devices` 取得精確 `deviceId` 再下指令。
2. **妥善處理 `404` Session 失效**：
   - 由於 Server 閒置 30 分鐘會回收 Session，或容器重建後記憶體 Session 會清空，常駐 Client 必須具備「遇到 `404` 自動重新 `initialize`」的復原機制。
3. **以最小權限配發 Token**：
   - 在 `iot_mcp_service` 的 `.env` 為每個外部服務配置獨立條目的 `MCP_TOKENS`（例如純問答讀取的 Bot 給 `readonly`，需要開關家電才給 `control`），除了避免誤操作，也能在 `audit_logs` 與 Dashboard 稽核頁清楚區分發起者。
4. **正確辨識電池設備行為**：
   - 電池休眠感測器（`powerSource === 'battery'`，如 PST02）無法被 `refresh_device_state` 主動輪詢；而對它執行 `set_device_config` 時回傳 `status: 'queued'` 屬正常行為，代表參數已送入 Gateway 佇列等待下次喚醒套用。
