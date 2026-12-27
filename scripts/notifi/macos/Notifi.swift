import AppKit
import UserNotifications

// The CLI runs this bundle's executable for show/remove. On a click macOS
// relaunches the app without arguments and delivers the original request.
final class Notifi: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    let center = UNUserNotificationCenter.current()
    private var jobs = 0
    private var status: Int32 = 0

    func applicationWillFinishLaunching(_ notification: Notification) {
        center.delegate = self
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let args = CommandLine.arguments
        if args.count == 5 && args[1] == "show" {
            jobs += 1
            // Pi's hook times out after 10 s. Don't linger and deliver
            // a stale request if the first permission prompt goes unanswered.
            let timeout = DispatchWorkItem {
                FileHandle.standardError.write(Data("Notification Center timed out; check Notifi permissions\n".utf8))
                exit(1)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: timeout)
            let content = UNMutableNotificationContent()
            content.title = args[3]
            content.body = args[4]
            content.sound = .default
            if !args[2].isEmpty {
                content.userInfo = [
                    "pane": true,
                    "runtime": ProcessInfo.processInfo.environment["XDG_RUNTIME_DIR"] ?? "",
                ]
            }
            let id = args[2].isEmpty ? UUID().uuidString : args[2]
            let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
            center.requestAuthorization(options: [.alert, .sound]) { allowed, error in
                guard allowed else {
                    timeout.cancel()
                    self.finish(error?.localizedDescription ?? "Allow notifications for Notifi in System Settings")
                    return
                }
                self.center.add(request) { error in
                    timeout.cancel()
                    self.finish(error?.localizedDescription)
                }
            }
        } else if args.count == 3 && args[1] == "remove" {
            jobs += 1
            center.removeDeliveredNotifications(withIdentifiers: [args[2]])
            // Flush the asynchronous removal before exiting.
            center.getDeliveredNotifications { _ in self.finish() }
        } else {
            // A normal launch (e.g. from Finder) has no response to handle.
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
                if self.jobs == 0 { exit(0) }
            }
        }
    }

    private func finish(_ error: String? = nil) {
        DispatchQueue.main.async {
            if let error {
                FileHandle.standardError.write(Data((error + "\n").utf8))
                self.status = 1
            }
            self.jobs -= 1
            if self.jobs == 0 { exit(self.status) }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        done([.banner, .list, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler done: @escaping () -> Void
    ) {
        DispatchQueue.main.async {
            self.jobs += 1
            let request = response.notification.request
            let info = request.content.userInfo
            guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
                  info["pane"] as? Bool == true else {
                done()
                self.finish()
                return
            }

            // Launch Services doesn't inherit the login shell's PATH.
            let task = Process()
            task.executableURL = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".local/bin/notifi")
            task.arguments = ["focus-banner", request.identifier]
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
            env["XDG_RUNTIME_DIR"] = info["runtime"] as? String
            task.environment = env
            task.terminationHandler = { task in
                if task.terminationStatus != 0 {
                    NSLog("Could not focus the agent. Check Ghostty Automation permission for Notifi.")
                }
                self.finish()
            }
            do {
                try task.run()
            } catch {
                self.finish(error.localizedDescription)
            }
            done()
        }
    }
}

let app = NSApplication.shared
let delegate = Notifi()
app.delegate = delegate
app.run()
