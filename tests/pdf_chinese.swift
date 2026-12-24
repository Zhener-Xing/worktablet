import AppKit
import WebKit

// Exercise the packaged editor with unembedded CID fonts and no network.
@main @MainActor
struct ChinesePDFTest {
    static func main() {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        DispatchQueue.main.asyncAfter(deadline:.now()+35) { print("PDF preview timeout"); exit(1) }
        Task { @MainActor in
            do { try await run(); exit(0) }
            catch { print(error); exit(1) }
        }
        NSApp.run()
    }
    static func run() async throws {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame:NSRect(x:0,y:0,width:760,height:620),configuration:config)
        let owner = NSWindow(contentRect:view.frame,styleMask:[.titled],backing:.buffered,defer:false)
        owner.contentView = view
        owner.orderFront(nil)
        let html = try Data(contentsOf:URL(fileURLWithPath:CommandLine.arguments[1]))
        view.load(html,mimeType:"text/html",characterEncodingName:"utf-8",baseURL:URL(string:"http://127.0.0.1:1/")!)
        for _ in 0..<150 {
            try await Task.sleep(for:.milliseconds(30))
            if !view.isLoading, (try? await view.evaluateJavaScript("typeof window.loadLocalPdf==='function'") as? Bool) == true { break }
        }
        let source = #"""
            const delay = ms=>new Promise(resolve=>setTimeout(resolve,ms));
            const requests=[];
            window.fetch=async url=>{requests.push(String(url)); throw Error('unexpected network access')};
            const rows=[
              ['STSong-Light','GB1','UniGB-UCS2-H','6570636e7ed36784','数据结构'],
              ['STSong-Light','GB1','GBK-EUC-H','d6d0cec4e4d6c8be','中文渲染'],
              ['MSung-Light','CNS1','UniCNS-UCS2-H','8cc765997d5069cb','資料結構'],
              ['MSung-Light','CNS1','B5pc-H','a4a4a4e5b4fab8d5','中文測試']
            ];
            const objs=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','','',
                        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
            let resources='/F0 5 0 R', stream='BT /F0 20 Tf 16 198 Td (PDF 123) Tj ET\n';
            for (const [i,[font,order,enc,hex]] of rows.entries()) {
              const id=objs.length+1;
              resources+=' /F'+(i+1)+' '+id+' 0 R';
              stream+='BT /F'+(i+1)+' 24 Tf 16 '+(154-i*44)+' Td <'+hex+'> Tj ET\n';
              objs.push('<< /Type /Font /Subtype /Type0 /BaseFont /'+font+' /Encoding /'+enc+' /DescendantFonts ['+(id+1)+' 0 R] >>',
                '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /'+font+' /CIDSystemInfo << /Registry (Adobe) /Ordering ('+order+') /Supplement 4 >> /DW 1000 /FontDescriptor '+(id+2)+' 0 R >>',
                '<< /Type /FontDescriptor /FontName /'+font+' /Flags 6 /Ascent 880 /Descent -120 /CapHeight 720 /StemV 80 /ItalicAngle 0 /FontBBox [-25 -254 1000 880] >>');
            }
            objs[2]='<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 230] /Resources << /Font << '+resources+' >> >> /Contents 4 0 R >>';
            objs[3]='<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream';
            let src='%PDF-1.4\n', xref='xref\n0 '+(objs.length+1)+'\n0000000000 65535 f \n';
            objs.forEach((o,i)=>{xref+=String(src.length).padStart(10,'0')+' 00000 n \n';src+=(i+1)+' 0 obj\n'+o+'\nendobj\n'});
            src+=xref+'trailer\n<< /Size '+(objs.length+1)+' /Root 1 0 R >>\nstartxref\n'+src.length+'\n%%EOF';
            const dt=new DataTransfer();
            dt.items.add(new File([src],'chinese.pdf',{type:'application/pdf'}));
            const input=document.querySelector('#attachment-input');
            input.files=dt.files; input.dispatchEvent(new Event('change'));
            const waitFor=async selector=>{
              for(let i=0;i<150;i++){const el=document.querySelector(selector);if(el)return el;await delay(40)}
              throw Error('Not visible: '+selector);
            };
            (await waitFor('.attached-file[data-file-name="chinese.pdf"]')).click();
            const canvas=await waitFor('.pdf-sheet[data-render-state="ready"] canvas');
            for(let i=0;i<100 && !document.querySelector('.pdf-page-text').textContent;i++)await delay(25);
            const text=document.querySelector('.pdf-page-text').textContent;
            const scale=canvas.width/360, ctx=canvas.getContext('2d');
            const ink=[0,1,2,3,4].map(i=>{
              const pixels=ctx.getImageData(10*scale,(9+i*44)*scale,118*scale,31*scale).data;
              let n=0;for(let x=0;x<pixels.length;x+=4)if(pixels[x]<140)n++;
              return Math.round(n/scale/scale);
            });
            const preview=document.createElement('canvas');preview.width=270;preview.height=460;
            preview.getContext('2d').drawImage(canvas,0,0,135*scale,canvas.height,0,0,270,460);
            return {text,ink,preview:preview.toDataURL().split(',')[1],ok:requests.length===0 && ink.every(x=>x>50) &&
              rows.every(r=>text.replace(/\s/g,'').includes(r[4])) && text.includes('PDF')};
            """#
        let rawResult:Any? = try await withCheckedThrowingContinuation { continuation in
            view.callAsyncJavaScript(source,arguments:[:],in:nil,in:.page) { continuation.resume(with:$0) }
        }
        guard let result=rawResult as? [String:Any] else { exit(3) }
        print("PDF text",result["text"] ?? "", "ink by line",result["ink"] ?? "")
        if CommandLine.arguments.count>2,let raw=result["preview"] as? String {
            try Data(base64Encoded:raw)?.write(to:URL(fileURLWithPath:CommandLine.arguments[2]))
        }
        guard result["ok"] as? Bool == true else { exit(2) }
        print("PASS offline Chinese PDF display and text layer")
    }
}
