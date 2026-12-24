import AppKit
import CoreLocation
import CoreWLAN
import Security

// Launch as a real app so macOS can ask for Location Services and Keychain
// access. Read only the currently associated network; never enumerate secrets.
final class ImportDelegate: NSObject, NSApplicationDelegate, CLLocationManagerDelegate {
    let location = CLLocationManager()
    var reading = false
    var finished = false
    let port: Int
    let token: String
    let watching = CommandLine.arguments.last == "--watch"
    lazy var monitorSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.connectionProxyDictionary = [:]
        return URLSession(configuration: config)
    }()

    init(port: Int, token: String) { self.port = port; self.token = token }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        location.delegate = self
        if watching {
            if location.authorizationStatus == .notDetermined { location.requestWhenInUseAuthorization() }
            reportNetwork()
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 150) {
            self.finish(["error": "timeout"])
        }
        if !CLLocationManager.locationServicesEnabled() {
            finish(["error": "location_disabled"])
        } else if location.authorizationStatus == .notDetermined {
            location.requestWhenInUseAuthorization()
        } else {
            checkAuthorization()
        }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        checkAuthorization()
    }

    func checkAuthorization() {
        if watching { return }
        switch location.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse: readCurrentNetwork()
        case .denied, .restricted: finish(["error": "location_denied"])
        default: break
        }
    }

    // This long-lived helper only observes the current association. The receiver
    // separately requests a credential on a cache miss for the bound glasses.
    func reportNetwork() {
        var current: [String: Any] = ["state": "unavailable"]
        switch location.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse:
            if let wifi = CWWiFiClient.shared().interface(), wifi.powerOn(),
               let data = wifi.ssidData(), let ssid = String(data: data, encoding: .utf8), !ssid.isEmpty {
                let security = wifi.security().rawValue
                if [0, 2, 3, 4, 5, 11, 13].contains(security) {
                    current = ["state": "associated", "ssid": ssid, "security": security]
                } else { current = ["state": "unsupported"] }
            }
        default: current = ["state": "permission"]
        }
        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/network")!)
        request.httpMethod = "POST"
        request.timeoutInterval = 6
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: current)
        monitorSession.dataTask(with: request) { _, response, _ in
            DispatchQueue.main.async {
                guard (response as? HTTPURLResponse)?.statusCode == 204 else { NSApp.terminate(nil); return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.reportNetwork() }
            }
        }.resume()
    }

    func readCurrentNetwork() {
        guard !reading && !finished else { return }
        reading = true
        guard let wifi = CWWiFiClient.shared().interface(), wifi.powerOn(),
              let ssidData = wifi.ssidData(), let ssid = String(data: ssidData, encoding: .utf8),
              !ssid.isEmpty else { finish(["error": "network_unavailable"]); return }
        let security = wifi.security().rawValue
        let band = wifi.wlanChannel()?.channelBand.rawValue ?? 0
        // Only open and WPA Personal networks fit the existing board protocol.
        let personal = [2, 3, 4, 5, 11, 13].contains(security)
        guard security == 0 || personal else {
            finish(["error": "unsupported_security"]); return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            var password: NSString?
            var status: OSStatus = errSecSuccess
            if personal {
                status = CWKeychainFindWiFiPassword(.system, ssidData, &password)
                if status == errSecItemNotFound {
                    status = CWKeychainFindWiFiPassword(.user, ssidData, &password)
                }
            }
            let value = password as String? ?? ""
            let resultStatus = status
            DispatchQueue.main.async {
                guard !self.finished else { return }
                guard resultStatus == errSecSuccess && (!personal || !value.isEmpty) else {
                    self.finish(["error": resultStatus == errSecItemNotFound ? "password_missing" : "keychain_denied"])
                    return
                }
                // A WPA2 raw PSK cannot authenticate a WPA3-only SAE network.
                if security == 11 && value.range(of: "^[a-fA-F0-9]{64}$", options: .regularExpression) != nil {
                    self.finish(["error": "raw_psk_wpa3"]); return
                }
                guard wifi.powerOn(), wifi.ssidData() == ssidData,
                      wifi.security().rawValue == security else {
                    self.finish(["error": "network_changed"]); return
                }
                self.finish(["ssid": ssid, "password": value,
                             "security": personal ? "personal" : "open", "band": band])
            }
        }
    }

    func finish(_ value: [String: Any]) {
        guard !finished else { return }
        finished = true
        // Private, one-use loopback channel. Never stdout, clipboard, argv or
        // the browser response; the receiver persists it using its 0600 store.
        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/result")!)
        request.httpMethod = "POST"
        request.timeoutInterval = 5
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: value)
        let config = URLSessionConfiguration.ephemeral
        config.connectionProxyDictionary = [:]
        URLSession(configuration: config).dataTask(with: request) { _, _, _ in
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }.resume()
        DispatchQueue.main.asyncAfter(deadline: .now() + 7) { NSApp.terminate(nil) }
    }
}

let args = CommandLine.arguments
if args.count == 2 && args[1] == "--diagnose" {
    let manager = CLLocationManager()
    let info: [String: Any] = ["locationEnabled": CLLocationManager.locationServicesEnabled(),
                              "locationAuthorization": manager.authorizationStatus.rawValue,
                              "wifiPowered": CWWiFiClient.shared().interface()?.powerOn() ?? false,
                              "credentialsRead": false]
    if let data = try? JSONSerialization.data(withJSONObject: info), let text = String(data: data, encoding: .utf8) { print(text) }
    exit(0)
}
guard (args.count == 5 || (args.count == 6 && args.last == "--watch")), args[1] == "--port", let port = Int(args[2]), port > 0, port <= 65535,
      args[3] == "--token", args[4].range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { exit(2) }
let app = NSApplication.shared
let delegate = ImportDelegate(port: port, token: args[4])
app.delegate = delegate
app.run()
