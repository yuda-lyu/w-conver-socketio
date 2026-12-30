import assert from 'assert'
import { startServer, openClient, createTracker } from './tools/harness.mjs'


//對應 README〈值之往返〉與 4.1 client execute: resolve 伺服器輸出之任何值(以封套之 state 判成敗, 修 高3)


describe('api-falsy', function() {
    let tk = createTracker()
    beforeEach(() => tk.begin())
    afterEach(() => tk.end())

    //值 → 期望之往返結果(undefined、NaN、Error、Date 之語意依 wsemi obj2u8arr 實測, 見 README)
    let cases = [
        ['0', 0, 0],
        ['false', false, false],
        ['\'\'', '', ''],
        ['null', null, null],
        ['undefined', undefined, undefined],
        ['NaN', NaN, null],
        ['Infinity', Infinity, null],
        ['{}', {}, {}],
        ['[]', [], []],
        ['Uint8Array', new Uint8Array([0, 1, 255]), new Uint8Array([0, 1, 255])],
        ['Error', new Error('boom'), 'Error: boom'],
        ['巢狀物件', { a: [1, '中文', null], b: { c: new Uint8Array([7]) } }, { a: [1, '中文', null], b: { c: new Uint8Array([7]) } }],
    ]

    it('伺服器pm.resolve各值 → 客戶端execute resolve對應值(不pending)', async function() {
        let s = tk.server(await startServer())
        let vals = new Map(cases.map(([k, v]) => [k, v]))
        s.wo.on('execute', (func, input, pm) => {
            pm.resolve(vals.get(func))
        })
        let c = tk.client(await openClient(s.url))
        for (let [k, , exp] of cases) {
            let r = await c.wo.execute(k, null)
            if (exp instanceof Uint8Array) {
                assert.ok(r instanceof Uint8Array, k)
                assert.deepStrictEqual(Array.from(r), Array.from(exp), k)
            }
            else if (exp && typeof exp === 'object' && exp.b && exp.b.c instanceof Uint8Array) {
                assert.deepStrictEqual(r.a, exp.a, k)
                assert.deepStrictEqual(Array.from(r.b.c), [7], k)
            }
            else {
                assert.deepStrictEqual(r, exp, k)
            }
        }
        assert.deepStrictEqual(c.errors, [])
    })

    it('各種型別陣列、DataView、Buffer、ArrayBuffer: 兩個方向皆以原種類往返(README〈值之往返〉)', async function() {
        let bin = () => ({
            f64: new Float64Array([1.5, -0.25]),
            f32: new Float32Array([0.5]),
            i16: new Int16Array([-2, 3]),
            u32: new Uint32Array([4294967295]),
            b64: new BigInt64Array([-5n]),
            dv: new DataView(new Uint8Array([9, 8, 7]).buffer),
            buf: Buffer.from('ab'),
            ab: new Uint8Array([6, 5]).buffer,
            arr: [new Uint8ClampedArray([255])],
        })
        let flat = (o) => Object.entries(o).map(([k, v]) => {
            let x = Array.isArray(v) ? v[0] : v
            let u8 = x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength)
            return `${k}:${x.constructor.name}:${Array.from(u8).join(',')}`
        })
        let s = tk.server(await startServer())
        let got = null
        s.wo.on('execute', (func, input, pm) => {
            got = flat(input)
            pm.resolve(bin())
        })
        let c = tk.client(await openClient(s.url))
        let r = await c.wo.execute('f', bin())
        assert.deepStrictEqual(got, flat(bin()))
        assert.deepStrictEqual(flat(r), flat(bin()))
    })

    it('伺服器pm.reject假值(0、false、空字串、null) → 客戶端reject該值', async function() {
        let s = tk.server(await startServer())
        let vals = { z: 0, f: false, e: '', n: null }
        s.wo.on('execute', (func, input, pm) => {
            pm.reject(vals[func])
        })
        let c = tk.client(await openClient(s.url))
        for (let k of Object.keys(vals)) {
            await assert.rejects(c.wo.execute(k), (e) => e === vals[k])
        }
    })

    it('輸入之各值原樣送到伺服器(0、false、空字串、null、Uint8Array)', async function() {
        let s = tk.server(await startServer())
        let got = []
        s.wo.on('execute', (func, input, pm) => {
            got.push(input)
            pm.resolve(1)
        })
        let c = tk.client(await openClient(s.url))
        for (let v of [0, false, '', null, new Uint8Array([3, 4])]) {
            await c.wo.execute('f', v)
        }
        assert.deepStrictEqual(got.slice(0, 4), [0, false, '', null])
        assert.deepStrictEqual(Array.from(got[4]), [3, 4])
    })

})
