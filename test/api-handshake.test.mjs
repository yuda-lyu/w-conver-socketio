import assert from 'assert/strict'
import { Namespace } from 'socket.io'
import { WebSocket } from 'ws'
import { Socket as ClientSocket } from 'socket.io-client'
import { startServer, newClient, createTracker, createTraceBox, waitEvent, killConns } from './tools/harness.mjs'


//對應規則帳本 T8(握手: 伺服端verifyConn之期限、客戶端遲到之權杖); 全部走真實socket.io


let WS = { transports: ['websocket'], reconnectionDelay: 100, reconnectionDelayMax: 200 }
let POLLING = { ...WS, transports: ['polling'] }
let ACK_MS = 1000 //opt.ackTimeoutMs之下限
let sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))


//turns, 讓出數輪事件迴圈, 使已落定之Promise之後續皆執行完
async function turns() {
    for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve))
    }
}


//createGates, 逐次扣住之非同步結果: fn()登記一次呼叫並回傳未落定之Promise, at(i)等到第i次(自0起)呼叫發生而回傳其{ resolve, reject }
function createGates() {
    let calls = []
    let waits = []
    return {
        fn: () => new Promise((resolve, reject) => {
            calls.push({ resolve, reject })
            for (let w of waits.splice(0)) {
                w()
            }
        }),
        at: async (i) => {
            while (calls.length <= i) {
                await new Promise((resolve) => waits.push(resolve))
            }
            return calls[i]
        },
    }
}


describe('api-handshake', function() {
    this.timeout(30000)

    let tk = createTracker()
    let restores = []
    let rejs = []
    let onRej = (e) => rejs.push(e)
    beforeEach(() => {
        restores = []
        rejs = []
        tk.begin()
        process.on('unhandledRejection', onRej)
    })
    afterEach(async () => {
        process.off('unhandledRejection', onRej)
        for (let r of restores) {
            r()
        }
        await tk.end()
    })

    //spyClient, 觀察其後建立之客戶端: sent為送出握手封包之次數, managers為各客戶端之連線管理物件
    function spyClient() {
        let r = { sent: 0, managers: [] }
        let { _sendConnectPacket, subEvents } = ClientSocket.prototype
        ClientSocket.prototype._sendConnectPacket = function(...args) {
            r.sent += 1
            return _sendConnectPacket.apply(this, args)
        }
        ClientSocket.prototype.subEvents = function(...args) {
            r.managers.push(this.io)
            return subEvents.apply(this, args)
        }
        restores.push(() => Object.assign(ClientSocket.prototype, { _sendConnectPacket, subEvents }))
        return r
    }

    //spyNext, 觀察伺服端各次握手之收尾(io.use之next)次數; wait(n)等到累計n次
    function spyNext() {
        let r = { n: 0 }
        let waits = []
        let ori = Namespace.prototype.run
        Namespace.prototype.run = function(socket, fn) {
            return ori.call(this, socket, (...args) => {
                r.n += 1
                for (let w of waits.splice(0)) {
                    w()
                }
                return fn(...args)
            })
        }
        restores.push(() => {
            Namespace.prototype.run = ori
        })
        r.wait = async (n) => {
            while (r.n < n) {
                await new Promise((resolve) => waits.push(resolve))
            }
        }
        return r
    }

    //spyTimers, 觀察以ms為時限之計時器: made為建立者(依序), cleared(t)為對t呼叫clearTimeout之次數
    function spyTimers(ms) {
        let made = []
        let calls = []
        let { setTimeout: oriSet, clearTimeout: oriClear } = globalThis
        globalThis.setTimeout = function(fn, delay, ...args) {
            let t = oriSet(fn, delay, ...args)
            if (delay === ms) {
                made.push(t)
            }
            return t
        }
        globalThis.clearTimeout = function(t) {
            calls.push(t)
            return oriClear(t)
        }
        restores.push(() => Object.assign(globalThis, { setTimeout: oriSet, clearTimeout: oriClear }))
        return { made, cleared: (t) => calls.filter((x) => x === t).length }
    }

    let shakeTraces = (evs) => evs.map((e) => e.type).filter((t) => t === 'hello-timeout' || t === 'verify-late')


    describe('客戶端: 取得權杖時該次傳輸已結束者, 其結果不使用', function() {

        for (let [name, ioSettings, how] of [['websocket', WS, 'resolve'], ['polling', POLLING, 'resolve'], ['websocket', WS, 'reject'], ['polling', POLLING, 'reject']]) {
            it(`close()後權杖才取得或失敗(${name}, ${how}) → 不送握手、不發error、無未處理之拒絕; 其後之呼叫為disconnected`, async function() {
                let spy = spyClient()
                let s = tk.server(await startServer())
                let g = createGates()
                let tb = createTraceBox()
                let c = tk.client(newClient(s.url, { ioSettings, getToken: g.fn, onTrace: tb.onTrace }))
                let t = await g.at(0)
                await c.wo.close()
                t[how](how === 'resolve' ? 'late' : new Error('x'))
                await turns()
                assert.equal(spy.sent, 0)
                assert.deepEqual(c.errors, [])
                assert.deepEqual(tb.evs.map((e) => e.type), how === 'reject' ? ['token-late'] : []) //失敗者只有觀察事件
                await assert.rejects(c.wo.execute('f'), (e) => e === 'disconnected')
                assert.deepEqual(rejs, [])

                //對照: 未關閉者送出一次握手
                let c2 = tk.client(newClient(s.url, { ioSettings }))
                await waitEvent(c2.wo, 'connOpen')
                assert.equal(spy.sent, 1)
            })
        }

        for (let when of ['重連之新傳輸已在取權杖', '新傳輸尚未建立']) {
            for (let how of ['resolve', 'reject']) {
                it(`傳輸中斷後, 舊的一次getToken才${how}(${when}) → 只以新取得之權杖握手一次, 客戶端不關閉, 呼叫成功`, async function() {
                    let spy = spyClient()
                    let auths = []
                    let s = tk.server(await startServer({
                        verifyConn: (o) => {
                            if (o.apiType === 'connect') {
                                auths.push(o.authorization)
                            }
                            return true
                        },
                    }))
                    s.wo.on('execute', (f, i, pm) => pm.resolve(f))
                    let g = createGates()
                    let n = 0
                    let c = tk.client(newClient(s.url, { ioSettings: WS, getToken: () => (n++ < 2 ? g.fn() : 'new') }))
                    let p = c.wo.execute('q') //握手前之呼叫: 排隊至重連後送出
                    let old = await g.at(0)
                    let closed = waitEvent(spy.managers[0], 'close')
                    assert.ok(killConns(s.port) > 0)
                    await closed
                    if (when !== '新傳輸尚未建立') {
                        await g.at(1)
                    }
                    old[how](how === 'resolve' ? 'old' : new Error('x'))
                    await turns()
                    assert.equal(spy.sent, 0)
                    let cur = await g.at(1)
                    cur.resolve('new')
                    assert.equal(await p, 'q')
                    assert.equal(await c.wo.execute('f'), 'f')
                    assert.equal(spy.sent, 1)
                    assert.deepEqual(auths, ['Bearer new'])
                    assert.equal(s.conn.ids.length, 1)
                    assert.deepEqual(c.errors.filter((e) => e !== 'getToken failed'), ['can not connect']) //握手通過前中斷一次
                    assert.equal(c.errors.length - 1, how === 'reject' && when === '新傳輸尚未建立' ? 1 : 0) //舊的一次失敗: 已由新傳輸之一次取代者不發error('getToken failed')
                    assert.deepEqual(rejs, [])
                })
            }
        }

    })


    describe('伺服端: verifyConn於握手以ackTimeoutMs為期限', function() {

        for (let [name, ioSettings] of [['websocket', WS], ['polling', POLLING]]) {
            for (let late of ['resolve true', 'resolve false', 'reject']) {
                it(`逾期未落定(${name}), 其後才${late} → 通知hello-timeout與error(protocol error)並中斷該連線, 對端自動重連而連上; 遲到之結果只通知verify-late, 不影響現有之連線`, async function() {
                    let g = createGates()
                    let n = 0
                    let s = tk.server(await startServer({ ackTimeoutMs: ACK_MS, verifyConn: () => (n++ === 0 ? g.fn() : true) }))
                    s.wo.on('execute', (f, i, pm) => pm.resolve(f))
                    let c = tk.client(newClient(s.url, { ioSettings }))
                    let p = c.wo.execute('q')
                    let v = await g.at(0)
                    let t0 = performance.now()
                    let e = await s.traces.wait((e) => e.type === 'hello-timeout')
                    assert.ok(performance.now() - t0 > ACK_MS - 100) //期限取自opt.ackTimeoutMs: 不早於它; 遠早於預設30秒(上列等待之上限為20秒)
                    assert.deepEqual({ ...e }, { type: 'hello-timeout' })
                    assert.equal(await p, 'q')
                    assert.deepEqual(s.errors, ['protocol error'])
                    assert.deepEqual(c.errors, ['can not connect']) //握手通過前中斷一次
                    let ids = [...s.conn.ids]
                    assert.equal(ids.length, 1)

                    if (late === 'reject') {
                        v.reject(new Error('x'))
                    }
                    else {
                        v.resolve(late === 'resolve true')
                    }
                    let e2 = await s.traces.wait((e) => e.type === 'verify-late')
                    assert.deepEqual({ ...e2 }, { type: 'verify-late' })
                    await turns()
                    assert.equal(await c.wo.execute('f'), 'f')
                    assert.deepEqual(s.conn.ids, ids)
                    assert.deepEqual(shakeTraces(s.traces.evs), ['hello-timeout', 'verify-late'])
                    assert.deepEqual(c.errors, ['can not connect']) //仍只有上列一次
                })
            }
        }

        it('期限內落定者不受影響: 逾期限後仍在連線, 無hello-timeout', async function() {
            let s = tk.server(await startServer({ ackTimeoutMs: ACK_MS, verifyConn: () => sleep(200).then(() => true) }))
            s.wo.on('execute', (f, i, pm) => pm.resolve(f))
            let c = tk.client(newClient(s.url, { ioSettings: WS }))
            await waitEvent(c.wo, 'connOpen')
            let ids = [...s.conn.ids]
            await sleep(ACK_MS + 200) //否定斷言之觀察窗: 自連上起算已逾期限
            assert.equal(await c.wo.execute('f'), 'f')
            assert.deepEqual(s.conn.ids, ids)
            assert.deepEqual([s.errors, c.errors, shakeTraces(s.traces.evs)], [[], [], []])
        })

        it('驗證期間客戶端先離線 → 該次握手即收尾(恰一次), 不發error, 其後之驗證結果不發通知(計時器之清除由afterEach之殘留檢查驗)', async function() {
            let nx = spyNext()
            let g = createGates()
            let s = tk.server(await startServer({ verifyConn: g.fn }))
            let c = tk.client(newClient(s.url, { ioSettings: WS }))
            let v = await g.at(0)
            await c.wo.close()
            await nx.wait(1)
            v.resolve(true)
            await turns()
            assert.equal(nx.n, 1)
            assert.deepEqual(s.conn.ids, [])
            assert.deepEqual([s.errors, shakeTraces(s.traces.evs)], [[], []])
        })

        it('握手落定後不保留其期限計時器: 落定時清除一次, 停止時不再處理', async function() {
            let ms = 4321 //只有本案之伺服端用此值, 據以認出其計時器
            let tm = spyTimers(ms)
            let nMade = null
            let s = tk.server(await startServer({
                ackTimeoutMs: ms,
                verifyConn: () => {
                    nMade = tm.made.length
                    return true
                },
            }))
            let c = tk.client(newClient(s.url, { ioSettings: WS }))
            await waitEvent(c.wo, 'connOpen')
            assert.equal(nMade, 1) //前提: 驗證前只建立過握手期限這一個計時器
            assert.equal(tm.cleared(tm.made[0]), 1)
            await s.wo.stop()
            assert.equal(tm.cleared(tm.made[0]), 1)
        })

        //openRaw, 以原始之WebSocket連上而尚未送握手, 供依序送出任意次數之握手封包; closed於連線關閉時落定
        async function openRaw(url) {
            let ws = new WebSocket(`${url.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`)
            restores.push(() => ws.terminate())
            let closed = new Promise((resolve) => ws.once('close', resolve))
            ws.on('error', () => {})
            await new Promise((resolve) => ws.once('message', resolve)) //engine.io之open封包
            return { ws, closed }
        }

        it('驗證未落定時同一傳輸又送握手 → 只驗證一次, 發一則error(protocol error)並中斷該連線, 各次握手皆收尾, 其後之驗證結果不使連線成立', async function() {
            let nx = spyNext()
            let g = createGates()
            let n = 0
            let s = tk.server(await startServer({
                verifyConn: () => {
                    n += 1
                    return g.fn()
                },
            }))
            let { ws, closed } = await openRaw(s.url)
            for (let i = 0; i < 20; i++) {
                ws.send('40{}')
            }
            let v = await g.at(0)
            await closed
            await nx.wait(20)
            v.resolve(true)
            await turns()
            assert.equal(n, 1)
            assert.equal(nx.n, 20)
            assert.deepEqual([s.errors, shakeTraces(s.traces.evs), s.conn.ids], [['protocol error'], [], []])
        })

        it('握手被拒後於同一傳輸再送握手 → 每次各自驗證, 不留下各次握手之監聽者', async function() {
            let warns = []
            let onWarn = (w) => warns.push(w.name)
            process.on('warning', onWarn)
            restores.push(() => process.off('warning', onWarn))
            let counts = []
            let oriRun = Namespace.prototype.run
            Namespace.prototype.run = function(socket, fn) {
                counts.push(socket.conn.listenerCount('close'))
                return oriRun.call(this, socket, fn)
            }
            restores.push(() => {
                Namespace.prototype.run = oriRun
            })
            let n = 0
            let s = tk.server(await startServer({
                verifyConn: () => {
                    n += 1
                    return n > 15
                },
            }))
            let { ws } = await openRaw(s.url)
            for (let i = 1; i <= 16; i++) {
                let p = new Promise((resolve) => ws.once('message', resolve))
                ws.send('40{}')
                let got = String(await p)
                assert.ok(got.startsWith(i <= 15 ? '44' : '40'), got) //44為拒絕, 40為連線成立
            }
            await turns()
            assert.equal(n, 16)
            assert.deepEqual(counts, new Array(16).fill(counts[0]))
            assert.deepEqual([s.errors, warns], [[], []])
        })

        it('停止時仍在驗證者 → 停止期間逾原期限亦不發通知與error, 其後之驗證結果不使連線成立', async function() {
            let g = createGates()
            let s = tk.server(await startServer({ ackTimeoutMs: ACK_MS, verifyConn: g.fn }))
            let c = tk.client(newClient(s.url, { ioSettings: WS }))
            let v = await g.at(0)
            let t0 = performance.now()
            await s.wo.stop() //等候排空之上限為2秒, 長於期限
            assert.ok(performance.now() - t0 > ACK_MS) //前提: 停止期間已逾原期限
            v.resolve(true)
            await turns()
            assert.deepEqual([s.errors, shakeTraces(s.traces.evs), s.conn.ids], [[], [], []])
            assert.deepEqual(c.errors, ['can not connect']) //握手通過前中斷, 其後連不上: 同一段期間只發一次
        })

        it('於hello-timeout之觀察回調內同步stop() → 不另發error', async function() {
            let tb = createTraceBox()
            let stopped = null
            let s = null
            let onTrace = (e) => {
                if (e.type === 'hello-timeout') {
                    stopped = s.wo.stop()
                }
                tb.onTrace(e)
            }
            let g = createGates()
            s = tk.server(await startServer({ ackTimeoutMs: ACK_MS, verifyConn: g.fn, onTrace }))
            tk.client(newClient(s.url, { ioSettings: WS }))
            await tb.wait((e) => e.type === 'hello-timeout')
            await stopped
            assert.deepEqual(s.errors, [])
        })

        it('未給onTrace: 逾期與遲到之結果照常處置, 不拋錯', async function() {
            let g = createGates()
            let n = 0
            let s = tk.server(await startServer({ onTrace: undefined, ackTimeoutMs: ACK_MS, verifyConn: () => (n++ === 0 ? g.fn() : true) }))
            s.wo.on('execute', (f, i, pm) => pm.resolve(f))
            let c = tk.client(newClient(s.url, { ioSettings: WS }))
            assert.equal(await c.wo.execute('q'), 'q') //第一次握手逾期, 自動重連後送出
            assert.deepEqual(s.errors, ['protocol error'])
            let v = await g.at(0)
            v.resolve(true)
            await turns()
            assert.equal(await c.wo.execute('f'), 'f')
            assert.equal(s.conn.ids.length, 1)
            assert.deepEqual(rejs, [])
        })

    })

})
