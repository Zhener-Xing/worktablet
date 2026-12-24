import AppKit

@main @MainActor
struct DesktopPetTest {
    static func footprint() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: info) / MemoryLayout<integer_t>.size)
        let result = withUnsafeMutablePointer(to: &info) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        precondition(result == KERN_SUCCESS)
        return Double(info.phys_footprint) / 1_048_576
    }

    static func main() {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        Task { @MainActor in
            do { try await test() } catch { fatalError(String(describing: error)) }
            NSApp.terminate(nil)
        }
        NSApp.run()
    }

    static func test() async throws {
        let assets = URL(fileURLWithPath: CommandLine.arguments[1])
        let domain = "zhixu.pet.test." + UUID().uuidString
        let defaults = UserDefaults(suiteName: domain)!
        defer { defaults.removePersistentDomain(forName: domain) }
        let screen = NSScreen.screens.first!
        let area = screen.visibleFrame
        let origin = CGPoint(x:(area.midX-240).rounded(), y:(area.midY-155).rounded())
        let owner = NSWindow(contentRect: CGRect(origin:origin,size:CGSize(width:480,height:310)),
                             styleMask:[.titled], backing:.buffered, defer:false)
        owner.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
        try await Task.sleep(for:.milliseconds(400))
        let baseline = footprint()
        let pet = DesktopPet(assets:assets, defaults:defaults, legacyPosition:nil)
        var head: CGPoint?
        pet.onHeadPosition = { head = $0 }
        pet.show(in:owner)
        defer { pet.stop(); owner.orderOut(nil) }
        guard let panel = pet.panel else { fatalError("missing images") }
        func wait() async throws { try await Task.sleep(for:.milliseconds(180)) }
        func local(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x:panel.frame.minX+x, y:panel.frame.maxY-y)
        }
        func windowAt(_ x: CGFloat, _ y: CGFloat) -> Int {
            NSWindow.windowNumber(at:local(x,y), belowWindowWithWindowNumber:0)
        }
        func send(_ type: NSEvent.EventType, _ p: CGPoint, clicks:Int = 1) {
            let e = NSEvent.mouseEvent(with:type, location:panel.convertPoint(fromScreen:p),
                modifierFlags:[], timestamp:ProcessInfo.processInfo.systemUptime,
                windowNumber:panel.windowNumber,context:nil,eventNumber:0,clickCount:clicks,pressure:1)!
            panel.sendEvent(e)
        }
        func checkPose(_ dragged: Bool) throws {
            let view = panel.contentView!
            let rep = view.bitmapImageRepForCachingDisplay(in:view.bounds)!
            view.cacheDisplay(in:view.bounds, to:rep)
            let name = dragged ? "native-drag.png" : "native-idle.png"
            try rep.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:"build/" + name))
            func solid(_ x:Int,_ y:Int) -> Bool {
                rep.colorAt(x:x*rep.pixelsWide/192,y:y*rep.pixelsHigh/192)!.alphaComponent > 0.5
            }
            precondition(solid(95,64) && !solid(5,5))
            precondition(solid(80,12) == dragged && solid(124,103) == dragged)
            precondition(head == (dragged ? local(87,5) : local(94,20)))
        }
        try await wait()
        print(String(format:"AppKit host %.2f MiB, with pet %.2f MiB",baseline,footprint()))
        precondition(owner.isKeyWindow && panel.isVisible && !panel.isKeyWindow && !panel.hidesOnDeactivate)
        try checkPose(false)
        precondition(windowAt(96,76) == panel.windowNumber)
        precondition(windowAt(6,8) == owner.windowNumber && windowAt(55,135) == owner.windowNumber, "click-through")
        var questions = 0
        pet.onAsk = { questions += 1 }
        send(.leftMouseDown,local(96,76),clicks:2)
        send(.leftMouseUp,local(96,76),clicks:2)
        precondition(questions == 1)
        let start = panel.frame
        send(.leftMouseDown, local(96,76))
        send(.leftMouseDragged, local(97,76))
        precondition(start == panel.frame && !panel.dragging)
        let cursor = CGPoint(x:area.minX+149, y:area.maxY-195)
        send(.leftMouseDragged, cursor)
        try await wait()
        precondition(local(135,73) == cursor && !owner.frame.contains(cursor))
        try checkPose(true)
        send(.leftMouseUp, cursor)
        try await wait()
        try checkPose(false)
        precondition(windowAt(96,76) == panel.windowNumber && owner.isKeyWindow)
        precondition(questions == 1)
        let dropped = panel.frame
        pet.suspend()
        precondition(!panel.isVisible)
        owner.setFrameOrigin(CGPoint(x:origin.x+25,y:origin.y+25))
        pet.show(in:owner)
        precondition(panel.frame == dropped)
        send(.leftMouseDown, local(96,76))
        send(.leftMouseDragged, CGPoint(x:area.minX,y:area.minY))
        send(.leftMouseUp, CGPoint(x:area.minX,y:area.minY))
        let edge = panel.frame
        precondition(edge.minX == area.minX-44 && edge.minY == area.minY-4)
        send(.leftMouseDown, local(96,76))
        send(.leftMouseDragged, cursor)
        pet.suspend()
        pet.show(in:owner)
        precondition(!panel.dragging && panel.frame == edge)
        pet.stop()
        precondition(head == nil && !panel.isVisible)
        let restored = DesktopPet(assets:assets,defaults:defaults,legacyPosition:nil)
        restored.show(in:owner)
        precondition(restored.panel?.frame == edge)
        restored.stop()
        let second = CGRect(x:-1920,y:-80,width:1920,height:1080)
        let p = CGPoint(x:-750,y:300)
        let position = PetPosition(origin:p,id:-7,area:second)
        precondition(position.origin(in:second) == p)
        let legacy = try JSONDecoder().decode(PetPosition.self,from:Data(#"{"id":1,"u":0.5,"v":0.25}"#.utf8))
        precondition(legacy.origin(in:second) == CGPoint(x:-1056,y:634))
        print("PASS native panel, alpha pass-through, focus, both poses, grab, crown, screen edges, cancel, restore, legacy coordinates")
    }
}
