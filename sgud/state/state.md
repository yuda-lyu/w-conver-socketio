# w-conver-socketio 狀態

> 現況(2027-01-02;架構為「socket.io 轉接層＋共用核心 `w-conver-core`」,所需之核心版本以 `package.json` 為準).藍圖見 `sgud/rule/rulebook.md`(〈核心與傳輸之界線〉、T1～T15;原 R1～R12 中已移至核心者見該檔對照表).

## 現況

| 功能 | 狀態 | 規則 | 測試 |
|---|---|---|---|
| 核心(封套、分片、組裝、預算、握手、請求與回覆、推送、取消、逾時、資源上限、監聽者隔離、診斷遮罩) | 由 `w-conver-core` 負責(本套件不再提供 Core 之匯入路徑;`src/WConversiCore.mjs`、`src/listeners.mjs` 與 `dist/w-conversi-core.umd.js` 已移除) | 核心 R-CR-xx(見帳本對照表) | 核心之 `test/`;本套件以 `api-*` 與 `api-wiring` 經真實 socket.io 驗接線 |
| 轉接層:伺服端(自建 Hapi 或掛載 `serverHapi`、`io.use` 握手 `verifyConn`、`connection` → `ss.attach`、`wcv:c`/`disconnect` → 核心入口、`conn.sendChunk/sendControl/close/terminate`、`stop`) | 完成 | T1、T2、T7、T8 | `test/api-wiring`、`api-lifecycle`、`api-connection`、`api-auth` |
| 轉接層:用戶端(`auth` 回呼〈含 `chunkBytes`〉、`connect`、`wcv:hello`、`wcv:c`、`wcv:err`、`disconnect`、`connect_error`、`reconnect`、`close`) | 完成 | T1、T2、T4、T7 | `test/api-wiring`、`api-failure`、`api-connection`、`api-large` |
| 封包守門(engine.io `'packet'`;不合者改型別為 `wcv-dropped`;與核心共用違規計數,達 3 次斷線) | 完成(兩端) | T3 | `test/unit-guard.test.mjs`、`api-protocol-malformed`、`api-wiring`(T3) |
| 中斷情形(伺服器停止、伺服器主動斷線、網路中斷、不會重連之中斷、握手被拒)之落定值與是否重連 | 完成 | T4 | `test/api-wiring.test.mjs`(T4)、`api-connection` |
| 事件介面(`Evem`:`on` 帶 context、`once`、監聽者拋錯隔離) | 完成 | T5 | `test/api-wiring.test.mjs`(T5) |
| 詞彙(reject 值、`error`、`connClose.reason` 取核心 `ERR_CODES`;唯一例外 `corsOrigins` 無效之警告字串) | 完成 | T6 | `test/api-wiring.test.mjs`、`api-connection` |
| 身分:`getToken`(握手＋每請求)、`verifyConn`(握手＋每請求);`tokenType` 空白視為未給 | 完成 | T1;核心 R-CR-09、R-CR-10 | `test/api-auth.test.mjs`、`api-wiring` |
| 握手之期限(`verifyConn` 逾 `ackTimeoutMs` 未落定即拒絕並中斷)、遲到結果之丟棄(兩端)、同一傳輸連線之重複握手與握手途中傳輸關閉 | 完成(晚於 1.0.113) | T13 | `test/api-handshake.test.mjs` |
| 用戶端 `url`、伺服端 `port` 與 `host` 給了而無效即同步拋錯;`url` 之檢查與連線為同一個主機 | 完成(晚於 1.0.113) | T8、T12 | `test/api-target.test.mjs`、`unit-readUrl`、`api-lifecycle`、`api-opt` |
| 連不上之通知(每次失敗發 `connect-failed`,每段期間發一次 `error('can not connect')`;判定在核心) | 完成(晚於 1.0.115) | T14;核心 R-CR-26 | `test/api-connect-fail.test.mjs` |
| 同時連線數上限(`maxConns`,預設 10000;連線請求階段拒絕,發 `conn-refused` 與每段一次之 `error('server busy')`;判定在核心) | 完成(晚於 1.0.115) | T15;核心 R-CR-27 | `test/api-max-conns.test.mjs` |
| CORS(engine.io)、`serveClient:false`、`host` 預設 `127.0.0.1`、`pathPolling` 檢查、`serverHapi` 嚴格判定 | 完成 | T8 | `test/api-cors.test.mjs`、`api-lifecycle`、`api-opt` |
| opt 讀取(`readSessionOpt` 後讀傳輸專屬之鍵)、診斷(核心 getDiag)、`onTrace` | 完成 | T8;核心 R-CR-08、R-CR-16 | `test/api-opt.test.mjs`、`api-diag.test.mjs` |
| 請求目標不含路徑之 HTTP 請求回 400(自建與外部 `serverHapi`;同一伺服器只註冊一次擴充,`stop` 後保留) | 完成 | T10 | `test/api-noPath.test.mjs` |
| 升級請求中途斷線時服務照常;`engine.io` 6.6.13、`ws` 8.23.4 以上列為本套件之依賴 | 完成 | T11 | `test/api-upgradeAbort.test.mjs` |
| 建置入口匯出形式單一:Server／Client 只有 `default`(UMD 即建構子) | 完成;建置到暫存夾與實際 `dist/` 皆驗過伺服端與用戶端 UMD 載入並完成一次往返 | T9 | `test/unit-entry.test.mjs` |
| README(定位、Breaking changes〈自 1.0.101、自 1.x 兩段〉、Upgrade Notes、身分驗證責任、失敗通道、上限與資源、值之往返、傳輸實測)、JSDoc、`srv.mjs`/`scla.mjs`/`web.html` | 完成;readme-lint 通過;示範檔未實跑 | — | — |

測試:24 檔(含既有佔位 `test/all.test.mjs`).最近一次全套:2027-01-02 `npm test`(平行,以 w-conver-core 1.0.18) 333 passing、0 pending、0 failing.互通(一次性實測,不入測試):1.0.101、1.0.112、1.0.113、1.0.115 對其後之版本,雙向皆通過(小訊息、多片大訊息、取消或中止、推送、驗證不過).

### 本輪紀錄(cv2097,2027-01-02,晚於 1.0.115)

- 連不上之通知(T14)、同時連線數上限(T15):新增 `test/api-connect-fail.test.mjs`、`test/api-max-conns.test.mjs`、`test/tools/badServer.mjs`;`url` 含格式字元者不收(T12).
- 所需之核心為 1.0.18 以上(用到 `cs.onConnectFail`、`ss.admitConn` 與 `cs.onHello` 之回傳值);以 1.0.17 執行者無法建立連線.
- 閒置連線之記憶體(500 與 2000 條相減,WebSocket,已握手而無呼叫):每條之 JS 堆積約 16 KB、行程常駐記憶體約 43 KB.
- 行為改變列於 README〈Breaking changes〉「晚於1.0.115」.
- 機械變異(改動行):131 項,首輪殺 111;存活 20 項中 13 項補案後轉被殺,7 項為等價.

### 前一輪紀錄(si1785,2026-12-30)

- 握手期限與遲到之結果(T13)、嚴格鍵 `url`、`port`、`host`(T8、T12)、`ioSettings` 之 `undefined` 與 `null`、只含空白之 `corsOrigins`.新增 `test/api-handshake.test.mjs`、`test/api-target.test.mjs`、`test/unit-readUrl.test.mjs`.
- 核心 1.0.12、1.0.13 帶來之改變(呼叫當下編碼、`verifyConn` 之淺複本、`getToken failed` 為首個原因、已移除之鍵)各有接線案(`api-wiring`、`api-lifecycle`).
- 行為改變列於 README〈Breaking changes〉「晚於1.0.113」「晚於1.0.112」.

## 對外介面(協定 2,與 1.0.101 相同)

- `WConversiServer(opt)`:`port`(預設 8080,0 為系統配發,實際埠經 `funLog('listening', {port, host})`;無效即拋錯)、`host`(預設 `'127.0.0.1'`;無效即拋錯)、`serverHapi`、`pathPolling`、`corsOrigins`、`verifyConn`、`chunkBytes`、`maxMessageBytes`、`maxPendingPerConn`、`maxPendingBytesPerConn`、`maxPendingBytesTotal`、`maxInflightPerConn`、`maxConns`、`window`、`ackTimeoutMs`、`partialTtlMs`、`onTrace`、`funLog`、`logDetail`、`debug`;成員 `ready`、`stop()`、`pushAll()`、`pushTo()`;事件 `execute`、`clientPush`、`connChange`、`error`.
- `WConversiClient(opt)`:`url`(預設 `'http://localhost:8080'`;無效或帶路徑即拋錯)、`pathPolling`、`getToken`、`tokenType`、`ioSettings`(白名單)、`chunkBytes`、`maxMessageBytes`、`maxPendingPerConn`、`maxPendingBytesPerConn`、`window`、`ackTimeoutMs`、`partialTtlMs`、`timeout`、`onTrace`、`funLog`、`logDetail`、`debug`;成員 `execute()`、`push()`、`close()`;事件 `connOpen`、`connClose`、`connReconnect`、`serverPush`、`error`.
- 核心:`w-conver-core/src/WConvercr.mjs`(本套件不提供轉出).

## 已知限制與待辦

- 與先前各版(1.x 早於 1.0.94,字串分包)不互通;與 1.0.101 互通.
- 新用戶端若設較小之 `chunkBytes`(小於舊伺服端 1.0.101 之預設 512KiB)連舊伺服端,舊伺服端之大回覆被用戶端以 `'protocol error'` 拒收(核心之接收上限與外送片長未分離,已列回饋);兩端 `chunkBytes` 相同者不受影響.
- `ackTimeoutMs` 大於 45000 者,握手仍至多約 45 秒:socket.io 伺服器自有之連線期限先到,該次連線中斷而不發 `error`(README〈身分驗證責任〉).
- 同時連線數上限(`maxConns`)為單一實例之合計,不分來源;被拒者之狀態碼由 engine.io 決定(輪詢 403,WebSocket 400).
- 連不上之次數(`connect-failed` 之 `attempt`)自第一次失敗至握手通過;`reconnectionAttempts` 則由 socket.io 以傳輸開啟為成功而重新起算,兩者之計法不同(T14).
- 握手尚未完成(排隊中)之用戶端不會得知伺服器 `stop()`,持續重試至自身逾時(現況記錄,T4).
- 用戶端傳輸被伺服器以外之原因中斷時,排隊(等 hello)之呼叫跨重連保留(核心政策 R-CR-11),與 1.0.101 之 `'disconnected'` 不同(README〈Breaking changes〉#9).
- 單一片 ack 逾時時核心以 `terminate` 中斷整條連線(同連線其他在途呼叫 `'disconnected'`,用戶端重連);`verifyConn` 引數物件為凍結物件;`clientPush` 之 `ctx` 多 `address`(README〈Breaking changes〉#14、#15、#12).
- `/socket.io/socket.io.js` 回 400(engine.io 對未知路徑之回應;不提供用戶端檔).
- 伺服器 `maxInflightPerConn` 之請求名額計至回覆獲對端 ack 才釋放(README〈上限與資源〉).
- engine.io 輪詢之 30 秒內部計時器為上游行為(見經驗檔).
- 處理函數之 `ctx` 維持不含 token(2026-12-08 裁示);握手前 `getToken` 失敗即關閉、封包守門掛 engine.io `'packet'`、`pathPolling:'/'` 拒收皆維持.
- polling 傳輸於 `stop` 時之關閉行為只以 websocket 驗.
- `test/all.test.mjs` 為既有佔位測試(未刪).
- `docs/` 內之 `WConversiCore.mjs.html`、`listeners.mjs.html` 為舊產物(隨發布流程重產,本輪未動).
- 姊妹 w-conver-ws 有同一份 1.x 分片合併碼,另案;其轉接層可參考本套件規則帳本〈核心與傳輸之界線〉與 T1～T13.
