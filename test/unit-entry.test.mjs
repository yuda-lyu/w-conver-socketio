import assert from 'assert'
import * as nsServer from '../src/WConversiServer.mjs'
import * as nsClient from '../src/WConversiClient.mjs'


//建置入口(4.1: WConversiServer(opt)、WConversiClient(opt)為建構子; package.json之main與README之瀏覽器用法皆取dist之UMD):
//入口模組只可有default匯出. 另有具名匯出時, rollup產出之UMD其module.exports(瀏覽器為window['w-conversi-client'])
//為{ default, ... }之物件而非建構子, new即拋錯
//函數組(封套、分片、組裝、會期)已移至 w-conver-core, 其入口只有具名匯出之檢查在該套件之 unit-entry


describe('unit-entry', function() {

    for (let [name, ns] of [['WConversiServer', nsServer], ['WConversiClient', nsClient]]) {
        it(`${name}.mjs只有default匯出且為函數; parseOpt為其靜態屬性(4.4: 供測試)`, function() {
            assert.deepStrictEqual(Object.keys(ns), ['default'])
            assert.strictEqual(typeof ns.default, 'function')
            assert.strictEqual(typeof ns.default.parseOpt, 'function')
        })
    }

})
