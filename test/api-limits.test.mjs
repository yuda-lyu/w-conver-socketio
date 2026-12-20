import assert from 'assert'
import ioClient from 'socket.io-client'
import { PROTOCOL_VERSION, encodeEnvelope } from 'w-conver-core/src/WConvercr.mjs'
import { startServer, createTracker, waitEvent, waitConns } from './tools/harness.mjs'


//對應規則帳本 T1/T2(核心 → 傳輸之接線)與 README〈Breaking changes〉#5(允許之行為改變5):
//①伺服端之請求名額計至回覆獲對端ack才釋放, ②推送達外送上限者'server busy'
//本檔走真實socket.io, 對端為原生socket.io-client(以線上協定觀察與控制ack之時點); 名額之演算法由w-conver-core之測試負責, 本檔只驗轉接層把「對端之ack」與「連線之外送上限」經真實傳輸接到核心


let ONE = Buffer.from([1, 2, 3])
let settle = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }))


function rawSend(sock, meta, ...payload) {
    return new Promise((resolve) => {
        sock.emit('wcv:c', meta, ...payload, (r) => resolve(r))
    })
}


describe('api-limits', function() {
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

    async function rawOpen(url) {
        let sock = ioClient(url, { forceNew: true, reconnection: false, transports: ['websocket'] })
        socks.push(sock)
        let [hello] = await waitEvent(sock, 'wcv:hello')
        assert.strictEqual(hello.v, PROTOCOL_VERSION)
        return sock
    }

    it('推送達外送上限(maxInflightPerConn) → pushTo reject server busy, pushAll計入failed; 對端ack後名額釋放, 再推送成功(允許之行為改變5)', async function() {
        let s = tk.server(await startServer({ maxInflightPerConn: 1 }))
        let sock = await rawOpen(s.url)
        let acks = []
        let waiters = []
        sock.on('wcv:c', (meta, bytes, ack) => {
            acks.push(ack) //暫不ack: 該片留在外送中
            let w = waiters.shift()
            if (w) {
                w()
            }
        })
        let nextPart = () => new Promise((resolve) => waiters.push(resolve))
        let ids = await waitConns(s, (a) => a.length === 1)
        let got1 = nextPart()
        let first = settle(s.wo.pushTo(ids[0], 'a'))
        await got1
        let second = await settle(s.wo.pushTo(ids[0], 'b'))
        assert.deepStrictEqual(second, { ok: false, e: 'server busy' })
        let all = await settle(s.wo.pushAll('c'))
        assert.deepStrictEqual(all, { ok: true, v: { total: 1, ok: 0, failed: 1 } })
        assert.strictEqual(acks.length, 1) //被拒之推送沒有送出任何片
        acks[0]({ ok: true })
        assert.strictEqual((await first).ok, true)
        let got3 = nextPart()
        let third = settle(s.wo.pushTo(ids[0], 'd'))
        await got3
        assert.strictEqual(acks.length, 2)
        acks[1]({ ok: true })
        assert.strictEqual((await third).ok, true)
    })

    it('請求名額計至回覆獲對端ack才釋放(maxInflightPerConn=1): 回覆未ack前新請求被拒too many pending且不計違規, ack後名額釋放(允許之行為改變5)', async function() {
        let s = tk.server(await startServer({ maxInflightPerConn: 1 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve('r'))
        let sock = await rawOpen(s.url)
        let replyAcks = []
        sock.on('wcv:c', (meta, bytes, ack) => {
            replyAcks.push(ack) //暫不ack回覆之片
        })
        let req = (id) => encodeEnvelope({ t: 'req', id, func: 'f', input: ONE, authorization: '' }).bytes
        assert.deepStrictEqual(await rawSend(sock, { id: 'q1', seq: 0, total: 1 }, Buffer.from(req('q1'))), { ok: true })
        await s.traces.wait((e) => e.type === 'send-chunk')
        assert.strictEqual(replyAcks.length, 1)
        //回覆已送出而未獲ack: 名額仍被占用
        assert.deepStrictEqual(await rawSend(sock, { id: 'q2', seq: 0, total: 1 }, Buffer.from(req('q2'))), { ok: false, code: 'too many pending' })
        assert.strictEqual(s.traces.evs.filter((e) => e.type === 'protocol-violation').length, 0)
        //對端ack回覆後釋放
        replyAcks[0]({ ok: true })
        await s.traces.wait((e) => e.type === 'ack')
        assert.deepStrictEqual(await rawSend(sock, { id: 'q3', seq: 0, total: 1 }, Buffer.from(req('q3'))), { ok: true })
        assert.strictEqual(s.traces.evs.filter((e) => e.type === 'protocol-violation').length, 0)
    })
})
