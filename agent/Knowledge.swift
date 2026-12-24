import AppKit
import PDFKit
import CoreText
import NaturalLanguage

// Data enters over stdin or an explicit path supplied by the host, never a model argument.
func emit(_ value:Any) throws {
    let data = try JSONSerialization.data(withJSONObject:value,options:[.withoutEscapingSlashes])
    FileHandle.standardOutput.write(data)
}
func fail(_ message:String) -> Never {
    FileHandle.standardError.write(Data(message.utf8))
    exit(1)
}

func embeddings() throws {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    let texts = try JSONDecoder().decode([String].self,from:input)
    let zh = NLEmbedding.wordEmbedding(for:.simplifiedChinese)
    let zhSentence = NLEmbedding.sentenceEmbedding(for:.simplifiedChinese)
    let en = NLEmbedding.sentenceEmbedding(for:.english)
    let tokenizer = NLTokenizer(unit:.word)
    tokenizer.setLanguage(.simplifiedChinese)
    let stop:Set<String> = ["如何","什么","哪些","怎么","需要","可以","一个","帮我","请问","关于","我的","这个","一下","之前","哪里","我们","是否","以及","这些","相关"]
    func pool(_ pieces:[String], _ model:NLEmbedding) -> [Float] {
        var sum = [Float](repeating:0,count:model.dimension)
        for piece in pieces {
            if let values = model.vector(for:piece) {
                for i in sum.indices { sum[i] += Float(values[i]) }
            }
        }
        let norm = sqrt(sum.reduce(Float(0)) { $0 + $1 * $1 })
        guard norm.isFinite && norm > 0 else { return [] }
        for i in sum.indices { sum[i] /= norm }
        return sum
    }
    func vector(_ text:String) -> [String:String] {
        let chinese = text.unicodeScalars.contains { (0x3400...0x9fff).contains($0.value) }
        guard let model = chinese ? zhSentence : en else { return [:] }
        var pieces = [String]()
        var tail = text[...]
        while !tail.isEmpty {
            pieces.append(String(tail.prefix(140)))
            tail = tail.dropFirst(140)
        }
        var values = pool(pieces,model)
        var code = (chinese ? "zh" : "en")+"-\(model.revision)"
        if chinese,let zh {
            // Word vectors discriminate topics better than raw zh sentence cosine.
            tokenizer.string = text
            var words = [String]()
            tokenizer.enumerateTokens(in:text.startIndex..<text.endIndex) { range,_ in
                let word = String(text[range])
                if word.count > 1 && !stop.contains(word) { words.append(word) }
                return true
            }
            let topics = pool(words,zh)
            if !topics.isEmpty {
                values = topics.map { $0 * sqrt(Float(0.91)) } + values.map { $0 * 0.3 }
                code += "-words-\(zh.revision)"
            }
        }
        if values.isEmpty { return [:] }
        return ["model":code,"data":values.withUnsafeBytes { Data($0).base64EncodedString() }]
    }
    try emit(texts.map(vector))
}

func bitmap(_ page:PDFPage, longSide:CGFloat) -> NSBitmapImageRep? {
    let size = page.bounds(for:.cropBox).size
    let longest = max(size.width,size.height)
    guard longest.isFinite, min(size.width,size.height)>0 else { return nil }
    let scale = longSide/longest
    let image = page.thumbnail(of:NSSize(width:size.width*scale,height:size.height*scale),for:.cropBox)
    guard let cg = image.cgImage(forProposedRect:nil,context:nil,hints:nil) else { return nil }
    return NSBitmapImageRep(cgImage:cg)
}

func visible(_ page:PDFPage) -> Bool {
    guard let rep = bitmap(page,longSide:160) else { return true }
    for y in 0..<rep.pixelsHigh {
        for x in 0..<rep.pixelsWide {
            if let c = rep.colorAt(x:x,y:y)?.usingColorSpace(.deviceRGB),
               c.alphaComponent > 0.1, min(c.redComponent,c.greenComponent,c.blueComponent) < 0.90 { return true }
        }
    }
    return false
}

func hasLargeImage(_ page:PDFPage) -> Bool {
    var resources:CGPDFDictionaryRef?
    var objects:CGPDFDictionaryRef?
    guard let dict = page.pageRef?.dictionary,
          CGPDFDictionaryGetDictionary(dict,"Resources",&resources),let resources,
          CGPDFDictionaryGetDictionary(resources,"XObject",&objects),let objects else { return false }
    var found = false
    CGPDFDictionaryApplyBlock(objects,{ _,object,_ in
        var stream:CGPDFStreamRef?
        var height:CGPDFInteger = 0
        if CGPDFObjectGetValue(object,.stream,&stream),let stream,let info = CGPDFStreamGetDictionary(stream),
           CGPDFDictionaryGetInteger(info,"Height",&height),height >= 400 { found = true }
        return !found
    },nil)
    return found
}

// PDF export uses system font fallback and Core Text pagination, preserving TeX.
func exportText() throws {
    let input = try JSONDecoder().decode([String:String].self,from:FileHandle.standardInput.readDataToEndOfFile())
    let title = input["title"] ?? "worktablet"
    let body = input["text"] ?? ""
    let content = NSMutableAttributedString(string:title+"\n\n",attributes:[
        .font:NSFont.systemFont(ofSize:22,weight:.semibold),.foregroundColor:NSColor(red:0.03,green:0.35,blue:0.29,alpha:1)])
    let style = NSMutableParagraphStyle()
    style.lineSpacing = 4
    style.paragraphSpacing = 4
    content.append(NSAttributedString(string:body,attributes:[.font:NSFont.systemFont(ofSize:12.5),.paragraphStyle:style]))
    let layout = CTFramesetterCreateWithAttributedString(content)
    let data = NSMutableData()
    var bounds = CGRect(x:0,y:0,width:595,height:842)
    guard let sink = CGDataConsumer(data:data as CFMutableData),
          let pdf = CGContext(consumer:sink,mediaBox:&bounds,nil) else { fail("PDF 无法创建") }
    let path = CGPath(rect:CGRect(x:48,y:63,width:499,height:725),transform:nil)
    var index=0,number=0
    while index<content.length {
        autoreleasepool {
            number += 1
            pdf.beginPDFPage(nil)
            pdf.textMatrix = .identity
            let frame = CTFramesetterCreateFrame(layout,CFRange(location:index,length:0),path,nil)
            let range = CTFrameGetVisibleStringRange(frame)
            guard range.length>0 else { fail("PDF 无法分页") }
            CTFrameDraw(frame,pdf)
            let footer = NSAttributedString(string:"worktablet    /    \(number)",attributes:[.font:NSFont.systemFont(ofSize:10),.foregroundColor:NSColor.darkGray])
            pdf.textPosition=CGPoint(x:48,y:33)
            CTLineDraw(CTLineCreateWithAttributedString(footer),pdf)
            pdf.endPDFPage()
            index += range.length
        }
    }
    pdf.closePDF()
    guard PDFDocument(data:data as Data)?.pageCount==number else { fail("PDF 页数校验失败") }
    FileHandle.standardOutput.write(data as Data)
}

func run() throws {
    let args = CommandLine.arguments
    if args.count == 2 && args[1] == "export" { try exportText(); return }
    if args.count == 2 && args[1] == "embed" { try embeddings(); return }
    guard args.count >= 3, let doc = PDFDocument(url:URL(fileURLWithPath:args[2])) else { fail("无法打开 PDF") }
    guard !doc.isLocked && doc.allowsCopying else { fail("PDF 已加密或不允许复制") }
    guard doc.pageCount > 0 else { fail("PDF 没有页面") }
    if args[1] == "render", args.count == 4, let n = Int(args[3]), (1...doc.pageCount).contains(n),
       let page = doc.page(at:n-1), let rep = bitmap(page,longSide:2000),
       let jpeg = rep.representation(using:.jpeg,properties:[.compressionFactor:0.9]) {
        FileHandle.standardOutput.write(jpeg)
        return
    }
    guard args[1] == "pages" else { fail("PDF 页面渲染失败") }
    var pages = [[String:Any]]()
    for i in 0..<doc.pageCount {
        autoreleasepool {
            guard let page = doc.page(at:i) else { fail("PDF 第 \(i+1) 页损坏") }
            let text = (page.string ?? "").replacingOccurrences(of:"\0",with:"").trimmingCharacters(in:.whitespacesAndNewlines)
            let broken = text.filter { $0 == "\u{fffd}" }.count > max(2,text.count/10)
            let scan = text.isEmpty ? visible(page) : broken || (text.count < 100 && hasLargeImage(page))
            pages.append(["page":i+1,"text":text,"scan":scan])
        }
    }
    try emit(pages)
}
do { try run() } catch { fail("本地文本处理失败") }
