import assert from 'assert/strict'
import { readUrl } from '../src/readUrl.mjs'


//對應規則帳本 T12: readUrl(v)回傳重新組出之網址, 不可用者一律回傳null而不拋錯; 經opt.url之行為(拋錯、實際連往之主機)見api-target


describe('unit-readUrl', function() {

    it('不可用者 → 回傳null而不拋錯', function() {
        for (let v of [
            undefined, null, 0, {}, [], Symbol('x'), //非字串
            '', ' ', 'http://s rv:1', //空白
            'srv:1', 'ftp://srv:1', 'http:///srv:1', 'http://', //形式不合
            'http://srv/ns', //帶路徑
            'http://[srv]:1', 'http://%zz:1', //主機不能解析
            'http://a..b,c:1', `http://${'a'.repeat(64)}:1`, //主機含不收之字元、過長
            'http://srv:0', 'http://srv:65536', //埠
        ]) {
            assert.equal(readUrl(v), null, String(v))
        }
    })

    it('主機、路徑後之查詢含控制字元或格式字元(不可見)者 → 回傳null: 網址解析會去除其中部分字元, 使連往之主機不是所寫者', function() {
        for (let cp of [0x00AD, 0x180E, 0x200B, 0x200D, 0x2060, 0xFEFF, 0x1D173, 0x00, 0x09, 0x7F]) {
            let c = String.fromCodePoint(cp)
            let name = `U+${cp.toString(16)}`
            assert.equal(readUrl(`http://a${c}b.c:1`), null, `${name}, 主機`)
            assert.equal(readUrl(`http://ab.c:1/?x=a${c}b`), null, `${name}, 查詢`)
        }
        assert.equal(readUrl('http://ab.c:1/?x=ab'), 'http://ab.c:1/?x=ab') //對照: 不含該等字元者可用
    })

    it('相對網址而沒有頁面(Node.js)者 → 回傳null而不拋錯', function() {
        assert.equal(globalThis.location, undefined) //前提
        for (let v of ['/', '//srv:1', '/?x=1']) {
            assert.equal(readUrl(v), null, v)
        }
    })

    it('可用者 → 回傳網址字串; 對其結果再讀一次, 結果不變', function() {
        for (let [v, uri] of [
            ['http://srv:1', 'http://srv:1'],
            [' WSS://SRV/?a[0]=1 ', 'wss://srv/?a%5B0%5D=1'],
            ['http://u:p@[0:0:0:0:0:0:0:1]:01/', 'http://[::1]:1/'],
        ]) {
            assert.equal(readUrl(v), uri)
            assert.equal(readUrl(uri), uri)
        }
    })

})
