# 規則帳本

本檔為套件設計與開發階段之規則帳本(藍圖),為要求程式碼須長成什麼樣,或由規格產出之測試(項目/說明/流程)有哪些,包含軸、單一擁有者、已知限制、破壞性變更紀錄,以及對應是哪些測試檔案或指令等,由agent自行編列、擴充與維護.當前已做到哪些記於`sgud/state/state.md`.過長時依類型拆為`rulebook_<類型>.md`,本檔只留索引.

> 建立:2026-12-08(協定 2 改版).2026-12-15 改為「socket.io 轉接層」:協定與會期核心改用共用套件 `w-conver-core`(下稱「核心」;其規則帳本為 `node_modules/w-conver-core/sgud/rule/rulebook.md`,條目編號 `R-CR-nn`),本檔之舊 R1～R12 中已移至核心者改為「由 w-conver-core 負責」並指向其條目,只留轉接層之規則.盤點指令一律於套件根執行(`git grep` 之範圍天然與 `.gitignore` 一致);行號隨改動漂移,以函數名與盤點指令重查為準.

## 核心與傳輸之界線(單一來源;`src/` 各檔之註解引用本節)

| 事項 | 擁有者 | 說明 |
|---|---|---|
| 封套、分片與組裝、片標頭驗證、ack 碼、窗口送出 | **核心** | `encodeEnvelope`、`decodeEnvelope`、`splitBytes`、`sendChunks`、`createAssembler` 不於本套件使用 |
| hello 協商(版本、片長範圍)、握手期限(客戶端 hello 逾時、伺服端 hello 送出失敗) | **核心** | 轉接層只把傳輸事件轉成核心入口 |
| 請求與回覆、推送、取消、逾時、`signal`、名額與外送上限、違規計數與處置 | **核心** | 計數站點只有核心之 `onViolation`(R-CR-21) |
| 監聽者隔離、`error` 事件只發固定詞彙、診斷遮罩、`authSecrets` | **核心** | 事件由 `ss.emit`/`cs.emit` 發出;監聽者逐一隔離(wsemi `evEmit`) |
| opt 讀取:共用鍵、`verifyConn`、`getToken`、`tokenType`、已移除之鍵 | **核心**(`readSessionOpt`) | 轉接層以**同一個** `getOptReader` 先交 `readSessionOpt(rd, side)`,再讀傳輸專屬之鍵,每鍵只讀一次 |
| HTTP/Hapi 之建立與停止、`host`、`pathPolling`、CORS、`serveClient:false`、`maxHttpBufferSize`、請求目標不含路徑者之拒絕(T10) | **轉接層** | 傳輸專屬 |
| socket.io 之連線、重連、`ioSettings` 白名單、握手 `auth`、事件名 `wcv:hello`/`wcv:c`/`wcv:err` | **轉接層** | 線上事件名與參數形狀不變 |
| 封包守門(`checkPacket`、`attachPacketGuard`) | **轉接層** | 只判定封包是否合格;違規之計數與處置交核心(T3) |
| 握手時之 `verifyConn` 呼叫(`io.use`) | 轉接層呼叫、**核心**判定 | 以 `ss.checkConn` 為唯一出口;其落定之期限由轉接層計(T13) |
| 傳輸之關閉:優雅(`socket.disconnect(true)`)與異常中斷(`engine.close(true)`) | **轉接層** | 核心呼叫 `conn.close`/`conn.terminate`,轉接層映射(T2) |
| 關閉原因之詞彙(`connClose`、`error`、reject 值) | **核心**(`ERR_CODES`) | 轉接層不增列(T6);唯一之例外見 T6 |

換成其他傳輸(如 `w-conver-ws`)時,只換「轉接層」那一欄:核心之呼叫順序與入口相同,見核心 README〈轉接層須實作之介面〉.

## 由 w-conver-core 負責之舊規則(R1～R5 部分、R9～R11)

| 舊條 | 內容 | 現由 | 核心之測試 |
|---|---|---|---|
| R1 片段驗證 | 兩端每一片之驗證、組裝、預算、已拒收之後續片 | 核心 R-CR-05、R-CR-13、R-CR-21 | 核心 `unit-assembler`、`unit-malicious`、`unit-chunks` |
| R3 失敗通道(固定詞彙、落定碼) | reject 值與 `error` 事件之詞彙、遮罩 | 核心 R-CR-01、R-CR-08、R-CR-11、R-CR-12;轉接層之接線見 T4、T6 | 核心 `unit-protocol`、`unit-diag`、`unit-session-*` |
| R4 生命週期(會期部分) | 計時器不殘留、永不懸置 | 核心 R-CR-06、R-CR-07、R-CR-22;傳輸之拆除見 T7 | 核心 `unit-hang-guard`、`unit-reentry` |
| R7 身分 | 逐則 `verifyConn`、`getToken`、`tokenType`、嚴格 `true` | 核心 R-CR-09、R-CR-10;握手時之呼叫見 T1 | 核心 `unit-session-server`、`unit-readSessionOpt` |
| R8 opt 讀取與診斷(共用鍵部分) | 無效值取預設、已移除之鍵拋錯、診斷經 `getDiag` | 核心 R-CR-08、R-CR-09、R-CR-16;傳輸專屬鍵見 T8 | 核心 `unit-readSessionOpt`、`unit-diag` |
| R9 Core 之獨立性 | Core 不引用傳輸 | 核心 R-CR-02;本套件不再提供 Core 之匯入路徑 | 核心 `unit-protocol` |
| R10 在途上限與回覆 | 名額計至回覆獲 ack 才釋放、推送外送上限 | 核心 R-CR-13 | 核心 `unit-session-server`;本套件 `test/api-limits.test.mjs`(經真實 socket.io:推送達外送上限 `'server busy'`、回覆未獲 ack 前之新請求 `'too many pending'` 且不計違規) |
| R11 監聽者派發 | 逐一隔離、`once`/`this` | 核心 R-CR-07(wsemi `evEmit`);介面層之 `once`/`this` 見 T5 | 核心 `unit-isolation` |
| R12 建置入口之匯出(`WConversiCore.mjs` 部分) | 函數組入口只有具名匯出 | 核心 R-CR-03(17 項) | 核心 `unit-entry` |

## T1 傳輸事件 → 核心入口(單一擁有者:兩個轉接檔之事件接線區)

- **規則**:每個傳輸事件只轉成一個核心入口,不另寫判斷:
  - 伺服端:`io.use` → `ss.checkConn({ apiType:'connect', authorization, query, headers, address })`(通過才 `next()`;`stop()` 後一律拒;期限與收尾見 T13);`connection` → `ss.attach(conn, { verified: true })`(握手已驗證,核心立即送 hello 並發 `connChange`);`socket.on('wcv:c')` → `h.onChunk`;`socket.on('disconnect')` → `h.onClose`;封包守門 → `h.onViolation`(T3);`wo.pushAll`/`pushTo` → `ss.pushAll`/`pushTo`(轉接層之 `stopping` 旗標已立者先 reject `'disconnected'`:`stop()` 同步設旗,而核心之 `stopSessions` 於微工作內才生效,同一同步堆疊內之 `stop(); pushAll()` 否則仍會送出,改前於 `stop()` 返回時即不再送);`wo.stop` → `ss.stopSessions()`(先於任何傳輸之拆除).
  - 客戶端:`auth` 回呼 → `cs.getAuthorization()`(結果出來時該次傳輸已不在 `open` 者不使用其結果,見 T13);`connect` → `cs.onConnect(conn)`;`wcv:hello` → `cs.onHello`;`wcv:c` → `cs.onChunk`;`wcv:err`(純物件、`id` 字串、`code==='partial expired'`)→ `cs.onPartialExpired`;`disconnect` → `cs.onDisconnect`(`'io server disconnect'` 另 `cs.shutdown('disconnected by server')`;**終態須先於通知確立**:轉接層先設 `ended`、`serverClosed`,再呼叫 `cs.onDisconnect`,使監聽者於通知期間同步 `close()` 時 `wo.close` 不改寫終態);`connect_error`(`'permission denied'`)→ `cs.onDenied()`;`reconnect` → `cs.emit('connReconnect')`;`wo.execute`/`push` → `cs.execute`/`push`;`wo.close` → `cs.shutdown('disconnected')`.
  - **握手 `auth` 帶客戶端之片長上限**:socket.io 無獨立之客戶端 hello,客戶端於握手 `auth` 另帶 `chunkBytes`(取自 `cs.hello()`),伺服端映射為核心之 `conn.peerChunkBytes`(外送片長取己方與對端較小者);1.x 伺服器與舊客戶端不送/不讀者,核心視為未告知而用己方值.理由:核心之收端以己方 `po.chunkBytes` 驗片,客戶端 `chunkBytes` 小於伺服器時,不告知則伺服器以較大之片送出而被拒(舊版以伺服端 hello 之片長收,無此問題).
- **盤點**:`git grep -n "io.use\|io.on('connection'\|socket.on(\|ioc.on(\|ioc.io.on(" -- src`(全部傳輸事件之站點;每一站點對應上列一個核心入口);`git grep -n "ss\.\|cs\.\|h\.on" -- src`(核心入口之呼叫點).
- **判準**:已套=上列每一事件各有接線案(下列測試);未套=轉接層於轉入核心之前自行解析封套、計數或改寫落定值.
- **測試**:`test/api-wiring.test.mjs`「伺服端: 傳輸事件 → 核心入口」「客戶端: 傳輸事件 → 核心入口」「其餘入口與生命週期之接線」(走真實 socket.io;對端為原生 `socket.io-client`／原生 `socket.io` 伺服器以線上協定觀察).「核心之輸入與終態約定經轉接層仍成立」三案釘住核心 1.0.12、1.0.13 之約定於本套件看得到(資料於呼叫當下即編碼、`verifyConn` 之 `query`/`headers` 每次為各自之副本、握手前 `getToken` 失敗後之 `close()` 不改寫終態;已移除之鍵讀取拋錯見 `api-lifecycle`).「其餘入口」七案釘住外審指出之可存活改法:`stop()` 同步閘門、通知期間之 `close()` 不改終態、`reconnect_failed` 接線、核心永久關閉後轉接層停止傳輸、`wcv:err` 之 `code` 判定、`verifyConn` 之 `query`/`headers` 取自握手、`pathPolling` 自訂路徑.

## T2 核心 → 傳輸函數(單一擁有者:兩個轉接檔之 `conn` 物件)

- **規則**:核心只經 `conn`(伺服端:`sendChunk`、`sendControl`、`close`、`terminate`;客戶端:`sendChunk`、`close`、`terminate`)作用於傳輸,映射固定:
  - `sendChunk(meta, bytes, ackCb)` → `socket.emit('wcv:c', meta, bytes, ackCb)`;傳輸已斷(`!connected`)回 `false`(核心視為不可送).
  - `sendControl({ t:'hello', v, chunkBytes, maxMessageBytes })` → `socket.emit('wcv:hello', { v, chunkBytes, maxMessageBytes })`(無 `t` 鍵);`{ t:'partial expired', id }` → `socket.emit('wcv:err', { id, code:'partial expired' })`.
  - `close(reason)` → 優雅關閉:伺服端 `socket.disconnect(true)`(對端見 `'io server disconnect'`);客戶端記 `ended` 後停止傳輸(永久,不重連).封包守門觸發之關閉改以 `engine.close(true)`(傳輸已不可解,不等寫出緩衝排空;對端見 `'transport close'`).
  - `terminate(reason)` → 異常中斷:伺服端 `engine.close(true)`、客戶端關閉底層 transport,使對端見 `'transport close'` 而**重連**(已交給傳輸之位元組無從收回:ack 逾時、hello 送出失敗).
- **盤點**:`git grep -n "sendChunk\|sendControl\|terminate\|closeEngine\|dropTransport\|stopTransport" -- src`.
- **判準**:已套=核心之每個 `conn` 函數各有接線案;`close` 與 `terminate` 在對端可區分(`'io server disconnect'` 對 `'transport close'`).
- **測試**:`test/api-wiring.test.mjs`「核心 → 傳輸函數」(`partial expired` → `wcv:err`、ack 逾時之 `terminate`、違規累計之 `close`)、`test/api-protocol-malformed.test.mjs`、`test/api-connection.test.mjs`.

## T3 封包守門與核心共用同一違規計數(單一擁有者:`src/packetGuard.mjs` 判定;核心之 `onViolation` 計數)

- **規則**:engine.io 之 `'packet'` 事件(早於 socket.io 解碼)逐包以 `checkPacket` 判定;二進位事件之附件數須恰為 1 且事件名須為 `wcv:c`;`BINARY_ACK` 與非預設 namespace 一律拒;不合者(及同一連線首個不合包之後之全部包)把 `packet.type` 改為 `wcv-dropped`(engine.io 於 `'packet'` 之後才依型別分派,改型別即丟棄),並**只通知轉接層一次**.轉接層收到通知後:先令核心之 `close` 改為立即關閉傳輸(`force`),再以 `MAX_VIOLATIONS`(3,與核心之單一連線違規上限同值)次呼叫核心之 `onViolation()`(同一個計數:之前已有之片段違規累計入,達上限者由核心發 `error('protocol error')` 並結束連線,恰一次),最後 `engine.close(true)`(冪等).須先計違規再關傳輸:傳輸先關則核心已收到 `onClose`,違規與 `error` 皆不再發.尚無核心連線(握手階段)者,轉接層自行 `emitError('protocol error')` 並關傳輸.
- **盤點**:`git grep -n "attachPacketGuard\|MAX_VIOLATIONS\|checkPacket" -- src`(站點:伺服端每個 engine 連線、客戶端 engine 開啟時);`git grep -n "onViolation" -- src`(轉接層之呼叫點;不得出現第二份計數器).
- **判準**:已套=違規之累計只有核心一處(`protocol-violation` trace 之 `count` 為 1、2、3 單調);未套=轉接層自存計數、自行發 `error('protocol error')`(握手階段除外).
- **測試**:`test/unit-guard.test.mjs`(`checkPacket`、`attachPacketGuard`)、`test/api-wiring.test.mjs`「封包守門與核心共用同一違規計數」(兩端各 0/1/2 次片段違規後再 1 個不合格封包)、`test/api-protocol-malformed.test.mjs`「封包守門: …」5 案.

## T4 四種中斷情形之落定值(單一擁有者:客戶端轉接層之 `disconnect`/`connect_error` 分支與核心之落定政策)

| 情形 | 在途呼叫 | 排隊呼叫(等 hello) | 其後新呼叫 | 重連 | `error` 事件 |
|---|---|---|---|---|---|
| 伺服器停止(`stop()`) | `'disconnected by server'` | 握手已通過者無排隊;握手未完成者收不到通知,與網路中斷同樣持續重試 | `'disconnected by server'` | 否 | `'disconnected by server'` |
| 伺服器主動斷線(違規累計、原生伺服器 `disconnect(true)`) | `'disconnected by server'` | `'disconnected by server'` | `'disconnected by server'` | 否 | `'disconnected by server'` |
| 網路中斷(傳輸層被毀) | `'disconnected'` | 保留至重連後送出 | 排隊至重連後送出 | 是(`connReconnect`) | 無 |
| 網路中斷而不會重連(`reconnection:false`、socket 已銷毀、重連次數耗盡) | `'disconnected'` | `'disconnected'` | `'disconnected'` | 否(永久關閉,須另建用戶端) | `'disconnected'` 一次(於 `connClose` 之後;監聽者已於通知內 `close()` 者不發) |
| 握手被拒(`permission denied`) | 無(尚無 hello) | `'permission denied'` | `'permission denied'` | 否(永久關閉,須另建用戶端) | `'permission denied'` |

- **規則**:伺服器主動斷線(`'io server disconnect'`)→ `cs.onDisconnect` 後 `cs.shutdown('disconnected by server')`;其餘傳輸中斷 → `cs.onDisconnect({ reason:'disconnected', code:'disconnected' })`(暫時;重連交 socket.io;傳輸中斷時已排隊之呼叫之處置見下條「與改前之差異」,轉接層不另寫落定邏輯);`connect_error('permission denied')` → `cs.onDenied()` 並停止傳輸(socket.io 於握手被拒後不重連,轉接層同時明確停止);不會再重連者(`willReconnect()` 為假:socket 已銷毀或停用重連;`disconnect` 與 `connect_error` 兩分支共用此判定)與 `reconnect_failed` → `finish('disconnected', true)`(發 `error('disconnected')` 並以核心之 `shutdown` 永久關閉,落定仍由核心做).
- **與改前之差異(2026-12-15 主控裁定)**:會自動重連之傳輸中斷,尚在等 hello 之排隊呼叫改前一律 reject `'disconnected'`,現依核心政策(R-CR-11)保留至重連後送出;`connClose` 之 `reason` 為 `ERR_CODES` 詞彙;`reconnection:false` 者於傳輸中斷即永久關閉並發 `error`(改前不發 `error`,其後之呼叫等自身逾時,`timeout:0` 則永不落定).`stop()` 只通知已有連線會期之用戶端,握手中者持續重試(核心之會期無其連線);停止中(`stopping`)之拒絕一律先 `closeEngine(socket.conn)` 再 `next(err)`,不得使用戶端收到 `'permission denied'`(會永久關閉,伺服器重啟後連不回來).
- **終態先於通知**:`finish(code, true)` 先 `cs.shutdown(code)` 再發 `error`,監聽者於通知內同步 `close()` 者不改寫終態.
- **盤點**:`git grep -n "disconnected\|onDenied\|shutdown(" -- src/WConversiClient.mjs`.
- **測試**:`test/api-wiring.test.mjs`「四種中斷情形」、`test/api-connection.test.mjs`、`test/api-auth.test.mjs`.
- **已知**:否定 `ack` 與伺服器之斷線封包同批到達時,斷線處理先於 `ack` 代碼之非同步落定,該呼叫得 `'disconnected by server'` 而非 `ack` 之代碼.

## T5 事件介面(單一擁有者:`wsemi/src/evem.mjs` 與核心之 `emit`)

- **規則**:兩個類別之實例為 `Evem`:`on(event, fn, context)` 之 `this` 為 `context`(預設為實例)、`once` 只觸發一次、一個監聽者拋錯或回傳被拒絕之 Promise 不影響其餘監聽者與行程;轉接層不自行呼叫使用者監聽者(一律經 `ss.emit`/`cs.emit`).
- **盤點**:`git grep -n "\.listeners(\|getListenerEntries" -- src` → 0 筆.
- **測試**:`test/api-wiring.test.mjs`「事件介面」、`test/api-edge.test.mjs`(`once('execute')`).

## T6 詞彙(單一擁有者:核心之 `ERR_CODES`;轉接層不增列)

- **規則**:轉接層發出之 `error` 事件值、reject 值與關閉原因一律取自核心之 `ERR_CODES`;`connClose` 之 `reason` 為 `ERR_CODES` 之一(傳輸原生之原因如 `'io server disconnect'`、`'transport close'` 不外露).轉接層自行發出者:`'listen failed'`、`'stop failed'`(核心保留給轉接層)、握手階段之 `'protocol error'`、`'disconnected'`、`'getToken failed'`、`'permission denied'`.**唯一例外**:`corsOrigins` 無效時之警告字串(`invalid corsOrigins…; CORS is disabled`),傳輸專屬,維持現行(2026-12-15 主控裁定).
- **盤點**:`git grep -n "emitError('\|finish('\|shutdown('" -- src`(逐一核對屬 `ERR_CODES`).
- **測試**:`test/api-wiring.test.mjs`(各落定值以 `ERR_CODES` 驗證).

## T7 生命週期與資源釋放(傳輸部分)

- **規則**:伺服器 `ready` 恆 resolve 布林(埠被占 → `false`＋`error('listen failed')`,不 reject);`stop()` 順序固定:標記停止並同步清除握手期限之計時器(T13)→ `ss.stopSessions()`(核心同步落定在途,送 trace `stop`)→ 取消處理中之請求 → `io.disconnectSockets(false)` → 等各 engine 連線關閉(至多 `STOP_DRAIN_MS`)→ `io.engine.close()` → 自建者停 Hapi、`serverHapi` 者只卸載本套件之 listener 並解除掛載標記(T10 之 `onRequest` 擴充保留);`stop()` 可重入、恆 resolve.用戶端 `close()` 後一切呼叫 reject `'disconnected'`(`wo.close` 用 `cs.shutdown('disconnected')`,不用 `cs.close()` 之 `'closed'`),不殘留計時器與監聽.斷線時清除本套件放入 `sendBuffer` 之 `wcv:*` 封包(重連後不補送).
- **盤點**:`git grep -n "setTimeout(\|setInterval(" -- src`(每個計時器須有對應之 clear);`git grep -n "\.on('" -- src`.
- **判準**:測試收尾之殘留檢查(`test/tools/harness.mjs` 之 `createTracker().end`:埠釋放、行程監聽數回基準、無新計時器)全綠.
- **測試**:`test/api-lifecycle.test.mjs`、`test/api-connection.test.mjs`,以及每個 api 測試檔之 `afterEach`.
- **已知上游行為**:engine.io 輪詢傳輸於伺服器主動關閉且無待回應之 GET 時,留下內部 30 秒之 `closeTimeout` 計時器(不可設定);`stop()` 以 `engine.close()`(discard)避開;測試收尾先等伺服器看到客戶端斷線再 `stop()`.

## T8 傳輸專屬之 opt 與 socket.io 傳輸語意

- **規則**:`parseOpt` 以**同一個** `getOptReader` 先 `readSessionOpt(rd, side)`(共用鍵與已移除之鍵),再讀傳輸專屬之鍵,每鍵只讀一次;讀取器之 `known` 為核心之 `SESSION_OPT_KEYS` 加本端傳輸專屬之鍵(模組常數 `KNOWN`;新增傳輸專屬之鍵時一併加入),未宣告之自有鍵於 `debug` 時各警告一次(晚於 1.0.114):伺服端 `port`、`host`(預設 `127.0.0.1`)、`serverHapi`(單一判定 `isHapiServer`:`listener` 為 `http.Server` 或 `https.Server`、`info` 為物件〔T10 以其為鍵〕,且 `route`、`ext`、`register`、`start`、`stop` 皆為函數;拋錯先於任何副作用)、`pathPolling`、`corsOrigins`;客戶端 `url`、`pathPolling`、`ioSettings`(只取白名單並複製;值為 `undefined`、`null` 者視為未給,略過不警告;計時鍵 0～2147483647 毫秒,否則略過並警告).
  - **嚴格鍵**(給了而無效即同步拋 `invalid opt.<鍵>: must be …`,不回顯值,不取預設;`undefined`、`null` 為未給):連線目標與監聽位址 `url`(T12)、`port`(`listenPort`:0～65535)、`host`(非空白字串),以及 `serverHapi`、已移除之鍵.給 `serverHapi` 者仍檢查 `port`、`host`.其餘之鍵無效取預設,不得改為拋錯.
  - 因兩端皆有嚴格鍵,`opt` 給了而非一般物件者兩端皆拋 `invalid opt: must be a readable object`.
  - `serveClient:false`;`maxHttpBufferSize = ceil(chunkBytes/3)×4 + 65536`(涵蓋輪詢之 base64 放大);事件名一律 `wcv:` 前綴,不監聽 socket.io 保留名;`corsOrigins` 只設於 engine.io(未給不設;`['*']` 全部;網域陣列或單一字串只回列出者;`false`、空字串或只含空白之字串、`[]` 停用且不發 error;其他無效值〔含陣列內有只含空白之字串〕停用並發一則 `error`).存取控制只由 `verifyConn` 負責.
- **盤點**:`git grep -n "\brd(\|rd\.\(int\|strict\|strictInt\|warn\)(" -- src`(11 處:讀取 7、警告 4);`git grep -n "'wcv:" -- src`;`git grep -n "serveClient\|maxHttpBufferSize" -- src`;`git grep -n "console\." -- src`(只有 JSDoc 之範例,程式內應為 0).
- **測試**:`test/api-opt.test.mjs`(含傳輸專屬鍵 `pathPolling`、`ioSettings` 無效時之 debug 警告全文,釘住各鍵之預設描述)、`test/api-cors.test.mjs`、`test/api-lifecycle.test.mjs`(`port`、`host`、`serverHapi`、已移除之鍵)、`test/api-target.test.mjs`(`url`)、`test/api-edge.test.mjs`、`test/api-large.test.mjs`(輪詢大訊息)、`test/api-connection.test.mjs`(hello 排隊、版本不符、無 hello 之伺服器、偽造事件).

## T9 建置入口之匯出(`src/WConversiServer.mjs`、`src/WConversiClient.mjs`)

- **規則**:`toolg/gDistRollup.mjs` 以 `src/W*.mjs` 各為一個建置入口,每個入口之匯出只用一種形式(對應 w-package-tools R29:`umd`／`iife`／`cjs`／`amd` 之入口同時有 default 與具名匯出即建置失敗).兩個建構子入口模組**只有 `default` 匯出**,供測試之 `parseOpt` 掛為預設匯出之靜態屬性;理由:入口另有具名匯出時,UMD 之 `module.exports`(瀏覽器為全域值)是 `{ default, … }` 物件而非建構子,`package.json` 之 `main` 與瀏覽器用法 `new window['w-conversi-client'](…)` 即拋錯;測試以 `src/` 引用故不會發現.`w-conver-core` 由 rollup 打包進 UMD(不列 external);`@hapi/hapi`、`@hapi/inert`、`socket.io`、`events` 為 external.
- **盤點**:`git grep -n "^export" -- src/WConversiServer.mjs src/WConversiClient.mjs` → 各恰一行 `export default`;`git grep -n "encodeEnvelope\|decodeEnvelope\|createAssembler\|sendChunks\|authSecrets\|getListenerEntries" -- src` → 0 筆(核心邏輯不得於本套件重寫).
- **測試**:`test/unit-entry.test.mjs`;建置到暫存夾後載入伺服端與瀏覽器端 UMD 各往返一次(見 state.md 之驗證紀錄).

## T10 請求目標不含路徑者回 400(單一擁有者:`src/WConversiServer.mjs` 之 `extNoPath`)

- **規則**:每個承載本套件之 Hapi 伺服器(自建與外部 `serverHapi`)皆以 `server.ext('onRequest', extNoPath)` 註冊同一個擴充:`request.path` 不是非空字串(wsemi `isestr`)者即回 400 並 `takeover()`,不交給 hapi 查路由;其餘一律 `h.continue`,不改變其回應.任何方法、任何設定(有無 `verifyConn`、`corsOrigins`、外部伺服器之 `routes` 預設)皆然.
  - 回應為 `{ statusCode: 400, error: 'Bad Request', message: 'Bad Request' }`(本套件無自訂之 HTTP 錯誤形狀,同 hapi 自身之 400);固定內容,不回顯輸入,不發 `error` 事件.
  - **只看空路徑**:`server.ext` 為伺服器層,註冊於外部 `serverHapi` 即作用於宿主之全部請求,不得在此加其他判定.hapi 無法解析之請求目標(`path` 為其原文)放行,由 hapi 回 400.
  - **同一伺服器只註冊一次**:hapi 不提供移除擴充,故 `stop()` 後仍保留(外部伺服器續行時照常回 400);再掛載時以 `guardedServers`(以 Hapi 伺服器之 `info` 物件為鍵,根伺服器與 plugin 內之 server 共用同一個)略過,不累積.不以 `listener` 為鍵:宿主可把同一個 `http.Server` 先後交給不同之 Hapi 伺服器(hapi 之 `listener` 選項),後者即漏註冊.
- **盤點**:`git grep -n "Hapi\.server(\|\.ext(\|extNoPath" -- src` → `Hapi.server(` 1 處(自建)、`server.ext(` 1 處(自建與外部共用,位於掛載 socket.io 之前)、`extNoPath` 之定義 1 處(其餘為註解).
- **站點全集**:自建(已套)、外部 `serverHapi`(已套,含 plugin 內之 server).
- **判準**:已套=兩種站點於 GET、HEAD、POST、PUT、OPTIONS 皆回 400 且其後之正常請求照常;未套=任一站點由 hapi 回應.
- **測試**:`test/api-noPath.test.mjs`(伺服器於 `test/tools/noPathServer.mjs` 之子行程內起,以原始 socket 送出):兩種站點 × 有無 `verifyConn`、plugin 內之 server、`stop` 後與再掛載後、其餘請求於掛載前後之回應相同、反覆掛載只註冊一次.

## T11 下層傳輸套件之最低版本(`package.json`)

- **規則**:`engine.io`、`ws` 雖不由 `src` 匯入,仍列為本套件之 `dependencies`,下限為 `engine.io` 6.6.13、`ws` 8.23.4:使用端更新本套件時一併取得此版以上,不受其鎖定檔內之舊版影響.升級請求中途斷線時,服務照常.不得以「沒有匯入」為由移除;socket.io 升版而其所需之版本已高於此下限者,下限隨之提高.
- **盤點**:`npm ls engine.io ws`(各只有一個版本,且不低於下限);`git grep -n "engine.io\|\"ws\"" package.json`(2 處).
- **測試**:`test/api-upgradeAbort.test.mjs`(伺服器於 `test/tools/upgradeAbortChild.mjs` 之子行程內起,非服務路徑與服務路徑之升級請求各中途斷線,其後之一般請求照常得到回應;另驗 `package.json` 之下限).

## T12 客戶端 `opt.url` 之檢查與讀取(單一擁有者:`src/readUrl.mjs`)

- **規則**:`readUrl(v)` 回傳以解析後之主機重新組出之網址,不可用者回 `null`;`parseOpt` 以它作檢測(嚴格鍵,T8)並以其回傳值交 socket.io-client,不得把原字串交出(檢查者與連線者須為同一個主機).
  - 收:`http`、`https`、`ws`、`wss`(不分大小寫);主機為英數、`-`、`_`、`.`、其他語文(轉為 `xn--`)或方括號內之 IPv6,總長至多 253、單段至多 63;埠 1～65535 或不寫;其後為空或 `/`,可接查詢參數與 `#`(其中之方括號編碼);瀏覽器內以 `/` 或 `//` 開頭者以頁面之協定與主機補全.頭尾空白去除,帳號密碼不取用.
  - 不收:非字串、空白、漏寫協定、其他協定、其他路徑(socket.io 當成命名空間,而本套件只有根命名空間,改前即連不上)、頭尾以外含空白或控制字元者.
  - 規則同 `w-comor-socketio` 之同名函數;擬抽為 wsemi 之共用函數(回饋 #18),抽出前兩份須一致.
- **盤點**:`git grep -n "readUrl(\|SocketIOClient(" -- src`(`readUrl(` 於 `parseOpt` 同一列 2 處〔檢測與取值〕、定義 1 處;`SocketIOClient(` 1 處,引數為 `po.url`).
- **測試**:`test/unit-readUrl.test.mjs`(回傳值恆為網址字串或 `null`,不拋錯)、`test/api-target.test.mjs`(不可用者逐類同步拋錯而不連線;可用者兩種傳輸實際連往之主機與埠;隨機拼接之網址與標準解析一致;查詢參數送達;頁面相對網址).

## T13 握手之期限與遲到之結果(單一擁有者:伺服端 `io.use`、客戶端 `auth` 回呼)

- **規則(伺服端)**:以 `{ verified: true }` 掛入核心者,核心不起握手計時,故 `verifyConn` 於握手之期限由 `io.use` 負責:
  - 期限為 `opt.ackTimeoutMs`.逾期之處置同核心之未驗證模式:trace `hello-timeout` → `error('protocol error')` → 立即關閉傳輸(對端自動重連);其後才落定之結果只發 trace `verify-late`,不放行.期限只對非同步之等待有效(同步執行中者無法中斷,其落定早於計時器觸發,照其結果處置).
  - 傳輸於驗證期間先結束,或伺服器已停止者,不發 `hello-timeout`、`verify-late` 與 `error`;於 `hello-timeout` 之觀察回調內同步 `stop()` 者亦不發 `error`.
  - 同一傳輸於驗證未落定時又送握手者(本套件之用戶端每個傳輸只送一次),不再驗證:中斷該傳輸並發一則 `error('protocol error')`;輪到處理前傳輸已結束者直接收尾.被拒之後再送者仍各自驗證.
  - 每次握手恰收尾一次(`settle`):清除計時器、移除該次之 `close` 監聽者並呼叫一次 `next`(socket.io 於 `next` 之前保留該 socket,故被拒收者亦須呼叫).傳輸之 `close` 事件即收尾,不待 `verifyConn` 落定;`stop()` 同步清除全部計時器.
  - **已知**:socket.io 另有 45 秒之連線期限(`connectTimeout`,本套件不改),故 `ackTimeoutMs` 大於 45000 者,握手至多 45 秒即被中斷,且無 trace 與 `error`;刻意維持,README 與 JSDoc 已載.
- **規則(客戶端)**:`auth` 回呼取得權杖之結果(成功或失敗)後,該次傳輸之 engine 不在 `open` 者(已關閉,或已由重連之新傳輸取代)不使用其結果:不送握手、不關閉客戶端.`error('getToken failed')` 由核心於 `getAuthorization()` 內發出,會期關閉後才失敗者仍會發出(核心行為,回饋 #17),轉接層不繞道.
- **盤點**:`git grep -n "setTimeout(\|shakeTimers\|shaking\|settle(" -- src/WConversiServer.mjs`(`setTimeout(` 2 處:握手期限、停止之排空上限);`git grep -n "stale()" -- src/WConversiClient.mjs`(2 處:成功、失敗).
- **測試**:`test/api-handshake.test.mjs`.

## 破壞性變更紀錄

- 2026-12-30(晚於 1.0.113):`url`、`port`、`host` 給了而無效即同步拋錯、客戶端 `opt` 非一般物件即拋錯、握手期限、只含空白之 `corsOrigins`;對照表見 README〈Breaking changes〉「晚於1.0.113」.共用核心 1.0.12、1.0.13 之可見改變列於同節「晚於1.0.112」.

- 2026-12-08:協定 2(與先前各版不互通),版本號維持 1.0.94;對照表見 README〈Breaking changes〉.
- 2026-12-15:協定與會期核心改用 `w-conver-core`,本套件不再提供 `src/WConversiCore.mjs` 與 `src/listeners.mjs`(核心之匯入改由 `w-conver-core` 取得);行為改變見 README〈Breaking changes〉〈Upgrade Notes〉.
