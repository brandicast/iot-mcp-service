# Philio PSC03 Gateway / PAN03 電表回報欄位異常技術問題報告

- **報告日期**：2026-12-14
- **問題摘要**：Philio `PSC03` Gateway（韌體 `1.133.597`）在處理 `PAN03`（`0101010F`）的 Z-Wave 電表回報（`eventCode: 4804` 與 `getdevice`）時，疑似存在結構體寫入／欄位偏移異常，導致 **即時功率（Watt）與累計電量（kWh）輪流覆寫同一欄位 `meter.kwh`**、`dataUnit` 固定為 `9`、`meter.watt` 永遠卡死於 `1`、`meter.pf` 固定為異常值 `44494`。

---

## 1. 設備與韌體版本資訊（已脫敏）

### 1.1 Gateway 資訊（來自 `getinterface` / `network.cgi`）

| 項目 | 數值 |
| :--- | :--- |
| **型號 / 平台（`model` / `getplatform`）** | `PSC03`（`Philio` / `Insight`） |
| **軟體版本（`getswversion`）** | `1.133.597`（Build Date: `Jul 7 2025 10:23:36`） |
| **硬體分支 / Revision（`hw`）** | `branch: v1`、`version: v1`、`revision: 597`、`buildno: 1751854989` |
| **啟用日（`getgatewaystartday`）** | `2023/05/29` |
| **Z-Wave 介面（`iface[0]`）** | `devname: ttyS0`、`uid: 256`、`protocol: 1`、`version: 5.0.6` |
| **Z-Wave 晶片／函式庫（`zwave`）** | `chiptype: 5`、`appverstr: " 4.33"`、`libver: 1`、`modulever: 6`、`isrealprimary: 1`、`issuc: 1` |
| **識別碼（已遮罩）** | `mac: 18:CC:23:XX:XX:XX`、`home_id: [REDACTED]`、`uuid: [REDACTED]` |

### 1.2 問題裝置資訊（`PAN03`）

| 項目 | 數值 |
| :--- | :--- |
| **裝置名稱 / UID** | `客廳牆壁內插座` / `uid: 264` |
| **Product Code** | `0101010F`（十進位 `16843023`） |
| **Manufacturer / Product** | `Manufacture ID: 316`、`Product type: 1`、`Product ID: 15` |
| **Z-Wave Protocol** | `Protocol_Version: 4`、`Protocol_Subversion: 5`（4.05） |
| **裝置韌體版本（Application）** | `Application_Version: 1`、`Application_Subversion: 15`（**v1.15**） |
| **Channel 定義** | `chid: 0`、`functype: 22`（Meter & Switch）、`ctrltype: 23`（Switch）、`generic: 16`、`specific: 1` |
| **組態參數（`getconfig` 實測）** | `Parameter 1`（Watt 週期）：`4320`（6 小時）、`Parameter 2`（kWh 週期）：`36`（6 小時） |

### 1.3 同 Gateway 對照組（正常裝置 `PAN15`）

| 項目 | 數值 |
| :--- | :--- |
| **裝置名稱 / UID** | `外接插座` / `uid: 260` |
| **Product Code** | `01010128`（`Manufacture ID: 316`、`Product type: 1`、`Product ID: 40`） |
| **裝置韌體版本（Application）** | `Application_Version: 1`、`Application_Subversion: 3`（**v1.03**）、`Protocol: 4.05` |
| **回報表現** | `eventCode: 4804` 時 `dataUnit: 5`（Watt），`meter.pf` 與 `meter.voltage` 未出現 `44494` 異常溢位。 |

---

## 2. 問題現象與違反 SDK 規格之處

依據 **Philio Gateway SDK v0.39（V1.117+）第 6.5 節與第 8.4 節**：
- `meter.watt` 單位應為 `0.1 W`（對應 `dataUnit = 5`）
- `meter.voltage` 單位應為 `0.01 V`（對應 `dataUnit = 6`）
- `meter.current` 單位應為 `1 mA`（對應 `dataUnit = 7`）
- `meter.pf` 單位應為 `0.01 %`，合理範圍 `0–10000`（`0–100%`，對應 `dataUnit = 8`）
- `meter.kwh` 單位應為 `0.01 kWh`（對應 `dataUnit = 9`）

然而在本環境實測 `UID 264`（`PAN03 v1.15`）時，出現以下四項異常：

1. **即時功率（Watt）錯寫進 `meter.kwh` 且 `dataUnit` 仍標示為 `9`**：
   - 當裝置回報即時功耗（或透過 SDK 主動查詢 `getmeter` + `val: 2`）時，Gateway 輸出的 JSON 仍顯示 `"dataUnit": 9`，並將**即時功率（比例為 `0.01 W`）直接覆寫進 `meter.kwh`**。
2. **`meter.watt` 永遠固定為 `1`**：
   - 檢視 Gateway 事件緩衝區內 `UID 264` 連續 255 筆歷史事件（2026-11-18 至 2026-12-14），無論負載關閉（`0 W`）、待機（`0.3–0.4 W`）或實際開啟家電（約 `43–51 W`），`meter.watt` 全數皆為 `1`。
3. **`meter.pf` 永遠為異常值 `44494`（相當於 `444.94%`）**：
   - 255 筆歷史事件與 `getdevice` 快照中的 `meter.pf` 全數固定為 `44494`，`voltage` 與 `current` 全數為 `0`。
4. **雙值震盪覆寫**：
   - PAN03 每 6 小時定期回報時，先於 `:12:09` 回報真實累計電量（如 `kwh: 2305` = `23.05 kWh`），10 分鐘後於 `:22:04` 回報待機功耗（`kwh: 40` = `0.40 W`），導致 `getdevice` 與 `eventLog` 中的 `meter.kwh` 在 `2305` 與 `40`（或高負載時的 `4390`、`5140`）之間反覆覆寫。

---

## 3. 現場實測重現步驟與原始 Payload（已脫敏）

於 2026-12-14 透過 `/sdk.cgi` 對 `UID 264` 依序下達 SDK 標準 `getmeter` 指令：

### 步驟 A：查詢累計電量 `getmeter`（`val: 0` = kWh）

**請求：**
```json
{ "control": { "cmd": "getmeter", "uid": 264, "val": 0 } }
```

**Gateway 產生之事件（`network.cgi?jsongetevent`）：**
```json
{
  "Dim_ON_Value": 255,
  "Scene_schedule_time": 0,
  "basicValue": 255,
  "battery": 255,
  "channelID": 0,
  "dataUnit": 9,
  "eventCode": 4804,
  "funcName": "\u001e客廳牆壁內插座",
  "funcType": 22,
  "home_id": "[REDACTED]",
  "meter": {
    "current": 0,
    "kwh": 2305,
    "pf": 44494,
    "voltage": 0,
    "watt": 1
  },
  "oemMark": 0,
  "productCode": 16843023,
  "sensorValue": 0,
  "sequence": 1307,
  "timeStamp": 1797251144,
  "timeStamp_ms": 570,
  "uid": 264
}
```
隨後查詢 `{"control":{"cmd":"getdevice","uid":264}}`，`channel[0].meter` 更新為 `{"current":0,"kwh":2305,"pf":44494,"voltage":0,"watt":1}`。

### 步驟 B：查詢即時功率 `getmeter`（`val: 2` = Watt）

**請求：**
```json
{ "control": { "cmd": "getmeter", "uid": 264, "val": 2 } }
```

**Gateway 產生之事件（`network.cgi?jsongetevent`）：**
```json
{
  "Dim_ON_Value": 255,
  "Scene_schedule_time": 0,
  "basicValue": 255,
  "battery": 255,
  "channelID": 0,
  "dataUnit": 9,
  "eventCode": 4804,
  "funcName": "\u001e客廳牆壁內插座",
  "funcType": 22,
  "home_id": "[REDACTED]",
  "meter": {
    "current": 0,
    "kwh": 30,
    "pf": 44494,
    "voltage": 0,
    "watt": 1
  },
  "oemMark": 0,
  "productCode": 16843023,
  "sensorValue": 0,
  "sequence": 1308,
  "timeStamp": 1797251146,
  "timeStamp_ms": 158,
  "uid": 264
}
```
隨後查詢 `{"control":{"cmd":"getdevice","uid":264}}`，`channel[0].meter` 被覆寫為 `{"current":0,"kwh":30,"pf":44494,"voltage":0,"watt":1}`。

> **關鍵對照**：上述兩筆事件（`seq=1307` 與 `seq=1308`）分別由「查 kWh（`val: 0`）」與「查 Watt（`val: 2`）」觸發，但回傳 JSON 中的 `eventCode`（`4804`）、`dataUnit`（`9`）、`sensorValue`（`0`）、`meter.watt`（`1`）、`meter.pf`（`44494`）完全相同，僅 `meter.kwh` 數值不同。

---

## 4. 物理能量守恆驗證（證明 `kwh` 欄位確為 `0.01 W` 與 `0.01 kWh` 混寫）

檢視 Gateway 緩衝區內 2026-12-06 至 2026-12-08 的實際負載區間，數值與時間積分完全吻合：

| 日期 | 負載開啟期間（UTC） | 期間內 `meter.kwh` 數值 | 推算實際功率（`× 0.01 W`） | 下一次 `:12:09` 累計度數變化 | 物理能量積分驗證（`W × h`） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-06 | `07:24:49` – `09:56:55`（`2.54 h`） | `4390` | `43.90 W` | `22.86` → `22.96`（`+0.10 kWh`） | `43.9 W × 2.54 h ≈ 0.11 kWh` |
| 2026-12-07 | `14:08:42` – `14:54:44`（`0.77 h`） | `5140` / `4290` | `51.4 W` / `42.9 W` | `22.96` → `23.00`（`+0.04 kWh`） | `~47 W × 0.77 h ≈ 0.036 kWh` |
| 2026-12-08 | `06:58:06` – `08:16:45`（`1.31 h`） | `4580` / `4350` | `45.8 W` / `43.5 W` | `23.00` → `23.05`（`+0.05 kWh`） | `~44 W × 1.31 h ≈ 0.058 kWh` |

由此可確定 **PAN03 的電表計量核心本身準確**，但於 Z-Wave `METER_REPORT` 解析或 JSON 封裝層發生以下問題之一：
- `PAN03 v1.15` 在傳送 Instant Watt Report 時，Z-Wave `METER_REPORT` 內的 `Scale` 位元標示為 `kWh`（`Scale = 0`）或與 Precision 欄位異常；或
- `PSC03` Gateway `1.133.597` 在解析 `PAN03`（`0101010F`）的 `COMMAND_CLASS_METER` 封包時，將 Watt 誤映射至 `meter.kwh` 與 `dataUnit: 9`，並導致 `meter.pf`（`44494`）與 `meter.watt`（`1`）欄位殘留／錯位。

---

## 5. 請求原廠工程師協助確認事項

1. 在 `PSC03 1.133.597` 與 `PAN03 App v1.15` 的組合下，上述 `meter.kwh` 雙值覆寫、`dataUnit` 固定為 `9`、`watt=1`、`pf=44494` 的問題，根因屬於 **Gateway（`PSC03`）Z-Wave Meter 解碼問題** 還是 **舊版 `PAN03 v1.15` 韌體問題**？
2. 若為 `PSC03` Gateway 端問題，是否有新版韌體修正此問題？若為 `PAN03 v1.15` 韌體已知缺陷，是否有建議的 Z-Wave 組態參數或處置方式（例如是否能關閉或分離該異常回報）？
3. 在無需更改硬體的前提下，對 `PAN03` 透過 `/sdk.cgi` 單獨下發 `getmeter`（`val: 0` 與 `val: 2`）是目前唯一能明確區分 `kWh` 與 `W` 的官方介面做法嗎？
