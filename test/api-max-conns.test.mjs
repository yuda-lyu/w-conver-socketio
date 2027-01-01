import assert from 'assert/strict'
import net from 'net'
import { startServer, newClient, openClient, waitConns, createTracker } from './tools/harness.mjs'
import { rawHttp } from './tools/badServer.mjs'


//同時連線數上限(maxConns): 自engine.io之連線建立起算(含尚未通過握手者), 達上限時新連線於建立前被拒(輪詢403, WebSocket 400)而已連上者不受影響, 有名額後自動連上;
//同一連線之輪詢請求與升級不重複計、不被拒
describe('api-max-conns', function() {
    this.timeout(60000)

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
        s.wo.on('execute', (func, input, pm) => pm.resolve(input))
        return s
    }

    let refused = (s) => s.traces.evs.filter((e) => e.type === 'conn-refused').map(({ type, ...x }) => ({ ...x }))
    let busy = (s) => s.errors.filter((e) => e === 'server busy').length

    //poll, 以輪詢建立一條engine.io連線而不握手; 回傳{ status, body, sid, leave() }, leave為對端自行結束該連線
    async function poll(s, query = 'EIO=4&transport=polling') {
        let base = `${s.url}/socket.io/?${query}`
        let r = await fetch(base)
        let body = await r.text()
        let m = /"sid":"([^"]+)"/.exec(body)
        let sid = m === null ? null : m[1]
        let leave = async () => {
            if (sid !== null) {
                await (await fetch(`${base}&sid=${sid}`, { method: 'POST', body: '1', headers: { 'Content-Type': 'text/plain' } })).text()
            }
        }
        ends.push(async () => {
            try {
                await leave()
            }
            catch (err) {}
        })
        return { status: r.status, body, sid, leave }
    }

    //upgrade, 以原始TCP送WebSocket升級請求, 回傳回應之首行
    async function upgrade(s, query, headers = 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n') {
        let r = await rawHttp(s.port, `GET /socket.io/?${query} HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${headers}\r\n`)
        ends.push(() => r.close())
        return r.text.split('\r\n')[0]
    }

    //pipeline, 於同一條TCP一次送出n則輪詢之新連線請求: 伺服器於同一同步流程內逐一受理, 其間任何連線皆尚未建立; 依序回傳各回應之狀態碼, 並登記各連線之結束
    async function pipeline(s, n) {
        let text = await new Promise((resolve) => {
            let buf = ''
            let sk = net.connect({ port: s.port, host: '127.0.0.1' })
            sk.on('data', (d) => {
                buf += d.toString('latin1')
            })
            sk.on('error', () => {})
            sk.on('close', () => resolve(buf))
            sk.write(Array.from({ length: n }, (_, i) => `GET /socket.io/?EIO=4&transport=polling HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\n${i === n - 1 ? 'Connection: close\r\n' : ''}\r\n`).join(''))
        })
        for (let [, sid] of text.matchAll(/"sid":"([^"]+)"/g)) {
            ends.push(async () => {
                await (await fetch(`${s.url}/socket.io/?EIO=4&transport=polling&sid=${sid}`, { method: 'POST', body: '1', headers: { 'Content-Type': 'text/plain' } })).text()
            })
        }
        return [...text.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1]))
    }

    for (let transport of ['polling', 'websocket']) {
        for (let max of [1, 2]) {
            it(`${transport}, 上限${max}: 滿載時新連線被拒, 已連上者照常; 釋出後自動連上; 每段滿載期間只發一次error(server busy)`, async function() {
                let io = { ...IO, transports: [transport] }
                let status = transport === 'polling' ? 403 : 400
                let s = await srv({ maxConns: max })
                let ins = []
                for (let i = 0; i < max; i++) {
                    ins.push(tr.client(await openClient(s.url, { ioSettings: io })))
                }
                assert.deepEqual(refused(s), [])
                assert.deepEqual(s.errors, [])

                //等候者: 持續被拒而依退避重試
                let c = tr.client(newClient(s.url, { ioSettings: io }))
                let pm = c.wo.execute('f', 'late')
                await c.traces.wait((e) => e.type === 'connect-failed' && e.attempt === 3)
                assert.deepEqual([...new Set(c.traces.evs.filter((e) => e.type === 'connect-failed').map((e) => e.status))], [status])
                assert.deepEqual(c.errors, ['can not connect'])
                assert.ok(refused(s).length >= 3)
                assert.ok(refused(s).every((x) => JSON.stringify(x) === JSON.stringify({ count: max, max })))
                assert.equal(busy(s), 1)
                assert.equal(s.conn.ids.length, max)
                for (let x of ins) {
                    assert.equal(await x.wo.execute('f', 1), 1)
                    assert.deepEqual(x.errors, [])
                }

                //釋出一個名額
                await ins.shift().wo.close()
                assert.equal(await pm, 'late')
                assert.equal(s.conn.ids.length, max)

                //再度滿載: 重新計
                for (let i = 0; i < 2; i++) {
                    let r = await poll(s)
                    assert.equal(r.status, 403)
                    assert.deepEqual(JSON.parse(r.body), { code: 4, message: 'server busy' })
                }
                assert.equal(busy(s), 2)
                assert.deepEqual(s.errors, ['server busy', 'server busy'])
            })
        }
    }

    it('滿載時同一連線之輪詢、大訊息與升級為WebSocket不被拒、不重複計數', async function() {
        let s = await srv({ maxConns: 2 })
        //用戶端預設先輪詢再升級
        let c = tr.client(await openClient(s.url, { ioSettings: IO }))
        let a = await poll(s)
        assert.equal(a.status, 200)
        //已滿: 既有連線之升級請求照收
        assert.match(await upgrade(s, `EIO=4&transport=websocket&sid=${a.sid}`), /^HTTP\/1\.1 101 /)
        let big = 'x'.repeat(1200000)
        assert.equal(await c.wo.execute('f', big), big)
        assert.deepEqual(refused(s), [])
        //升級未另占名額: 此時新連線仍只因既有兩條而被拒
        assert.equal((await poll(s)).status, 403)
        assert.deepEqual(refused(s), [{ count: 2, max: 2 }])
    })

    it('只連線不握手者亦占名額, 結束後釋出而等候者自動連上', async function() {
        let s = await srv({ maxConns: 2 })
        let a = await poll(s)
        let b = await poll(s)
        assert.deepEqual([a.status, b.status], [200, 200])
        assert.equal(s.conn.ids.length, 0)
        let c = tr.client(newClient(s.url, { ioSettings: IO }))
        await c.traces.wait((e) => e.type === 'connect-failed')
        assert.equal(busy(s), 1)
        await a.leave()
        assert.equal(await c.wo.execute('f', 1), 1)
    })

    it('同時湧入: 建立者恰為上限之數', async function() {
        let s = await srv({ maxConns: 3 })
        let rs = await Promise.all(Array.from({ length: 12 }, () => poll(s)))
        assert.equal(rs.filter((r) => r.status === 200).length, 3)
        assert.equal(rs.filter((r) => r.status === 403).length, 9)
        assert.equal(refused(s).length, 9)
        assert.equal(busy(s), 1)
    })

    it('同一瞬間受理之多個請求(同一條TCP一次送出): 已獲准而連線尚未建立者亦占名額, 建立者恰為上限之數', async function() {
        for (let max of [1, 2]) {
            let s = await srv({ maxConns: max })
            let st = await pipeline(s, 5)
            assert.deepEqual(st, Array.from({ length: 5 }, (_, i) => i < max ? 200 : 403))
            assert.deepEqual(refused(s), Array.from({ length: 5 - max }, () => ({ count: max, max })))
            assert.equal(busy(s), 1)
        }
    })

    it('獲准後未能建立者(協定版本不支援、升級之標頭不合)與未帶有效連線id之請求不占名額', async function() {
        let s = await srv({ maxConns: 1 })
        for (let i = 0; i < 3; i++) {
            assert.equal((await poll(s, 'EIO=3&transport=polling')).status, 400)
            assert.match(await upgrade(s, 'EIO=4&transport=websocket', 'Sec-WebSocket-Version: 13\r\n'), /^HTTP\/1\.1 400 /)
            assert.equal((await poll(s, 'EIO=4&transport=polling&sid=none')).status, 400)
        }
        assert.deepEqual(refused(s), [])
        let c = tr.client(await openClient(s.url, { ioSettings: IO }))
        assert.equal(await c.wo.execute('f', 1), 1)
    })

    it('停止中(等候既有連線結束之期間): 滿載亦不以server busy拒絕, 新連線之請求照舊獲得回應而會期不成立', async function() {
        let s = await srv({ maxConns: 1 })
        let a = await poll(s) //占滿名額; 未自行結束前, 停止須等候
        assert.equal(a.status, 200)
        let st = s.wo.stop()
        let b = await poll(s)
        assert.equal(b.status, 200)
        await b.leave() //先於a: a一結束, 停止即進入關閉監聽
        await Promise.all([a.leave().catch(() => {}), st])
        assert.deepEqual([refused(s), s.errors, s.conn.ids], [[], [], []])
    })

    it('滿載時停止: 停止完成, 其後以同一埠重啟者名額重新起算', async function() {
        let s = await srv({ maxConns: 1 })
        let c = tr.client(await openClient(s.url, { ioSettings: IO }))
        let d = tr.client(newClient(s.url, { ioSettings: IO }))
        await d.traces.wait((e) => e.type === 'connect-failed')
        await s.wo.stop()
        let s2 = await srv({ maxConns: 2, port: s.port })
        await waitConns(s2, (ids) => ids.length === 1)
        assert.equal(await d.wo.execute('f', 2), 2)
        await assert.rejects(c.wo.execute('f', 1), (e) => e === 'disconnected by server')
        assert.equal(busy(s2), 0)
    })

})
