//本檔為客戶端opt.url之檢查與讀取, 規則見sgud/rule/rulebook.md T12


//URL_DESC, opt.url給了而無效時訊息內之種類描述(不含傳入之值)
let URL_DESC = 'an http, https, ws or wss URL without a path'


//RE_URL, 網址須為〔協定://帳密@主機:埠〕加其餘部分, 各組依序為協定、主機、埠、其餘部分; 帳密不取用(身分以opt.getToken給)
//協定只收socket.io-client支援之四種(不分大小寫, 交出時轉為小寫); 其餘之協定與漏寫協定者, 所連之主機不是所寫者, 故不收
//其餘部分之路徑只收空或/, 其後可接查詢參數與#: socket.io把路徑當成命名空間, 而本套件只有根命名空間, 帶其他路徑者永遠連不上(反向代理之子路徑用opt.pathPolling)
let RE_URL = /^(https?|wss?):\/\/(?:[^/\\?#]*@)?(\[[^/\\?#@]+\]|[^/\\?#@:%]+)(?::(\d*))?(\/?(?:[?#].*)?)$/is


//RE_HOST, 解析後之主機須為英數、-、_、.(其他語文之名稱已轉為xn--形式), 或方括號內之IPv6位址
let RE_HOST = /^(?:[a-z0-9._-]+|\[[0-9a-f:]+\])$/


//getPage, 取瀏覽器頁面之協定與主機, 無頁面者(Node.js)回傳null
function getPage() {
    try {
        let { protocol, host } = globalThis.location
        return typeof protocol === 'string' && typeof host === 'string' ? { protocol, host } : null
    }
    catch (err) {
        return null
    }
}


/**
 * 讀取客戶端之伺服器網址, 回傳以解析後之主機重新組出而交socket.io-client連線之網址
 *
 * 須重新組出: socket.io-client自行解析網址, 於Node.js其長輪詢與WebSocket又各用一份網址解析, 會截斷含特殊字元或過長之主機, 故檢查者與連線者須為同一個主機
 *
 * @param {*} v 輸入任意資料
 * @returns {String|null} 回傳網址字串, 不可用者(非字串、空白、不是http、https、ws、wss之網址、帶路徑等)回傳null
 */
function readUrl(v) {
    if (typeof v !== 'string') {
        return null
    }
    let s = v.trim()

    //去頭尾空白後任何一處含空白、控制字元或格式字元(如U+200B、U+00AD)者不收: URL會自行去除定位與換行字元, 主機名之轉換會去除部分格式字元, 使所檢查之主機不是所寫者, 故須先判
    if (/[\s\p{Cc}\p{Cf}]/u.test(s)) {
        return null
    }

    //相對網址, 以頁面之協定與主機補全後, 與其他網址同一規則; Node.js沒有頁面, 不收
    if (s.startsWith('/')) {
        let page = getPage()
        if (page === null) {
            return null
        }
        s = `${page.protocol}${s.startsWith('//') ? '' : `//${page.host}`}${s}`
    }

    let m = RE_URL.exec(s)
    if (m === null) {
        return null
    }
    let [, protocol, name, port = '', rest] = m
    let host = ''
    try {
        host = new URL(`http://${name}/`).hostname
    }
    catch (err) {
        return null
    }

    //名稱總長與各段之上限為DNS所定
    if (!RE_HOST.test(host) || host.length > 253 || host.split('.').some((x) => x.length > 63)) {
        return null
    }

    //埠0無法連線
    if (port !== '' && (Number(port) < 1 || Number(port) > 65535)) {
        return null
    }

    //rest之方括號須編碼, 否則socket.io-client會當成IPv6主機之方括號而截斷主機; 查詢參數由其解碼, 故伺服器收到者不變
    rest = rest.replace(/[[\]]/g, (c) => encodeURIComponent(c))

    return `${protocol.toLowerCase()}://${host}${port === '' ? '' : `:${Number(port)}`}${rest}`
}


export {
    URL_DESC,
    readUrl
}
