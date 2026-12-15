import assert from 'assert'
import net from 'net'
import { startServer, openClient, newClient, createTracker } from './tools/harness.mjs'
import WConversiServer from '../src/WConversiServer.mjs'
import WConversiClient from '../src/WConversiClient.mjs'


let parseOptS = WConversiServer.parseOpt
let parseOptC = WConversiClient.parseOpt


//對應 4.2-2 hello協商(較小之chunkBytes)與4.2-6 片數上限、4.2-1 getToken失敗、4.2-3 cancel、4.2-6 在途上限、
//4.1 監聽者派發(once與this)、4.1 stop冪等、進度回呼隔離、4.4 maxPendingBytesTotal之預設; 由外部審查之指認補案


let K16 = 16 * 1024


//deferred, 事件驅動之等待(上限用真實計時器防懸置)
function deferred(limitMs = 20000) {
    let d = {}
    d.p = new Promise((resolve, reject) => {
        d.t = setTimeout(() => reject(new Error('deferred timeout')), limitMs)
        d.resolve = (v) => {
            clearTimeout(d.t)
            resolve(v)
        }
    })
    return d
}


//closedPort, 取得一個無人監聽之127.0.0.1埠
function closedPort() {
    return new Promise((resolve) => {
        let s = net.createServer()
        s.listen({ port: 0, host: '127.0.0.1' }, () => {
            let p = s.address().port
            s.close(() => resolve(p))
        })
    })
}


describe('api-edge', function() {
    let tk = createTracker()
    beforeEach(() => tk.begin())
    afterEach(() => tk.end())

    it('客戶端chunkBytes小於伺服器(伺服器maxMessageBytes=chunkBytes) → 合法請求以多片送達且完整, 不計違規', async function() {
        //伺服器片數上限須以協定最小片長(16384)計, 否則較小片長之客戶端之合法請求被判message too large
        let s = tk.server(await startServer({ chunkBytes: 64 * 1024, maxMessageBytes: 64 * 1024 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(i.length))
        let c = tk.client(await openClient(s.url, { chunkBytes: K16 }))
        let inp = 'a'.repeat(20 * 1024)
        assert.strictEqual(await c.wo.execute('f', inp), inp.length)
        assert.strictEqual(s.traces.evs.filter((e) => e.type === 'protocol-violation').length, 0)
    })

    it('回覆被客戶端以too many pending拒收 → 該execute隨即reject too many pending(不等閒置逾時)', async function() {
        //伺服器window 1使兩則多片回覆之片段交錯送達; 客戶端組裝中訊息數上限1
        let s = tk.server(await startServer({ chunkBytes: K16, window: 1 }))
        let held = []
        let both = deferred()
        s.wo.on('execute', (f, i, pm) => {
            held.push(pm)
            if (held.length === 2) {
                both.resolve()
            }
        })
        let c = tk.client(await openClient(s.url, { chunkBytes: K16, maxPendingPerConn: 1, timeout: 8000 }))
        let ps = [c.wo.execute('f', 1), c.wo.execute('f', 2)].map((p) => p.then((v) => v.length, (e) => e))
        await both.p
        let out = 'x'.repeat(3 * K16)
        held[0].resolve(out)
        held[1].resolve(out)
        let rs = await Promise.all(ps)
        assert.ok(rs.includes(out.length), JSON.stringify(rs))
        assert.ok(rs.includes('too many pending'), JSON.stringify(rs))
        assert.ok(!c.traces.evs.some((e) => e.type === 'execute-timeout'))
    })

    it('回覆超過客戶端maxMessageBytes連續3次 → 各reject message too large, 不計違規、連線不斷', async function() {
        let s = tk.server(await startServer({ chunkBytes: K16 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(f === 'big' ? 'y'.repeat(3 * K16) : 'ok'))
        let c = tk.client(await openClient(s.url, { chunkBytes: K16, maxMessageBytes: 2 * K16 }))
        for (let k = 0; k < 3; k++) {
            await assert.rejects(c.wo.execute('big', k), (e) => e === 'message too large')
        }
        assert.strictEqual(await c.wo.execute('small', 1), 'ok')
        assert.strictEqual(c.traces.evs.filter((e) => e.type === 'protocol-violation').length, 0)
        assert.deepStrictEqual(c.errors, [])
    })

    it('停用重連且無法連線 → 呼叫reject disconnected＋error(disconnected), 不懸置', async function() {
        let port = await closedPort()
        let c = tk.client(newClient(`http://127.0.0.1:${port}`, { timeout: 4000, ioSettings: { reconnection: false } }))
        await assert.rejects(c.wo.execute('f', 1), (e) => e === 'disconnected')
        assert.ok(c.errors.includes('disconnected'), JSON.stringify(c.errors))
        await assert.rejects(c.wo.execute('f', 2), (e) => e === 'disconnected')
    })

    it('請求前getToken拋出undefined → reject getToken failed, 不送出', async function() {
        let s = tk.server(await startServer())
        let n = 0
        s.wo.on('execute', (f, i, pm) => {
            n += 1
            pm.resolve(1)
        })
        let mode = 'ok'
        let c = tk.client(await openClient(s.url, {
            getToken: () => {
                if (mode === 'throw') {
                    throw undefined // eslint-disable-line no-throw-literal
                }
                if (mode === 'reject') {
                    return Promise.reject()
                }
                return 't'
            },
        }))
        mode = 'throw'
        await assert.rejects(c.wo.execute('f'), (e) => e === 'getToken failed')
        mode = 'reject'
        await assert.rejects(c.wo.execute('f'), (e) => e === 'getToken failed')
        assert.strictEqual(n, 0)
    })

    it('握手時getToken失敗 → 不送握手, 呼叫reject getToken failed＋error(getToken failed)', async function() {
        let got = []
        let s = tk.server(await startServer({
            verifyConn: (o) => {
                got.push(o.apiType)
                return true
            },
        }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(1))
        let first = true
        let c = tk.client(newClient(s.url, {
            getToken: () => {
                if (first) {
                    first = false
                    throw new Error('SECRET-h')
                }
                return 't'
            },
        }))
        await assert.rejects(c.wo.execute('f'), (e) => e === 'getToken failed')
        //error事件恰一次: 核心已於getToken失敗時發出, 轉接層之finish(code, false)不得再發(withError為false時不重複通報)
        assert.deepStrictEqual(c.errors, ['getToken failed'])
        assert.ok(!got.includes('connect'), JSON.stringify(got))
    })

    it('push於伺服器驗證期間被中止(cancel已達) → 不派發clientPush', async function() {
        let gate = deferred()
        let verifying = deferred()
        let s = tk.server(await startServer({
            verifyConn: async (o) => {
                if (o.apiType === 'push') {
                    verifying.resolve()
                    await gate.p
                }
                return true
            },
        }))
        let pushed = []
        s.wo.on('clientPush', (d) => pushed.push(d))
        s.wo.on('execute', (f, i, pm) => pm.resolve('pong'))
        let c = tk.client(await openClient(s.url))
        let ac = new AbortController()
        let p = c.wo.push('data', null, { signal: ac.signal }).then(() => 'resolved', (e) => e)
        await verifying.p
        let i0 = c.traces.evs.length
        ac.abort('stop-it')
        assert.strictEqual(await p, 'stop-it')
        //cancel 封套之片段已被伺服器ack(伺服器已處理cancel)
        await c.traces.wait((e) => e.type === 'ack' && c.traces.evs.indexOf(e) >= i0)
        gate.resolve()
        //放行後之驗證落定於微任務, 先於下一個網路往返完成
        assert.strictEqual(await c.wo.execute('ping'), 'pong')
        assert.deepStrictEqual(pushed, [])
    })

    it('驗證中之push計入maxInflightPerConn → 超過即reject too many pending, 不呼叫verifyConn', async function() {
        let gate = deferred()
        let first = deferred()
        let second = deferred()
        let n = 0
        let s = tk.server(await startServer({
            maxInflightPerConn: 1,
            verifyConn: async (o) => {
                if (o.apiType === 'push') {
                    n += 1
                    if (n === 1) {
                        first.resolve()
                    }
                    else {
                        second.resolve()
                    }
                    await gate.p
                }
                return true
            },
        }))
        let pushed = []
        s.wo.on('clientPush', (d) => pushed.push(d))
        let c = tk.client(await openClient(s.url))
        let p1 = c.wo.push('a')
        await first.p
        let p2 = c.wo.push('b').then(() => 'resolved', (e) => e)
        let r2 = await Promise.race([p2, second.p.then(() => 'verify-called')])
        assert.strictEqual(r2, 'too many pending')
        assert.strictEqual(n, 1)
        gate.resolve()
        await p1
        assert.deepStrictEqual(pushed, ['a'])
    })

    it('once註冊之execute監聽者只執行一次(其後no handler), 監聽者之this為wo', async function() {
        let s = tk.server(await startServer())
        let n = 0
        let self = null
        s.wo.once('execute', function(f, i, pm) {
            n += 1
            self = this
            pm.resolve('once')
        })
        let c = tk.client(await openClient(s.url))
        assert.strictEqual(await c.wo.execute('f', 1), 'once')
        await assert.rejects(c.wo.execute('f', 2), (e) => e === 'no handler')
        assert.strictEqual(n, 1)
        assert.strictEqual(self, s.wo)
    })

    it('stop於其stop觀察通知內再被呼叫 → 回同一Promise, 只停止一次', async function() {
        let inner = null
        let s = null
        let stops = 0
        s = tk.server(await startServer({
            onTrace: (e) => {
                if (e.type === 'stop') {
                    stops += 1
                    inner = s.wo.stop()
                }
            },
        }))
        let outer = s.wo.stop()
        await outer
        assert.strictEqual(inner, outer)
        assert.strictEqual(stops, 1)
    })

    it('非同步cbProgress之reject不成為未處理之rejection(兩端)', async function() {
        let unh = []
        let onUnh = (r) => unh.push(r)
        process.on('unhandledRejection', onUnh)
        try {
            let s = tk.server(await startServer({ chunkBytes: K16 }))
            s.wo.on('execute', (f, i, pm) => pm.resolve('z'.repeat(2 * K16)))
            let c = tk.client(await openClient(s.url, { chunkBytes: K16 }))
            let r = await c.wo.execute('f', 'q'.repeat(2 * K16), async () => {
                throw new Error('cb-async')
            })
            assert.strictEqual(r.length, 2 * K16)
            await s.wo.pushTo(s.conn.ids[0], 'w'.repeat(2 * K16), async () => {
                throw new Error('cb-async-s')
            })
            for (let k = 0; k < 5; k++) {
                await new Promise((resolve) => setImmediate(resolve))
            }
            assert.deepStrictEqual(unh.map((e) => String(e && e.message)), [])
        }
        finally {
            process.off('unhandledRejection', onUnh)
        }
    })

    it('maxMessageBytes為最大安全整數而未給maxPendingBytesTotal → 全域預算仍為有限之安全整數', function() {
        let s = parseOptS({ maxMessageBytes: Number.MAX_SAFE_INTEGER })
        assert.strictEqual(Number.isSafeInteger(s.maxPendingBytesTotal), true)
        assert.ok(s.maxPendingBytesTotal >= s.maxPendingBytesPerConn)
    })

    it('pm.reject給Symbol或函數 → 客戶端收到handler error(可編碼之訊息)', async function() {
        let s = tk.server(await startServer())
        s.wo.on('execute', (f, i, pm) => pm.reject(i === 'sym' ? Symbol('x') : () => 1))
        let c = tk.client(await openClient(s.url))
        await assert.rejects(c.wo.execute('f', 'sym'), (e) => e === 'handler error')
        await assert.rejects(c.wo.execute('f', 'fn'), (e) => e === 'handler error')
    })

    it('pm.reject給BigInt或含BigInt之物件 → 客戶端收到handler error(不可編碼之訊息)', async function() {
        //規格: pm.reject之值經遮罩後須可編碼, 不可編碼者以handler error回覆(4.3)
        let s = tk.server(await startServer())
        s.wo.on('execute', (f, i, pm) => pm.reject(i === 'big' ? 10n : { big: 10n }))
        let c = tk.client(await openClient(s.url))
        await assert.rejects(c.wo.execute('f', 'big'), (e) => e === 'handler error')
        await assert.rejects(c.wo.execute('f', 'obj'), (e) => e === 'handler error')
    })

    it('opt.signal為仿冒AbortSignal(原型相同而無aborted) → reject invalid opt.signal', async function() {
        let s = tk.server(await startServer())
        s.wo.on('execute', (f, i, pm) => pm.resolve(i))
        let c = tk.client(await openClient(s.url))
        let fake = Object.create(AbortSignal.prototype)
        await assert.rejects(c.wo.execute('f', 1, null, { signal: fake }), (e) => e === 'invalid opt.signal: must be an AbortSignal')
        assert.deepStrictEqual(c.errors, ['invalid opt.signal: must be an AbortSignal'])
    })

    it('corsOrigins之getter拋錯 → 列入設定警告且不設CORS(不當成未給)', function() {
        let o = {}
        Object.defineProperty(o, 'corsOrigins', {
            enumerable: true,
            get() {
                throw new Error('x')
            },
        })
        let s = parseOptS(o)
        assert.strictEqual(s.cors, undefined)
        assert.strictEqual(s.errs.length, 1)
        assert.ok(/^invalid corsOrigins/.test(s.errs[0]), s.errs[0])
    })

    it('回傳陣列內之Uint8Array → 客戶端收到Uint8Array且位元組相同', async function() {
        let s = tk.server(await startServer())
        s.wo.on('execute', (f, i, pm) => pm.resolve([new Uint8Array([9, 8]), { u: [new Uint8Array([7])] }]))
        let c = tk.client(await openClient(s.url))
        let r = await c.wo.execute('f', 1)
        assert.ok(r[0] instanceof Uint8Array)
        assert.deepStrictEqual(Array.from(r[0]), [9, 8])
        assert.ok(r[1].u[0] instanceof Uint8Array)
        assert.deepStrictEqual(Array.from(r[1].u[0]), [7])
    })

    it('ioSettings之計時鍵超出計時器可表示範圍 → 忽略該鍵, 其餘照用', function() {
        let c = parseOptC({ url: 'http://127.0.0.1:1', ioSettings: { timeout: 2 ** 31, reconnectionDelay: -1, reconnectionAttempts: 3 } })
        assert.strictEqual('timeout' in c.ioSettings, false)
        assert.strictEqual('reconnectionDelay' in c.ioSettings, false)
        assert.strictEqual(c.ioSettings.reconnectionAttempts, 3)
    })

})
