import http from 'http'
import https from 'https'
import Hapi from '@hapi/hapi'
import { Server as SocketIO } from 'socket.io'
import Evem from 'wsemi/src/evem.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import getDiag from 'wsemi/src/getDiag.mjs'
import getTrace from 'wsemi/src/getTrace.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import pm2resolve from 'wsemi/src/pm2resolve.mjs'
import pmTimeout from 'wsemi/src/pmTimeout.mjs'
import { SESSION_OPT_KEYS, readSessionOpt, createServerSession } from 'w-conver-core/src/WConvercr.mjs'
import { MAX_VIOLATIONS, attachPacketGuard } from './packetGuard.mjs'


//本檔為socket.io轉接層: 只負責傳輸(Hapi/HTTP、socket.io、握手、封包守門、停止時之拆除), 協定與會期(封套、分片、握手、請求與回覆、推送、取消、逾時、資源上限、
//違規處置、監聽者隔離、診斷遮罩)一律由w-conver-core之createServerSession負責; 規則帳本見sgud/rule/rulebook.md〈核心與傳輸之界線〉


//TAG, 警告與診斷之前綴
let TAG = 'w-conver-socketio server'


//KNOWN, 本端宣告之全部鍵(會期共用鍵取自核心, 含已移除之鍵); opt.debug為true時對其餘自有鍵警告
let KNOWN = [
    ...SESSION_OPT_KEYS.server,
    'port', 'host', 'serverHapi', 'pathPolling', 'corsOrigins',
]


//KB
let KB = 1024


//STOP_DRAIN_MS, stop時等各連線送完寫出緩衝並關閉之上限(逾時即強制關閉engine.io)
let STOP_DRAIN_MS = 2000


//mountedListeners, 已被本套件掛載之外部Hapi伺服器之listener(同一serverHapi須先stop才可再建構)
let mountedListeners = new WeakSet()


//guardedServers, 已註冊extNoPath之Hapi伺服器(以其info物件識別: 根伺服器與plugin內之server共用同一個; 不以listener識別, 同一個http.Server可先後交給不同之Hapi伺服器)
//hapi不提供移除擴充, 故外部serverHapi於stop後仍保留, 再建構時不重複註冊
let guardedServers = new WeakSet()


//extNoPath, Hapi伺服器之onRequest擴充: 請求目標不含路徑者(request.path為空字串, 不屬任何路由)回400而不交給hapi查路由, 其餘一律放行; 回應之形狀同hapi自身之400
function extNoPath(request, h) {
    if (isestr(request.path)) {
        return h.continue
    }
    return h.response({ statusCode: 400, error: 'Bad Request', message: 'Bad Request' }).code(400).takeover()
}


//HAPI_METHODS, Hapi伺服器(含plugin內之server)具備之方法
let HAPI_METHODS = ['route', 'ext', 'register', 'start', 'stop']


//isHapiServer, listener為http.Server或https.Server、info為物件(guardedServers以其為鍵)且具Hapi伺服器之方法者
function isHapiServer(v) {
    try {
        return v !== null && typeof v === 'object' &&
            (v.listener instanceof http.Server || v.listener instanceof https.Server) &&
            v.info !== null && typeof v.info === 'object' &&
            HAPI_METHODS.every((m) => typeof v[m] === 'function')
    }
    catch (err) {
        return false
    }
}


//isBlank, 空字串或只含空白之字串
function isBlank(v) {
    return typeof v === 'string' && v.trim() === ''
}


//parseCors, corsOrigins → { cors, err }; cors為engine.io之cors設定(undefined代表不設), err為警告訊息
let MSG_CORS = `invalid corsOrigins: must be an array of origin strings ('*' must be the only element if present), or false to disable; CORS is disabled`
function parseCors(v, status) {
    if (status === 'unreadable') {
        return { cors: undefined, err: MSG_CORS } //讀取拋錯: 給了而無效, 先於未給之判斷
    }
    if (status === 'absent' || v === null || v === undefined) {
        return { cors: undefined, err: null } //未給(含null, 同w-conver-hapi): 不設(維持1.x之engine.io實際行為, 原則8)
    }
    if (v === false || isBlank(v)) {
        return { cors: undefined, err: null }
    }
    let arr = null
    if (typeof v === 'string') {
        arr = [v]
    }
    else if (Array.isArray(v)) {
        try {
            arr = [...v].filter((x) => x !== '')
        }
        catch (err) {
            return { cors: undefined, err: MSG_CORS }
        }
    }
    else {
        return { cors: undefined, err: MSG_CORS }
    }
    if (arr.length === 0) {
        return { cors: undefined, err: null }
    }
    if (arr.some((x) => typeof x !== 'string' || isBlank(x))) {
        return { cors: undefined, err: MSG_CORS } //元素只含空白者不是網域(空字串已於上方略過)
    }
    if (arr.indexOf('*') >= 0) {
        if (arr.length !== 1) {
            return { cors: undefined, err: MSG_CORS }
        }
        return { cors: { origin: '*' }, err: null }
    }
    return { cors: { origin: arr }, err: null }
}


//closeEngine, 立即關閉engine.io連線(discard: 不等寫出緩衝排空); 拋錯不外洩
function closeEngine(eng) {
    try {
        eng.close(true)
    }
    catch (err) {}
}


/**
 * 解析伺服器之opt(供WConversiServer與測試使用; 不改寫opt)
 *
 * 同一個讀取器先交w-conver-core之readSessionOpt(會期共用鍵), 再讀傳輸專屬之鍵(serverHapi、port、host、pathPolling、corsOrigins), 每鍵只讀一次.
 * 同步throw只限(訊息不含值): 已移除之鍵(strSplitLength)給了值; opt非一般物件(陣列、數字等, 讀嚴格鍵serverHapi時); serverHapi給了而非Hapi伺服器或已被其他實例掛載; port、host給了而無效(監聽之位址不得改為預設; 給了serverHapi者仍檢查, 只是不使用). undefined與null為未給, 讀取拋錯者視為給了而無效.
 * 其餘鍵給了而無效時取預設(opt.debug為true時警告, 不含值); verifyConn給了而非函數、corsOrigins給了而無效者另列於errs(建構後以error事件通知).
 *
 * @memberof WConversiServer
 * @param {Object} [opt] 輸入設定物件
 * @returns {Object} 回傳解析結果
 */
function parseOpt(opt) {
    let rd = getOptReader(TAG, opt, { known: KNOWN })

    //會期共用鍵(含已移除之鍵strSplitLength與verifyConn)
    let po = readSessionOpt(rd, 'server')

    //serverHapi(嚴格; opt非一般物件時即拋 invalid opt: must be a readable object)
    let serverHapi = rd.strict('serverHapi', null, (v) => isHapiServer(v) && !mountedListeners.has(v.listener), 'a Hapi server not mounted by another WConversiServer')

    //傳輸專屬鍵; port與host為監聽之位址: 給了而無效者不得改聽預設之位址
    let port = rd.strictInt('port', 8080, { use: 'listenPort' }, 'an integer from 0 to 65535')
    let host = rd.strict('host', '127.0.0.1', (v) => typeof v === 'string' && !isBlank(v), 'a non-blank string')
    let pathPolling = rd('pathPolling', '/socket.io', (v) => typeof v === 'string' && v.length > 1 && v.charAt(0) === '/', 'a string starting with /', `'/socket.io'`)

    //corsOrigins; 其錯誤訊息置於errs之首(核心於建構後之下一個微任務依序以error事件發出)
    let cr = parseCors(rd.read('corsOrigins'), rd.status('corsOrigins')) //getter拋錯者狀態為unreadable(給了而無效: 停用＋error), 不當成未給
    let errs = [...po.errs]
    if (cr.err) {
        rd.warn('corsOrigins', 'an array of origin strings or false', 'CORS disabled')
        errs.unshift(cr.err)
    }

    return {
        ...po,
        port,
        host,
        serverHapi,
        pathPolling,
        cors: cr.cors,
        errs,
    }
}


/**
 * 建立SocketIO伺服器(協定版本2; 與1.x不互通)
 *
 * 身分驗證責任: 本套件不驗證token, 只於各關卡呼叫使用方注入之函數; 未注入時之預設為放行或無身分.
 * 使用方須自行完整驗證——verifyConn 驗連線與每則請求之token(含本系統使用者存在、啟用、部署方授權), 於握手(apiType='connect')與每則請求(apiType='execute'、'push')各呼叫一次, 回傳(或resolve)嚴格等於true才放行, 其他值、拋錯或reject一律拒絕(permission denied), token撤銷於下一則請求即生效;
 * 未給verifyConn時全部連線與請求一律放行(須自行於上層控管存取); 本套件不提供依token反查執行身分之關卡(getUserIdByToken)與表操作授權(authorizeExec); 處理函數之ctx不含token(execute之ctx為{ clientId, address }, clientPush之ctx為{ clientId, address, mode }),
 * 需依身分授權之函數, 由使用方於請求之input內帶應用層token, 於execute、clientPush之處理函數內自行反查並同等完整驗證(不可只解碼或只查id), 含函數層級之角色或成員檢查.
 *
 * 協定與會期(分片與組裝、握手、請求與回覆、推送、取消、逾時、資源上限、監聽者隔離、診斷遮罩)由w-conver-core提供, 本類別只管理傳輸(Hapi/HTTP、socket.io、握手時之verifyConn、封包守門、停止).
 * HTTP請求之請求目標不含路徑者回400(自建伺服器與外部serverHapi皆然).
 * 實測(2026-12-08, Node 24, 迴環; MiB/s): opt.window之吞吐於RTT≈0時對窗口不敏感(20MiB, 各窗口3次取中位數: w1 159.6、w4 133.3、w16 185.9), 於模擬RTT≈40ms(8MiB、chunk 512KiB, 各窗口1次)時隨窗口上升(w1 7.3、w4 25.3、w16 50.5);
 * 輪詢傳輸之單一POST上限為maxHttpBufferSize=ceil(chunkBytes/3)×4+65536(chunk 512KB為764588), 實測最大POST 699158位元組(餘裕65430).
 *
 * @class
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {Integer} [opt.port=8080] 輸入自建伺服器之埠(0～65535整數或數字字串, 0為系統配發)，預設8080；給了而無效(含空字串)時同步拋錯
 * @param {String} [opt.host='127.0.0.1'] 輸入自建伺服器之綁定位址，預設'127.0.0.1'(只接受本機連線)，需對外服務者明給'0.0.0.0'；給了而非字串、空字串或只含空白時同步拋錯
 * @param {Object} [opt.serverHapi=null] 輸入外部Hapi伺服器，給予時只於其listener掛載socket.io並註冊一個onRequest擴充(只對請求目標不含路徑者回400，其餘請求一律放行；同一伺服器只註冊一次，stop後仍保留)，不啟動、不停止外部伺服器，port、host不作用；給了而非Hapi伺服器(listener須為http.Server或https.Server，info須為物件，且具route、ext、register、start、stop)或已被其他實例掛載時同步拋錯
 * @param {String} [opt.pathPolling='/socket.io'] 輸入socket.io之路徑(以/開頭)，預設'/socket.io'
 * @param {Array|String|Boolean} [opt.corsOrigins] 輸入engine.io(握手與輪詢)之允許跨域網域，['*']為全部，網域陣列或單一字串為只允許列出者，false、空字串或只含空白之字串為停用；未給時不設(不回應CORS標頭)；給了而無效(含陣列內有只含空白之字串)時停用並發一則error。給予serverHapi時同樣作用於本套件之engine.io。存取控制只由verifyConn負責(WebSocket不受CORS約束)
 * @param {Function} [opt.verifyConn] 輸入身分驗證函數(sync或async)，以({ apiType, authorization, query, headers, address })呼叫，apiType為'connect'(握手)、'execute'或'push'(每則請求)，回傳(或resolve)嚴格等於true才放行；未給全部放行；給了而非函數時全部拒絕並發一則error
 * @param {Integer} [opt.chunkBytes=524288] 輸入每片位元組數(16384～1048576)，預設512KB
 * @param {Integer} [opt.maxMessageBytes=104857600] 輸入單一訊息位元組上限(≥chunkBytes)，預設100MB
 * @param {Integer} [opt.maxPendingPerConn=16] 輸入每連線組裝中訊息數上限(1～256)，預設16
 * @param {Integer} [opt.maxPendingBytesPerConn] 輸入每連線組裝中位元組上限(≥maxMessageBytes)，預設maxMessageBytes
 * @param {Integer} [opt.maxPendingBytesTotal] 輸入全部連線組裝中位元組上限(≥maxPendingBytesPerConn)，預設4×maxMessageBytes
 * @param {Integer} [opt.maxInflightPerConn=64] 輸入每連線請求名額(1～1024)：處理中之execute與回覆外送中者合計，回覆全部片段獲ack才釋放；推送外送達此數時pushAll、pushTo以'server busy'落定，預設64
 * @param {Integer} [opt.maxConns=10000] 輸入同時連線數上限(1～1000000)：自連線建立起算，含尚未通過握手者，連線結束即扣除；同一連線之輪詢請求與升級為WebSocket不重複計；達上限時新連線於建立前即被拒絕(輪詢得403，WebSocket得400)，客戶端依退避自動重試，有名額後即連上；每次拒絕發觀察事件'conn-refused'，每段滿載期間只發一次error('server busy')，預設10000
 * @param {Integer} [opt.window=4] 輸入送出時同時未ack之片數上限(1～16)，預設4
 * @param {Integer} [opt.ackTimeoutMs=30000] 輸入每片ack逾時毫秒數(≥1000)，亦為握手時verifyConn落定之期限，預設30000；握手逾此期限即發error('protocol error')並中斷該連線(對端會重新連線)，其後才落定之結果不採用。握手另受socket.io之45秒上限：大於45000者於握手以45秒為準，到時只中斷連線而不發error
 * @param {Integer} [opt.partialTtlMs=60000] 輸入未組完訊息之存活毫秒數(≥1000)，預設60000
 * @param {Function} [opt.onTrace] 輸入觀察回調(e)=>{}，e為凍結之{ type, ... }，type為'send-chunk'、'ack'、'ack-timeout'、'partial-expired'、'protocol-violation'、'over-budget'、'reply-dropped'、'verify-late'、'hello-timeout'、'conn-refused'({ count, max })、'stop'，不含資料值
 * @param {Function} [opt.funLog] 輸入診斷輸出函數(label, safe, detail)=>{}(wsemi getDiag)，給予時診斷只交給它
 * @param {Boolean} [opt.logDetail=false] 輸入console是否輸出遮罩後之細節，預設false
 * @param {Boolean} [opt.debug=false] 輸入opt無效時是否警告(不含值)，預設false
 * @returns {Object} 回傳通訊物件wo(evem)，具ready(Promise恆resolve布林值)、stop()、pushAll()、pushTo()，事件execute、clientPush、connChange、error
 * @example
 *
 * import WConversiServer from 'w-conver-socketio/src/WConversiServer.mjs'
 *
 * let wo = new WConversiServer({
 *     port: 8080,
 *     verifyConn: async ({ apiType, authorization }) => {
 *         return authorization === 'Bearer my-token' //依使用方之身分來源判定
 *     },
 * })
 *
 * wo.on('execute', function(func, input, pm, ctx) {
 *     if (func === 'add') {
 *         pm.resolve(input.p1 + input.p2)
 *     }
 *     else {
 *         pm.reject('unknown func')
 *     }
 * })
 * wo.on('clientPush', function(data, ctx) {
 *     console.log('clientPush', ctx.mode, data)
 * })
 * wo.on('connChange', function(clientIds) {
 *     console.log('clients', clientIds.length)
 * })
 * wo.on('error', function(msg) {
 *     console.log('error', msg)
 * })
 *
 * wo.ready.then((ok) => {
 *     console.log('ready', ok)
 * })
 *
 */
function WConversiServer(opt) {

    //po, 先於任何副作用解析(同步throw只限K3例外之鍵)
    let po = parseOpt(opt)

    //wo
    let wo = new Evem()

    //diag, 與核心共用(轉接層自身之診斷與核心之診斷走同一個輸出)
    let diag = getDiag({ logDetail: po.logDetail, funLog: po.funLog }, { safeKeys: ['apiType', 'code', 'count'] })

    //trace, 轉接層自有之觀察通知(與核心同一個onTrace出口; 未給onTrace者為null)
    let trace = getTrace({ onTrace: po.onTrace })

    //ss, 會期層(協定、握手、派發、推送、違規處置、監聽者隔離); po.errs由核心於下一個微任務發出
    let ss = createServerSession({ po, wo, diag })

    //emitError, 轉接層自身之error事件(固定詞彙)
    function emitError(msg, getDetail) {
        diag(msg, undefined, getDetail, 'error')
        ss.emit('error', msg)
    }

    //server
    let selfBuilt = po.serverHapi === null
    let server
    if (selfBuilt) {
        server = Hapi.server({ port: po.port, host: po.host })
    }
    else {
        server = po.serverHapi
    }
    let srv = server.listener

    //extNoPath, 自建與外部serverHapi皆註冊
    if (!guardedServers.has(server.info)) {
        server.ext('onRequest', extNoPath)
        guardedServers.add(server.info)
    }

    //before, 掛載前之httpServer監聽(供serverHapi卸載時還原; 以rawListeners取得, 使once監聽者還原後仍為once)
    let EVS = ['request', 'upgrade', 'close', 'listening']
    let before = {}
    for (let k of EVS) {
        before[k] = srv.rawListeners(k).slice()
    }

    //admitted, 已獲准而engine.io尚未建立其連線之請求: engine.io於獲准後以非同步取得連線id才計入clientsCount, 其間之名額由此計
    let admitted = new Set()

    //io
    let ioOpt = {
        path: po.pathPolling,
        serveClient: false,
        maxHttpBufferSize: Math.ceil(po.chunkBytes / 3) * 4 + 64 * KB, //涵蓋polling之base64放大
        //allowRequest, 同時連線數上限(maxConns): engine.io只於建立新連線之請求(不帶連線id者)呼叫, 故輪詢之後續請求與升級不計、不拒; 停止中者照舊放行, 由io.use與connection處置
        allowRequest: (req, answer) => {
            if (stopping) {
                answer(null, true)
                return
            }
            if (!ss.admitConn(io.engine.clientsCount + admitted.size)) {
                answer('server busy', false)
                return
            }
            admitted.add(req)
            setImmediate(() => admitted.delete(req)) //獲准後未能建立者(協定版本不支援、升級之標頭不合)無共通之事件: 建立者必於此前完成
            answer(null, true)
        },
    }
    if (po.cors) {
        ioOpt.cors = po.cors
    }
    let io = new SocketIO(srv, ioOpt)
    io.engine.on('connection', (eng) => admitted.delete(eng.request)) //已計入clientsCount
    if (!selfBuilt) {
        mountedListeners.add(srv)
    }
    let added = {}
    for (let k of EVS) {
        added[k] = srv.rawListeners(k).filter((f) => before[k].indexOf(f) < 0)
    }

    //stopping, 停止中(stop()同步設定, 其後之握手一律拒、新連線一律斷開; 核心之stopSessions於stop本體內呼叫)
    let stopping = false

    //links, engine.io連線 → { h, force }: h為核心之處理器(供封包守門計入核心之違規計數), force為true時核心之close改以立即關閉傳輸(discard)執行
    let links = new WeakMap()

    //shakeTimers, 握手驗證中(verifyConn未落定)者之期限計時器; stop()時全部清除
    let shakeTimers = new Set()

    //shaking, 握手驗證中之engine.io連線
    let shaking = new WeakSet()

    //handshake: 核心之checkConn為verifyConn之唯一出口(嚴格true才放行)
    io.use((socket, next) => {
        let eng = socket.conn
        let timer = null
        let late = false //已逾握手期限: 其後才落定之驗證結果一律丟棄
        let done = false

        //onClose, 驗證期間傳輸已結束(含逾時): 不待verifyConn落定即收尾
        let onClose = () => {
            settle(new Error('disconnected'))
        }

        //settle, 落定本次握手(恰一次), 未給err為放行; 傳輸已關者socket.io只清理該socket, 故一律須呼叫next
        let settle = (err) => {
            if (done) {
                return
            }
            done = true
            clearTimeout(timer)
            shakeTimers.delete(timer)
            shaking.delete(eng)
            eng.off('close', onClose)
            next(err)
        }

        //refuse, 拒絕握手; 停止中者先中斷傳輸而不送permission denied(客戶端收到會永久關閉, 而伺服器重啟後應可重新連上)
        let refuse = () => {
            if (stopping) {
                closeEngine(eng)
            }
            settle(new Error('permission denied'))
        }
        if (stopping) {
            refuse() //stop()已呼叫而核心之stopSessions尚未執行(微任務之間): 握手一律拒
            return
        }
        if (eng.readyState !== 'open') {
            onClose() //輪到本次握手前傳輸已結束(其close事件不再發出)
            return
        }
        if (shaking.has(eng)) {
            //驗證未落定時同一傳輸又送握手(本套件之客戶端每個傳輸只送一次): 不再驗證, 中斷傳輸, 前一次由其close監聽收尾
            closeEngine(eng)
            onClose()
            emitError('protocol error')
            return
        }
        shaking.add(eng)

        //握手期限(ackTimeoutMs): 以已驗證模式attach者核心不起握手計時, 故verifyConn之期限由此處負責, 處置同核心之未驗證模式(觀察通知、error、異常中斷使對端重連)
        timer = setTimeout(() => {
            late = true
            if (trace) {
                trace('hello-timeout', {})
            }
            if (!stopping) { //trace內同步停止者不另通報
                emitError('protocol error')
            }
            closeEngine(eng) //由下列之close監聽收尾
        }, po.ackTimeoutMs)
        shakeTimers.add(timer)
        eng.once('close', onClose)

        let hs = socket.handshake || {}
        let auth = hs.auth || {}
        let authorization = typeof auth.authorization === 'string' ? auth.authorization : ''
        ss.checkConn({ apiType: 'connect', authorization, query: hs.query, headers: hs.headers, address: hs.address })
            .then((ok) => {
                if (late) {
                    if (trace) {
                        trace('verify-late', {})
                    }
                    return
                }
                if (ok) {
                    settle()
                }
                else {
                    refuse()
                }
            })
    })

    //packet guard: 不合格之封包使傳輸立即關閉(其後之封包不可解), 並依核心之規則計違規(與核心之片段違規共用同一個計數, 達上限者由核心發error並結束連線);
    //須先計違規再關傳輸(傳輸先關則核心已收到onClose, 違規與error皆不再發); 核心之close於此時改為立即關閉傳輸(discard), 客戶端見transport close
    io.engine.on('connection', (eng) => {
        attachPacketGuard(eng, () => {
            let link = links.get(eng)
            if (link === undefined) {
                closeEngine(eng)
                emitError('protocol error') //握手階段(尚無核心連線): 轉接層自行通報
                return
            }
            link.force = true
            for (let i = 0; i < MAX_VIOLATIONS; i++) {
                link.h.onViolation()
            }
            closeEngine(eng) //核心已結束連線者(違規累計前即已斷)無作用: 冪等
        })
    })

    //connection
    io.on('connection', (socket) => {
        if (stopping) {
            try {
                socket.disconnect(true)
            }
            catch (err) {}
            return
        }
        let hs = socket.handshake || {}
        let eng = socket.conn

        //conn, 核心所需之傳輸物件
        //客戶端於握手auth告知之片長上限(socket.io無獨立之客戶端hello; 舊客戶端不送者為undefined, 核心視為未告知而用己方值; 值之合法性由核心驗證)
        let peerChunkBytes = isPlainObj(hs.auth) ? hs.auth.chunkBytes : undefined

        let conn = {
            id: socket.id,
            address: hs.address,
            query: hs.query,
            headers: hs.headers,
            peerChunkBytes,
            sendChunk: (meta, bytes, ackCb) => {
                if (!socket.connected) {
                    return false
                }
                socket.emit('wcv:c', meta, bytes, ackCb)
                return true
            },
            sendControl: (obj) => {
                if (obj.t === 'hello') {
                    socket.emit('wcv:hello', { v: obj.v, chunkBytes: obj.chunkBytes, maxMessageBytes: obj.maxMessageBytes })
                }
                else if (obj.t === 'partial expired') {
                    if (socket.connected) {
                        socket.emit('wcv:err', { id: obj.id, code: 'partial expired' })
                    }
                }
            },
            close: () => {
                if (link.force) {
                    closeEngine(eng) //封包守門觸發: 傳輸已不可解, 立即關閉(不等寫出緩衝排空)
                    return
                }
                socket.disconnect(true)
            },
            terminate: () => {
                closeEngine(eng) //已交給傳輸之位元組無從收回(ack逾時): 異常中斷, 使對端重連
            },
        }

        //握手已於io.use完成(verifyConn), 核心直接送hello並發connChange
        let link = { h: null, force: false }
        let h = ss.attach(conn, { verified: true })
        link.h = h
        links.set(eng, link)

        socket.on('wcv:c', (meta, payload, ack) => {
            h.onChunk(meta, payload, ack)
        })
        socket.on('disconnect', () => {
            h.onClose()
        })
        if (!socket.connected) {
            h.onClose() //attach期間(監聽者於connChange內)已結束連線: 核心尚無處理器, 此處補通知
        }
    })

    /**
     * 對當下已通過握手之全部連線各送一次(資料於呼叫當下序列化且只序列化一次, 其後改動data不影響送出之內容)
     *
     * @memberof WConversiServer
     * @function pushAll
     * @param {*} data 輸入資料
     * @param {Function} [cbProgress] 輸入進度回調({ prog, p, m })，prog為0～100整數(依ack計)、p為已確認之位元組數(各連線合計)、m為'upload'
     * @returns {Promise} 回傳Promise，resolve{ total, ok, failed }(外送達maxInflightPerConn之連線計入failed)；資料不可序列化reject'invalid output: must be serializable'、過大reject'message too large'、停止中reject'disconnected'
     */
    wo.pushAll = function(data, cbProgress) {
        if (stopping) {
            return Promise.reject('disconnected') //stop()同步設定stopping(同改前); 核心之stopSessions於微任務才生效, 同一同步堆疊內stop()之後之推送由此擋下
        }
        return ss.pushAll(data, cbProgress)
    }

    /**
     * 對單一連線送出(資料於呼叫當下序列化, 其後改動data不影響送出之內容)
     *
     * @memberof WConversiServer
     * @function pushTo
     * @param {String} clientId 輸入連線id(connChange、execute之ctx.clientId)
     * @param {*} data 輸入資料
     * @param {Function} [cbProgress] 輸入進度回調({ prog, p, m })，prog為0～100整數(依ack計)、p為已確認之位元組數、m為'upload'
     * @returns {Promise} 回傳Promise，全部片段ack即resolve；連線不存在或途中斷線reject'disconnected'、外送達maxInflightPerConn reject'server busy'、ack逾時reject'timeout'
     */
    wo.pushTo = function(clientId, data, cbProgress) {
        if (stopping) {
            return Promise.reject('disconnected') //同pushAll
        }
        return ss.pushTo(clientId, data, cbProgress)
    }

    /**
     * 啟動完成之Promise，恆resolve不reject：自建伺服器於Hapi start完成後resolve true，啟動失敗(含埠被占)resolve false並發error('listen failed')；給serverHapi時掛載完成即resolve true
     *
     * @memberof WConversiServer
     */
    wo.ready = Promise.resolve().then(async () => {
        if (!selfBuilt) {
            return true
        }
        try {
            await server.start()
        }
        catch (err) {
            emitError('listen failed', () => err)
            return false
        }
        if (stopping) {
            return false
        }
        if (typeof po.funLog === 'function') {
            pm2resolve(po.funLog)('listening', { port: server.info.port, host: po.host }) //同步呼叫而不等待; 拋錯與拒絕皆隔離
        }
        return true
    })

    let stopPm = null

    /**
     * 停止(恆resolve, 冪等): 握手一律拒 → 核心結束全部會期(在途與外送中者落定、組裝與計時器清空) → 斷開全部連線 → 關閉engine.io → 自建者停止Hapi; 給serverHapi者只卸載本套件之監聽並還原掛載前之request監聽(外部Hapi照常服務其他路由; 請求目標不含路徑者回400之onRequest擴充保留)
     *
     * @memberof WConversiServer
     * @function stop
     * @returns {Promise} 回傳Promise，恆resolve，失敗以error事件通知
     */
    wo.stop = function() {
        if (stopPm) {
            return stopPm
        }
        stopping = true
        for (let t of shakeTimers) {
            clearTimeout(t) //握手驗證中者改由本函數之拆除收尾, 停止期間不再發逾時之通知
        }
        shakeTimers.clear()
        //本體延至微任務執行, 使stopPm先於任何觀察通知(含核心stopSessions之stop trace)賦值: 其中再呼叫stop()得同一Promise
        stopPm = Promise.resolve().then(async () => {
            ss.stopSessions()
            //斷開全部連線: 先只送namespace之disconnect封包(不由伺服器關閉傳輸), 客戶端收到後(io server disconnect)自行關閉其engine連線;
            //等各連線關閉(至多STOP_DRAIN_MS)再強制關閉engine(discard). 若直接disconnectSockets(true)再engine.close():
            //①寫出緩衝中之資料片使disconnect封包未送達, 客戶端見transport close而對已停止之伺服器持續重連;
            //②輪詢傳輸於無待回應之GET時由伺服器關閉會留下engine.io內部30秒之計時器(polling.js closeTimeout), 行程延遲結束
            let conns = []
            try {
                conns = Object.values(io.engine.clients || {})
            }
            catch (err) {}
            let offs = []
            let closing = conns.map((c) => new Promise((resolve) => {
                if (c.readyState === 'closed') {
                    resolve()
                    return
                }
                let h = () => resolve()
                c.once('close', h)
                offs.push(() => c.removeListener('close', h))
            }))
            try {
                io.disconnectSockets(false)
            }
            catch (err) {
                emitError('stop failed', () => err)
            }
            if (closing.length > 0) {
                await pm2resolve(() => pmTimeout(Promise.all(closing), STOP_DRAIN_MS))()
            }
            for (let off of offs) {
                try {
                    off() //排空逾時者之close監聽一併移除
                }
                catch (err) {}
            }
            try {
                io.engine.close()
            }
            catch (err) {
                emitError('stop failed', () => err)
            }
            if (selfBuilt) {
                await wo.ready
                try {
                    await server.stop({ timeout: 2000 })
                }
                catch (err) {
                    emitError('stop failed', () => err)
                }
            }
            else {
                try {
                    for (let k of EVS) {
                        for (let f of added[k]) {
                            srv.removeListener(k, f)
                        }
                    }
                    let now = srv.rawListeners('request')
                    for (let f of before.request) {
                        if (now.indexOf(f) < 0) {
                            srv.on('request', f)
                        }
                    }
                }
                catch (err) {
                    emitError('stop failed', () => err)
                }
                mountedListeners.delete(srv)
            }
        })
        return stopPm
    }

    return wo
}


//parseOpt掛為靜態屬性而非具名匯出: 建置入口只可有default匯出, 否則UMD之module.exports為物件而非建構子
WConversiServer.parseOpt = parseOpt


export default WConversiServer
