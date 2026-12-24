import AppKit
import WebKit

@main @MainActor
final class GestureTest: NSObject, WKScriptMessageHandler {
    var result = ""
    var bar: RecordingBar!
    var questions: QuestionSession!
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if let step = message.body as? String { print(step); return }
        if let body = message.body as? [String:Any], let action = body["action"] as? String,
           action.hasPrefix("qa"), let view = message.webView {
            questions.receive(action,body,from:view)
            return
        }
        guard let body = message.body as? [String:Any], body["action"] as? String == "textGesture",
              let text = body["text"] as? String, let notice = body["notice"] as? Bool else { return }
        result = text
        if text.isEmpty { bar.clearGesture() } else { bar.showGesture(text,notice:notice) }
    }
    static func main() {
        setbuf(stdout, nil)
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        DispatchQueue.main.asyncAfter(deadline:.now()+65) { print("WebKit timeout"); exit(1) }
        Task { @MainActor in
            do { try await GestureTest().run(); exit(0) }
            catch { print("Gesture test error",error); exit(1) }
        }
        NSApp.run()
    }
    func run() async throws {
        let folder = URL(fileURLWithPath:FileManager.default.currentDirectoryPath).appendingPathComponent("notebook")
        let script = try String(contentsOf:folder.appendingPathComponent("desktop/TextGesture.js"),encoding:.utf8)
        let clipboard = NSPasteboard.withUniqueName()
        defer { clipboard.releaseGlobally() }
        // Exercise the real crop and transport boundary without using a live
        // account by default. All windows use generated fixtures and private storage.
        var crops:[(width:Int,height:Int,underline:Bool,box:Bool)] = []
        var boxReply = SelectionText(text:"照片片段")
        var liveLine = ProcessInfo.processInfo.environment["ZHIXU_TEST_DOUBAO"] == "1"
        var liveBox = liveLine
        questions = QuestionSession(clipboard:clipboard) { png, underline, mode in
            let boxing = mode != nil
            guard let bitmap = NSBitmapImageRep(data:png), let bytes = bitmap.bitmapData,
                  bitmap.pixelsWide >= (boxing ? 5 : 80), bitmap.pixelsHigh >= (boxing ? 5 : 80) else { fatalError("invalid crop") }
            var dark = 0
            for y in stride(from:0,to:bitmap.pixelsHigh,by:2) {
                for x in stride(from:0,to:bitmap.pixelsWide,by:2) {
                    let offset = y*bitmap.bytesPerRow + x*bitmap.samplesPerPixel
                    if bytes[offset] < 130 && bytes[offset+1] < 130 && bytes[offset+2] < 130 { dark += 1 }
                    if bytes[offset] > 240 && bytes[offset+1] < 20 && bytes[offset+2] < 20 { fatalError("occluded red pixels submitted") }
                }
            }
            print("Crop",bitmap.pixelsWide,bitmap.pixelsHigh,underline,boxing,"dark",dark)
            guard dark > 4 else { throw SelectionError("empty crop") }
            crops.append((bitmap.pixelsWide,bitmap.pixelsHigh,underline,boxing))
            if (liveLine && underline) || (liveBox && boxing) {
                if boxing { liveBox = false } else { liveLine = false }
                let actual = try await DoubaoSelection.recognize(png,underline:underline,boxing:boxing,classifyImages:mode == .automatic)
                print("Live selection",actual.text)
                guard actual.text == (boxing ? "文字" : "文字定位") else { throw SelectionError("unexpected live result") }
                if boxing { return actual }
            }
            if boxing { return boxReply }
            return SelectionText(text:underline ? "划线片段" : "圈选片段")
        }
        let latex = #"$$\frac{x^2}{y}$$"#
        let payload = try JSONSerialization.data(withJSONObject:["status":"completed","output":[
            ["type":"message","role":"assistant","content":[["type":"output_text","text":#"{"text":"$$\\frac{x^2}{y}$$"}"#]]]
        ]])
        let parsed = try DoubaoSelection.parse(payload,status:200)
        precondition(parsed.text == latex)
        let noteDrop = try NoteDrop.script(in:folder.appendingPathComponent("desktop"))
        let fixture = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at:fixture,withIntermediateDirectories:true)
        defer { try? FileManager.default.removeItem(at:fixture) }
        let owner = NSWindow(contentRect:NSRect(x:0,y:0,width:920,height:720),styleMask:.titled,backing:.buffered,defer:false)
        bar = RecordingBar(root:fixture,owner:owner)
        let scroll = bar.strip.subviews.first { $0 is NSScrollView } as! NSScrollView
        let bubble = scroll.documentView as! NSTextView
        var main: WorkbenchWebView?
        let child = NSPanel(contentRect:owner.contentView!.bounds,styleMask:.titled,backing:.buffered,defer:false)
        for floating in [false,true] {
            let window = floating ? child : owner
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            config.userContentController.add(self,name:"zhixuWindow")
            config.userContentController.addUserScript(WKUserScript(source:noteDrop,injectionTime:.atDocumentEnd,forMainFrameOnly:true))
            config.userContentController.addUserScript(WKUserScript(source:script,injectionTime:.atDocumentEnd,forMainFrameOnly:true))
            let view = WorkbenchWebView(frame:window.contentView!.bounds,configuration:config)
            if !floating { main = view }
            window.contentView = view
            window.alphaValue = 0.1
            window.center()
            window.makeKeyAndOrderFront(nil)
            window.makeFirstResponder(view)
            NSApp.activate(ignoringOtherApps:true)
            var url = URL(string:CommandLine.arguments[1])!
            if floating { url = url.appending(queryItems:[URLQueryItem(name:"floating",value:"editor")]) }
            view.load(URLRequest(url:url))
            print("Loading",url)
            func js(_ source:String) async throws -> Any? {
                try await withCheckedThrowingContinuation { continuation in
                    view.callAsyncJavaScript(source,arguments:[:],in:nil,in:.page) { result in
                        continuation.resume(with:result)
                    }
                }
            }
            func check(_ ok:Bool, _ message:String) throws {
                if !ok { throw NSError(domain:message,code:1) }
            }
            for _ in 0..<160 {
                if !view.isLoading, try await js("return !!window.zhixuTextGesture") as? Bool == true { break }
                try await Task.sleep(for:.milliseconds(50))
            }
            try await Task.sleep(for:.milliseconds(300))
            print(floating ? "File window" : "Main window",try await js("return [location.search,!!window.zhixuTextGesture,!!window.zhixuZoomFile]") ?? "-")
            try check(try await js("return !!window.zhixuZoomFile") as? Bool == floating,"window type")
            _ = try await js("""
                const editor = document.getElementById('editor');
                editor.hidden = false;
                editor.innerHTML = '<p>这一句测试<strong>文字定位</strong>是否正确</p><p>下一行不要被选中</p>';
                window.original = editor.innerHTML;
                if (window.zhixuZoomFile) window.zhixuZoomFile(1);
                window.drawTest = (type,box,armed=false) => {
                  const {left,right,top,bottom} = box;
                  const cx=(left+right)/2, cy=(bottom+top)/2;
                  const target = document.elementFromPoint(cx,cy);
                  if(armed) window.zhixuTextGesture.arm();
                  const pts = type==='loop' ? Array.from({length:50},(_,i)=>{
                    const theta = i*2*Math.PI/51;
                    return [cx+((right-left)/2+2)*Math.cos(theta),cy+((bottom-top)/2+4)*Math.sin(theta)]
                  }) : [[right,bottom],[cx,bottom+1],[left,bottom]];
                  pts.forEach(([clientX,clientY],i)=>target.dispatchEvent(new PointerEvent(
                    !i?'pointerdown':i===pts.length-1?'pointerup':'pointermove',
                    {bubbles:true,cancelable:true,pointerId:7,clientX,clientY,altKey:!armed && type!=='plain'})));
                  return target.tagName;
                };
                """)
            try await Task.sleep(for:.milliseconds(300))
            func expect(_ source:String,_ expected:String) async throws {
                result = ""
                let target = try await js(source)
                for _ in 0..<400 {
                    if !result.isEmpty { break }
                    try await Task.sleep(for:.milliseconds(20))
                }
                print(target ?? "-",result)
                try check(result == expected && bubble.string == expected,"expected " + expected + ", got " + result)
                try check(try await js("return !document.querySelector('#zhixu-text-gesture')") as? Bool == true,"one-shot lookup left an overlay")
            }
            let rect = "document.querySelector('#editor strong').getBoundingClientRect()"
            // Exercise real WebKit pointer capture as well as the deterministic JS paths below.
            let coords = try await js("await document.fonts.ready; const b="+rect+"; return [b.left,b.right,b.bottom]") as! [Double]
            result = ""
            for (i,kind) in [NSEvent.EventType.leftMouseDown,.leftMouseDragged,.leftMouseUp].enumerated() {
                let pt = NSPoint(x:coords[0]+(coords[1]-coords[0])*Double(i)/2, y:coords[2])
                let event = NSEvent.mouseEvent(with:kind, location:view.convert(pt,to:nil), modifierFlags:.option,
                    timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:window.windowNumber,
                    context:nil,eventNumber:i+1,clickCount:1,pressure:1)!
                NSApp.sendEvent(event)
            }
            for _ in 0..<50 {
                if !result.isEmpty { break }
                try await Task.sleep(for:.milliseconds(20))
            }
            print("Option + drag",result)
            try check(result == "文字定位","native drag did not match")
            try await expect("return drawTest('loop',"+rect+")","文字定位")
            try await expect("return drawTest('line',"+rect+",true)","文字定位")
            try check(try await js("return document.querySelector('#editor').innerHTML === original") as? Bool == true,"mutated Note")
            _ = try await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
            try await Task.sleep(for:.milliseconds(80))
            try check(result.isEmpty,"escape failed")
            try check(try await js("drawTest('plain',"+rect+");return !document.querySelector('#zhixu-text-gesture')") as? Bool == true,"ordinary drag intercepted")
            // Normal dragging pans a magnified floating document. Bring the whole test line back into view.
            _ = try await js("""
                document.querySelector('#workspace-content').scrollTo(0,0);
                const title=document.querySelector('#linked-title');
                title.hidden=false;
                title.style.webkitUserSelect='none';
                title.textContent='书架标题';
                window.glyphBox=(selector,start=0,end=null)=>{
                  const text=document.querySelector(selector).firstChild, range=document.createRange();
                  range.setStart(text,start);range.setEnd(text,end??text.length);
                  return range.getBoundingClientRect();
                };
                """)
            try await Task.sleep(for:.milliseconds(150))
            try await expect("return drawTest('loop',glyphBox('#linked-title',2))","标题")
            try await expect("return drawTest('line',glyphBox('#linked-title'),true)","书架标题")
            try await expect("""
                const a=glyphBox('#linked-title'),b=glyphBox('#editor p');
                const x=Math.min(a.left,b.left)-5,y=a.top-3,r=Math.max(a.right,b.right)+3;
                const pts=[[x,y],[r,y],[r,a.bottom+2],[b.right+2,b.top-2],[b.right+2,b.bottom+2],[x,b.bottom+2],[x,y]];
                const target=document.elementFromPoint(x,y);
                pts.forEach(([clientX,clientY],i)=>target.dispatchEvent(new PointerEvent(
                  !i?'pointerdown':i===pts.length-1?'pointerup':'pointermove',
                  {bubbles:true,cancelable:true,pointerId:8,clientX,clientY,altKey:true})));
                return 'heading + body';
                ""","书架标题\n这一句测试")
            _ = try await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
            try await Task.sleep(for:.milliseconds(100))
            let toggle = "document.querySelector('#qa-toggle').click()"
            let pressed = "document.querySelector('#qa-toggle').getAttribute('aria-pressed')==='true'"
            try check(try await js("""
                const button=document.querySelector('#qa-toggle');
                const r=button.getBoundingClientRect();
                window.idleButton=[r.x,r.y,r.width,r.height];
                window.idleColor=getComputedStyle(button).backgroundColor;
                return r.width>0 && button.getAttribute('aria-pressed')==='false' && !!button.querySelector('svg');
                """) as? Bool == true,"start button hidden")
            if ProcessInfo.processInfo.environment["GESTURE_PREVIEW"] != nil {
                let capture = WKSnapshotConfiguration()
                capture.rect = NSRect(x:0,y:0,width:920,height:72)
                let img = try await view.takeSnapshot(configuration:capture)
                try NSBitmapImageRep(data:img.tiffRepresentation!)!.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:"build/qa-idle-\(floating).png"))
            }
            _ = try await js(toggle)
            try await Task.sleep(for:.milliseconds(360))
            if !NSApp.isActive {
                NSApp.activate(ignoringOtherApps:true)
                try await Task.sleep(for:.milliseconds(350))
            }
            try check(try await js("return "+pressed) as? Bool == true,"button activation")
            try check(view.isQuestionActive && view.acceptsFirstMouse(for:nil),"cannot draw on first click")
            try check(try await js("""
                const button=document.querySelector('#qa-toggle');
                const expected=window.zhixuZoomFile ? 'restore-detached-file' : 'float-current-file';
                const r=button.getBoundingClientRect();
                return button.nextElementSibling.id===expected && r.width>0 && r.x>=0 && r.right<=innerWidth &&
                    !button.textContent.trim() && document.querySelectorAll('button[id^=qa-]').length===1 &&
                    [r.x,r.y,r.width,r.height].every((n,i)=>n===idleButton[i]) &&
                    getComputedStyle(button).backgroundColor!==idleColor;
                """) as? Bool == true,"single button fixed placement and illumination")
            if floating, let main {
                let shared = try await main.evaluateJavaScript(pressed) as? Bool
                try check(shared == true,"shared session")
            }
            func drag(_ points:[CGPoint], in source:NSWindow, flags:NSEvent.ModifierFlags = []) {
                // This standalone harness has no application delegate to resume
                // the canvas when another app takes focus during an API call.
                if view.isQuestionActive && questions.ink.panels.isEmpty { questions.resume() }
                for (i,point) in points.enumerated() {
                    let kind:NSEvent.EventType = i==0 ? .leftMouseDown : (i==points.count-1 ? .leftMouseUp : .leftMouseDragged)
                    let event = NSEvent.mouseEvent(with:kind, location:source.convertPoint(fromScreen:point),
                        modifierFlags:flags,timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:source.windowNumber,
                        context:nil,eventNumber:i+1,clickCount:1,pressure:1)!
                    NSApp.sendEvent(event)
                }
            }
            func screenRect(_ expr:String) async throws -> CGRect {
                let pos = try await js("const r="+expr+";return [r.left,r.top,r.right,r.bottom]") as! [Double]
                return CGRect(x:view.screenBounds.minX+pos[0],y:view.screenBounds.maxY-pos[3],
                              width:pos[2]-pos[0],height:pos[3]-pos[1])
            }
            func underline(_ b:CGRect) {
                drag([CGPoint(x:b.minX,y:b.minY),CGPoint(x:b.midX,y:b.minY-1),CGPoint(x:b.maxX,y:b.minY)],in:window)
            }
            crops.removeAll()
            let titleBox = try await screenRect("glyphBox('#linked-title')")
            let titleCircle = (0...36).map { i -> CGPoint in
                let t = CGFloat(i)*CGFloat.pi/18
                return CGPoint(x:titleBox.midX+(titleBox.width/2+3)*cos(t),y:titleBox.midY+(titleBox.height/2+4)*sin(t))
            }
            drag(titleCircle,in:window)
            let first = try await screenRect(rect)
            underline(first)
            try check(questions.ink.count==2,"native mouse stream not captured")
            let diagonal = [CGPoint(x:first.minX,y:first.maxY),CGPoint(x:first.midX,y:first.midY),CGPoint(x:first.maxX,y:first.minY)]
            drag(diagonal,in:window)
            try check(questions.ink.lastPoints == diagonal,"diagonal pen snapped to another shape")
            _ = try await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace'}))")
            try await Task.sleep(for:.milliseconds(60))
            let second = try await screenRect("(()=>{const r=document.createRange();r.selectNodeContents(document.querySelector('#editor strong').parentElement.lastChild);return r.getBoundingClientRect()})()")
            var circle: [CGPoint] = []
            for i in 0...36 {
                let t = CGFloat(i)*CGFloat.pi/18
                circle.append(CGPoint(x:second.midX+(second.width/2+2)*cos(t),y:second.midY+(second.height/2+4)*sin(t)))
            }
            drag(circle,in:window)
            try await Task.sleep(for:.milliseconds(120))
            try check(questions.ink.count==3 && crops.isEmpty,"stroke undo or deferred submission failed")
            try check(try await js("""
                return !document.getElementById('zhixu-text-gesture')
                    && document.querySelector('#editor').innerHTML===original
                """) as? Bool == true,"unexpected document highlight or edit")
            if ProcessInfo.processInfo.environment["GESTURE_PREVIEW"] != nil {
                let capture = WKSnapshotConfiguration()
                capture.rect = NSRect(x:0,y:0,width:920,height:300)
                let snapshot = try await view.takeSnapshot(configuration:capture)
                let img = NSBitmapImageRep(data:snapshot.tiffRepresentation!)!
                try img.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:"build/qa-\(floating).png"))
            }
            _ = try await js(toggle)
            func answer() async throws -> String {
                for _ in 0..<1200 {
                    try check(questions.agentPanel == nil,"recognition opened a window")
                    if !view.isQuestionActive, let selection = questions.selection {
                        return selection.marks.map { $0.source + "\n" + $0.text }.joined(separator:"\n\n")
                    }
                    try await Task.sleep(for:.milliseconds(20))
                }
                throw NSError(domain:"No background selection",code:2)
            }
            let originalSelection = try await answer()
            try check(crops.count == 3 && crops.filter { $0.underline }.count == 1,"title, underline and circle crops")
            try check(originalSelection.components(separatedBy:"划线片段").count == 2 && originalSelection.hasSuffix("圈选片段") && originalSelection.components(separatedBy:"圈选片段").count == 3,"selection order and undo")
            questions.openAgent(in:window)
            guard let panel=questions.agentPanel else { throw NSError(domain:"No manual agent panel",code:2) }
            var output = ""
            for _ in 0..<100 {
                output = (try? await panel.transcript.evaluateJavaScript("document.body.innerText")) as? String ?? ""
                if output.contains("已附上圈选内容") { break }
                try await Task.sleep(for:.milliseconds(30))
            }
            try check(output.contains("已附上圈选内容"),"missing context indicator")
            try check(panel.selections.map { $0["text"]! } == ["圈选片段","划线片段","圈选片段"],"context not attached")
            try check(!output.contains("划线片段") && !output.contains("圈选片段"),"raw selection displayed")
            print("PASS silent selection and manual Agent context")
            panel.close()
            window.makeKeyAndOrderFront(nil)
            try check(questions.agentPanel == nil && questions.selection == nil,"closed context retained")
            try check(try await js("return !document.querySelector('#zhixu-text-gesture')") as? Bool == true,"session ink retained")
            _ = try await js(toggle)
            try await Task.sleep(for:.milliseconds(120))
            _ = try await js("drawTest('plain',"+rect+");window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
            try await Task.sleep(for:.milliseconds(120))
            try check(!view.isQuestionActive && questions.agentPanel == nil && questions.selection == nil,"cancel should not open a result")
            _ = try await js("""
                document.getElementById('linked-title').hidden=true;
                const el = document.getElementById('editor');
                el.contentEditable='true';
                el.innerHTML='<p>测试跨行</p><p>圈画取词</p>'+ '<p>其他内容</p>'.repeat(45);
                document.querySelector('#workspace-content').scrollTo(0,0);
                """)
            try await Task.sleep(for:.milliseconds(150))
            try await expect("""
                const el = document.getElementById('editor');
                const range = document.createRange();
                range.selectNodeContents(el.children[0]);
                const a = range.getBoundingClientRect();
                range.selectNodeContents(el.children[1]);
                const b = range.getBoundingClientRect();
                const x = a.left+2, y = a.top-3;
                const pts = [[x,y],[a.right+3,y],[a.right+3,b.bottom+3],[x,b.bottom+3],[x,y+4]];
                pts.forEach(([clientX,clientY],i)=>el.dispatchEvent(new PointerEvent(
                   !i?'pointerdown':i===4?'pointerup':'pointermove',
                   {bubbles:true,cancelable:true,pointerId:8,clientX,clientY,altKey:true})));
                return 'multiline';
                ""","测试跨行\n圈画取词")
            _ = try await js("window.scrollerForTest=window.zhixuZoomFile?document.querySelector('#workspace-content'):window;scrollerForTest.scrollTo(0,120)")
            try await Task.sleep(for:.milliseconds(200))
            try check(result.isEmpty,"scroll did not dismiss the old lookup")
            _ = try await js("scrollerForTest.scrollTo(0,0)")
            _ = try await js(#"""
                const step = message => window.webkit.messageHandlers.zhixuWindow.postMessage(message);
                step('Loading PDF.js');
                const pdf = await window.loadLocalPdf();
                step('Opening PDF');
                const ops = 'BT /F 20 Tf 40 210 Td (TEST WORD NEXT) Tj ET';
                const objects = ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
                  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 280] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>',
                  '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>','<< /Length '+ops.length+' >>\nstream\n'+ops+'\nendstream'];
                let src='%PDF-1.4\n', xref='xref\n0 6\n0000000000 65535 f \n';
                objects.forEach((o,i)=>{xref+=String(src.length).padStart(10,'0')+' 00000 n \n';src+=(i+1)+' 0 obj\n'+o+'\nendobj\n'});
                src+=xref+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+src.length+'\n%%EOF';
                document.querySelector('#editor').hidden=true;
                const files=document.querySelector('#file-view'); files.hidden=false;
                files.innerHTML='<section class="file-page"><header class="file-view-head"><div class="file-view-title"><h2>课件.pdf</h2><p>PDF · 1 KB</p></div></header><div class="file-preview-body"><div class="pdf-stack"><div data-pdf-page="1" class="pdf-sheet" style="aspect-ratio:1.5"><canvas width="420" height="280"></canvas></div></div></div></section>';
                const el=files.querySelector('.file-page');
                el.pdfTask=pdf.getDocument({data:new TextEncoder().encode(src),isEvalSupported:false});
                const page=await (await el.pdfTask.promise).getPage(1);
                step('Rendering PDF');
                const canvas=el.querySelector('canvas');
                // PDF.js print scheduling also works while the test window is occluded.
                await page.render({canvas,viewport:page.getViewport({scale:1}),intent:'print'}).promise;
                window.pdfBox=()=>{
                  const b=canvas.getBoundingClientRect(), s=b.width/420;
                  return {left:b.left+100*s,right:b.left+148*s,top:b.top+54*s,bottom:b.top+73*s};
                };
                """#)
            try await Task.sleep(for:.milliseconds(200))
            if floating {
                // Detached previews show the file name only in the draggable window chrome.
                try check(try await js("return !document.querySelector('.file-view-head').offsetHeight") as? Bool == true,"duplicate floating header")
            } else {
                try await expect("return drawTest('loop',glyphBox('.file-view-title h2'))","课件.pdf")
            }
            try await expect("return drawTest('line',pdfBox())","WORD")
            try await expect("return drawTest('loop',pdfBox())","WORD")
            bar.dismiss()
            _ = try await js(toggle)
            try await Task.sleep(for:.milliseconds(120))
            underline(try await screenRect("pdfBox()"))
            try check(questions.ink.count==1,"PDF stroke missing")
            _ = try await js(toggle)
            let pdfSelection = try await answer()
            try check(pdfSelection.contains("第 1 页") && pdfSelection.hasSuffix("划线片段"),"last PDF mark missing")
            // A known bitmap, independent of OCR results. Target only the middle two characters.
            let image = NSImage(size:NSSize(width:900,height:300))
            image.lockFocusFlipped(true)
            NSColor.white.setFill()
            NSRect(origin:.zero,size:image.size).fill()
            ("苹果文字识别测试\nHELLO WORLD 123" as NSString).draw(at:NSPoint(x:40,y:30),
                withAttributes:[.font:NSFont.systemFont(ofSize:76),.foregroundColor:NSColor.black])
            image.unlockFocus()
            let jpeg = NSBitmapImageRep(data:image.tiffRepresentation!)!.representation(using:.jpeg,properties:[.compressionFactor:0.95])!
            _ = try await js("""
                document.querySelector('.file-view-head').remove();
                const body = document.querySelector('.file-preview-body');
                body.innerHTML='<img class="image-preview" style="width:540px;height:220px;object-fit:contain">';
                const img = body.firstChild;
                img.src=URL.createObjectURL(await (await fetch('data:image/jpeg;base64,\(jpeg.base64EncodedString())')).blob());
                await img.decode();
                window.wordBox=(english=false)=>{
                    const b=img.getBoundingClientRect(),s=Math.min(b.width/900,b.height/300);
                    const left=b.left+(b.width-900*s)/2,top=b.top+(b.height-300*s)/2;
                    if(english) return {left:left+40*s,top:top+136*s,right:left+279*s,bottom:top+201*s};
                    return {left:left+190*s,top:top+42*s,right:left+334*s,bottom:top+117*s};
                };
                """)
            try await Task.sleep(for:.milliseconds(200))
            _ = try await js(toggle)
            try await Task.sleep(for:.milliseconds(120))
            let word = try await screenRect("wordBox()")
            underline(word)
            _ = try await js(toggle)
            try check(try await answer().hasSuffix("划线片段"),"workspace image underline")
            window.makeKeyAndOrderFront(nil)
            questions.onPhotoLookup = { [weak self] text,_ in self?.result = text }
            result = ""
            let beforeImages = crops.count
            _ = try await js("return drawTest('loop',wordBox())")
            try await Task.sleep(for:.milliseconds(120))
            try check(crops.count == beforeImages, "page synthesized a cloud lookup without a mouse gesture")
            let startImage = CGPoint(x:word.minX,y:word.minY)
            let endImage = CGPoint(x:word.maxX,y:word.minY)
            drag([startImage,CGPoint(x:word.midX,y:word.minY),endImage],in:window,flags:.option)
            for _ in 0..<100 {
                if !result.isEmpty { break }
                try await Task.sleep(for:.milliseconds(20))
            }
            try check(result=="划线片段" && crops.count == beforeImages+1,"image Option lookup")
            bar.dismiss()
            if !floating {
                let photo = PhotoPanel(image:NSImage(data:jpeg)!,frame:CGRect(x:word.minX-300,y:word.minY-80,width:300,height:180))
                questions.register(photo)
                owner.addChildWindow(photo,ordered:.above)
                photo.makeKeyAndOrderFront(nil)
                photo.card.layoutSubtreeIfNeeded()
                var frame = photo.frame
                frame.origin.y += word.minY - (photo.imageRect.maxY-photo.imageRect.height*117/300)
                photo.setFrame(frame,display:true)
                photo.card.question.performClick(nil)
                try await Task.sleep(for:.milliseconds(180))
                try check(view.isQuestionActive && photo.card.questioning,"photo did not start shared session")
                let start = CGPoint(x:photo.imageRect.minX+photo.imageRect.width*470/900,y:word.minY)
                drag([start,CGPoint(x:photo.frame.maxX,y:word.minY),CGPoint(x:word.maxX,y:word.minY)],in:photo)
                try check(questions.ink.count==1,"photo stroke not captured")
                _ = try await js(toggle)
                let combined = try await answer()
                try check(combined.contains("眼镜照片\n划线片段") && combined.components(separatedBy:"划线片段").count==3,"occluded photo to image seam")
                photo.card.restoreView(scale:1.6,focus:CGPoint(x:0.42,y:0.5))
                photo.card.layoutSubtreeIfNeeded()
                let box = photo.imageRect
                var loop:[CGPoint] = []
                for i in 0...48 {
                    let t = CGFloat(i)*CGFloat.pi/24
                    let x = box.minX+box.width*(262+80*cos(t))/900
                    let y = box.maxY-box.height*(79+46*sin(t))/300
                    loop.append(CGPoint(x:x,y:y))
                }
                _ = try await js(toggle)
                try await Task.sleep(for:.milliseconds(120))
                drag(loop,in:photo)
                photo.card.question.performClick(nil)
                try check(try await answer().hasSuffix("圈选片段"),"zoomed photo circle")
                try check(!photo.card.questioning && photo.card.focus.x == 0.42,"photo panned during stroke")
                questions.onPhotoLookup = { [weak self] text,_ in self?.result = text }
                result = ""
                drag(loop,in:photo,flags:.option)
                for _ in 0..<200 {
                    if !result.isEmpty { break }
                    try await Task.sleep(for:.milliseconds(25))
                }
                try check(result=="圈选片段","photo Option lookup")
                photo.card.boxButton.performClick(nil)
                try await Task.sleep(for:.milliseconds(120))
                try check(photo.card.boxing && !photo.card.questioning,"photo box activation")
                let a = CGPoint(x:box.minX+box.width*190/900,y:box.maxY-box.height*42/300)
                let b = CGPoint(x:box.minX+box.width*334/900,y:box.maxY-box.height*117/300)
                let expectedCopy = liveBox ? "文字" : boxReply.text
                let prior = crops.count
                drag([a,b],in:photo)
                try await Task.sleep(for:.milliseconds(220))
                try check(clipboard.data(forType:.png) != nil && crops.count == prior,"photo screenshot went to cloud")
                questions.ink.box?.reset()
                drag([a,b],in:photo,flags:.option)
                for _ in 0..<600 {
                    if clipboard.string(forType:.string)==expectedCopy { break }
                    try await Task.sleep(for:.milliseconds(25))
                }
                try check(clipboard.string(forType:.string)==expectedCopy && crops.last?.box == true,"photo box selection")
                photo.card.boxButton.performClick(nil)
                try check(questions.ink.box == nil,"photo box cancel")
                photo.retire()
                window.makeKeyAndOrderFront(nil)
            }
            if floating {
                window.setContentSize(NSSize(width:380,height:520))
                _ = try await js(toggle)
                try await Task.sleep(for:.milliseconds(200))
                try check(try await js("""
                    const buttons=[...document.querySelectorAll('.detached-window-header button')];
                    return innerWidth===380 && buttons.every(el=>{
                      const r=el.getBoundingClientRect();
                      return r.width>0 && r.left>=0 && r.right<=innerWidth;
                    })
                    """) as? Bool == true,"narrow layout")
                // Both real windows show text at the same height. The third phrase in the
                // main window is occluded and must not appear in either selection.
                guard let main else { throw NSError(domain:"no main view",code:2) }
                window.setFrameTopLeftPoint(NSPoint(x:owner.frame.minX,y:owner.frame.maxY))
                owner.addChildWindow(window,ordered:.above)
                let prepare = """
                    document.querySelector('#file-view').hidden=true;
                    const el=document.querySelector('#editor');el.hidden=false;
                    el.style.minHeight='420px';
                    el.innerHTML='<span style="position:fixed;top:240px;left:110px;font:20px sans-serif">浮窗可见</span>';
                    """
                _ = try await js(prepare)
                try await Task.sleep(for:.milliseconds(150))
                let front = try await screenRect("document.querySelector('#editor span').getBoundingClientRect()")
                let offset = main.screenBounds.maxY-front.midY-12
                _ = try await main.evaluateJavaScript("""
                    document.querySelector('#file-view').hidden=true;
                    document.querySelector('#editor').hidden=false;
                    document.querySelector('#editor').innerHTML='<span style="position:fixed;top:\(offset)px;left:285px;background:#f00;font:20px/24px sans-serif">底层遮挡</span><span style="position:fixed;top:\(offset)px;left:440px;font:20px/24px sans-serif">主窗可见</span>';
                    """)
                let a = CGPoint(x:front.minX-4,y:front.minY)
                let b = CGPoint(x:main.screenBounds.minX+535,y:front.minY)
                let edge = CGPoint(x:window.frame.maxX,y:front.minY)
                try check(a.x<edge.x && edge.x<b.x,"missing boundary")
                drag([a,edge,b],in:window)
                try check(questions.ink.lastPoints == [a,edge,b],"stroke clipped by window boundary")
                try await Task.sleep(for:.milliseconds(130))
                guard let panel=questions.ink.panels.first(where:{$0.frame.contains(edge)}),
                      let surface=panel.contentView else { throw NSError(domain:"missing screen canvas",code:3) }
                let local = panel.convertPoint(fromScreen:edge)
                let sample = NSRect(x:local.x-20,y:local.y-6,width:40,height:12)
                let bitmap = surface.bitmapImageRepForCachingDisplay(in:sample)!
                surface.cacheDisplay(in:sample,to:bitmap)
                let unbroken = (0..<bitmap.pixelsWide).allSatisfy { x in
                    (0..<bitmap.pixelsHigh).contains { y in
                        (bitmap.colorAt(x:x,y:y)?.alphaComponent ?? 0) > 0.5
                    }
                }
                try check(unbroken,"rendered ink missing at seam")
                _ = try await js(toggle)
                try await Task.sleep(for:.milliseconds(240))
                let passage = try await answer()
                print("Across window edge:",passage)
                try check(passage.components(separatedBy:"划线片段").count==3,"cross-window visibility")
                _ = try await js(toggle)
                try await Task.sleep(for:.milliseconds(120))
                drag([b,edge,a],in:owner)
                let mid = (a.x+b.x)/2
                let radius = (b.x-a.x)/2+20
                let cy = front.midY
                var loop: [CGPoint] = []
                for i in 0...72 {
                    let t = CGFloat(i)*CGFloat.pi/36
                    loop.append(CGPoint(x:mid+radius*cos(t),y:cy+46*sin(t)))
                }
                drag(loop,in:owner)
                try check(questions.ink.count==2,"reverse stroke or cross-file circle dropped")
                _ = try await js(toggle)
                try await Task.sleep(for:.milliseconds(240))
                let combined = try await answer()
                print("Reverse and circle:",combined)
                try check(combined.components(separatedBy:"划线片段").count==3 &&
                    combined.components(separatedBy:"圈选片段").count==3,
                    "reverse and circle visibility")
                _ = try await js(toggle)
                try await Task.sleep(for:.milliseconds(160))
                guard let pad = NSApp.windows.first(where:{ questions.ink.isPaper($0) && $0.frame.contains(a) }) else {
                    throw NSError(domain:"No drawing surface between windows",code:4)
                }
                let gap = CGPoint(x:window.frame.minX-12,y:a.y)
                drag([gap,a,edge,b],in:pad)
                try check(questions.ink.lastPoints == [gap,a,edge,b],"cannot start outside document")
                questions.suspend()
                try check(questions.ink.panels.isEmpty && !pad.isVisible,"inactive screen panel")
                questions.resume()
                try check(questions.ink.count==1 && !questions.ink.panels.isEmpty,"ink not restored")
                _ = try await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
                try await Task.sleep(for:.milliseconds(120))
                try check(questions.ink.panels.isEmpty && !NSApp.windows.contains(where: { questions.ink.isPaper($0) && $0.isVisible }),"drawing surfaces not released")
                // Box selection is a separate mode. Test an actual cross-window drag onto a Note.
                _ = try await js(#"""
                    const el=document.querySelector('#editor');
                    el.innerHTML='<pre style="position:fixed;left:34px;top:145px;margin:0;padding:4px;font:14px/26px monospace"></pre>';
                    el.firstChild.textContent="## 标题\n**重点** 与 $x^2$\n- 条目\n- 分数 $\\frac{1}{2}$";
                    document.querySelector('#box-toggle').click();
                    """#)
                try await Task.sleep(for:.milliseconds(160))
                let source = try await screenRect("document.querySelector('#editor pre').getBoundingClientRect()")
                let corners = [CGPoint(x:source.minX,y:source.minY),CGPoint(x:source.maxX,y:source.maxY)]
                let previousCount = crops.count
                drag(corners,in:window,flags:.shift)
                try await Task.sleep(for:.milliseconds(280))
                try check(crops.count == previousCount && clipboard.data(forType:.png) != nil,"Shift should bypass cloud for any box")
                questions.ink.box?.reset()
                clipboard.clearContents()
                boxReply = SelectionText(text:"",kind:"image")
                drag(corners,in:window)
                try await Task.sleep(for:.milliseconds(280))
                try check(crops.count == previousCount+1 && clipboard.data(forType:.png) != nil,"model-classified diagram should copy screenshot")
                questions.ink.box?.reset()
                boxReply = SelectionText(text:"## 标题\n**重点** 与 $x^2$\n- 条目\n- 分数 $\\frac{1}{2}$")
                let center = CGPoint(x:source.midX,y:source.midY)
                try check(try await js("return document.querySelector('#box-toggle').ariaPressed==='true' && !("+pressed+")") as? Bool == true,"box activation")
                drag([CGPoint(x:source.maxX,y:source.minY),center,CGPoint(x:source.minX,y:source.maxY)],in:window)
                try await Task.sleep(for:.milliseconds(240))
                let copied = clipboard.string(forType:.string) ?? ""
                print("Box copied",copied)
                try check(copied.contains("## 标题") && copied.contains("**重点**") && copied.contains(#"\frac{1}{2}"#),"box copy")
                let coords = try await main.evaluateJavaScript("""
                    const entry=document.querySelector('#editor');
                    entry.contentEditable='false';entry.setAttribute('aria-readonly','true');
                    entry.innerHTML='<p>保留原文</p><p><br></p>';
                    const r=entry.lastChild.getBoundingClientRect();
                    [r.right-12,r.top+r.height/2]
                    """) as! [Double]
                let destination = CGPoint(x:main.screenBounds.minX+coords[0],y:main.screenBounds.maxY-coords[1])
                try check(destination.x>window.frame.maxX,"drop point occluded")
                drag([center,edge,destination],in:window)
                try await Task.sleep(for:.milliseconds(200))
                let untouched = (try await main.evaluateJavaScript("document.querySelector('#editor').textContent==='保留原文'") as? Bool == true)
                try check(questions.ink.box != nil && untouched,"read-only target mutated")
                _ = try await main.evaluateJavaScript("document.querySelector('#document-mode').click()")
                try await Task.sleep(for:.milliseconds(120))
                try check(try await main.evaluateJavaScript("document.querySelector('#editor').isContentEditable") as? Bool == true,"could not edit Note")
                drag([center,edge,destination],in:window)
                try await Task.sleep(for:.milliseconds(750))
                let info = try await main.evaluateJavaScript("""
                    (()=>{
                      const el=document.querySelector('#editor');
                      return [el.innerHTML,[...el.querySelectorAll('span')].filter(s=>s.shadowRoot?.querySelector('math')).length,
                        !!el.querySelector('h2')&&!!el.querySelector('strong')&&el.querySelectorAll('li').length===2,
                        !!JSON.parse(localStorage.getItem('workglass-notes-v1')).notes.find(n=>n.html.includes('重点'))]
                    })()
                    """) as! [Any]
                print("Note drop",info)
                try check(questions.ink.box == nil && !view.isQuestionActive && questions.ink.panels.isEmpty,"box did not end")
                try check(info[1] as? Int == 2 && info[2] as? Bool == true && info[3] as? Bool == true && (info[0] as! String).contains("保留原文"),"rich Note insertion, math or save")
                _ = try await main.evaluateJavaScript("document.querySelector('#document-mode').click()")
                main.reload()
                try await Task.sleep(for:.milliseconds(1100))
                try check(try await main.evaluateJavaScript("[...document.querySelectorAll('#editor span')].filter(s=>s.shadowRoot?.querySelector('math')).length") as? Int == 2,"saved formulas did not rehydrate")
                _ = try await js("""
                    const el = document.querySelector('#editor');
                    el.innerHTML='<section style="position:fixed;left:34px;top:149px"><h3 style="margin:0">小标题</h3><p>一段<strong>加粗</strong>正文</p></section>';
                    document.querySelector('#box-toggle').click();
                    """)
                try await Task.sleep(for:.milliseconds(150))
                let rich = try await screenRect("document.querySelector('#editor section').getBoundingClientRect()")
                boxReply = SelectionText(text:"小标题\n一段加粗正文",markdown:"### 小标题\n一段**加粗**正文")
                let corner = CGPoint(x:rich.minX-1,y:rich.minY-1)
                let opposite = CGPoint(x:rich.maxX+1,y:rich.maxY+1)
                drag([corner,opposite],in:window)
                try await Task.sleep(for:.milliseconds(180))
                try check(clipboard.string(forType:.string)=="小标题\n一段加粗正文","rich source plain copy")
                _ = try await main.evaluateJavaScript("document.querySelector('#document-mode').click()")
                try await Task.sleep(for:.milliseconds(140))
                drag([CGPoint(x:rich.midX,y:rich.midY),edge,destination],in:window)
                try await Task.sleep(for:.milliseconds(300))
                try check(try await main.evaluateJavaScript("document.querySelector('#editor h3')?.textContent==='小标题' && [...document.querySelectorAll('#editor strong')].some(s=>s.textContent==='加粗')") as? Bool == true,"dragged Note lost its original formatting")
                print("Rich Note drag passed")
                _ = try await main.evaluateJavaScript("document.execCommand('undo')")
                try check(try await main.evaluateJavaScript("!document.querySelector('#editor h3') && document.querySelector('#editor').textContent.includes('保留原文')") as? Bool == true,"drop undo")
                let priorCrops = crops.count
                _ = try await js("""
                    const src = document.querySelector('#editor');
                    src.innerHTML='<img style="position:fixed;left:40px;top:150px;width:190px;height:110px">';
                    src.firstChild.src='data:image/jpeg;base64,\(jpeg.base64EncodedString())';
                    await src.firstChild.decode();
                    document.querySelector('#box-toggle').click();
                    """)
                try await Task.sleep(for:.milliseconds(160))
                let picture = try await screenRect("document.querySelector('#editor img').getBoundingClientRect()")
                drag([CGPoint(x:picture.minX+4,y:picture.minY+4),CGPoint(x:picture.maxX-4,y:picture.maxY-4)],in:window)
                try await Task.sleep(for:.milliseconds(320))
                guard let png = clipboard.data(forType:.png),let rep=NSBitmapImageRep(data:png) else {throw NSError(domain:"missing box PNG",code:3)}
                try check(crops.count == priorCrops && abs(Double(rep.pixelsWide)/Double(rep.pixelsHigh)-182.0/102.0)<0.03,"unexpected padding or cloud call")
                drag([CGPoint(x:picture.midX,y:picture.midY),edge,destination],in:window)
                try await Task.sleep(for:.milliseconds(850))
                try check(try await main.evaluateJavaScript("""
                    (()=>{
                      const img=document.querySelector('#editor img');
                      return img?.naturalWidth>0 && img.src.startsWith('data:image/png;base64,') &&
                        JSON.parse(localStorage.getItem('workglass-notes-v1')).notes.some(n=>n.html.includes(img.src));
                    })()
                    """) as? Bool == true,"screenshot not saved in Note")
                _ = try await main.evaluateJavaScript("document.execCommand('undo')")
                try check(try await main.evaluateJavaScript("!document.querySelector('#editor img')") as? Bool == true,"screenshot undo")
                print("PASS image box, no cloud call, PNG pasteboard, cross-window Note drop, save and undo")
                let displayInfo = try await main.evaluateJavaScript(#"""
                    (()=>{
                      const el=document.querySelector('#editor');
                      el.innerHTML='<p>保留原文</p><p><br></p>';
                      window.scrollTo(0,0);
                      const b=el.lastChild.getBoundingClientRect();
                      const ok=window.zhixuNoteDrop.insert(b.right-12,b.top+b.height/2,'$$E=mc^2$$\n\n\\(a+b\\)\n\n\\[x+y\\]\n\n`$plain$`');
                      return [ok,el.innerHTML,[...el.querySelectorAll('span')].filter(s=>s.shadowRoot?.querySelector('math[display=block]')).length,
                        el.querySelector('code')?.textContent==='$plain$'];
                    })()
                    """#) as! [Any]
                print("Math and code",displayInfo)
                try check(displayInfo[0] as? Bool == true && displayInfo[2] as? Int == 2 && displayInfo[3] as? Bool == true,"display math or inline code")
                let inline = try await main.evaluateJavaScript(#"""
                    (()=>{
                      const el=document.querySelector('#editor');
                      el.innerHTML='<p>前文后文</p>';
                      const r=document.createRange();
                      r.setStart(el.firstChild.firstChild,2);r.collapse(true);
                      const b=r.getBoundingClientRect();
                      const ok=window.zhixuNoteDrop.insert(b.left,b.top+b.height/2,'**中间** $x^2$');
                      return [ok,el.innerHTML,el.textContent.startsWith('前文中间') && el.textContent.endsWith('后文'),
                        !!el.querySelector('span')?.shadowRoot?.querySelector('math')];
                    })()
                    """#) as! [Any]
                print("Inline insertion",inline)
                try check(inline[0] as? Bool == true && inline[2] as? Bool == true && inline[3] as? Bool == true,"inline insertion into existing text")
                owner.removeChildWindow(window)
            }
            if floating { config.userContentController.removeScriptMessageHandler(forName:"zhixuWindow") }
        }
        main?.configuration.userContentController.removeScriptMessageHandler(forName:"zhixuWindow")
        print("Text gesture checks passed")
    }
}
