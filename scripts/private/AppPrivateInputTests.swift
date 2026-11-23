import AppKit
import Darwin
import Foundation
@testable import ProfileBroker

private func require(_ ok: Bool, _ message: String) throws {
    if !ok { throw Failure(message) }
}

@main struct AppPrivateInputTests {
    @MainActor static func main() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let fm = FileManager.default
        try fm.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: root) }

        let owner = String(repeating: "a", count: 64), other = String(repeating: "f", count: 64)
        let appA = "dev.personalagent.fixture.alpha", appB = "dev.personalagent.fixture.beta"
        let signer1 = String(repeating: "b", count: 64), signer2 = String(repeating: "c", count: 64)
        let holdURL = root.appendingPathComponent("private-fill.json")
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        let appKit = session?[kCGSessionOnConsoleKey as String] as? Bool == true
        var requests = 0, prompts = 0, alertInstances = 0, writes = 0

        func check(_ label: String, _ package: String, _ signer: String?, _ fields: [AppPrivateField],
                   missing: [AppPrivateField], expected: [String: String], status: String = "filled",
                   principal: String? = nil, cancel: Bool = false, rejectWrite: Bool = false) async throws {
            let user = principal ?? owner
            let nonce = UUID().uuidString, lease = UUID().uuidString
            let slot: [String:Any] = ["kind":"generic_mobile", "pid":getppid(), "phase":"before_write",
                                      "scope":user, "nonce":nonce, "package":package, "serial":"fixtureUSB", "displayId":0]
            try JSONSerialization.data(withJSONObject: slot).write(to: holdURL)
            try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: holdURL.path)
            let controls: [[String:Any]] = fields.enumerated().map { i, field in
                ["key":field.rawValue, "resourceId":package + ":id/" + field.rawValue,
                 "className":"android.widget.EditText", "windowId":7, "bounds":[0,i*80,450,i*80+70]]
            }
            let binding: [String:Any] = ["package":package,"displayId":0,"serial":"fixtureUSB","fields":controls,
                                         "controlFile":root.appendingPathComponent("control.json").path,
                                         "holdNonce":nonce, "holdFile":holdURL.path]
            let encoded = try JSONSerialization.data(withJSONObject: binding).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
            var sequence: [String] = []
            let actual = try await operateAppInput(
                "app-input", owner:user, package:package, keys:fields.map(\.rawValue).joined(separator:","), encoded:encoded,
                openStore: { try PrivateProfileStore(opening: root) },
                connect: { target in
                    try require(target.package == package && target.fields.map(\.key) == fields.map(\.rawValue), label + ": target")
                    return { action, values, token in
                        sequence.append(action)
                        if action == "probe" {
                            try require(values == nil && token == nil, label + ": probe")
                            return PortalPrivateReply(status:"ready",probeToken:lease,signer:signer)
                        }
                        try require(action == "fill" && token == lease && values == expected, label + ": original lease and values")
                        let marker = try JSONSerialization.jsonObject(with: Data(contentsOf: holdURL)) as? [String:Any]
                        try require(marker?["phase"] as? String == "possible_write", label + ": hold transition")
                        writes += 1
                        return PortalPrivateReply(status:rejectWrite ? "manual" : "filled",probeToken:nil,signer:nil)
                    }
                },
                prompt: { requested, destination in
                    sequence.append("prompt")
                    prompts += 1
                    try require(!missing.isEmpty && requested == missing && destination == package, label + ": missing only")
                    if appKit {
                        return try promptAppValues(requested, package: destination) { alert in
                            alertInstances += 1
                            let controls = (alert.accessoryView?.subviews ?? []).compactMap { $0 as? NSTextField }
                            let inputs = controls.filter { $0.isEditable }
                            try require(controls.filter { !$0.isEditable }.map(\.stringValue) == requested.map(\.title), label + ": labels")
                            try require(inputs.count == requested.count && alert.informativeText.contains(package),label + ": form")
                            for (field, control) in zip(requested, inputs) {
                                try require((control is NSSecureTextField) == field.masked, label + ": secure input")
                                if !cancel { control.stringValue = expected[field.rawValue]! }
                            }
                            return cancel ? .alertSecondButtonReturn : .alertFirstButtonReturn
                        }
                    }
                    return cancel ? nil : Dictionary(uniqueKeysWithValues: requested.map { ($0.rawValue,expected[$0.rawValue]!) })
                })
            let shouldFill = !cancel && (status == "filled" || rejectWrite)
            let expectedSequence = ["probe"] + (missing.isEmpty ? [] : ["prompt"]) + (shouldFill ? ["fill"] : [])
            try require(actual == status && sequence == expectedSequence, label + ": status or operation sequence")
            requests += 1
            print("PASS " + label)
        }

        let phone = "+12025550142", email = "person@example.invalid"
        let alpha = ["phone":phone,"app_account":"alpha-test-user","app_password":"alpha-synthetic-secret"]
        let beta = ["phone":phone,"email":email,"app_account":"beta-test-user","app_password":"beta-synthetic-secret"]
        let creds: [AppPrivateField] = [.appAccount,.appPassword]
        let all: [AppPrivateField] = [.phone,.appAccount,.appPassword]
        try await check("first form batches all missing fields",appA,signer1,all + [.otp],missing:all + [.otp],
                        expected:alpha.merging(["otp":"582319"]){ _,new in new })
        try await check("other package silently receives shared phone",appB,signer1,[.phone],missing:[],expected:["phone":phone])
        try await check("other package prompts for its own credentials and missing email",appB,signer1,[.phone,.email] + creds,
                        missing:[.email] + creds,expected:beta)
        try await check("same package and signer silently reuse credentials",appB,signer1,[.phone,.email] + creds,missing:[],expected:beta)
        let rotation = ["phone":phone,"app_account":"rotated-test-user","app_password":"rotated-synthetic-secret"]
        try await check("changed signer requests credentials again",appA,signer2,all,missing:creds,expected:rotation)
        try await check("previous signer credentials remain isolated",appA,signer1,all,missing:[],expected:alpha)
        try await check("OTP requested again with all reusable fields silent",appA,signer1,all + [.otp],missing:[.otp],
                        expected:alpha.merging(["otp":"791463"]){ _,new in new })
        let saved = try PrivateProfileStore(opening: root).loadAppValues(owner)
        try require(saved.count == 8 && !saved.values.contains("582319") && !saved.values.contains("791463"),
                    "OTP persisted or unexpected stored keys")
        try await check("missing certificate returns manual without prompt or fill",appA,nil,creds,missing:[],expected:[:],status:"manual")
        try await check("cancel for another owner stops before write",appB,signer1,[.phone],missing:[.phone],expected:[:],
                        status:"cancelled",principal:other,cancel:true)
        try require(try PrivateProfileStore(opening: root).loadAppValues(other).isEmpty,"cancel saved data")
        try await check("refused lease never claims a successful fill",appA,signer1,[.phone],missing:[],expected:["phone":phone],
                        status:"manual",rejectWrite:true)
        print("Generic broker: \(requests) scenarios, \(prompts) requests for missing fields, \(alertInstances) in-process AppKit forms, \(writes) simulated Portal fill calls")
        if !appKit { print("No console session; AppKit forms skipped") }
    }
}
