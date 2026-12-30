# QA 回歸測試檢查清單（Regression Checklist）

本文件整理 `iot-mcp-service` 在功能開發、重構與部署後必查的回歸項目，以及實戰中發生過的漏檢根因紀錄，避免同類問題重複出現。

---

## 1. 歷史漏檢根因紀錄

### 2026-12-30：`PAN15` 離線時 `lastSeenAt` 被重測時間覆寫
- **現象**：部署後實機檢查 `/api/devices` 發現，`外接插座`（`UID 260`，`PAN15`）已正確標記為 `offline`，但其 `lastSeenAt` 卻顯示為剛執行重測的時間（`16:43:19`），而非實際最後回報時間（`13:37:12`），導致 Dashboard 卡片右下角誤顯示為「幾分鐘前」。
- **根本原因**：
  1. **沿用舊共用函式未審查預設 fallback**：[decoder.ts](../src/providers/philio/decoder.ts) 的 `decodeDeviceSnapshot()` 在 `lasttampertime_utc = 0` 時以 `now` 作為初始值，將較早的 `channel.lastbeattime_utc` 蓋掉。
  2. **測試只驗狀態旗標，未驗時間戳不變性**：`philio-pan15-offline.test.ts` 初版驗證了 `onlineStatus`、`basicValue`、`isFailNode`、`totalLiveWatt` 與告警，但未斷言 `lastSeenAt === lastbeattime_utc * 1000`，也未驗證後續離線探測不會推進 `lastSeenAt`。
  3. **DB `MAX()` 單調語意導致歷史汙染難自癒**：[device-repo.ts](../src/storage/device-repo.ts) 的 `upsertDeviceSnapshot()` 一律使用 `MAX(devices.last_seen_at, excluded.last_seen_at)`，一旦舊版本寫入被 `now` 汙染的時間戳，單修解碼器仍無法讓離線裝置自動恢復正確時間。
- **已採取修正**：
  - `decodeDeviceSnapshot()` 改先解析 `lasttampertime_utc` 與各通道 `lastbeattime_utc`（fallback 為 `0`），兩者皆無有效時間時才退回 `now`。
  - `upsertDeviceSnapshot()` 在 `excluded.online_status = 'offline' AND excluded.last_seen_at > 0` 時允許回寫覆蓋，自動修復歷史汙染值。
  - 在 `philio-decoder.test.ts` 與 `philio-pan15-offline.test.ts` 補齊時間戳不變性與 SQLite 自癒回歸測試。

---

## 2. 共用路徑與時間戳不變性檢查（每次修改必查）

- [ ] **離線／探測失敗時間戳不變性**：裝置離線、週期重測失敗、或手動 `refreshDeviceState` 失敗時，`lastSeenAt` 與 `lastReportAt` 不可被 `now` 推進。
- [ ] **共用函式 fallback 審查**：新增功能沿用既有共用函式（如 `decodeDeviceSnapshot()`、`upsertDeviceSnapshot()`、`updateDeviceFromEvent()`）時，確認其預設 fallback（如 `0` vs `now`、`online` vs `offline`）是否與新語意衝突。
- [ ] **DB 更新語意與自癒能力**：檢查 SQLite `ON CONFLICT ... DO UPDATE` 內的 `MAX()` / `COALESCE()` / `json_set()`，確保舊資料已被錯誤狀態汙染時，新版部署後能自動修正而非永久鎖死。
- [ ] **測試斷言涵蓋衍生副作用**：不只驗證主旗標（例如 `onlineStatus`），同時斷言關鍵時間欄位（`lastSeenAt`）、衍生告警（`raw_meta_json.isFailNode`）與統計欄位（`totalLiveWatt`、`activeSwitches`）。

---

## 3. 外接插座（PAN15）離線偵測與復原回歸項目

- [ ] **開機即拔除**：`isfailnode=1` 且 `lasttampertime_utc=0` 時，啟動後標記 `onlineStatus='offline'`、`raw_meta_json.isFailNode=true`，且 `lastSeenAt` 等於真實 `channel.lastbeattime_utc * 1000`。
- [ ] **週期換算與容錯**：正確從 `getconfig` 讀取 Param 1（`5s`）與 Param 2（`10min`）；未快取鍵回傳空 body 或錯誤時不可中斷，且不影響另一鍵解析。
- [ ] ** miss 週期轉離線**：超過 `PHILIO_PLUGIN_OFFLINE_MISS_COUNT × reportIntervalMs` 後補打 `getswitch` + `isfailnode` + `getdevice`，確認失聯後轉 `offline`。
- [ ] **不偽造 `off`**：離線時保留斷電前最後的 `basicValue` 與 `stateText`（不可強制改成 `off`），UI 明確標示「已離線 / 未插電」與「斷電前: ON/OFF」。
- [ ] **不汙染電表與統計**：離線快照不可寫入過期 `meter` 到 `energy_samples`；`/api/energy/summary` 須將離線裝置 `latestWatt` / 電壓 / 電流 / PF 設為 `null` 且不計入 `totalLiveWatt`；`/api/devices` 與 overview `activeSwitches` 排除離線開關。
- [ ] **歷史補抓防誤判**：離線期間 `catchUpEvents()` 重放 `occurredAt <= lastSeenAt` 的舊事件不可將裝置誤翻回 `online`。
- [ ] **手動刷新與重複重測不漂移**：拔除期間執行 `refreshDeviceState()` 與週期 `checkPlugInLiveness()` 必須維持 `offline` 且 `lastSeenAt` 不變。
- [ ] **兩種復原路徑**：
  - 15 分鐘週期重測發現 `lastbeattime_utc` 推進且 `isfailnode=0` 時恢復 `online`、補抓 `getmeter`、解除 `fail_node` 告警。
  - 被動收到 `occurredAt > lastSeenAt` 的即時 TCP 事件時恢復 `online`，並同步將 `raw_meta_json.isFailNode` 清為 `false`。
- [ ] **裝置範圍白名單**：僅對 `PLUG_IN_SWITCH_PRODUCT_CODES`（目前 `01010128`）呼叫 `isfailnode`；虛擬裝置 `Switch ALL`（`01010000`）與電池感測器不可誤發。

---

## 4. PAN03 電表與用電統計回歸項目

- [ ] **異常結構過濾**：`decoder` 遇到 `pf > 10000` 且 `voltage=0`、`current=0`、`watt<=1` 的混淆結構不直接計入電量。
- [ ] **啟動單次校準**：透過 `getmeter(val=0)` 與 `getmeter(val=2)` 建立真實 `kWh` 與 `W` 基準，當日 delta 從 `0` 起算。
- [ ] **高低功率分流與競態防護**：`X < 基準` 零查詢更新即時瓦數；`X > 基準` 僅補查一次確認真增量，避免 `getdevice` 競態將瓦數灌水為 `kWh`。
- [ ] **斷電歸零補償**：`EnergyTotalizer` 正確補償智慧插座拔插歸零，且亂序舊樣本（`sampledAt < updatedAt - 5000ms`）不觸發假歸零。
- [ ] **跨日切點一致性**：`period=today` 依設定時區（`Asia/Taipei`）自 `00:00:00` 切算 `SUM(delta_kwh)`。

---

## 5. 部署後 Live Smoke Check（上線必查）

每次部署新版本後，依序檢查下列端點：

- [ ] **`GET /api/health`**：
  - `version` 與 `buildInfo.builtAt` 符合預期版本。
  - `status === "ok"`、`lastError === null`。
  - Channel A（TCP `9613`）`listening === true`、`connectedClients >= 1`、`parseErrors === 0`。
  - Channel B（HTTP CGI）`status === "ok"`、`commandQueue.pending === 0`。
- [ ] **`GET /api/devices`**：
  - 逐筆核對每台裝置的 `onlineStatus`、`lastSeenAt`（離線裝置必須停留於真正最後回報時間，不可等於剛部署／剛重測時間）與 `rawMetaJson`（`isFailNode`、`reportIntervalSec`）。
  - 確認虛擬裝置（`UID 510`）與牆壁插座（`PAN03`）無異常狀態或額外欄位汙染。
- [ ] **`GET /api/alerts`**：
  - 確認離線 PAN15 有出現 `fail_node` 告警；恢復在線後該告警須自動消失。
- [ ] **`GET /api/energy/summary?period=today`**：
  - 確認 `totalLiveWatt` 僅加總在線裝置，離線插座 `latestWatt === null` 且歷史 `lifetimeKwh` 與 `resetCount` 完整保留。
- [ ] **自動化驗證（部署前）**：
  - `npm run typecheck`
  - `npm run build`
  - `npm test`（全數測試檔通過）
