//api-noPath 之子行程: 依設定起一個待測之伺服器(自建, 或掛載於外部 Hapi 伺服器), 以 IPC 交出埠並接受掛載、停止之指令
//設定(argv 之 JSON): kind 為 'self'(自建)、'host'(外部 Hapi 伺服器)、'plugin'(外部伺服器之 plugin 內之 server); verify 為是否給 verifyConn(只收 'Bearer t'); routes 為外部伺服器之路由預設
import Hapi from '@hapi/hapi'
import WConversiServer from '../../src/WConversiServer.mjs'
import { startServer } from './harness.mjs'


let { kind, verify, routes } = JSON.parse(process.argv[2])


//親行程結束或中斷 IPC 即結束
process.on('disconnect', () => process.exit(0))


let opt = verify ? { verifyConn: ({ authorization }) => authorization === 'Bearer t' } : {}
let wo = null
let onExecute = (func, input, pm) => pm.resolve(input)


//mount, 掛載於外部 Hapi 伺服器
async function mount(server) {
    wo = new WConversiServer({ ...opt, serverHapi: server })
    wo.on('execute', onExecute)
    await wo.ready
}


let server = null
let port = null
if (kind === 'self') {
    let s = await startServer(opt)
    s.wo.on('execute', onExecute)
    port = s.port
}
else {
    let hs = Hapi.server({ host: '127.0.0.1', port: 0, routes })
    hs.route([
        { method: 'GET', path: '/a', handler: () => 'ok' },
        { method: 'POST', path: '/b', handler: (request) => request.payload },
        { method: 'OPTIONS', path: '/{p*}', handler: () => 'opt' },
        { method: '*', path: '/any/{p*}', handler: () => 'any' },
    ])
    server = hs
    if (kind === 'plugin') {
        await hs.register({
            name: 'inner',
            register: (inner) => {
                server = inner
            },
        })
    }
    await mount(server)
    await hs.start()
    port = hs.info.port
}


//指令: 'stop' 停止本套件之伺服器(外部 Hapi 伺服器續行), 'mount' 再掛載一次
process.on('message', async (cmd) => {
    if (cmd === 'stop') {
        await wo.stop()
    }
    else if (cmd === 'mount') {
        await mount(server)
    }
    process.send({ done: cmd })
})
process.send({ port })
