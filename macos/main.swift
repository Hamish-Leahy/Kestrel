import AppKit
import WebKit

private let home = URL(string: "http://127.0.0.1:4317/")!

@MainActor
final class Kestrel: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1260, height: 840),
                                  styleMask: [.titled, .closable, .miniaturizable, .resizable],
                                  backing: .buffered, defer: false)
    private let web = WKWebView()
    private var attempts = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        func submenu(_ name: String) -> NSMenu {
            let item = menu.addItem(withTitle: name, action: nil, keyEquivalent: "")
            let child = NSMenu(title: name)
            item.submenu = child
            return child
        }
        let app = submenu("Kestrel")
        app.addItem(withTitle: "Hide Kestrel", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Quit Kestrel", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = submenu("Edit")
        for (name, action, key) in [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"),
                                    ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
            edit.addItem(withTitle: name, action: Selector(action), keyEquivalent: key)
        }
        let view = submenu("Window")
        view.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r").target = self
        view.addItem(withTitle: "Open in Browser", action: #selector(openBrowser), keyEquivalent: "b").target = self
        view.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        view.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.mainMenu = menu

        window.title = "Kestrel"
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 390, height: 520)
        window.center()
        window.setFrameAutosaveName("KestrelMain")
        window.contentView = web
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(web)
        NSApp.activate(ignoringOtherApps: true)
        web.load(URLRequest(url: home))
    }


    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    @objc private func reload() {
        attempts = 0
        if web.url == nil { web.load(URLRequest(url: home)) } else { web.reload() }
    }
    @objc private func openBrowser() { NSWorkspace.shared.open(web.url ?? home) }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if url.scheme == home.scheme && url.host == home.host && url.port == home.port &&
           navigationAction.targetFrame?.isMainFrame == true {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            if navigationAction.navigationType == .linkActivated && ["https", "http", "mailto"].contains(url.scheme) {
                NSWorkspace.shared.open(url)
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { attempts = 0 }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { reload() }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        if attempts < 8 {
            attempts += 1
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) {
                webView.load(URLRequest(url: home))
            }
        } else {
            let alert = NSAlert()
            alert.messageText = "Kestrel couldn’t reach the local server"
            alert.informativeText = "Check the Kestrel login item and try again."
            alert.addButton(withTitle: "Retry")
            alert.addButton(withTitle: "Quit")
            if alert.runModal() == .alertFirstButtonReturn { reload() } else { NSApp.terminate(nil) }
        }
    }
}

let app = NSApplication.shared
let delegate = Kestrel()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
