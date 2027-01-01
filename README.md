# w-conver-socketio
An operator for socket.io in nodejs and browser.

![language](https://img.shields.io/badge/language-JavaScript-orange.svg) 
[![npm version](http://img.shields.io/npm/v/w-conver-socketio.svg?style=flat)](https://npmjs.org/package/w-conver-socketio) 
[![license](https://img.shields.io/npm/l/w-conver-socketio.svg?style=flat)](https://npmjs.org/package/w-conver-socketio) 
[![npm download](https://img.shields.io/npm/dt/w-conver-socketio.svg)](https://npmjs.org/package/w-conver-socketio) 
[![npm download](https://img.shields.io/npm/dm/w-conver-socketio.svg)](https://npmjs.org/package/w-conver-socketio) 
[![jsdelivr download](https://img.shields.io/jsdelivr/npm/hm/w-conver-socketio.svg)](https://www.jsdelivr.com/package/npm/w-conver-socketio)

## 定位
以socket.io提供前後端函數執行、廣播與交付之通訊器

本套件為**socket.io轉接層**:只負責傳輸(HTTP/Hapi、socket.io、重連、封包守門、握手時之`verifyConn`呼叫與停止時之拆除).協定與會期核心(封套、分片與組裝、握手協商、請求與回覆、推送、取消、逾時、資源上限、違規處置、監聽者隔離、診斷遮罩)由共用套件[`w-conver-core`](https://github.com/yuda-lyu/w-conver-core)負責,本套件不含第二份實作;換用其他傳輸(如`w-conver-ws`)者共用同一個核心.核心之函數(`encodeEnvelope`、`createAssembler`、`sendChunks`、`ERR_CODES`等)請改由`w-conver-core/src/WConvercr.mjs`匯入(見〈Upgrade Notes〉).

## 何時用 / 不適用
- 適用:瀏覽器或Node.js前端呼叫Node.js伺服端函數(`execute`),並接收伺服端之推送(`pushAll`、`pushTo`)
- 適用:網路環境可能擋WebSocket,需要socket.io之長輪詢退路;大型資料以二進位分片、視窗送出並回報進度
- 不適用:只需原生WebSocket請用`w-conver-ws`;一次性HTTP請求或大檔上傳下載請用`w-conver-hapi`
- 不適用:只需把伺服端函數映射到前端呼叫,可用`w-comor-socketio`
- 不適用:本套件不驗證token,身分驗證由使用方之`verifyConn`完整負責(見〈身分驗證責任〉)

## API 一覽
<!-- wpt:api:start files=WConversiServer.mjs,WConversiClient.mjs -->

| 名稱 | 參數 | 說明 |
| --- | --- | --- |
| WConversiServer | [opt], [opt.port], [opt.host], [opt.serverHapi], [opt.pathPolling], [opt.corsOrigins], [opt.verifyConn], [opt.chunkBytes], [opt.maxMessageBytes], [opt.maxPendingPerConn], [opt.maxPendingBytesPerConn], [opt.maxPendingBytesTotal], [opt.maxInflightPerConn], [opt.maxConns], [opt.window], [opt.ackTimeoutMs], [opt.partialTtlMs], [opt.onTrace], [opt.funLog], [opt.logDetail], [opt.debug] | 建立SocketIO伺服器(協定版本2; 與1.x不互通) |
| WConversiClient | [opt], [opt.url], [opt.pathPolling], [opt.getToken], [opt.tokenType], [opt.ioSettings], [opt.chunkBytes], [opt.maxMessageBytes], [opt.maxPendingPerConn], [opt.maxPendingBytesPerConn], [opt.window], [opt.ackTimeoutMs], [opt.partialTtlMs], [opt.timeout], [opt.onTrace], [opt.funLog], [opt.logDetail], [opt.debug] | 建立SocketIO使用者(Node.js與Browser)端物件(協定版本2; 與1.x不互通) |

<!-- wpt:api:end -->

## Parts
`w-conver-socketio` includes 2 parts: 
* `w-conver-socketio-server`: for nodejs server(`src/WConversiServer.mjs`)
* `w-conver-socketio-client`: for nodejs(`src/WConversiClient.mjs`) and browser(`dist/w-conversi-client.umd.js`) client

The transport-agnostic core of protocol 2(serialize, chunk, assemble, windowed send, sessions) is provided by `w-conver-core`(`import { … } from 'w-conver-core/src/WConvercr.mjs'`); `w-conver-socketio` no longer exports it.

## Installation

### Using npm(ES6 module):
```alias
npm i w-conver-socketio
```

#### Example for w-conver-socketio-server:
> **Link:** [[dev source code](https://github.com/yuda-lyu/w-conver-socketio/blob/master/srv.mjs)]
```alias
import WConversiServer from 'w-conver-socketio/src/WConversiServer.mjs'

let wo = new WConversiServer({
    port: 8080, //預設只綁定 127.0.0.1; 需對外服務者明給 host: '0.0.0.0'
    verifyConn: ({ apiType, authorization }) => {
        //身分驗證責任在使用方: 此處僅示範, 實務須完整驗證token(有效、使用者存在且啟用、部署方授權)
        return authorization === 'Bearer demo-token'
    },
})
wo.on('error', (msg) => {
    console.log('Server: error', msg)
})
wo.on('connChange', (ids) => {
    console.log(`Server: now clients: ${ids.length}`)
})
wo.on('execute', (func, input, pm, ctx) => {
    if (func === 'add') {
        pm.resolve(input.p1 + input.p2)
    }
    else {
        pm.reject('unknown func')
    }
})
wo.on('clientPush', (data, ctx) => {
    console.log('Server: clientPush', ctx.mode, data)
})
let ok = await wo.ready //true: 已監聽; false: 啟動失敗(原因見error事件)

//推送給全部連線, resolve { total, ok, failed }
let r = await wo.pushAll({ text: 'server push hi', data: new Uint8Array([66, 97, 115]) })

//停止: 取消處理中之請求、斷開全部連線並釋放埠
await wo.stop()
```

#### Example for w-conver-socketio-client:
> **Link:** [[dev source code](https://github.com/yuda-lyu/w-conver-socketio/blob/master/scla.mjs)]
```alias
import WConversiClient from 'w-conver-socketio/src/WConversiClient.mjs' //Node.js請用src版; dist之用戶端為瀏覽器版

let wo = new WConversiClient({
    url: 'http://127.0.0.1:8080',
    getToken: () => 'demo-token', //每次(重)連線與每則請求前呼叫, 送出 authorization: 'Bearer demo-token'
})
wo.on('connOpen', () => {
    console.log('client: connOpen')
})
wo.on('connClose', (reason) => {
    console.log('client: connClose', reason)
})
wo.on('connReconnect', () => {
    console.log('client: connReconnect')
})
wo.on('error', (msg) => {
    console.log('client: error', msg)
})
wo.on('serverPush', (data, ctx) => {
    console.log('client: serverPush', ctx.mode, data)
})

try {
    let r = await wo.execute('add', { p1: 1, p2: 2 }, ({ prog, p, m }) => {
        console.log('client: progress', m, prog)
    })
    console.log('client: add=', r) //3
    await wo.push('client push hi', null, { mode: 'broadcast' })
}
catch (err) {
    console.log('client: failed', err) //固定詞彙(如'disconnected'、'timeout'、'permission denied'), 或伺服器pm.reject之值(見〈失敗通道〉)
}

await wo.close()
```

### In a browser(UMD module):

Add script for w-conver-socketio-client.
```alias
<script src="https://yuda-lyu.github.io/w-conver-socketio/dist/w-conversi-client.umd.js"></script>
```

#### Example for w-conver-socketio-client:
> **Link:** [[dev source code](https://github.com/yuda-lyu/w-conver-socketio/blob/master/web.html)]
```alias
let WConversiClient = window['w-conversi-client']
let wo = new WConversiClient({
    url: 'http://127.0.0.1:8080',
    getToken: function() {
        return 'demo-token'
    },
})
wo.on('serverPush', function(data, ctx) {
    console.log('client web: serverPush', ctx.mode, data)
})
wo.execute('add', { p1: 1, p2: 2 })
    .then(function(r) {
        console.log('client web: add=', r) //3
    })
    .catch(function(err) {
        console.log('client web: failed', err)
    })
```

## 用法

伺服端與Node.js用戶端寫在同一支程式(以系統配發之埠啟動, 埠由`funLog`之`'listening'`取得).Node.js用戶端請匯入`src`版:`dist`之用戶端為瀏覽器版.

```alias
import WConversiServer from 'w-conver-socketio/src/WConversiServer.mjs'
import WConversiClient from 'w-conver-socketio/src/WConversiClient.mjs'

//伺服端
let port = null
let wos = new WConversiServer({
    port: 0,
    funLog: (label, safe) => {
        if (label === 'listening') {
            port = safe.port
        }
    },
})
wos.on('execute', (func, input, pm) => {
    if (func === 'add') {
        pm.resolve(input.p1 + input.p2)
    }
    else {
        pm.reject('unknown func')
    }
})
await wos.ready

//用戶端
let woc = new WConversiClient({ url: `http://127.0.0.1:${port}` })
let r = await woc.execute('add', { p1: 1, p2: 2 })
console.log(r)
// => 3

await woc.close()
await wos.stop()
```

### 身分驗證責任
本套件不驗證token,只於各關卡呼叫使用方注入之函數;未注入時之預設為放行或無身分.使用方須自行完整驗證——`verifyConn`驗連線與每則請求之token(含本系統使用者存在、啟用、部署方授權),於握手(`apiType:'connect'`)與每則請求(`'execute'`、`'push'`)各呼叫一次,回傳(或resolve)嚴格等於`true`才放行,其他值、拋錯或reject一律拒絕(`'permission denied'`),token撤銷於下一則請求即生效;本套件不提供依token反查執行身分之關卡與表操作授權.處理函數之`ctx`不含token(`execute`為`{ clientId, address }`、`clientPush`為`{ clientId, address, mode }`),需依身分授權之函數,由使用方於請求之`input`內帶應用層token,於`execute`、`clientPush`之處理函數內自行反查並同等完整驗證(不可只解碼或只查id),含函數層級之角色或成員檢查.
- **未給`verifyConn`時,全部連線與請求一律放行(無任何身分檢查)**;生產環境一律須給`verifyConn`,並於上層另行控管存取(綁定位址、防火牆、反向代理).給了而不是函數(或讀取拋錯)者全部拒絕並發一則`error('invalid verifyConn: …')`.
- `tokenType`為空字串或只含空白者視為未給,用預設`'Bearer'`.
- `verifyConn`於握手須在`opt.ackTimeoutMs`(預設30秒)內落定:逾期者伺服端發`error('protocol error')`並中斷該連線,用戶端自動重連而重新驗證;其後才落定之結果不採用.期限只對非同步之等待有效,同步執行中者無法中斷.握手另受socket.io之45秒上限,`ackTimeoutMs`大於45000者於握手以45秒為準,到時只中斷連線而不發`error`.
- `verifyConn`之引數物件為凍結物件;其`query`、`headers`為該次呼叫之淺複本,於其內改動不影響同一連線其後之呼叫.
- 診斷細節(`funLog`、`logDetail`)以該請求之token(`tokenType`之後至少4字元者)為秘密遮罩;`pm.reject`之值亦同.

### 失敗通道
- 建構時同步拋錯(訊息為`'invalid opt.<鍵>: must be …'`,不含所給之值)者只有下列各項,其餘之鍵給了而無效時取預設(`opt.debug`為`true`時警告):
  - 連線目標與監聽位址:用戶端`url`、伺服端`port`、`host`給了而無效(含空字串、只含空白),不改用預設之位址;`undefined`、`null`為未給,用預設.`url`須為`協定://主機:埠`之形式,協定為`http`、`https`、`ws`、`wss`,其後只可接`/`、查詢參數與`#`(反向代理之子路徑用`opt.pathPolling`);於瀏覽器另收以`/`或`//`開頭者,以頁面之協定與主機補全.
  - `serverHapi`不是Hapi伺服器(`listener`須為`http.Server`或`https.Server`,`info`須為物件,且具`route`、`ext`、`register`、`start`、`stop`),或已被其他實例掛載.
  - 已移除之鍵`strSplitLength`、用戶端`token`給了值;`opt`給了而不是一般物件(陣列、數字等,訊息為`'invalid opt: must be a readable object'`).
- 詞彙以`w-conver-core`之`ERR_CODES`為準(`import { ERR_CODES } from 'w-conver-core/src/WConvercr.mjs'`);reject值、`error`事件值與`connClose`之`reason`皆屬其中,本套件不增列(例外:`corsOrigins`無效時之`error`警告字串,見`opt.corsOrigins`;以及使用方自行給出之值——伺服器`pm.reject`之值[遮罩後]、`{ signal }`之`signal.reason`——原樣或遮罩後交給呼叫者,不屬固定詞彙).
- 用戶端`execute`、`push`:成功resolve任何值(含`0`、`false`、`''`、`null`);失敗reject固定詞彙`'disconnected'`、`'disconnected by server'`、`'timeout'`、`'permission denied'`、`'message too large'`、`'too many pending'`、`'server busy'`、`'partial expired'`、`'no handler'`、`'handler error'`、`'protocol error'`、`'protocol version mismatch'`、`'getToken failed'`、`'invalid …: …'`(參數無效),或伺服器`pm.reject`之值(遮罩後);以`{ signal }`中止者reject該`signal.reason`.
- 斷線:傳輸中斷時,已送出任一片之`execute`、`push` reject `'disconnected'`(不於重連後補送),用戶端自動重連;尚在等候握手(伺服器hello)之呼叫保留至重連後送出(各受自身`timeout`、`signal`約束).不會再重連者(`ioSettings.reconnection`為`false`,或重連次數耗盡)視為終止:排隊與其後之呼叫皆reject `'disconnected'`,用戶端發一次`error('disconnected')`,須另建用戶端;連不上而仍在重試者見下列〔連不上〕.伺服器主動斷線(`stop()`、片段或封套之協定違規累計3次)時,在途、排隊與其後之呼叫皆reject `'disconnected by server'`,用戶端另發`error('disconnected by server')`、`connClose`之`reason`為`'disconnected by server'`,且不再自動重連(須另建用戶端);socket.io封包本身不合(見〈Breaking changes〉#11)者,伺服器直接中斷傳輸,用戶端視同傳輸中斷而重連.握手被拒(`'permission denied'`)後用戶端永久關閉、不再自動重試(見〈Upgrade Notes〉).`close()`後之呼叫reject `'disconnected'`(用戶端已因伺服器主動斷線而永久關閉者,其後之`close()`不改寫既有之終態,呼叫仍reject `'disconnected by server'`).
- 連不上:每一次建立連線失敗(連線被拒、逾時、對端以非成功之HTTP狀態碼回應、握手完成前中斷)發觀察事件`connect-failed`(`{ attempt, status }`);每一段連不上之期間只發一次`error('can not connect')`,自第一次失敗起算,握手完成後才重新計.該事件表示**仍在重試**,不是關閉:用戶端繼續自動重連,等候中之呼叫不因此落定(各受自身`timeout`、`signal`約束),伺服器可連上後自動恢復.已連上而中斷者照舊發`connClose`,其後第一次重連失敗時才發.`status`為HTTP狀態碼(如`401`、`503`),取不到者無此鍵(連線被拒、逾時、瀏覽器之WebSocket).原錯誤只進診斷(`funLog`、`logDetail`).不再重試者(`ioSettings.reconnection`為`false`之首次失敗、最後一次重試失敗)不發此事件而發`error('disconnected')`;已有確定原因而永久關閉者(握手被拒、版本不合、`getToken`失敗、伺服器主動斷線、`close()`)亦不發.
- 邊界:①`stop()`只通知已完成握手(已有連線會期)之用戶端;尚在握手中(`verifyConn`之結果未出)之用戶端收不到通知,與網路中斷同樣持續重試,停止期間才落定之握手結果以中斷傳輸收尾(不送`'permission denied'`,否則用戶端會永久關閉),故伺服器重啟後可自動重新連上.②`connReconnect`於socket.io之重連事件(傳輸重新連上)即發,早於伺服端hello;呼叫於hello完成後才送出.③單一片之ack逾時(`ackTimeoutMs`)時,已交給傳輸之位元組無從收回,核心以異常中斷(`terminate`)整條連線,同連線其他在途呼叫一併reject `'disconnected'`,用戶端自動重連(改前只有該則呼叫得`'timeout'`;見〈Breaking changes〉#14).
- HTTP請求之請求目標不含路徑者回400(自建伺服器與外部`serverHapi`皆然,任何方法),本體為`{ statusCode: 400, error: 'Bad Request', message: 'Bad Request' }`.給`serverHapi`時,本套件為此於該伺服器註冊一個`onRequest`擴充:只處置此類請求,其餘一律放行;同一伺服器只註冊一次,`stop()`後仍保留.
- 用戶端`push`成功resolve `undefined`;伺服器之`clientPush`不自動轉送其他用戶端(需轉送者於處理函數內呼叫`pushAll`或`pushTo`).
- 用戶端握手前之`getToken`拋錯或reject:發`error('getToken failed')`並關閉用戶端(不以空token握手),其後之呼叫reject `'getToken failed'`;每則請求前之`getToken`失敗則該則reject `'getToken failed'`並發`error('getToken failed')`,用戶端不關閉.握手前取得權杖之結果(成功或失敗)出來時,該次傳輸已中斷者,其結果不使用、用戶端不因此關閉,重連時另取一次.
- 用戶端`connOpen`於握手完成(收到伺服端hello)後才發出;呼叫於hello完成後才送出.
- 伺服端`error`事件與用戶端`error`事件:只發固定詞彙字串(與他套件以物件為`error`引數者不同,共用監聽者時須分辨);細節經`funLog`(wsemi getDiag,遮罩憑證).
- `pushAll`先檢查資料可否序列化,0連線時亦reject `'invalid output: must be serializable'`;可序列化而0連線時resolve `{ total: 0, ok: 0, failed: 0 }`.
- `onTrace`:觀察事件(凍結物件,不含資料值),供測試同步與監看.
- 用戶端之`opt.ioSettings.extraHeaders`:於Node以輪詢連線時,伺服器若把請求轉址至另一來源,這些標頭會一併送去;憑證請以`opt.getToken`給,不放標頭.

### 進度回調
`execute`、`push`、`pushAll`、`pushTo`之`cbProgress`收`{ prog, p, m }`,`prog`為0～100整數,`m`為`'upload'`或`'download'`:

| `m` | `prog`之依據 | `p` |
|---|---|---|
| `'upload'` | 對端已確認之位元組數 | 已確認之位元組數(`pushAll`為各連線合計) |
| `'download'`(只有`execute`之回覆) | 已收之片數 | 已收之位元組數 |

下載時末片通常較短,故`prog`與`p`之比例不同(如兩片之回覆,收到第一片時`prog`為50,而`p`可能已接近全部);要依位元組顯示者用`p`.

### 上限與資源
- 收端之片數上限為`ceil(maxMessageBytes / min(chunkBytes, 16384))`(16384為協定之最小片長`MIN_CHUNK_BYTES`),使片長較小之一端送出之合法訊息不被判過大;多片訊息之非末片短於此最小片長者以`'protocol error'`拒收並計違規(兩端皆用本套件者不受影響:非末片恆為兩端`chunkBytes`之較小者);單片訊息即收即交,不受組裝中之訊息數與位元組上限約束(仍受`maxMessageBytes`約束).
- 已拒收(`too many pending`、`server busy`等)訊息之後續片,片數與原片相同且`seq < total`者回原碼且不計違規(每id至多16片);其餘照常檢查.
- 伺服器`maxInflightPerConn`(每連線,預設64)為兩項上限:**請求名額**——`execute`自收到起占用一個名額,至其回覆之全部片段獲對端ack(或被取消、ack逾時、連線結束)才釋放,監聽者落定`pm`並不釋放;故慢速連線(遲遲不ack回覆)可能使新請求得`'too many pending'`(預期之背壓,可稍後重試或調高`maxInflightPerConn`).請求被取消(逾時、`signal`)後,處理函數未落定前仍占名額,以限制同時執行之處理函數數;客戶端`push`(無回覆)驗證通過並回ack即釋放.**外送上限**——`pushAll`、`pushTo`於該連線之外送(含傳送中之回覆)達此數時以`'server busy'`落定;回覆本身不因此被拒.
- 伺服器`maxConns`(同時連線數上限,1～1000000,預設10000):自傳輸連線建立起算,**含尚未通過握手者**,連線結束即扣除;同一連線之後續請求(長輪詢、輪詢升級為WebSocket)不另計、不被拒.達上限時新連線於建立前被拒(輪詢得HTTP 403,直接以WebSocket連線者得400),已連上者不受影響,用戶端視為暫時失敗而自動重試,有名額後自動連上.每次拒絕發觀察事件`conn-refused`(`{ count, max }`),每一段滿載期間只發一次`error('server busy')`,連線數低於上限後才重新計.此上限為單一伺服器實例全部連線之合計,不分來源.須調整者以`new WConversiServer({ maxConns: 2000 })`設定;每條閒置連線之記憶體約16 KB(行程之常駐記憶體約43 KB;Node.js 26,Windows,以WebSocket連線,已握手而無呼叫,由500條與2000條之差得出),據以乘上連線數估計.
- 兩端對端hello之`chunkBytes`須為16384～1048576,不合者`'protocol version mismatch'`.socket.io無獨立之客戶端hello,故客戶端於握手`auth`另帶己方`chunkBytes`,伺服端以不超過它之片長外送(舊客戶端不送者,伺服端用己方片長).
- 其餘上限(`maxMessageBytes`、`maxPendingPerConn`、`maxPendingBytesPerConn`、`maxPendingBytesTotal`、`window`、`ackTimeoutMs`、`partialTtlMs`)與惡意輸入之處置見`w-conver-core`之README〈資源上限與惡意輸入〉.

### 值之往返
序列化為wsemi obj2u8arr(2026-12-31實測):`0`、`false`、`''`、`null`、`{}`、`[]`與各種型別陣列、`DataView`、`Buffer`、`ArrayBuffer`(直接、為物件屬性值或陣列元素)以原種類往返(`Buffer`於瀏覽器得`Uint8Array`;兩端皆須為1.0.114以上之版本,較舊者只有`Uint8Array`、`Uint16Array`、`ArrayBuffer`如此);值為`undefined`之鍵消失;`NaN`、`±Infinity`成`null`;`-0`成`0`;`Date`成ISO字串;`Error`成`'Error: 訊息'`.`BigInt`與循環參照不可序列化:用戶端`execute`、`push`之輸入為`'invalid input: must be serializable'`,伺服端`pushAll`、`pushTo`之資料與`pm.resolve`之值為`'invalid output: must be serializable'`.

資料一律於呼叫當下即編碼(`pm.resolve`給Promise者於其落定時),其後改動原物件不影響送出之內容.

### 傳輸實測(2026-12-08, Node 24, 本機迴環;單位MiB/s)
- `opt.window`(同時未ack之片數):RTT≈0時對吞吐不敏感(20MiB,各窗口3次取中位數:window 1為159.6、4為133.3、16為185.9);以延遲代理模擬RTT≈40ms(8MiB、chunk 512KiB,各窗口1次)時隨窗口上升(window 1為7.3、2為13.8、4為25.3、8為41.8、16為50.5).
- 長輪詢之單一POST上限為`maxHttpBufferSize = ceil(chunkBytes/3)×4 + 65536`(chunk 512KiB為764588位元組),實測最大POST為699158位元組(餘裕65430位元組).

## Breaking changes

### 晚於1.0.115
線上格式不變,與先前版本(協定2)互通.

| 項目 | 改前 | 改後 | 使用端該怎麼改 |
|---|---|---|---|
| 用戶端連不上而仍在重試 | 不發`error`,亦無觀察事件 | 每一段連不上之期間發一次`error('can not connect')`,每次失敗發觀察事件`connect-failed` | 收到`error`即當成已關閉(如立即另建用戶端、結束行程)者,排除此詞彙:用戶端仍在重試,會自行恢復 |
| 伺服端同時連線數 | (新增之上限) | 上限`maxConns`預設10000,達上限時拒絕新連線並發`error('server busy')` | 須同時逾10000條連線者給`maxConns`;`error`監聽者若對任何值皆結束服務,排除`'server busy'` |
| 用戶端`opt.url`含不可見之格式字元(如U+00AD、U+200B、U+2060) | 在主機者去除後照收,在查詢參數者原樣送出 | 建構時同步拋錯`'invalid opt.url: must be …'` | 移除該字元;查詢參數內確有需要者先以`encodeURIComponent`編碼 |
| 以產生器函數(`function*`)作為`verifyConn`、`getToken`、`onTrace`、`funLog` | 視為函數,但其內容不會執行 | 視為給了而無效(`verifyConn`全部拒絕並發`error`,其餘不使用) | 改用一般函數或`async`函數 |
| `funLog`回傳只有`then`之物件(非Promise) | 會呼叫其`then` | 不呼叫(本套件不等候亦不使用其結果) | 不必改;靠該呼叫才執行之工作改為於函數內直接執行 |

### 晚於1.0.114
線上格式不變,與先前版本(協定2)互通.

| 項目 | 改前 | 改後 | 使用端該怎麼改 |
|---|---|---|---|
| `opt.debug`為`true`而有未宣告之鍵 | 無訊息 | 每個鍵警告一次(只列鍵名) | 改正拼錯之鍵;另有用途之鍵不必移除 |

### 晚於1.0.113
線上格式不變,與先前版本(協定2)互通.

| 項目 | 改前 | 改後 | 使用端該怎麼改 |
|---|---|---|---|
| 資料內之型別陣列(`Uint8Array`以外)、`DataView`、`Buffer` | 收到者為一般物件(`Buffer`為`{ type: 'Buffer', data: [...] }`),`BigInt64Array`、`BigUint64Array`被拒 | 收到者為原種類(`Buffer`於瀏覽器為`Uint8Array`) | 移除自行轉回之程式;兩端一起更新,較舊之一端不能讀這些型別 |
| 用戶端`opt.url`、伺服端`opt.port`、`opt.host`給了而無效(含空字串) | 取預設(`http://localhost:8080`、`8080`、`127.0.0.1`);只含空白之`url`、`host`原樣使用 | 建構時同步拋錯`'invalid opt.<鍵>: must be …'` | 要用預設者不給該鍵,或給`undefined`、`null`;值來自環境變數或設定檔而可能為空字串者,先轉為`undefined` |
| `opt.url`漏寫協定(`'localhost:8080'`)、協定不是`http`、`https`、`ws`、`wss`,或帶`/`以外之路徑 | 照收;帶路徑者連不上 | 同上 | 寫完整之網址;反向代理之子路徑改以`opt.pathPolling`給 |
| 用戶端之`opt`給了而不是一般物件(陣列、數字、字串等) | 視為未給,全部取預設 | 同步拋`'invalid opt: must be a readable object'`(同伺服端) | 給一般物件,或不給 |
| 握手時`verifyConn`遲不落定 | 連線停在握手中,至多45秒後由socket.io中斷,無通知 | 以`ackTimeoutMs`(預設30秒)為期限,逾期發`error('protocol error')`並中斷該連線,用戶端自動重連;`onTrace`依序有`hello-timeout`,其後才落定者另有`verify-late` | 通常不必改;驗證需時較長者調高`ackTimeoutMs`(至多45秒有效) |
| 同一傳輸連線於前一次握手尚未落定時又送出握手 | 兩次皆進行驗證 | 發`error('protocol error')`並中斷該傳輸連線,前一次之結果不使用 | 不必改(本套件之用戶端不會如此) |
| 傳輸中斷重連後,中斷前之`getToken`才有結果 | 成功者可能多送一次握手而使新連線無法使用;失敗者關閉用戶端 | 該結果不使用,以重連後新取得之權杖握手 | 不必改 |
| `opt.corsOrigins`為只含空白之字串,或陣列內有只含空白之字串 | 當成網域 | 前者同空字串(停用);後者視為無效(停用並發一則`error`) | 移除該項 |
| `opt.ioSettings`內之鍵值為`undefined`、`null` | 計時鍵於`opt.debug`時警告,其餘原樣交給`socket.io-client` | 視為未給,不警告 | 不必改 |

共用核心`w-conver-core`另有少數只在編碼途中停止會期、或以取值器給`then`時才看得到之改變,見該套件README〈Breaking changes〉之「晚於1.0.13」與「晚於1.0.14」.

### 晚於1.0.112
改自共用核心`w-conver-core`(1.0.13),線上格式不變.

| 項目 | 改前 | 改後 | 使用端該怎麼改 |
|---|---|---|---|
| `execute`、`push`之輸入 | 送出前才編碼:呼叫後改動原物件會改變送出之內容;不可序列化者待連線後才拒收 | 呼叫當下即編碼,不可序列化者當下即拒收(未連線時亦同) | 倚賴「呼叫後再填值」者改為填妥後才呼叫.大型資料之編碼耗時改計入呼叫本身;未連線時大量排隊者,每則保留其編碼後之位元組 |
| `pm.resolve`、`pm.reject`之值 | 其後之微任務才編碼 | 呼叫當下即編碼(`pm.resolve`給Promise者於其落定時) | 同上 |
| `verifyConn`所收之`query`、`headers` | 同一連線每次呼叫皆為同一物件,於其內改動會影響其後之呼叫 | 每次呼叫各交一份淺複本 | 以改動`query`、`headers`在各次呼叫之間傳遞資料者,改為自行保存 |
| 握手前`getToken`失敗後(含其`error`事件內)呼叫`close()` | 其後之呼叫reject `'disconnected'` | reject `'getToken failed'`(首個原因) | 以`'disconnected'`判斷為自行關閉者,一併處理`'getToken failed'` |
| 伺服端`connChange` | 送出伺服端hello之期間連線已結束或已停止者仍發;該期間他連線加入或結束所發者,已含該連線 | 前者不發;後者不含該連線,於其hello送出後才列入 | 通常不必改;以次數推算連線數者改讀所給之連線id陣列 |
| 用戶端`push`:對端通知同`id`之片段組裝逾時 | 以`'partial expired'`落定 | 不受其影響,仍以自身之ack落定 | 不必改 |
| 已移除之鍵(`strSplitLength`、`token`)讀取時拋錯 | 視同未給 | 視同給了,同步拋出該鍵原有之錯誤 | 修正該設定物件 |
| `signal`無法掛上監聽者 | 以該例外拒收 | 以`'invalid opt.signal: must be an AbortSignal'`拒收並發`error` | 不必改 |

### 自1.0.101升級(改用共用核心`w-conver-core`)
線上協定(協定2:事件`wcv:hello`、`wcv:c`、`wcv:err`、封套、片標頭)與兩個類別之opt、成員、事件不變,**新舊版可互通**(舊用戶端連新伺服端、新用戶端連舊伺服端,小訊息、多片大訊息、取消、逾時、推送、權杖不過皆通過;唯兩端`chunkBytes`不同時之限制見〈Upgrade Notes〉).以下為可觀察之改變:

| # | 改前(1.0.101) | 改後 |
|---|---|---|
| 1 | `connOpen`於socket連上即發 | 握手完成(收到伺服端hello)後才發;呼叫於此時才送出 |
| 2 | 伺服器`stop()`時在途呼叫reject `'disconnected'` | reject `'disconnected by server'`;詞彙以`w-conver-core`之`ERR_CODES`為準 |
| 3 | 握手被拒(`'permission denied'`)後用戶端仍自動重試 | 用戶端永久關閉、不再重試;換權杖須另建用戶端 |
| 4 | 對端hello之`chunkBytes`不檢查範圍 | 須為16384～1048576,不合者`'protocol version mismatch'` |
| 5 | 伺服端請求名額於處理函數落定即釋放;推送無外送上限 | 請求名額計至回覆送達(對端ack)才釋放,慢速連線可能得`'too many pending'`;`pushAll`/`pushTo`達外送上限者`'server busy'` |
| 6 | `tokenType`為空字串或只含空白時,授權字串以空白起頭(`' <token>'`) | 視為未給,用`'Bearer'` |
| 7 | 遠端拋出之內部錯誤可能使行程結束或外流原文 | 一律隔離並遮罩(依`w-conver-core`規則帳本) |
| 8 | `connClose`之`reason`為socket.io原字串(`'io server disconnect'`、`'transport close'`等) | 取`ERR_CODES`詞彙(`'disconnected'`、`'disconnected by server'`) |
| 9 | 傳輸中斷(非伺服器主動)時,尚在等候hello之呼叫reject `'disconnected'` | 會自動重連者保留至重連後送出(各受自身`timeout`、`signal`約束);停用重連者仍reject `'disconnected'` |
| 10 | 伺服器主動斷線、`stop()`、協定違規累計3次時,排隊中之呼叫reject `'disconnected'` | 在途、排隊與其後之呼叫一律`'disconnected by server'` |
| 11 | 封包守門(socket.io封包標頭不合)一次違規即斷線,`onTrace`為單一`{ type:'protocol-violation', code:'packet', count:3 }` | 守門與核心共用同一違規計數:一次違規計3次,`onTrace`為`protocol-violation`之`code:'protocol error'`、`count`依序1、2、3,斷線並發一則`error('protocol error')`;握手通過前(尚無會期)者只發`error('protocol error')`並斷線,無`onTrace`事件;斷線行為不變 |
| 12 | `clientPush`之`ctx`為`{ clientId, mode }` | 為`{ clientId, address, mode }`(新增`address`) |
| 13 | `src/WConversiCore.mjs`、`src/listeners.mjs`、`dist/w-conversi-core.umd.js`匯出 | **移除**;核心改由`w-conver-core`匯入,本套件不留轉出檔 |
| 14 | 單一片ack逾時(`ackTimeoutMs`)只使該則呼叫reject `'timeout'`,連線不受影響 | 已交給傳輸之位元組無從收回,核心以異常中斷整條連線:該則呼叫reject `'timeout'`,同連線其他在途呼叫reject `'disconnected'`,用戶端自動重連(核心政策,`w-conver-core`規則帳本R-CR-10) |
| 15 | `verifyConn`之引數物件可寫 | 引數物件為凍結物件(`apiType`、`authorization`、`query`、`headers`、`address`五鍵不可改寫);改寫它者於嚴格模式(ES模組)拋錯,拋錯視為驗證失敗(`'permission denied'`),非嚴格模式靜默無效.`query`、`headers`之內容不凍結,見〈晚於1.0.112〉 |
| 16 | 對端之非成功ack:`ok`不為`true`且`code`屬`ACK_CODES`者即以該`code`落定 | 核心較嚴:須`ok === false`且`code`屬`ACK_CODES`,`ok`缺漏或非布林者為`'protocol error'`;本套件兩端皆經核心送出,新舊版互通不受影響 |
| 17 | 停用重連(`ioSettings.reconnection:false`)之用戶端於傳輸中斷後不發`error`,其後之呼叫等到自身逾時(`timeout:0`則永不落定) | 視為終止:發一次`error('disconnected')`,其後之呼叫立即reject `'disconnected'`;須另建用戶端 |
| 18 | 伺服器以進行中`execute`之`id`送來推送封套者,照常發`serverPush`並使該呼叫之閒置逾時重新計時 | 視為協定違規:不發`serverPush`,該呼叫reject `'protocol error'`(本套件之伺服器不會如此送出;推送一律另產`id`) |
| 19 | `stop()`期間之握手回`'permission denied'` | 中斷傳輸而不回`'permission denied'`(握手被拒現為永久關閉,見#3;伺服器停止不是拒絕) |
| 20 | 請求目標不含路徑之HTTP請求由hapi處置(自建伺服器回404) | 一律回400(自建伺服器與外部`serverHapi`皆然);外部`serverHapi`為此多一個`onRequest`擴充,只處置此類請求(見〈失敗通道〉) |

### 自先前各版(1.x,版本號1.0.94以前)升級
本版起協定 2,與先前各版不互通(1.x之用戶端連本版伺服器會被忽略,本版用戶端連1.x伺服器於`ackTimeoutMs`內未收到hello即發`error('protocol version mismatch')`並關閉).

| 先前各版(1.x) | 本版(協定2) |
|---|---|
| server `execute(func, input, callback, sendData)` | `execute(func, input, pm, ctx)`;多次回傳改用 `wo.pushTo(ctx.clientId, …)` |
| server `broadcast(data, cbProgress)` 無回傳 | `pushAll(data, cbProgress)` → Promise;另有 `pushTo` |
| server 建構即發 `open` | 移除;以 `ready`(Promise\<boolean\>)判斷;新增 `stop()` |
| server 事件 `clientChange`、`broadcast`、`deliver`、`error({msg,err})` | `connChange`(副本)、`clientPush(data, ctx)`、`error(msg)` 固定詞彙 |
| client `execute()` 只 resolve、輸出假值不落定 | resolve 任何值;失敗 reject;`{ signal }`、`opt.timeout` |
| client `broadcast()`/`deliver()` 無回傳 | `push(data, cbProgress, { mode, signal })` → Promise |
| client 事件 `open`、`openOnce`、`close`、`reconn`(不觸發)、`broadcast`、`deliver` | `connOpen`、`connClose`、`connReconnect`、`serverPush`(`openOnce` 移除) |
| `cbProgress(數字百分比)` | `cbProgress({ prog, p, m })` |
| `opt.strSplitLength`、client `opt.token`(未送出) | 移除(給了即同步拋錯,指向 `chunkBytes`、`getToken`);握手與每請求帶 `authorization`、server `verifyConn` |
| client `opt.ioSettings` 整份轉傳且被改寫 | 白名單、複製 |
| 自建伺服器之 `/web.html`、`/dist/*` 路由、`@hapi/inert`、`console.log`、Hapi `routes.cors:true` | 移除;`@hapi/inert` 改為 devDependency 只供 `srv.mjs` 示範;CORS 改設於 engine.io(未給 `corsOrigins` 不設);啟動訊息經 `funLog` |
| 自建伺服器綁定全部介面 | `opt.host`,預設 `'127.0.0.1'` |
| socket.io 提供 `/socket.io/socket.io.js` | 不提供(`serveClient:false`) |
| 字串封包 `pkid\|pki\|pkn\|str`(`message` 事件) | 協定 2(`wcv:*` 具名事件＋二進位片＋ack),與先前各版不互通 |

### Upgrade Notes
- 自建伺服器預設只綁定`127.0.0.1`(只接受本機連線);需對外服務者明給 `host: '0.0.0.0'`.
- **核心改由`w-conver-core`匯入**:`w-conver-socketio/src/WConversiCore.mjs`與`w-conver-socketio/src/listeners.mjs`已移除,不提供轉出;原自它們取用`encodeEnvelope`、`decodeEnvelope`、`createAssembler`、`sendChunks`、`PROTOCOL_VERSION`、`MIN_CHUNK_BYTES`、`ACK_CODES`等者,改`import { … } from 'w-conver-core/src/WConvercr.mjs'`(具名匯出,無default).`WConversiServer`、`WConversiClient`之入口不變.
- **握手被拒後不再自動重試**:伺服器`verifyConn`於握手(`apiType:'connect'`)拒絕時,用戶端收到`'permission denied'`、發`error('permission denied')`並永久關閉,其後之呼叫皆reject `'permission denied'`.換權杖後須另建用戶端(`new WConversiClient(...)`);只靠`getToken`回傳新值不會重連.
- **未給`verifyConn`時,全部連線與請求一律放行**:無任何身分檢查.生產環境務必給`verifyConn`並於上層控管存取.
- `connClose`之`reason`改為`ERR_CODES`詞彙(`'disconnected'`、`'disconnected by server'`),判斷原socket.io字串(`'io server disconnect'`、`'transport close'`)者須改.
- `tokenType`為空字串或只含空白者視為未給,用`'Bearer'`.
- 用戶端於握手`auth`另帶`chunkBytes`(己方之片長),使伺服端不以大於用戶端接收上限之片長外送;舊伺服端(1.0.101)忽略此鍵,故**新用戶端若設較小之`chunkBytes`(小於舊伺服端之預設512KiB)連舊伺服端,舊伺服端之大回覆會被用戶端以`'protocol error'`拒收**——兩端`chunkBytes`相同(預設)者不受影響;混版期間請讓用戶端與舊伺服端採相同`chunkBytes`,或先升級伺服端.
- `opt.serverHapi`給了而非Hapi伺服器即同步拋錯;Hapi伺服器之`listener`須為`http.Server`或`https.Server`(以`http2`為listener者不支援).
- 前後端混版可互通(見上表,兩端`chunkBytes`相同者),但上表之行為改變僅於兩端皆為新版時完整成立;新用戶端之`chunkBytes`小於舊伺服端者見上列「用戶端於握手`auth`另帶`chunkBytes`」一項之限制.
- `verifyConn`之引數物件為凍結物件(Breaking changes #15);`pm.reject`之值與`signal.reason`不屬`ERR_CODES`(見〈失敗通道〉).
- (1.0.113起)升級請求中途斷線時,服務照常:`engine.io`(6.6.13以上)與`ws`(8.23.4以上)列為本套件之依賴,更新本套件即一併更新.更新後以`npm ls engine.io ws`確認沒有更舊之版本,並重新啟動服務.

## Documentation
To view documentation or get support, visit [docs](https://yuda-lyu.github.io/w-conver-socketio/WConversiServer.html).
