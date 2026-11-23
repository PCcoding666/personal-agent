// The PA service sees fixed status codes. This broker has no profile export operation.
import AppKit
import Foundation
import Darwin

struct Failure: Error { let code: String; init(_ code: String) { self.code = code } }

func output(_ value: Any) {
    if let data = try? JSONSerialization.data(withJSONObject: value) { FileHandle.standardOutput.write(data) }
}

enum IdentityField: String, CaseIterable {
    case name, documentType = "document_type", documentNumber = "document_number"

    var title: String {
        switch self {
        case .name: "姓名"
        case .documentType: "证件类型"
        case .documentNumber: "证件号码"
        }
    }

    func accepts(_ value: String) -> Bool {
        switch self {
        case .name: value.range(of: #"^[\p{L}\p{M}·・'’ .-]{1,80}$"#, options: .regularExpression) != nil
        case .documentType: documentTypes.contains(value)
        case .documentNumber: value.range(of: #"^[A-Z0-9()-]{5,35}$"#, options: .regularExpression) != nil
        }
    }
}

let documentTypes = ["大陆居民身份证", "定居国外的中国公民护照", "港澳居民来往内地通行证",
                     "台湾居民来往大陆通行证", "外国人永久居留身份证"]

func documentFormatMatches(_ fields: [String: String]) -> Bool {
    guard fields[IdentityField.documentType.rawValue] == "大陆居民身份证",
          let number = fields[IdentityField.documentNumber.rawValue] else { return true }
    return number.range(of: #"^(?:[0-9]{15}|[0-9]{17}[0-9X])$"#, options: .regularExpression) != nil
}

func validPrincipal(_ owner: String) -> Bool {
    owner.utf8.count == 64 && owner.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

func openOwnedDirectory(_ name: String, relativeTo parent: Int32, createPrivate: Bool = false) throws -> Int32 {
    if createPrivate && mkdirat(parent, name, 0o700) != 0 && errno != EEXIST {
        throw Failure("private_store_unavailable")
    }
    let fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw Failure("private_store_unavailable") }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_uid == geteuid(),
          createPrivate ? (info.st_mode & 0o777) == 0o700 : (info.st_mode & 0o022) == 0 else {
        close(fd)
        throw Failure("private_store_unavailable")
    }
    return fd
}

func checkPrivateFile(_ fd: Int32) throws {
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_uid == geteuid(), info.st_nlink == 1,
          (info.st_mode & S_IFMT) == S_IFREG, (info.st_mode & 0o777) == 0o600 else {
        throw Failure("private_store_unavailable")
    }
}

final class PrivateProfileStore {
    private let directory: Int32
    private init(directory: Int32) { self.directory = directory }

    convenience init(opening path: URL) throws {
        self.init(directory: try openOwnedDirectory(path.path, relativeTo: AT_FDCWD, createPrivate: true))
    }

    static func local() throws -> PrivateProfileStore {
        let home = try openOwnedDirectory(NSHomeDirectory(), relativeTo: AT_FDCWD)
        defer { close(home) }
        let library = try openOwnedDirectory("Library", relativeTo: home)
        defer { close(library) }
        let support = try openOwnedDirectory("Application Support", relativeTo: library)
        defer { close(support) }
        let agent = try openOwnedDirectory("Personal Agent", relativeTo: support, createPrivate: true)
        defer { close(agent) }
        return try PrivateProfileStore(directory: openOwnedDirectory("PrivateProfiles", relativeTo: agent, createPrivate: true))
    }

    deinit { close(directory) }

    func acquirePromptLock() throws -> Int32 {
        let fd = openat(directory, ".prompt.lock", O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Failure("private_store_unavailable") }
        do {
            try checkPrivateFile(fd)
            guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { throw Failure("private_input_busy") }
            return fd
        } catch {
            close(fd)
            throw error
        }
    }

    func withPromptLock<T>(_ action: () throws -> T) throws -> T {
        let fd = try acquirePromptLock()
        defer { close(fd) }
        return try action()
    }

    private func registrationFields(_ owner: String) throws -> [String: String] {
        guard validPrincipal(owner) else { throw Failure("invalid_request") }
        let fields = try read(owner + ".json", limit: 4096)
        guard Self.valid(fields) else { throw Failure("private_store_unavailable") }
        return fields
    }

    private func documentKey(_ type: String?) -> String? {
        switch type {
        case "大陆居民身份证": "profile:document_number"
        case "定居国外的中国公民护照": "profile:passport_number"
        default: nil
        }
    }

    func load(_ owner: String) throws -> [String: String] {
        var fields = try registrationFields(owner)
        let common = try read(owner + ".values.json", limit: 65_536)
        if fields["name"] == nil { fields["name"] = common["profile:name"] }
        if fields["document_type"] == nil, common["profile:passport_number"] == nil,
           let number = common["profile:document_number"], AppPrivateField.documentNumber.accepts(number) {
            fields["document_type"] = "大陆居民身份证"
        }
        if fields["document_number"] == nil, let key = documentKey(fields["document_type"]) {
            fields["document_number"] = common[key]
        }
        guard Self.valid(fields) else { throw Failure("private_store_unavailable") }
        return fields
    }

    func loadAppValues(_ owner: String) throws -> [String: String] {
        let registration = try registrationFields(owner)
        var values = try read(owner + ".values.json", limit: 65_536)
        if values["profile:name"] == nil { values["profile:name"] = registration["name"] }
        if let key = documentKey(registration["document_type"]), values[key] == nil {
            values[key] = registration["document_number"]
        }
        return values
    }

    private func read(_ name: String, limit: Int) throws -> [String: String] {
        let fd = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        if fd < 0 && errno == ENOENT { return [:] }
        guard fd >= 0 else { throw Failure("private_store_unavailable") }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try checkPrivateFile(fd)
        guard let bytes = try? file.read(upToCount: limit + 1), bytes.count <= limit,
              let fields = try? JSONDecoder().decode([String: String].self, from: bytes) else {
            throw Failure("private_store_unavailable")
        }
        return fields
    }

    // Call while holding the prompt lock so two processes cannot overwrite the same profile.
    func update(_ fields: [String: String], owner: String) throws {
        guard !fields.isEmpty, Self.valid(fields) else { throw Failure("invalid_fields") }
        let saved = try load(owner).merging(fields) { _, new in new }
        guard documentFormatMatches(saved) else { throw Failure("invalid_fields") }
        try write(saved, to: owner + ".json", limit: 4096)
    }

    // App inputs use a separate file to preserve the existing registration profile format.
    func updateAppValues(_ values: [String: String], owner: String) throws {
        guard !values.isEmpty else { return }
        let saved = try loadAppValues(owner).merging(values) { _, new in new }
        try write(saved, to: owner + ".values.json", limit: 65_536)
    }

    private func write(_ values: [String: String], to target: String, limit: Int) throws {
        let bytes = try JSONEncoder().encode(values)
        guard bytes.count <= limit else { throw Failure("private_store_unavailable") }
        let name = ".profile-" + UUID().uuidString
        let fd = openat(directory, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Failure("private_store_unavailable") }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { unlinkat(directory, name, 0) }
        do {
            try checkPrivateFile(fd)
            try file.write(contentsOf: bytes)
            try file.synchronize()
        } catch { throw Failure("private_store_unavailable") }
        guard renameat(directory, name, directory, target) == 0 else {
            throw Failure("private_store_unavailable")
        }
    }

    private static func valid(_ fields: [String: String]) -> Bool {
        fields.allSatisfy { key, value in
            value == value.trimmingCharacters(in: .whitespacesAndNewlines) && IdentityField(rawValue: key)?.accepts(value) == true
        }
    }
}

func missingIdentity(_ fields: [String: String]) -> [IdentityField] {
    IdentityField.allCases.filter { fields[$0.rawValue] == nil || ($0 == .documentNumber && !documentFormatMatches(fields)) }
}

func collectIdentity(owner: String, store: PrivateProfileStore,
                     ask: ([IdentityField], [String: String]) throws -> [String: String]?) throws -> String {
    try store.withPromptLock {
        let saved = try store.load(owner)
        let missing = missingIdentity(saved)
        if missing.isEmpty { return "saved" }
        guard let fields = try ask(missing, saved) else { return "cancelled" }
        let required = Set(missing.map(\.rawValue))
        let number = IdentityField.documentNumber.rawValue
        let submitted = Set(fields.keys)
        let priorNumber = saved.merging(fields.filter { $0.key != number }) { _, new in new }
        guard submitted == required || (submitted == required.union([number]) && !documentFormatMatches(priorNumber)) else {
            throw Failure("invalid_fields")
        }
        try store.update(fields, owner: owner)
        return "saved"
    }
}

@MainActor func requestIdentity(_ missing: [IdentityField], saved: [String: String],
                                present: (NSAlert) throws -> NSApplication.ModalResponse) throws -> [String: String]? {
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    guard session?[kCGSessionOnConsoleKey as String] as? Bool == true else {
        throw Failure("private_prompt_unavailable")
    }
    _ = NSApplication.shared
    let alert = NSAlert()
    alert.messageText = "PA 私密填写"
    alert.informativeText = "请补充探索票报名需要的资料。资料会保存在这台 Mac，供下次填写时使用。"
    alert.addButton(withTitle: "保存并继续")
    alert.addButton(withTitle: "取消")

    let rowHeight: CGFloat = 34
    let view = NSView(frame: NSRect(x: 0, y: 0, width: 340, height: rowHeight * CGFloat(missing.count)))
    let controls: [NSControl] = missing.enumerated().map { index, field in
        let y = CGFloat(missing.count - index - 1) * rowHeight + 5
        let label = NSTextField(labelWithString: field.title)
        label.frame = NSRect(x: 0, y: y + 3, width: 80, height: 20)
        view.addSubview(label)
        let frame = NSRect(x: 85, y: y, width: 255, height: 24)
        let control: NSControl
        switch field {
        case .name:
            control = NSTextField(frame: frame)
        case .documentType:
            let popup = NSPopUpButton(frame: frame, pullsDown: false)
            popup.addItems(withTitles: ["请选择"] + documentTypes)
            control = popup
        case .documentNumber:
            control = NSSecureTextField(frame: frame)
        }
        control.setAccessibilityLabel(field.title)
        view.addSubview(control)
        return control
    }
    alert.accessoryView = view
    alert.window.initialFirstResponder = controls.first

    while try present(alert) == .alertFirstButtonReturn {
        var fields: [String: String] = [:]
        for (field, control) in zip(missing, controls) {
            var value = ((control as? NSPopUpButton)?.titleOfSelectedItem ?? control.stringValue)
                .precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines)
            if field == .documentNumber { value = value.uppercased() }
            if field.accepts(value) { fields[field.rawValue] = value }
        }
        if fields.count == missing.count {
            let merged = saved.merging(fields) { _, new in new }
            if documentFormatMatches(merged) { return fields }
            if !missing.contains(.documentNumber) {
                guard let correction = try requestIdentity([.documentNumber], saved: merged, present: present) else { return nil }
                return fields.merging(correction) { _, new in new }
            }
            alert.informativeText = "大陆居民身份证号码应为 15 位数字，或 18 位且末位为数字或 X。"
            continue
        }
        alert.informativeText = "请检查各项资料的格式，再保存并继续。"
    }
    return nil
}

@MainActor func showIdentityAlert(_ alert: NSAlert) throws -> NSApplication.ModalResponse {
    let app = NSApplication.shared
    guard app.setActivationPolicy(.accessory) else { throw Failure("private_prompt_unavailable") }
    app.activate(ignoringOtherApps: true)
    return alert.runModal()
}

func adb(_ serial:String,_ args:[String], timeout: Double? = nil) throws -> String {
    let proc=Process(),pipe=Pipe()
    let path=["/opt/homebrew/bin/adb","/usr/local/bin/adb"].first{FileManager.default.isExecutableFile(atPath:$0)}
    guard let path else {throw Failure("no_adb")}
    proc.executableURL=URL(fileURLWithPath:path);proc.arguments=["-s",serial]+args
    proc.standardOutput=pipe;proc.standardError=FileHandle.nullDevice;proc.standardInput=FileHandle.nullDevice
    proc.environment=["HOME":NSHomeDirectory(),"PATH":"/usr/bin:/bin"]
    try proc.run()
    let deadline = DispatchWorkItem { if proc.isRunning { proc.terminate() } }
    if let timeout { DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: deadline) }
    defer { deadline.cancel() }
    let bytes=pipe.fileHandleForReading.readDataToEndOfFile();proc.waitUntilExit()
    guard proc.terminationStatus==0 else {throw Failure("usb_offline")}
    return String(decoding:bytes,as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)
}
func targetURL(_ raw:String) -> Bool {
    guard let u=URLComponents(string:raw) else{return false}
    return u.scheme=="https" && u.host=="www.volcengine.com" && u.user==nil && u.password==nil && u.port==nil &&
      u.path=="/contact/force-2612-offline" && u.queryItems==[URLQueryItem(name:"ticketType",value:"Free")]
}

func profileOrigin(_ raw: String) -> Bool {
    guard let url = URLComponents(string: raw) else { return false }
    return url.scheme == "https" && url.host == "www.volcengine.com" && url.port == nil
}

struct SafeProbeOptions {
    let native: Bool
    let recoveryControlPath: String?

    init(_ arguments: ArraySlice<String>) throws {
        native = arguments.first == "native"
        let rest = native ? arguments.dropFirst() : arguments
        if rest.isEmpty {
            recoveryControlPath = nil
        } else {
            guard rest.count == 2, rest.first == "recover", let path = rest.last, path.hasPrefix("/") else {
                throw Failure("invalid_request")
            }
            recoveryControlPath = path
        }
    }
}

func checkRecoveryControl(_ path: String) throws {
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    if fd < 0 && errno == ENOENT { return }
    guard fd >= 0 else { throw Failure("manual_control") }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    guard (try? checkPrivateFile(fd)) != nil, let bytes = try? file.read(upToCount: 4097), bytes.count <= 4096,
          let flags = try? JSONDecoder().decode(ManualControlFlags.self, from: bytes), !flags.paused else {
        throw Failure("manual_control")
    }
}

private struct ManualControlFlags: Decodable { let paused: Bool }

func recoveryIsUnlocked(_ power: String, _ windowPolicy: String) -> Bool {
    let keyguard = #"(?m)^\s*(?:showing|isKeyguardShowing|mKeyguardShowing|mShowingLockscreen)="#
    return power.range(of: #"\bmWakefulness=Awake\b"#, options: .regularExpression) != nil &&
        windowPolicy.range(of: keyguard + #"true\b"#, options: .regularExpression) == nil &&
        windowPolicy.range(of: keyguard + #"false\b"#, options: .regularExpression) != nil
}

func acquireDeviceLock() throws -> Int32 {
    let lockDir = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".local/state/personal-agent")
    try FileManager.default.createDirectory(at: lockDir, withIntermediateDirectories: true)
    let fd = open(lockDir.appendingPathComponent("mobile-device.lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw Failure("device_busy") }
    guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
        close(fd)
        throw Failure("device_busy")
    }
    return fd
}
final class Page {
    let ws:URLSessionWebSocketTask
    var sequence=0
    init(_ ws:URLSessionWebSocketTask){self.ws=ws;ws.resume()}
    func evaluate(_ expression:String) async throws -> Any? {
        let deadline = DispatchWorkItem { [ws] in ws.cancel(with: .goingAway, reason: nil) }
        DispatchQueue.global().asyncAfter(deadline: .now() + 6, execute: deadline)
        defer { deadline.cancel() }
        sequence+=1
        let command:[String:Any]=["id":sequence,"method":"Runtime.evaluate","params":["expression":expression,"returnByValue":true,"awaitPromise":true,"userGesture":true]]
        let data=try JSONSerialization.data(withJSONObject:command)
        try await ws.send(.string(String(decoding:data,as:UTF8.self)))
        while true {
            let msg=try await ws.receive();let bytes:Data
            switch msg {case .data(let d):bytes=d;case .string(let s):bytes=Data(s.utf8);@unknown default:throw Failure("browser_error")}
            guard let reply=try JSONSerialization.jsonObject(with:bytes) as? [String:Any] else{throw Failure("browser_error")}
            if reply["id"] as? Int != sequence {continue}
            guard let obj=reply["result"] as? [String:Any],obj["exceptionDetails"]==nil,
                  let value=obj["result"] as? [String:Any] else{throw Failure("page_changed")}
            return value["value"]
        }
    }
}
let gate = """
location.href.split('#')[0]==='https://www.volcengine.com/contact/force-2612-offline?ticketType=Free' &&
window.self===window.top && document.visibilityState==='visible' &&
[...document.querySelectorAll('input[type=radio]:checked')].length===1 &&
[...document.querySelectorAll('input[type=radio]:checked')].some(e=>/探索票\\s*[¥￥]\\s*0\\s*\\/张/.test((e.closest('label')||e.parentElement).innerText)) &&
!document.body.innerText.includes('请填写手机号验证码') && !document.body.innerText.includes('同意并注册')
"""
func operate(_ operation:String, owner:String, serial:String, safeOptions:SafeProbeOptions?=nil) async throws -> String {
    // A surviving modal owns the pause. A successful safe probe must finish before another modal can start.
    let promptLock = try safeOptions.map { _ in try PrivateProfileStore.local().acquirePromptLock() }
    defer { if let promptLock { close(promptLock) } }
    guard serial.range(of:"^[A-Za-z0-9]{4,64}$",options:.regularExpression) != nil,
          try adb(serial,["get-state"], timeout: 3)=="device" else {throw Failure("usb_offline")}
    let fd = try acquireDeviceLock()
    defer { close(fd) }
    let chromeLaunch = ["shell","am","start","-W","-a","android.intent.action.MAIN","-c","android.intent.category.LAUNCHER","-p","com.android.chrome"]
    func focused() throws -> String {
        try adb(serial,["shell","dumpsys","window"], timeout: 4).components(separatedBy:"\n").first{$0.contains("mCurrentFocus=Window{")} ?? ""
    }
    if let safeOptions {
        let control = safeOptions.recoveryControlPath
        func verifyUnlocked() throws {
            let power = try adb(serial, ["shell", "dumpsys", "power"], timeout: 3)
            let policy = try adb(serial, ["shell", "dumpsys", "window", "policy"], timeout: 3)
            guard recoveryIsUnlocked(power, policy) else { throw Failure("browser_not_foreground") }
        }
        if let control {
            try checkRecoveryControl(control)
            let power = try adb(serial, ["shell", "dumpsys", "power"], timeout: 3)
            if power.range(of: #"\bmWakefulness=(Asleep|Dozing)\b"#, options: .regularExpression) != nil {
                try checkRecoveryControl(control)
                _ = try adb(serial, ["shell", "input", "keyevent", "KEYCODE_WAKEUP"], timeout: 3)
                try await Task.sleep(nanoseconds: 800_000_000)
            }
            try verifyUnlocked()
        }
        let focus = try focused()
        guard !focus.isEmpty && (safeOptions.native || !focus.contains("com.tencent.mm/")) &&
              !focus.contains("com.android.systemui/") else { throw Failure("private_form_open") }
        do {
            let result = try await operateBrowser(operation, owner: owner, serial: serial)
            if let control { try checkRecoveryControl(control) }
            return result
        } catch let error as Failure {
            guard let control, error.code == "chrome_unavailable", !focus.contains("com.android.chrome/") else { throw error }
            try verifyUnlocked()
            let currentFocus = try focused()
            guard !currentFocus.isEmpty && (safeOptions.native || !currentFocus.contains("com.tencent.mm/")) &&
                  !currentFocus.contains("com.android.systemui/") else { throw Failure("private_form_open") }
            try checkRecoveryControl(control)
            if !currentFocus.contains("com.android.chrome/") {
                _ = try adb(serial, chromeLaunch, timeout: 5)
                try await Task.sleep(nanoseconds: 800_000_000)
            }
            guard try focused().contains("com.android.chrome/") else { throw Failure("browser_not_foreground") }
            let result = try await operateBrowser(operation, owner: owner, serial: serial)
            try checkRecoveryControl(control)
            return result
        }
    }
    if try operation=="fill" && !focused().contains("com.android.chrome/") {
        _ = try adb(serial, chromeLaunch, timeout: 5)
    }
    guard try focused().contains("com.android.chrome/") else { throw Failure("browser_not_foreground") }
    return try await operateBrowser(operation, owner: owner, serial: serial)
}

func operateBrowser(_ operation:String, owner:String, serial:String) async throws -> String {
    guard let port=Int(try adb(serial,["forward","tcp:0","localabstract:chrome_devtools_remote"], timeout: 3)),port>0,port<=65535 else {throw Failure("usb_forward")}
    defer{_ = try? adb(serial,["forward","--remove","tcp:\(port)"], timeout: 3)}
    let cfg=URLSessionConfiguration.ephemeral;cfg.connectionProxyDictionary=[:];cfg.timeoutIntervalForRequest=6;cfg.timeoutIntervalForResource=6;cfg.httpCookieStorage=nil;cfg.urlCache=nil
    let session=URLSession(configuration:cfg);defer{session.invalidateAndCancel()}
    let data: Data
    do {
        let response = try await session.data(from:URL(string:"http://127.0.0.1:\(port)/json/list")!)
        guard (response.1 as? HTTPURLResponse)?.statusCode == 200 else { throw Failure("browser_tab") }
        data = response.0
    } catch let error as URLError where error.code != .cancelled {
        throw Failure("chrome_unavailable")
    }
    guard let tabs=try JSONSerialization.jsonObject(with:data) as? [[String:Any]] else {throw Failure("browser_tab")}
    var visible:[Page]=[]
    for tab in tabs where tab["type"] as? String=="page" {
        let url = tab["url"] as? String ?? ""
        guard operation == "safe" ? profileOrigin(url) : targetURL(url) else { continue }
        guard let id=tab["id"] as? String,id.range(of:"^[0-9A-Za-z-]{1,80}$",options:.regularExpression) != nil else {throw Failure("browser_tab")}
        let page=Page(session.webSocketTask(with:URL(string:"ws://127.0.0.1:\(port)/devtools/page/\(id)")!))
        if operation=="safe" {
            let present=try await page.evaluate("!!(document.querySelector('#Participant_input')?.value || document.querySelector('#id_number_input')?.value)")
            guard present as? Bool == false else {throw Failure("private_form_open")}
        } else if try await page.evaluate(gate) as? Bool==true {visible.append(page)}
    }
    if operation=="safe" {return "safe"}
    guard visible.count==1 else {throw Failure("free_form_not_found")}
    let page=visible[0]
    if operation=="check" {
        guard try await page.evaluate("!!(document.querySelector('input#Participant_input') && document.querySelector('input#id_number_input') && document.querySelector('#id_type_input'))") as? Bool==true else {throw Failure("form_incomplete")}
        return "form_ready"
    }
    let profile=try PrivateProfileStore.local().load(owner)
    guard documentFormatMatches(profile), let name=profile["name"],let number=profile["document_number"],let type=profile["document_type"] else {throw Failure("missing_identity")}
    let values=try JSONEncoder().encode(["name":name,"number":number,"type":type])
    let expression="""
    (async p=>{
      const valid=()=>(\(gate));
      if(!valid())return 'page_changed';
      const visible=e=>e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
      const single=sel=>{const hits=[...document.querySelectorAll(sel)].filter(visible);return hits.length===1?hits[0]:null};
      const widget=single('#id_type_input');if(!widget)return 'form_incomplete';
      if(widget.innerText.trim()!==p.type){
        if(widget.getAttribute('aria-expanded')!=='true')widget.click();
        await new Promise(r=>setTimeout(r,250));
        const popup=document.getElementById(widget.getAttribute('aria-controls'));
        const hits=[...(popup?.querySelectorAll('[role=option]')||[])].filter(e=>visible(e)&&e.innerText.trim()===p.type);
        if(hits.length!==1||!valid())return 'document_type';
        (hits[0].querySelector('.arco-select-option')||hits[0]).click();
        await new Promise(r=>setTimeout(r,250));
      }
      const a=single('input#Participant_input'),b=single('input#id_number_input');
      if(!valid()||!a||!b||a.disabled||b.disabled||a.readOnly||b.readOnly||widget.innerText.trim()!==p.type)return 'form_incomplete';
      if((a.value&&a.value!==p.name)||(b.value&&b.value!==p.number))return 'different_identity';
      const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
      for(const [e,v] of [[a,p.name],[b,p.number]]){
        if(e.value!==v){set.call(e,v);e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));}
      }
      await new Promise(r=>setTimeout(r,200));
      return valid() && single('input#Participant_input')?.value===p.name && single('input#id_number_input')?.value===p.number?'filled':'unverified';
    })(\(String(decoding:values,as:UTF8.self)))
    """
    let result=try await page.evaluate(expression) as? String
    guard result=="filled" else {
        throw Failure(["page_changed","form_incomplete","document_type","different_identity","unverified"].contains(result ?? "") ? result! : "unverified")
    }
    return "filled"
}

@main struct Broker {
    @MainActor static func main() async {
        do {
            let args=CommandLine.arguments
            guard args.count>=3,validPrincipal(args[2]) else {throw Failure("invalid_request")}
            let op=args[1], owner=args[2]
            let result: String
            switch op {
            case "generic-idle":
                guard args.count == 3 else { throw Failure("invalid_request") }
                let profile = try PrivateProfileStore.local()
                result = try profile.withPromptLock {
                    let lock = try acquireDeviceLock()
                    defer { close(lock) }
                    return "safe"
                }
            case "app-input", "app-safe":
                guard args.count == 6 else { throw Failure("invalid_request") }
                result = try await operateAppInput(op, owner: owner, package: args[3], keys: args[4], encoded: args[5])
            case "app-handoff":
                guard args.count == 4 else { throw Failure("invalid_request") }
                result = try notifyAppHandoff(package: args[3])
            case "identity", "prompt":
                guard args.count == 3 else { throw Failure("invalid_request") }
                let profile = try PrivateProfileStore.local()
                if op == "identity" {
                    result = try profile.withPromptLock {
                        missingIdentity(try profile.load(owner)).isEmpty ? "identity_ready" : "missing_identity"
                    }
                } else {
                    result = try collectIdentity(owner: owner, store: profile) { missing, saved in
                        try requestIdentity(missing, saved: saved, present: showIdentityAlert)
                    }
                }
            case "safe":
                guard args.count >= 4 else { throw Failure("invalid_request") }
                result = try await operate(op, owner: owner, serial: args[3], safeOptions: SafeProbeOptions(args.dropFirst(4)))
            case "fill","check":
                guard args.count == 4 else { throw Failure("invalid_request") }
                result = try await operate(op, owner: owner, serial: args[3])
            default:throw Failure("unsupported")
            }
            output(["status":result])
        }catch {output(["status":"error","code":(error as? Failure)?.code ?? "private_operation_failed"]);exit(1)}
    }
}
