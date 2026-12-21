import Foundation
import CoreBluetooth

/// PCAN BLE link: tunnels the firmware HTTP API over the PCAN GATT service.
/// Protocol (reverse-engineered from P4-CAN IPA v4.0.02, see PCAN-FIX13.md):
///   phone -> board: "who\n"                      board -> phone: "ok who ... api=1 mtu=247 ...\n"
///   phone -> board: "st\n"                       board -> phone: "st k=v ...\n"
///   phone -> board: "api <seq> <GET|POST> <path>[ <bodyLen>]\n" + "apib <seq> " + raw body chunks (<=160)
///   board -> phone: "j <seq> <status> <len>\n" + raw body + "j <seq> end\n"
///   phone -> board: "apic <seq>\n"  (timeout cancel)
final class BLEManager: NSObject {
    static let serviceID  = CBUUID(string: "5043414E-0001-4E00-8000-00805F9B34FB")
    static let commandID  = CBUUID(string: "5043414E-0002-4E00-8000-00805F9B34FB")
    static let responseID = CBUUID(string: "5043414E-0003-4E00-8000-00805F9B34FB")
    static let otaID      = CBUUID(string: "5043414E-0004-4E00-8000-00805F9B34FB")

    var onState: ((String) -> Void)?
    private(set) var stateText = "未连接" { didSet { onState?(stateText) } }

    private var central: CBCentralManager!
    private var peripheral: CBPeripheral?
    private var commandChar: CBCharacteristic?
    private var mtu = 247
    private var apiReady = false

    private struct Request {
        let seq: Int
        let method: String
        let path: String
        let body: Data
        let completion: (Int, Data) -> Void
    }
    private var queue: [Request] = []
    private var inFlight: Request?
    private var nextSeq = 1
    private var timeoutWork: DispatchWorkItem?

    // Response parser state
    private var rxBuffer = Data()
    private var bodyRemaining = 0
    private var bodyData = Data()
    private var bodyStatus = 0
    private var bodySeq = -1

    override init() {
        super.init()
        central = CBCentralManager(delegate: self, queue: .main)
    }

    func startScan() {
        guard central.state == .poweredOn else { stateText = "蓝牙未开启"; return }
        stateText = "扫描 P4-CAN 中…"
        central.scanForPeripherals(withServices: [Self.serviceID], options: nil)
    }

    func disconnect() {
        if let p = peripheral { central.cancelPeripheralConnection(p) }
    }

    /// Queue one API call; completion(status, body). Status 0 = transport failure.
    func api(method: String, path: String, body: Data, completion: @escaping (Int, Data) -> Void) {
        let seq = nextSeq
        nextSeq = nextSeq % 99 + 1
        queue.append(Request(seq: seq, method: method, path: path, body: body, completion: completion))
        pump()
    }

    private func pump() {
        guard inFlight == nil, apiReady, !queue.isEmpty else { return }
        let req = queue.removeFirst()
        inFlight = req
        var header = "api \(req.seq) \(req.method) \(req.path)"
        if !req.body.isEmpty { header += " \(req.body.count)" }
        header += "\n"
        write(Data(header.utf8))
        var offset = 0
        while offset < req.body.count {
            let n = min(160, req.body.count - offset)
            var chunk = Data("apib \(req.seq) ".utf8)
            chunk.append(req.body.subdata(in: offset..<(offset + n)))
            write(chunk)
            offset += n
        }
        let work = DispatchWorkItem { [weak self] in
            guard let self, let cur = self.inFlight, cur.seq == req.seq else { return }
            self.write(Data("apic \(req.seq)\n".utf8))
            self.finish(status: 0, body: Data("timeout".utf8))
        }
        timeoutWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: work)
    }

    private func finish(status: Int, body: Data) {
        timeoutWork?.cancel(); timeoutWork = nil
        let req = inFlight; inFlight = nil
        bodyRemaining = 0; bodyData = Data(); bodySeq = -1
        req?.completion(status, body)
        pump()
    }

    private func write(_ data: Data) {
        guard let p = peripheral, let c = commandChar else { return }
        // Split to the negotiated write length; firmware reassembles the byte stream.
        let limit = max(20, min(mtu - 3, p.maximumWriteValueLength(for: .withResponse)))
        var offset = 0
        while offset < data.count {
            let n = min(limit, data.count - offset)
            p.writeValue(data.subdata(in: offset..<(offset + n)), for: c, type: .withResponse)
            offset += n
        }
    }

    private func handleRX(_ data: Data) {
        rxBuffer.append(data)
        while true {
            if bodyRemaining > 0 {
                let n = min(bodyRemaining, rxBuffer.count)
                if n == 0 { return }
                bodyData.append(rxBuffer.prefix(n))
                rxBuffer.removeFirst(n)
                bodyRemaining -= n
                continue
            }
            guard let nl = rxBuffer.firstIndex(of: 0x0A) else { return }
            let lineData = rxBuffer.prefix(upTo: nl)
            rxBuffer.removeFirst(nl + 1)
            let line = String(decoding: lineData, as: UTF8.self)
            handleLine(line)
        }
    }

    private func handleLine(_ line: String) {
        let parts = line.split(separator: " ").map(String.init)
        if line.hasPrefix("ok who") {
            for p in parts where p.hasPrefix("mtu=") { mtu = Int(p.dropFirst(4)) ?? mtu }
            apiReady = parts.contains("api=1")
            stateText = apiReady ? "已连接 \(peripheral?.name ?? "P4-CAN")" : "握手失败"
            pump()
        } else if parts.count >= 4, parts[0] == "j", let seq = Int(parts[1]),
                  let status = Int(parts[2]), let len = Int(parts[3]) {
            bodySeq = seq; bodyStatus = status; bodyRemaining = len; bodyData = Data()
            if len == 0 { /* wait for end line */ }
        } else if parts.count >= 3, parts[0] == "j", parts[2] == "end" {
            if let cur = inFlight, cur.seq == bodySeq || bodySeq == -1 {
                finish(status: bodyStatus, body: bodyData)
            }
        } else if line.hasPrefix("err") {
            if inFlight != nil { finish(status: 0, body: Data(line.utf8)) }
        }
        // "st ..." status lines are informational only.
    }
}

extension BLEManager: CBCentralManagerDelegate, CBPeripheralDelegate {
    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        if central.state == .poweredOn { startScan() }
        else { stateText = "蓝牙不可用 (\(central.state.rawValue))" }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let name = peripheral.name ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? ""
        guard name.contains("P4-CAN") || advertisementData[CBAdvertisementDataServiceUUIDsKey] != nil else { return }
        central.stopScan()
        self.peripheral = peripheral
        peripheral.delegate = self
        stateText = "连接 \(name) 中…"
        central.connect(peripheral, options: nil)
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        stateText = "发现服务中…"
        peripheral.discoverServices([Self.serviceID])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        stateText = "连接失败，重新扫描"
        startScan()
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        apiReady = false
        commandChar = nil
        if inFlight != nil { finish(status: 0, body: Data("disconnected".utf8)) }
        stateText = "已断开，重新扫描"
        startScan()
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard let svc = peripheral.services?.first(where: { $0.uuid == Self.serviceID }) else {
            stateText = "找不到 P4-CAN 服务"; return
        }
        peripheral.discoverCharacteristics([Self.commandID, Self.responseID, Self.otaID], for: svc)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        for c in service.characteristics ?? [] {
            if c.uuid == Self.commandID { commandChar = c }
            if c.uuid == Self.responseID { peripheral.setNotifyValue(true, for: c) }
        }
        if commandChar == nil { stateText = "固件缺少 P4-CAN 蓝牙特征" }
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        // Encrypted characteristics trigger iOS pairing here; then handshake.
        if characteristic.uuid == Self.responseID, characteristic.isNotifying {
            stateText = "握手中…（如弹配对框请点配对）"
            write(Data("who\n".utf8))
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        if let v = characteristic.value { handleRX(v) }
    }
}
