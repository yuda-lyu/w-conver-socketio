# 累積經驗

本檔為執行工作時特有之累積經驗,留給後續之嘗試、執行與判斷,由agent自行編列、擴充與維護.過長時抽出舊者為`experience_<年月日>.md`,並於本檔註明何時抽出.

## 2026-12-08 協定 2 實作

- **engine.io 輪詢之 30 秒計時器**:伺服器主動關閉一個輪詢傳輸之客戶端、且當下沒有待回應之 GET 時,engine.io `polling.js` 之 `doClose` 設一個 30 秒之 `closeTimeout`(不可設定).觸發者包括 socket.io `Client.ondecoded` 收到已移除 namespace 之封包而關閉連線——兩端之 DISCONNECT 封包交錯即會發生.`Server.close()` 走 `socket.close(true)`(discard)不留計時器.處置:`stop()` 最後一律 `io.engine.close()`;測試收尾先等伺服器之 `connChange` 歸零再 `stop()`.殘留計時器以 `async_hooks` 記建立處(`Error.stackTraceLimit` 調大)才找得到.
- **stop 之 disconnect 封包會遺失**:用 `io.disconnectSockets(true)` 後立即關閉時,DISCONNECT 封包排在大型推送之後而送不出,用戶端看到 `transport close` 而重連到已停之伺服器.改為 `disconnectSockets(false)`＋等各連線關閉(上限 2 秒)＋`engine.close()`.
- **拒收後之連鎖違規**:送端以視窗送出多片,伺服器拒收首片(如 `too many pending`)後,已在途之後續片原被當成「新 id 之 seq 非 0」而各計一次違規,3 次即斷線——超量拒收本應不計違規.Core 以每連線之「已拒收 id」表處置(後續最多 16 片回同碼、不計違規).此缺陷只在「多則多片同時送出＋小 `maxPendingPerConn`」時出現,單則測試測不到.
- **obj2u8arr 之大小非線性**:其標頭含長度字串,位數跨界時總位元組數跳動;測試要「恰在 `maxMessageBytes`±1」時以迭代逼近求輸入長度,不以公式反推.
- **pm.reject 之遮罩**:以 `'Bearer '`(token 為空)整串當秘密遮罩時,所有含 `Bearer ` 之字樣都被遮;只把空白後之 token 部分(長度 ≥ 4)列為秘密.
- **socket.io-client 之保留事件**:`connect_error` 為保留名,伺服器端 `emit` 即拋錯;偽造事件之測試不可用它.伺服器送 `io server disconnect` 後,Manager 會自行關閉 engine,不再重連.
- **eslint 8.37 需 `--ext .mjs`**:未加時目錄參數下之 `.mjs` 不被檢查而顯示 0 錯誤.
- **測試同步**:等事件(`waitEvent`)、等 `onTrace`(`createTraceBox().wait`)、等 `connChange`(`waitConns`);不以固定毫秒等待.需要「讓某計時器先到期」之案(閒置逾時)以設定值造出時間差(刺激),仍以事件判定結果.

## 2026-12-08 修正輪(外審 B、C 之指認)

- **engine.io 之 `'packet'` 早於型別分派**:engine.io 之 `Socket.onPacket`(伺服端)與 engine.io-client 之 `_onPacket` 先 `emit('packet')` 再 `switch (packet.type)` 分派;守門只呼叫 `close()` 不足以阻止**同一批**已解出之封包被分派.守門於監聽內把 `packet.type` 改為非 engine.io 型別(`'wcv-dropped'`),`switch` 即無對應分支而丟棄;同一連線首個不合包之後之全部包亦同改.
- **ack 回呼之閉包持有訊息位元組**:socket.io 之 ack 回呼在對端未回 ack 時由傳輸層持有至斷線;回呼閉包若引用切片陣列,逾時/取消後之訊息位元組仍不可回收.送端結束時把切片參照設為 `null`;測試以 `v8.setFlagsFromString('--expose-gc')`＋`vm.runInNewContext('gc')`＋`WeakRef` 驗證(gc 三次、其間 `setImmediate`).
- **eventemitter3 之 `once` 與 `this`**:wsemi `evem` 即 eventemitter3;`listeners(name)` 只回函數(失去 `once` 與 context),自行逐一呼叫時 `once` 監聽者不被移除、`this` 錯.改讀 `ee._events[prefix+name]`(物件或陣列,元素 `{fn, context, once}`;`EventEmitter.prefixed` 決定前綴),`once` 者以 `removeListener(name, fn, undefined, true)` 只移除 once 版本後再呼叫(當時之 `src/listeners.mjs`;2026-12-15 起該檔已移除,派發改由 `w-conver-core` 經 wsemi `evEmit` 負責,見下節).
- **getOptReader 之拋錯狀態**:getter 拋錯時 `rd.read` 回 `undefined`、`rd.status` 回 `'unreadable'`;判斷順序若先判 `v === undefined` 即把「給了而無效」當成未給.讀 `unreadable` 一律先判.
- **片數上限與對端片長**:收端若以自己之 `chunkBytes` 算片數上限,片長較小之對端(如用戶端 16KiB、伺服器 64KiB 而 `maxMessageBytes`＝64KiB)之合法訊息被判 `message too large`;片數上限改以協定最小片長 16384 計.
- **先紅後綠之取證與 afterEach 守門**:同檔一案之 afterEach(殘留計時器)失敗,mocha 即中止該檔其餘案;紅證據須以 `--grep`(或 `--invert`)逐案取.修正已先寫入者,以鏡像(複製 src/test 至暫存夾、逐項還原一處修正)跑單案取紅,不改工作樹.
- **機械變異(mutcheck)之時間成本**:api 測試之變異常使某案懸置(伺服器不關、ack 不回),每案要等 `--test-timeout` 且 mocha 收尾亦可能卡住,單一變異即逾工具之時限(實測 120 秒)而記為 timeout.處置:對被變異之模組先寫純單元測試(Core、`checkPacket`、`listeners`),以 `--test-files` 把單元檔列在最前並加 `--bail`(序列執行、首紅即停),多數變異於數秒內判殺;只有真正存活者才付全套之時間.`wsemi` 之 `obj2u8arr`、`u8arr2obj` 不拋錯(錯誤以 `state:'error'` 回傳、亂碼解為 `{}`),Core 包住它們之 `catch` 不可達,其變異為等價.
- **mutcheck 之 `--test-files` 須涵蓋被變異之全部功能**:伺服器與用戶端之抽樣變異以 9 個 `api-` 檔跑,漏選 `api-cors`,`parseCors` 之 2 項變異看似存活,重跑納入即判殺.選檔前先以 Grep 列出測試目錄中觸及各被變異檔之功能(如 `corsOrigins`、進度、診斷標籤)者,不憑檔名挑.
- **自建 Hapi 之 `stop` 失敗之造法**:`Object.getPrototypeOf(Hapi.server({ port: 0 })).stop` 暫換為拋錯之函數(記下 `this`),測後還原並以原 `stop` 關閉該實例釋放埠;同一模組實例,故套件內部建立之伺服器亦受影響.用於驗「stop 恆 resolve、失敗發 `error('stop failed')`」.
- **進度回呼「依 ack 計」之鑑別**:片數 ≤ 100 時 `floor(已確認/總數×100)` 逐片相異,「丟棄相同值」之寫法測不出;須以片數 > 100 之訊息驗「每片各回報一次、prog 可重複」.
- **obj2u8arr 之陣列內 Uint8Array**:實測(wsemi 1.9.107)陣列元素之 `Uint8Array` 亦原樣還原;先前「不還原」之記載為未實測之推論,已更正(README、Core 註解、回饋檔).

## 2026-12-08 收尾修正輪(落定碼、serverHapi、重連權杖)

- **建置入口不可有具名匯出**:`src/W*.mjs` 各為 rollup 之一個入口;`export { parseOpt }` 加 `export default` 使 UMD 之 `module.exports` 變成 `{ default, parseOpt }`,`require` 與瀏覽器全域值皆非建構子.測試以 `src/` 引用而全綠,只有實際建置才看得到(rollup 只印警告).改動入口之匯出後,以 `toolg/gDistRollup.mjs` 同一組選項建置到暫存夾並 `require` 驗型別(不動 `dist/`).
- **毀 TCP 模擬傳輸中斷之前提**:用戶端剛 `connOpen` 時仍在輪詢傳輸(websocket 升級中),此時毀掉伺服器端之 TCP,用戶端可能數秒內完全不察覺(實測 3 秒無 `connClose`).要確定性地造傳輸中斷,用 `ioSettings: { transports: ['websocket'] }`;或先完成一次往返(收到 `ack`)再毀(實測 40/40 偵測到).
- **`connReconnect` 早於新握手**:Manager 之 `reconnect` 於傳輸重開即發,其後才呼叫 `auth`(取權杖)送 CONNECT;要斷言重連之握手內容,等下一個 `connOpen`.
- **`disconnect(true)` 之測試用 websocket**:伺服器以 `socket.disconnect(true)` 收場而用戶端仍在輪詢時,engine.io 留下 30 秒之 `closeTimeout`,收尾之殘留計時器守門偶發轉紅.
- **否定 ack 與斷線同批到達**:同一批到達時 socket.io 同步依序處理,`sendChunks` 之拒收碼經 Promise 非同步落定,斷線處理先落定該呼叫;測試不可斷言此時之代碼為 `ack` 之代碼.

## 2026-12-15 改用共用核心 w-conver-core(轉接層化)

- **轉接層之界線**:傳輸只做「事件 → 核心入口」與「核心之 `conn` 函數 → 傳輸」兩個方向(規則帳本 T1、T2);其餘(分片、組裝、預算、握手政策、落定碼、監聽者隔離、診斷遮罩)一律不在轉接層寫第二份.opt 先交 `readSessionOpt(rd, side)`,再以同一個讀取器讀傳輸專屬之鍵,每鍵只讀一次.
- **engine.io 關閉與核心 `onClose` 之順序**:websocket 之 `engine.close(true)` 同步關閉並使核心 `onClose` 先於其後之 `onViolation` 觸發,核心即不再計數.封包守門須先 `link.force = true`、連呼 `onViolation()` 至 `MAX_VIOLATIONS`,最後才關閉 engine;反過來寫則違規計數永遠到不了 3、`error('protocol error')` 不發.
- **核心不收「對端之 hello」之 socket.io 對應**:socket.io 無獨立之客戶端 hello,而核心依對端 hello 之 `chunkBytes` 決定外送片長;不補則伺服端以自己之片長(預設 512KiB)外送,用戶端若設較小之 `chunkBytes`,以自己之上限驗收即拒收(`protocol error`).轉接層於握手 `auth` 另帶 `chunkBytes`(伺服端轉成 `conn.peerChunkBytes`),新對新、新伺服端對舊用戶端皆正常;舊伺服端(1.0.101)讀 `auth.authorization` 以外之鍵皆忽略,故新用戶端 + 較小 `chunkBytes` + 舊伺服端仍不通(核心之接收上限與外送片長未分離,轉接層無法補,已列入回饋).
- **重連時序**:socket.io Manager 之 `reconnect` 於傳輸重開即發,早於伺服端之 `connection` 處理;測試不可於 `connReconnect` 當下斷言伺服端連線數,改等伺服端之第二次 `connChange`(以 promise 先掛好).
- **握手被拒後 socket 已銷毀**:`connect_error('permission denied')` 之後該 socket 不再能重連;轉接層須主動 `onDenied()` 並停傳輸,而不是等 `reconnect_failed`.以 `verifyConn` 之呼叫次數驗「不再重試」,觀察窗 800 ms 內只有一次 `apiType:'connect'`.
- **舊行為之細節以探測對拍,不憑推論;對拍出之差異另判是否該保留舊行為**:`reconnection:false` 下傳輸於會期中斷時,舊版不發 `error`、其後之呼叫只受自身逾時約束(`timeout:0` 則永不落定);轉接層初版加 `finish('disconnected', true)`,為與舊版一致而移除,複審時裁定舊行為本身是缺陷而加回(README〈Breaking changes〉#17).每個「看似合理之收尾」先以舊版同一腳本對拍,列出各呼叫之落定值與 `error` 次數,差異逐項寫明取捨,不以「與舊版相同」為唯一判準.
- **依賴之缺口以條件略過之案待命,補齊後須移除略過**:核心 1.0.1 之診斷未帶細節,3 案 api-diag 曾以 `this.skip()` 待命;核心 1.0.2 補齊後移除略過而為完整斷言.不以測試或轉接層補第二份診斷邏輯.
- **api 斷言之改寫須逐案寫依據**:本輪改斷言者皆為〈允許之行為改變〉(connClose 詞彙之改動屬「詞彙以 `ERR_CODES` 為準」之延伸)或經主控裁定者(README〈Breaking changes〉#8、#10、#17);不在清單內之紅燈先查轉接層(例:`connReconnect` 競態、握手 `auth` 缺 `chunkBytes`),不改測試.
- **mutcheck 之範圍**:本輪 `src/` 全數改動行(1033 行)皆在變異範圍;api 測試之懸置問題同上節,先寫單元(`unit-guard`)與 `api-wiring` 針對轉接層入口,再以 `--bail` 跑.
- **`stop()` 之同步閘門不可交給核心**:`wo.stop` 之 `ss.stopSessions()` 於微工作內才生效,同一同步堆疊內之 `stop(); pushAll()` 仍會送出;轉接層須自留 `stopping` 旗標於 `pushAll`/`pushTo` 先 reject `'disconnected'`(改前 `stop()` 返回時即不再送).用「同一同步堆疊」之案釘住(`api-wiring` 其餘入口).
- **終態先於通知**:用戶端收 `'io server disconnect'` 時須先設 `ended`、`serverClosed` 再呼叫 `cs.onDisconnect`(監聽者可能於通知期間同步 `close()`,否則 `wo.close` 以 `'disconnected'` 改寫終態).
- **測「伺服器消失」與「伺服器主動斷線」要分清**:測試夾具之 `rawSrv.close()` 用 `io.disconnectSockets(true)`,對端見 `'io server disconnect'`(伺服器主動斷線);要模擬伺服器整個不見(使 `reconnect_failed` 觸發)用 `rs.io.httpServer.close(); rs.io.engine.close()`.
- **外審指出之「可存活改法」以接線案逐項釘住**:五項轉接層接線(`reconnect_failed` 之監聽、核心永久關閉後用戶端停止傳輸、`wcv:err` 之 `code` 判定、伺服端 `query`/`headers` 取自握手、`pathPolling` 實際生效)原先無案,mutcheck 前先補;修前紅以暫時還原 src 驗,事後以 `cmp` 對 `tmp/<案>/pre/*.final.mjs` 回驗 src 已復原.
- **核心之同步 `onTrace` 重入**:核心 1.0.1 於 `startSend` 內同步發 `send-chunk` trace 而外送計數在其後才登記,監聽者於該事件內再 `pushTo` 可繞過外送上限;以重現腳本回饋核心,1.0.2 改為先登記再送.轉接層不自寫計數補丁.
- **「拒絕」之碼變為永久關閉後,須重查全部發它之處**:握手被拒由「重試」改為「永久關閉」後,伺服器停止期間沿用同一個 `'permission denied'` 拒絕握手中之連線,用戶端即永久斷線而等不到重啟;以「停止期間才落定之 `verifyConn`(通過、不通過各一)＋同埠重啟後排隊之呼叫送達」釘住.原有之「伺服器停止」案於停止完成後才放行驗證,測不到此競態.
- **測試收尾之等待條件**:案內已 `stop()` 之伺服器不再發 `connChange`,收尾等「連線數歸零」必等滿上限(每案 5 秒);改以 `stop` trace 判斷略過.
- **核心收緊驗證後,測試自造之片段須合新規則**:核心 1.0.2 起多片訊息之非末片須達 16384 位元組,以 3 位元組佔住組裝之案(`partial expired`、`too many pending`、斷線後續接)改為完整片長;否則收到 `'protocol error'`,測的已不是原本之性質.續接之案兩片皆須為完整片長,第二片之拒收才證明是因不可續接.
- **mutcheck 之結果判讀(2026-12-15,抽樣 60/325,killed 43、存活 17)**:轉接層之存活項只有兩類——①真缺口(2 項:傳輸專屬鍵之 debug 警告全文只釘了函數鍵,未釘 `url`/`pathPolling`/`ioSettings`/`host` 之預設描述;`finish(code, false)` 不得重發核心已發之 `error`,原斷言只用 `includes`,改為 `deepStrictEqual` 恰一次);②等價之防禦性程式(15 項:核心入口已明載「已永久關閉者無作用」故第 4 次 `onViolation` 無影響;核心 `onDisconnect` 對 `reason`/`code` 自行正規化;`socket.io-parser` 之 CONNECT 載荷必為物件;`socket.connected`/`ioc.connected` 於核心送出時必為真;`ioc` 初值已為 null 等).等價者以核心契約之條號推演為主,另以 `--custom` 之哨兵(計該分支被選定測試走到之次數)與成對移除補證.
- **`--bail` 使 mutcheck 變成循序執行**:存活項每項約 190 秒(基準全套 `--no-parallel`),存活多時整輪可逾 80 分鐘;排程時預留,或先以 `--dry` 估變異數再定 `--max`.測試鎖與變異期間不得改 `src/` 與選定測試檔,補案寫在變異結束後,再以 `--rerun <舊輸出夾> --ids <id>` 只重跑存活者.

## 2027-01-02 連不上之通報與連線數上限

- **同一次連線失敗,socket.io-client 可能先後發兩個事件**:engine 尚未開啟即失敗者只有 `connect_error`;engine 已開啟後才出錯者(如握手前斷線)先 `connect_error` 再 `disconnect`.以「engine 是否已開啟」決定去重旗標保留到何時,不能一律於 `connect_error` 後清除.
- **socket.io 以傳輸開啟為重連成功**:`reconnect_attempt` 之次數與 `reconnectionAttempts` 皆於傳輸開啟後重新起算,故「接受連線而不握手」之對端會使次數永不用盡;本套件之失敗次數改由核心自第一次失敗計至握手通過.
- **狀態碼之出處依傳輸而異**:輪詢在錯誤之 `description`(數值),WebSocket 在 `description.message` 之文字內.輪詢連線關閉後才送達之請求會得 400,故握手前中斷者之狀態碼可能是 400,測試不釘住該情形之值.
- **傳輸之錯誤物件不可直接交給診斷**:`context` 掛有整個請求物件(含標頭),遮罩函數只處理文字;故只取訊息文字.
- **連線數上限用 `allowRequest`,且須自行計「已獲准而未建立」者**:`clientsCount` 於 engine.io 非同步取得連線 id 之後才增加,同時到達之多個請求會都看到舊值而超收.獲准後未能建立之請求沒有共通之事件,以 `setImmediate` 保底釋放;漏掉釋放者,名額會逐次減少而不報錯,須有「獲准後未建立」之案.
- **停止期間仍收新連線**:`stop()` 之排乾期(至多 2 秒)內傳輸照常建立,測試以停止伺服器造連不上時,失敗次數不固定.排乾只等停止當下已有之連線,最後一條離開後即關閉監聽;測試內後來才連上者須先離開,與既有者同時離開會得 `fetch failed`.
- **「已獲准而未建立」之窗口,以一條 TCP 一次送出多個請求重現**:各走各的連線之並發請求,兩個請求之間微任務已執行完,engine.io 之計數早已更新,拿掉自行之計數後「同時湧入」之案仍全綠;Node 之 http 解析器於同一次讀取內逐一受理管線化之請求,才看得到該窗口.
- **`reconnectionAttempts` 為 0 時 socket.io-client 視為無上限**(`0 || Infinity`),測「只重試一次」用 1.

## 2026-12-30 握手期限、遲到之權杖與嚴格鍵

- **已驗證模式掛入核心者,握手期限歸轉接層**:核心只對未驗證之連線起 `hello-timeout`;在 `io.use` 內驗證後才 `attach(conn, { verified: true })` 者,`verifyConn` 遲不落定時只剩 socket.io 自有之 45 秒期限,且無任何通知.盤查同類時搜 `verified: true`,逐處問「驗證本身由誰計時」.
- **`auth` 回呼屬於哪一次傳輸,以 `ioc.io.engine` 判定**:Manager 每次重連換新之 engine 物件,輪詢升級為 WebSocket 者不換;舊 engine 結束後 `readyState` 不再是 `'open'`.於回呼開始時記下當時之 engine,結果出來時看它是否仍為 `'open'`,即同時涵蓋「已 `close()`」與「已由新傳輸取代」,不必另設世代編號.
- **網址之檢查者與連線者須為同一個主機**:socket.io-client 自行解析網址,其輪詢與 WebSocket 於 Node.js 又各用一份解析,對含特殊字元、過長或查詢參數含方括號之網址,三者所得之主機可能不同.只作檢查而把原字串交出去不夠,須以解析後之主機重新組出.驗法:換掉 `net.Socket.prototype.connect` 而記錄實際之主機與埠,不真的連出.
- **「無效取預設」用在連線目標與監聽位址會靜默連錯或聽錯地方**:值常來自環境變數,空字串即改用預設之位址.此類鍵改為嚴格鍵;其餘之鍵仍取預設.
- **樣本只能差一處**:驗「缺某欄位即拒收」之替身若同時缺另一欄,拿掉該欄之檢查仍全綠.先備一個會通過之完整替身,每案只拿掉一欄.
- **修前版之紅,逐案單獨跑才看得全**:一案之 `afterEach` 失敗即中止該檔其餘案;逐案以 `--fgrep` 跑時,另須確認比對到之案數大於 0,且逐案之時限大於該檔自訂之 `this.timeout`,否則「綠」與「無報告」都不可採信.
- **「整份改前」與「只改回一處」之紅綠可以不同**:`corsOrigins` 為只含空白之字串,改前即等同停用(無標頭、無 `error`),故該案於整份修前版為綠;只改回字串之判定而保留陣列元素之判定,則轉紅.兩種結果都要看,才知道該項改變對使用端是否可見.
- **登記表之清除漏掉時,任何可見行為都不變**:握手落定後不把計時器自集合移除,連線、通知與停止皆照常,只是每次握手多留一個物件.此類以計次釘住:記錄以特定時限建立之計時器與對它呼叫 `clearTimeout` 之次數,斷言落定時一次、`stop()` 之後仍為一次.
- **變異檢查分段跑時,所選測試檔須含該段之既有案**:握手段漏選 `api-edge`,使三項被列為存活,補選後一項轉為被殺,兩項為等價.分段前先以錯誤字串搜 `test/`,列出已釘住該行為之檔.
