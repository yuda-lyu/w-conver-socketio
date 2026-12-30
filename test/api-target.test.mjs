import assert from 'assert/strict'
import net from 'net'
import WConversiClient from '../src/WConversiClient.mjs'
import { startServer, newClient, createTracker } from './tools/harness.mjs'


//對應規則帳本 T12(客戶端opt.url: 給了而無效即同步拋錯, 所檢查之主機與實際連線者為同一個); 伺服端之port、host見api-lifecycle


let ERR = 'invalid opt.url: must be an http, https, ws or wss URL without a path'
let read = (url) => WConversiClient.parseOpt({ url }).url


//watchConnect, 執行fn(connects)期間攔下全部TCP連線而不真的連出, connects為各次連線之[主機, 埠]
async function watchConnect(fn) {
    let connects = []
    let waits = []
    let orig = net.Socket.prototype.connect
    net.Socket.prototype.connect = function(...args) {
        let a = Array.isArray(args[0]) ? args[0][0] : args[0]
        connects.push([a.host, Number(a.port)])
        process.nextTick(() => {
            this.destroy(new Error('blocked by the test'))
        })
        for (let w of waits.splice(0)) {
            w()
        }
        return this
    }
    connects.wait = async () => {
        while (connects.length === 0) {
            await new Promise((resolve) => waits.push(resolve))
        }
    }
    try {
        await fn(connects)
    }
    finally {
        net.Socket.prototype.connect = orig
    }
}


//withPage, 執行fn期間模擬瀏覽器頁面之location
function withPage(location, fn) {
    let ori = Object.getOwnPropertyDescriptor(globalThis, 'location')
    Object.defineProperty(globalThis, 'location', { value: location, configurable: true })
    try {
        fn()
    }
    finally {
        if (ori) {
            Object.defineProperty(globalThis, 'location', ori)
        }
        else {
            delete globalThis.location
        }
    }
}


//wrap, 於主機之起首、中段、結尾各放入字元v
function wrap(v) {
    return [`${v}srv`, `s${v}rv`, `srv${v}`]
}


let BAD_CHARS = ['!', '$', '&', '(', ')', '*', ',', '=', '~', '+', ';', '{', '}', '"', '\'', '`']
let SPACES = [' ', '\t', '\n', '\r', '\v', '\f', '\u{a0}', '\u{2028}', '\u{3000}', '\u{feff}', '\u{0}', '\u{1}', '\u{1f}', '\u{7f}', '\u{85}', '\u{9f}']
let PATHS = ['/ns', '/ns/', '/a/b', '/[x]', '/@other:2', '/中文', '//', '//x', '/.', '/./', '/..', '/%2f', '/%2e', '/\\']
let L63 = 'a'.repeat(63)
let LONG = `${L63}.`.repeat(3) + 'a'.repeat(61) //總長253


describe('api-target', function() {
    this.timeout(60000)

    let tk = createTracker()
    beforeEach(() => tk.begin())
    afterEach(() => tk.end())


    describe('opt.url給了而無效 → 同步拋錯, 訊息固定而不含該值, 不連線', function() {

        let groups = [
            ['空字串、只有空白', ['', ' ', '\t\n', '\u{3000}']],
            ['非字串', [0, 1, true, false, NaN, {}, [], ['http://srv:1'], new URL('http://srv:1'), () => 'http://srv:1', Symbol('x'), 1n]],
            ['漏寫協定', ['srv', 'srv:1', 'localhost:8080', '127.0.0.1:1', '127.0.0.1', 'not a url']],
            ['協定不在所列四種(含只差起首、結尾者)', ['ftp', 'mqtt', 'file', 'httpx', 'httpss', 'xhttp', 'htt', 'wsx', 'wsss', 'xws', 'w', 'http+unix'].map((v) => `${v}://srv:1`)],
            ['斜線數不對, 或以反斜線充當', ['http:srv:1', 'http:/srv:1', 'http:///srv:1', 'ws:/srv:1', 'http:\\\\srv:1', 'http:/\\srv:1', 'http://\\srv:1', 'http://srv\\', 'http://srv:1\\x', 'http://u\\x@srv:1']],
            ['沒有主機', ['http://', 'http://:1', 'http://u:p@', 'http:///', 'http://?x=1']],
            ['帶路徑(伺服器只有根命名空間)', PATHS.flatMap((v) => [`http://srv${v}`, `http://srv:1${v}?x=1#z`, `http://u:p@[::1]:1${v}#z`])],
            ['沒有頁面可補全之相對網址', ['/', '/?x=1', '//srv:1', '/x']],
            ['主機含不收之字元', ['%73', ...BAD_CHARS].flatMap(wrap).map((v) => `http://${v}:1`)],
            ['任何一處含空白或控制字元(頭尾除外)', SPACES.flatMap((v) => [`ht${v}tp://srv:1`, `http:/${v}/srv:1`, `http://s${v}rv:1`, `http://srv:${v}1`, `http://u${v}:p@srv:1`, `http://srv:1/?a${v}b`, `http://srv:1/#a${v}b`])],
            ['主機總長逾253或單段逾63', [`${LONG}a`, `a${L63}`, `srv.a${L63}.x`].map((v) => `http://${v}:1`)],
            ['埠為0、逾65535或不是數字', ['http://srv:0', 'http://srv:00/', 'http://srv:65536', 'http://srv:1x', 'http://srv:-1', 'http://srv:+1', 'http://srv:1:2']],
            ['方括號內不是IPv6, 或IPv6沒有方括號', ['http://[srv]:1', 'http://s[r]v:1', 'http://[::1]x:1', 'http://[::1', 'http://::1:1', 'http://[fe80::1%25eth0]:1', 'http://[1.2.3.4]:1']],
        ]
        for (let [name, urls] of groups) {
            it(name, async function() {
                await watchConnect(async (connects) => {
                    for (let url of urls) {
                        assert.throws(() => new WConversiClient({ url }), { message: ERR }, String(url))
                    }
                    await new Promise((resolve) => setImmediate(resolve))
                    assert.deepEqual([...connects], [])
                })
            })
        }

        it('讀取拋錯者同; undefined與null為未給, 取預設', function() {
            let opt = {
                get url() {
                    throw new Error('SECRET')
                },
            }
            assert.throws(() => WConversiClient.parseOpt(opt), { message: ERR })
            for (let url of [undefined, null]) {
                assert.equal(read(url), 'http://localhost:8080')
            }
        })

    })


    describe('可用之網址', function() {

        //列: [網址, 交給socket.io-client之網址, 主機, 埠]
        let table = [
            ['http://srv:1', 'http://srv:1', 'srv', 1],
            ['https://srv:1', 'https://srv:1', 'srv', 1],
            ['ws://srv:1', 'ws://srv:1', 'srv', 1],
            ['wss://srv:1', 'wss://srv:1', 'srv', 1],
            ['Https://SRV:1', 'https://srv:1', 'srv', 1],
            [' http://srv:1\n', 'http://srv:1', 'srv', 1],
            ['http://srv', 'http://srv', 'srv', 80],
            ['wss://srv', 'wss://srv', 'srv', 443],
            ['http://srv:', 'http://srv', 'srv', 80],
            ['http://srv:0081', 'http://srv:81', 'srv', 81],
            ['http://srv:65535', 'http://srv:65535', 'srv', 65535],
            ['http://中文.example:1', 'http://xn--fiq228c.example:1', 'xn--fiq228c.example', 1],
            ['http://s_r-v.example:1', 'http://s_r-v.example:1', 's_r-v.example', 1],
            [`http://${LONG}:1`, `http://${LONG}:1`, LONG, 1],
            ['http://a:1@b:2@srv:1', 'http://srv:1', 'srv', 1],
            ['http://srv:1/', 'http://srv:1/', 'srv', 1],
            ['http://srv:1/?x=1&y=%20#z', 'http://srv:1/?x=1&y=%20#z', 'srv', 1],
            ['http://srv?x=1', 'http://srv?x=1', 'srv', 80],
            ['http://srv#z', 'http://srv#z', 'srv', 80],
            ['http://srv:1?u=http://other:2/@x', 'http://srv:1?u=http://other:2/@x', 'srv', 1],
            ['http://srv:1/?a[0]=1', 'http://srv:1/?a%5B0%5D=1', 'srv', 1],
            ['http://[::1]:1', 'http://[::1]:1', '::1', 1],
            ['http://u:p@[0:0:0:0:0:0:0:1]:1/?a[0]=1', 'http://[::1]:1/?a%5B0%5D=1', '::1', 1],
        ]

        it('以解析後之主機重新組出, 兩種傳輸皆連往所寫之主機與埠', async function() {
            for (let [url, uri, host, port] of table) {
                assert.equal(read(url), uri, url)
                for (let transport of ['polling', 'websocket']) {
                    await watchConnect(async (connects) => {
                        let c = newClient(url, { ioSettings: { reconnection: false, transports: [transport] } })
                        await connects.wait()
                        assert.deepEqual([...connects], [[host, port]], `${url} ${transport}`)
                        await c.wo.close()
                    })
                }
            }
        })

        it('隨機拼接之網址: 收下者之主機與埠同標準解析(URL)所得, 且所寫之路徑為空或/', function() {
            let parts = ['srv', 'a', '1', '127.0.0.1', '.', ':', ':1', ':0', ':80', '@', '/', '//', '\\', '?', '#', '[', ']', '[::1]', '%', '%2e', '{', '"', ';', '$', ',', '=', '-', '_', ' ', '\t', '中', 'u:p@', L63, '?a[0]=1', 'SRV', '/?', '/#', '/.', '/%2f']
            let heads = ['http://', 'http://srv', 'https://a', 'ws://srv:1', 'WSS://', 'http:/', ' http://1']
            let seed = 7
            let pick = (list) => { //固定種子之線性同餘, 使每次之網址相同
                seed = (seed * 48271) % 2147483647
                return list[seed % list.length]
            }
            let n = { taken: 0, refused: 0 }
            for (let i = 0; i < 20000; i++) {
                let url = pick(heads)
                for (let k = i % 5; k > 0; k--) {
                    url += pick(parts)
                }
                let r = null
                try {
                    r = read(url)
                }
                catch (err) {
                    assert.equal(err.message, ERR)
                    n.refused++
                    continue
                }
                n.taken++
                let a = new URL(url.trim())
                let b = new URL(r)
                assert.deepEqual([b.protocol, b.hostname, b.port, b.username, b.pathname], [a.protocol, a.hostname, a.port, '', '/'], JSON.stringify(url))
                let path = url.trim().split('//').slice(1).join('//').replace(/^[^/?#]*/, '').split(/[?#]/)[0] //取自所寫之網址, 不經解析
                assert.ok(path === '' || path === '/', JSON.stringify(url))
            }
            assert.ok(n.taken > 2000 && n.refused > 2000, JSON.stringify(n)) //兩者皆有相當數量, 比對才有意義
        })

        it('實際連線: 查詢參數(含名稱帶方括號與中文者)送達伺服器之verifyConn', async function() {
            let got = []
            let s = tk.server(await startServer({ verifyConn: (o) => got.push(o.query) > 0 }))
            s.wo.on('execute', (f, i, pm) => pm.resolve(f))
            for (let url of [s.url, `${s.url}/`, `${s.url.replace('http:', 'ws:')}/?a[0]=1&b=%5Bx%5D&中=文#z`]) {
                let c = tk.client(newClient(url))
                assert.equal(await c.wo.execute('f'), 'f')
            }
            let { 'a[0]': a0, b, 中: zh } = got.at(-1)
            assert.deepEqual({ a0, b, zh }, { a0: '1', b: '[x]', zh: '文' })
        })

        it('瀏覽器之相對網址: 以頁面之協定與主機補全, 其餘同一規則; 頁面無可用之協定與主機者不收', function() {
            withPage({ protocol: 'https:', host: 'page.example:3000' }, () => {
                for (let [url, uri] of [
                    ['/', 'https://page.example:3000/'],
                    ['/?x=1', 'https://page.example:3000/?x=1'],
                    ['//srv:1', 'https://srv:1'],
                    ['//srv:1/?a[0]=1', 'https://srv:1/?a%5B0%5D=1'],
                    ['http://srv:1', 'http://srv:1'],
                ]) {
                    assert.equal(read(url), uri, url)
                }
                for (let url of ['/ns', '/./', '//', '///srv', '//srv,x/', '//srv:0', '/\\srv', 'srv', '?x=1']) {
                    assert.throws(() => read(url), { message: ERR }, url)
                }
            })
            for (let location of [undefined, null, {}, { protocol: 'http:' }, { host: 'srv' }, { protocol: 'file:', host: '' }]) {
                withPage(location, () => {
                    assert.throws(() => read('/'), { message: ERR })
                })
            }
        })

    })

})
