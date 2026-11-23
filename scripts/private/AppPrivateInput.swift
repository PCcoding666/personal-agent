import AppKit
import Foundation
import Darwin

enum AppPrivateField: String, CaseIterable {
    case name, phone, email, address, otp
    case documentNumber = "document_number"
    case passportNumber = "passport_number"
    case appAccount = "app_account"
    case appPassword = "app_password"

    var title: String {
        switch self {
        case .name: "姓名"
        case .phone: "手机号"
        case .email: "电子邮箱"
        case .address: "地址"
        case .otp: "一次性验证码"
        case .documentNumber: "身份证号码"
        case .passportNumber: "护照号码"
        case .appAccount: "登录账号"
        case .appPassword: "登录密码"
        }
    }

    var isCredential: Bool { self == .appAccount || self == .appPassword }
    var masked: Bool { self == .appPassword || self == .documentNumber || self == .passportNumber || self == .otp }

    func normalized(_ input: String) -> String {
        if isCredential { return input }
        let value = input.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines)
        return (self == .documentNumber || self == .passportNumber) ? value.uppercased() : value
    }

    func accepts(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf8.count <= 512,
              !value.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { return false }
        switch self {
        case .name: return IdentityField.name.accepts(value)
        case .documentNumber: return matches(value, #"^(?:[0-9]{15}|[0-9]{17}[0-9X])$"#)
        case .passportNumber: return matches(value, #"^[A-Z0-9]{5,12}$"#)
        case .phone: return matches(value, #"^\+?[0-9 ()-]{6,24}$"#) && value.filter(\.isNumber).count >= 6
        case .email: return matches(value, #"^[^\s@]+@[^\s@]+\.[^\s@]+$"#)
        case .otp: return matches(value, #"^[0-9]{4,8}$"#)
        case .address, .appAccount, .appPassword: return true
        }
    }

    func storageKey(package: String, signer: String?) -> String? {
        if self == .otp { return nil }
        if !isCredential { return "profile:\(rawValue)" }
        guard let signer, validPrincipal(signer) else { return nil }
        return "app:\(package):\(signer):\(rawValue)"
    }
}

private func matches(_ value: String, _ pattern: String) -> Bool {
    value.range(of: pattern, options: .regularExpression) != nil
}

struct PrivateAppBinding: Decodable {
    struct Field: Codable {
        let key: String
        let resourceId: String
        let className: String
        let bounds: [Int]
        let windowId: Int?

        var valid: Bool {
            AppPrivateField(rawValue: key) != nil && resourceId.utf8.count <= 255 &&
            (resourceId.isEmpty ? windowId != nil : matches(resourceId, #"^[A-Za-z0-9_.]+:id/[A-Za-z0-9_.$-]+$"#)) &&
            className.utf8.count <= 255 && matches(className, #"^[A-Za-z0-9_.$]+$"#) &&
            bounds.count == 4 && bounds.allSatisfy { (0...32768).contains($0) } &&
            bounds[0] < bounds[2] && bounds[1] < bounds[3] && (windowId ?? 0) >= 0
        }
    }

    let serial: String?
    let deviceUrl: String?
    let tokenFile: String?
    let controlFile: String
    let cancelFile: String?
    let holdFile: String?
    let holdNonce: String?
    let displayId: Int
    let package: String
    let activity: String?
    let fields: [Field]

    static func decode(_ encoded: String, package: String, keys: String, allowEmpty: Bool) throws -> Self {
        guard encoded.utf8.count <= 12_288, matches(encoded, #"^[A-Za-z0-9_-]+$"#) else {
            throw Failure("invalid_request")
        }
        let base64 = encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let padding = String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let data = Data(base64Encoded: base64 + padding),
              let binding = try? JSONDecoder().decode(Self.self, from: data), binding.package == package,
              package.utf8.count <= 200, matches(package, #"^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$"#),
              binding.fields.count <= AppPrivateField.allCases.count, binding.fields.allSatisfy(\.valid),
              (binding.serial == nil) != (binding.deviceUrl == nil), binding.displayId >= 0,
              binding.controlFile.hasPrefix("/"), binding.cancelFile?.hasPrefix("/") != false,
              binding.tokenFile?.hasPrefix("/") != false,
              binding.holdFile?.hasPrefix("/") != false,
              binding.activity?.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) != true else {
            throw Failure("invalid_request")
        }
        let targetKeys = binding.fields.map(\.key)
        let requested = keys == "-" && allowEmpty ? [] : keys.components(separatedBy: ",")
        guard (allowEmpty || !requested.isEmpty), Set(requested) == Set(targetKeys),
              Set(targetKeys).count == binding.fields.count, Set(requested).count == requested.count else {
            throw Failure("invalid_request")
        }
        return binding
    }
}

private struct PortalPrivateRequest: Encodable {
    let action: String
    let displayId: Int
    let package: String
    let activity: String?
    let fields: [PrivateAppBinding.Field]
    let values: [String: String]?
    let probeToken: String?
}

struct PortalPrivateReply: Decodable {
    let status: String
    let probeToken: String?
    let signer: String?
}

private struct PortalPrivateEnvelope: Decodable {
    let status: String
    let result: PortalPrivateReply
}

private struct AppInputHold: Decodable {
    let kind: String
    let scope: String
    let serial: String
    let displayId: Int
    let package: String
    let phase: String
    let nonce: String
    let pid: Int32
}

private final class RefuseRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private func readPortalToken(_ path: String) throws -> String {
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { throw Failure("private_target_unavailable") }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    do {
        try checkPrivateFile(fd)
        guard let data = try file.read(upToCount: 1025), data.count <= 1024,
              let raw = String(data: data, encoding: .utf8) else { throw Failure("private_target_unavailable") }
        return raw.trimmingCharacters(in: .whitespacesAndNewlines)
    } catch {
        throw Failure("private_target_unavailable")
    }
}

private func readUSBPortalToken(_ serial: String) throws -> String {
    let raw = try adb(serial, ["shell", "content", "query", "--uri", "content://com.mobilerun.portal/auth_token"], timeout: 3)
    guard raw.utf8.count <= 4096, let start = raw.range(of: "result="),
          let envelope = try? JSONSerialization.jsonObject(with: Data(raw[start.upperBound...].utf8)) as? [String: Any],
          envelope["status"] as? String == "success", let token = envelope["result"] as? String else {
        throw Failure("private_target_unavailable")
    }
    return token
}

private func trustedTailnetRoute(_ host: String) -> Bool {
    let parts = host.components(separatedBy: ".")
    let octets = parts.compactMap(UInt8.init)
    guard parts.count == 4, octets.count == 4, octets[0] == 100, (64...127).contains(octets[1]) else { return false }
    let command = Process()
    let pipe = Pipe()
    command.executableURL = URL(fileURLWithPath: "/sbin/route")
    command.arguments = ["-n", "get", host]
    command.standardInput = FileHandle.nullDevice
    command.standardError = FileHandle.nullDevice
    command.standardOutput = pipe
    guard (try? command.run()) != nil else { return false }
    let watchdog = DispatchWorkItem { if command.isRunning { command.terminate() } }
    DispatchQueue.global().asyncAfter(deadline: .now() + 2, execute: watchdog)
    defer { watchdog.cancel() }
    let output = pipe.fileHandleForReading.readDataToEndOfFile()
    command.waitUntilExit()
    return command.terminationStatus == 0 && matches(String(decoding: output, as: UTF8.self), #"(?m)^\s*interface:\s*utun[0-9]+\s*$"#)
}

private final class PrivatePortal {
    let binding: PrivateAppBinding
    let url: URL
    let token: String
    let session: URLSession
    private var forward: (serial: String, port: Int)?

    init(_ binding: PrivateAppBinding) throws {
        let config = URLSessionConfiguration.ephemeral
        config.connectionProxyDictionary = [:]
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 8
        let endpoint: URL
        let auth: String
        if let address = binding.deviceUrl {
            guard var components = URLComponents(string: address),
                  let host = components.host, components.user == nil, components.password == nil,
                  components.query == nil, components.fragment == nil, ["", "/"].contains(components.path),
                  components.scheme == "https" || (components.scheme == "http" && trustedTailnetRoute(host)) else {
                throw Failure("private_target_unavailable")
            }
            components.path = "/private_input"
            guard let final = components.url else { throw Failure("private_target_unavailable") }
            endpoint = final
            if let file = binding.tokenFile {
                auth = try readPortalToken(file)
            } else {
                auth = ProcessInfo.processInfo.environment["MOBILERUN_DEVICE_TOKEN"] ?? ""
            }
        } else {
            guard let serial = binding.serial, matches(serial, #"^[A-Za-z0-9]{4,64}$"#),
                  try adb(serial, ["get-state"], timeout: 3) == "device" else { throw Failure("usb_offline") }
            auth = try readUSBPortalToken(serial)
            guard Self.validToken(auth),
                  let port = Int(try adb(serial, ["forward", "tcp:0", "tcp:8080"], timeout: 3)),
                  (1...65535).contains(port), let final = URL(string: "http://127.0.0.1:\(port)/private_input") else {
                throw Failure("private_target_unavailable")
            }
            forward = (serial, port)
            endpoint = final
        }
        guard Self.validToken(auth) else { throw Failure("private_target_unavailable") }
        self.binding = binding
        url = endpoint
        token = auth
        session = URLSession(configuration: config, delegate: RefuseRedirects(), delegateQueue: nil)
    }

    deinit {
        session.invalidateAndCancel()
        if let forward { _ = try? adb(forward.serial, ["forward", "--remove", "tcp:\(forward.port)"], timeout: 3) }
    }

    private static func validToken(_ token: String) -> Bool {
        (16...256).contains(token.utf8.count) && matches(token, #"^[A-Za-z0-9_.~-]+$"#)
    }

    func request(_ action: String, values: [String: String]? = nil, probeToken: String? = nil) async throws -> PortalPrivateReply {
        let body = PortalPrivateRequest(action: action, displayId: binding.displayId, package: binding.package,
                                        activity: binding.activity, fields: binding.fields, values: values, probeToken: probeToken)
        let bytes = try JSONEncoder().encode(body)
        // Older Portal HTTP readers count characters against the byte Content-Length.
        var ascii = ""
        for unit in String(decoding: bytes, as: UTF8.self).utf16 {
            if unit < 128, let scalar = UnicodeScalar(unit) { ascii.unicodeScalars.append(scalar) }
            else { ascii += String(format: "\\u%04x", unit) }
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = Data(ascii.utf8)
        let data: Data
        let response: URLResponse
        do { (data, response) = try await session.data(for: request) }
        catch { throw Failure(action == "fill" ? "private_input_unverified" : "private_target_unavailable") }
        guard (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 4096 else {
            throw Failure(action == "fill" ? "private_input_unverified" : "private_target_unavailable")
        }
        let decoder = JSONDecoder()
        if let envelope = try? decoder.decode(PortalPrivateEnvelope.self, from: data), envelope.status == "success" {
            return envelope.result
        }
        guard let result = try? decoder.decode(PortalPrivateReply.self, from: data),
              ["ready", "filled", "safe", "manual"].contains(result.status) else {
            throw Failure(action == "fill" ? "private_input_unverified" : "private_target_unavailable")
        }
        return result
    }
}

private func appInputNotCancelled(_ binding: PrivateAppBinding) -> Bool {
    guard let path = binding.cancelFile else { return true }
    var info = stat()
    return lstat(path, &info) != 0 && errno == ENOENT
}

private func verifyAppInputHold(_ binding: PrivateAppBinding, owner: String, markWrite: Bool = false) throws {
    let directoryPath = URL(fileURLWithPath: binding.controlFile).deletingLastPathComponent().standardizedFileURL
    let name = "private-fill.json"
    guard binding.holdFile == directoryPath.appendingPathComponent(name).path,
          let nonce = binding.holdNonce, UUID(uuidString: nonce) != nil else {
        throw Failure("private_hold_required")
    }
    guard let directory = try? openOwnedDirectory(directoryPath.path, relativeTo: AT_FDCWD) else {
        throw Failure("private_hold_required")
    }
    defer { close(directory) }
    let fd = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { throw Failure("private_hold_required") }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    guard (try? checkPrivateFile(fd)) != nil, let data = try? file.read(upToCount: 16_385), data.count <= 16_384,
          let hold = try? JSONDecoder().decode(AppInputHold.self, from: data), hold.kind == "generic_mobile",
          hold.scope == owner, hold.pid == getppid(), ["before_write", "possible_write"].contains(hold.phase), hold.nonce == nonce,
          hold.displayId == binding.displayId, hold.package == binding.package,
          hold.serial == (binding.serial ?? binding.deviceUrl) else { throw Failure("private_hold_required") }

    guard markWrite, hold.phase == "before_write" else { return }
    guard var record = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw Failure("private_hold_required")
    }
    record["phase"] = "possible_write"
    let pending = ".private-fill-" + UUID().uuidString
    let pendingFd = openat(directory, pending, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard pendingFd >= 0 else { throw Failure("private_hold_required") }
    let pendingFile = FileHandle(fileDescriptor: pendingFd, closeOnDealloc: true)
    defer { unlinkat(directory, pending, 0) }
    do {
        try checkPrivateFile(pendingFd)
        try pendingFile.write(contentsOf: JSONSerialization.data(withJSONObject: record))
        try pendingFile.synchronize()
    } catch { throw Failure("private_hold_required") }
    var original = stat(), current = stat()
    guard fstat(fd, &original) == 0, fstatat(directory, name, &current, AT_SYMLINK_NOFOLLOW) == 0,
          original.st_dev == current.st_dev, original.st_ino == current.st_ino,
          renameat(directory, pending, directory, name) == 0 else { throw Failure("private_hold_required") }
}

@MainActor func notifyAppHandoff(package: String) throws -> String {
    guard package.utf8.count <= 200, matches(package, #"^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$"#) else {
        throw Failure("invalid_request")
    }
    let profiles = try PrivateProfileStore.local()
    let modalLock = try profiles.acquirePromptLock()
    defer { close(modalLock) }
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    guard session?[kCGSessionOnConsoleKey as String] as? Bool == true else { throw Failure("private_prompt_unavailable") }
    _ = NSApplication.shared
    let alert = NSAlert()
    alert.messageText = "PA 私密填写需要接管"
    alert.informativeText = "请在手机的 \(package) 页面完成私密输入。填好后在手机上核对并提交。"
    alert.addButton(withTitle: "知道了")
    let timer = Timer(timeInterval: 20, repeats: false) { _ in MainActor.assumeIsolated { NSApp.abortModal() } }
    RunLoop.main.add(timer, forMode: .modalPanel)
    defer { timer.invalidate() }
    _ = try showIdentityAlert(alert)
    return "notified"
}

@MainActor func promptAppValues(_ fields: [AppPrivateField], package: String,
                                present: @MainActor (NSAlert) throws -> NSApplication.ModalResponse = showIdentityAlert) throws -> [String: String]? {
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    guard session?[kCGSessionOnConsoleKey as String] as? Bool == true else { throw Failure("private_prompt_unavailable") }
    _ = NSApplication.shared
    let alert = NSAlert()
    alert.messageText = "PA 私密填写"
    let reusable = fields.contains { $0 != .otp }
    let message = reusable ? "本机保存可复用资料，验证码只用于这一次。" : "验证码只用于这一次。"
    alert.informativeText = "填入 \(package)。\(message) 填完后请在手机上核对并提交。"
    alert.addButton(withTitle: reusable ? "保存资料并填写" : "填写")
    alert.addButton(withTitle: "取消")
    let rowHeight: CGFloat = 33
    let view = NSView(frame: NSRect(x: 0, y: 0, width: 340, height: rowHeight * CGFloat(fields.count)))
    let controls: [NSTextField] = fields.enumerated().map { index, field in
        let y = CGFloat(fields.count - index - 1) * rowHeight + 5
        let label = NSTextField(labelWithString: field.title)
        label.frame = NSRect(x: 0, y: y + 3, width: 95, height: 20)
        view.addSubview(label)
        let frame = NSRect(x: 97, y: y, width: 243, height: 24)
        let control = field.masked ? NSSecureTextField(frame: frame) : NSTextField(frame: frame)
        control.setAccessibilityLabel(field.title)
        view.addSubview(control)
        return control
    }
    alert.accessoryView = view
    alert.window.initialFirstResponder = controls.first
    let information = alert.informativeText
    while try present(alert) == .alertFirstButtonReturn {
        let draft = zip(fields, controls).map { ($0.0, $0.0.normalized($0.1.stringValue)) }
        let invalid = draft.filter { !$0.0.accepts($0.1) }.map { $0.0.title }
        if invalid.isEmpty {
            return Dictionary(uniqueKeysWithValues: draft.map { ($0.0.rawValue, $0.1) })
        }
        alert.informativeText = "\(information) 请检查\(invalid.joined(separator: "、"))。"
    }
    return nil
}

typealias AppPortalRequest = (String, [String: String]?, String?) async throws -> PortalPrivateReply

@MainActor func operateAppInput(
    _ op: String, owner: String, package: String, keys: String, encoded: String,
    openStore: () throws -> PrivateProfileStore = PrivateProfileStore.local,
    connect: (PrivateAppBinding) throws -> AppPortalRequest = { try PrivatePortal($0).request },
    prompt: @MainActor ([AppPrivateField], String) throws -> [String: String]? = { try promptAppValues($0, package: $1) }
) async throws -> String {
    let safe = op == "app-safe"
    let binding = try PrivateAppBinding.decode(encoded, package: package, keys: keys, allowEmpty: safe)
    let profiles = try openStore()
    let modalLock = try profiles.acquirePromptLock()
    defer { close(modalLock) }

    if safe {
        let deviceLock: Int32?
        if binding.holdFile != nil || binding.holdNonce != nil {
            try verifyAppInputHold(binding, owner: owner)
            deviceLock = nil
        } else {
            deviceLock = try acquireDeviceLock()
        }
        defer { if let deviceLock { close(deviceLock) } }
        let request = try connect(binding)
        return try await request("safe", nil, nil).status == "safe" ? "safe" : "manual"
    }

    // Direct web destinations need a trusted origin, which this native app path cannot establish.
    let app = package.lowercased()
    if [".browser", ".chrome", ".firefox", ".webview", ".opera", "com.microsoft.emmx"].contains(where: app.contains) {
        return "manual"
    }
    guard appInputNotCancelled(binding) else { return "cancelled" }
    try checkRecoveryControl(binding.controlFile)
    try verifyAppInputHold(binding, owner: owner)
    let request = try connect(binding)
    let ready = try await request("probe", nil, nil)
    guard ready.status == "ready", let initialLease = ready.probeToken,
          (16...256).contains(initialLease.utf8.count), matches(initialLease, #"^[A-Za-z0-9_-]+$"#) else { return "manual" }
    let fields = binding.fields.compactMap { AppPrivateField(rawValue: $0.key) }
    if fields.contains(where: \.isCredential), ready.signer.map(validPrincipal) != true { return "manual" }
    let appValues = try profiles.loadAppValues(owner)
    var values: [String: String] = [:]
    var missing: [AppPrivateField] = []
    for field in fields {
        if let key = field.storageKey(package: package, signer: ready.signer), let saved = appValues[key], field.accepts(saved) {
            values[field.rawValue] = saved
        } else {
            missing.append(field)
        }
    }
    var save: [String: String] = [:]
    if !missing.isEmpty {
        guard appInputNotCancelled(binding) else { return "cancelled" }
        try checkRecoveryControl(binding.controlFile)
        guard let entered = try prompt(missing, package), appInputNotCancelled(binding) else { return "cancelled" }
        try checkRecoveryControl(binding.controlFile)
        try verifyAppInputHold(binding, owner: owner)
        values.merge(entered) { _, new in new }
        for field in missing {
            if let key = field.storageKey(package: package, signer: ready.signer) { save[key] = entered[field.rawValue] }
        }
    }
    guard appInputNotCancelled(binding) else { return "cancelled" }
    try checkRecoveryControl(binding.controlFile)
    try verifyAppInputHold(binding, owner: owner)
    try profiles.updateAppValues(save, owner: owner)
    guard appInputNotCancelled(binding) else { return "cancelled" }
    try checkRecoveryControl(binding.controlFile)
    try verifyAppInputHold(binding, owner: owner, markWrite: true)
    guard appInputNotCancelled(binding) else { return "cancelled" }
    try checkRecoveryControl(binding.controlFile)
    let result = try await request("fill", values, initialLease)
    return result.status == "filled" ? "filled" : "manual"
}
