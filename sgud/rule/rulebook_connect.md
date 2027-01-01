# 規則帳本: 連線之建立與名額

本檔為`rulebook.md`之分冊;〈核心與傳輸之界線〉與其餘各條見該檔.

## T12 客戶端 `opt.url` 之檢查與讀取(單一擁有者:`src/readUrl.mjs`)

- **規則**:`readUrl(v)` 回傳以解析後之主機重新組出之網址,不可用者回 `null`;`parseOpt` 以它作檢測(嚴格鍵,T8)並以其回傳值交 socket.io-client,不得把原字串交出(檢查者與連線者須為同一個主機).
  - 收:`http`、`https`、`ws`、`wss`(不分大小寫);主機為英數、`-`、`_`、`.`、其他語文(轉為 `xn--`)或方括號內之 IPv6,總長至多 253、單段至多 63;埠 1～65535 或不寫;其後為空或 `/`,可接查詢參數與 `#`(其中之方括號編碼);瀏覽器內以 `/` 或 `//` 開頭者以頁面之協定與主機補全.頭尾空白去除,帳號密碼不取用.
  - 不收:非字串、空白、漏寫協定、其他協定、其他路徑(socket.io 當成命名空間,而本套件只有根命名空間,改前即連不上)、頭尾以外含空白、控制字元或格式字元(`\p{Cf}`,如 U+00AD、U+200B)者:主機名之轉換會去除部分格式字元,使連往之主機不是所寫者;查詢內者一併不收.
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
- **規則(客戶端)**:`auth` 回呼取得權杖之結果(成功或失敗)後,該次傳輸之 engine 不在 `open` 者(已關閉,或已由重連之新傳輸取代)不使用其結果:不送握手、不關閉客戶端.`error('getToken failed')` 由核心於 `getAuthorization()` 內發出;會期關閉後或已由較新之一次取代後才失敗者,核心(1.0.16 起)不發 `error`,只發 trace `token-late`(回饋 #17).
- **期限由轉接層計(不移入核心)**:核心不提供帶期限之 `ss.checkConn`.只有本套件於建立會期之前自行驗證;且上列之收尾(`settle` 恰一次、傳輸先結束、重複握手、立即關閉傳輸、`stop()` 清除計時器)皆作用於 socket.io 之傳輸,移入後仍須全部保留,程式不會變少(回饋 #19;核心 README〈轉接層之責任界線〉已載明由轉接層計時).
- **盤點**:`git grep -n "setTimeout(\|shakeTimers\|shaking\|settle(" -- src/WConversiServer.mjs`(`setTimeout(` 1 處:握手期限);`git grep -n "stale()" -- src/WConversiClient.mjs`(2 處:成功、失敗).
- **測試**:`test/api-handshake.test.mjs`.

## T14 連不上之通報(單一擁有者:`src/WConversiClient.mjs` 之 `connectFail`;判定在核心 R-CR-26)

- **規則**:每次建立傳輸失敗呼叫一次 `cs.onConnectFail({ status, retry, getDetail })`;次數、期間、只通知一次由核心負責,轉接層不自行計次、不自行發 `error('can not connect')`.
  - 通報之站點 2 處:`connect_error`(`'permission denied'` 除外)、`disconnect` 而該次傳輸未通過握手(`passed`,取自 `cs.onHello` 之回傳;先 `cs.onDisconnect` 再通報).伺服器主動斷線(`'io server disconnect'`)為永久關閉,不通報.
  - 同一次傳輸只通報一次:engine 已開啟後才出錯者,socket.io-client 先後發 `connect_error` 與 `disconnect`,以 `reported` 去除重複;engine 未開啟即失敗者沒有 `disconnect`,故 `reported` 只於 engine 已開啟(`opened`)時保留.
  - `retry` 由 `willRetry()` 判:會自動重連(`willReconnect()`)且本輪次數(`reconnect_attempt` 之引數)未達 `reconnectionAttempts()`;不會者只有觀察事件,其後由 `finish('disconnected', true)` 通知.socket.io 以傳輸開啟為重連成功,故次數於傳輸開啟後重新起算,與握手是否通過無關.
  - `status` 由 `statusOf` 取:輪詢為錯誤之 `description`(數值),WebSocket 為 `ws` 之錯誤訊息 `Unexpected server response: N`;取不到者不給.
  - 傳輸之錯誤物件掛有整個請求(含標頭),不得交給診斷:`detailOf` 只取各處之訊息文字.
- **盤點**:`git grep -n "connectFail(\|onConnectFail\|reported\|willRetry(" -- src/WConversiClient.mjs`.
- **測試**:`test/api-connect-fail.test.mjs`(兩種傳輸 × 未啟動、401、503、不回應;握手前中斷;重啟後恢復;次數用盡;`reconnection:false`;有確定原因者不發;監聽者內同步 `close()`).

## T15 同時連線數上限(單一擁有者:`src/WConversiServer.mjs` 之 `allowRequest`;判定在核心 R-CR-27)

- **規則**:以 engine.io 之 `allowRequest` 判定,不用 `io.use`(其時傳輸已建立).engine.io 只於不帶連線 id 之請求呼叫它,故長輪詢之後續請求與升級不另計、不被拒.
  - 計數為 `io.engine.clientsCount` 加 `admitted.size`:engine.io 於獲准後以非同步取得連線 id 才計入前者,其間之名額由 `admitted`(請求之集合)計;建立完成(`io.engine` 之 `connection`)即自集合移除,獲准後未能建立者(協定版本不支援、升級標頭不合)沒有共通之事件,以 `setImmediate` 保底移除(建立必於其前完成).
  - 停止中者照舊放行,由 `io.use` 與 `connection` 處置.
  - 拒絕之狀態碼由 engine.io 決定(輪詢 403,WebSocket 400),用戶端不得當成永久失敗.
- **盤點**:`git grep -n "allowRequest\|admitConn\|admitted\|clientsCount" -- src`.
- **測試**:`test/api-max-conns.test.mjs`(上限 1 與 2 之進出、只連線不握手者占滿、同時到達者不超收、獲准後未建立者釋放名額、輪詢升級不重複計、名額釋出後自動連上、通知之次數).
