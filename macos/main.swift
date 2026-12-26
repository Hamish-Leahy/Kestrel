import AppKit
import WebKit

private let bundled = Bundle.main.bundleIdentifier == "local.kestrel.desktop"

@MainActor
final class Kestrel: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1260, height: 840),
                                  styleMask: [.titled, .closable, .miniaturizable, .resizable],
                                  backing: .buffered, defer: false)
    private let web = WKWebView()
    private var attempts = 0
    private var home = URL(string: "http://127.0.0.1:4317/")!
    private var backend: Process?
    private var input: Pipe?
    private var closing = false

    private func launchBackend() async {
        guard let contents = Bundle.main.resourceURL else { return startupError() }
        // A client configured against a mounted disk image breaks as soon as it is ejected.
        if (try? Bundle.main.bundleURL.resourceValues(forKeys: [.volumeIsReadOnlyKey]))?.volumeIsReadOnly == true {
            let alert = NSAlert()
            alert.messageText = "Copy Kestrel to Applications"
            alert.informativeText = "Drag Kestrel to Applications in Finder. Open that copy before connecting your AI tools so they keep working after you eject the disk image."
            alert.addButton(withTitle: "Show in Finder")
            alert.addButton(withTitle: "Continue here")
            if alert.runModal() == .alertFirstButtonReturn {
                NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
                NSApp.terminate(nil)
                return
            }
        }
        let process = Process()
        let writer = Pipe()
        let output = Pipe()
        process.executableURL = Bundle.main.executableURL?.deletingLastPathComponent().appendingPathComponent("node")
        process.arguments = [contents.appendingPathComponent("server.mjs").path, "--desktop"]
        var environment = ProcessInfo.processInfo.environment
        for key in environment.keys where key.hasPrefix("NODE_") || key.hasPrefix("KESTREL_") && key != "KESTREL_HOME" {
            environment.removeValue(forKey: key)
        }
        environment["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        process.environment = environment
        process.standardInput = writer
        process.standardOutput = output
        process.terminationHandler = { child in
            Task { @MainActor [weak self] in
                guard let self, self.backend === child, !self.closing else { return }
                self.startupError()
            }
        }
        do {
            try process.run()
            input = writer
            backend = process
            // The backend chooses a free port and passes this launch's URL over the pipe.
            for try await line in output.fileHandleForReading.bytes.lines {
                guard let url = URL(string: line), url.scheme == "http", url.host == "127.0.0.1",
                      url.port != nil, url.fragment?.hasPrefix("desktop=") == true else {
                    return startupError()
                }
                home = url
                web.load(URLRequest(url: url))
                return
            }
        } catch {
            startupError()
        }
    }

    private func startupError() {
        guard !closing else { return }
        closing = true
        let alert = NSAlert()
        alert.messageText = "Kestrel couldn’t run its local backend"
        alert.informativeText = "Quit any other copy of Kestrel Desktop and reopen the app from Applications. Check that your Library folder is writable."
        alert.addButton(withTitle: "Quit")
        alert.runModal()
        NSApp.terminate(nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        closing = true
        try? input?.fileHandleForWriting.close()
        if let backend, backend.isRunning { backend.terminate() }
    }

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
        if !bundled {
            view.addItem(withTitle: "Open in Browser", action: #selector(openBrowser), keyEquivalent: "b").target = self
        }
        view.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        view.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.mainMenu = menu

        window.title = "Kestrel"
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 390, height: 520)
        window.center()
        window.setFrameAutosaveName(bundled ? "KestrelDesktop" : "KestrelMain")
        window.contentView = web
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(web)
        NSApp.activate(ignoringOtherApps: true)
        if bundled {
            web.configuration.userContentController.addScriptMessageHandler(
                self, contentWorld: .page, name: "kestrelFolder")
            Task { await launchBackend() }
        } else {
            web.load(URLRequest(url: home))
        }
    }


    // Only the bundled app's top-level page can ask the user to select a folder.
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard bundled, message.name == "kestrelFolder", message.webView === web,
              message.frameInfo.isMainFrame, origin.protocol == home.scheme,
              origin.host == home.host, origin.port == home.port, window.attachedSheet == nil,
              let kind = message.body as? String, ["repository", "discovery"].contains(kind) else {
            replyHandler(nil, "Cannot choose a folder here.")
            return
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.prompt = "Choose"
        panel.message = kind == "repository"
            ? "Choose the root folder of your Git repository."
            : "Choose a folder for Kestrel to scan for Git repositories."
        panel.beginSheetModal(for: window) { response in
            replyHandler(response == .OK ? panel.url?.path : nil, nil)
        }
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
        guard !bundled || home.fragment != nil else { return }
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
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if bundled { webView.load(URLRequest(url: home)) } else { reload() }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        if attempts < 8 {
            attempts += 1
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) {
                webView.load(URLRequest(url: self.home))
            }
        } else {
            let alert = NSAlert()
            alert.messageText = "Kestrel couldn’t reach the local server"
            alert.informativeText = bundled ? "Quit and reopen Kestrel to restart the backend." : "Check the Kestrel login item and try again."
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
