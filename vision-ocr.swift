// Reads text from a screenshot with Apple's Vision framework and prints one JSON array of lines.
// Each line: {"text": "...", "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.05}, with x and y as the top-left corner,
// all in 0..1 of the image (y counts from the top). Built once by ocr.ts with swiftc.
import Foundation
import Vision
import AppKit

guard CommandLine.arguments.count == 2 else {
    FileHandle.standardError.write("usage: vision-ocr <image.png>\n".data(using: .utf8)!)
    exit(64)
}
let path = CommandLine.arguments[1]
guard let image = NSImage(contentsOfFile: path),
      let tiff = image.tiffRepresentation,
      let rep = NSBitmapImageRep(data: tiff),
      let cg = rep.cgImage else {
    FileHandle.standardError.write("could not read \(path)\n".data(using: .utf8)!)
    exit(1)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true

let handler = VNImageRequestHandler(cgImage: cg, options: [:])
do {
    try handler.perform([request])
} catch {
    FileHandle.standardError.write("ocr failed: \(error)\n".data(using: .utf8)!)
    exit(1)
}

var lines: [[String: Any]] = []
for obs in request.results ?? [] {
    guard let top = obs.topCandidates(1).first else { continue }
    let b = obs.boundingBox // Vision: origin bottom-left, normalized
    lines.append([
        "text": top.string,
        "x": Double(b.minX),
        "y": Double(1 - b.maxY), // flip to a top-left origin
        "w": Double(b.width),
        "h": Double(b.height),
        "confidence": Double(top.confidence),
    ])
}

let data = try JSONSerialization.data(withJSONObject: lines, options: [])
FileHandle.standardOutput.write(data)
