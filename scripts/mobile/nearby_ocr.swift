// On Meituan's result cards some text is drawn as pixels. Keep recognition on the host.
import Foundation
import Vision

let request = VNRecognizeTextRequest()
// Avoid per-binary ANECompilerService AOT stalls on compiled macOS binaries while preserving zh-Hans/en-US accuracy.
request.revision = 2
request.usesCPUOnly = true
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "en-US"]
request.usesLanguageCorrection = false
request.minimumTextHeight = 0.004
let image = URL(fileURLWithPath: CommandLine.arguments[1])
try VNImageRequestHandler(url: image).perform([request])
let rows: [[String: Any]] = (request.results ?? []).compactMap { observed in
    guard let candidate = observed.topCandidates(1).first else { return nil }
    let rect = observed.boundingBox
    return ["text": candidate.string, "confidence": candidate.confidence, "bounds": [rect.minX, 1 - rect.maxY, rect.maxX, 1 - rect.minY]]
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: rows))
