// Opens a page in a WKWebView, the engine the Mac app draws in, waits for the
// blocks' reports in localStorage, and prints what happened as one JSON line.
//   swift webview.swift <url> <key>...
import Cocoa
import WebKit

final class Probe: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
    let url: URL
    let keys: [String]
    var webview: WKWebView!
    var window: NSWindow!
    var popups: [String] = []
    var downloads: [String] = []
    var left: [String] = []

    init(url: URL, keys: [String]) {
        self.url = url
        self.keys = keys
    }

    func start() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.userContentController.add(self, name: "ipc")
        webview = WKWebView(frame: NSRect(x: 0, y: 0, width: 1000, height: 900), configuration: config)
        webview.navigationDelegate = self
        webview.uiDelegate = self
        window = NSWindow(contentRect: webview.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = webview
        window.makeKeyAndOrderFront(nil)
        webview.load(URLRequest(url: url))
        poll()
    }

    func poll() {
        let list = String(data: try! JSONSerialization.data(withJSONObject: keys), encoding: .utf8)!
        webview.evaluateJavaScript("JSON.stringify(\(list).map(key => localStorage.getItem(key)))") { [self] value, _ in
            if let text = value as? String, !text.contains("null") {
                // A navigation or a download a block started late still counts.
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.finish() }
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.poll() }
            }
        }
    }

    func finish() {
        webview.evaluateJavaScript("JSON.stringify({ storage: { ...localStorage }, calls: window.__calls, url: location.href })") { [self] value, error in
            guard let text = value as? String else {
                fputs("The page did not answer: \(String(describing: error))\n", stderr)
                exit(1)
            }
            let seen: [String: Any] = ["page": text, "popups": popups, "downloads": downloads, "left": left]
            print(String(data: try! JSONSerialization.data(withJSONObject: seen), encoding: .utf8)!)
            exit(0)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { downloads.append(action.request.url?.absoluteString ?? "") }
        if action.targetFrame?.isMainFrame == true, let next = action.request.url, next != url { left.append(next.absoluteString) }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        popups.append(action.request.url?.absoluteString ?? "")
        return nil
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        downloads.append(suggestedFilename)
        completionHandler(nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {}
}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let first = arguments.first, let url = URL(string: first) else {
    fputs("usage: swift webview.swift <url> <key>...\n", stderr)
    exit(2)
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let probe = Probe(url: url, keys: Array(arguments.dropFirst()))
probe.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
    probe.webview.evaluateJavaScript("JSON.stringify(Object.keys(localStorage))") { value, _ in
        fputs("Timed out. Reports so far: \(value ?? "none")\n", stderr)
        exit(1)
    }
}
app.run()
