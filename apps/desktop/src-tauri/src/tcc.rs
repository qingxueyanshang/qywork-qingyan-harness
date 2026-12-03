//! macOS 隐私授权记录（TCC）的清除与登记。
//!
//! 安装包没有 Apple 签名时，系统记录辅助功能与屏幕录制的授权所用的签名要求每个版本都不同：更新后原授权失效，
//! 而系统设置中 QyWork 仍显示为允许，用户必须先删除这一项才能重新授权。清除这条记录（`reset`）并重新登记
//! （`request`）之后，QyWork 以关闭状态出现在系统设置的列表中，用户只需打开开关。

use std::ffi::c_void;
use std::path::Path;
use std::process::Command;

/// 电脑控制用到的两项授权在 `tccutil` 中的服务名。
pub const SERVICES: [&str; 2] = ["Accessibility", "ScreenCapture"];

/// 清除 QyWork（应用标识 `identifier`）在 `service` 下的授权记录。
///
/// 只对系统按应用标识记录的授权有效，要求整个应用包已签名（发布无 Apple 证书时为临时签名）。
/// 只有链接器生成的签名时系统按可执行文件的路径记录，`tccutil` 仍以状态 0 退出却不删除任何记录，
/// 因此退出状态不能说明记录已被删除。
///
/// 调用方必须确认该授权已经失效或尚未授予：屏幕录制授予之后要到重新打开 QyWork 才生效，
/// 在此之前清除会删除刚授予的授权。失败只写日志，用户仍可在系统设置中手动删除。
pub fn reset(identifier: &str, service: &str) {
    match Command::new("/usr/bin/tccutil")
        .args(["reset", service, identifier])
        .output()
    {
        Ok(out) if out.status.success() => {
            log::info!("已执行 tccutil reset {service} {identifier}")
        }
        Ok(out) => log::warn!(
            "清除 {identifier} 的 {service} 授权记录失败：{} {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        ),
        Err(e) => log::warn!("无法运行 tccutil：{e}"),
    }
}

type CFTypeRef = *const c_void;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFBooleanTrue: CFTypeRef;
    static kCFBooleanFalse: CFTypeRef;
    static kCFTypeDictionaryKeyCallBacks: u8;
    static kCFTypeDictionaryValueCallBacks: u8;
    fn CFDictionaryCreate(
        allocator: CFTypeRef,
        keys: *const CFTypeRef,
        values: *const CFTypeRef,
        count: isize,
        key_callbacks: *const u8,
        value_callbacks: *const u8,
    ) -> CFTypeRef;
    fn CFRelease(value: CFTypeRef);
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    static kAXTrustedCheckOptionPrompt: CFTypeRef;
    fn AXIsProcessTrustedWithOptions(options: CFTypeRef) -> bool;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGRequestScreenCaptureAccess() -> bool;
}

/// 以 `AXIsProcessTrustedWithOptions` 查询辅助功能授权；`prompt` 为真时由系统弹出授权提示。
pub fn accessibility_trusted(prompt: bool) -> bool {
    // SAFETY: 键与值都是 CoreFoundation 导出的常量，字典以 CFType 回调创建，用后释放。
    unsafe {
        let keys = [kAXTrustedCheckOptionPrompt];
        let values = [if prompt { kCFBooleanTrue } else { kCFBooleanFalse }];
        let options = CFDictionaryCreate(
            std::ptr::null(),
            keys.as_ptr(),
            values.as_ptr(),
            1,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        );
        let trusted = AXIsProcessTrustedWithOptions(options);
        CFRelease(options);
        trusted
    }
}

/// 以 `CGRequestScreenCaptureAccess` 请求屏幕录制授权。
pub fn request_screen_capture() -> bool {
    // SAFETY: 无参数。
    unsafe { CGRequestScreenCaptureAccess() }
}

/// 向系统登记 QyWork 需要 `service`（`SERVICES` 之一）授权，使 QyWork 以关闭状态出现在系统设置的列表中。
///
/// 2026-12-03 在 macOS 26 arm64 与 macOS 15 x86_64 上实测（整包临时签名、经 LaunchServices 启动）：
/// - 辅助功能：不带提示的查询即写入一条关闭的记录，屏幕上没有任何窗口；带提示时另弹「Accessibility Access」。
/// - 屏幕录制：只有请求才写入记录，并且必然弹出系统的「Screen Recording」提示（「打开系统设置」「拒绝」）。
/// 已有记录时系统不再提示，调用方先 `reset`。
pub fn request(service: &str) {
    let granted = match service {
        "Accessibility" => accessibility_trusted(false),
        "ScreenCapture" => request_screen_capture(),
        _ => return,
    };
    log::info!("已向系统登记 {service} 授权请求 granted={granted}");
}

/// 运行中的应用包是否没有开发者团队标识，即未经 Apple 证书签名。只有这样的安装包，授权会在更新后失效；
/// 以 Apple 证书签名的版本之间授权保留，更新时不得清除。无法判定时按已签名处理，不清除。
pub fn grants_lost_on_update() -> bool {
    // 可执行文件位于 `<应用包>/Contents/MacOS/`。
    let Some(bundle) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.ancestors().nth(3).map(Path::to_path_buf))
    else {
        return false;
    };
    match Command::new("/usr/bin/codesign").arg("-dv").arg(&bundle).output() {
        // 签名信息写在标准错误。应用包整体没有签名时 codesign 报告 not signed 并以非零状态退出。
        Ok(out) => !has_team(&String::from_utf8_lossy(&out.stderr)),
        Err(e) => {
            log::warn!("无法读取应用包的签名：{e}");
            false
        }
    }
}

/// `codesign -dv` 的输出中是否有开发者团队标识。
fn has_team(codesign_output: &str) -> bool {
    codesign_output
        .lines()
        .filter_map(|line| line.strip_prefix("TeamIdentifier="))
        .any(|team| team != "not set")
}

#[cfg(test)]
mod tests {
    use super::has_team;

    /// 三种输出：Apple 证书签名、临时签名、应用包整体没有签名。
    #[test]
    fn only_a_team_identifier_counts_as_signed() {
        assert!(has_team(
            "Identifier=dev.qywork.desktop\nTeamIdentifier=AB12CD34EF\nSealed Resources version=2"
        ));
        assert!(!has_team(
            "Identifier=dev.qywork.desktop\nSignature=adhoc\nTeamIdentifier=not set"
        ));
        assert!(!has_team("/Applications/QyWork.app: code object is not signed at all"));
    }
}
