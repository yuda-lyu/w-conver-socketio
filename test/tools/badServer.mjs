//連不上之對端(測試用): 一律以固定狀態碼回應之http伺服器, 與接受連線而不回應之TCP伺服器
import net from 'net'
import http from 'http'


//getFreePort, 以作業系統配發空埠後關閉再傳入(無人監聽之埠, 或供其後以同一埠起伺服器)
function getFreePort() {
    return new Promise((resolve, reject) => {
        let s = net.createServer()
        s.on('error', reject)
        s.listen({ port: 0, host: '127.0.0.1' }, () => {
            let p = s.address().port
            s.close(() => resolve(p))
        })
    })
}


//listen, 聽127.0.0.1之系統配發埠, 回傳{ port, url, count(), close() }, count為已收到之請求數或連線數
function listen(server, state) {
    let socks = new Set()
    server.on('connection', (sk) => {
        socks.add(sk)
        sk.on('error', () => {})
        sk.on('close', () => socks.delete(sk))
    })
    return new Promise((resolve, reject) => {
        server.on('error', reject)
        server.listen({ port: 0, host: '127.0.0.1' }, () => {
            let port = server.address().port
            resolve({
                port,
                url: `http://127.0.0.1:${port}`,
                count: () => state.n,
                close: () => new Promise((resolve) => {
                    for (let sk of socks) {
                        sk.destroy()
                    }
                    server.close(() => resolve())
                }),
            })
        })
    })
}


//startStatus, 任何請求(含升級)皆以status回應
function startStatus(status) {
    let state = { n: 0 }
    let server = http.createServer((req, res) => {
        state.n += 1
        res.writeHead(status, { Connection: 'close' })
        res.end()
    })
    server.on('upgrade', (req, sk) => {
        state.n += 1
        sk.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    })
    return listen(server, state)
}


//startSilent, 接受連線而不回應
function startSilent() {
    let state = { n: 0 }
    let server = net.createServer(() => {
        state.n += 1
    })
    return listen(server, state)
}


//rawHttp, 以原始TCP送出一則請求(text為其全文), 回傳至對端關閉或收到標頭為止之回應文字
function rawHttp(port, text) {
    return new Promise((resolve) => {
        let sk = net.connect({ port, host: '127.0.0.1' })
        let buf = ''
        sk.on('data', (d) => {
            buf += d.toString('latin1')
            if (buf.includes('\r\n\r\n')) {
                resolve({ text: buf, close: () => sk.destroy() })
            }
        })
        sk.on('error', () => {})
        sk.on('close', () => resolve({ text: buf, close: () => {} }))
        sk.write(text)
    })
}


export { getFreePort, startStatus, startSilent, rawHttp }
