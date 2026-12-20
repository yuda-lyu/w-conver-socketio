import assert from 'assert'
import { encodeEnvelope } from 'w-conver-core/src/WConvercr.mjs'
import { startServer, openClient, createTracker, onHttpRequest } from './tools/harness.mjs'


//對應 4.2-2 hello協商(較小之chunkBytes、伺服器之maxMessageBytes)、4.2-4 位元組切片、4.2-9 maxHttpBufferSize(修 高2)


let K16 = 16 * 1024


//reqBytes, 客戶端execute之請求封套位元組數(id為genID之32字元, 權杖空白時authorization為'Bearer ')
function reqBytes(input) {
    return encodeEnvelope({ t: 'req', id: 'x'.repeat(32), func: 'f', input, authorization: 'Bearer ' }).bytes.length
}


//asciiFor, 使請求封套恰為target位元組之ascii字串
function asciiFor(target) {
    //obj2u8arr之表頭含長度字串, 位元組數隨長度之位數跳動, 故逐步逼近
    let n = target - reqBytes('')
    for (let k = 0; k < 10 && reqBytes('a'.repeat(n)) !== target; k++) {
        n += target - reqBytes('a'.repeat(n))
    }
    let s = 'a'.repeat(n)
    assert.strictEqual(reqBytes(s), target, 'precondition: request bytes hit target exactly')
    return s
}


//chunksOf, 該次呼叫送出之片數(以send-chunk之id分組: 取最後一組)
function lastSendCount(evs, from) {
    let ids = new Map()
    for (let e of evs.slice(from)) {
        if (e.type === 'send-chunk') {
            ids.set(e.id, (ids.get(e.id) || 0) + 1)
        }
    }
    return [...ids.values()]
}


describe('api-large', function() {
    let tk = createTracker()
    beforeEach(() => tk.begin())
    afterEach(() => tk.end())

    it('請求位元組恰為chunkBytes-1、chunkBytes、chunkBytes+1 → 片數1、1、2且內容完整', async function() {
        let s = tk.server(await startServer({ chunkBytes: K16 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(i))
        let c = tk.client(await openClient(s.url, { chunkBytes: K16 }))
        for (let [d, n] of [[-1, 1], [0, 1], [1, 2]]) {
            let inp = asciiFor(K16 + d)
            let from = c.traces.evs.length
            assert.strictEqual(await c.wo.execute('f', inp), inp)
            assert.deepStrictEqual(lastSendCount(c.traces.evs, from), [n], `bytes ${K16 + d}`)
        }
    })

    it('兩端chunkBytes不同 → 以較小者切片(hello協商)', async function() {
        let s = tk.server(await startServer({ chunkBytes: K16 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(i.length))
        let c = tk.client(await openClient(s.url, { chunkBytes: 64 * 1024 }))
        let inp = asciiFor(3 * K16)
        let from = c.traces.evs.length
        assert.strictEqual(await c.wo.execute('f', inp), inp.length)
        assert.deepStrictEqual(lastSendCount(c.traces.evs, from), [3])
    })

    it('請求位元組恰為伺服器maxMessageBytes → 完整; +1 → reject message too large且不送出, 連線不斷', async function() {
        let max = 4 * K16
        let s = tk.server(await startServer({ chunkBytes: K16, maxMessageBytes: max }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(i.length))
        let c = tk.client(await openClient(s.url, { chunkBytes: K16 }))
        let ok = asciiFor(max)
        assert.strictEqual(await c.wo.execute('f', ok), ok.length)
        let from = c.traces.evs.length
        let big = asciiFor(max + 1)
        await assert.rejects(c.wo.execute('f', big), (e) => e === 'message too large')
        assert.deepStrictEqual(lastSendCount(c.traces.evs, from), [])
        assert.strictEqual(await c.wo.execute('f', 'x'), 1)
        assert.deepStrictEqual(s.errors, [])
    })

    it('伺服器輸出超過伺服器maxMessageBytes → reject message too large; 超過客戶端maxMessageBytes → reject message too large; 連線不斷', async function() {
        let s = tk.server(await startServer({ chunkBytes: K16, maxMessageBytes: 4 * K16 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve('r'.repeat(i)))
        let c = tk.client(await openClient(s.url, { chunkBytes: K16, maxMessageBytes: 2 * K16 }))
        await assert.rejects(c.wo.execute('f', 5 * K16), (e) => e === 'message too large')
        await assert.rejects(c.wo.execute('f', 3 * K16), (e) => e === 'message too large')
        assert.strictEqual((await c.wo.execute('f', K16)).length, K16)
    })

    it('同時多則多片請求超過伺服器maxPendingPerConn → 部分reject too many pending, 拒收訊息之後續片不計違規、連線不斷', async function() {
        let s = tk.server(await startServer({ chunkBytes: K16, maxPendingPerConn: 2 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(i.length))
        let c = tk.client(await openClient(s.url, { chunkBytes: K16 }))
        let inp = 'w'.repeat(6 * K16)
        let rs = await Promise.all(Array.from({ length: 8 }, () => c.wo.execute('f', inp).then((v) => v, (e) => e)))
        assert.ok(rs.every((r) => r === inp.length || r === 'too many pending'), JSON.stringify(rs))
        assert.ok(rs.some((r) => r === 'too many pending'))
        assert.ok(rs.some((r) => r === inp.length))
        assert.ok(!s.traces.evs.some((e) => e.type === 'protocol-violation'))
        assert.strictEqual(await c.wo.execute('f', 'x'), 1)
        assert.deepStrictEqual(s.errors, [])
    })

    it('中文、emoji代理對跨片 → 雙向完整', async function() {
        let s = tk.server(await startServer({ chunkBytes: K16 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(i + '|' + i))
        let c = tk.client(await openClient(s.url, { chunkBytes: K16 }))
        let unit = '中文😀a𠮷'
        let inp = unit.repeat(Math.ceil(5 * K16 / Buffer.byteLength(unit)) + 3)
        assert.ok(Buffer.byteLength(inp) > 5 * K16)
        assert.strictEqual(await c.wo.execute('f', inp), inp + '|' + inp)
    })

    it('片數逾100 → 進度依ack計: 上傳與下載每片各回報一次(prog可重複而不遞減), p逐片遞增至總位元組', async function() {
        //規格: cbProgress({prog,p,m}), prog為0～100整數(依ack計)、p為已確認之位元組數(4.1 進度回呼; 修 N14)
        let s = tk.server(await startServer({ chunkBytes: K16 }))
        s.wo.on('execute', (f, i, pm) => pm.resolve(i))
        let c = tk.client(await openClient(s.url, { chunkBytes: K16 }))
        let inp = 'p'.repeat(120 * K16)
        let ps = []
        assert.strictEqual(await c.wo.execute('f', inp, (o) => ps.push(o)), inp)
        for (let m of ['upload', 'download']) {
            let arr = ps.filter((o) => o.m === m)
            let total = arr[arr.length - 1].p
            let n = Math.ceil(total / K16)
            assert.ok(n > 100, `precondition: ${m} chunks ${n} > 100`)
            assert.strictEqual(arr.length, n, m)
            arr.forEach((o, k) => {
                assert.strictEqual(o.p, Math.min((k + 1) * K16, total), `${m} #${k}`)
                //上傳以已確認位元組計, 下載以已收片數計
                assert.strictEqual(o.prog, m === 'upload' ? Math.floor(o.p / total * 100) : Math.floor((k + 1) / n * 100), `${m} #${k}`)
            })
            assert.ok(arr.some((o, k) => k > 0 && o.prog === arr[k - 1].prog), `precondition: ${m} has repeated prog`)
        }
    })

    it('150萬ascii、40萬中文雙向(預設chunkBytes) → 完整', async function() {
        let s = tk.server(await startServer())
        s.wo.on('execute', (f, i, pm) => pm.resolve(i))
        let c = tk.client(await openClient(s.url))
        let a = 'x'.repeat(1500000)
        let z = '測'.repeat(400000)
        assert.strictEqual(await c.wo.execute('f', a), a)
        assert.strictEqual(await c.wo.execute('f', z), z)
        assert.deepStrictEqual(c.errors, [])
    })

    it('輪詢傳輸(transports:[polling])之大訊息: 每個POST不超過maxHttpBufferSize, 雙向完整(量化主張: 公式之餘裕)', async function() {
        let s = tk.server(await startServer())
        let lens = []
        onHttpRequest(s.port, (req) => {
            if (req.method === 'POST') {
                lens.push(Number(req.headers['content-length'] || 0))
            }
        })
        s.wo.on('execute', (f, i, pm) => pm.resolve(i))
        let c = tk.client(await openClient(s.url, { ioSettings: { transports: ['polling'], reconnectionDelay: 100, reconnectionDelayMax: 200 } }))
        let a = 'p'.repeat(1500000)
        assert.strictEqual(await c.wo.execute('f', a), a)
        let limit = Math.ceil(512 * 1024 / 3) * 4 + 64 * 1024
        let maxPost = Math.max(...lens)
        assert.ok(maxPost > 512 * 1024, `a POST should carry a full chunk: ${maxPost}`)
        assert.ok(maxPost <= limit, `max POST ${maxPost} > limit ${limit}`)
        //量化主張之紀錄(報告引用): 餘裕 = limit - maxPost
        s.logs.push({ label: 'measure', safe: { limit, maxPost, margin: limit - maxPost } })
        console.log(`[measure] polling maxHttpBufferSize=${limit} maxPost=${maxPost} margin=${limit - maxPost}`)
    })

})
