import Foundation
import Security
import CryptoKit

/// Only these native requests can send the device token over pinned TLS.
final class CloudSession: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    enum Route:String { case library = "api/library", selection = "api/ai/doubao" }
    static let shared = CloudSession()
    private let endpoint: URL? = {
        let file = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/ZhixuLibrary/server.host")
        guard let host = try? String(contentsOf:file,encoding:.utf8).trimmingCharacters(in:.whitespacesAndNewlines),
              host.range(of:"^[A-Za-z0-9.-]+$",options:.regularExpression) != nil else { return nil }
        return URL(string:"https://\(host):7000")
    }()
    private let credentials: [String] = {
        let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/ZhixuLibrary/client.config")
        return (try? String(contentsOf: url, encoding: .utf8).components(separatedBy: .newlines)) ?? []
    }()
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpMaximumConnectionsPerHost = 4
        return URLSession(configuration:config,delegate:shared,delegateQueue:nil)
    }()

    func post(_ route:Route, data:Data) async throws -> (Data,URLResponse) {
        guard let endpoint, credentials.count >= 2, credentials[0].count == 64, credentials[1].count == 64 else {
            throw SelectionError("未找到本机设备凭据")
        }
        var request = URLRequest(url:endpoint.appendingPathComponent(route.rawValue),timeoutInterval:60)
        request.httpMethod = "POST"
        request.setValue("Bearer " + credentials[0], forHTTPHeaderField:"Authorization")
        request.setValue("application/json", forHTTPHeaderField:"Content-Type")
        request.httpBody = data
        try Task.checkCancellation()
        return try await Self.session.data(for:request)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard let endpoint, space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host == endpoint.host, space.port == endpoint.port,
              let trust = space.serverTrust, let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first, credentials.count >= 2,
              SHA256.hash(data: SecCertificateCopyData(leaf) as Data).map({ String(format:"%02x",$0) }).joined() == credentials[1]
        else { completionHandler(.cancelAuthenticationChallenge, nil); return }
        // Trust this exact device-pinned certificate for this request only.
        SecTrustSetAnchorCertificates(trust, [leaf] as CFArray)
        SecTrustSetAnchorCertificatesOnly(trust, true)
        guard SecTrustEvaluateWithError(trust,nil) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
