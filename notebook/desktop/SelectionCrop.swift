import AppKit
import WebKit

/// All coordinates stay in AppKit screen points until the final image draw.
/// A crop never reads desktop pixels or pixels from other applications.
struct SelectionCrop {
    let bounds: CGRect
    let path: [CGPoint]
    let boxing: Bool
    let underline: Bool
    private static let bandHeight:CGFloat = 72
    private let start: CGPoint
    private let end: CGPoint

    init?(_ points:[CGPoint], boxing:Bool) {
        guard let first = points.first, let last = points.last, points.count >= 2 else { return nil }
        self.boxing = boxing
        start = first
        end = last
        var length:CGFloat = 0, area:CGFloat = 0
        var previous = first
        for p in points {
            length += hypot(p.x-previous.x,p.y-previous.y)
            area += (previous.x-first.x)*(p.y-first.y) - (previous.y-first.y)*(p.x-first.x)
            previous = p
        }
        let distance = hypot(last.x-first.x,last.y-first.y)
        guard boxing || length >= 7 else { return nil }
        underline = !boxing && !(distance < length*0.28 && abs(area) > 120)
        if underline {
            // A horizontal or sloping line selects the narrow band just above it.
            guard abs(last.x-first.x) >= 6 else { return nil }
            path = points.map { CGPoint(x:$0.x,y:$0.y+Self.bandHeight) } +
                   points.reversed().map { CGPoint(x:$0.x,y:$0.y-5) }
        } else { path = points }
        bounds = path.reduce(CGRect.null) { $0.union(CGRect(origin:$1,size:.zero)) }
        guard bounds.width >= 2, bounds.height >= 2 else { return nil }
    }

    /// Subtract foreground windows before taking a snapshot. Retain the exact
    /// visible pieces for masking holes within a window's bounding rectangle.
    func visible(in frame:CGRect, covers:[CGRect]) -> [CGRect] {
        var pieces = [bounds.intersection(frame)].filter { !$0.isEmpty }
        for cover in covers {
            pieces = pieces.flatMap { (r:CGRect) -> [CGRect] in
                let c = r.intersection(cover)
                if c.isEmpty { return [r] }
                return [
                    CGRect(x:r.minX,y:r.minY,width:r.width,height:c.minY-r.minY),
                    CGRect(x:r.minX,y:c.maxY,width:r.width,height:r.maxY-c.maxY),
                    CGRect(x:r.minX,y:c.minY,width:c.minX-r.minX,height:c.height),
                    CGRect(x:c.maxX,y:c.minY,width:r.maxX-c.maxX,height:c.height)
                ].filter { !$0.isEmpty }
            }
        }
        return pieces
    }

    func order(_ pieces:[CGRect]) -> CGFloat {
        pieces.map { r in
            let dx = min(r.maxX,max(r.minX,start.x))-start.x
            let dy = min(r.maxY,max(r.minY,start.y))-start.y
            return underline ? dx*(end.x-start.x) + dy*(end.y-start.y) : dx*dx + dy*dy
        }.min() ?? 0
    }

    /// White pixels replace everything outside the lasso or behind a window.
    /// Padding makes short selections legible to the vision model without
    /// exposing any extra image content.
    func render(_ image:CGImage, in frame:CGRect, pieces:[CGRect]) throws -> Data? {
        let box = pieces.reduce(CGRect.null) { $0.union($1) }
        guard box.width >= 1, box.height >= 1 else { return nil }
        let scale = min(2400/max(box.width,box.height), max(2,min(4,CGFloat(image.width)/frame.width)))
        // A box can be inserted verbatim into a Note. Only lasso/underline
        // recognition needs an extra white margin around the captured area.
        let w = boxing ? Int(ceil(box.width*scale)) : max(80,Int(ceil(box.width*scale))+24)
        let h = boxing ? Int(ceil(box.height*scale)) : max(80,Int(ceil(box.height*scale))+24)
        guard let ctx = CGContext(data:nil,width:w,height:h,bitsPerComponent:8,bytesPerRow:w*4,
                                  space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue)
        else { throw SelectionError("选区太大，请缩小范围") }
        ctx.setFillColor(gray:1,alpha:1)
        ctx.fill(CGRect(x:0,y:0,width:w,height:h))
        ctx.translateBy(x:CGFloat(w)/2,y:CGFloat(h)/2)
        ctx.scaleBy(x:scale,y:scale)
        ctx.translateBy(x:-box.midX,y:-box.midY)
        ctx.clip(to:pieces)
        ctx.addLines(between:path)
        ctx.closePath()
        ctx.clip(using:.evenOdd)
        guard !ctx.boundingBoxOfClipPath.isEmpty else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(image,in:frame)
        if underline {
            ctx.setStrokeColor(red:0,green:0.55,blue:0.44,alpha:1)
            ctx.setLineWidth(1.4)
            ctx.addLines(between:path.prefix(path.count/2).map { CGPoint(x:$0.x,y:$0.y-Self.bandHeight-1) })
            ctx.strokePath()
        }
        guard let bitmap = ctx.makeImage(),
              let png = NSBitmapImageRep(cgImage:bitmap).representation(using:.png,properties:[:]),
              png.count <= 10 * 1024 * 1024 else { throw SelectionError("图片过大，请缩小选区") }
        return png
    }
}

struct SelectionImage {
    let source:String
    let order:CGFloat
    let png:Data
    let underline:Bool
    let picture:Bool
}

extension SelectionCrop {
    func capture(_ image:CGImage, frame:CGRect, pieces:[CGRect], source:String, picture:Bool = true) async throws -> SelectionImage? {
        try Task.checkCancellation()
        guard let png = try render(image,in:frame,pieces:pieces) else { return nil }
        return SelectionImage(source:String(source.prefix(160)),order:order(pieces),png:png,underline:underline,picture:picture)
    }

    @MainActor
    func capture(_ view:WorkbenchWebView, frame:CGRect, covers:[CGRect]) async throws -> SelectionImage? {
        let region = ["left":bounds.minX-frame.minX,"right":bounds.maxX-frame.minX,
                      "top":frame.maxY-bounds.maxY,"bottom":frame.maxY-bounds.minY]
        let reply:Any? = try await withCheckedThrowingContinuation { continuation in
            view.callAsyncJavaScript("return window.zhixuTextGesture?.selectionLayout(region)",
                                     arguments:["region":region],in:nil,in:.page) { continuation.resume(with:$0) }
        }
        guard let info = reply as? [String:Any], let rects = info["rects"] as? [[Double]],
              let source = info["source"] as? String else { return nil }
        var pieces:[CGRect] = []
        for v in rects where v.count == 4 && v.allSatisfy({ $0.isFinite }) && v[2]>v[0] && v[3]>v[1] {
            let rect = CGRect(x:frame.minX+v[0],y:frame.maxY-v[3],width:v[2]-v[0],height:v[3]-v[1])
            pieces += visible(in:rect.intersection(frame),covers:covers)
        }
        let box = pieces.reduce(CGRect.null) { $0.union($1) }
        guard box.width >= 1, box.height >= 1 else { return nil }
        try Task.checkCancellation()
        let config = WKSnapshotConfiguration()
        config.rect = CGRect(x:box.minX-frame.minX,y:frame.maxY-box.maxY,width:box.width,height:box.height)
        config.afterScreenUpdates = false
        let snapshot = try await view.takeSnapshot(configuration:config)
        guard let image = snapshot.cgImage(forProposedRect:nil,context:nil,hints:nil)
        else { throw SelectionError("无法读取文档选区") }
        return try await capture(image,frame:box,pieces:pieces,source:source,picture:info["picture"] as? Bool == true)
    }
}
