import assert from 'assert/strict'
import http from 'http'
import net from 'net'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import Hapi from '@hapi/hapi'
import WConversiServer from '../src/WConversiServer.mjs'
import { waitEvent, openClient, createTracker } from './tools/harness.mjs'


/**
 * api: 請求目標不含路徑之 HTTP 請求(規則帳本 T10)
 *
 *   自建伺服器與外部 serverHapi 皆回 400(本體為固定內容, 不回顯輸入), 任何方法、有無 verifyConn 皆然, 其後之正常請求照常受理
 *   外部 serverHapi: 其餘請求之回應與掛載前相同; onRequest 擴充同一伺服器只註冊一次, stop 後仍保留
 *
 * 待測之伺服器於子行程內起(tools/noPathServer.mjs), 以原始 socket 送出請求
 */
describe('api-noPath', function() {
    let tk = createTracker()
    beforeEach(() => tk.begin())
    afterEach(() => tk.end())

    let METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'OPTIONS']
    let TARGETS = ['x://h.test', 'x://h.test?a=1']
    let BAD = { statusCode: 400, error: 'Bad Request', message: 'Bad Request' }
    let HANDSHAKE = '/socket.io/?EIO=4&transport=polling'


    //ask, 以原始 socket 送一個請求(連線不沿用), 回傳 { status, body }; 沒有回應即斷線者 status 為 null
    function ask(port, method, target, payload = '') {
        return new Promise((resolve) => {
            let out = ''
            let s = net.connect(port, '127.0.0.1', () => {
                let heads = ['Host: h.test', 'Connection: close']
                if (payload !== '') {
                    heads.push('Content-Type: application/json', `Content-Length: ${payload.length}`)
                }
                s.write([`${method} ${target} HTTP/1.1`, ...heads, '', payload].join('\r\n'))
            })
            s.setEncoding('utf8')
            s.on('data', (d) => {
                out += d
            })
            s.on('error', () => {}) //其後必有 close
            s.on('close', () => {
                let m = /^HTTP\/1\.1 (\d+) /.exec(out)
                resolve({ status: m ? Number(m[1]) : null, body: out.split('\r\n\r\n').slice(1).join('\r\n\r\n') })
            })
        })
    }


    //askAll, 對全部方法與請求目標各送一次, 皆須為 400 且其後之正常請求照常受理(alive)
    async function askAll(port, alive) {
        for (let method of METHODS) {
            for (let target of TARGETS) {
                for (let payload of method === 'POST' || method === 'PUT' ? ['', '{"a":1}'] : ['']) {
                    let tag = `${method} ${target} ${payload}`
                    let r = await ask(port, method, target, payload)
                    //規格: 請求目標不含路徑者回 400
                    assert.equal(r.status, 400, tag)
                    //規格: 固定本體, 不回顯輸入; HEAD 之回應不含本體
                    if (method === 'HEAD') {
                        assert.equal(r.body, '', tag)
                    }
                    else {
                        assert.deepEqual(JSON.parse(r.body), BAD, tag)
                    }
                    //規格: 其後之正常請求照常受理
                    await alive(tag)
                }
            }
        }
    }


    //aliveSelf, 自建伺服器之正常請求: socket.io 握手
    async function aliveSelf(port, tag) {
        let r = await ask(port, 'GET', HANDSHAKE)
        assert.deepEqual([r.status, r.body.slice(0, 7)], [200, '0{"sid"'], tag)
    }


    //aliveHost, 外部伺服器之路由
    async function aliveHost(port, tag) {
        assert.deepEqual(await ask(port, 'GET', '/a'), { status: 200, body: 'ok' }, tag)
    }


    //roundTrip, 用戶端連上並呼叫一次
    async function roundTrip(port, opt) {
        let c = tk.client(await openClient(`http://127.0.0.1:${port}`, opt))
        assert.equal(await c.wo.execute('f', 'v1'), 'v1')
        await c.wo.close()
    }


    //withChild, 起子行程並取得其埠, 結束後確認子行程已結束; send 送指令並等其完成
    async function withChild(cfg, f) {
        let cp = spawn(process.execPath, [fileURLToPath(new URL('./tools/noPathServer.mjs', import.meta.url)), JSON.stringify(cfg)], {
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
            windowsHide: true,
        })
        let exited = new Promise((resolve) => cp.once('exit', resolve))
        try {
            let [{ port }] = await waitEvent(cp, 'message', (m) => Number.isInteger(m.port), 60000)
            let send = async (cmd) => {
                let pm = waitEvent(cp, 'message', (m) => m.done === cmd)
                cp.send(cmd)
                await pm
            }
            await f({ port, send })
        }
        finally {
            if (cp.connected) {
                cp.disconnect()
            }
            await exited
        }
    }


    for (let verify of [false, true]) {
        let tag = verify ? '有 verifyConn' : '未給 verifyConn'
        let optClient = verify ? { getToken: () => 't' } : {}

        it(`自建伺服器(${tag}): 任何方法皆回 400, 其後之握手與呼叫照常`, async function() {
            await withChild({ kind: 'self', verify }, async ({ port }) => {
                await askAll(port, (t) => aliveSelf(port, t))
                await roundTrip(port, optClient)
            })
        })

        it(`外部 serverHapi(${tag}): 任何方法皆回 400, 其後之宿主路由與呼叫照常`, async function() {
            await withChild({ kind: 'host', verify, routes: verify ? { cors: true, security: true } : {} }, async ({ port }) => {
                await askAll(port, (t) => aliveHost(port, t))
                await roundTrip(port, optClient)
            })
        })
    }

    it('外部 serverHapi 為 plugin 內之 server: 任何方法皆回 400, 其後之宿主路由與呼叫照常', async function() {
        await withChild({ kind: 'plugin', verify: false, routes: {} }, async ({ port }) => {
            await askAll(port, (t) => aliveHost(port, t))
            await roundTrip(port, {})
        })
    })

    it('外部 serverHapi: stop 後(外部伺服器續行)與再掛載後仍回 400', async function() {
        await withChild({ kind: 'host', verify: false, routes: {} }, async ({ port, send }) => {
            await send('stop')
            //前提: 本套件已卸載(握手之路徑由宿主以 404 回應)
            assert.equal((await ask(port, 'GET', HANDSHAKE)).status, 404)
            await askAll(port, (t) => aliveHost(port, t))
            await send('mount')
            await askAll(port, (t) => aliveHost(port, t))
            await roundTrip(port, {})
        })
    })

    it('外部 serverHapi 之其餘請求: 掛載前後之回應相同, 宿主之 onRequest 擴充照常各執行一次', async function() {
        let hs = Hapi.server({ host: '127.0.0.1', port: 0 })
        let seen = []
        hs.ext('onRequest', (request, h) => {
            seen.push(request.path)
            return h.continue
        })
        hs.route([
            { method: 'GET', path: '/a', handler: () => 'ok' },
            { method: 'POST', path: '/b', handler: (request) => request.payload },
        ])
        await hs.start()
        let wo = null
        try {
            let port = hs.info.port
            let reqs = [
                ['GET', '/a'], //命中之路由
                ['HEAD', '/a'],
                ['POST', '/b', '{"a":1}'],
                ['GET', '/'], //未命中者由宿主回 404
                ['PUT', '/a'],
                ['OPTIONS', '/a'],
                ['GET', '//h.test'],
                ['GET', 'http://h.test'], //絕對形式而路徑為 /
                ['GET', 'x://h.test/a'], //絕對形式而含路徑
                ['OPTIONS', '*'], //hapi 無法解析之請求目標: 由 hapi 回 400(訊息與本套件者不同)
            ]
            let run = async () => {
                seen = []
                let rs = []
                for (let req of reqs) {
                    rs.push(await ask(port, ...req))
                }
                return { rs, seen }
            }
            let before = await run()
            wo = new WConversiServer({ serverHapi: hs })
            await wo.ready
            let after = await run()
            assert.deepEqual(after, before)
            //前提: 上列請求涵蓋宿主之 200、404 與 hapi 自身之 400
            assert.deepEqual(before.rs.map((r) => r.status), [200, 200, 200, 404, 404, 404, 404, 404, 200, 400])
            assert.equal(before.seen.length, reqs.length)
        }
        finally {
            if (wo !== null) {
                await wo.stop()
            }
            await hs.stop()
        }
    })

    it('同一外部 serverHapi 反覆掛載與 stop: onRequest 擴充只註冊一次; 不同伺服器各註冊一次', async function() {
        for (let i = 0; i < 2; i++) {
            let hs = Hapi.server({ host: '127.0.0.1', port: 0 })
            let calls = []
            let ori = hs.ext
            hs.ext = function(...args) {
                calls.push(args[0])
                return ori.apply(this, args)
            }
            for (let k = 0; k < 3; k++) {
                let wo = new WConversiServer({ serverHapi: hs })
                await wo.ready
                await wo.stop()
            }
            assert.deepEqual(calls, ['onRequest'], `伺服器 #${i}`)
        }
    })

    it('同一個 http.Server 先後交給兩個 Hapi 伺服器: 後者亦回 400', async function() {
        let listener = http.createServer()
        let mk = () => {
            let hs = Hapi.server({ listener, autoListen: false })
            hs.route({ method: 'GET', path: '/a', handler: () => 'ok' })
            return hs
        }
        await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
        let port = listener.address().port
        try {
            for (let i = 0; i < 2; i++) {
                listener.removeAllListeners('request') //宿主換上新之 Hapi 伺服器前, 自行移除前一個之 request 監聽
                let hs = mk()
                await hs.initialize()
                let wo = new WConversiServer({ serverHapi: hs })
                await wo.ready
                await askAll(port, (t) => aliveHost(port, `${t} #${i}`))
                await wo.stop()
            }
        }
        finally {
            await new Promise((resolve) => listener.close(resolve))
        }
    })

})
