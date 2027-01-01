import SocketIOClient from 'socket.io-client'
import Evem from 'wsemi/src/evem.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import getDiag from 'wsemi/src/getDiag.mjs'
import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import chkValue from 'wsemi/src/chkValue.mjs'
import getErrorMessage from 'wsemi/src/getErrorMessage.mjs'
import { SESSION_OPT_KEYS, readSessionOpt, createClientSession } from 'w-conver-core/src/WConvercr.mjs'
import { MAX_VIOLATIONS, attachPacketGuard } from './packetGuard.mjs'
import { URL_DESC, readUrl } from './readUrl.mjs'


//本檔為socket.io轉接層: 只負責傳輸(socket.io-client之建立、握手時取權杖、重連、封包守門、關閉), 協定與會期(封套、分片、握手、呼叫、取消、逾時、資源上限、
//違規處置、監聽者隔離、診斷遮罩)一律由w-conver-core之createClientSession負責; 規則帳本見sgud/rule/rulebook.md〈核心與傳輸之界線〉


//TAG, 警告與診斷之前綴
let TAG = 'w-conver-socketio client'


//KNOWN, 本端宣告之全部鍵(會期共用鍵取自核心, 含已移除之鍵); opt.debug為true時對其餘自有鍵警告
let KNOWN = [
    ...SESSION_OPT_KEYS.client,
    'url', 'pathPolling', 'ioSettings',
]


//IO_KEYS, ioSettings 之白名單(其餘由本套件管理或不支援, 給了忽略並警告)
let IO_KEYS = ['transports', 'reconnection', 'reconnectionAttempts', 'reconnectionDelay', 'reconnectionDelayMax', 'randomizationFactor', 'timeout', 'extraHeaders', 'withCredentials']
let IO_TIMER_KEYS = ['timeout', 'reconnectionDelay', 'reconnectionDelayMax']
let TIMER_MAX = 2147483647


//readKey, 讀取一個鍵; 讀取拋錯或非物件者為undefined
function readKey(v, k) {
    try {
        return v[k]
    }
    catch (err) {
        return undefined
    }
}


//RE_STATUS, ws套件對升級請求得非101者之錯誤訊息(其狀態碼只在此文字內; 瀏覽器之WebSocket不提供)
let RE_STATUS = /^Unexpected server response: (\d{3})$/


//statusOf, 自傳輸之錯誤取HTTP狀態碼: 輪詢之description即為狀態碼(無回應為0), WebSocket之description為錯誤事件; 取不到者為undefined(範圍由核心檢查)
function statusOf(err) {
    let d = readKey(err, 'description')
    if (typeof d === 'number') {
        return d
    }
    let m = RE_STATUS.exec(getErrorMessage(readKey(d, 'message')))
    return m === null ? undefined : Number(m[1])
}


//detailOf, 原錯誤之文字(只供診斷之遮罩細節): 傳輸之錯誤物件另掛整個請求物件(含標頭), 故只取各處之訊息而不交出物件
function detailOf(err) {
    let list = [err, readKey(readKey(err, 'description'), 'message'), readKey(readKey(err, 'context'), 'statusText')]
    return list.map((v) => getErrorMessage(v)).filter(isestr).join(': ')
}


/**
 * 解析客戶端之opt(供WConversiClient與測試使用; 不改寫opt)
 *
 * 同一個讀取器先交w-conver-core之readSessionOpt(會期共用鍵), 再讀傳輸專屬之鍵(url、pathPolling、ioSettings), 每鍵只讀一次.
 * 同步throw只限(訊息不含值): 已移除之鍵(strSplitLength、token)給了值; opt給了而非一般物件(陣列、數字等, 讀嚴格鍵url時); url給了而無效(連線目標不得改為預設). undefined與null為未給, 讀取拋錯者視為給了而無效.
 * 其餘鍵給了而無效時取預設(opt.debug為true時警告, 不含值).
 *
 * @memberof WConversiClient
 * @param {Object} [opt] 輸入設定物件
 * @returns {Object} 回傳解析結果
 */
function parseOpt(opt) {
    let rd = getOptReader(TAG, opt, { known: KNOWN })

    //會期共用鍵(含已移除之鍵strSplitLength、token與getToken、tokenType、timeout)
    let po = readSessionOpt(rd, 'client')

    //傳輸專屬鍵; url為連線目標: 給了而無效者不得改連預設之位址
    let url = readUrl(rd.strict('url', 'http://localhost:8080', (v) => readUrl(v) !== null, URL_DESC))
    let pathPolling = rd('pathPolling', '/socket.io', (v) => typeof v === 'string' && v.length > 1 && v.charAt(0) === '/', 'a string starting with /', `'/socket.io'`)

    //ioSettings: 一般物件, 只取白名單鍵並複製
    let ioSettings = {}
    let ios = rd('ioSettings', null, isPlainObj, 'a plain object', '{}')
    if (ios !== null) {
        let keys = []
        try {
            keys = Object.keys(ios)
        }
        catch (err) {}
        for (let k of keys) {
            if (IO_KEYS.indexOf(k) >= 0) {
                try {
                    let v = ios[k]
                    if (v === undefined || v === null) {
                        continue //未給: 取socket.io-client之預設, 不警告
                    }
                    //計時類之值須為計時器可表示之毫秒數(超過2147483647之setTimeout會被改為1ms)
                    if (IO_TIMER_KEYS.indexOf(k) >= 0 && !chkValue(v, 'N3', k, { use: 'timer' }).ok) {
                        rd.warn('ioSettings', `${k} as milliseconds from 0 to ${TIMER_MAX}`, 'ignored')
                        continue
                    }
                    ioSettings[k] = Array.isArray(v) ? [...v] : (isPlainObj(v) ? { ...v } : v)
                }
                catch (err) {
                    rd.warn('ioSettings', `a readable ${k}`, 'ignored')
                }
            }
            else {
                rd.warn('ioSettings', `an object of keys ${IO_KEYS.join(', ')}`, '')
            }
        }
    }

    return {
        ...po,
        url,
        pathPolling,
        ioSettings,
    }
}


/**
 * 建立SocketIO使用者(Node.js與Browser)端物件(協定版本2; 與1.x不互通)
 *
 * 身分: 每次(重)連線之握手與每則請求(execute、push)前呼叫opt.getToken, 以`${tokenType} ${token}`為authorization送出; 由伺服器之verifyConn判定(見WConversiServer).
 * 身分驗證責任: 本套件不驗證token, 只於各關卡呼叫使用方注入之函數; 驗證由伺服器端使用方完整負責(見WConversiServer).
 * 握手被伺服器拒絕(permission denied)後本物件永久關閉且不再自動重試, 換權杖後須另建用戶端.
 *
 * Node.js請以src版引用(import WConversiClient from 'w-conver-socketio/src/WConversiClient.mjs'); dist之w-conversi-client.umd.js為瀏覽器版.
 * 協定與會期(分片與組裝、握手、呼叫、取消、逾時、資源上限、監聽者隔離、診斷遮罩)由w-conver-core提供, 本類別只管理傳輸(socket.io-client、握手時取權杖、重連、封包守門).
 *
 * 斷線: 傳輸中斷時已送出任一片之execute、push reject'disconnected'(不於重連後補送), 尚在等候握手(伺服器hello)之呼叫跨重連保留至其自身逾時、signal或永久關閉.
 * 伺服器主動斷線(stop、協定違規)時發error('disconnected by server')、不再自動重連, 在途、排隊與其後之呼叫皆reject'disconnected by server'.
 *
 * 連不上: 每一次建立連線失敗(伺服器未啟動、逾時、回應非成功之狀態碼、握手完成前中斷)發觀察事件'connect-failed'({ attempt, status }); 每一段連不上之期間只發一次error('can not connect'), 握手通過後才重新計. 其後仍依設定自動重連, 等候中之呼叫不因此落定.
 *
 * @class
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {String} [opt.url='http://localhost:8080'] 輸入伺服器網址，須為〔協定://主機:埠〕之形式，協定為http、https、ws或wss，其後只可接/、查詢參數與#(反向代理之子路徑用opt.pathPolling)；於瀏覽器另收以/或//開頭而以頁面之協定與主機補全者；頭尾空白先去除，帳號與密碼不使用；給了而無效時同步拋錯invalid opt.url: must be an http, https, ws or wss URL without a path，不改連預設網址
 * @param {String} [opt.pathPolling='/socket.io'] 輸入socket.io之路徑(以/開頭)
 * @param {Function} [opt.getToken=()=>''] 輸入取得token之函數(sync或async)，拋錯或reject時該次呼叫reject'getToken failed'並發error
 * @param {String} [opt.tokenType='Bearer'] 輸入token類型字串，空字串或只含空白者視為未給
 * @param {Object} [opt.ioSettings={}] 輸入socket.io-client設定，只取transports、reconnection、reconnectionAttempts、reconnectionDelay、reconnectionDelayMax、randomizationFactor、timeout、extraHeaders(於Node以輪詢連線時，伺服器若把請求轉址至另一來源，這些標頭會一併送去，憑證請以opt.getToken給，不放標頭)、withCredentials(複製後交出)；auth、parser、path、forceNew、autoConnect由本套件管理，給了忽略；各鍵之值為undefined或null者視為未給；reconnection為false者於傳輸中斷即永久關閉(發error('disconnected')，其後之呼叫reject'disconnected'，須另建用戶端)
 * @param {Integer} [opt.chunkBytes=524288] 輸入每片位元組數(16384～1048576)，與伺服器取較小者
 * @param {Integer} [opt.maxMessageBytes=104857600] 輸入接收之單一訊息位元組上限
 * @param {Integer} [opt.maxPendingPerConn=16] 輸入接收中訊息數上限
 * @param {Integer} [opt.maxPendingBytesPerConn] 輸入接收中位元組上限，預設maxMessageBytes
 * @param {Integer} [opt.window=4] 輸入送出時同時未ack之片數上限(1～16)
 * @param {Integer} [opt.ackTimeoutMs=30000] 輸入每片ack逾時毫秒數(≥1000)；連線後此時間內未收到伺服器之hello(如連到1.x伺服器)即發error('protocol version mismatch')並關閉
 * @param {Integer} [opt.partialTtlMs=60000] 輸入未組完訊息之存活毫秒數(≥1000)
 * @param {Integer} [opt.timeout=300000] 輸入execute與push之閒置逾時毫秒數(收到ack或回覆片段即重新計時)，0為不限
 * @param {Function} [opt.onTrace] 輸入觀察回調(e)=>{}，type為'send-chunk'、'ack'、'ack-timeout'、'execute-timeout'、'partial-expired'、'protocol-violation'、'over-budget'、'hello-timeout'、'token-late'(較舊之取權杖於其後才失敗，已不影響現行之會期)、'connect-failed'({ attempt, status }：本段連不上期間之第幾次失敗與HTTP狀態碼，取不到狀態碼者無status)，不含資料值
 * @param {Function} [opt.funLog] 輸入診斷輸出函數(label, safe, detail)=>{}(wsemi getDiag)
 * @param {Boolean} [opt.logDetail=false] 輸入console是否輸出遮罩後之細節
 * @param {Boolean} [opt.debug=false] 輸入opt無效時是否警告(不含值)
 * @returns {Object} 回傳通訊物件wo(evem)，具execute()、push()、close()，事件connOpen(握手完成、可呼叫時)、connClose、connReconnect、serverPush、error
 * @example
 *
 * import WConversiClient from 'w-conver-socketio/src/WConversiClient.mjs'
 *
 * let wo = new WConversiClient({
 *     url: 'http://localhost:8080',
 *     getToken: () => 'my-token',
 * })
 *
 * wo.on('connOpen', function() {
 *     wo.execute('add', { p1: 1, p2: 2 }, function({ prog, p, m }) {
 *         console.log('progress', m, prog)
 *     })
 *         .then((r) => {
 *             console.log('add', r) //3
 *         })
 *         .catch((err) => {
 *             console.log('failed', err) //固定詞彙, 或伺服器pm.reject之值
 *         })
 * })
 * wo.on('serverPush', function(data, ctx) {
 *     console.log('serverPush', ctx.mode, data)
 * })
 * wo.on('error', function(msg) {
 *     console.log('error', msg)
 * })
 *
 */
function WConversiClient(opt) {

    //po, 先於任何副作用
    let po = parseOpt(opt)

    //wo
    let wo = new Evem()

    //diag, 與核心共用(轉接層自身之診斷與核心之診斷走同一個輸出; 權杖之遮罩由核心於其細節加註)
    let diag = getDiag({ logDetail: po.logDetail, funLog: po.funLog }, { safeKeys: ['apiType', 'code', 'count'] })

    //cs, 會期層(協定、握手、呼叫、取消、逾時、違規處置、監聽者隔離)
    let cs = createClientSession({ po, wo, diag })

    //emitError, 轉接層自身之error事件(固定詞彙)
    function emitError(msg) {
        diag(msg, undefined, undefined, 'error')
        cs.emit('error', msg)
    }

    //狀態
    let ioc = null
    let cur = null //本次傳輸連線之物件(連上至中斷之間; 供封包守門判斷核心是否已有連線)
    let ended = false //轉接層已知會期永久關閉(其後不再重發關閉類之error)
    let opened = false //本次傳輸之engine已開啟(其後之失敗必另有disconnect)
    let passed = false //本次傳輸已通過握手
    let reported = false //本次傳輸之失敗已通報核心(engine開啟後出錯者先後有connect_error與disconnect)
    let tries = 0 //socket.io本輪重連之第幾次嘗試(首次連線與重連成功後為0)
    let serverClosed = false //伺服器主動斷線(io server disconnect): 終態為'disconnected by server', 通知期間內之close()亦保留之

    //stopTransport, 停止傳輸(不再重連); 冪等, 拋錯不外洩
    function stopTransport() {
        if (ioc === null) {
            return
        }
        try {
            ioc.disconnect()
        }
        catch (err) {}
    }

    //dropTransport, 強制中斷目前之傳輸連線(不經socket.io之disconnect封包), 由socket.io依設定自動重連
    function dropTransport() {
        try {
            let eng = ioc.io.engine
            if (eng.transport && typeof eng.transport.close === 'function') {
                eng.transport.close() //立即觸發engine之close(transport close), 不等寫出緩衝排空
            }
            else {
                eng.close()
            }
        }
        catch (err) {}
    }

    //willReconnect, 傳輸結束後socket.io是否會自動重連(socket已被銷毀或停用重連者不會); 讀不到者視為會
    function willReconnect() {
        try {
            return ioc.active && ioc.io.reconnection() !== false
        }
        catch (err) {}
        return true
    }

    //willRetry, 本次建立傳輸失敗後是否還有下一次: 會自動重連且未達次數上限(socket.io於用盡後才發reconnect_failed); 讀不到者視為有
    function willRetry() {
        if (!willReconnect()) {
            return false
        }
        try {
            return !(tries >= ioc.io.reconnectionAttempts())
        }
        catch (err) {}
        return true
    }

    //connectFail, 本次建立傳輸失敗: 通報核心(期間、次數與只通知一次由核心判定)
    function connectFail(err) {
        if (!reported) {
            reported = true
            cs.onConnectFail({ status: statusOf(err), retry: willRetry(), getDetail: () => detailOf(err) })
        }
    }

    //finish, 轉接層放棄傳輸: 會期以code永久關閉(在途、排隊與其後之呼叫以code落定)並停止傳輸
    function finish(code, withError) {
        let first = !ended
        ended = true
        cs.shutdown(code) //終態先於通知: 監聽者於error內同步close()者不改寫終態
        stopTransport()
        if (withError && first) {
            emitError(code)
        }
    }

    //makeConn, 核心所需之傳輸物件(每次連上建一個)
    function makeConn() {
        return {
            sendChunk: (meta, bytes, ackCb) => {
                if (ioc === null || !ioc.connected) {
                    return false
                }
                ioc.emit('wcv:c', meta, bytes, ackCb)
                return true
            },
            close: () => {
                ended = true //核心之永久關閉(使用端close、握手被拒、版本不合、違規累計)
                stopTransport()
            },
            terminate: () => {
                dropTransport() //已交給傳輸之位元組無從收回(ack逾時): 異常中斷, 由socket.io自動重連
            },
        }
    }

    try {
        ioc = SocketIOClient(po.url, {
            ...po.ioSettings,
            path: po.pathPolling,
            forceNew: true,
            autoConnect: true,
            auth: (cb) => {
                //握手之auth: authorization(權杖)與chunkBytes(己方片長上限, 取自核心之cs.hello()): socket.io無獨立之客戶端hello, 伺服端依之以不超過己方上限之片長送出(核心之peerChunkBytes);
                //1.x伺服器只讀authorization, 多出之chunkBytes被忽略(對舊伺服器無作用)
                //stale, 取得權杖時該次傳輸已結束(本物件已關閉, 或傳輸中斷而由重連之新傳輸另取一次權杖): 其結果不使用, 否則會於新傳輸多送一次握手, 或以舊之失敗關閉新連線
                let eng = ioc.io.engine //每次傳輸各為一個物件(輪詢升級為WebSocket者不換)
                let stale = () => eng.readyState !== 'open'
                cs.getAuthorization().then(
                    (authorization) => {
                        if (!stale()) {
                            cb({ authorization, chunkBytes: cs.hello().chunkBytes })
                        }
                    },
                    () => {
                        //不送握手(不以空authorization握手): error已由核心發出, 永久關閉
                        if (!stale()) {
                            finish('getToken failed', false)
                        }
                    }
                )
            },
        })
    }
    catch (err) {
        ioc = null
    }

    if (ioc === null) {
        ended = true
        cs.shutdown('disconnected')
        Promise.resolve().then(() => emitError('disconnected'))
    }
    else {

        //engine封包守門(每次engine開啟時掛上): engine.io-client於發出packet事件後才依packet.type派送message,
        //不合格之封包(與其後之封包)改其型別使之不交給socket.io解碼器; 違規依核心之規則計入同一個計數並結束會期
        ioc.io.on('open', () => {
            opened = true
            attachPacketGuard(ioc.io.engine, () => {
                if (cur !== null) {
                    for (let i = 0; i < MAX_VIOLATIONS; i++) {
                        cs.onViolation()
                    }
                }
                else {
                    finish('protocol error', true) //尚無核心連線(連上前): 轉接層自行通報並關閉
                }
            })
        })

        ioc.on('connect', () => {
            cur = makeConn()
            cs.onConnect(cur) //hello由伺服器於握手通過後送出(伺服端hello、權杖已於握手之auth送出, 無須另送客戶端hello)
        })

        ioc.on('wcv:hello', (h) => {
            if (cs.onHello(h)) {
                passed = true
            }
        })

        ioc.on('wcv:c', (meta, payload, ack) => {
            cs.onChunk(meta, payload, ack)
        })

        ioc.on('wcv:err', (e) => {
            if (!isPlainObj(e) || typeof e.id !== 'string' || e.code !== 'partial expired') {
                return
            }
            cs.onPartialExpired(e.id)
        })

        ioc.on('disconnect', (reason, description) => {
            let ok = passed
            opened = false
            passed = false
            //清除本套件已放入sendBuffer之wcv封包(不於重連後補送, 有副作用之RPC會重複執行)
            try {
                ioc.sendBuffer = ioc.sendBuffer.filter((p) => !(p && Array.isArray(p.data) && typeof p.data[0] === 'string' && p.data[0].indexOf('wcv:') === 0))
            }
            catch (err) {}
            cur = null
            if (reason === 'io server disconnect') {
                //伺服器主動斷線(stop、協定違規): socket.io不自動重連, 會期永久關閉
                //終態於通知觀察者(error、connClose)之前確立: 監聽者於通知內同步呼叫close()時, 終態仍為'disconnected by server'(同改前)
                ended = true
                serverClosed = true
                cs.onDisconnect({ reason: 'disconnected by server', code: 'disconnected by server' })
                cs.shutdown('disconnected by server')
                stopTransport()
                return
            }
            cs.onDisconnect({ reason: 'disconnected', code: 'disconnected' }) //傳輸中斷(暫時): 在途reject disconnected, 排隊者(尚無hello)依核心政策保留至重連後送出(改前reject disconnected; 見README Breaking changes #9與帳本T4)
            if (!ok) {
                connectFail(description) //握手完成前中斷: 亦為一次建立傳輸失敗
            }
            reported = false
            if (!ended && !willReconnect()) {
                finish('disconnected', true) //不會重連: 視為終止, 否則排隊者與其後之呼叫會懸置至閒置逾時(timeout為0則永久)
            }
        })

        ioc.on('connect_error', (err) => {
            if (getErrorMessage(err) === 'permission denied') {
                //握手被拒: 會期永久關閉(不再重試), 換權杖須另建用戶端
                ended = true
                cs.onDenied()
                stopTransport()
                return
            }
            connectFail(err)
            reported = opened //engine已開啟者其後另有disconnect, 同一次傳輸不重複通報
            //不再自動重試者: 視為終止, 否則等待握手之呼叫會懸置至閒置逾時(timeout為0則永久)
            if (!ended && !willReconnect()) {
                finish('disconnected', true)
            }
        })

        ioc.io.on('reconnect_attempt', (n) => {
            tries = n
        })

        ioc.io.on('reconnect', () => {
            tries = 0
            cs.emit('connReconnect')
        })

        ioc.io.on('reconnect_failed', () => {
            if (!ended) {
                finish('disconnected', true)
            }
        })

    }

    /**
     * 對伺服器執行函數
     *
     * @memberof WConversiClient
     * @function execute
     * @param {String} func 輸入函數名稱(非空字串)
     * @param {*} [input] 輸入資料(須可序列化; 值之往返語意見README〈值之往返〉)，於呼叫當下即編碼，返回後改動原物件不影響送出之內容
     * @param {Function} [cbProgress] 輸入進度回調({ prog, p, m })，prog為0～100整數，m為'upload'或'download'；'upload'之prog依伺服器已確認之位元組數計、p為已確認之位元組數；'download'之prog依已收之片數計、p為已收之位元組數(末片較短時，prog與位元組之比例不同)
     * @param {Object} [ropt] 輸入設定物件
     * @param {AbortSignal} [ropt.signal] 輸入中止訊號
     * @returns {Promise} 回傳Promise，resolve伺服器pm.resolve之值(含0、false、''、null；undefined之往返為undefined、NaN為null)；reject固定詞彙、伺服器pm.reject之值(經遮罩，Error為字串)或signal.reason
     */
    wo.execute = function(func, input, cbProgress, ropt) {
        return cs.execute(func, input, cbProgress, ropt)
    }

    /**
     * 送資料給伺服器(伺服器以clientPush事件接收, 不自動轉送給其他客戶端)
     *
     * @memberof WConversiClient
     * @function push
     * @param {*} data 輸入資料(須可序列化)，於呼叫當下即編碼，返回後改動原物件不影響送出之內容
     * @param {Function} [cbProgress] 輸入進度回調({ prog, p, m })，prog依伺服器已確認之位元組數計(0～100整數)、p為已確認之位元組數、m為'upload'
     * @param {Object} [ropt] 輸入設定物件
     * @param {String} [ropt.mode='deliver'] 輸入語意標記'broadcast'或'deliver'(其他值視為'deliver')
     * @param {AbortSignal} [ropt.signal] 輸入中止訊號
     * @returns {Promise} 回傳Promise，全部片段經伺服器確認即resolve；reject固定詞彙或signal.reason
     */
    wo.push = function(data, cbProgress, ropt) {
        return cs.push(data, cbProgress, ropt)
    }

    /**
     * 關閉(恆resolve): 停止重連、斷線、在途與排隊之呼叫以disconnected reject、清除計時器
     *
     * @memberof WConversiClient
     * @function close
     * @returns {Promise} 回傳Promise
     */
    wo.close = function() {
        ended = true
        cs.shutdown(serverClosed ? 'disconnected by server' : 'disconnected') //伺服器主動斷線之通知期間內同步close(): 保留該終態
        stopTransport()
        return Promise.resolve()
    }

    return wo
}


//parseOpt掛為靜態屬性而非具名匯出: 建置入口只可有default匯出, 否則UMD之module.exports(瀏覽器之全域值)為物件而非建構子
WConversiClient.parseOpt = parseOpt


export default WConversiClient
