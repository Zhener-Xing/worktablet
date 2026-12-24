import AppKit
import WebKit

/// A local transcript with no workspace bridge. Keep the original strings for
/// replay if WebKit restarts, independently of the six turns sent to the model.
@MainActor
final class AgentChat: WKWebView, WKNavigationDelegate {
    private var entries = [[String:String]]()
    private var sent = 0
    private var draft = ""
    private var refresh: Task<Void,Never>?
    private var ready = false
    private var hint = ""
    private var steps = [[String:String]]()
    private var completed = 0
    private let page: String

    init() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        var dir = Bundle.main.resourceURL ?? Bundle.main.bundleURL
        #if ZHIXU_QA
        if Bundle.main.bundleURL.pathExtension != "app" {
            dir = URL(fileURLWithPath:FileManager.default.currentDirectoryPath).appendingPathComponent("notebook/desktop")
        }
        #endif
        if let script = try? NoteDrop.script(in:dir,entry:"AgentChat.js"),
           let html = try? String(contentsOf:dir.appendingPathComponent("AgentChat.html"),encoding:.utf8) {
            page = html
            config.userContentController.addUserScript(WKUserScript(source:script,injectionTime:.atDocumentEnd,forMainFrameOnly:true))
        } else {
            page = "<meta charset=utf-8><body></body>"
        }
        super.init(frame:.zero,configuration:config)
        navigationDelegate = self
        setAccessibilityLabel("DeepSeek 对话")
        loadHTMLString(page,baseURL:nil)
    }
    required init?(coder:NSCoder) { fatalError() }

    // Keep URL drops and navigations from replacing the local transcript.
    func webView(_ webView:WKWebView, decidePolicyFor action:WKNavigationAction,
                 decisionHandler:@escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
    }

    func webView(_ webView:WKWebView, didFinish navigation:WKNavigation!) {
        ready = true
        sent = 0
        present()
    }

    func webViewWebContentProcessDidTerminate(_ webView:WKWebView) {
        ready = false
        loadHTMLString(page,baseURL:nil)
    }

    func showHint(_ value:String) {
        hint = value
        if entries.isEmpty { present() }
    }

    func append(role:String, source:String) {
        draft = ""
        entries.append(["role":role,"source":source])
        steps.removeAll()
        present()
    }

    // Coalesce token bursts into one WebKit update. Only committed turns go
    // into entries, so a tool round or retry can discard just the preview.
    func receive(_ delta:String?) {
        guard let delta else {
            guard !draft.isEmpty else { return }
            draft = ""
            present()
            return
        }
        draft += delta
        guard refresh == nil else { return }
        refresh = Task { [weak self] in
            do { try await Task.sleep(for:.milliseconds(50)) } catch { return }
            self?.present()
        }
    }

    func interrupt() -> String? {
        guard !draft.isEmpty else { return nil }
        let partial = draft
        append(role:"interrupted",source:partial)
        return partial
    }

    func plan(_ info:[String:Any]?) {
        let rows = info?["steps"] as? [[String:Any]] ?? []
        guard !steps.isEmpty || !rows.isEmpty else { return }
        steps = rows.map { ["title":$0["title"] as? String ?? "","state":$0["state"] as? String ?? ""] }
        completed = info?["completed"] as? Int ?? 0
        present()
    }

    private func present() {
        refresh?.cancel()
        refresh = nil
        guard ready else { return }
        let data:[String:Any] = ["entries":Array(entries.dropFirst(sent)),"draft":draft,"hint":entries.isEmpty ? hint : "",
                                "steps":steps,"completed":completed]
        sent = entries.count
        callAsyncJavaScript("""
            if (window.present) window.present(data);
            else {
                document.body.style.whiteSpace = 'pre-wrap';
                document.querySelector('#draft')?.remove();
                if (data.hint) document.body.textContent = data.hint;
                for (const entry of data.entries) document.body.append('\\n\\n'+entry.source);
                if (data.draft) {
                    const draft = document.createElement('div');
                    draft.id = 'draft';
                    draft.textContent = data.draft;
                    document.body.append(draft);
                }
            }
            """,arguments:["data":data],in:nil,in:.page,completionHandler:nil)
    }
}
