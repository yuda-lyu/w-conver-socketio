import assert from 'assert'
import checkPacket, { MAX_VIOLATIONS, attachPacketGuard } from '../src/packetGuard.mjs'


//本檔對應規則帳本 R2(封包守門: BINARY_EVENT 之附件數恰為 1、事件名為 'wcv:c'、無 BINARY_ACK、只用預設命名空間)
//與 T2(封包守門與核心共用同一違規計數: attachPacketGuard只通知轉接層一次, 轉接層以MAX_VIOLATIONS次onViolation交核心計數)
//監聽者逐一呼叫(舊R11)已由 w-conver-core 與 wsemi 之 evEmit 負責, 不在本檔


describe('unit-guard', function() {

    describe('checkPacket(封包守門, 於socket.io解碼之前)', function() {

        let msg = (data) => ({ type: 'message', data })

        it('非message之engine.io封包、二進位附件、空封包 → 放行(交由下層處理)', function() {
            assert.strictEqual(checkPacket({ type: 'ping', data: '6' }), true)
            assert.strictEqual(checkPacket(msg(Buffer.from([1, 2]))), true)
            assert.strictEqual(checkPacket(null), true)
            assert.strictEqual(checkPacket(undefined), true)
        })

        it('非二進位之socket.io封包(CONNECT、EVENT、ACK等) → 放行', function() {
            for (let d of ['0', '0{"auth":1}', '1', '2["wcv:hello",{}]', '3', '31[{"ok":true}]', '4{}']) {
                assert.strictEqual(checkPacket(msg(d)), true, d)
            }
        })

        it('BINARY_ACK(6開頭) → 拒', function() {
            assert.strictEqual(checkPacket(msg('61-0[{"_placeholder":true,"num":0}]')), false)
        })

        it('BINARY_EVENT: 附件數恰為1且事件名為wcv:c → 放行(含ack id)', function() {
            assert.strictEqual(checkPacket(msg('51-["wcv:c",{"id":"a"},{"_placeholder":true,"num":0}]')), true)
            assert.strictEqual(checkPacket(msg('51-12["wcv:c",{"id":"a"},{"_placeholder":true,"num":0}]')), true)
        })

        it('BINARY_EVENT: 附件數非1、缺「-」、無附件數 → 拒', function() {
            for (let d of ['50-["wcv:c",', '52-["wcv:c",', '511-["wcv:c",', '5-["wcv:c",', '51["wcv:c",', '5', '5a-["wcv:c",']) {
                assert.strictEqual(checkPacket(msg(d)), false, d)
            }
        })

        it('BINARY_EVENT: 附件數至多讀23位數字(23位且值為1者放行, 24位者拒)', function() {
            assert.strictEqual(checkPacket(msg('5' + '0'.repeat(22) + '1-["wcv:c",{}]')), true)
            assert.strictEqual(checkPacket(msg('5' + '0'.repeat(23) + '1-["wcv:c",{}]')), false)
        })

        it('BINARY_EVENT: 非預設命名空間、事件名非wcv:c → 拒', function() {
            for (let d of ['51-/admin,["wcv:c",', '51-["wcv:x",', '51-["wcv:cc",', '51-["x","wcv:c",', '51-12', '51-']) {
                assert.strictEqual(checkPacket(msg(d)), false, d)
            }
        })

        it('讀取封包欄位拋錯 → 拒', function() {
            let p = { type: 'message' }
            Object.defineProperty(p, 'data', {
                get() {
                    throw new Error('x')
                },
            })
            assert.strictEqual(checkPacket(p), false)
        })

    })

    describe('attachPacketGuard(掛上engine之packet事件; 只通知一次; 不合格封包改型別)', function() {

        //最小engine替身: 只有on, 取回掛上之處理函數以直接餵封包
        let mkEng = () => {
            let h = null
            return {
                on(name, fn) {
                    assert.strictEqual(name, 'packet')
                    h = fn
                },
                feed(p) {
                    h(p)
                    return p
                },
            }
        }

        it('MAX_VIOLATIONS為3(與核心之單一連線違規上限同值, 見T3之接線案以真實連線釘住)', function() {
            assert.strictEqual(MAX_VIOLATIONS, 3)
        })

        it('合格封包原樣放行(型別不改、不通知); 不合格者改型別為wcv-dropped並同步通知一次', function() {
            let eng = mkEng()
            let n = 0
            attachPacketGuard(eng, () => {
                n += 1
            })
            let ok = eng.feed({ type: 'message', data: '51-["wcv:c",{}]' })
            assert.strictEqual(ok.type, 'message')
            assert.strictEqual(n, 0)
            let bad = eng.feed({ type: 'message', data: '61-0[]' })
            assert.strictEqual(bad.type, 'wcv-dropped')
            assert.strictEqual(n, 1)
        })

        it('不合格之後, 其後之封包(含合格者)一律改型別且不再通知', function() {
            let eng = mkEng()
            let n = 0
            attachPacketGuard(eng, () => {
                n += 1
            })
            eng.feed({ type: 'message', data: '50-["wcv:c",' })
            let later = [
                eng.feed({ type: 'message', data: '51-["wcv:c",{}]' }),
                eng.feed({ type: 'message', data: '2["wcv:hello",{}]' }),
                eng.feed({ type: 'ping', data: '' }),
            ]
            assert.deepStrictEqual(later.map((p) => p.type), ['wcv-dropped', 'wcv-dropped', 'wcv-dropped'])
            assert.strictEqual(n, 1)
        })

        it('通知函數拋錯不外洩(仍已改型別); 封包不可寫(frozen)時不外拋', function() {
            let eng = mkEng()
            attachPacketGuard(eng, () => {
                throw new Error('x')
            })
            let p = eng.feed({ type: 'message', data: '6' })
            assert.strictEqual(p.type, 'wcv-dropped')
            let eng2 = mkEng()
            let n = 0
            attachPacketGuard(eng2, () => {
                n += 1
            })
            let f = Object.freeze({ type: 'message', data: '6' })
            assert.doesNotThrow(() => eng2.feed(f))
            assert.strictEqual(n, 1)
        })

        it('engine缺on或為空值 → 不作用且不拋錯', function() {
            assert.doesNotThrow(() => attachPacketGuard(null, () => {}))
            assert.doesNotThrow(() => attachPacketGuard({}, () => {}))
            assert.doesNotThrow(() => attachPacketGuard({ on: 1 }, () => {}))
        })

    })

})
