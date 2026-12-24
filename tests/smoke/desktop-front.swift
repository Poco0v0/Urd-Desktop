// desktop-front.mjs 要操作的那个窗口：一个输入框、一个按钮，内容随时写进传来的文件。
// 收到 SIGUSR1 再开一个窗口盖在前面，像用户切到了同一个程序的另一份文档。
import AppKit

let out = URL(fileURLWithPath: CommandLine.arguments[1])

final class Target: NSObject, NSApplicationDelegate {
  let window = NSWindow(
    contentRect: NSRect(x: 240, y: 240, width: 360, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
  let field = NSTextField(frame: NSRect(x: 20, y: 90, width: 320, height: 28))
  let other = NSWindow(
    contentRect: NSRect(x: 280, y: 200, width: 360, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
  let otherField = NSTextField(frame: NSRect(x: 20, y: 90, width: 320, height: 28))
  let signal = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
  var clicks = 0

  func applicationDidFinishLaunching(_ note: Notification) {
    window.title = "Urd 操作测试"
    let button = NSButton(title: "测试按钮", target: self, action: #selector(hit))
    button.frame = NSRect(x: 20, y: 30, width: 120, height: 32)
    window.contentView?.addSubview(field)
    window.contentView?.addSubview(button)
    // 全选用 ⌘J：⌘A 可能被用户绑成系统快捷键（比如框选截图），那样按键就到不了这里
    let menu = NSMenu(), edit = NSMenuItem()
    edit.submenu = NSMenu(title: "编辑")
    edit.submenu?.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "j")
    menu.addItem(NSMenuItem())
    menu.addItem(edit)
    NSApp.mainMenu = menu
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(field)
    NSApp.activate(ignoringOtherApps: true)
    Darwin.signal(SIGUSR1, SIG_IGN)
    signal.setEventHandler {
      self.other.title = "另一份"
      self.other.contentView?.addSubview(self.otherField)
      self.other.makeKeyAndOrderFront(nil)
      self.other.makeFirstResponder(self.otherField)
      NSApp.activate(ignoringOtherApps: true)
    }
    signal.resume()
    Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in self.save() }
  }

  @objc func hit() { clicks += 1 }

  func save() {
    let state: [String: Any] = ["text": field.stringValue, "clicks": clicks, "active": NSApp.isActive,
      "other": otherField.stringValue, "otherKey": other.isKeyWindow,
    ]
    try? JSONSerialization.data(withJSONObject: state).write(to: out, options: .atomic)
  }
}

let target = Target()
NSApplication.shared.setActivationPolicy(.regular)
NSApplication.shared.delegate = target
NSApplication.shared.run()
