import assert from 'assert'
import ioClient from 'socket.io-client'
import { encodeEnvelope } from 'w-conver-core/src/WConvercr.mjs'
import { startServer, startRawServer, openClient, newClient, createTracker, waitEvent, waitConns } from './tools/harness.mjs'
import { snapshotProto } from './tools/chunkVectors.mjs'


//對應 4.2-6 組裝檢查(經真socket)、4.2-7 違規3次斷線(D2)、4.2-8 封包守門(附件數、事件名、BINARY_ACK、namespace)、N15(客戶端收畸形片)


let K16 = 16 * 1024


function rawSend(sock, meta, ...payload) {
    return new Promise((resolve) => {
        sock.emit('wcv:c', meta, ...payload, (r) => resolve(r))
    })
}


async function rawConnect(url) {
    let sock = ioClient(url, { forceNew: true, reconnection: false, transports: ['websocket'] })
    await waitEvent(sock, 'wcv:hello')
    return sock
}


describe('api-protocol-malformed', function() {
    let tk = createTracker()
    let socks = []
    beforeEach(() => {
        socks = []
        tk.begin()
    })
    afterEach(async () => {
        for (let k of socks) {
            k.close()
        }
        await tk.end()
    })

    async function srv() {
        let s = tk.server(await startServer({ chunkBytes: K16, maxMessageBytes: 4 * K16 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(f))
        return s
    }

    async function raw(s) {
        let k = await rawConnect(s.url)
        socks.push(k)
        return k
    }

    let one = Buffer.from([1, 2, 3])
    let full = Buffer.alloc(K16, 1) //多片訊息之非末片: 須達協定之最小片長(16384)
    let VEC = [
        ['seq為Infinity(JSON為null)', { id: 'a1', seq: Infinity, total: 1 }, one, 'protocol error'],
        ['seq為-1', { id: 'a1', seq: -1, total: 1 }, one, 'protocol error'],
        ['seq為1.5', { id: 'a1', seq: 1.5, total: 2 }, one, 'protocol error'],
        ['seq為\'\'', { id: 'a1', seq: '', total: 1 }, one, 'protocol error'],
        ['total為0', { id: 'a1', seq: 0, total: 0 }, one, 'protocol error'],
        ['total超過上限', { id: 'a1', seq: 0, total: 5 }, one, 'message too large'],
        ['total近2^32', { id: 'a1', seq: 0, total: 4294967295 }, one, 'message too large'],
        ['seq ≥ total', { id: 'a1', seq: 1, total: 1 }, one, 'protocol error'],
        ['新id之seq非0', { id: 'a1', seq: 1, total: 2 }, one, 'protocol error'],
        ['非末片短於最小片長', { id: 'a1', seq: 0, total: 2 }, Buffer.alloc(K16 - 1, 1), 'protocol error'],
        ['酬載非二進位', { id: 'a1', seq: 0, total: 1 }, 'text', 'protocol error'],
        ['酬載為空', { id: 'a1', seq: 0, total: 1 }, Buffer.alloc(0), 'protocol error'],
        ['酬載超過chunkBytes', { id: 'a1', seq: 0, total: 1 }, Buffer.alloc(K16 + 1), 'protocol error'],
        ['meta為null', null, one, 'protocol error'],
        ['meta為陣列', [1], one, 'protocol error'],
        ['id含\'|\'', { id: 'a|b', seq: 0, total: 1 }, one, 'protocol error'],
        ['id為65字元', { id: 'a'.repeat(65), seq: 0, total: 1 }, one, 'protocol error'],
        ['id非字串', { id: 5, seq: 0, total: 1 }, one, 'protocol error'],
        ['組完之位元組非封套', { id: 'a1', seq: 0, total: 1 }, one, 'protocol error'],
    ]

    for (let [name, meta, payload, code] of VEC) {
        it(`畸形片段: ${name} → ack {ok:false, code:'${code}'}, 伺服器存活`, async function() {
            let s = await srv()
            let k = await raw(s)
            assert.deepStrictEqual(await rawSend(k, meta, payload), { ok: false, code })
            let ev = s.traces.evs.find((e) => e.type === 'protocol-violation')
            assert.ok(ev && ev.count === 1)
            let c = tk.client(await openClient(s.url))
            assert.strictEqual(await c.wo.execute('alive'), 'alive')
        })
    }

    it('重複片(含重複最後一片之前一片)、亂序 → protocol error; 他連線之組裝不受影響', async function() {
        let s = await srv()
        let enc = encodeEnvelope({ t: 'req', id: 'dup1', func: 'f', input: 'z'.repeat(2 * K16), authorization: '' })
        let b = Buffer.from(enc.bytes)
        let parts = [b.subarray(0, K16), b.subarray(K16, 2 * K16), b.subarray(2 * K16)]
        let k = await raw(s)
        assert.deepStrictEqual(await rawSend(k, { id: 'dup1', seq: 0, total: 3 }, parts[0]), { ok: true })
        assert.deepStrictEqual(await rawSend(k, { id: 'dup1', seq: 0, total: 3 }, parts[0]), { ok: false, code: 'protocol error' })
        let k2 = await raw(s)
        assert.deepStrictEqual(await rawSend(k2, { id: 'dup2', seq: 0, total: 3 }, parts[0]), { ok: true })
        assert.deepStrictEqual(await rawSend(k2, { id: 'dup2', seq: 2, total: 3 }, parts[2]), { ok: false, code: 'protocol error' })
    })

    it('id為__proto__、constructor等之完整請求 → 正常執行, 原型鏈無新鍵(修 中1、N31)', async function() {
        let snap = snapshotProto()
        let s = await srv()
        let k = await raw(s)
        for (let id of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']) {
            let enc = encodeEnvelope({ t: 'req', id, func: 'echo-' + id, input: 1, authorization: '' })
            let got = waitEvent(k, 'wcv:c')
            assert.deepStrictEqual(await rawSend(k, { id, seq: 0, total: 1 }, Buffer.from(enc.bytes)), { ok: true })
            let [meta, , ack] = await got
            assert.strictEqual(meta.id, id)
            ack({ ok: true })
        }
        assert.deepStrictEqual(snapshotProto(), snap)
    })

    it('違規累計3次 → 伺服器斷線＋error(protocol error); 超量拒收不計違規', async function() {
        let s = await srv()
        let k = await raw(s)
        let dis = waitEvent(k, 'disconnect')
        assert.strictEqual((await rawSend(k, null, one)).code, 'protocol error')
        assert.strictEqual((await rawSend(k, null, one)).code, 'protocol error')
        assert.deepStrictEqual(s.errors, [])
        k.emit('wcv:c', null, one, () => {})
        let [reason] = await dis
        assert.strictEqual(reason, 'io server disconnect')
        assert.deepStrictEqual(s.errors, ['protocol error'])
        assert.ok(s.traces.evs.some((e) => e.type === 'protocol-violation' && e.count === 3))
    })

    it('超量拒收(too many pending)不計違規', async function() {
        let s = tk.server(await startServer({ chunkBytes: K16, maxPendingPerConn: 1 }))
        let k = await raw(s)
        assert.deepStrictEqual(await rawSend(k, { id: 'p1', seq: 0, total: 2 }, full), { ok: true })
        for (let n = 0; n < 4; n++) {
            assert.deepStrictEqual(await rawSend(k, { id: 'p' + (n + 2), seq: 0, total: 2 }, full), { ok: false, code: 'too many pending' })
        }
        assert.ok(k.connected)
        assert.ok(!s.traces.evs.some((e) => e.type === 'protocol-violation'))
        assert.ok(s.traces.evs.some((e) => e.type === 'over-budget' && e.scope === 'conn'))
    })

    it('wcv:c 無ack函數 → 伺服器不崩潰', async function() {
        let s = await srv()
        let k = await raw(s)
        k.emit('wcv:c', { id: 'n1', seq: 0, total: 1 }, one)
        let c = tk.client(await openClient(s.url))
        assert.strictEqual(await c.wo.execute('alive'), 'alive')
    })

    for (let [name, send] of [
        ['BINARY_EVENT附件數2', (k) => k.emit('wcv:c', { id: 'b1', seq: 0, total: 1 }, one, one, () => {})],
        ['BINARY_EVENT附件數1000', (k) => k.emit('wcv:c', { id: 'b1', seq: 0, total: 1 }, ...Array.from({ length: 1000 }, () => one), () => {})],
        ['非wcv:c之二進位事件', (k) => k.emit('other', one)],
        ['BINARY_ACK', (k) => k.io.engine.write('61-0[{"_placeholder":true,"num":0}]')],
        ['他namespace之二進位事件', (k) => k.io.engine.write('51-/admin,["wcv:c",{"_placeholder":true,"num":0}]')],
    ]) {
        it(`封包守門: ${name} → 於緩衝附件前斷線＋error(protocol error), 伺服器存活`, async function() {
            let s = await srv()
            let k = await raw(s)
            let dis = waitEvent(k, 'disconnect')
            send(k)
            let [reason] = await dis
            assert.strictEqual(reason, 'transport close')
            assert.deepStrictEqual(s.errors, ['protocol error'])
            //改前code為'packet'、count為3之單一事件; 封包守門改與核心共用同一違規計數, 事件為核心之'protocol error'並累計至3(規則帳本T3: 守門與核心共用同一違規計數)
            assert.ok(s.traces.evs.some((e) => e.type === 'protocol-violation' && e.code === 'protocol error' && e.count === 3))
            let c = tk.client(await openClient(s.url))
            assert.strictEqual(await c.wo.execute('alive'), 'alive')
        })
    }

    it('客戶端收畸形片段(N15): ack錯誤碼, 累計3次 → error(protocol error)、呼叫reject protocol error, 不崩潰', async function() {
        let acks = []
        let gotTwo = null
        let twoAcks = new Promise((resolve) => {
            gotTwo = resolve
        })
        let rs = await startRawServer((sock) => {
            sock.emit('wcv:hello', { v: 2, chunkBytes: K16, maxMessageBytes: 4 * K16 })
            sock.on('wcv:c', (meta, b, ack) => {
                //收到客戶端之請求後回送畸形片段
                ack({ ok: true })
                for (let m of [null, { id: 'x|y', seq: 0, total: 1 }, { id: 'z', seq: 0, total: 0 }]) {
                    sock.emit('wcv:c', m, one, (r) => {
                        acks.push(r)
                        if (acks.length >= 2) {
                            gotTwo()
                        }
                    })
                }
            })
        })
        let c = tk.client(newClient(rs.url))
        try {
            await assert.rejects(c.wo.execute('f', 1), (e) => e === 'protocol error')
            assert.ok(c.errors.includes('protocol error'))
            await twoAcks
            assert.deepStrictEqual(acks.slice(0, 2).map((r) => r && r.code), ['protocol error', 'protocol error'])
        }
        finally {
            await c.wo.close()
            await rs.close()
        }
    })

    it('客戶端收完整而封套不合之訊息(t非res/push/err、封套id與片段id不同、無法解碼) → 各ack protocol error, 累計3次 → error(protocol error)', async function() {
        //規格: 伺服器只送res、push、err且封套id須與片段id相同, 不合者回拒絕並計違規(4.2-6、4.2-7 違規3次斷線)
        let acks = []
        let gotThree = null
        let threeAcks = new Promise((resolve) => {
            gotThree = resolve
        })
        let bad = [
            [{ id: 'e1', seq: 0, total: 1 }, Buffer.from(encodeEnvelope({ t: 'req', id: 'e1', func: 'f', input: 1, authorization: '' }).bytes)],
            [{ id: 'e2', seq: 0, total: 1 }, Buffer.from(encodeEnvelope({ t: 'res', id: 'zz', state: 'success', output: 1 }).bytes)],
            [{ id: 'e3', seq: 0, total: 1 }, one],
        ]
        let rs = await startRawServer((sock) => {
            sock.emit('wcv:hello', { v: 2, chunkBytes: K16, maxMessageBytes: 4 * K16 })
            for (let [m, b] of bad) {
                sock.emit('wcv:c', m, b, (r) => {
                    acks.push(r)
                    if (acks.length === 3) {
                        gotThree()
                    }
                })
            }
        })
        let c = tk.client(newClient(rs.url))
        try {
            await threeAcks
            assert.deepStrictEqual(acks, [{ ok: false, code: 'protocol error' }, { ok: false, code: 'protocol error' }, { ok: false, code: 'protocol error' }])
            await c.traces.wait((e) => e.type === 'protocol-violation' && e.count === 3, 5000)
            assert.deepStrictEqual(c.traces.evs.filter((e) => e.type === 'protocol-violation').map((e) => e.count), [1, 2, 3])
            assert.deepStrictEqual(c.errors, ['protocol error'])
            await assert.rejects(c.wo.execute('f', 1), (e) => e === 'protocol error')
        }
        finally {
            await c.wo.close()
            await rs.close()
        }
    })

    it('客戶端收t:\'err\'封套: code屬ACK_CODES → 該execute以該碼reject; 不屬 → protocol error(不回顯未知碼、不計違規)', async function() {
        //規格: 伺服器以err封套回報拒收碼, 客戶端只採ACK_CODES內之碼(4.2-5、4.3 固定詞彙)
        let codes = ['too many pending', 'SECRET-x']
        let rs = await startRawServer((sock) => {
            sock.emit('wcv:hello', { v: 2, chunkBytes: K16, maxMessageBytes: 4 * K16 })
            sock.on('wcv:c', (meta, b, ack) => {
                ack({ ok: true })
                let code = codes.shift()
                sock.emit('wcv:c', { id: meta.id, seq: 0, total: 1 }, Buffer.from(encodeEnvelope({ t: 'err', id: meta.id, code }).bytes), () => {})
            })
        })
        let c = tk.client(newClient(rs.url))
        try {
            await assert.rejects(c.wo.execute('f', 1), (e) => e === 'too many pending')
            await assert.rejects(c.wo.execute('f', 2), (e) => e === 'protocol error')
            assert.deepStrictEqual(c.traces.evs.filter((e) => e.type === 'protocol-violation'), [])
            assert.deepStrictEqual(c.errors, [])
        }
        finally {
            await c.wo.close()
            await rs.close()
        }
    })

    it('客戶端收不合守門之二進位封包(附件數2) → error(protocol error)', async function() {
        let rs = await startRawServer((sock) => {
            sock.emit('wcv:hello', { v: 2, chunkBytes: K16, maxMessageBytes: 4 * K16 })
            sock.emit('wcv:c', { id: 'q', seq: 0, total: 1 }, one, one)
        })
        let c = tk.client(newClient(rs.url))
        try {
            await waitEvent(c.wo, 'error', (m) => m === 'protocol error')
            await assert.rejects(c.wo.execute('f', 1), (e) => e === 'protocol error')
        }
        finally {
            await c.wo.close()
            await rs.close()
        }
    })

    it('1.x客戶端(字串message事件)連新伺服器 → 伺服器忽略、存活(混合版本)', async function() {
        let s = await srv()
        let k = await raw(s)
        k.emit('message', 'pkid|0|1|{"func":"f"}')
        k.send('pkid|0|1|x')
        let c = tk.client(await openClient(s.url))
        assert.strictEqual(await c.wo.execute('alive'), 'alive')
        assert.deepStrictEqual(s.errors, [])
        await waitConns(s, (a) => a.length === 2)
    })

})
