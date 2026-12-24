import AppKit
import WebKit

// Only the isolated shelf world receives this handler. Never expose credentials to a web page.
final class DailyBridge: NSObject, WKScriptMessageHandlerWithReply, @unchecked Sendable {
    weak var owner: WKWebView?
    var origin: URL?

    @MainActor func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                                         replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.webView === owner, let origin, message.frameInfo.request.url == origin,
              let body = message.body as? [String:Any], let data = try? JSONSerialization.data(withJSONObject: body)
        else { replyHandler(nil, "来源无效"); return }
        Task {
            do {
                let (responseData, _) = try await CloudSession.shared.post(.library,data:data)
                let result = try JSONSerialization.jsonObject(with: responseData)
                replyHandler(result,nil)
            } catch {
                replyHandler(nil,"图书馆连接失败，请检查网络后重试")
            }
        }
    }
}
