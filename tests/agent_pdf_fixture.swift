import AppKit
import PDFKit

// Generate searchable pages and one deliberately rasterized fraction.
let out = URL(fileURLWithPath:CommandLine.arguments[1])
let bounds = NSRect(x:0,y:0,width:540,height:540)
func draw(_ content:String) {
    NSColor.white.setFill()
    bounds.fill()
    (content as NSString).draw(in:bounds.insetBy(dx:36,dy:70),withAttributes:[
        .foregroundColor:NSColor.black, .font:NSFont.systemFont(ofSize:22)])
}
var box = bounds
let pdf = CGContext(out as CFURL,mediaBox:&box,nil)!
for line in ["第 1 章  海洋生态\n\n蓝鲸在海洋中以磷虾为食。", "","", "第 3 章  汽车保养\n\n发动机冷却系统需要定期检查散热器。\n核对码 87236"] {
    pdf.beginPDFPage(nil)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext:pdf,flipped:false)
    draw(line)
    NSGraphicsContext.restoreGraphicsState()
    pdf.endPDFPage()
}
pdf.closePDF()
let image = NSImage(size:bounds.size)
image.lockFocus()
draw("")
for (str,x,y) in [("x² + 1",205,287),("y",258,210)] {
    (str as NSString).draw(at:NSPoint(x:x,y:y),withAttributes:[.font:NSFont(name:"Times-Italic",size:54)!, .foregroundColor:NSColor.black])
}
NSColor.black.setFill()
NSRect(x:191,y:283,width:160,height:3).fill()
image.unlockFocus()
let doc = PDFDocument(url:out)!
doc.removePage(at:1)
doc.insert(PDFPage(image:image)!,at:1)
let data = doc.dataRepresentation()!
try data.write(to:out,options:.atomic)
