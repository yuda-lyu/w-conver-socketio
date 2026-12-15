import assert from 'assert'
import util from 'util'
import Hapi from '@hapi/hapi'
import WConversiServer from '../src/WConversiServer.mjs'
import { startServer, openClient, newClient, createTracker, waitEvent } from './tools/harness.mjs'


//對應 4.1 error(msg)固定詞彙(N7)、4.3 遠端入口不回顯值、診斷經 wsemi getDiag(預設只出安全摘要, 細節必經遮罩)


//captureConsole, 收集console之輸出(字串化); 回傳 { lines, restore }
function captureConsole() {
    let ori = { log: console.log, warn: console.warn, error: console.error }
    let lines = []
    for (let k of Object.keys(ori)) {
        console[k] = (...args) => {
            lines.push(args.map((a) => (typeof a === 'string' ? a : util.inspect(a, { depth: 5 }))).join(' '))
        }
    }
    return {
        lines,
        restore: () => Object.assign(console, ori),
    }
}


//newHapiServer, 不給funLog之伺服器(埠由Hapi取得), 供console輸出之檢查
async function newHapiServer(opt) {
    let hs = Hapi.server({ host: '127.0.0.1', port: 0 })
    await hs.start()
    let wo = new WConversiServer({ serverHapi: hs, ...opt })
    let errors = []
    wo.on('error', (m) => errors.push(m))
    await wo.ready
    return {
        wo,
        hs,
        errors,
        url: `http://127.0.0.1:${hs.info.port}`,
        close: async () => {
            await wo.stop()
            await hs.stop()
        }
    }
}


let SECRET_ERR = () => new Error('boom password=SECRET-p1 Bearer SECRET-b1')


describe('api-diag', function() {
    let tk = createTracker()
    beforeEach(() => tk.begin())
    afterEach(() => tk.end())

    it('預設(無funLog、無logDetail): console只出固定標籤, 不含輸入值與錯誤內容; error事件為固定詞彙', async function() {
        let cc = captureConsole()
        let s = null
        try {
            s = await newHapiServer({})
            s.wo.on('execute', () => {
                throw SECRET_ERR()
            })
            let c = await openClient(s.url, { getToken: () => 'SECRET-tok' })
            await assert.rejects(c.wo.execute('SECRET-func', 'SECRET-in'), (e) => e === 'handler error')
            await c.wo.close()
        }
        finally {
            if (s) {
                await s.close()
            }
            cc.restore()
        }
        assert.deepStrictEqual(s.errors, ['listener threw'])
        assert.ok(cc.lines.length >= 1)
        assert.ok(cc.lines.every((l) => !l.includes('SECRET')), cc.lines.join('\n'))
        assert.ok(cc.lines.some((l) => l.includes('listener threw')))
    })

    it('logDetail: console出遮罩後之細節(憑證鍵值對與Bearer已遮)', async function() {
        let cc = captureConsole()
        let s = null
        try {
            s = await newHapiServer({ logDetail: true })
            s.wo.on('execute', () => {
                throw SECRET_ERR()
            })
            let c = await openClient(s.url)
            await assert.rejects(c.wo.execute('f', 1), (e) => e === 'handler error')
            await c.wo.close()
        }
        finally {
            if (s) {
                await s.close()
            }
            cc.restore()
        }
        let all = cc.lines.join('\n')
        assert.ok(all.includes('boom'), all)
        assert.ok(!all.includes('SECRET-p1') && !all.includes('SECRET-b1'), all)
    })

    it('funLog: 收(label, safe, detail), detail已遮罩; 給funLog時不寫console', async function() {
        let cc = captureConsole()
        let logs = []
        let s = null
        try {
            s = await newHapiServer({ funLog: (label, safe, detail) => logs.push({ label, safe, detail }) })
            s.wo.on('execute', () => {
                throw SECRET_ERR()
            })
            let c = await openClient(s.url, { funLog: () => {} })
            await assert.rejects(c.wo.execute('f', 1), (e) => e === 'handler error')
            await c.wo.close()
        }
        finally {
            if (s) {
                await s.close()
            }
            cc.restore()
        }
        assert.deepStrictEqual(cc.lines, [])
        let hit = logs.find((x) => x.label === 'listener threw' && x.detail)
        assert.ok(hit, JSON.stringify(logs))
        let txt = util.inspect(hit.detail, { depth: 5 })
        assert.ok(txt.includes('boom'), txt)
        assert.ok(!txt.includes('SECRET-p1') && !txt.includes('SECRET-b1'), txt)
    })

    it('verifyConn拋錯(含秘密) → 拒絕, funLog細節遮罩, 客戶端只見permission denied', async function() {
        let s = tk.server(await startServer({
            verifyConn: () => {
                throw new Error('deny token=SECRET-v1')
            },
        }))
        let c = tk.client(newClient(s.url))
        await waitEvent(c.wo, 'error', (m) => m === 'permission denied')
        let hit = s.logs.find((x) => x.label === 'verifyConn threw')
        assert.ok(hit)
        assert.ok(!JSON.stringify(hit).includes('SECRET-v1'))
        assert.deepStrictEqual(hit.safe, { apiType: 'connect' })
    })

    it('getToken拋錯(含秘密) → 客戶端funLog細節遮罩, reject為固定詞彙', async function() {
        let s = tk.server(await startServer())
        let first = true
        let c = tk.client(await openClient(s.url, {
            getToken: () => {
                if (first) {
                    first = false
                    return 'ok'
                }
                throw new Error('fail secret=SECRET-t1')
            },
        }))
        await assert.rejects(c.wo.execute('f', 1), (e) => e === 'getToken failed')
        let hit = c.logs.find((x) => x.label === 'getToken failed')
        assert.ok(hit)
        assert.ok(!JSON.stringify(hit).includes('SECRET-t1'))
    })

    it('拋錯訊息含裸權杖(無Bearer前綴) → 兩端funLog細節皆遮罩該權杖(verifyConn、execute與clientPush之處理函數、客戶端監聽者)', async function() {
        //規格: 診斷細節以請求之權杖為秘密(dspec 診斷輸出與遮罩); 權杖以裸字串出現於錯誤訊息時亦遮
        let TOKEN = 'raw7tok9QZ'
        let s = tk.server(await startServer({
            verifyConn: ({ apiType }) => {
                if (apiType === 'push') {
                    throw new Error('deny ' + TOKEN)
                }
                return true
            },
        }))
        s.wo.on('execute', () => {
            throw new Error('boom ' + TOKEN)
        })
        let c = tk.client(await openClient(s.url, { getToken: () => TOKEN }))
        c.wo.on('serverPush', () => {
            throw new Error('cli ' + TOKEN)
        })
        await assert.rejects(c.wo.execute('f', 1), (e) => e === 'handler error')
        await assert.rejects(c.wo.push('d'), (e) => e === 'permission denied')
        let pe = waitEvent(c.wo, 'error', (m) => m === 'listener threw')
        await s.wo.pushAll('x')
        await pe
        let pick = (logs, label) => logs.filter((x) => x.label === label && x.detail !== undefined).map((x) => util.inspect(x.detail, { depth: 5 }))
        let sv = pick(s.logs, 'verifyConn threw')
        let sl = pick(s.logs, 'listener threw')
        let cl = pick(c.logs, 'listener threw')
        assert.ok(sv.length === 1 && sv[0].includes('deny'), JSON.stringify(sv))
        assert.ok(sl.length === 1 && sl[0].includes('boom'), JSON.stringify(sl))
        for (let t of [...sv, ...sl, ...cl]) {
            assert.ok(!t.includes(TOKEN), t)
        }
        assert.ok(cl.length === 1 && cl[0].includes('cli'), JSON.stringify(cl))
    })

    it('clientPush處理函數拋錯(含裸權杖) → 伺服器funLog細節遮罩', async function() {
        let TOKEN = 'raw8tok1QZ'
        let s = tk.server(await startServer())
        s.wo.on('clientPush', () => {
            throw new Error('cp ' + TOKEN)
        })
        let pe = waitEvent(s.wo, 'error', (m) => m === 'listener threw')
        let c = tk.client(await openClient(s.url, { getToken: () => TOKEN }))
        await c.wo.push('d')
        await pe
        let all = s.logs.filter((x) => x.label === 'listener threw')
        assert.ok(all.length === 1, JSON.stringify(all))
        let t = all.filter((x) => x.detail !== undefined).map((x) => util.inspect(x.detail, { depth: 5 }))
        for (let x of t) {
            assert.ok(!x.includes(TOKEN), x)
        }
        assert.ok(t.length === 1 && t[0].includes('cp'), JSON.stringify(t))
    })

    it('cbProgress拋錯 → 兩端funLog各記一次(cbProgress threw), 細節為該錯誤且經遮罩', async function() {
        //規格: 進度回呼拋錯只記一次診斷、不中斷傳送(4.1 修 N29); 診斷細節必經遮罩
        let s = tk.server(await startServer({ chunkBytes: 16 * 1024 }))
        let c = tk.client(await openClient(s.url, { chunkBytes: 16 * 1024 }))
        let big = 'q'.repeat(3 * 16 * 1024)
        await c.wo.push(big, () => {
            throw new Error('cbc password=SECRET-c9')
        })
        await s.wo.pushTo(s.conn.ids[0], big, () => {
            throw new Error('cbs password=SECRET-s9')
        })
        let pick = (logs) => logs.filter((x) => x.label === 'cbProgress threw' && x.detail !== undefined).map((x) => util.inspect(x.detail, { depth: 5 }))
        let sp = pick(s.logs)
        let cp = pick(c.logs)
        //各記一次(核心之makeProgress): 標籤計數不依細節
        assert.strictEqual(s.logs.filter((x) => x.label === 'cbProgress threw').length, 1)
        assert.strictEqual(c.logs.filter((x) => x.label === 'cbProgress threw').length, 1)
        for (let x of [...sp, ...cp]) {
            assert.ok(!x.includes('SECRET-s9') && !x.includes('SECRET-c9'), x)
        }
        assert.ok(sp.length === 1 && sp[0].includes('cbs') && !sp[0].includes('SECRET-s9'), JSON.stringify(sp))
        assert.ok(cp.length === 1 && cp[0].includes('cbc') && !cp[0].includes('SECRET-c9'), JSON.stringify(cp))
    })

    it('pm.reject之值經遮罩(Bearer、鍵值對樣式; 字串與Error皆然)', async function() {
        let s = tk.server(await startServer())
        s.wo.on('execute', (f, i, pm) => {
            if (f === 'e') {
                pm.reject(new Error('x Bearer SECRET-r1'))
            }
            else {
                pm.reject('y password=SECRET-r2')
            }
        })
        let c = tk.client(await openClient(s.url))
        let e1 = await c.wo.execute('e').then(() => null, (e) => e)
        let e2 = await c.wo.execute('s').then(() => null, (e) => e)
        assert.ok(typeof e1 === 'string' && e1.includes('Bearer') && !e1.includes('SECRET-r1'), e1)
        assert.ok(typeof e2 === 'string' && e2.includes('password') && !e2.includes('SECRET-r2'), e2)
    })

})
