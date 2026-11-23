import AppKit
import Foundation
import Darwin
@testable import ProfileBroker

@main struct ProfileBrokerTests {
    @MainActor static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: root) }
        let store = try PrivateProfileStore(opening: root)
        let owner = String(repeating: "a", count: 64)
        let other = String(repeating: "b", count: 64)
        let file = root.appendingPathComponent(owner + ".json")
        func require(_ condition: Bool) throws {
            if !condition { throw Failure("test_assertion_failed") }
        }
        try require(!recoveryIsUnlocked("mWakefulness=Asleep", "showing=false"))
        try require(!recoveryIsUnlocked("mWakefulness=Awake", "showing=true"))
        try require(!recoveryIsUnlocked("mWakefulness=Awake", "mDreamingLockscreen=false"))
        try require(recoveryIsUnlocked("mWakefulness=Awake", "    showing=false"))
        let latch = root.appendingPathComponent("control.json")
        try Data(#"{"paused":true}"#.utf8).write(to: latch)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: latch.path)
        do {
            try checkRecoveryControl(latch.path)
            throw Failure("unexpected_while_paused")
        } catch let error as Failure {
            try require(error.code == "manual_control")
        }
        try Data(#"{"paused":false}"#.utf8).write(to: latch)
        try checkRecoveryControl(latch.path)
        let safeOptions = try SafeProbeOptions(["native", "recover", latch.path][...])
        try require(safeOptions.native && safeOptions.recoveryControlPath == latch.path)
        try require(!documentFormatMatches(["document_type": "大陆居民身份证", "document_number": "PASSPORT9"]))
        try require(documentFormatMatches(["document_type": "大陆居民身份证", "document_number": "000000000000001"]))
        try require(documentFormatMatches(["document_type": "大陆居民身份证", "document_number": "00000000000000000X"]))

        var fields = try store.load(owner)
        try require(fields.isEmpty)
        let cancelled = try collectIdentity(owner: owner, store: store) { missing, _ in
            try require(missing == [.name, .documentType, .documentNumber])
            do {
                _ = try store.withPromptLock { true }
                throw Failure("unexpected_second_prompt")
            } catch let error as Failure {
                try require(error.code == "private_input_busy")
            }
            return nil
        }
        try require(cancelled == "cancelled" && !fm.fileExists(atPath: file.path))

        try store.update(["name": "虚构姓名"], owner: owner)
        let saved = try collectIdentity(owner: owner, store: store) { missing, _ in
            try require(missing == [.documentType, .documentNumber])
            return ["document_type": "大陆居民身份证", "document_number": "00000000000000000X"]
        }
        let reopened = try PrivateProfileStore(opening: root)
        fields = try reopened.load(owner)
        try require(saved == "saved" && fields == ["name": "虚构姓名", "document_type": "大陆居民身份证", "document_number": "00000000000000000X"])
        let reused = try collectIdentity(owner: owner, store: reopened) { _, _ in throw Failure("unexpected_prompt") }
        try require(reused == "saved")
        let otherFields = try reopened.load(other)
        try require(otherFields.isEmpty)
        let mode = try fm.attributesOfItem(atPath: file.path)[.posixPermissions] as? NSNumber
        try require(mode?.intValue == 0o600)

        let symlink = root.appendingPathComponent(other + ".json")
        try fm.createSymbolicLink(at: symlink, withDestinationURL: file)
        do {
            _ = try reopened.load(other)
            throw Failure("unexpected_symlink_read")
        } catch let error as Failure {
            try require(error.code == "private_store_unavailable")
        }

        try fm.setAttributes([.posixPermissions: 0o644], ofItemAtPath: file.path)
        do {
            _ = try reopened.load(owner)
            throw Failure("unexpected_public_file_read")
        } catch let error as Failure {
            try require(error.code == "private_store_unavailable")
        }
        print("Private profile store tests passed")

        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        guard session?[kCGSessionOnConsoleKey as String] as? Bool == true else {
            print("AppKit fixture skipped without Mac console session")
            return
        }
        let nativeOwner = String(repeating: "c", count: 64)
        func runDialog(_ response: NSApplication.ModalResponse, invalidFirst: Bool = false) throws -> String {
            var attempts = 0
            var shown: NSAlert?
            let status = try collectIdentity(owner: nativeOwner, store: store) { missing, existing in
                try requestIdentity(missing, saved: existing) { alert in
                    let controls = alert.accessoryView?.subviews ?? []
                    let name = controls.compactMap { $0 as? NSTextField }.first { $0.isEditable && !($0 is NSSecureTextField) }
                    let type = controls.compactMap { $0 as? NSPopUpButton }.first
                    let number = controls.compactMap { $0 as? NSSecureTextField }.first
                    try require(name != nil && type != nil && number != nil)
                    if attempts == 0 {
                        name?.stringValue = "虚构样例"
                        type?.selectItem(withTitle: "大陆居民身份证")
                        shown = alert
                    } else {
                        try require(shown === alert && name?.stringValue == "虚构样例" && type?.titleOfSelectedItem == "大陆居民身份证")
                    }
                    number?.stringValue = invalidFirst && attempts == 0 ? "PASSPORT9" : "０００００００００００００００００ｘ"
                    attempts += 1
                    return response
                }
            }
            try require(attempts == (invalidFirst ? 2 : 1))
            return status
        }
        let nativeCancelled = try runDialog(.alertSecondButtonReturn)
        let afterCancel = try store.load(nativeOwner)
        try require(nativeCancelled == "cancelled" && afterCancel.isEmpty)
        let nativeSaved = try runDialog(.alertFirstButtonReturn, invalidFirst: true)
        let afterSave = try reopened.load(nativeOwner)
        try require(nativeSaved == "saved" && afterSave == ["name": "虚构样例", "document_type": "大陆居民身份证", "document_number": "00000000000000000X"])
        let nativeReuse = try collectIdentity(owner: nativeOwner, store: reopened) { _, _ in throw Failure("unexpected_native_prompt") }
        try require(nativeReuse == "saved")
        print("AppKit save, cancel, and silent reuse tests passed")
    }
}
