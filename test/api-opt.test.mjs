import assert from 'assert'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import WConversiServer from '../src/WConversiServer.mjs'
import WConversiClient from '../src/WConversiClient.mjs'
import { startServer, openClient, createTracker } from './tools/harness.mjs'


let parseOptS = WConversiServer.parseOpt
let parseOptC = WConversiClient.parseOpt


//對應 4.4 檢測表(K3 取預設、debug 警告不含值、V4、V9 不改寫opt、ioSettings 白名單)


describe('api-opt', function() {
    let tk = createTracker()
    beforeEach(() => {
        getOptReader.resetWarned()
        tk.begin()
    })
    afterEach(() => tk.end())

    it('伺服器建構不改寫opt(修 N6)', async function() {
        let opt = { corsOrigins: ['*'], chunkBytes: '32768', window: 2 }
        let snap = JSON.stringify(opt)
        let s = tk.server(await startServer(opt))
        assert.strictEqual(JSON.stringify(opt), snap)
        assert.strictEqual(s.ok, true)
    })

    it('opt為null → 兩端取預設; 陣列、數字、字串 → 兩端同步throw(V4: 兩端皆有嚴格鍵)', function() {
        for (let v of [null, undefined]) {
            let c = parseOptC(v)
            assert.strictEqual(c.url, 'http://localhost:8080')
            assert.strictEqual(c.chunkBytes, 512 * 1024)
            assert.strictEqual(parseOptS(v).port, 8080)
        }
        for (let v of [[], 5, 'x']) {
            assert.throws(() => parseOptC(v), { message: 'invalid opt: must be a readable object' })
            assert.throws(() => parseOptS(v), { message: 'invalid opt: must be a readable object' })
        }
    })

    it('各鍵預設值(4.4)', function() {
        let s = parseOptS({})
        assert.deepStrictEqual(
            [s.port, s.host, s.pathPolling, s.chunkBytes, s.maxMessageBytes, s.maxPendingPerConn, s.maxPendingBytesPerConn, s.maxPendingBytesTotal, s.maxInflightPerConn, s.window, s.ackTimeoutMs, s.partialTtlMs, s.cors, s.logDetail, s.debug],
            [8080, '127.0.0.1', '/socket.io', 512 * 1024, 100 * 1024 * 1024, 16, 100 * 1024 * 1024, 400 * 1024 * 1024, 64, 4, 30000, 60000, undefined, false, false])
        let c = parseOptC({})
        assert.deepStrictEqual(
            [c.url, c.pathPolling, c.tokenType, c.chunkBytes, c.maxMessageBytes, c.maxPendingPerConn, c.maxPendingBytesPerConn, c.window, c.ackTimeoutMs, c.partialTtlMs, c.timeout, c.ioSettings],
            ['http://localhost:8080', '/socket.io', 'Bearer', 512 * 1024, 100 * 1024 * 1024, 16, 100 * 1024 * 1024, 4, 30000, 60000, 300000, {}])
        assert.strictEqual(c.getToken(), '')
    })

    it('無效值取預設(K3), 範圍邊界', function() {
        let s = parseOptS({ chunkBytes: 16 * 1024 - 1, window: 17, ackTimeoutMs: 999, maxPendingPerConn: 0, maxInflightPerConn: 1025, pathPolling: 'x' })
        assert.deepStrictEqual([s.chunkBytes, s.window, s.ackTimeoutMs, s.maxPendingPerConn, s.maxInflightPerConn, s.pathPolling], [512 * 1024, 4, 30000, 16, 64, '/socket.io'])
        let s2 = parseOptS({ chunkBytes: 16 * 1024, window: 16, ackTimeoutMs: 1000, maxPendingPerConn: 256, maxInflightPerConn: 1024 })
        assert.deepStrictEqual([s2.chunkBytes, s2.window, s2.ackTimeoutMs, s2.maxPendingPerConn, s2.maxInflightPerConn], [16 * 1024, 16, 1000, 256, 1024])
        let s3 = parseOptS({ chunkBytes: 1024 * 1024 + 1 })
        assert.strictEqual(s3.chunkBytes, 512 * 1024)
        //maxMessageBytes ≥ chunkBytes; maxPendingBytesPerConn ≥ maxMessageBytes; maxPendingBytesTotal ≥ maxPendingBytesPerConn
        let s4 = parseOptS({ chunkBytes: 64 * 1024, maxMessageBytes: 32 * 1024, maxPendingBytesPerConn: 10, maxPendingBytesTotal: 10 })
        assert.strictEqual(s4.maxMessageBytes, 100 * 1024 * 1024)
        assert.strictEqual(s4.maxPendingBytesPerConn, s4.maxMessageBytes)
        assert.strictEqual(s4.maxPendingBytesTotal, 4 * s4.maxMessageBytes)
        let c = parseOptC({ getToken: 'x', tokenType: 1, timeout: -1, window: 0 })
        assert.deepStrictEqual([c.tokenType, c.timeout, c.window], ['Bearer', 300000, 4])
        assert.strictEqual(c.getToken(), '')
        assert.strictEqual(parseOptC({ timeout: 0 }).timeout, 0)
    })

    it('debug為true時無效值警告, 訊息不含傳入值(K9)', function() {
        let msgs = []
        parseOptS({ window: 'SECRET-w', chunkBytes: 'SECRET-c', debug: true, funLog: (m) => msgs.push(m) })
        assert.ok(msgs.some((m) => m.includes('invalid opt.window')), msgs.join('\n'))
        assert.ok(msgs.every((m) => !m.includes('SECRET')))
    })

    it('debug警告全文: 函數鍵(onTrace、getToken、funLog)無效 → \'[tag] invalid opt.<鍵>: must be a function, using default none\'', function() {
        //規格: wsemi getOptReader 規則7之警告格式, 函數鍵之預設描述為none(4.4); funLog本身無效時警告改走console.warn
        let msgs = []
        parseOptS({ onTrace: 'x', debug: true, funLog: (m) => msgs.push(m) })
        parseOptC({ getToken: 'x', onTrace: 'x', debug: true, funLog: (m) => msgs.push(m) })
        assert.deepStrictEqual(msgs, [
            '[w-conver-socketio server] invalid opt.onTrace: must be a function, using default none',
            '[w-conver-socketio client] invalid opt.getToken: must be a function, using default none',
            '[w-conver-socketio client] invalid opt.onTrace: must be a function, using default none',
        ])
        let cw = []
        let ori = console.warn
        console.warn = (...args) => cw.push(String(args[0]))
        try {
            parseOptS({ funLog: 'x', debug: true })
            parseOptC({ funLog: 'x', debug: true })
        }
        finally {
            console.warn = ori
        }
        assert.deepStrictEqual(cw, [
            '[w-conver-socketio server] invalid opt.funLog: must be a function, using default none',
            '[w-conver-socketio client] invalid opt.funLog: must be a function, using default none',
        ])
    })

    it('debug警告全文: 傳輸專屬鍵(pathPolling、ioSettings)無效 → 訊息結尾之預設描述為各鍵之預設值', function() {
        //規格: wsemi getOptReader 規則7之警告格式'[tag] invalid opt.<鍵>: must be <desc>, using default <defDesc>'; defDesc為各鍵之預設值(4.4); 連線目標(url、port、host)不取預設, 見api-target、api-lifecycle
        let msgs = []
        parseOptC({ pathPolling: 'x', ioSettings: 'x', debug: true, funLog: (m) => msgs.push(m) })
        parseOptS({ pathPolling: 'x', debug: true, funLog: (m) => msgs.push(m) })
        assert.deepStrictEqual(msgs, [
            `[w-conver-socketio client] invalid opt.pathPolling: must be a string starting with /, using default '/socket.io'`,
            '[w-conver-socketio client] invalid opt.ioSettings: must be a plain object, using default {}',
            `[w-conver-socketio server] invalid opt.pathPolling: must be a string starting with /, using default '/socket.io'`,
        ])
    })

    it('debug為true時未宣告之鍵(拼錯、他端專屬): 每鍵警告一次, 只列鍵名不含值', function() {
        //規格: wsemi getOptReader 之 known(T8); 宣告之鍵＝核心之 SESSION_OPT_KEYS 加本端傳輸專屬之鍵
        let msgs = []
        let funLog = (m) => msgs.push(m)
        parseOptS({ debug: true, funLog, prot: 'SECRET-a', url: 'http://x' })
        parseOptC({ debug: true, funLog, reconnect: 'SECRET-b', port: 1 })
        assert.deepStrictEqual(msgs, [
            '[w-conver-socketio server] invalid opt.prot: unknown option, ignored',
            '[w-conver-socketio server] invalid opt.url: unknown option, ignored',
            '[w-conver-socketio client] invalid opt.reconnect: unknown option, ignored',
            '[w-conver-socketio client] invalid opt.port: unknown option, ignored',
        ])
    })

    it('debug為true時全部可用之鍵、值為undefined或null之已移除之鍵皆不被當成未宣告; 未開debug者不警告', function() {
        let both = ['chunkBytes', 'maxMessageBytes', 'maxPendingPerConn', 'maxPendingBytesPerConn', 'window', 'ackTimeoutMs', 'partialTtlMs', 'onTrace', 'logDetail', 'pathPolling', 'strSplitLength']
        let keysS = [...both, 'port', 'host', 'serverHapi', 'corsOrigins', 'verifyConn', 'maxPendingBytesTotal', 'maxInflightPerConn']
        let keysC = [...both, 'url', 'ioSettings', 'getToken', 'tokenType', 'timeout', 'token']
        let msgs = []
        let funLog = (m) => msgs.push(m)
        for (let v of [undefined, null]) {
            parseOptS({ ...Object.fromEntries(keysS.map((k) => [k, v])), debug: true, funLog })
            parseOptC({ ...Object.fromEntries(keysC.map((k) => [k, v])), debug: true, funLog })
        }
        parseOptS({ prot: 1, funLog })
        parseOptC({ reconnect: 1, funLog })
        assert.deepStrictEqual(msgs, [])
    })

    it('ioSettings: 只取白名單鍵並複製; auth、parser、path、forceNew、autoConnect 忽略並警告', function() {
        let msgs = []
        let tr = ['polling']
        let ios = { transports: tr, auth: { authorization: 'Bearer forged' }, parser: {}, path: '/x', forceNew: false, autoConnect: false, reconnectionDelay: 50 }
        let c = parseOptC({ ioSettings: ios, debug: true, funLog: (m) => msgs.push(m) })
        assert.deepStrictEqual(c.ioSettings, { transports: ['polling'], reconnectionDelay: 50 })
        assert.notStrictEqual(c.ioSettings.transports, tr)
        assert.ok(msgs.some((m) => m.includes('invalid opt.ioSettings')), msgs.join('\n'))
        assert.ok('auth' in ios && ios.transports === tr)
    })

    it('ioSettings: 白名單內各鍵之值為undefined、null者視為未給, 略過而不警告; 給了而無效之計時鍵照舊略過並警告', function() {
        let KEYS = ['transports', 'reconnection', 'reconnectionAttempts', 'reconnectionDelay', 'reconnectionDelayMax', 'randomizationFactor', 'timeout', 'extraHeaders', 'withCredentials']
        let msgs = []
        let funLog = (m) => msgs.push(m)
        for (let v of [undefined, null]) {
            let ioSettings = Object.fromEntries(KEYS.map((k) => [k, v]))
            assert.deepStrictEqual(parseOptC({ ioSettings, debug: true, funLog }).ioSettings, {})
        }
        assert.deepStrictEqual(msgs, [])
        assert.deepStrictEqual(parseOptC({ ioSettings: { timeout: NaN, reconnection: false }, debug: true, funLog }).ioSettings, { reconnection: false })
        assert.deepStrictEqual(msgs, ['[w-conver-socketio client] invalid opt.ioSettings: must be timeout as milliseconds from 0 to 2147483647, using default ignored'])
        for (let k of ['timeout', 'reconnectionDelay', 'reconnectionDelayMax']) {
            assert.deepStrictEqual(parseOptC({ ioSettings: { [k]: 2147483647 } }).ioSettings, { [k]: 2147483647 })
            assert.deepStrictEqual(parseOptC({ ioSettings: { [k]: 2147483648 } }).ioSettings, {})
        }
    })

    it('ioSettings.auth 不生效: 伺服器收到之authorization來自getToken', async function() {
        let got = []
        let s = tk.server(await startServer({ verifyConn: (o) => got.push(o.authorization) > 0 }))
        tk.client(await openClient(s.url, {
            getToken: () => 'real',
            ioSettings: { auth: { authorization: 'Bearer forged' }, reconnectionDelay: 100, reconnectionDelayMax: 200 },
        }))
        assert.deepStrictEqual(got, ['Bearer real'])
    })

})
