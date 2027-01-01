import assert from 'assert'
import net from 'net'
import http from 'http'
import https from 'https'
import Hapi from '@hapi/hapi'
import WConversiServer from '../src/WConversiServer.mjs'
import WConversiClient from '../src/WConversiClient.mjs'
import { startServer, openClient, createTracker, waitEvent } from './tools/harness.mjs'


let parseOpt = WConversiServer.parseOpt
let parseOptC = WConversiClient.parseOpt


//對應 4.1 ready/stop、4.3 建構子之同步throw、4.4 port/host


function httpGet(port, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path }, (res) => {
            let bs = []
            res.on('data', (b) => bs.push(b))
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(bs).toString(), headers: res.headers }))
        }).on('error', reject)
    })
}


describe('api-lifecycle', function() {
    let tk = createTracker()
    beforeEach(() => tk.begin())
    afterEach(() => tk.end())

    it('parseOpt port: 未給(含null) → 8080; 數字字串轉數值; 0 為系統配發; 給了而無效 → 同步拋錯, 不改聽預設之埠', function() {
        for (let o of [undefined, {}, { port: undefined }, { port: null }]) {
            assert.strictEqual(parseOpt(o).port, 8080)
        }
        assert.strictEqual(parseOpt({ port: '52135' }).port, 52135)
        assert.strictEqual(parseOpt({ port: 0 }).port, 0)
        assert.strictEqual(parseOpt({ port: 65535 }).port, 65535)
        for (let v of ['abc', -1, 1.5, 65536, Infinity, NaN, '', ' ', true, false, {}, []]) {
            assert.throws(() => parseOpt({ port: v }), { message: 'invalid opt.port: must be an integer from 0 to 65535' }, String(v))
        }
    })

    it('parseOpt host: 未給(含null) → 127.0.0.1; 非空白字串原樣; 給了而無效 → 同步拋錯, 不改聽預設之位址', function() {
        for (let o of [undefined, {}, { host: undefined }, { host: null }]) {
            assert.strictEqual(parseOpt(o).host, '127.0.0.1')
        }
        assert.strictEqual(parseOpt({ host: '0.0.0.0' }).host, '0.0.0.0')
        assert.strictEqual(parseOpt({ host: 'localhost' }).host, 'localhost')
        for (let v of ['', ' ', '\t', 123, {}, false]) {
            assert.throws(() => parseOpt({ host: v }), { message: 'invalid opt.host: must be a non-blank string' })
        }
    })

    it('port、host給了而無效 → 建構即拋錯而不監聽; 給serverHapi者仍檢查', async function() {
        let ext = Hapi.server({ port: 0, host: '127.0.0.1' })
        let n = ext.listener.listenerCount('upgrade')
        for (let o of [{ port: 'abc' }, { host: '' }]) {
            let k = Object.keys(o)[0]
            assert.throws(() => new WConversiServer(o), (err) => err.message.startsWith(`invalid opt.${k}: must be `))
            assert.throws(() => new WConversiServer({ serverHapi: ext, ...o }), (err) => err.message.startsWith(`invalid opt.${k}: must be `))
        }
        assert.strictEqual(ext.listener.listenerCount('upgrade'), n) //未掛載
        let s = tk.server({ wo: new WConversiServer({ serverHapi: ext }) }) //對照: 同一個外部伺服器仍可掛載, 且掛載會改變該計數
        assert.strictEqual(await s.wo.ready, true)
        assert.strictEqual(ext.listener.listenerCount('upgrade'), n + 1)
    })

    it('自建伺服器: ready resolve true, 綁定127.0.0.1, 交給Hapi之埠為解析值(修 高4)', async function() {
        let s = tk.server(await startServer())
        assert.strictEqual(s.ok, true)
        assert.ok(Number.isInteger(s.port) && s.port > 0)
        let c = tk.client(await openClient(s.url))
        s.wo.on('execute', (f, i, pm) => pm.resolve(f))
        assert.strictEqual(await c.wo.execute('x'), 'x')
    })

    it('建構後不發open事件(1.x之open已移除)', async function() {
        let s = tk.server(await startServer())
        let opened = 0
        s.wo.on('open', () => {
            opened += 1
        })
        await s.wo.ready
        assert.strictEqual(opened, 0)
    })

    it('埠被占 → ready resolve false＋error(listen failed), 行程存活, 無unhandledRejection', async function() {
        let busy = net.createServer()
        await new Promise((resolve) => busy.listen({ port: 0, host: '127.0.0.1' }, resolve))
        let port = busy.address().port
        let rejs = []
        let onRej = (e) => rejs.push(e)
        process.on('unhandledRejection', onRej)
        try {
            let s = tk.server(await startServer({ port }))
            assert.strictEqual(s.ok, false)
            assert.deepStrictEqual(s.errors, ['listen failed'])
            await new Promise((resolve) => setImmediate(resolve))
            await new Promise((resolve) => setImmediate(resolve))
            assert.strictEqual(rejs.length, 0)
            s.port = null //未監聽, 不檢查釋放
        }
        finally {
            process.off('unhandledRejection', onRej)
            await new Promise((resolve) => busy.close(resolve))
        }
    })

    it('stop冪等且恆resolve; stop後同埠可再監聽', async function() {
        let s = tk.server(await startServer())
        let p1 = s.wo.stop()
        let p2 = s.wo.stop()
        assert.strictEqual(p1, p2)
        await p1
        let again = net.createServer()
        await new Promise((resolve) => again.listen({ port: s.port, host: '127.0.0.1' }, resolve))
        await new Promise((resolve) => again.close(resolve))
    })

    it('自建伺服器之Hapi stop失敗 → stop仍resolve＋error(stop failed)', async function() {
        //規格: stop回傳Promise恆resolve, 失敗以error事件通知(4.1); 以替換Hapi伺服器原型之stop造出失敗, 事後以原stop關閉
        let proto = Object.getPrototypeOf(Hapi.server({ port: 0 }))
        let ori = proto.stop
        let inst = null
        let s = null
        try {
            s = tk.server(await startServer())
            proto.stop = async function() {
                inst = this
                throw new Error('stop boom')
            }
            await s.wo.stop()
        }
        finally {
            proto.stop = ori
            if (inst !== null) {
                await ori.call(inst, { timeout: 0 })
            }
        }
        assert.ok(inst !== null)
        assert.deepStrictEqual(s.errors, ['stop failed'])
    })

    it('port為數字字串 → 以其數值監聽(端到端, 修 高4)', async function() {
        //規格: port經rd.int解析(數字字串轉數值)後交Hapi; 實際埠經funLog('listening')交出(4.4)
        let probe = net.createServer()
        await new Promise((resolve) => probe.listen({ port: 0, host: '127.0.0.1' }, resolve))
        let port = probe.address().port
        await new Promise((resolve) => probe.close(resolve))
        let s = tk.server(await startServer({ port: String(port) }))
        assert.strictEqual(s.ok, true)
        assert.strictEqual(s.port, port)
        assert.deepStrictEqual(s.logs.filter((l) => l.label === 'listening').map((l) => l.safe), [{ port, host: '127.0.0.1' }])
        s.wo.on('execute', (f, i, pm) => pm.resolve(i))
        let c = tk.client(await openClient(`http://127.0.0.1:${port}`))
        assert.strictEqual(await c.wo.execute('f', 'p'), 'p')
    })

    it('建構期之錯誤於new之後才以error事件發出(使用端於new後掛監聽可收到)', async function() {
        let s = tk.server(await startServer({ verifyConn: 'yes' }))
        assert.deepStrictEqual(s.errors, ['invalid verifyConn: must be a function, all connections will be denied'])
    })

    describe('serverHapi', function() {

        async function newHapi() {
            let hs = Hapi.server({ host: '127.0.0.1', port: 0 })
            hs.route({ method: 'GET', path: '/x', handler: () => 'hi' })
            await hs.start()
            return hs
        }

        it('掛載後可通訊; stop後外部Hapi之其他路由仍可用、同一serverHapi可再建構', async function() {
            let hs = await newHapi()
            try {
                let port = hs.info.port
                let before = hs.listener.listeners('request').length
                let s1 = new WConversiServer({ serverHapi: hs })
                assert.strictEqual(await s1.ready, true)
                s1.on('execute', (f, i, pm) => pm.resolve('ok1'))
                let c = await openClient(`http://127.0.0.1:${port}`)
                assert.strictEqual(await c.wo.execute('a'), 'ok1')
                assert.strictEqual((await httpGet(port, '/x')).body, 'hi')
                await c.wo.close()
                await s1.stop()
                //述語: 卸載後還原掛載前之request監聽, 外部路由照常
                assert.strictEqual(hs.listener.listeners('request').length, before)
                assert.strictEqual(hs.listener.listeners('upgrade').length, 0)
                assert.strictEqual((await httpGet(port, '/x')).body, 'hi')
                assert.strictEqual((await httpGet(port, '/socket.io/?EIO=4&transport=polling')).status, 404)
                //再建構
                let s2 = new WConversiServer({ serverHapi: hs })
                assert.strictEqual(await s2.ready, true)
                s2.on('execute', (f, i, pm) => pm.resolve('ok2'))
                let c2 = await openClient(`http://127.0.0.1:${port}`)
                assert.strictEqual(await c2.wo.execute('a'), 'ok2')
                await c2.wo.close()
                await s2.stop()
            }
            finally {
                await hs.stop()
            }
        })

        it('stop後外部Hapi之request監聽原樣還原(含once註冊者, 外審 B P14)', async function() {
            //規格: 卸載後還原掛載前之request監聽(同一函數參照、同一順序); once註冊者以其包裝還原, 不變成常駐監聽
            let hs = await newHapi()
            try {
                let f = () => {}
                hs.listener.once('request', f)
                let before = hs.listener.rawListeners('request')
                assert.ok(before.some((w) => w.listener === f), 'precondition: once wrapper registered')
                let s1 = new WConversiServer({ serverHapi: hs })
                assert.strictEqual(await s1.ready, true)
                await s1.stop()
                let after = hs.listener.rawListeners('request')
                assert.strictEqual(after.length, before.length)
                after.forEach((w, k) => assert.strictEqual(w, before[k], `#${k}`))
                assert.strictEqual((await httpGet(hs.info.port, '/x')).body, 'hi')
            }
            finally {
                await hs.stop()
            }
        })

        it('同一serverHapi未stop即再建構 → 同步throw', async function() {
            let hs = await newHapi()
            let s1 = new WConversiServer({ serverHapi: hs })
            try {
                assert.throws(() => new WConversiServer({ serverHapi: hs }), { message: 'invalid opt.serverHapi: must be a Hapi server not mounted by another WConversiServer' })
            }
            finally {
                await s1.stop()
                await hs.stop()
            }
        })

    })

    it('serverHapi給錯 → 同步throw(先於任何副作用)', function() {
        for (let v of [true, 'x', {}, { listener: {} }, 1]) {
            assert.throws(() => new WConversiServer({ serverHapi: v }), { message: 'invalid opt.serverHapi: must be a Hapi server not mounted by another WConversiServer' })
        }
    })

    //4.4: serverHapi為「Hapi伺服器(具listener為http.Server)」; 4.3: 給了而非Hapi伺服器即同步throw, 先於任何副作用
    describe('serverHapi為具listener與route之非Hapi物件', function() {

        let METHODS = ['route', 'ext', 'register', 'start', 'stop']
        let full = (listener) => {
            let o = { listener, info: {} }
            for (let m of METHODS) {
                o[m] = () => {}
            }
            return o
        }
        let without = (name) => {
            let o = full(http.createServer())
            delete o[name]
            return o
        }

        for (let [name, make] of [
            ['只有listener(http.Server)與route', () => ({ listener: http.createServer(), route: () => {} })],
            ['方法齊全而listener為net.Server', () => full(new net.Server())],
            ...[...METHODS, 'info'].map((m) => [`listener為http.Server而缺${m}`, () => without(m)]),
            ['listener為http.Server而info為null', () => Object.assign(full(http.createServer()), { info: null })],
            ['listener為http.Server而讀取route即拋錯', () => Object.defineProperty(full(http.createServer()), 'route', {
                get: () => {
                    throw new Error('boom')
                },
            })],
        ]) {
            it(`${name} → 同步throw, 不監聽任何埠、其listener無新增監聽`, async function() {
                let fake = make()
                let counts = () => ['request', 'upgrade', 'close', 'listening'].map((k) => fake.listener.listenerCount(k))
                let before = counts()
                let listens = 0
                let oriListen = net.Server.prototype.listen
                net.Server.prototype.listen = function(...args) {
                    listens += 1
                    return oriListen.apply(this, args)
                }
                let wo = null
                let err = null
                let after = null
                try {
                    try {
                        wo = new WConversiServer({ serverHapi: fake })
                    }
                    catch (e) {
                        err = e
                    }
                    after = counts()
                    await new Promise((resolve) => setImmediate(resolve))
                    await new Promise((resolve) => setImmediate(resolve))
                }
                finally {
                    net.Server.prototype.listen = oriListen
                }
                if (wo !== null) {
                    await wo.stop() //誤收時仍須卸載
                }
                assert.ok(err !== null, '應同步拋錯')
                assert.strictEqual(err.message, 'invalid opt.serverHapi: must be a Hapi server not mounted by another WConversiServer')
                assert.deepStrictEqual(after, before)
                assert.strictEqual(listens, 0)
            })
        }

        it('真Hapi伺服器(listener為http.Server或https.Server)通過檢查', function() {
            let list = [Hapi.server({ port: 0 }), Hapi.server({ port: 0, tls: {} })]
            assert.ok(list[1].listener instanceof https.Server, 'precondition: https listener')
            for (let hs of list) {
                assert.strictEqual(parseOpt({ serverHapi: hs }).serverHapi, hs)
            }
        })

    })

    it('opt非一般物件(陣列、數字) → 同步throw invalid opt: must be a readable object; null取預設', function() {
        assert.throws(() => parseOpt([]), { message: 'invalid opt: must be a readable object' })
        assert.throws(() => parseOpt(5), { message: 'invalid opt: must be a readable object' })
        assert.strictEqual(parseOpt(null).port, 8080)
    })

    it('已移除之鍵 → 同步throw(server strSplitLength; client strSplitLength、token)', function() {
        assert.throws(() => new WConversiServer({ strSplitLength: 1000 }), { message: 'invalid opt.strSplitLength: removed, use opt.chunkBytes' })
        assert.throws(() => new WConversiClient({ strSplitLength: 1000 }), { message: 'invalid opt.strSplitLength: removed, use opt.chunkBytes' })
        assert.throws(() => new WConversiClient({ token: 'x' }), { message: 'invalid opt.token: removed, use opt.getToken' })
        assert.throws(() => parseOptC({ token: '' }), { message: 'invalid opt.token: removed, use opt.getToken' })
        //null、undefined 通過
        assert.strictEqual(parseOptC({ token: null, strSplitLength: undefined }).url, 'http://localhost:8080')
        //讀取拋錯者視為給了, 同樣拋錯(訊息不含原錯誤之文字)
        let bad = (key) => Object.defineProperty({}, key, {
            enumerable: true,
            get: () => {
                throw new Error('SECRET')
            },
        })
        assert.throws(() => new WConversiServer(bad('strSplitLength')), { message: 'invalid opt.strSplitLength: removed, use opt.chunkBytes' })
        assert.throws(() => new WConversiClient(bad('strSplitLength')), { message: 'invalid opt.strSplitLength: removed, use opt.chunkBytes' })
        assert.throws(() => new WConversiClient(bad('token')), { message: 'invalid opt.token: removed, use opt.getToken' })
    })

    it('client close: 恆resolve、在途reject disconnected、其後呼叫reject disconnected', async function() {
        let s = tk.server(await startServer())
        let held = []
        s.wo.on('execute', (f, i, pm) => held.push(pm))
        let c = tk.client(await openClient(s.url))
        let tb = c.traces
        let p = c.wo.execute('hold')
        await tb.wait((e) => e.type === 'ack')
        await c.wo.close()
        await assert.rejects(p, (e) => e === 'disconnected')
        await assert.rejects(c.wo.execute('x'), (e) => e === 'disconnected')
        await assert.rejects(c.wo.push('x'), (e) => e === 'disconnected')
    })

    it('client建構不改寫opt且opt未給可建構(修 N6)', async function() {
        let s = tk.server(await startServer())
        let opt = { url: s.url, ioSettings: { reconnectionDelay: 100 } }
        let snap = JSON.stringify(opt)
        let c = tk.client({ wo: new WConversiClient(opt), errors: [] })
        assert.strictEqual(JSON.stringify(opt), snap)
        await waitEvent(c.wo, 'connOpen')
        let c0 = new WConversiClient()
        await c0.close()
    })

})
