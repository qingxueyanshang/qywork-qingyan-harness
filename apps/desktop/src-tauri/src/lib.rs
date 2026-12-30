//! QyWork 桌面外壳。
//!
//! **这一层不持有任何业务状态。** 会话、账本、权限、缓存全部位于 `qy serve`；
//! Tauri 只负责原生窗口与 sidecar 的生命周期。
//!
//! 易错点：不要为节省一次 localhost 往返而在本层放置数据库或缓存。外壳一旦保存状态即形成
//! 第二本账，两本账会逐渐不一致，且不一致难以发现。
//!
//! WebView 同样不通过 Tauri IPC 获取业务数据，而是直接连接 `qy serve` 的 WebSocket，
//! 与手机端使用完全相同的协议，因此在结构上不会出现桌面端支持而手机端不支持的能力差异。
//!
//! **本机进程能力通过 IPC 提供。** 终端（`terminal.rs`）的 PTY 是本机进程
//! 与一对操作系统句柄，无法跨网络传递，手机端不可能具备；放入 sidecar 等于把「在本机
//! 运行任意命令」开放到局域网。新增此类例外前，须说明该能力为何**在结构上**
//! 无法提供给另一端，而不只是在本层实现更简单。
//! 安装更新（`updater.rs`）由外壳校验安装包并退出当前进程，远程 Web 不提供此入口。

mod attachments;
mod browser;
/// 对外可见：端到端夹具（`examples/desktop-host.rs`）必须链接本宿主实现。
/// 测试一份副本等于测试另一段代码。
pub mod desktop;
#[cfg(target_os = "linux")]
mod edge_resize;
mod exit;
mod hostkey;
mod logfile;
mod pet;
mod render;
mod restart;
mod sidecar;
#[cfg(windows)]
mod single_instance;
mod skill_source;
mod startup;
mod support;
#[cfg(target_os = "macos")]
mod tcc;
mod terminal;
mod updater;
mod web_patch;
mod ws;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// 浏览器页与终端会话共用的创建序号。
///
/// 界面的页签栏由这两份清单合并生成，两份清单各自异步返回；跨类型可比较的创建顺序
/// 只有本进程能够提供，`bt_N` 与 `terminal-N` 是两个互不相关的计数。
static CREATED_SEQ: AtomicU64 = AtomicU64::new(0);

/// 分配一个创建序号，从 1 开始，本进程内不重复。
///
/// **只在资源首次创建时分配。** 已存在的 id 重新接入时序号不变：序号表示创建顺序，
/// 而不是本次接入的顺序。
pub(crate) fn next_created_seq() -> u64 {
    CREATED_SEQ.fetch_add(1, Ordering::Relaxed) + 1
}

/// 运行时日志写入 stderr 与 `logs/qywork.log`，最后一条 error 保留给启动失败对话框。
///
/// tauri 运行时把窗口创建失败只写入 `log::error!` 后仍按成功返回（`build()` 仍为 Ok），
/// 没有 logger 时该日志丢失：进程只保留托盘图标运行，不出现任何窗口。
///
/// release 使用 `windows_subsystem = "windows"`，stderr 不可见；日志文件是唯一保留下来的记录。
struct ShellLog;

static LOGGER: ShellLog = ShellLog;
static LAST_ERROR: parking_lot::Mutex<Option<String>> = parking_lot::Mutex::new(None);

impl log::Log for ShellLog {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= log::Level::Info
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let line = format!(
            "{} {:<5} [{}] {}",
            logfile::utc_now(),
            record.level(),
            record.target(),
            record.args()
        );
        eprintln!("{line}");
        if record.level() == log::Level::Error {
            *LAST_ERROR.lock() = Some(format!("{}: {}", record.target(), record.args()));
        }
        logfile::append(&line);
    }

    fn flush(&self) {}
}

/// 选择一个目录作为工作区。
///
/// 目录选择器只能在本层实现：WebView 中没有真实文件系统，
/// 而新建项目即选择一个已存在的目录。
#[tauri::command]
async fn pick_workspace(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tauri::async_runtime::channel(1);
    app.dialog().file().pick_folder(move |folder| {
        let _ = tx.blocking_send(folder);
    });
    let mut rx = rx;
    let picked = rx.recv().await.flatten();
    Ok(picked.map(|p| p.to_string()))
}

/// 选择文件，支持多选。
///
/// 与 `pick_workspace` 分为两条命令而不是增加参数：目录选择器与文件选择器在
/// 三个平台上是两个不同的系统对话框，调用方无法从结果判断使用的是哪一种。
///
/// **必须支持多选**：浏览器端的 `<input multiple>` 可一次选择多个文件，
/// 桌面端只支持单选会使同一个按钮在两端行为不一致。取消时返回空数组：取消不是错误。
#[tauri::command]
async fn pick_files(app: AppHandle) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tauri::async_runtime::channel(1);
    app.dialog().file().pick_files(move |files| {
        let _ = tx.blocking_send(files);
    });
    let mut rx = rx;
    let picked = rx.recv().await.flatten().unwrap_or_default();
    Ok(picked.into_iter().map(|p| p.to_string()).collect())
}

/// 通过系统保存对话框写入一份会话诊断文件。
///
/// 会话内容由 sidecar 的 HTTP 接口生成；外壳只接收已生成的字节并由用户决定
/// 保存位置，不读取数据库，也不持有第二份会话状态。取消不是错误，返回 `None`。
#[cfg(desktop)]
#[tauri::command]
async fn save_session_export(
    app: AppHandle,
    file_name: String,
    contents: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tauri::async_runtime::channel(1);
    app.dialog()
        .file()
        .add_filter("QyWork 会话诊断", &["json"])
        .set_file_name(file_name)
        .save_file(move |file| {
            let _ = tx.blocking_send(file);
        });
    let mut rx = rx;
    let Some(file) = rx.recv().await.flatten() else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, contents).map_err(|e| format!("写入失败：{e}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// 手机端不经由 Tauri 外壳保存，前端使用浏览器下载；保留同名命令仅为使移动端构建完整。
#[cfg(mobile)]
#[tauri::command]
async fn save_session_export(
    _app: AppHandle,
    _file_name: String,
    _contents: String,
) -> Result<Option<String>, String> {
    Err("移动端请使用浏览器下载".into())
}

/// 窗口控制。
///
/// 关闭系统装饰后，最小化 / 最大化 / 关闭三个操作没有其他入口，
/// 必须由前端调用。**只实现这三个**：还原、置顶、透明度等操作系统标题栏
/// 同样不提供，不在此增加。
///
/// 使用 Tauri 命令而不是在前端引入 `@tauri-apps/api`：本项目的前端是
/// 桌面与手机共用的同一份代码，引入一个仅桌面可用的包，
/// 会使手机端构建中包含一段永不执行的代码。
#[tauri::command]
fn window_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: tauri::Window) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if maximized {
        window.unmaximize().map_err(|e| e.to_string())?;
    } else {
        window.maximize().map_err(|e| e.to_string())?;
    }
    Ok(!maximized)
}

#[tauri::command]
fn window_close(window: tauri::Window) -> Result<(), String> {
    // close() 触发 `WindowEvent::CloseRequested`，由 `run()` 中的处理把窗口隐藏到托盘。
    // 不要改为 hide()：它会使关闭按钮与 Alt+F4 经由两条不同的路径。
    // 也不要改为 destroy()：它绕过 CloseRequested，直接销毁窗口。
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_is_maximized(window: tauri::Window) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

/// 主窗口的**唯一**构造点。
///
/// 启动与切换工作区都要创建该窗口，外壳属性必须完全一致。分两处编写时，
/// 任一处遗漏 `decorations(false)` 都会使系统标题栏与前端渲染的顶栏同时出现，
/// 且不会报错，只出现在其中一条路径上。
///
/// `decorations(false)`：标题栏由前端渲染。
///
/// 系统标题栏的底色由 Windows 决定，应用无法修改，而应用内顶栏为灰色，
/// 保留系统标题栏会在窗口顶部形成两条颜色不同的横条。
///
/// 代价：关闭装饰后，**拖动与双击最大化须由前端实现**
/// （`data-tauri-drag-region`），窗口按钮也由前端渲染。
/// 系统的贴边分屏（Win+方向键 / 拖动到屏幕边缘）仍然可用，
/// 因为窗口本身仍是普通窗口，只是不绘制非客户区。
///
/// `shadow(false)`：**投影与边框线在 tao 中由同一个开关控制**，因此该开关只能
/// 用于去除边框线，投影须另行恢复，见 `extend_frame_for_shadow`。
fn build_main_window(app: &AppHandle, script: &str) -> tauri::Result<()> {
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("QyWork")
        .decorations(false)
        .shadow(false)
        .inner_size(1280.0, 820.0)
        // 最窄宽度 = 左栏 232（`--sidebar-w`）+ 会话区 510（`--chat-min`）
        // + 右侧面板 337（`PANEL_MIN`），即三列同时取得各自下限所需的宽度。
        // 窗口更窄时布局不会错乱（会话区先收缩到 `--chat-hard-min`，见 shell.css 的
        // `--chat-floor`），但 `--chat-min` 不再成立。上述三个数值修改时，须同步修改此处。
        .min_inner_size(1079.0, 480.0)
        .center()
        .initialization_script(script);

    #[cfg(windows)]
    let window = window.additional_browser_args(&shell_browser_args());
    #[cfg(windows)]
    let window = match shell_webview_dir(app) {
        Some(dir) => window.data_directory(dir),
        None => window,
    };
    let window = window.build()?;

    // `build()` 返回 Ok 不代表窗口存在：运行时把创建失败写入日志后仍返回 Ok。
    // 任一 getter 返回错误即表示窗口未创建，原因见 `ShellLog` 保留的日志。
    if window.is_visible().is_err() {
        let reason = LAST_ERROR
            .lock()
            .take()
            .unwrap_or_else(|| "运行时未给出原因".to_owned());
        return Err(anyhow::anyhow!("主窗口创建失败：{reason}").into());
    }

    // 无装饰窗口四边的缩放边框由 Tauri 在创建主 WebView 时添加，但 `unstable` 特性下主
    // WebView 按子视图创建，该分支不添加。Windows 上 `set_resizable` 的处理对无装饰窗口会补加，
    // 已添加时直接返回；Linux 上运行时没有补加的入口，由 `edge_resize` 处理。
    // 不要删除这两处：删除后窗口四边无法拖动，且不报任何错误。
    #[cfg(windows)]
    if let Err(e) = window.set_resizable(true) {
        log::warn!("窗口缩放边框未添加：{e}");
    }
    #[cfg(target_os = "linux")]
    edge_resize::attach(&window);

    #[cfg(windows)]
    extend_frame_for_shadow(&window);

    Ok(())
}

/// 共用用户数据目录的 WebView 必须使用完全相同的环境参数，否则 WebView2 返回
/// ERROR_INVALID_STATE (0x8007139F)。启动窗口与主窗口都从此处取得参数。
#[cfg(windows)]
pub(crate) fn shell_browser_args() -> String {
    // 保留 wry 默认禁用项；语音识别使用既有服务端点。
    let args = String::from(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,msSpeechRecognitionServiceUseCetoService",
    );
    // 只在开发构建中开启 CDP；安装版不读取该变量，不包含调试端口。
    let port = std::env::var("QYWORK_WEBVIEW_DEBUG_PORT")
        .ok()
        .filter(|_| tauri::is_dev())
        .and_then(|p| p.parse::<u16>().ok());
    match port {
        Some(port) => format!("{args} --remote-debugging-port={port}"),
        None => args,
    }
}

/// 外壳窗口的 WebView2 用户数据目录。启动窗口、主窗口、宠物窗口与渲染窗口都经此取得，须使用同一个目录，
/// 因此进程内只选择一次。
///
/// 同时运行的 QyWork 进程不能共用目录。共用时，后启动的一方的外壳页面运行在先启动的一方的 WebView2
/// 浏览器进程中：先启动的一方退出（重启开发外壳、关掉先打开的安装版），另一方的窗口随即失去页面而显示为
/// 透明，最小化与还原时日志记录 `failed to autoresize webview`（0x8007139F），只能重启恢复；启动参数不同时
/// 后启动的一方创建 WebView 即失败（0x80010108 与 0x8007139F）。因此开发构建与安装版使用不同的目录，
/// 同一种构建的第二个进程改用备用目录（`claim_shell_webview_dir`）。外壳目录只保存界面的本机设置，
/// 改用备用目录只使这些设置与第一个进程分开，不像内置浏览器那样把登录状态留在另一份目录中。
///
/// 安装版使用 `EBWebView-dev`：此前的安装版都使用这个目录，用户的主题、字号、宠物位置与面板记录保存在其中，
/// 改用其他目录会把这些设置重置。开发构建由 `tauri::is_dev()` 判断，不要改用本 crate 的 `custom-protocol`
/// 特性：`tauri build` 打开的是 `tauri/custom-protocol`，不打开该特性，按该特性判断时安装版被当作开发构建。
///
/// 不要改用环境变量 `WEBVIEW2_USER_DATA_FOLDER`：它覆盖进程内全部 WebView 的目录，
/// 包括内置浏览器单独指定的配置目录（`browser/webview2.rs`），而内置浏览器的启动参数与外壳不同。
#[cfg(windows)]
pub(crate) fn shell_webview_dir(app: &AppHandle) -> Option<PathBuf> {
    // 占用锁随进程存续一直持有，进程退出时由系统释放。
    static CLAIMED: std::sync::OnceLock<Option<(PathBuf, Option<browser::profile::ProfileLock>)>> =
        std::sync::OnceLock::new();
    CLAIMED
        .get_or_init(|| {
            let name = if tauri::is_dev() {
                "EBWebView-source"
            } else {
                "EBWebView-dev"
            };
            let base = app.path().app_local_data_dir().ok()?;
            Some(claim_shell_webview_dir(&base.join(name), SHELL_WEBVIEW_SLOTS))
        })
        .as_ref()
        .map(|(dir, _)| dir.clone())
}

/// 同一种构建中各用一个外壳目录的进程数上限，超出该数量的进程退回第一个目录。
#[cfg(windows)]
const SHELL_WEBVIEW_SLOTS: usize = 8;

/// 依次尝试 `primary`、`primary-2`、`primary-3`……，取得第一个未被其他 QyWork 进程占用的目录及其占用锁。
/// 调用方须在使用该目录期间一直持有返回的锁。全部被占用或无法加锁时退回 `primary` 且不持有锁：
/// 与占用者共用浏览器进程，窗口照常创建。
#[cfg(windows)]
fn claim_shell_webview_dir(
    primary: &std::path::Path,
    slots: usize,
) -> (PathBuf, Option<browser::profile::ProfileLock>) {
    for slot in 1..=slots {
        let dir = if slot == 1 {
            primary.to_path_buf()
        } else {
            let mut name = primary.file_name().unwrap_or_default().to_owned();
            name.push(format!("-{slot}"));
            primary.with_file_name(name)
        };
        match browser::profile::lock(&dir) {
            Ok(Some(lock)) => {
                if slot > 1 {
                    log::info!("外壳 WebView 目录已被另一个 QyWork 进程占用，本进程使用 {}", dir.display());
                }
                return (dir, Some(lock));
            }
            Ok(None) => continue,
            Err(e) => {
                log::warn!("外壳 WebView 目录无法加锁，使用 {}：{e}", primary.display());
                return (primary.to_path_buf(), None);
            }
        }
    }
    log::warn!("{slots} 个外壳 WebView 目录都已被占用，与其他进程共用 {}", primary.display());
    (primary.to_path_buf(), None)
}

/// 先给出可取消的等待窗口。业务页面仍只在取得后台就绪回执后加载。
fn build_startup_window(app: &AppHandle) -> tauri::Result<()> {
    let window = WebviewWindowBuilder::new(app, "startup", WebviewUrl::App("startup.html".into()))
        .title("QyWork 正在启动")
        .inner_size(420.0, 190.0)
        .resizable(false)
        .maximizable(false)
        .center();
    #[cfg(windows)]
    let window = window.additional_browser_args(&shell_browser_args());
    #[cfg(windows)]
    let window = match shell_webview_dir(app) {
        Some(dir) => window.data_directory(dir),
        None => window,
    };
    let window = window.build()?;
    if window.is_visible().is_err() {
        let reason = LAST_ERROR
            .lock()
            .take()
            .unwrap_or_else(|| "运行时未给出原因".to_owned());
        return Err(anyhow::anyhow!("启动窗口创建失败：{reason}").into());
    }
    Ok(())
}

/// 在主线程完成窗口交接，避免用户取消与主窗口创建交错；窗口创建也不能阻塞异步运行时。
fn finish_startup(
    app: &AppHandle,
    info: sidecar::SidecarInfo,
    host_key: Option<String>,
) -> anyhow::Result<()> {
    // 业务页面首帧即需要令牌，因此在创建主窗口时注入，不能先加载再异步补充。
    // tauri.conf.json 的 app.windows 保持为空，窗口只由外壳创建一次。
    let script = sidecar::init_script(&info, &sidecar::app_origin(app));
    app.manage(info.clone());
    build_main_window(app, &script)?;
    // 渲染窗口创建失败不阻止启动：查看页面随后答复渲染窗口未响应，其余功能不受影响。
    if let Err(e) = render::build(app, &script) {
        log::warn!("后台渲染窗口创建失败：{e}");
    }
    #[cfg(desktop)]
    build_tray(app)?;
    updater::start(app, &info);

    // 宿主必须在主窗口之后启动：Windows 的浏览器宿主把子 WebView 附加在主窗口下。
    if let Some(key) = host_key {
        #[cfg(desktop)]
        browser::start(app, info.port, key.clone());
        desktop::start(app, info.port, key);
    }
    if let Some(window) = app.get_webview_window("startup") {
        // destroy 不触发 CloseRequested，避免把成功交接当作用户取消。
        window.destroy()?;
    }
    Ok(())
}

/// 托盘图标。关闭按钮只隐藏主窗口，进程经由托盘退出。
///
/// 左键单击与菜单「打开」都只显示已存在的主窗口，不重建窗口。
/// 「退出」调用 `app.exit(0)`，它触发 `RunEvent::ExitRequested`，sidecar 与终端的清理
/// 由该事件开始（`exit.rs`）。不要改为 `std::process::exit`：它会绕过清理，使 qy 成为孤儿进程。
#[cfg(desktop)]
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("tauri.conf.json 的 bundle.icon 为空，托盘没有图标"))?;
    let open = MenuItem::with_id(app, "open", "打开", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    TrayIconBuilder::new()
        .icon(icon)
        .tooltip("QyWork")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main_window(app, "从托盘打开"),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle(), "从托盘打开");
            }
        })
        .build(app)?;
    Ok(())
}

/// 显示主窗口：从托盘隐藏、最小化中恢复并设为前台。`how` 只用于日志，记为「主窗口{how}」。
#[cfg(desktop)]
fn show_main_window(app: &AppHandle, how: &str) {
    // 必须按窗口获取，不能按 webview window 获取：浏览器宿主为主窗口添加子 webview 后，
    // 同一窗口下的 webview label 不再唯一，`get_webview_window` 恒返回 None。
    let Some(window) = app.get_window("main") else {
        return;
    };
    log::info!("主窗口{how}");
    let shown = window
        .show()
        .and_then(|()| window.unminimize())
        .and_then(|()| window.set_focus());
    if let Err(e) = shown {
        log::error!("主窗口显示失败：{e}");
    }
    pet::main_visibility(app);
}

/// 再次启动 QyWork 时显示已在运行的窗口（`single_instance`）。主窗口尚未创建（仍在启动）时显示启动窗口。
#[cfg(windows)]
fn show_existing_window(app: &AppHandle) {
    if app.get_window("main").is_some() {
        show_main_window(app, "因再次启动而打开");
        return;
    }
    if let Some(window) = app.get_window("startup") {
        if let Err(e) = window.unminimize().and_then(|()| window.set_focus()) {
            log::error!("启动窗口显示失败：{e}");
        }
    }
}

/// 为窗口恢复投影，但**不**恢复边框线。
///
/// tao 对「无装饰 + 投影」的实现：在 `WM_NCCALCSIZE` 中为左、右、下各保留
/// `SM_CXSIZEFRAME + SM_CXPADDEDBORDER` 像素的非客户区，由系统绘制。投影与 1px 的
/// 系统边框色细线都由这块非客户区绘制，二者共用同一块像素与同一个开关。
/// 上边保留 0（`calculate_insets_for_dpi` 的 Win10 分支 `top_inset = 0`，Win11 为非零），
/// 因此细线只出现在左、右、下三条边。
///
/// `shadow(false)` 使 `WM_NCCALCSIZE` 不再保留这块非客户区，客户区覆盖整个窗口矩形，
/// 细线与投影同时消失。tao 从未调用 `DwmExtendFrameIntoClientArea`，
/// 因此在 tao 层没有其他实现方式。
///
/// 本函数在客户区已覆盖整个窗口的前提下，手动把 DWM 的窗口框向客户区内扩展 1px。
/// 窗口存在扩展进客户区的框时 DWM 即绘制投影，而该 1px 位于客户区内，被不透明的
/// WebView 覆盖，不可见。这是实现「有投影、无边框线」的唯一方式。
///
/// **仅在 Windows 上编译**：macOS 与 Linux 的无装饰窗口自带投影。
/// 失败只影响投影，不阻止启动：投影不应成为应用启动的前提。
#[cfg(windows)]
fn extend_frame_for_shadow(window: &tauri::WebviewWindow) {
    use windows::Win32::Graphics::Dwm::DwmExtendFrameIntoClientArea;
    use windows::Win32::UI::Controls::MARGINS;

    let Ok(hwnd) = window.hwnd() else {
        log::warn!("无法取得窗口句柄，投影未启用");
        return;
    };
    let margins = MARGINS {
        cxLeftWidth: 0,
        cxRightWidth: 0,
        cyTopHeight: 1,
        cyBottomHeight: 0,
    };
    if let Err(e) = unsafe { DwmExtendFrameIntoClientArea(hwnd, &margins) } {
        log::warn!("窗口投影未启用：{e}");
    }
}

/// 启动失败的唯一终态：弹出对话框，再以非 0 退出码结束进程。
///
/// **setup 钩子中的错误必须在钩子内部交给本函数，不能返回 `Err`。** tauri 收到 `Err`
/// 即执行 `panic!("Failed to setup app")`，而 release 下 `panic = "abort"` 且
/// `windows_subsystem = "windows"`（没有控制台）：进程无提示地退出，
/// 而 sidecar 缺失、被安全软件删除、在输出令牌前退出正是最常见的
/// 一类启动故障。对话框不依赖 WebView，覆盖窗口创建之前的阶段。
fn fatal_exit(error: &(dyn std::error::Error + 'static)) -> ! {
    // 失败对话框显示期间再次启动的进程照常启动，不等待用户关闭对话框。
    #[cfg(windows)]
    single_instance::give_up();
    startup::report_and_show(error);
    std::process::exit(1);
}

/// 在系统文件管理器中定位一个目录。
///
/// 使用 Rust 侧的 `OpenerExt`，**不**向 WebView 授予 `opener:*` 权限。
/// ACL 只拦截 IPC 层，Rust 直接调用不经过该层，因此 `capabilities/default.json`
/// 不添加 `opener:*` 权限（与 `pick_workspace` 使用 dialog 的做法相同）。
///
/// 只接受本机已存在的目录（CLAUDE.md E）：路径来自本机账本中的项目记录，
/// 但仍按外部输入校验一次：不存在时明确报错，不静默忽略。
#[tauri::command]
fn reveal_workspace(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(format!("不是目录：{path}"));
    }
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

/// 在系统文件管理器中选中已存在的文件，不启动文件关联的程序。
#[tauri::command]
fn reveal_file(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let file = PathBuf::from(&path);
    if !file.is_absolute() {
        return Err("需要文件的绝对路径".to_string());
    }
    if !file.is_file() {
        return Err(format!("文件不存在或不是普通文件：{path}"));
    }
    app.opener()
        .reveal_item_in_dir(file)
        .map_err(|e| e.to_string())
}

/// 打开系统设置中授予电脑控制某项前提条件的页面。`grant` 是 worker 上报的缺失项名称。
///
/// 页面地址由此处按名称查表，不接受前端提供的地址：允许 WebView 使本进程打开任意 URL，等于
/// 允许它启动任意 URL scheme 的处理程序。只有 macOS 有对应的设置页，其他平台一律报错。
///
/// 先清除 QyWork 在该项下的授权记录（`tcc::reset`），再重新登记（`tcc::request`）：界面只在该项缺失时
/// 提供本命令，此时系统设置中的 QyWork 若显示为允许，即是旧版本留下的失效记录。登记后 QyWork 以关闭状态
/// 出现在列表中，用户只需打开开关。辅助功能的登记不弹窗，由本命令打开设置页；屏幕录制的登记必然
/// 弹出系统的授权提示，其中的「打开系统设置」通往同一页面，本命令不再另外打开，以免两个窗口叠在一起。
#[tauri::command]
fn desktop_open_settings(app: AppHandle, grant: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let (pane, _service) = match grant.as_str() {
        "accessibility" if cfg!(target_os = "macos") => (
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"),
            "Accessibility",
        ),
        "screen_recording" if cfg!(target_os = "macos") => (None, "ScreenCapture"),
        _ => return Err(format!("{grant} 没有对应的系统设置页")),
    };
    #[cfg(target_os = "macos")]
    {
        tcc::reset(&app.config().identifier, _service);
        tcc::request(_service);
    }
    match pane {
        Some(pane) => app
            .opener()
            .open_url(pane, None::<&str>)
            .map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// 宿主连接的凭据，同一份用于浏览器与电脑控制两条路径。
///
/// 发布版由本进程生成，并经标准输入交给本进程启动的 sidecar；开发版的 sidecar 由
/// `scripts/dev.ts` 启动，凭据由该脚本生成并经环境变量交给本进程，由 `sidecar::take_dev_launch` 取得。
/// 两种模式使用同一条宿主路径。
///
/// 三个平台都需要：桌面宿主与浏览器宿主均不限平台。
fn host_key(dev: Option<&sidecar::DevLaunch>) -> Option<String> {
    match dev {
        Some(dev) => dev.host_key.clone(),
        None => Some(hostkey::new_host_key()).filter(|v| !v.is_empty()),
    }
}

/// 不向 WebView 注入初始化脚本的插件，其余行为转发给被包装的插件。
///
/// Tauri 把插件的初始化脚本注入每个 WebView，包括内置浏览器的页。shell 与 opener 的脚本取消
/// `target="_blank"` 链接的点击（opener 另含按住 Ctrl 或 Shift 的点击），改为调用未授权给任何 WebView 的命令，
/// 网页中的这类链接因此没有任何效果。dialog 的脚本把 `window.alert` 与 `window.confirm` 改为调用同样未授权的命令，
/// 网页中的 `confirm()` 不显示对话框而返回 Promise，按真值判断时等同于确定。
/// `Plugin` 新增方法时须在此处转发，否则被包装插件的该项行为不生效。
struct WithoutScript<P>(P);

impl<R: tauri::Runtime, P: tauri::plugin::Plugin<R>> tauri::plugin::Plugin<R> for WithoutScript<P> {
    fn name(&self) -> &'static str {
        self.0.name()
    }

    fn initialize(
        &mut self,
        app: &AppHandle<R>,
        config: serde_json::Value,
    ) -> Result<(), Box<dyn std::error::Error>> {
        self.0.initialize(app, config)
    }

    fn window_created(&mut self, window: tauri::Window<R>) {
        self.0.window_created(window)
    }

    fn webview_created(&mut self, webview: tauri::Webview<R>) {
        self.0.webview_created(webview)
    }

    fn on_navigation(&mut self, webview: &tauri::Webview<R>, url: &tauri::Url) -> bool {
        self.0.on_navigation(webview, url)
    }

    fn on_page_load(
        &mut self,
        webview: &tauri::Webview<R>,
        payload: &tauri::webview::PageLoadPayload<'_>,
    ) {
        self.0.on_page_load(webview, payload)
    }

    fn on_event(&mut self, app: &AppHandle<R>, event: &RunEvent) {
        self.0.on_event(app, event)
    }

    fn extend_api(&mut self, invoke: tauri::ipc::Invoke<R>) -> bool {
        self.0.extend_api(invoke)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 只能安装一次；安装失败（已有其他 logger）时沿用已有的 logger。
    if log::set_logger(&LOGGER).is_ok() {
        log::set_max_level(log::LevelFilter::Info);
    }
    // release 下 `panic = "abort"` 且没有控制台：panic 的位置与原文只写入 stderr，随进程一起丢失，
    // 界面上表现为应用无提示地退出（闪退）。写入日志后再交给默认处理。
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        log::error!("panic thread={} {info}", thread.name().unwrap_or("<unnamed>"));
        default_hook(info);
    }));
    log::info!("QyWork 启动 version={} pid={}", env!("CARGO_PKG_VERSION"), std::process::id());
    // 在启动任何线程之前读取，读取时从环境中移除凭据，见 `take_dev_launch`。
    let dev = tauri::is_dev().then(sidecar::take_dev_launch);
    // 安装版的单实例，见 `single_instance.rs`。必须在创建任何窗口与后台进程之前：交给已在运行的进程时本进程直接退出。
    #[cfg(windows)]
    if !tauri::is_dev() {
        single_instance::claim_or_hand_over();
    }

    /*
     * 这三个插件供 **Rust 侧**使用，不供 WebView 中的 JS 使用。
     *
     * 因此 `capabilities/default.json` 中除本应用的命令外，只保留 `core:default` 与拖动标题栏两条。
     * **不要向 capability 中添加 `shell:allow-spawn`、`dialog:allow-open/save`、
     * `opener:allow-open-url`、devtools 切换等条目**：它们都没有前端调用方
     * （`apps/web` 中没有 `@tauri-apps` 依赖，只经由 `__TAURI_INTERNALS__`
     * 调用本 crate 注册的命令），唯一能使用它们的主体是被注入的脚本。
     * 其中 `shell:allow-spawn` 的 `--host` 校验放行 `0.0.0.0`、`--cwd` 校验为 `.+`，
     * 一次 XSS 即可另行启动一个把任意目录暴露到局域网的 qy。
     *
     * 删除授权不影响此处：ACL 只拦截 IPC 层（插件的 `commands.rs`），
     * `ShellExt::sidecar()` 与 `app.dialog()` 都是 Rust 直接调用，不经过该层。
     */
    tauri::Builder::default()
        .manage(updater::owner())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(WithoutScript(tauri_plugin_shell::init()))
        .plugin(WithoutScript(tauri_plugin_dialog::init()))
        .plugin(WithoutScript(tauri_plugin_opener::init()))
        .manage(sidecar::SidecarHandle::default())
        .manage(terminal::TerminalHandle::default())
        .manage(attachments::DroppedFiles::default())
        .on_page_load(attachments::release_on_reload)
        .on_webview_event(|webview, event| {
            if let tauri::WebviewEvent::DragDrop(drop) = event {
                attachments::record_drop(webview.app_handle(), webview.label(), drop);
            }
        })
        .invoke_handler(tauri::generate_handler![
            updater::app_update,
            pick_workspace,
            pick_files,
            attachments::open_dropped_file,
            attachments::read_dropped_file,
            attachments::begin_file_save,
            attachments::write_file_chunk,
            attachments::finish_file_save,
            skill_source::list_skill_sources,
            save_session_export,
            support::save_support_file,
            reveal_workspace,
            reveal_file,
            desktop_open_settings,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_is_maximized,
            terminal::terminal_open,
            terminal::terminal_list,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            browser::commands::browser_tabs,
            browser::commands::browser_open,
            browser::commands::browser_close,
            browser::commands::browser_navigate,
            browser::commands::browser_zoom,
            browser::commands::browser_activate,
            browser::commands::browser_layout,
            pet::pet_window_show,
            pet::pet_window_hide,
            pet::pet_window_resize,
            pet::pet_box_place,
            pet::pet_open_main,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let workspace = resolve_workspace();
            let host_key = host_key(dev.as_ref());
            let dev_sidecar = dev.and_then(|dev| dev.sidecar);
            if let Err(error) = build_startup_window(&handle) {
                fatal_exit(&error);
            }
            // 从此开始再次启动可以交给本进程：至少有启动窗口可以显示。
            #[cfg(windows)]
            single_instance::serve(&handle, show_existing_window);
            // setup 必须返回，使启动窗口可以重绘、关闭。后台创建进程或等待回执耗时再长，
            // 也不占用 UI 线程；关闭窗口通过 SidecarHandle 的 stopping 终态取消启动。
            tauri::async_runtime::spawn(async move {
                // devUrl 模式下页面是 Vite 中的源码，
                // 后端只能是 dev.ts 从同一源码树启动的进程；`bin/qy` 是上一次
                // build:agent 的产物，在此处 spawn 它会使源码页面连接上一次构建的后端。
                // 安装版只启动内置服务，界面补丁须与本机构建号一致。
                let info = if tauri::is_dev() {
                    dev_sidecar.ok_or_else(|| {
                        anyhow::anyhow!(
                            "开发模式缺少 QYWORK_TOKEN / QYWORK_PORT，请通过 bun run dev 启动"
                        )
                    })
                } else {
                    // 空串表示未显式指定，由服务端决定打开哪个项目。
                    let arg = workspace
                        .as_ref()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    sidecar::spawn(&handle, &arg, host_key.as_deref()).await
                };
                if info.is_ok() && !sidecar::stopping(&handle) {
                    web_patch::load(&handle);
                }
                let ui = handle.clone();
                if let Err(error) = handle.run_on_main_thread(move || {
                    if sidecar::stopping(&ui) {
                        return;
                    }
                    if let Err(error) = info.and_then(|info| finish_startup(&ui, info, host_key)) {
                        // 主窗口、托盘创建失败时也必须收回已启动的 sidecar。
                        sidecar::shutdown(&ui);
                        fatal_exit(error.as_ref());
                    }
                }) {
                    if !sidecar::stopping(&handle) {
                        sidecar::shutdown(&handle);
                        fatal_exit(&error);
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(drop) = event {
                attachments::record_drop(window.app_handle(), window.label(), drop);
            }
            // 宠物窗口：移动后把位置交给宠物页面换算并保存，任务框随之移动。两个窗口的系统关闭请求
            // （Alt+F4 等）一律拒绝：显示与否只由设置页的开关决定，记录在主窗口；`pet_window_hide` 用
            // `destroy()`，不经过此处。
            if window.label() == pet::LABEL || window.label() == pet::BOX_LABEL {
                match event {
                    WindowEvent::Moved(pos) if window.label() == pet::LABEL => {
                        pet::moved(window, *pos)
                    }
                    WindowEvent::CloseRequested { api, .. } => api.prevent_close(),
                    _ => {}
                }
                return;
            }
            // 后台渲染窗口不显示，只随进程退出；系统发来的关闭请求一律拒绝。
            if window.label() == render::LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                }
                return;
            }
            // 关闭即隐藏到托盘。关闭按钮（`window_close` 的 `close()`）与 Alt+F4 都进入此处；
            // 进程只经由托盘菜单「退出」结束。
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if window.label() == "startup" {
                    log::info!("用户取消启动");
                    // 立即标记 stopping，迟到的就绪回执或创建结果不能再打开主窗口。
                    sidecar::shutdown(window.app_handle());
                    window.app_handle().exit(0);
                    return;
                }
                log::info!("主窗口隐藏到托盘");
                if let Err(e) = window.hide() {
                    log::error!("主窗口隐藏失败：{e}");
                }
                pet::main_visibility(window.app_handle());
            }
        })
        // 插件初始化、上下文生成等失败经由 build() 的 Result 返回；不能使用 `.expect(...)`，
        // 理由与 setup 钩子相同，见 `fatal_exit`。
        .build(web_patch::context(tauri::generate_context!()))
        .unwrap_or_else(|e| fatal_exit(&e))
        .run(|app, event| match event {
            // Windows 上父进程退出不会结束子进程：残留的 qy serve 会占用端口与 SQLite 的 WAL 锁，
            // 导致下次无法启动；终端中残留的 shell 会持有工作区中的文件句柄，导致用户删除目录被拒绝。
            // 因此退出路径必须显式收尾。收尾在后台任务中进行（`exit.rs`），结束后再次请求退出；
            // 窗口先隐藏：收尾期间后端已断开，界面不再可用。
            RunEvent::ExitRequested { api, code, .. } => {
                #[cfg(desktop)]
                browser::shutdown();
                match exit::GATE.request() {
                    exit::Step::Proceed => {}
                    exit::Step::Wait => api.prevent_exit(),
                    exit::Step::Begin => {
                        api.prevent_exit();
                        for window in app.windows().values() {
                            let _ = window.hide();
                        }
                        exit::begin(app.clone(), code.unwrap_or(0));
                    }
                }
            }
            RunEvent::Exit => sidecar::shutdown(app),
            _ => {}
        });
}

/// 决定打开哪个工作区。
///
/// 只转交显式指定的目录：命令行参数优先于环境变量 `QYWORK_WORKSPACE`。
/// 均未指定时返回 `None`，由服务端决定。
///
/// **不要回退到 cwd 或家目录**：这会把「未指定」静默变为「使用启动目录」，而桌面端的
/// 启动目录是安装目录或 `src-tauri`，会被登记为用户从未打开过的项目。
///
/// 未指定时，`server.ts` 的 `bootstrapWorkspace` 选用最近打开的工作区，
/// 没有任何记录时才创建默认工作区。首次打开哪个工作区只在该处判定。
fn resolve_workspace() -> Option<PathBuf> {
    if let Some(arg) = std::env::args().nth(1) {
        let p = PathBuf::from(arg);
        if p.is_dir() {
            return Some(p);
        }
    }
    if let Ok(v) = std::env::var("QYWORK_WORKSPACE") {
        let p = PathBuf::from(v);
        if p.is_dir() {
            return Some(p);
        }
    }
    None
}

#[cfg(all(test, windows))]
mod tests {
    use super::claim_shell_webview_dir;
    use std::path::PathBuf;

    /// 第一个目录被占用时改用备用目录，而不是与占用者共用浏览器进程；释放后第一个目录可以再次取得。
    /// 命名互斥体在同一进程内同样互斥，因此单进程即可测试。
    #[test]
    fn a_held_shell_webview_dir_is_not_shared() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../.tmp/cargo-tests")
            .join(format!("shell-webview-{}", std::process::id()));
        let primary = root.join("EBWebView-dev");

        let (first, first_lock) = claim_shell_webview_dir(&primary, 2);
        assert_eq!(first, primary);
        assert!(first_lock.is_some());

        let (second, second_lock) = claim_shell_webview_dir(&primary, 2);
        assert_eq!(second, root.join("EBWebView-dev-2"));
        assert!(second_lock.is_some());

        // 全部被占用时退回第一个目录，不持有锁。
        let (third, third_lock) = claim_shell_webview_dir(&primary, 2);
        assert_eq!(third, primary);
        assert!(third_lock.is_none());

        drop(first_lock);
        let (again, again_lock) = claim_shell_webview_dir(&primary, 2);
        assert_eq!(again, primary);
        assert!(again_lock.is_some());

        drop(again_lock);
        drop(second_lock);
        let _ = std::fs::remove_dir_all(&root);
    }
}
