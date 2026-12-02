// 经辅助功能接口操作 QyWork 的窗口，供 macOS 应用内更新的检查使用（`.github/workflows/macos-update-check.yml`）。
//
//   ax press <按钮名称> <最长等待秒数>
//     查找名称等于参数的按钮并执行按下动作。名称按标题与描述比较：网页按钮的文字是标题，aria-label 是描述。
//   ax read <区块标题> <行名称> <最长等待秒数> <取值,取值...>
//     按文档顺序读取文字，取区块标题之后第一个等于行名称的文字的下一段文字；它是所列取值之一时输出并退出。
//     用于读取设置页中某一行的状态，状态在组件就绪之前会经过其他取值。
//
// 期限内未完成时输出各窗口的控件树（角色、标题、描述、值），供排查界面状态。
// 需要辅助功能授权：GitHub 的 macOS 映像已为 runner 授予，本机运行时由系统设置授予终端。

import AppKit
import ApplicationServices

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

func windows() -> [AXUIElement] {
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "dev.qywork.desktop").first else {
        return []
    }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    return attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
}

func findButton(_ element: AXUIElement, named name: String, depth: Int) -> AXUIElement? {
    if text(element, kAXRoleAttribute) == kAXButtonRole,
       [kAXTitleAttribute, kAXDescriptionAttribute].contains(where: { text(element, $0) == name }) {
        return element
    }
    guard depth < 80 else { return nil }
    for child in children(element) {
        if let hit = findButton(child, named: name, depth: depth + 1) { return hit }
    }
    return nil
}

func collectTexts(_ element: AXUIElement, depth: Int, into texts: inout [String]) {
    if text(element, kAXRoleAttribute) == kAXStaticTextRole, let value = text(element, kAXValueAttribute) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { texts.append(trimmed) }
    }
    guard depth < 80 else { return }
    for child in children(element) { collectTexts(child, depth: depth + 1, into: &texts) }
}

func dump(_ element: AXUIElement, depth: Int) {
    let role = text(element, kAXRoleAttribute) ?? "?"
    let parts = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute].compactMap { key -> String? in
        guard let value = text(element, key), !value.isEmpty else { return nil }
        return "\(key)=\(value)"
    }
    if !parts.isEmpty || depth < 6 {
        print(String(repeating: "  ", count: depth) + ([role] + parts).joined(separator: " "))
    }
    guard depth < 40 else { return }
    for child in children(element) { dump(child, depth: depth + 1) }
}

func fail(_ message: String) -> Never {
    print(message)
    for window in windows() { dump(window, depth: 0) }
    exit(1)
}

let arguments = CommandLine.arguments
guard AXIsProcessTrusted() else {
    print("This process is not trusted for accessibility.")
    exit(3)
}

switch (arguments.count, arguments.count > 1 ? arguments[1] : "") {
case (4, "press"):
    let name = arguments[2]
    guard let limit = Double(arguments[3]) else { exit(2) }
    let deadline = Date().addingTimeInterval(limit)
    while Date() < deadline {
        for window in windows() {
            if let button = findButton(window, named: name, depth: 0) {
                let result = AXUIElementPerformAction(button, kAXPressAction as CFString)
                print("Pressed \(name): AXError \(result.rawValue)")
                exit(result == .success ? 0 : 1)
            }
        }
        Thread.sleep(forTimeInterval: 1)
    }
    fail("No button named \(name) within \(Int(limit)) seconds. Windows:")
case (6, "read"):
    let section = arguments[2]
    let label = arguments[3]
    guard let limit = Double(arguments[4]) else { exit(2) }
    let accepted = Set(arguments[5].split(separator: ",").map(String.init))
    let deadline = Date().addingTimeInterval(limit)
    var last = ""
    while Date() < deadline {
        var texts: [String] = []
        for window in windows() { collectTexts(window, depth: 0, into: &texts) }
        if let start = texts.firstIndex(of: section),
           let row = texts[(start + 1)...].firstIndex(of: label),
           row + 1 < texts.count {
            last = texts[row + 1]
            if accepted.contains(last) {
                print(last)
                exit(0)
            }
        }
        Thread.sleep(forTimeInterval: 1)
    }
    fail("\(section) / \(label) did not reach \(arguments[5]) within \(Int(limit)) seconds (last: \(last)). Windows:")
default:
    print("Usage: ax press <name> <seconds> | ax read <section> <label> <seconds> <values>")
    exit(2)
}
