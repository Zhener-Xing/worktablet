import AppKit
import Vision
import WebKit
import JavaScriptCore

/// Each photo owns one result. Web images cache the reply on the corresponding
/// DOM element. Nothing is indexed by a URL or written to disk.
@MainActor
final class ImageOCR {
    typealias Glyphs = [[Any]]
    private static let queue = DispatchQueue(label:"local.zhixu.vision",qos:.userInitiated)
    private var cached: Glyphs?
    private var waiting: [(Glyphs?) -> Void] = []

    func read(_ image:NSImage, completion:@escaping (Glyphs?) -> Void) {
        if let cached { completion(cached); return }
        waiting.append(completion)
        guard waiting.count == 1 else { return }
        let bitmap = image.cgImage(forProposedRect:nil,context:nil,hints:nil)
        Self.run({ bitmap }) { glyphs in
            self.cached = glyphs
            let callbacks = self.waiting
            self.waiting.removeAll()
            callbacks.forEach { $0(glyphs) }
        }
    }

    static func readJPEG(_ encoded:String, reply:@escaping (Any?,String?) -> Void) {
        guard encoded.utf8.count <= 24_000_000 else { reply(nil,"图片过大"); return }
        run({
            guard let data = Data(base64Encoded:encoded),
                  let provider = CGDataProvider(data:data as CFData),
                  let image = CGImage(jpegDataProviderSource:provider,decode:nil,shouldInterpolate:false,intent:.defaultIntent),
                  image.width <= 4096, image.height <= 4096 else { return nil }
            return image
        }) { glyphs in reply(glyphs,glyphs == nil ? "图片识别失败" : nil) }
    }

    private static func run(_ bitmap:@escaping () -> CGImage?, completion:@escaping (Glyphs?) -> Void) {
        queue.async {
            let result = autoreleasepool { bitmap().flatMap(recognize) }
            DispatchQueue.main.async { completion(result) }
        }
    }

    nonisolated private static func recognize(_ image:CGImage) -> Glyphs? {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans","zh-Hant","en-US"]
        request.usesLanguageCorrection = false
        do { try VNImageRequestHandler(cgImage:image).perform([request]) }
        catch { return nil }
        var glyphs: Glyphs = []
        for (line,observation) in (request.results ?? []).enumerated() {
            guard let candidate = observation.topCandidates(1).first else { continue }
            let text = candidate.string
            var boxes: [(String,CGRect)] = []
            var space = ""
            for i in text.indices {
                if text[i].isWhitespace { space = " "; continue }
                let range = i..<text.index(after:i)
                let box = try? candidate.boundingBox(for:range)?.boundingBox
                boxes.append((space + String(text[i]), box.flatMap { $0.isEmpty ? nil : $0 } ?? observation.boundingBox))
                space = ""
            }
            // Some Vision revisions return the same word box for several letters.
            // Split only those runs, retaining actual character boxes elsewhere.
            var i = 0
            while i < boxes.count {
                let box = boxes[i].1
                var end = i+1
                while end < boxes.count && boxes[end].1 == box { end += 1 }
                let width = box.width / CGFloat(end-i)
                for j in i..<end {
                    let x = box.minX + CGFloat(j-i)*width
                    glyphs.append([boxes[j].0,x,1-box.maxY,width,box.height,line])
                }
                i = end
            }
        }
        return glyphs
    }
}

/// Only accept bitmap data from a registered workbench. There is no bridge
/// operation for reading a path, a screenshot or a native photo.
@MainActor
final class ImageTextHandler: NSObject, WKScriptMessageHandlerWithReply {
    let allowed: (WKScriptMessage) -> Bool
    init(allowed:@escaping (WKScriptMessage) -> Bool) { self.allowed = allowed }
    func userContentController(_ controller:WKUserContentController,didReceive message:WKScriptMessage,
                               replyHandler:@escaping (Any?,String?) -> Void) {
        guard message.frameInfo.isMainFrame, allowed(message), let encoded = message.body as? String else {
            replyHandler(nil,"无法读取图片"); return
        }
        ImageOCR.readJPEG(encoded,reply:replyHandler)
    }
}

/// Use the bundled, local gesture math in a private JavaScriptCore context.
/// Never pass glasses pixels or recognized text to a web page.
@MainActor
final class PhotoTextMatcher {
    private let context = JSContext()
    private let match: JSValue?
    init(script:String?) { match = context?.evaluateScript(script ?? "") }

    func selection(_ glyphs:ImageOCR.Glyphs, points:[CGPoint], image:CGRect, visible:CGRect, covers:[CGRect]) -> [String:Any]? {
        let path = points.map { [$0.x-image.minX,image.maxY-$0.y] }
        func box(_ r:CGRect) -> [CGFloat] { [r.minX-image.minX,image.maxY-r.maxY,r.maxX-image.minX,image.maxY-r.minY] }
        let masks = covers.filter { $0.intersects(visible) }.map(box)
        return match?.call(withArguments:[glyphs,path,image.width,image.height,box(visible),masks])?.toDictionary() as? [String:Any]
    }
}
