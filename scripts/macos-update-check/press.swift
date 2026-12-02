// 在 QyWork 的窗口中查找名称等于参数的按钮并执行按下动作，供 macOS 应用内更新的检查使用（`.github/workflows/macos-update-check.yml`）。
// 名称按辅助功能属性的标题与描述比较：网页按钮的文字是标题，aria-label 是描述。
// 在期限内找到即按下并退出；期限内未找到时输出各窗口的控件树（角色、标题、描述），供排查界面状态。
//
// 用法：press <按钮名称> <最长等待秒数>
// 需要辅助功能授权：GitHub 的 macOS 映像已为 runner 授予，本机运行时由系统设置授予终端。

import AppKit
import ApplicationServices

let arguments = CommandLine.arguments
guard arguments.count == 3, let limit = Double(arguments[2]) else {
    print("Usage: press <button name> <seconds>")
    exit(2)
}
let name = arguments[1]
guard AXIsProcessTrusted() else {
    print("This process is not trusted for accessibility.")
    exit(3)
}

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}

func text(_ element: AXUIElement, _ key: String) -> String? {
    attribute(element, key) as? String
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
}

func find(_ element: AXUIElement, depth: Int) -> AXUIElement? {
    if text(element, kAXRoleAttribute) == kAXButtonRole,
       [kAXTitleAttribute, kAXDescriptionAttribute].contains(where: { text(element, $0) == name }) {
        return element
    }
    guard depth < 80 else { return nil }
    for child in children(element) {
        if let hit = find(child, depth: depth + 1) { return hit }
    }
    return nil
}

func dump(_ element: AXUIElement, depth: Int) {
    let role = text(element, kAXRoleAttribute) ?? "?"
    let title = text(element, kAXTitleAttribute) ?? ""
    let description = text(element, kAXDescriptionAttribute) ?? ""
    if !title.isEmpty || !description.isEmpty || depth < 6 {
        print(String(repeating: "  ", count: depth) + "\(role) title=\(title) description=\(description)")
    }
    guard depth < 40 else { return }
    for child in children(element) { dump(child, depth: depth + 1) }
}

func windows() -> [AXUIElement] {
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "dev.qywork.desktop").first else {
        return []
    }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    return attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
}

let deadline = Date().addingTimeInterval(limit)
while Date() < deadline {
    for window in windows() {
        if let button = find(window, depth: 0) {
            let result = AXUIElementPerformAction(button, kAXPressAction as CFString)
            print("Pressed \(name): AXError \(result.rawValue)")
            exit(result == .success ? 0 : 1)
        }
    }
    Thread.sleep(forTimeInterval: 1)
}
print("No button named \(name) within \(Int(limit)) seconds. Windows:")
for window in windows() { dump(window, depth: 0) }
exit(1)
