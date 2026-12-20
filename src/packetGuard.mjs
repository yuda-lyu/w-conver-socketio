//socket.io 封包守門(兩端共用): 於 engine.io 之 'packet' 事件(早於 socket.io 解碼器之 'data')檢查 socket.io-parser 之字串標頭,
//BINARY_EVENT 之附件數須恰為 1 且事件名須為 'wcv:c', 不得有 BINARY_ACK; 不合者於緩衝任何附件之前即判為違規(呼叫端斷線).
//socket.io-parser 4.2.4 之附件數無上限(index.js:191-200,304-313), 故不能交給其解碼器.
//字串標頭格式(socket.io-parser encodeAsString): `<type>[<attachments>-][<nsp>,][<id>][<json>]`
//
//本檔屬傳輸專屬(socket.io之封包格式): 只判斷封包是否合格並於不合格時通知轉接層, 違規之計數、累計與處置(核心之onViolation)由WConversiServer、WConversiClient轉接


//MAX_VIOLATIONS, 核心之單一連線協定違規上限(w-conver-core協定2固定為3); 封包不合格者其後之封包亦不可解, 轉接層以此數呼叫核心之onViolation使該連線即刻依核心之規則(同一計數)結束
let MAX_VIOLATIONS = 3


//檢查一個 engine.io 封包, 回傳 true 代表可放行
function checkPacket(packet) {
    try {
        if (!packet || packet.type !== 'message') {
            return true
        }
        let d = packet.data
        if (typeof d !== 'string') {
            return true //二進位附件: 無對應標頭者由解碼器拒絕(拋錯即斷線)
        }
        let c = d.charAt(0)
        if (c === '6') {
            return false //BINARY_ACK: 本協定之 ack 皆不含二進位
        }
        if (c !== '5') {
            return true
        }
        //BINARY_EVENT: 附件數
        let i = 1
        let s = ''
        while (i < d.length && i < 24 && d.charAt(i) >= '0' && d.charAt(i) <= '9') {
            s += d.charAt(i)
            i += 1
        }
        if (s === '' || d.charAt(i) !== '-' || Number(s) !== 1) {
            return false
        }
        i += 1
        //命名空間(本套件只用預設之 '/', 帶其他命名空間者不放行)
        if (d.charAt(i) === '/') {
            return false
        }
        //ack id
        while (i < d.length && d.charAt(i) >= '0' && d.charAt(i) <= '9') {
            i += 1
        }
        return d.startsWith('["wcv:c",', i)
    }
    catch (err) {
        return false
    }
}


/**
 * 於 engine 掛上封包守門(engine.io 於發出 packet 事件後才依 packet.type 派送 message, 故不合格之封包改其型別使之不交給 socket.io 解碼器;
 * 其後同一連線之封包(含同一 POST 內之後續附件)一律同樣處理, 並只通知一次)
 *
 * @param {Object} eng 輸入 engine.io(伺服端 socket 或客戶端 engine)物件, 須有 on 函數, 否則不作用
 * @param {Function} onBad 輸入通知函數, 於第一個不合格之封包被改型別後同步呼叫一次; 其拋錯不外洩
 * @returns {undefined} 無回傳值
 */
function attachPacketGuard(eng, onBad) {
    if (!eng || typeof eng.on !== 'function') {
        return
    }
    let bad = false
    eng.on('packet', (packet) => {
        if (!bad && checkPacket(packet)) {
            return
        }
        try {
            packet.type = 'wcv-dropped'
        }
        catch (err) {}
        if (bad) {
            return
        }
        bad = true
        try {
            onBad()
        }
        catch (err) {}
    })
}


export { MAX_VIOLATIONS, checkPacket, attachPacketGuard }
export default checkPacket
