//! 后台渲染窗口：不显示、不取得焦点、不出现在任务栏的窗口，加载 `render.html`，以自研引擎渲染 Office 文件的页面。
//!
//! 页面向 sidecar 领取渲染任务（`/api/render/*`），地址与令牌经与主窗口相同的初始化脚本注入；不使用外壳的 IPC。
//! 窗口随主窗口创建、随进程退出，关闭主窗口（隐藏到托盘）时保留，智能体在后台运行时同样可以查看页面。

use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};

pub const LABEL: &str = "render";

pub fn build(app: &AppHandle, script: &str) -> tauri::Result<()> {
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("render.html".into()))
        .title("QyWork 渲染")
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .inner_size(800.0, 600.0)
        // 不显示的窗口中 WKWebView 默认限制并暂停页面的任务：macOS 持续集成中一页 PPT 需 14 秒，Word 交回第 1 页后
        // 90 秒没有进展。关闭该限制（macOS 14 起生效；其他平台忽略此项）。
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        .initialization_script(script);
    // 与主窗口共用用户数据目录，环境参数必须完全相同，见 `shell_browser_args`。
    #[cfg(windows)]
    let builder = builder.additional_browser_args(&crate::shell_browser_args());
    #[cfg(all(windows, not(feature = "custom-protocol")))]
    let builder = match crate::dev_webview_dir(app) {
        Some(dir) => builder.data_directory(dir),
        None => builder,
    };
    builder.build()?;
    Ok(())
}
