import assert from 'assert'
import ioClient, { Socket } from 'socket.io-client'
import { startServer, startRawServer, openClient, newClient, createTracker, waitEvent, waitConns, killConns } from './tools/harness.mjs'
import { encodeEnvelope, splitBytes } from 'w-conver-core/src/WConvercr.mjs'


//對應 4.2-2 hello、4.2-5 送出前提(不自動重送)、4.2-6 斷線清空、4.1 connOpen/connClose/connReconnect、N17、N25


//rawSend, 以原生socket.io-client送一片(測試直接操作協定)
function rawSend(sock, meta, bytes) {
    return new Promise((resolve) => {
        sock.emit('wcv:c', meta, bytes, (r) => resolve(r))
    })
}


//WS, 只用websocket: 伺服器以disconnect(true)收場之案若仍在輪詢傳輸, engine.io會留下內部30秒計時器(上游行為, 見sgud經驗)
let WS = { transports: ['websocket'], reconnectionDelay: 100, reconnectionDelayMax: 200 }


async function rawConnect(url) {
    let sock = ioClient(url, { forceNew: true, reconnection: false, transports: ['websocket'] })
    let [hello] = await waitEvent(sock, 'wcv:hello')
    return { sock, hello }
}


describe('api-connection', function() {
    let tk = createTracker()
    let raws = []
    beforeEach(() => {
        raws = []
        tk.begin()
    })
    afterEach(async () => {
        for (let r of raws) {
            await r()
        }
        await tk.end()
    })

    it('在途斷線(傳輸層) → reject disconnected; 重連後不補送(伺服器execute計數不增); 發connReconnect', async function() {
        let s = tk.server(await startServer())
        let n = 0
        let held = []
        s.wo.on('execute', (f, i, pm) => {
            n += 1
            if (f === 'hold') {
                held.push(pm)
                return
            }
            pm.resolve(f)
        })
        let c = tk.client(await openClient(s.url))
        let p = c.wo.execute('hold', 1)
        await c.traces.wait((e) => e.type === 'ack')
        assert.strictEqual(n, 1)
        let closes = []
        c.wo.on('connClose', (r) => closes.push(r))
        let rec = waitEvent(c.wo, 'connReconnect')
        assert.ok(killConns(s.port) > 0)
        await assert.rejects(p, (e) => e === 'disconnected')
        await rec
        assert.strictEqual(closes.length, 1)
        //重連後可正常呼叫, 而先前之hold未被補送
        assert.strictEqual(await c.wo.execute('again', 1), 'again')
        assert.strictEqual(n, 2)
        //先前之pm落定 → 已斷線之連線: 丟棄
        held[0].resolve('late')
        await s.traces.wait((e) => e.type === 'reply-dropped')
        assert.deepStrictEqual(c.errors, [])
    })

    it('斷線後殘片清空, 他連線不可續接(修 中1、N12)', async function() {
        let s = tk.server(await startServer())
        s.wo.on('execute', (f, i, pm) => pm.resolve(f))
        let enc = encodeEnvelope({ t: 'req', id: 'abcSPLICE', func: 'f', input: 'x'.repeat(40 * 1024), authorization: '' })
        let parts = splitBytes(enc.bytes, 16 * 1024) //非末片須達最小片長(16384): 兩片皆為完整片長, 第二片之拒收才是因不可續接
        assert.ok(parts.length >= 3)
        let a = await rawConnect(s.url)
        raws.push(async () => a.sock.close())
        let r0 = await rawSend(a.sock, { id: 'abcSPLICE', seq: 0, total: parts.length }, parts[0])
        assert.deepStrictEqual(r0, { ok: true })
        a.sock.close()
        await waitConns(s, (ids) => ids.length === 0)
        let b = await rawConnect(s.url)
        raws.push(async () => b.sock.close())
        let r1 = await rawSend(b.sock, { id: 'abcSPLICE', seq: 1, total: parts.length }, parts[1])
        assert.deepStrictEqual(r1, { ok: false, code: 'protocol error' })
    })

    //落定碼(4.2-5、4.3之表、4.6): 在途者(execute、push、排隊中者)一律disconnected;
    //'disconnected by server'只見於error事件(4.1)與其後之新呼叫(4.3之表; 不自動重連)
    it('伺服器主動斷線(stop) → error(disconnected by server)＋connClose; 在途execute與push皆reject disconnected by server; 其後呼叫reject disconnected by server', async function() {
        let pushSeen
        let seen = new Promise((resolve) => {
            pushSeen = resolve
        })
        //push之驗證懸住 → 末片不ack, push停在在途
        let s = tk.server(await startServer({
            verifyConn: (o) => {
                if (o.apiType !== 'push') {
                    return true
                }
                pushSeen()
                return new Promise(() => {})
            },
        }))
        s.wo.on('execute', () => {})
        let c = tk.client(await openClient(s.url))
        let p = c.wo.execute('hold', 1).then(() => 'resolved', (e) => e)
        await c.traces.wait((e) => e.type === 'ack')
        let q = c.wo.push('data').then(() => 'resolved', (e) => e)
        await seen
        let cl = waitEvent(c.wo, 'connClose')
        await s.wo.stop()
        let [reason] = await cl
        assert.strictEqual(reason, 'disconnected by server') //改前'io server disconnect': connClose之reason改為w-conver-core之ERR_CODES詞彙(允許之行為改變2)
        assert.deepStrictEqual(await Promise.all([p, q]), ['disconnected by server', 'disconnected by server']) //改前['disconnected','disconnected'](允許之行為改變2)
        assert.deepStrictEqual(c.errors, ['disconnected by server'])
        await assert.rejects(c.wo.execute('x'), (e) => e === 'disconnected by server')
        await assert.rejects(c.wo.push('x'), (e) => e === 'disconnected by server')
    })

    it('hello前伺服器主動斷線 → 排隊中之呼叫reject disconnected by server; error(disconnected by server); 其後呼叫reject disconnected by server', async function() {
        let raw = await startRawServer((sock) => {
            sock.disconnect(true)
        })
        raws.push(raw.close)
        let c = tk.client(newClient(raw.url, { ioSettings: WS }))
        let ps = [c.wo.execute('f', 1), c.wo.push('p')].map((x) => x.then(() => 'resolved', (e) => e))
        assert.deepStrictEqual(await Promise.all(ps), ['disconnected by server', 'disconnected by server']) //改前['disconnected','disconnected']: 排隊與其後之呼叫同一個終態原因(會期永久關閉於'disconnected by server'; README Breaking changes #10)
        assert.deepStrictEqual(c.errors, ['disconnected by server'])
        await assert.rejects(c.wo.execute('f', 2), (e) => e === 'disconnected by server')
    })

    it('伺服器因協定違規累計3次斷線 → 在途reject disconnected by server; error(disconnected by server)(4.2-7)', async function() {
        let s = tk.server(await startServer())
        s.wo.on('execute', () => {})
        let c = tk.client(await openClient(s.url, { ioSettings: WS }))
        let p = c.wo.execute('hold', 1).then(() => 'resolved', (e) => e)
        await c.traces.wait((e) => e.type === 'ack')
        //改寫本案送出之片段meta(seq等於total)造出違規; socket.io-client本機事件不經emit, 不受影響
        let ori = Socket.prototype.emit
        Socket.prototype.emit = function(ev, meta, ...rest) {
            let m = ev === 'wcv:c' ? { ...meta, seq: meta.total } : meta
            return ori.call(this, ev, m, ...rest)
        }
        try {
            let cl = waitEvent(c.wo, 'connClose')
            let bad = ['a', 'b', 'c'].map((x) => c.wo.push(x).then(() => 'resolved', (e) => e))
            let [reason] = await cl
            assert.strictEqual(reason, 'disconnected by server') //改前'io server disconnect'(connClose之reason改為ERR_CODES詞彙; 允許之行為改變2)
            //被拒之片: 否定ack與斷線封包同批到達時, 斷線處理先於ack代碼之非同步落定, 故兩值皆可; 改前為'protocol error'或'disconnected', 現為'protocol error'或'disconnected by server'(在途於伺服器主動斷線時之落定值; 允許之行為改變2)
            let got = await Promise.all(bad)
            assert.ok(got.every((v) => v === 'protocol error' || v === 'disconnected by server'), JSON.stringify(got))
        }
        finally {
            Socket.prototype.emit = ori
        }
        assert.strictEqual(await p, 'disconnected by server') //改前'disconnected'(允許之行為改變2)
        assert.deepStrictEqual(c.errors, ['disconnected by server'])
        assert.deepStrictEqual(s.errors, ['protocol error'])
    })

    it('伺服器stop時之伺服器端在途(pushTo) → reject disconnected; stop發trace stop{inflight}', async function() {
        let s = tk.server(await startServer({ chunkBytes: 16 * 1024 }))
        s.wo.on('execute', () => {})
        let c = tk.client(await openClient(s.url, { chunkBytes: 16 * 1024 }))
        let ids = await waitConns(s, (a) => a.length === 1)
        let pc = c.wo.execute('hold', 1).then(() => 'resolved', (e) => e)
        await c.traces.wait((e) => e.type === 'ack')
        let p = s.wo.pushTo(ids[0], 'z'.repeat(2 * 1024 * 1024))
        let st = s.wo.stop()
        await assert.rejects(p, (e) => e === 'disconnected')
        await st
        let ev = s.traces.evs.find((e) => e.type === 'stop')
        assert.ok(ev && ev.inflight >= 1)
        assert.strictEqual(await pc, 'disconnected by server') //改前'disconnected'(伺服器停止時客戶端在途之落定值; 允許之行為改變2)
    })

    it('hello前之呼叫排隊, 收到hello後送出', async function() {
        let s = tk.server(await startServer())
        s.wo.on('execute', (f, i, pm) => pm.resolve(i + 1))
        let c = tk.client(newClient(s.url))
        //建構後立即呼叫(尚未連線)
        let ps = [c.wo.execute('f', 1), c.wo.execute('f', 2), c.wo.push('p')]
        let r = await Promise.all(ps)
        assert.deepStrictEqual(r.slice(0, 2), [2, 3])
    })

    it('hello之v不符 → error(protocol version mismatch), 在途與其後呼叫reject protocol version mismatch', async function() {
        let raw = await startRawServer((sock) => {
            sock.emit('wcv:hello', { v: 1, chunkBytes: 512 * 1024, maxMessageBytes: 1024 * 1024 })
        })
        raws.push(raw.close)
        let c = tk.client(newClient(raw.url))
        let p = c.wo.execute('f', 1)
        await assert.rejects(p, (e) => e === 'protocol version mismatch')
        assert.ok(c.errors.includes('protocol version mismatch'))
        await assert.rejects(c.wo.execute('f', 1), (e) => e === 'protocol version mismatch')
    })

    it('hello之欄位無效(chunkBytes 0、maxMessageBytes < chunkBytes) → protocol version mismatch', async function() {
        for (let h of [{ v: 2, chunkBytes: 0, maxMessageBytes: 10 }, { v: 2, chunkBytes: 1024, maxMessageBytes: 10 }, { v: 2 }, null]) {
            let raw = await startRawServer((sock) => {
                sock.emit('wcv:hello', h)
            })
            let c = newClient(raw.url)
            await assert.rejects(c.wo.execute('f', 1), (e) => e === 'protocol version mismatch')
            await c.wo.close()
            await raw.close()
        }
    })

    it('連到不送hello之伺服器(如1.x) → ackTimeoutMs後 protocol version mismatch 並關閉', async function() {
        let raw = await startRawServer(() => {})
        raws.push(raw.close)
        let c = tk.client(newClient(raw.url, { ackTimeoutMs: 1000 }))
        await assert.rejects(c.wo.execute('f', 1), (e) => e === 'protocol version mismatch')
        assert.deepStrictEqual(c.errors, ['protocol version mismatch'])
    })

    it('遠端偽造之socket事件 error、reconnect 不觸發本套件之 error、connReconnect(修 N25)', async function() {
        let got = []
        let raw = await startRawServer((sock) => {
            sock.emit('error', 'forged')
            sock.emit('reconnect', 1) //connect_error 為socket.io保留名, 伺服器端無法送出
            sock.emit('wcv:hello', { v: 2, chunkBytes: 512 * 1024, maxMessageBytes: 1024 * 1024 })
            sock.on('wcv:c', (meta, bytes, ack) => {
                got.push(meta)
                ack({ ok: true })
            })
        })
        raws.push(raw.close)
        let c = tk.client(newClient(raw.url))
        let recs = 0
        c.wo.on('connReconnect', () => {
            recs += 1
        })
        //push 於全部片段ack後resolve: 偽造事件先於hello到達, 故此時皆已處理
        await c.wo.push('x')
        assert.strictEqual(got.length, 1)
        assert.deepStrictEqual(c.errors, [])
        assert.strictEqual(recs, 0)
    })

    it('connOpen於連線時發出; connChange傳副本陣列(修 N24)', async function() {
        let s = tk.server(await startServer())
        let got = []
        s.wo.on('connChange', (ids) => {
            got.push([...ids])
            ids.push('mutated') //改寫收到之陣列不影響伺服器內部狀態
        })
        let last = () => got[got.length - 1] || []
        let until = async (cond) => {
            if (!cond()) {
                await waitEvent(s.wo, 'connChange', () => cond())
            }
        }
        tk.client(await openClient(s.url))
        await until(() => last().length === 1)
        tk.client(await openClient(s.url))
        await until(() => last().length === 2)
        assert.ok(!last().includes('mutated'))
    })

})
