# TODO — 待辦事項與後續評估

## 1. Routine（Macro / Schedule）設定與編輯功能（暫緩實作）

> 目前已完成**唯讀查詢**（`GET /api/routines`、MCP `list_routines`、`iot://routines`、Web Dashboard「自動化排程」分頁）與被動 TCP `macroEventLog` 事件寫入；寫入／編輯功能先記錄於此，待後續決策後再啟動。

### 前置架構決策（二選一）

- [ ] 確認實作路線：
  - **路線 A：寫回 Philio Gateway 原生**（`network.cgi?jsonsetall` / `jsondel` / `jsonrename`）
    - 優點：與原廠 App 同步、VM / Docker 停機時仍會在 Gateway 上執行。
    - 風險／限制：僅限單一 Z-Wave Gateway 能力，且 SDK 缺乏 `jsonsetall_example.txt`，須先完成實機驗證。
  - **路線 B：在 `iot-mcp-service` 實作本地規則引擎**（SQLite + Cron + Event Matcher）
    - 優點：零 Gateway 寫入風險、可跨 Provider（如未來 MQTT）並支援進階條件（如功率低於門檻持續 N 分鐘）。
    - 限制：依賴本服務在線，且與原廠 App 規則分離。

### 若採路線 A — Phase 0：實機前置驗證

- [ ] 使用 Philio 原廠 App 建立 1 筆**停用狀態**的測試 Macro（含常用感測器觸發條件），透過 `GET /api/routines` 取得實機 `triggers`（`op` / `threshold` / `dataunit`）黃金範本。
- [ ] 使用測試名稱實機驗證 `jsonsetall` 單筆寫入是否為 merge 而非整包覆寫（確認不會影響既有 `schedules`、`rooms`、`targetNames`、`registeredDevices`）。
- [ ] 驗證 `jsondel` 刪除行為、中文 title 編碼與 HTTP GET URL 長度限制（及是否支援 `POST`）。
- [ ] 確認寫入前後 `getSaveDataWorking`（`0` 完成、`1` 寫入中、`-1` 失敗）的狀態變化與等待時間。

### 若採路線 A — Phase 1–2：安全實作原則

- [ ] **嚴格白名單欄位組裝**：僅接受強型別結構化欄位，禁止透傳任意 JSON，且永不修改 `registeredDevices`、`rooms`、`alarm`、`cameras`。
- [ ] **串行寫入與前後保護**：所有寫入透過 `PhilioCommandQueue` 排隊，依序執行：
  1. 寫前拉取並本地備份 `jsongetall`
  2. 確認 `getSaveDataWorking == 0`
  3. 呼叫 `jsonsetall` / `jsondel` / `jsonrename` 並等待存檔完成
  4. 重拉 `jsongetall` 驗證生效
  5. 寫入 `audit_logs`
- [ ] **權限分級**：
  - Web Dashboard：須已解鎖（Scheme B Cookie）。
  - MCP：建議「啟用／停用切換」為 `control`，「新增／修改／刪除規則」為 `admin`。
- [ ] **UI 漸進上線**：先提供啟用／停用 Toggle，再補齊依裝置 `capability` 自動產生選項的結構化表單（支援條件 Macro 與時間 Schedule）。
