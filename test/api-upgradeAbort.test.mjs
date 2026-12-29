//升級請求中途斷線時, 服務照常: 以子行程起伺服器, 其後之一般請求照常得到回應
//spec: 規則帳本sgud/rule/rulebook.md T11〈下層傳輸套件之最低版本〉
import assert from 'assert/strict'
import fs from 'fs'
import net from 'net'
import { fork } from 'child_process'
import { fileURLToPath } from 'url'


//freePort, 取一個目前可用之埠
let freePort = () => new Promise((resolve, reject) => {
    let s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
        let { port } = s.address()
        s.close(() => resolve(port))
    })
})


//runChild, 執行子行程並回傳其第一則回報, 未回報即結束者拋錯
let runChild = async () => {
    let cp = fork(fileURLToPath(new URL('./tools/upgradeAbortChild.mjs', import.meta.url)), [String(await freePort())], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true })
    let text = ''
    cp.stderr.on('data', (b) => {
        text += b.toString('utf8')
    })
    let closed = new Promise((resolve) => cp.once('close', () => resolve(null)))
    let killer = setTimeout(() => cp.kill(), 150000) //上限僅防懸置
    try {
        let r = await Promise.race([new Promise((resolve) => cp.once('message', resolve)), closed])
        if (r === null) {
            throw new Error(`the child ended without a result: ${text.slice(0, 300)}`)
        }
        return r
    }
    finally {
        clearTimeout(killer)
        cp.kill()
        await closed
    }
}


describe('api-upgradeAbort', function() {

    it('〈T11〉升級請求中途斷線(非服務路徑與服務路徑, 共9次), 服務照常', async function() {
        let r = await runChild()
        assert.deepEqual(r, { n: 9, status: 200 })
    })

    it('〈T11〉package.json 宣告 engine.io 6.6.13 以上、ws 8.23.4 以上, 使用端更新本套件時一併取得', function() {
        let pj = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
        let atLeast = (range, min) => {
            let v = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range).slice(1).map(Number)
            return v[0] === min[0] && (v[1] > min[1] || (v[1] === min[1] && v[2] >= min[2]))
        }
        assert.ok(atLeast(pj.dependencies['engine.io'], [6, 6, 13]), pj.dependencies['engine.io'])
        assert.ok(atLeast(pj.dependencies.ws, [8, 23, 4]), pj.dependencies.ws)
    })

})
