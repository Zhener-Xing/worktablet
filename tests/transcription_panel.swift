// Run via tests/transcription_panel.sh with the macOS 26 Mandarin model installed.
import AppKit
import CryptoKit

@main @MainActor
struct PanelTest {
    static func main() async throws {
        _ = NSApplication.shared
        let fixture = URL(fileURLWithPath: CommandLine.arguments[1])
        let wav = try Data(contentsOf:fixture)
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let inbox = root.appendingPathComponent(".workbench-audio")
        let audio = root.appendingPathComponent("audio")
        try fm.createDirectory(at:inbox,withIntermediateDirectories:true)
        try fm.createDirectory(at:audio,withIntermediateDirectories:true)
        defer { try? fm.removeItem(at:root) }
        let window = NSWindow(contentRect:CGRect(x:0,y:0,width:900,height:660),styleMask:.titled,backing:.buffered,defer:false)
        let panel = RecordingBar(root:root,owner:window)
        let wave = panel.wave
        let scroll = panel.strip.subviews.first { $0 is NSScrollView } as! NSScrollView
        let text = scroll.documentView as! NSTextView
        let id = UUID().uuidString.lowercased().replacingOccurrences(of:"-",with:"")
        let hash = SHA256.hash(data:wav).map{String(format:"%02x",$0)}.joined()
        let file = audio.appendingPathComponent("wifi-\(id).wav")
        let output = root.appendingPathComponent(".workbench-transcripts/\(id).json")
        func post(_ state:String, _ id:String, _ digest:String? = nil) throws {
            Thread.sleep(forTimeInterval:0.012)
            let now = Date().timeIntervalSince1970*1000
            var event:[String:Any] = ["id":id,"started":now-900,"updated":now,"ms":900,"state":state,
                                      "levels":(0..<60).map{ Int(abs(sin(Double($0)/4))*185) }]
            event["sourceSHA256"] = digest
            try JSONSerialization.data(withJSONObject:event).write(to:inbox.appendingPathComponent(id+".json"),options:.atomic)
            panel.poll()
        }
        func page(_ name:String) { panel.select(name,center:0.5,contentTop:100,rightInset:0) }
        func snapshot(_ name:String) throws {
            let view = panel.contentView!
            view.layoutSubtreeIfNeeded()
            let rep = view.bitmapImageRepForCachingDisplay(in:view.bounds)!
            view.cacheDisplay(in:view.bounds,to:rep)
            try rep.representation(using:.png,properties:[:])!.write(to:fixture.deletingLastPathComponent().appendingPathComponent(name+".png"))
        }
        func waitFor(_ condition:() -> Bool) async throws {
            for _ in 0..<200 {
                if condition() { return }
                try await Task.sleep(for:.milliseconds(50))
            }
            throw LocalTranscription.Failure("timeout " + text.string)
        }
        page("A")
        try post("recording",id)
        precondition(!panel.isVisible && panel.parent == nil && panel.level == .floating)
        precondition(panel.hidesOnDeactivate && !panel.isKeyWindow)
        precondition(panel.collectionBehavior.intersection([.canJoinAllSpaces,.canJoinAllApplications]).isEmpty)
        // Bring both test panels up without activating the test process.
        panel.hidesOnDeactivate = false
        panel.positionPanel()
        panel.orderFrontRegardless()
        let overlay = NSPanel(contentRect:panel.frame,styleMask:[.borderless,.nonactivatingPanel],backing:.buffered,defer:false)
        overlay.isFloatingPanel = true
        overlay.level = .normal
        overlay.hidesOnDeactivate = false
        overlay.orderFrontRegardless()
        try await Task.sleep(for:.milliseconds(80))
        let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly,kCGNullWindowID) as? [[String:Any]] ?? []
        let numbers = windows.compactMap { $0[kCGWindowNumber as String] as? Int }
        guard let voice = numbers.firstIndex(of: panel.windowNumber),
              let cover = numbers.firstIndex(of: overlay.windowNumber), voice < cover else {
            throw LocalTranscription.Failure("语音窗未处于普通浮窗上方")
        }
        print("PASS WindowServer order, voice above Zhixu file level")
        overlay.orderOut(nil)
        panel.hidesOnDeactivate = true
        panel.suspend()
        precondition(!panel.isVisible)
        precondition(!wave.isHidden && wave.live && scroll.isHidden)
        let screen = NSScreen.screens.first!.visibleFrame
        let head = CGPoint(x:screen.midX.rounded(), y:screen.midY.rounded())
        panel.followPet(head)
        precondition(panel.frame.midX == head.x && panel.frame.minY == head.y+5 && panel.strip.frame.minY == 12)
        try snapshot("record")
        for x in [screen.minX+54,screen.maxX-56] {
            panel.followPet(CGPoint(x:x,y:screen.maxY-12))
            precondition(screen.contains(panel.frame) && panel.frame.width == panel.strip.frame.width+12)
            try snapshot(x < screen.midX ? "side-left" : "side-right")
        }
        panel.followPet(nil)
        precondition(panel.frame.width == 247 && panel.strip.frame == panel.contentView!.bounds)
        panel.followPet(head)
        try post("transferring",id)
        precondition(!panel.isVisible)
        panel.resume()
        precondition(!panel.isVisible) // The host editor is still hidden.
        precondition(!wave.isHidden && !wave.live && text.string.contains("补传"))
        try snapshot("transfer")
        try wav.write(to:file)
        try post("saved",id,hash)
        precondition(text.string.contains("识别"))
        page("B")
        precondition(!panel.isVisible)
        try await waitFor { !fm.fileExists(atPath:file.path) }
        precondition(text.string.isEmpty)
        page("A")
        try await waitFor { wave.isHidden }
        let final = text.string
        print("final",final,"window",panel.frame.size,"text",text.frame.size)
        precondition(final.contains("天气") && wave.isHidden && !scroll.isHidden && text.isSelectable)
        precondition(panel.frame.minY == head.y+5)
        try snapshot("final")
        panel.showGesture("圈选的文字",notice:false)
        precondition(text.string == "圈选的文字" && wave.isHidden && text.isSelectable)
        panel.dismiss()
        precondition(text.string == final)
        let attributes = try fm.attributesOfItem(atPath:output.path)
        precondition(attributes[.posixPermissions] as? Int == 0o600)
        let saved = try await LocalTranscription(root:root).run(id:id,digest:hash) { _ in fatalError("must use cache") }
        precondition(saved == final)
        try wav.write(to:file)
        try post("saved",id,hash)
        try await waitFor { !fm.fileExists(atPath:file.path) && text.string == final }
        do {
            let restored = RecordingBar(root:root,owner:window)
            restored.select("A",center:0.5,contentTop:100,rightInset:0)
            let oldScroll = restored.strip.subviews.first { $0 is NSScrollView } as! NSScrollView
            try await waitFor { (oldScroll.documentView as? NSTextView)?.string == final }
            restored.orderOut(nil)
        }
        let other = UUID().uuidString.lowercased().replacingOccurrences(of:"-",with:"")
        let legacy = audio.appendingPathComponent("wifi-\(other).wav")
        try wav.write(to:legacy)
        try post("saved",other)
        precondition(text.string.contains("旧录音"))
        let service = LocalTranscription(root:root)
        _ = try await service.run(id:other,digest:nil) { _ in }
        precondition(fm.fileExists(atPath:legacy.path))
        panel.previous()
        precondition(text.string == final)
        panel.following()
        panel.dismiss()
        precondition(text.string == final)
        let bad = UUID().uuidString.lowercased().replacingOccurrences(of:"-",with:"")
        let badFile = audio.appendingPathComponent("wifi-\(bad).wav")
        let silent = wav.prefix(44) + Data(repeating:0,count:wav.count-44)
        try silent.write(to:badFile)
        try post("saved",bad,SHA256.hash(data:silent).map{String(format:"%02x",$0)}.joined())
        try await waitFor { wave.isHidden }
        precondition(fm.fileExists(atPath:badFile.path) && !text.string.isEmpty)
        do {
            _ = try await service.run(id:bad,digest:hash) { _ in }
            fatalError("wrong digest")
        } catch { precondition(fm.fileExists(atPath:badFile.path)) }
        let pending = [UUID(),UUID()].map { $0.uuidString.lowercased().replacingOccurrences(of:"-",with:"") }
        for entry in pending {
            try wav.write(to:audio.appendingPathComponent("wifi-\(entry).wav"))
            try post("saved",entry,hash)
        }
        try await waitFor {
            wave.isHidden && text.string == final && pending.allSatisfy {
                !fm.fileExists(atPath:audio.appendingPathComponent("wifi-\($0).wav").path)
            }
        }
        panel.previous()
        precondition(text.string == final)
        let blocked = UUID().uuidString.lowercased().replacingOccurrences(of:"-",with:"")
        let retained = audio.appendingPathComponent("wifi-\(blocked).wav")
        try wav.write(to:retained)
        try Data().write(to:root.appendingPathComponent(".workbench-transcripts/\(blocked).json"))
        do {
            _ = try await service.run(id:blocked,digest:hash) { _ in }
            fatalError("invalid transcript")
        } catch { precondition(fm.fileExists(atPath:retained.path)) }
        let liveID = UUID().uuidString.lowercased().replacingOccurrences(of:"-",with:"")
        let source = Process()
        source.executableURL = URL(fileURLWithPath:"/usr/bin/env")
        let frames = fixture.deletingLastPathComponent().appendingPathComponent("voice.frames")
        source.arguments = ["node","tests/fixtures/stream_voice.ts",frames.path,root.path,liveID]
        let start = Date()
        try source.run()
        try await waitFor {
            panel.poll()
            return wave.live && !text.string.isEmpty && text.string.contains("天")
        }
        precondition(source.isRunning)
        print("LIVE before release",Date().timeIntervalSince(start),text.string)
        try snapshot("streaming")
        try await waitFor {
            panel.poll()
            return !source.isRunning && wave.isHidden && text.string.contains("语音")
        }
        precondition(source.terminationStatus == 0)
        print("FINAL",text.string)
        precondition(!fm.fileExists(atPath:audio.appendingPathComponent("wifi-\(liveID).wav").path))
        print("PASS queue, invalid cache, capture, transfer, transcription, tab isolation, private cache, cleanup, history, legacy, silence, digest mismatch")
    }
}
