import assert from 'assert'
import http from 'http'
import Hapi from '@hapi/hapi'
import WConversiServer from '../src/WConversiServer.mjs'
import { startServer, createTracker } from './tools/harness.mjs'


//對應 4.2-9 cors 設於engine.io、serveClient:false(N19、N30); 4.3 corsOrigins 無效 → 停用＋error


let MSG_CORS = `invalid corsOrigins: must be an array of origin strings ('*' must be the only element if present), or false to disable; CORS is disabled`


//handshake, engine.io 輪詢握手(帶Origin), 回 { status, acao }
function handshake(port, origin, path = '/socket.io/?EIO=4&transport=polling') {
    return new Promise((resolve, reject) => {
        let headers = origin ? { Origin: origin } : {}
        http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
            res.resume()
            res.on('end', () => resolve({ status: res.statusCode, acao: res.headers['access-control-allow-origin'] }))
        }).on('error', reject)
    })
}


describe('api-cors', function() {
    let tk = createTracker()
    beforeEach(() => tk.begin())
    afterEach(() => tk.end())

    it('未給 → engine.io握手不帶Access-Control-Allow-Origin(同1.x之實際行為)', async function() {
        let s = tk.server(await startServer())
        let r = await handshake(s.port, 'http://a.example')
        assert.strictEqual(r.status, 200)
        assert.strictEqual(r.acao, undefined)
        assert.deepStrictEqual(s.errors, [])
    })

    it('[\'*\'] → 帶 *', async function() {
        let s = tk.server(await startServer({ corsOrigins: ['*'] }))
        let r = await handshake(s.port, 'http://a.example')
        assert.strictEqual(r.acao, '*')
    })

    it('網域陣列 → 只對列出者回該網域; 單一字串同', async function() {
        let s = tk.server(await startServer({ corsOrigins: ['http://a.example', 'http://b.example'] }))
        assert.strictEqual((await handshake(s.port, 'http://a.example')).acao, 'http://a.example')
        assert.strictEqual((await handshake(s.port, 'http://b.example')).acao, 'http://b.example')
        assert.strictEqual((await handshake(s.port, 'http://c.example')).acao, undefined)
        let s2 = tk.server(await startServer({ corsOrigins: 'http://a.example' }))
        assert.strictEqual((await handshake(s2.port, 'http://a.example')).acao, 'http://a.example')
        assert.strictEqual((await handshake(s2.port, 'http://c.example')).acao, undefined)
    })

    it('false、[]、空字串、只含空白之字串、只含空字串之陣列 → 停用(無標頭、無error; 同w-conver-hapi); null視同未給', async function() {
        for (let v of [false, [], '', ' ', '\t\u3000', ['', ''], null]) {
            let s = tk.server(await startServer({ corsOrigins: v }))
            assert.strictEqual((await handshake(s.port, 'http://a.example')).acao, undefined, JSON.stringify(v))
            assert.deepStrictEqual(s.errors, [], JSON.stringify(v))
        }
    })

    it('無效值 → 停用＋error(fail-closed)', async function() {
        for (let v of [123, ['*', 'http://a.example'], [1], true, {}, [' '], ['http://a.example', '\t']]) {
            let s = tk.server(await startServer({ corsOrigins: v }))
            assert.strictEqual((await handshake(s.port, 'http://a.example')).acao, undefined, JSON.stringify(v))
            assert.deepStrictEqual(s.errors, [MSG_CORS], JSON.stringify(v))
        }
    })

    it('給serverHapi時同樣作用於本套件之engine.io', async function() {
        let hs = Hapi.server({ host: '127.0.0.1', port: 0 })
        await hs.start()
        let wo = new WConversiServer({ serverHapi: hs, corsOrigins: ['*'] })
        try {
            assert.strictEqual(await wo.ready, true)
            assert.strictEqual((await handshake(hs.info.port, 'http://a.example')).acao, '*')
        }
        finally {
            await wo.stop()
            await hs.stop()
        }
    })

    it('/socket.io/socket.io.js 不提供(serveClient:false, 修 N30; engine.io 回400 Transport unknown); 不提供1.x之/web.html、/dist(修 N11)', async function() {
        //方案4.6原載「→ 404」: 實測為engine.io接手該路徑而回400(2026-12-08), 要旨「不提供客戶端腳本」不變
        let s = tk.server(await startServer())
        assert.strictEqual((await handshake(s.port, null, '/socket.io/socket.io.js')).status, 400)
        assert.strictEqual((await handshake(s.port, null, '/web.html')).status, 404)
        assert.strictEqual((await handshake(s.port, null, '/dist/w-conversi-client.umd.js')).status, 404)
    })

})
