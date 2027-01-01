import assert from 'assert'
import ioClient from 'socket.io-client'
import { ERR_CODES, PROTOCOL_VERSION, encodeEnvelope, decodeEnvelope, splitBytes } from 'w-conver-core/src/WConvercr.mjs'
import { startServer, startRawServer, openClient, newClient, createTracker, waitEvent, waitConns, killConns } from './tools/harness.mjs'


//對應規則帳本 T1(傳輸事件→核心入口之接線)、T2(核心→傳輸函數之接線)、T3(封包守門與核心共用同一違規計數)、T4(四種中斷情形之落定值)、T5(事件介面)
//本檔全部走真實socket.io(伺服端為本套件, 對端為原生socket.io-client或原生socket.io伺服器, 以線上協定觀察轉接層之輸入輸出)
//核心(w-conver-core)之演算法與會期邏輯由該套件之測試負責, 本檔只驗轉接層「把哪個傳輸事件接到哪個核心入口、把核心之哪個函數接到哪個傳輸動作」


let K16 = 16 * 1024
let HELLO = { v: PROTOCOL_VERSION, chunkBytes: 512 * 1024, maxMessageBytes: 1024 * 1024 }
let ONE = Buffer.from([1, 2, 3])
let BAD_PACKET = '61-0[{"_placeholder":true,"num":0}]' //BINARY_ACK: 本協定不使用, 封包守門拒收
let WS = { transports: ['websocket'], reconnectionDelay: 100, reconnectionDelayMax: 200 }
let sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let settle = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }))


function rawSend(sock, meta, ...payload) {
    return new Promise((resolve) => {
        sock.emit('wcv:c', meta, ...payload, (r) => resolve(r))
    })
}


//concat, 依seq排序後合併片段
function concat(parts) {
    let ps = [...parts].sort((a, b) => a[0].seq - b[0].seq).map((x) => Buffer.from(x[1]))
    return new Uint8Array(Buffer.concat(ps))
}


//inVocab, 轉接層對外之錯誤值(reject值、error事件之msg)須屬w-conver-core之ERR_CODES(帳本T6)
function inVocab(values) {
    for (let v of values) {
        assert.ok(ERR_CODES.includes(v), `not in ERR_CODES: ${String(v)}`)
    }
}


describe('api-wiring', function() {
    let tk = createTracker()
    let socks = []
    let raws = []
    beforeEach(() => {
        socks = []
        raws = []
        tk.begin()
    })
    afterEach(async () => {
        for (let k of socks) {
            k.close()
        }
        for (let r of raws) {
            await r()
        }
        await tk.end()
    })

    async function rawOpen(url) {
        let sock = ioClient(url, { forceNew: true, reconnection: false, transports: ['websocket'] })
        socks.push(sock)
        await waitEvent(sock, 'wcv:hello')
        return sock
    }

    async function rawSrv(onConn) {
        let rs = await startRawServer(onConn)
        raws.push(rs.close)
        return rs
    }

    describe('伺服端: 傳輸事件 → 核心入口(T1)', function() {

        it('io.use → checkConn: verifyConn於握手收到{apiType:connect, authorization, query, headers, address}, 通過才有連線', async function() {
            let seen = []
            let s = tk.server(await startServer({
                verifyConn: (o) => {
                    seen.push(o)
                    return true
                },
            }))
            s.wo.on('execute', (f, i, pm) => pm.resolve(f))
            let c = tk.client(await openClient(s.url, { getToken: () => 'tok' }))
            assert.strictEqual(await c.wo.execute('f'), 'f')
            let cn = seen.filter((o) => o.apiType === 'connect')
            assert.strictEqual(cn.length, 1)
            assert.strictEqual(cn[0].authorization, 'Bearer tok')
            assert.deepStrictEqual(Object.keys(cn[0]).sort(), ['address', 'apiType', 'authorization', 'headers', 'query'])
            assert.strictEqual(typeof cn[0].address, 'string')
            assert.strictEqual(seen.filter((o) => o.apiType === 'execute').length, 1) //逐則驗證另走核心(請求)
            assert.strictEqual(s.conn.ids.length, 1)
        })

        it('connection → attach(verified): 握手通過即送hello({v, chunkBytes, maxMessageBytes}, 無t鍵)並發connChange', async function() {
            let s = tk.server(await startServer({ chunkBytes: K16, maxMessageBytes: 4 * K16 }))
            let sock = ioClient(s.url, { forceNew: true, reconnection: false, transports: ['websocket'] })
            socks.push(sock)
            let [hello] = await waitEvent(sock, 'wcv:hello')
            assert.deepStrictEqual(hello, { v: PROTOCOL_VERSION, chunkBytes: K16, maxMessageBytes: 4 * K16 })
            let ids = await waitConns(s, (a) => a.length === 1)
            assert.strictEqual(typeof ids[0], 'string')
        })

        it('wcv:c → onChunk, 核心sendChunk → wcv:c: 多片請求經真實socket組裝、多片回覆逐片帶ack函數送回', async function() {
            let s = tk.server(await startServer({ chunkBytes: K16 }))
            s.wo.on('execute', (f, i, pm) => pm.resolve(i))
            let sock = await rawOpen(s.url)
            let rep = []
            let done = new Promise((resolve) => {
                sock.on('wcv:c', (meta, bytes, ack) => {
                    assert.strictEqual(typeof ack, 'function')
                    rep.push([meta, bytes])
                    ack({ ok: true })
                    if (rep.length === meta.total) {
                        resolve()
                    }
                })
            })
            let input = 'x'.repeat(40 * 1024)
            let enc = encodeEnvelope({ t: 'req', id: 'wire1', func: 'f', input, authorization: '' })
            let parts = splitBytes(enc.bytes, K16)
            assert.ok(parts.length >= 3)
            for (let i = 0; i < parts.length; i++) {
                assert.deepStrictEqual(await rawSend(sock, { id: 'wire1', seq: i, total: parts.length }, Buffer.from(parts[i])), { ok: true })
            }
            await done
            assert.ok(rep.length >= 3)
            for (let [meta, bytes] of rep) {
                assert.deepStrictEqual(Object.keys(meta).sort(), ['id', 'seq', 'total'])
                assert.strictEqual(meta.id, 'wire1')
                assert.ok(Buffer.isBuffer(bytes))
            }
            let env = decodeEnvelope(concat(rep))
            assert.deepStrictEqual([env.t, env.id, env.state, env.output.length], ['res', 'wire1', 'success', 40 * 1024])
        })

        it('disconnect → onClose: 客戶端離線後連線自清單移除, 該連線之在途回覆被丟棄(reply-dropped)', async function() {
            let s = tk.server(await startServer())
            let held = []
            s.wo.on('execute', (f, i, pm) => held.push(pm))
            let c = tk.client(await openClient(s.url))
            let p = settle(c.wo.execute('hold', 1))
            await c.traces.wait((e) => e.type === 'ack')
            await waitConns(s, (a) => a.length === 1)
            await c.wo.close()
            await waitConns(s, (a) => a.length === 0)
            assert.deepStrictEqual(await p, { ok: false, e: 'disconnected' })
            held[0].resolve('late')
            await s.traces.wait((e) => e.type === 'reply-dropped')
        })

        it('pushTo、pushAll → 核心 → wcv:c: 對端ack後resolve, 推送封套t為push', async function() {
            let s = tk.server(await startServer({ chunkBytes: K16 }))
            let envs = []
            let mk = async () => {
                let sock = await rawOpen(s.url)
                let parts = []
                sock.on('wcv:c', (meta, bytes, ack) => {
                    ack({ ok: true })
                    parts.push([meta, bytes])
                    if (parts.length === meta.total) {
                        envs.push(decodeEnvelope(concat(parts)))
                        parts = []
                    }
                })
                return sock
            }
            await mk()
            await mk()
            let ids = await waitConns(s, (a) => a.length === 2)
            await s.wo.pushTo(ids[0], 'to-one')
            assert.deepStrictEqual(envs.map((e) => e.t), ['push'])
            let r = await s.wo.pushAll('to-all')
            assert.deepStrictEqual([r.total, r.ok, r.failed], [2, 2, 0])
            assert.strictEqual(envs.length, 3)
        })

        it('stop → stopSessions: trace stop、對端見io server disconnect(優雅關閉)', async function() {
            let s = tk.server(await startServer())
            let sock = await rawOpen(s.url)
            await waitConns(s, (a) => a.length === 1)
            let dis = waitEvent(sock, 'disconnect')
            await s.wo.stop()
            let [reason] = await dis
            assert.strictEqual(reason, 'io server disconnect')
            assert.ok(s.traces.evs.some((e) => e.type === 'stop'))
        })

    })

    describe('伺服端: 核心 → 傳輸函數(T2)', function() {

        it('sendControl(partial expired) → wcv:err {id, code}: 未組完之訊息逾partialTtlMs, 通知對端', async function() {
            let s = tk.server(await startServer({ partialTtlMs: 1000, chunkBytes: K16 }))
            let sock = await rawOpen(s.url)
            let er = waitEvent(sock, 'wcv:err')
            assert.deepStrictEqual(await rawSend(sock, { id: 'pe1', seq: 0, total: 2 }, Buffer.alloc(K16, 1)), { ok: true }) //非末片須達最小片長(16384)
            let [e] = await er
            assert.deepStrictEqual(e, { id: 'pe1', code: 'partial expired' })
            await s.traces.wait((x) => x.type === 'partial-expired')
        })

        it('terminate(ack逾時): 對端不ack推送之片 → ackTimeoutMs後以異常中斷結束連線(對端見transport close, 非io server disconnect), pushTo reject timeout', async function() {
            let s = tk.server(await startServer({ ackTimeoutMs: 1000, chunkBytes: K16 }))
            let sock = await rawOpen(s.url)
            sock.on('wcv:c', () => {}) //不ack
            let ids = await waitConns(s, (a) => a.length === 1)
            let dis = waitEvent(sock, 'disconnect')
            let p = settle(s.wo.pushTo(ids[0], 'data'))
            let [reason] = await dis
            assert.strictEqual(reason, 'transport close')
            assert.deepStrictEqual(await p, { ok: false, e: 'timeout' })
            assert.ok(s.traces.evs.some((e) => e.type === 'ack-timeout'))
            await waitConns(s, (a) => a.length === 0)
        })

        it('close(協定違規累計3次) → 優雅關閉: 對端見io server disconnect, 伺服器error(protocol error)恰一次', async function() {
            let s = tk.server(await startServer())
            let sock = await rawOpen(s.url)
            let dis = waitEvent(sock, 'disconnect')
            for (let i = 0; i < 2; i++) {
                assert.strictEqual((await rawSend(sock, null, ONE)).code, 'protocol error')
            }
            sock.emit('wcv:c', null, ONE, () => {})
            let [reason] = await dis
            assert.strictEqual(reason, 'io server disconnect')
            assert.deepStrictEqual(s.errors, ['protocol error'])
        })

    })

    describe('客戶端: 傳輸事件 → 核心入口(T1)與核心 → 傳輸函數(T2)', function() {

        for (let [name, tokenType, want] of [['tokenType自訂', 'Basic', 'Basic t1'], ['tokenType空白字串視為未給(允許之行為改變6)', '  ', 'Bearer t1']]) {
            it(`connect(auth回呼) → getAuthorization: 握手auth為{authorization}; ${name}`, async function() {
                let auths = []
                let rs = await rawSrv((sock) => {
                    auths.push(sock.handshake.auth)
                    sock.emit('wcv:hello', HELLO)
                })
                let n = 0
                let c = tk.client(newClient(rs.url, { getToken: async () => 't' + (++n), tokenType }))
                await waitEvent(c.wo, 'connOpen')
                assert.deepStrictEqual(auths, [{ authorization: want, chunkBytes: 512 * 1024 }]) //chunkBytes: 己方片長上限(見下一案)
            })
        }

        it('握手auth帶己方chunkBytes(socket.io無客戶端hello): 客戶端chunkBytes較小時, 新伺服端以不超過它之片長送出, 大回覆照常(兩端片長不同)', async function() {
            let s = tk.server(await startServer({ chunkBytes: 512 * 1024, maxMessageBytes: 4 * 1024 * 1024 }))
            s.wo.on('execute', (f, i, pm) => pm.resolve('r'.repeat(200 * 1024)))
            let c = tk.client(await openClient(s.url, { chunkBytes: K16, maxMessageBytes: 4 * 1024 * 1024 }))
            assert.strictEqual((await c.wo.execute('f', 1)).length, 200 * 1024)
            assert.strictEqual((await c.wo.execute('f', 'x'.repeat(100 * 1024))).length, 200 * 1024)
            assert.deepStrictEqual(c.errors, [])
            assert.deepStrictEqual(s.errors, [])
        })

        //伺服端: 握手auth之chunkBytes → 核心之peerChunkBytes(外送片長為己方與對端較小者); 未告知或不合法者視為未告知
        for (let [name, auth, small] of [
            ['16384', { chunkBytes: K16 }, true],
            ['未告知(舊客戶端)', {}, false],
            ['不足16384', { chunkBytes: 5 }, false],
            ['超過1MiB', { chunkBytes: 2 * 1024 * 1024 }, false],
            ['非整數', { chunkBytes: 'x' }, false],
            ['null', { chunkBytes: null }, false],
        ]) {
            it(`伺服端: 握手auth.chunkBytes為${name} → ${small ? '回覆之每片不超過16384' : '視為未告知, 回覆用伺服端自己之片長'}`, async function() {
                let s = tk.server(await startServer({ chunkBytes: 64 * 1024, maxMessageBytes: 4 * 1024 * 1024 }))
                s.wo.on('execute', (f, i, pm) => pm.resolve('r'.repeat(100 * 1024)))
                let sock = ioClient(s.url, { forceNew: true, reconnection: false, transports: ['websocket'], auth })
                socks.push(sock)
                await waitEvent(sock, 'wcv:hello')
                let rep = []
                let done = new Promise((resolve) => {
                    sock.on('wcv:c', (meta, bytes, ack) => {
                        rep.push(bytes.length)
                        ack({ ok: true })
                        if (rep.length === meta.total) {
                            resolve()
                        }
                    })
                })
                let enc = encodeEnvelope({ t: 'req', id: 'peer1', func: 'f', input: 1, authorization: '' })
                assert.deepStrictEqual(await rawSend(sock, { id: 'peer1', seq: 0, total: 1 }, Buffer.from(enc.bytes)), { ok: true })
                await done
                if (small) {
                    assert.ok(rep.length >= 7 && rep.every((n) => n <= K16), JSON.stringify(rep))
                }
                else {
                    assert.ok(rep.length >= 2 && Math.max(...rep) === 64 * 1024, JSON.stringify(rep)) //64KiB之片
                }
            })
        }

        it('wcv:hello → onHello: connOpen與排隊之呼叫皆待收到伺服端hello才發生(允許之行為改變1)', async function() {
            let release = null
            let gate = new Promise((resolve) => {
                release = resolve
            })
            let got = []
            let joined = null
            let connected = new Promise((resolve) => {
                joined = resolve
            })
            let rs = await rawSrv(async (sock) => {
                sock.on('wcv:c', (meta, b, ack) => {
                    got.push(meta)
                    ack({ ok: true })
                })
                joined()
                await gate
                sock.emit('wcv:hello', HELLO)
            })
            let c = tk.client(newClient(rs.url))
            let opened = 0
            c.wo.on('connOpen', () => {
                opened += 1
            })
            let p = c.wo.push('x')
            await connected
            await sleep(300) //否定斷言之觀察窗: hello前不得有connOpen、不得送出片
            assert.strictEqual(opened, 0)
            assert.strictEqual(got.length, 0)
            release()
            await p
            assert.strictEqual(opened, 1)
            assert.ok(got.length >= 1)
        })

        it('wcv:c → onChunk, 核心sendChunk → wcv:c: 客戶端多片請求與多片回覆(原生伺服器回覆)', async function() {
            let acks = []
            let allAcked = null
            let acked = new Promise((resolve) => {
                allAcked = resolve
            })
            let reqMetas = []
            let rs = await rawSrv((sock) => {
                sock.emit('wcv:hello', { ...HELLO, chunkBytes: K16 })
                let parts = []
                sock.on('wcv:c', (meta, bytes, ack) => {
                    ack({ ok: true })
                    parts.push([meta, bytes])
                    reqMetas.push(meta)
                    if (parts.length < meta.total) {
                        return
                    }
                    let env = decodeEnvelope(concat(parts))
                    let enc = encodeEnvelope({ t: 'res', id: env.id, state: 'success', output: 'y'.repeat(40 * 1024) })
                    let rp = splitBytes(enc.bytes, K16)
                    rp.forEach((b, i) => {
                        sock.emit('wcv:c', { id: env.id, seq: i, total: rp.length }, Buffer.from(b), (r) => {
                            acks.push(r)
                            if (acks.length === rp.length) {
                                allAcked()
                            }
                        })
                    })
                })
            })
            let c = tk.client(newClient(rs.url, { chunkBytes: K16 }))
            let out = await c.wo.execute('f', 'x'.repeat(40 * 1024))
            assert.strictEqual(out.length, 40 * 1024)
            await acked
            assert.ok(acks.length >= 3)
            assert.ok(acks.every((r) => r && r.ok === true))
            assert.ok(reqMetas.length >= 3)
            for (let m of reqMetas) {
                assert.deepStrictEqual(Object.keys(m).sort(), ['id', 'seq', 'total'])
            }
        })

        it('wcv:err → onPartialExpired: {id, code:partial expired}使該呼叫reject partial expired; 形狀不合(非物件、id非字串、code不符)者忽略', async function() {
            let rs = await rawSrv((sock) => {
                sock.emit('wcv:hello', HELLO)
                sock.on('wcv:c', (meta, b, ack) => {
                    ack({ ok: true })
                    sock.emit('wcv:err', 'str')
                    sock.emit('wcv:err', null)
                    sock.emit('wcv:err', { id: 5, code: 'partial expired' })
                    sock.emit('wcv:err', { id: meta.id, code: 'other' })
                    sock.emit('wcv:err', { id: meta.id, code: 'partial expired' })
                })
            })
            let c = tk.client(newClient(rs.url))
            assert.deepStrictEqual(await settle(c.wo.execute('f', 1)), { ok: false, e: 'partial expired' })
            assert.deepStrictEqual(c.errors, [])
        })

        it('terminate(ack逾時): 原生伺服器不ack客戶端之片 → ackTimeoutMs後客戶端以異常中斷結束傳輸並自動重連(伺服器見第二次連線), 呼叫reject timeout', async function() {
            let conns = 0
            let second = null
            let sawSecond = new Promise((resolve) => {
                second = resolve
            })
            let rs = await rawSrv((sock) => {
                conns += 1
                if (conns === 2) {
                    second()
                }
                sock.emit('wcv:hello', HELLO)
                sock.on('wcv:c', () => {}) //不ack
            })
            let c = tk.client(newClient(rs.url, { ackTimeoutMs: 1000 }))
            let rec = waitEvent(c.wo, 'connReconnect')
            assert.deepStrictEqual(await settle(c.wo.execute('f', 1)), { ok: false, e: 'timeout' })
            await rec
            await sawSecond
            assert.strictEqual(conns, 2)
            assert.deepStrictEqual(c.errors, [])
        })

    })

    describe('封包守門與核心共用同一違規計數(T3)', function() {

        //不論封包守門之違規之前已有幾次片段違規, 核心之計數皆累計至3, 只發一次error(protocol error)並結束連線
        for (let k of [0, 1, 2]) {
            it(`伺服端: 先${k}次片段違規, 再1個不合格封包 → 計數1、2、3, error(protocol error)恰一次, 連線被異常中斷`, async function() {
                let s = tk.server(await startServer())
                let sock = await rawOpen(s.url)
                let dis = waitEvent(sock, 'disconnect')
                for (let i = 0; i < k; i++) {
                    assert.strictEqual((await rawSend(sock, null, ONE)).code, 'protocol error')
                }
                assert.deepStrictEqual(s.errors, [])
                sock.io.engine.write(BAD_PACKET)
                let [reason] = await dis
                assert.strictEqual(reason, 'transport close')
                assert.deepStrictEqual(s.errors, ['protocol error'])
                let vs = s.traces.evs.filter((e) => e.type === 'protocol-violation')
                assert.deepStrictEqual(vs.map((e) => e.count), [1, 2, 3])
                assert.ok(vs.every((e) => e.code === 'protocol error'))
                await waitConns(s, (a) => a.length === 0)
            })

            it(`客戶端: 先${k}次片段違規, 再1個不合格封包 → 計數1、2、3, error(protocol error)恰一次, 其後呼叫reject protocol error`, async function() {
                let cb = []
                let svSock = null
                let rs = await rawSrv((sock) => {
                    svSock = sock
                    sock.emit('wcv:hello', HELLO)
                })
                let c = tk.client(newClient(rs.url))
                await waitEvent(c.wo, 'connOpen')
                for (let i = 0; i < k; i++) {
                    let r = await new Promise((resolve) => {
                        svSock.emit('wcv:c', null, ONE, resolve)
                    })
                    cb.push(r.code)
                }
                assert.deepStrictEqual(cb, Array(k).fill('protocol error'))
                assert.deepStrictEqual(c.errors, [])
                svSock.conn.write(BAD_PACKET)
                await waitEvent(c.wo, 'error', (m) => m === 'protocol error')
                assert.deepStrictEqual(c.errors, ['protocol error'])
                let vs = c.traces.evs.filter((e) => e.type === 'protocol-violation')
                assert.deepStrictEqual(vs.map((e) => e.count), [1, 2, 3])
                assert.deepStrictEqual(await settle(c.wo.execute('f', 1)), { ok: false, e: 'protocol error' })
                assert.deepStrictEqual(c.errors, ['protocol error'])
            })
        }

    })

    describe('尚無核心連線時之封包守門(轉接層自行通報; T3)', function() {

        it('客戶端: 伺服器於握手通過前送不合格封包 → error(protocol error)一次、無trace, 呼叫皆protocol error; 監聽者於error內同步close()者終態仍為protocol error', async function() {
            for (let closeInError of [false, true]) {
                let rs = await rawSrv(() => {})
                rs.io.use((socket, next) => {
                    socket.conn.write(BAD_PACKET)
                })
                let c = tk.client(newClient(rs.url, { ioSettings: WS }))
                if (closeInError) {
                    c.wo.on('error', () => {
                        c.wo.close()
                    })
                }
                assert.deepStrictEqual(await settle(c.wo.execute('q', 1)), { ok: false, e: 'protocol error' }, `closeInError=${closeInError}`)
                assert.deepStrictEqual(await settle(c.wo.execute('x')), { ok: false, e: 'protocol error' })
                assert.deepStrictEqual(c.errors, ['protocol error'])
                assert.strictEqual(c.traces.evs.some((e) => e.type === 'protocol-violation'), false)
            }
        })

        it('伺服端: 客戶端於verifyConn未落定時送不合格封包 → 中斷該傳輸、error(protocol error)一次、無trace, 其後之驗證結果不使連線成立', async function() {
            let gate = null
            let entered = null
            let inGate = new Promise((resolve) => {
                entered = resolve
            })
            let s = tk.server(await startServer({
                verifyConn: () => {
                    entered()
                    return new Promise((resolve) => {
                        gate = resolve
                    })
                },
            }))
            let sock = ioClient(s.url, { forceNew: true, reconnection: false, transports: ['websocket'] })
            socks.push(sock)
            let dis = new Promise((resolve) => sock.io.on('close', resolve))
            await inGate
            sock.io.engine.write(BAD_PACKET)
            await dis
            gate(true)
            assert.deepStrictEqual(s.errors, ['protocol error'])
            assert.strictEqual(s.traces.evs.some((e) => e.type === 'protocol-violation'), false)
            await sleep(100) //否定斷言之觀察窗: 遲到之驗證結果不得使連線成立
            assert.strictEqual(sock.connected, false)
            assert.deepStrictEqual(s.conn.ids, [])
        })

    })

    describe('四種中斷情形: 在途、排隊、其後新呼叫之落定值與是否重連(T4)', function() {

        it('伺服器停止(stop): 在途與其後呼叫皆disconnected by server且不重連; 握手尚未完成(排隊)者不受通知, 與網路中斷同樣持續重試(現況記錄)', async function() {
            let gate = null
            let entered = null
            let inGate = new Promise((resolve) => {
                entered = resolve
            })
            let s = tk.server(await startServer({
                verifyConn: (o) => {
                    if (o.apiType === 'connect' && o.authorization === 'Bearer slow') {
                        entered()
                        return new Promise((resolve) => {
                            gate = resolve
                        })
                    }
                    return true
                },
            }))
            s.wo.on('execute', () => {})
            let c = tk.client(await openClient(s.url))
            let inflight = settle(c.wo.execute('hold', 1))
            await c.traces.wait((e) => e.type === 'ack')
            let c2 = tk.client(newClient(s.url, { getToken: () => 'slow' }))
            let queued = settle(c2.wo.execute('q', 1))
            await inGate //第二個客戶端之握手停在verifyConn(尚無hello)
            await s.wo.stop()
            let r = await inflight
            assert.deepStrictEqual(r, { ok: false, e: 'disconnected by server' })
            let sub = await settle(c.wo.execute('x'))
            assert.deepStrictEqual(sub, { ok: false, e: 'disconnected by server' })
            assert.deepStrictEqual(c.errors, ['disconnected by server'])
            //握手未完成者: 無hello可收, 傳輸被中斷後依socket.io之重連持續等待(否定斷言之觀察窗), 之後自行關閉
            let settled = false
            queued.then(() => {
                settled = true
            })
            await sleep(500)
            assert.strictEqual(settled, false)
            assert.deepStrictEqual(c2.errors, ['can not connect']) //連不上之期間只通知一次, 排隊之呼叫不落定
            await c2.wo.close()
            assert.deepStrictEqual(await queued, { ok: false, e: 'disconnected' })
            if (gate) {
                gate(true)
            }
            inVocab([r.e, sub.e, ...c.errors])
        })

        for (let ans of [true, false]) {
            it(`伺服器停止之排空期間verifyConn才落定(${ans}): 握手中之客戶端不得收到permission denied(否則永久關閉), 視同網路中斷而重試, 同埠重啟後排隊之呼叫送達`, async function() {
                let gate = null
                let entered = null
                let inGate = new Promise((resolve) => {
                    entered = resolve
                })
                let s = tk.server(await startServer({
                    verifyConn: () => {
                        entered()
                        return new Promise((resolve) => {
                            gate = resolve
                        })
                    },
                }))
                let c = tk.client(newClient(s.url, { ioSettings: WS }))
                let queued = settle(c.wo.execute('q', 1))
                await inGate
                let stopped = s.wo.stop()
                gate(ans)
                await stopped
                let s2 = tk.server(await startServer({ port: s.port }))
                s2.wo.on('execute', (f, i, pm) => pm.resolve(f))
                assert.deepStrictEqual(await queued, { ok: true, v: 'q' })
                assert.deepStrictEqual(c.errors, ['can not connect']) //握手通過前中斷
            })
        }

        it('伺服器主動斷線(原生伺服器disconnect): hello前之排隊呼叫、其後呼叫皆disconnected by server, 不重連(伺服器只見一次連線)', async function() {
            let conns = 0
            let rs = await rawSrv((sock) => {
                conns += 1
                sock.disconnect(true)
            })
            let c = tk.client(newClient(rs.url, { ioSettings: WS }))
            let queued = await settle(c.wo.execute('q', 1))
            assert.deepStrictEqual(queued, { ok: false, e: 'disconnected by server' })
            let sub = await settle(c.wo.execute('x'))
            assert.deepStrictEqual(sub, { ok: false, e: 'disconnected by server' })
            await sleep(600) //重連延遲100~200ms: 若會重連, 此窗內必有第二次連線
            assert.strictEqual(conns, 1)
            assert.deepStrictEqual(c.errors, ['disconnected by server'])
            inVocab([queued.e, sub.e, ...c.errors])
        })

        it('伺服器主動斷線(原生伺服器於收片後disconnect): 在途與其後呼叫皆disconnected by server, 不重連', async function() {
            let conns = 0
            let rs = await rawSrv((sock) => {
                conns += 1
                sock.emit('wcv:hello', HELLO)
                sock.on('wcv:c', (meta, b, ack) => {
                    ack({ ok: true })
                    sock.disconnect(true)
                })
            })
            let c = tk.client(newClient(rs.url, { ioSettings: WS }))
            let inflight = await settle(c.wo.execute('hold', 1))
            assert.deepStrictEqual(inflight, { ok: false, e: 'disconnected by server' })
            let sub = await settle(c.wo.execute('x'))
            assert.deepStrictEqual(sub, { ok: false, e: 'disconnected by server' })
            await sleep(600)
            assert.strictEqual(conns, 1)
            assert.deepStrictEqual(c.errors, ['disconnected by server'])
            inVocab([inflight.e, sub.e, ...c.errors])
        })

        it('網路中斷(傳輸層被毀): 在途reject disconnected, 斷線後才呼叫者排隊並於重連後成功, 其後呼叫成功; 自動重連(connReconnect)、不發error', async function() {
            let s = tk.server(await startServer())
            let held = []
            s.wo.on('execute', (f, i, pm) => {
                if (f === 'hold') {
                    held.push(pm)
                    return
                }
                pm.resolve(f)
            })
            let c = tk.client(await openClient(s.url))
            let inflight = settle(c.wo.execute('hold', 1))
            await c.traces.wait((e) => e.type === 'ack')
            let cc = waitEvent(c.wo, 'connClose')
            let rec = waitEvent(c.wo, 'connReconnect')
            assert.ok(killConns(s.port) > 0)
            await cc
            let queued = settle(c.wo.execute('q', 1)) //斷線後、重連完成前: 排隊等hello
            let r = await inflight
            assert.deepStrictEqual(r, { ok: false, e: 'disconnected' })
            await rec
            assert.deepStrictEqual(await queued, { ok: true, v: 'q' })
            assert.deepStrictEqual(await settle(c.wo.execute('x')), { ok: true, v: 'x' })
            assert.deepStrictEqual(c.errors, [])
            inVocab([r.e])
        })

        it('網路中斷而停用重連(reconnection:false, timeout:0): hello前之排隊呼叫與其後呼叫皆disconnected, 發error(disconnected)一次', async function() {
            //規格: 不會再連上之傳輸中斷為終止, 排隊者與其後之呼叫須立即落定(timeout為0者無自身期限, 否則永久懸置); 與connect_error、reconnect_failed之終止同一處置
            let conns = 0
            let connected = null
            let first = new Promise((resolve) => {
                connected = resolve
            })
            let rs = await rawSrv(() => {
                conns += 1 //不送hello: 呼叫維持排隊
                connected()
            })
            let c = tk.client(newClient(rs.url, { timeout: 0, ioSettings: { transports: ['websocket'], reconnection: false } }))
            let order = []
            let inNotice = null
            c.wo.on('connClose', () => {
                order.push('connClose')
                inNotice = settle(c.wo.execute('n', 1)) //通知期間內之新呼叫: 同樣落定, 不得留在佇列
            })
            c.wo.on('error', () => order.push('error'))
            let queued = settle(c.wo.execute('q', 1))
            await first
            let limit = (p) => { //懸置者以'pending'落定而非等到案時限; 計時器用後即清
                let t = null
                let w = new Promise((resolve) => {
                    t = setTimeout(() => resolve('pending'), 5000)
                })
                return Promise.race([p, w]).finally(() => clearTimeout(t))
            }
            assert.ok(killConns(rs.port) > 0)
            assert.deepStrictEqual(await limit(queued), { ok: false, e: 'disconnected' })
            assert.notStrictEqual(inNotice, null)
            assert.deepStrictEqual(await limit(inNotice), { ok: false, e: 'disconnected' })
            let sub = await limit(settle(c.wo.execute('x')))
            assert.deepStrictEqual(sub, { ok: false, e: 'disconnected' })
            assert.deepStrictEqual(c.errors, ['disconnected'])
            assert.deepStrictEqual(order, ['connClose', 'error'])
            assert.strictEqual(conns, 1)
        })

        it('網路中斷而停用重連: 監聽者於connClose內同步close()者, 不再發error(disconnected), 呼叫仍disconnected', async function() {
            let connected = null
            let first = new Promise((resolve) => {
                connected = resolve
            })
            let rs = await rawSrv(() => connected())
            let c = tk.client(newClient(rs.url, { timeout: 0, ioSettings: { transports: ['websocket'], reconnection: false } }))
            let closed = waitEvent(c.wo, 'connClose')
            c.wo.on('connClose', () => {
                c.wo.close()
            })
            let queued = settle(c.wo.execute('q', 1))
            await first
            assert.ok(killConns(rs.port) > 0)
            await closed
            assert.deepStrictEqual(await queued, { ok: false, e: 'disconnected' })
            assert.deepStrictEqual(await settle(c.wo.execute('x')), { ok: false, e: 'disconnected' })
            assert.deepStrictEqual(c.errors, [])
        })

        it('握手被拒(permission denied): 排隊與其後呼叫皆permission denied, 客戶端永久關閉不再重試(verifyConn之connect只被呼叫一次; 允許之行為改變3)', async function() {
            let calls = 0
            let s = tk.server(await startServer({
                verifyConn: (o) => {
                    if (o.apiType === 'connect') {
                        calls += 1
                    }
                    return false
                },
            }))
            let c = tk.client(newClient(s.url))
            let opened = 0
            c.wo.on('connOpen', () => {
                opened += 1
            })
            let queued = await settle(c.wo.execute('q', 1))
            assert.deepStrictEqual(queued, { ok: false, e: 'permission denied' })
            let sub = await settle(c.wo.execute('x'))
            assert.deepStrictEqual(sub, { ok: false, e: 'permission denied' })
            await sleep(800) //重連延遲100~200ms: 若會重試, 此窗內必有第二次握手
            assert.strictEqual(calls, 1)
            assert.strictEqual(opened, 0)
            assert.deepStrictEqual(c.errors, ['permission denied'])
            assert.deepStrictEqual(s.conn.ids, [])
            inVocab([queued.e, sub.e, ...c.errors])
        })

    })

    describe('其餘入口與生命週期之接線(T1、T2、T7、T8; 外審指出之可存活改法逐項釘住)', function() {

        it('stop()同一同步堆疊內之pushAll/pushTo → reject disconnected, 對端收不到任何片(同改前: stop同步設定停止閘門)', async function() {
            let s = tk.server(await startServer())
            let sock = await rawOpen(s.url)
            let got = []
            sock.on('wcv:c', (meta, b, ack) => {
                got.push(meta)
                ack({ ok: true })
            })
            let ids = await waitConns(s, (a) => a.length === 1)
            let st = s.wo.stop() //不await: 核心之stopSessions於微任務才生效
            let p1 = settle(s.wo.pushAll('x'))
            let p2 = settle(s.wo.pushTo(ids[0], 'y'))
            assert.deepStrictEqual(await p1, { ok: false, e: 'disconnected' })
            assert.deepStrictEqual(await p2, { ok: false, e: 'disconnected' })
            await st
            await sleep(100) //否定斷言之觀察窗
            assert.strictEqual(got.length, 0)
        })

        it('伺服器主動斷線之通知期間內監聽者同步close(): 其後之呼叫仍reject disconnected by server(終態先於通知確立, 同改前)', async function() {
            let s = tk.server(await startServer())
            s.wo.on('execute', () => {}) //永不落定: 在途呼叫
            let c = tk.client(await openClient(s.url))
            let closed = false
            c.wo.on('connClose', () => {
                closed = true
                c.wo.close() //通知期間內同步close()
            })
            let inflight = settle(c.wo.execute('f', 1))
            await waitConns(s, (a) => a.length === 1)
            await sleep(100)
            await s.wo.stop()
            assert.deepStrictEqual(await inflight, { ok: false, e: 'disconnected by server' })
            assert.ok(closed)
            assert.deepStrictEqual(await settle(c.wo.execute('f', 2)), { ok: false, e: 'disconnected by server' })
            assert.deepStrictEqual(await settle(c.wo.push('z')), { ok: false, e: 'disconnected by server' })
        })

        it('reconnect_failed(重連次數耗盡): 客戶端永久關閉並發error(disconnected), 其後之呼叫reject disconnected', async function() {
            let rs = await rawSrv((sock) => {
                sock.emit('wcv:hello', HELLO)
            })
            let c = tk.client(newClient(rs.url, { ioSettings: { transports: ['websocket'], reconnectionAttempts: 2, reconnectionDelay: 50, reconnectionDelayMax: 100 } }))
            await waitEvent(c.wo, 'connOpen')
            let er = waitEvent(c.wo, 'error', (m) => m === 'disconnected')
            //伺服器消失而非主動斷線(不送namespace之disconnect封包): 先停止監聽再關閉engine, 客戶端見transport close且重連皆失敗
            rs.io.httpServer.close()
            rs.io.engine.close()
            assert.deepStrictEqual(await er, ['disconnected'])
            assert.deepStrictEqual(await settle(c.wo.execute('f', 1)), { ok: false, e: 'disconnected' })
            assert.deepStrictEqual(c.errors, ['can not connect', 'disconnected']) //第一次重連失敗, 次數用盡
            inVocab(c.errors)
        })

        it('核心之永久關閉(hello之v不符) → 轉接層停止傳輸: 原生伺服器見到該連線被客戶端中斷', async function() {
            let disc = null
            let gotDisc = new Promise((resolve) => {
                disc = resolve
            })
            let rs = await rawSrv((sock) => {
                sock.on('disconnect', (reason) => disc(reason))
                sock.emit('wcv:hello', { ...HELLO, v: PROTOCOL_VERSION + 1 })
            })
            let c = tk.client(newClient(rs.url))
            assert.deepStrictEqual(await settle(c.wo.execute('f', 1)), { ok: false, e: 'protocol version mismatch' })
            let reason = await gotDisc //未停止傳輸者客戶端仍連著, 伺服器不會見到disconnect
            assert.strictEqual(typeof reason, 'string')
        })

        it('wcv:err: code不符(非partial expired)者不使呼叫落定, 其後正常回覆仍使之resolve', async function() {
            let rs = await rawSrv((sock) => {
                sock.emit('wcv:hello', HELLO)
                sock.on('wcv:c', (meta, bytes, ack) => {
                    ack({ ok: true })
                    let env = decodeEnvelope(new Uint8Array(bytes))
                    sock.emit('wcv:err', { id: env.id, code: 'other' })
                    setTimeout(() => {
                        let enc = encodeEnvelope({ t: 'res', id: env.id, state: 'success', output: 'late-ok' })
                        sock.emit('wcv:c', { id: env.id, seq: 0, total: 1 }, Buffer.from(enc.bytes), () => {})
                    }, 300)
                })
            })
            let c = tk.client(newClient(rs.url))
            assert.deepStrictEqual(await settle(c.wo.execute('f', 1)), { ok: true, v: 'late-ok' })
            assert.deepStrictEqual(c.errors, [])
        })

        it('verifyConn之query與headers取自握手之真實值(網址之query、extraHeaders)', async function() {
            let seen = []
            let s = tk.server(await startServer({
                verifyConn: (o) => {
                    seen.push(o)
                    return true
                },
            }))
            s.wo.on('execute', (f, i, pm) => pm.resolve(f))
            let c = tk.client(newClient(`${s.url}/?qa=v1`, { ioSettings: { transports: ['websocket'], extraHeaders: { 'x-probe': 'p1' } } }))
            assert.strictEqual(await c.wo.execute('f'), 'f')
            let cn = seen.find((o) => o.apiType === 'connect')
            assert.strictEqual(cn.query.qa, 'v1')
            assert.strictEqual(cn.headers['x-probe'], 'p1')
            let ex = seen.find((o) => o.apiType === 'execute')
            assert.strictEqual(ex.query.qa, 'v1') //逐則驗證沿用握手時之query與headers
            assert.strictEqual(ex.headers['x-probe'], 'p1')
        })

        it('pathPolling自訂路徑: 兩端同路徑可往返, 預設路徑之連線被拒', async function() {
            let s = tk.server(await startServer({ pathPolling: '/cs/io' }))
            s.wo.on('execute', (f, i, pm) => pm.resolve(f))
            let c = tk.client(await openClient(s.url, { pathPolling: '/cs/io' }))
            assert.strictEqual(await c.wo.execute('f'), 'f')
            let sock = ioClient(s.url, { forceNew: true, reconnection: false, transports: ['websocket'], path: '/socket.io' })
            socks.push(sock)
            let [err] = await waitEvent(sock, 'connect_error')
            assert.ok(err instanceof Error)
        })

    })

    describe('核心之輸入與終態約定經轉接層仍成立(T4、T5、T7)', function() {

        it('資料於呼叫當下即編碼: 呼叫後改動原物件, 對端收到者仍為呼叫當下之內容(execute、push、pushTo、pushAll、pm.resolve)', async function() {
            let s = tk.server(await startServer())
            let got = {}
            s.wo.on('execute', (f, input, pm) => {
                got.execute = input
                let out = { v: [1], b: new Uint8Array(4).fill(1) }
                pm.resolve(out)
                out.v[0] = 2
                out.b.fill(2)
            })
            s.wo.on('clientPush', (data) => {
                got.push = data
            })
            let c = tk.client(await openClient(s.url))
            let served = []
            c.wo.on('serverPush', (data) => served.push(data))
            let send = async (fn) => {
                let v = { v: [1], b: new Uint8Array(4).fill(1) }
                let p = fn(v)
                v.v[0] = 2
                v.b.fill(2)
                v.added = true
                return await p
            }
            got.resolve = await send((v) => c.wo.execute('f', v))
            await send((v) => c.wo.push(v))
            await send((v) => s.wo.pushTo(s.conn.ids[0], v))
            await send((v) => s.wo.pushAll(v))
            let plain = (v) => ({ ...v, b: [...v.b] })
            let expect = { v: [1], b: [1, 1, 1, 1] }
            assert.deepStrictEqual(Object.fromEntries(Object.entries(got).map(([k, v]) => [k, plain(v)])), { execute: expect, resolve: expect, push: expect })
            assert.deepStrictEqual(served.map(plain), [expect, expect])
        })

        it('verifyConn之query、headers每次為各自之副本: 於某次改動不影響同一連線之其後各次', async function() {
            let seen = []
            let s = tk.server(await startServer({
                verifyConn: ({ apiType, query, headers }) => {
                    seen.push([apiType, 'x-added' in headers, 'x-added' in query])
                    headers['x-added'] = '1'
                    query['x-added'] = '1'
                    return true
                },
            }))
            s.wo.on('execute', (f, i, pm) => pm.resolve(f))
            let c = tk.client(await openClient(s.url))
            await c.wo.execute('f')
            await c.wo.execute('f')
            assert.deepStrictEqual(seen, [['connect', false, false], ['execute', false, false], ['execute', false, false]])
        })

        it('握手前getToken失敗: 於error監聽者內同步close()者, 其後之呼叫仍為getToken failed', async function() {
            let s = tk.server(await startServer())
            let c = tk.client(newClient(s.url, {
                getToken: () => {
                    throw new Error('x')
                },
            }))
            c.wo.on('error', () => {
                c.wo.close()
            })
            await waitEvent(c.wo, 'error')
            assert.deepStrictEqual(await settle(c.wo.execute('f')), { ok: false, e: 'getToken failed' })
            assert.deepStrictEqual(c.errors, ['getToken failed'])
        })

    })

    describe('事件介面(T5): 實例為Evem, on可帶context、once只觸發一次、壞監聽者不影響其餘', function() {

        it('伺服端與客戶端之on(event, fn, context)之this為context; once只觸發一次; 一個監聽者拋錯不使行程結束且其餘監聽者照常', async function() {
            let s = tk.server(await startServer())
            let ctx = { k: 1 }
            let hits = []
            s.wo.once('connChange', function() {
                hits.push(['once', this === s.wo])
            })
            s.wo.on('connChange', function() {
                hits.push(['on', this === ctx])
            }, ctx)
            s.wo.on('connChange', () => {
                throw new Error('listener bug')
            })
            let good = []
            s.wo.on('connChange', (ids) => good.push(ids.length))
            tk.client(await openClient(s.url))
            await waitConns(s, (a) => a.length === 1)
            tk.client(await openClient(s.url))
            await waitConns(s, (a) => a.length === 2)
            assert.deepStrictEqual(hits.filter((h) => h[0] === 'once'), [['once', true]])
            assert.ok(hits.filter((h) => h[0] === 'on').length >= 2)
            assert.ok(hits.filter((h) => h[0] === 'on').every((h) => h[1] === true))
            assert.ok(good.length >= 2)
            //壞監聽者之錯誤只經error事件(固定詞彙)通報, 不外洩例外文字
            assert.ok(s.errors.every((m) => ERR_CODES.includes(m)), JSON.stringify(s.errors))
        })

    })

})
