import assert from 'assert/strict'
import { inspect } from 'util'
import { Manager } from 'socket.io-client'
import { PROTOCOL_VERSION } from 'w-conver-core/src/WConvercr.mjs'
import { startServer, startRawServer, newClient, openClient, waitEvent, killConns, createTracker } from './tools/harness.mjs'
import { getFreePort, startStatus, startSilent } from './tools/badServer.mjs'


//連不上之通知: 每次建立連線失敗發觀察事件connect-failed({ attempt, status }); 每一段連不上之期間只發一次error('can not connect'), 握手通過後重新計;
//已有確定原因而永久關閉者維持原有之通知, 不多發
describe('api-connect-fail', function() {
    this.timeout(60000)

    let MSG = 'can not connect'
    let IO = { reconnectionDelay: 100, reconnectionDelayMax: 200 }

    let tr = createTracker()
    let ends = []
    beforeEach(() => {
        ends = []
        tr.begin()
    })
    afterEach(async () => {
        for (let fn of ends.reverse()) {
            await fn()
        }
        await tr.end()
    })

    async function srv(opt) {
        let s = tr.server(await startServer(opt))
        assert.equal(s.ok, true)
        return s
    }

    //crash, 伺服器突然消失: 先毀掉全部連線(用戶端見傳輸中斷而非伺服器之斷線通知)再停止監聽
    async function crash(s) {
        killConns(s.port)
        await s.wo.stop()
    }

    //bad, 造出一個連不上之對端
    let bads = {
        refused: async () => ({ url: `http://127.0.0.1:${await getFreePort()}` }),
        401: () => startStatus(401),
        503: () => startStatus(503),
        silent: () => startSilent(),
    }
    async function bad(name) {
        let f = await bads[name]()
        if (f.close) {
            ends.push(() => f.close())
        }
        return f
    }

    //raw, 原生socket.io伺服器, 由onConn決定如何對待連上者
    async function raw(onConn, use) {
        let r = await startRawServer(onConn)
        if (use) {
            r.io.use(use)
        }
        ends.push(() => r.close())
        return r
    }

    let cli = (url, { io = {}, ...opt } = {}) => tr.client(newClient(url, { ioSettings: { ...IO, ...io }, ...opt }))
    let fails = (c) => c.traces.evs.filter((e) => e.type === 'connect-failed')
    let plain = (list) => list.map(({ type, ...x }) => ({ ...x }))
    let notes = (c) => c.logs.filter((l) => l.label === MSG)
    let waitFail = (c, n) => c.traces.wait((e) => e.type === 'connect-failed' && e.attempt === n)

    //settle, 同步可讀之落定狀態
    function settle(pm) {
        let o = { state: 'pending', value: undefined }
        pm.then((v) => Object.assign(o, { state: 'resolved', value: v }), (e) => Object.assign(o, { state: 'rejected', value: e }))
        return o
    }

    let rows = [['refused'], [401, 401], [503, 503], ['silent', undefined, { timeout: 500 }]]

    describe('持續重試', function() {

        for (let transport of ['polling', 'websocket']) {
            for (let [name, status, io] of rows) {

                it(`${transport}, ${name}: 每次失敗發connect-failed(次數遞增${status ? `, 狀態碼${status}` : ', 無狀態碼'}), error與診斷各只一次, 等候中之呼叫不落定`, async function() {
                    let f = await bad(name)
                    let order = []
                    let c = cli(f.url, {
                        io: { ...io, transports: [transport], extraHeaders: { 'x-key': 'zz-header-secret' } },
                        getToken: () => 'tok-zz-secret',
                        funLog: (label, safe, detail) => {
                            order.push(`log:${label}`)
                            c.logs.push({ label, safe, detail })
                        },
                    })
                    c.wo.on('error', (m) => order.push(`error:${m}`))
                    let pm = settle(c.wo.execute('f', 1))
                    await waitFail(c, 3)
                    assert.deepEqual(plain(fails(c)), [1, 2, 3].map((attempt) => status ? { attempt, status } : { attempt }))
                    assert.deepEqual(c.errors, [MSG])
                    assert.equal(notes(c).length, 1)
                    assert.deepEqual(order, [`log:${MSG}`, `error:${MSG}`], '先診斷後事件')
                    assert.equal(pm.state, 'pending')
                    //觀察事件不含位址與權杖; 診斷之細節為錯誤之文字, 不含請求物件(標頭)
                    let text = JSON.stringify(c.traces.evs)
                    assert.ok(!text.includes('127.0.0.1') && !text.includes('secret'), text)
                    let detail = inspect(c.logs, { depth: 9 })
                    assert.ok(detail.includes({ refused: 'ECONNREFUSED', silent: 'timeout' }[name] || (transport === 'websocket' ? String(status) : 'error')), detail)
                    if (transport === 'websocket' && status) {
                        assert.ok(detail.includes(`websocket error: Unexpected server response: ${status}`), detail) //各處之訊息以': '相接
                    }
                    assert.ok(!detail.includes('zz-header-secret'))
                    await c.wo.close()
                    assert.deepEqual({ ...pm }, { state: 'rejected', value: 'disconnected' })
                    assert.deepEqual(c.errors, [MSG])
                })

            }
        }

        for (let transport of ['polling', 'websocket']) {
            it(`${transport}, 傳輸已開啟而握手通過前中斷(驗證期間、連上而未送hello): 各計一次, 屬同一段期間`, async function() {
                let n = 0
                let r = await raw((socket) => {
                    socket.conn.close(true) //已連上而未送hello
                }, (socket, next) => {
                    n += 1
                    if (n % 2 === 1) {
                        socket.conn.close(true) //握手驗證期間
                        return
                    }
                    next()
                })
                let c = cli(r.url, { io: { transports: [transport] } })
                let opens = 0
                c.wo.on('connOpen', () => {
                    opens += 1
                })
                await waitFail(c, 4)
                assert.equal(opens, 0)
                let list = plain(fails(c))
                assert.deepEqual(list.map((e) => e.attempt), [1, 2, 3, 4])
                assert.equal(n, 4, '每次傳輸恰計一次')
                //輪詢者於連線關閉後才送達之請求得400, 有無視先後而定; 直接使用WebSocket者無狀態碼
                assert.ok(list.every((e) => e.status === undefined || (transport === 'polling' && e.status === 400)), JSON.stringify(list))
                assert.deepEqual(c.errors, [MSG])
                if (transport === 'websocket') {
                    assert.match(inspect(notes(c), { depth: 9 }), /websocket connection closed/) //診斷之細節帶出傳輸關閉之說明
                }
                await c.wo.close()
            })
        }

    })

    describe('期間', function() {

        it('伺服器後來才啟動: 自動連上, 排隊之呼叫完成; 不再發error', async function() {
            let port = await getFreePort()
            let c = cli(`http://127.0.0.1:${port}`)
            let pm = c.wo.execute('f', 'x')
            await waitFail(c, 2)
            let s = await srv({ port })
            s.wo.on('execute', (func, input, p) => p.resolve(input))
            assert.equal(await pm, 'x')
            assert.deepEqual(c.errors, [MSG])
            assert.equal(notes(c).length, 1)
        })

        it('伺服器消失後再啟動: 中斷當下不發, 其後第一次重連失敗才發; 恢復後再消失者重新計次並再發一次', async function() {
            let port = await getFreePort()
            let c = null
            for (let round = 1; round <= 2; round++) {
                let s = await srv({ port })
                s.wo.on('execute', (func, input, p) => p.resolve(input))
                if (c === null) {
                    c = tr.client(await openClient(s.url, { ioSettings: IO }))
                    c.closes = []
                    c.at = []
                    c.wo.on('connClose', (r) => {
                        c.closes.push(r)
                        c.at.push(c.errors.length) //中斷當下已發之次數
                    })
                }
                else {
                    await waitEvent(c.wo, 'connOpen')
                }
                let n = fails(c).length
                assert.equal(await c.wo.execute('f', round), round)
                await crash(s)
                await c.traces.wait(() => fails(c).length >= n + 2) //以觀察事件逐筆重查
                assert.deepEqual(fails(c).slice(n, n + 2).map((e) => e.attempt), [1, 2])
                assert.deepEqual(c.errors, Array(round).fill(MSG))
            }
            assert.deepEqual(c.at, [0, 1])
            assert.deepEqual(c.closes, ['disconnected', 'disconnected'])
            let s = await srv({ port })
            s.wo.on('execute', (func, input, p) => p.resolve(input))
            assert.equal(await c.wo.execute('f', 'back'), 'back')
        })

        it('已連上而中斷, 第一次重連即成功者: 不發connect-failed與該error, connClose照舊', async function() {
            let s = await srv()
            let c = tr.client(await openClient(s.url, { ioSettings: IO }))
            let closes = []
            c.wo.on('connClose', (r) => closes.push(r))
            let reopened = waitEvent(c.wo, 'connOpen')
            killConns(s.port)
            await reopened
            assert.deepEqual(closes, ['disconnected'])
            assert.deepEqual(fails(c), [])
            assert.deepEqual(c.errors, [])
        })

    })

    describe('不再重試者只發原有之通知', function() {

        for (let [name, status, io] of rows) {
            it(`reconnection:false而首次即連不上(${name}): 只發error(disconnected)一次, 觀察事件一則`, async function() {
                let f = await bad(name)
                let c = cli(f.url, { io: { ...io, reconnection: false } })
                await assert.rejects(c.wo.execute('f', 1), (e) => e === 'disconnected')
                assert.deepEqual(c.errors, ['disconnected'])
                assert.deepEqual(plain(fails(c)), [status ? { attempt: 1, status } : { attempt: 1 }])
                assert.equal(notes(c).length, 0)
            })
        }

        it('reconnection:false而於握手通過前中斷: 只發error(disconnected)一次, 觀察事件一則', async function() {
            let r = await raw(() => {}, (socket) => socket.conn.close(true))
            let c = cli(r.url, { io: { reconnection: false } })
            await assert.rejects(c.wo.execute('f', 1), (e) => e === 'disconnected')
            assert.deepEqual(c.errors, ['disconnected'])
            assert.deepEqual(plain(fails(c)), [{ attempt: 1 }])
        })

        for (let max of [1, 2]) {
            it(`次數用盡(上限${max}): 期間之始發can not connect一次, 用盡時發disconnected一次`, async function() {
                let f = await bad('refused')
                let c = cli(f.url, { io: { reconnectionAttempts: max } })
                await assert.rejects(c.wo.execute('f', 1), (e) => e === 'disconnected')
                assert.deepEqual(c.errors, [MSG, 'disconnected'])
                assert.deepEqual(fails(c).map((e) => e.attempt), [1, 2, 3].slice(0, max + 1))
            })
        }

        it('讀不到次數上限者視為會再重試: 照發can not connect', async function() {
            let ori = Manager.prototype.reconnectionAttempts
            Manager.prototype.reconnectionAttempts = function(...args) {
                if (args.length === 0) {
                    throw new Error('unreadable')
                }
                return ori.apply(this, args)
            }
            ends.push(() => {
                Manager.prototype.reconnectionAttempts = ori
            })
            let f = await bad('refused')
            let c = cli(f.url)
            await waitFail(c, 1)
            assert.deepEqual(c.errors, [MSG])
            await c.wo.close()
        })

        it('重連之傳輸已開啟而握手通過前中斷: 嘗試次數已重新起算, 仍會再重試, 故照發can not connect', async function() {
            let n = 0
            let r = await raw((socket) => {
                n += 1
                if (n === 1) {
                    socket.emit('wcv:hello', { v: PROTOCOL_VERSION, chunkBytes: 65536, maxMessageBytes: 65536 })
                }
                else {
                    socket.conn.close(true)
                }
            })
            let c = tr.client(await openClient(r.url, { ioSettings: { ...IO, reconnectionAttempts: 1 } }))
            killConns(r.port)
            await waitFail(c, 2)
            assert.deepEqual(c.errors, [MSG])
            await c.wo.close()
        })

        it('中斷後僅有之一次重連失敗而用盡: 只發disconnected; 重連成功者次數重新起算', async function() {
            let r = await raw((socket) => socket.emit('wcv:hello', { v: PROTOCOL_VERSION, chunkBytes: 65536, maxMessageBytes: 65536 }))
            let c = tr.client(await openClient(r.url, { ioSettings: { ...IO, reconnectionAttempts: 1 } }))
            let reopened = waitEvent(c.wo, 'connOpen')
            killConns(r.port)
            await reopened
            let done = waitEvent(c.wo, 'error', (m) => m === 'disconnected')
            r.io.httpServer.close() //先停止監聽再關閉連線: 其後之重連必為連線被拒
            r.io.engine.close()
            await done
            assert.deepEqual(fails(c).map((e) => e.attempt), [1])
            assert.deepEqual(c.errors, ['disconnected'])
        })

        it('已有確定原因而永久關閉者(驗證不過、權杖取得失敗、版本不合、伺服器主動斷線): 不發connect-failed與can not connect', async function() {
            let s = await srv({ verifyConn: () => false })
            let denied = cli(s.url)
            let token = cli(s.url, {
                getToken: () => {
                    throw new Error('no token')
                },
            })
            let r1 = await raw((socket) => socket.emit('wcv:hello', { v: 1 }))
            let r2 = await raw((socket) => socket.disconnect())
            let list = [
                [denied, 'permission denied'],
                [token, 'getToken failed'],
                [cli(r1.url), 'protocol version mismatch'],
                [cli(r2.url), 'disconnected by server'],
            ]
            for (let [c, reason] of list) {
                await assert.rejects(c.wo.execute('f', 1), (e) => e === reason)
                assert.deepEqual(c.errors, [reason])
                assert.deepEqual(fails(c), [], reason)
            }
        })

        it('連線途中close()者: 不發connect-failed與error', async function() {
            let f = await bad('silent')
            let c = cli(f.url)
            await c.wo.close()
            await assert.rejects(c.wo.execute('f', 1), (e) => e === 'disconnected')
            assert.deepEqual(fails(c), [])
            assert.deepEqual(c.errors, [])
            assert.deepEqual(c.logs, [])
        })

    })

    describe('通知途中之同步再入', function() {

        for (let [at, errors, logs] of [['trace', [], 0], ['log', [], 1], ['error', [MSG], 1]]) {
            it(`於${at}內同步close(): 不多發、不再重連、終態為disconnected(殘留之計時器由收尾檢查)`, async function() {
                let f = await bad(503)
                let evs = []
                let labels = []
                let hit = null
                let got = new Promise((resolve) => {
                    hit = resolve
                })
                let cut = (x) => {
                    if (x === at) {
                        c.wo.close()
                        hit()
                    }
                }
                let c = cli(f.url, {
                    onTrace: (e) => {
                        evs.push(e)
                        if (e.type === 'connect-failed') {
                            cut('trace')
                        }
                    },
                    funLog: (label) => {
                        labels.push(label)
                        cut('log')
                    },
                })
                c.wo.on('error', () => cut('error'))
                let pm = settle(c.wo.execute('f', 1))
                await got
                await assert.rejects(c.wo.execute('f', 1), (e) => e === 'disconnected')
                assert.equal(pm.value, 'disconnected')
                let n = f.count()
                await new Promise((resolve) => setTimeout(resolve, 400)) //逾最長之重連間隔, 仍無第二次請求
                assert.equal(f.count(), n)
                assert.deepEqual(plain(evs.filter((e) => e.type === 'connect-failed')), [{ attempt: 1, status: 503 }])
                assert.deepEqual(c.errors, errors)
                assert.equal(labels.length, logs)
            })
        }

        it('於error內同步execute(): 照排隊政策於連上後完成', async function() {
            let port = await getFreePort()
            let c = cli(`http://127.0.0.1:${port}`)
            let pm = null
            c.wo.on('error', () => {
                pm = c.wo.execute('f', 'in')
            })
            await waitFail(c, 2)
            let s = await srv({ port })
            s.wo.on('execute', (func, input, p) => p.resolve(input))
            assert.equal(await pm, 'in')
            assert.deepEqual(c.errors, [MSG])
        })

    })

})
