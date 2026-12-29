//子行程: 以公開入口自建伺服器(只聽127.0.0.1), 對非服務路徑與服務路徑各送出升級請求後隨即重設連線, 其後之一般請求照常得到回應者以process.send回報
import http from 'http'
import net from 'net'
import WConversiServer from '../../src/WConversiServer.mjs'


let HOST = '127.0.0.1'
let sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let port = Number(process.argv[2])
let wo = new WConversiServer({ port, host: HOST, verifyConn: () => true })
wo.on('error', () => {})
if (!await wo.ready) {
    throw new Error('server is not ready')
}

//abort, 送出升級請求, 等ms毫秒後以RST中斷
let abort = (path, ms) => new Promise((resolve) => {
    let s = net.connect(port, HOST, () => {
        s.write(`GET ${path} HTTP/1.1\r\nHost: ${HOST}:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`)
        setTimeout(() => {
            s.resetAndDestroy()
            resolve()
        }, ms)
    })
    s.on('error', () => {})
})

let n = 0
for (let path of ['/x', '/', '/socket.io/']) {
    for (let ms of [5, 50, 300]) {
        await abort(path, ms)
        await sleep(100)
        n++
    }
}
await sleep(1200) //等下層收尾

let status = await new Promise((resolve, reject) => {
    http.get({ host: HOST, port, path: '/socket.io/?EIO=4&transport=polling' }, (res) => {
        res.resume()
        resolve(res.statusCode)
    }).on('error', reject)
})
process.send({ n, status })
