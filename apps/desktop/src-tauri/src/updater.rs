//! 安装包与界面补丁共用检查、下载和更新退出流程；任务退出时机由 Sidecar 裁决。

mod native;
mod package;

use package::Package;
use parking_lot::Mutex;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const CHECK_INTERVAL: u64 = 6 * 60 * 60 * 1000;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    mode: &'static str,
    current_version: String,
    current_build: u32,
    channel: &'static str,
    revision: u32,
    kind: Option<&'static str>,
    build: Option<u32>,
    available_revision: Option<u32>,
    stage: &'static str,
    version: Option<String>,
    notes: String,
    progress: Option<f64>,
    checked_at: Option<u64>,
    error: Option<String>,
    retry: &'static str,
}

struct Inner {
    snapshot: Snapshot,
    update: Option<Package>,
    working: bool,
}

pub struct Owner {
    inner: Mutex<Inner>,
    cancelled: AtomicBool,
    download_paused: AtomicBool,
    pub key: String,
    sidecar: Mutex<Option<crate::sidecar::SidecarInfo>>,
}

pub type UpdateOwner = Arc<Owner>;

pub fn installing(app: &AppHandle) -> bool {
    app.state::<UpdateOwner>().inner.lock().snapshot.stage == "installing"
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// 更新设置，由 sidecar 按已加载的配置给出（`/internal/app-update` 的 `preferences` 动作），缺省值也由它决定。
/// 字段类型不符时反序列化失败，按未取得设置处理。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    auto_check: bool,
    auto_download: bool,
}

/// 一轮自动操作的决定，见 `plan`。
#[derive(Debug, Default, PartialEq, Eq)]
struct Plan {
    check: bool,
    download: bool,
    /// 自动下载关闭时清除「用户已取消下载」的标记，重新开启后恢复自动下载。
    unpause: bool,
}

/// `prefs` 为 `None` 表示本轮未取得设置：sidecar 启动中、重启中，或返回的设置不合法。
/// 此时不做任何自动操作，下一轮重新查询，取得后恢复。
fn plan(prefs: Option<Preferences>, snapshot: &Snapshot, download_paused: bool, now: u64) -> Plan {
    let Some(prefs) = prefs else {
        return Plan::default();
    };
    let check =
        prefs.auto_check && now.saturating_sub(snapshot.checked_at.unwrap_or(0)) >= CHECK_INTERVAL;
    Plan {
        check,
        download: !check
            && prefs.auto_download
            && !download_paused
            && snapshot.stage == "available",
        unpause: !prefs.auto_download,
    }
}

/// 应用内安装更新的平台：Windows 运行安装程序；macOS 原地替换应用包；Linux 上 AppImage 原地替换文件，
/// deb 经系统的管理员授权（pkexec，其次为 zenity、kdialog 的密码框）以 dpkg 安装。安装方式由插件按安装包类型选择。
const INSTALLS: bool = cfg!(any(windows, target_os = "macos", target_os = "linux"));

/// 应用所在位置无法原地替换时的说明。
#[cfg(target_os = "macos")]
const NOT_IN_APPLICATIONS: &str =
    "QyWork 未位于「应用程序」文件夹，无法自动安装更新。请将 QyWork 移至「应用程序」文件夹后重新打开。";

/// 应用包能否原地替换：从下载位置直接打开的应用由系统在隔离路径（AppTranslocation）中运行，
/// 从磁盘映像中打开的应用位于映像的挂载卷，两处都是只读的，安装在替换应用时失败。
/// 不可写但不是只读的目录（标准用户的「应用程序」文件夹）由更新插件请求管理员授权，不在此列。
#[cfg(target_os = "macos")]
fn replaceable(bundle: &std::path::Path) -> bool {
    let translocated = bundle
        .components()
        .any(|c| c.as_os_str() == "AppTranslocation");
    !translocated && !read_only_volume(bundle)
}

/// `path` 所在的卷是否以只读方式挂载。无法判定时按可写处理，由安装步骤报告实际的错误。
#[cfg(target_os = "macos")]
fn read_only_volume(path: &std::path::Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `path` 以 NUL 结尾；`stat` 只在调用成功后读取。
    if unsafe { libc::statfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return false;
    }
    // SAFETY: statfs 返回 0 时已写入整个结构。
    let stat = unsafe { stat.assume_init() };
    stat.f_flags & libc::MNT_RDONLY as u32 != 0
}

/// 本次运行能否在应用内安装更新；不能时为原因。只在下载之前检查：位置在运行期间不变。
fn install_location_error() -> Option<&'static str> {
    #[cfg(target_os = "macos")]
    {
        // 可执行文件位于 `<应用包>/Contents/MacOS/`。
        let exe = std::env::current_exe().ok()?;
        let bundle = exe.ancestors().nth(3)?;
        if !replaceable(bundle) {
            return Some(NOT_IN_APPLICATIONS);
        }
    }
    None
}

pub fn owner() -> UpdateOwner {
    // 没有安装更新能力的平台以空串表示不向 sidecar 发送 `updateHostKey`，该能力不存在。
    let key = if INSTALLS {
        crate::hostkey::new_host_key()
    } else {
        String::new()
    };
    let enabled =
        INSTALLS && !tauri::is_dev() && native::PUBLIC_KEY.is_some_and(|s| !s.trim().is_empty());
    Arc::new(Owner {
        inner: Mutex::new(Inner {
            snapshot: Snapshot {
                mode: if enabled { "installed" } else { "manual" },
                current_version: env!("CARGO_PKG_VERSION").into(),
                current_build: native::source().map_or(0, |source| source.build),
                channel: native::CHANNEL,
                revision: 0,
                kind: None,
                build: None,
                available_revision: None,
                stage: "idle",
                version: None,
                notes: String::new(),
                progress: None,
                checked_at: None,
                error: None,
                retry: "check",
            },
            update: None,
            working: false,
        }),
        cancelled: AtomicBool::new(false),
        download_paused: AtomicBool::new(false),
        key,
        sidecar: Mutex::new(None),
    })
}

/// 向 sidecar 的内部更新接口发送一个动作，返回响应的 JSON。
async fn internal(owner: &Owner, action: &str) -> Result<serde_json::Value, String> {
    let info = owner.sidecar.lock().clone().ok_or("服务尚未就绪")?;
    reqwest::Client::new()
        .post(format!("{}/internal/app-update", info.base))
        .header("x-qywork-update-key", &owner.key)
        .json(&serde_json::json!({"action":action}))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

async fn claim(owner: &Owner, action: &str) -> Result<bool, String> {
    let value = internal(owner, action).await?;
    Ok(value.get("claimed").and_then(|v| v.as_bool()) == Some(true))
}

async fn preferences(owner: &Owner) -> Result<Preferences, String> {
    serde_json::from_value(internal(owner, "preferences").await?).map_err(|e| e.to_string())
}

fn begin(app: &AppHandle, owner: &UpdateOwner, action: &'static str) {
    {
        let mut inner = owner.inner.lock();
        if inner.working
            || inner.snapshot.mode != "installed"
            || inner.snapshot.stage == "installing"
        {
            return;
        }
        inner.working = true;
        inner.snapshot.error = None;
        inner.snapshot.retry = action;
        inner.snapshot.progress = None;
        inner.snapshot.stage = match action {
            "check" => "checking",
            "download" => "downloading",
            _ => "waiting",
        };
        owner.cancelled.store(false, Ordering::SeqCst);
        if action == "download" {
            owner.download_paused.store(false, Ordering::SeqCst);
        }
    }
    let owner = owner.clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = execute(&app, &owner, action).await;
        let mut inner = owner.inner.lock();
        inner.working = false;
        if let Err(error) = result {
            if owner.cancelled.load(Ordering::SeqCst) {
                inner.snapshot.stage = if inner.update.as_ref().is_some_and(Package::ready) {
                    inner.snapshot.progress = Some(100.0);
                    "ready"
                } else if inner.update.is_some() {
                    "available"
                } else {
                    "idle"
                };
            } else {
                inner.snapshot.stage = "error";
                inner.snapshot.error = Some(error);
            }
        }
    });
}

impl Inner {
    fn select(&mut self, mut latest: Option<Package>, action: &str) -> Option<Package> {
        let snapshot = &mut self.snapshot;
        if let Some(package) = latest.as_mut() {
            snapshot.stage = package.select(self.update.as_ref(), action);
            package.describe(snapshot);
            snapshot.progress = package.ready().then_some(100.0);
        } else {
            snapshot.version = None;
            snapshot.build = None;
            snapshot.kind = None;
            snapshot.available_revision = None;
            snapshot.notes.clear();
            snapshot.progress = None;
            snapshot.stage = "latest";
        }
        self.update = latest;
        // 只有复核前已下载且仍为同一份文件时，安装确认才有效。
        if action == "install" && snapshot.stage == "ready" {
            snapshot.stage = "waiting";
            snapshot.retry = "install";
            return self.update.clone();
        }
        None
    }
}

/// 原生更新会替换补丁对应的宿主。原生清单返回 204 仍需检查当前宿主的界面补丁。
async fn latest_package(
    native: Result<Option<Package>, String>,
    web: impl std::future::Future<Output = Result<Option<crate::web_patch::Patch>, String>>,
) -> Result<Option<Package>, String> {
    match native? {
        Some(package) => Ok(Some(package)),
        None => Ok(web.await?.map(|patch| Package::Web {
            patch,
            ready: false,
        })),
    }
}

async fn prepare(
    app: &AppHandle,
    owner: &UpdateOwner,
    action: &str,
) -> Result<Option<Package>, String> {
    let pending = {
        let mut inner = owner.inner.lock();
        if action != "check" && inner.update.is_none() {
            return Err("请先检查更新".into());
        }
        if action == "install" && !inner.update.as_ref().is_some_and(Package::ready) {
            return Err("请先下载更新".into());
        }
        inner.snapshot.checked_at = Some(now());
        inner
            .snapshot
            .version
            .clone()
            .map(|version| (version, inner.snapshot.build.unwrap_or(0)))
    };
    let latest = latest_package(
        native::check(app, pending).await,
        crate::web_patch::check(app),
    )
    .await?;
    let mut package = {
        let mut inner = owner.inner.lock();
        let confirmed = inner.select(latest, action);
        if inner.snapshot.stage != "downloading" {
            return Ok(confirmed);
        }
        inner.snapshot.retry = "download";
        inner.update.clone().ok_or("请先检查更新")?
    };
    package.download(app, owner).await?;
    let mut inner = owner.inner.lock();
    if owner.cancelled.load(Ordering::SeqCst) {
        return Err("下载已取消".into());
    }
    inner.update = Some(package);
    inner.snapshot.stage = "ready";
    inner.snapshot.progress = Some(100.0);
    Ok(None)
}

async fn execute(app: &AppHandle, owner: &UpdateOwner, action: &str) -> Result<(), String> {
    // 从首次发现版本到点击更新可能相隔数天。先复核清单和签名，下载期间不占用退出时机。
    let confirmed = tokio::select! {
        biased;
        _ = async {
            while !owner.cancelled.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        } => return Err("更新已取消".into()),
        result = prepare(app, owner, action) => result?,
    };
    if let Some(package) = confirmed {
        wait_for_tasks(owner).await?;
        // 激活会复核本地文件，失败时保留当前进程及服务，允许重新下载。
        if let Package::Web { patch, .. } = &package {
            if let Err(error) = crate::web_patch::activate(app, patch) {
                {
                    let mut inner = owner.inner.lock();
                    if let Some(Package::Web { ready, .. }) = inner.update.as_mut() {
                        *ready = false;
                    }
                    inner.snapshot.retry = "download";
                }
                claim(owner, "cancel").await?;
                return Err(error);
            }
        }
        crate::sidecar::stop_for_update(app).await;
        // 桌面 worker 是独立进程，安装会替换其可执行文件，必须先结算进行中的请求再终止它。
        // 边界：安装失败时电脑控制不再恢复，能力发布为不可用，由用户重启应用恢复。
        // 不要移到安装之后：macOS 与 Linux 上随后的重启不等待退出收尾（`exit.rs`），终端与 worker 会成为孤儿进程。
        // WebView 随外壳退出释放；此时安装仍可能失败，不能永久关闭浏览器宿主。
        let blocking = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            crate::terminal::shutdown(&blocking.state::<crate::terminal::TerminalHandle>());
            crate::desktop::shutdown();
        })
        .await;
        let Package::Native { update, bytes, .. } = package else {
            app.request_restart();
            return Ok(());
        };
        // 只有替换原生应用包才可能使系统授权失效。
        #[cfg(target_os = "macos")]
        let grants_lost = crate::tcc::grants_lost_on_update();
        if let Err(error) = update.install(bytes.ok_or("请先下载更新")?.as_slice()) {
            // 安装可能在清理子进程后失败；解除安装态，原监督器恢复服务。
            owner.inner.lock().snapshot.stage = "error";
            let _ = claim(owner, "cancel").await;
            return Err(error.to_string());
        }
        // 新版本的签名与原授权记录不符，原授权失效而系统设置中仍显示为允许；在此清除，
        // 用户重新授权时不必先删除旧项。安装成功之后才清除：安装失败时当前版本的授权仍然有效。
        #[cfg(target_os = "macos")]
        if grants_lost {
            for service in crate::tcc::SERVICES {
                crate::tcc::reset(&app.config().identifier, service);
            }
        }
        // Windows 上插件启动安装程序后即结束本进程，不执行到此处；macOS 与 Linux 上安装只替换应用文件，由此重启进入新版本。
        app.request_restart();
    }
    Ok(())
}

async fn wait_for_tasks(owner: &Owner) -> Result<(), String> {
    while !owner.cancelled.load(Ordering::SeqCst) {
        if claim(owner, "claim").await? {
            {
                let mut inner = owner.inner.lock();
                if !owner.cancelled.load(Ordering::SeqCst) {
                    inner.snapshot.stage = "installing";
                    return Ok(());
                }
            }
            claim(owner, "cancel").await?;
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    Err("更新已取消".into())
}

#[tauri::command]
pub fn app_update(app: AppHandle, action: String) -> Result<Snapshot, String> {
    let owner = app.state::<UpdateOwner>();
    match action.as_str() {
        "status" => {}
        "check" => begin(&app, &owner, "check"),
        "download" => begin(&app, &owner, "download"),
        "install" => begin(&app, &owner, "install"),
        "cancel" => {
            let inner = owner.inner.lock();
            if matches!(inner.snapshot.stage, "downloading" | "waiting") {
                if inner.snapshot.stage == "downloading" {
                    owner.download_paused.store(true, Ordering::SeqCst);
                }
                owner.cancelled.store(true, Ordering::SeqCst);
            }
        }
        _ => return Err("更新操作无效".into()),
    }
    let snapshot = owner.inner.lock().snapshot.clone();
    Ok(snapshot)
}

pub fn start(app: &AppHandle, info: &crate::sidecar::SidecarInfo) {
    let owner = app.state::<UpdateOwner>().inner().clone();
    *owner.sidecar.lock() = Some(info.clone());
    owner.inner.lock().snapshot.revision = crate::web_patch::current(app);
    if owner.inner.lock().snapshot.mode != "installed" {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let prefs = match preferences(&owner).await {
                Ok(prefs) => Some(prefs),
                Err(error) => {
                    log::warn!("未取得更新设置，本轮不自动检查：{error}");
                    None
                }
            };
            let snapshot = owner.inner.lock().snapshot.clone();
            let plan = plan(
                prefs,
                &snapshot,
                owner.download_paused.load(Ordering::SeqCst),
                now(),
            );
            if plan.check {
                begin(&app, &owner, "check");
            }
            if plan.unpause {
                owner.download_paused.store(false, Ordering::SeqCst);
            }
            if plan.download {
                begin(&app, &owner, "download");
            }
            tokio::time::sleep(Duration::from_secs(15)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    /// 原始失败形状：从下载位置直接打开的应用运行在 `/private/var/folders/…/AppTranslocation/…/QyWork.app`，
    /// 安装无法替换它；从磁盘映像中打开时位于只读的挂载卷。
    #[cfg(target_os = "macos")]
    #[test]
    fn translocated_or_read_only_bundles_are_not_replaced_in_place() {
        use std::path::Path;
        assert!(!super::replaceable(Path::new(
            "/private/var/folders/xy/abc/T/AppTranslocation/0A1B2C3D/d/QyWork.app"
        )));
        // 系统卷以只读方式挂载。
        assert!(super::read_only_volume(Path::new("/System")));
        assert!(!super::replaceable(Path::new(
            "/System/Applications/Calculator.app"
        )));
        assert!(super::replaceable(&std::env::temp_dir()));
    }

    use super::*;
    use std::io::{Read, Write};

    fn snapshot(stage: &'static str, checked_at: Option<u64>) -> Snapshot {
        let mut snapshot = owner().inner.lock().snapshot.clone();
        snapshot.stage = stage;
        snapshot.checked_at = checked_at;
        snapshot
    }

    fn owner_at(base: &str) -> UpdateOwner {
        let owner = owner();
        *owner.sidecar.lock() = Some(crate::sidecar::SidecarInfo {
            token: "t".into(),
            port: 0,
            base: base.into(),
        });
        owner
    }

    /// 只应答一次的 HTTP 服务：读完请求后返回 `body`，请求原文经通道交给测试。
    pub(super) fn serve_once(
        body: impl Into<String>,
    ) -> (String, std::sync::mpsc::Receiver<String>) {
        serve("200 OK", body)
    }

    pub(super) fn serve(
        status: &'static str,
        body: impl Into<String>,
    ) -> (String, std::sync::mpsc::Receiver<String>) {
        let body = body.into();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&request).into_owned();
                let Some(head) = text.find("\r\n\r\n") else {
                    continue;
                };
                let length = text[..head]
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if request.len() >= head + 4 + length {
                    break;
                }
            }
            let _ = tx.send(String::from_utf8_lossy(&request).into_owned());
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
        });
        (base, rx)
    }

    #[tokio::test]
    async fn only_an_idle_sidecar_can_start_installation() {
        let (busy, request) = serve_once(r#"{"claimed":false,"busy":1}"#);
        let (idle, second) = serve_once(r#"{"claimed":true,"busy":0}"#);
        let owner = owner_at(&busy);
        owner.inner.lock().snapshot.stage = "waiting";
        let waiting = wait_for_tasks(&owner);
        tokio::pin!(waiting);
        tokio::select! {
            result = &mut waiting => panic!("任务运行期间不得开始安装：{result:?}"),
            received = tokio::task::spawn_blocking(move || request.recv().unwrap()) => {
                assert!(received.unwrap().ends_with(r#"{"action":"claim"}"#));
            }
        }
        assert_eq!(owner.inner.lock().snapshot.stage, "waiting");
        owner.sidecar.lock().as_mut().unwrap().base = idle;
        waiting.await.unwrap();
        assert!(second.recv().unwrap().ends_with(r#"{"action":"claim"}"#));
        assert_eq!(owner.inner.lock().snapshot.stage, "installing");
    }

    #[tokio::test]
    async fn cancelled_wait_never_installs() {
        let owner = owner();
        owner.inner.lock().snapshot.stage = "waiting";
        owner.cancelled.store(true, Ordering::SeqCst);
        assert_eq!(wait_for_tasks(&owner).await.unwrap_err(), "更新已取消");
        assert_ne!(owner.inner.lock().snapshot.stage, "installing");
    }

    /// 配置中 `updates` 缺省时，sidecar 返回两项均开启：到期即检查，有可用版本即下载。
    #[tokio::test]
    async fn default_preferences_from_the_sidecar_enable_both_operations() {
        let (base, request) = serve_once(r#"{"autoCheck":true,"autoDownload":true}"#);
        let owner = owner_at(&base);
        let prefs = preferences(&owner).await.unwrap();
        let request = request.recv().unwrap();
        assert!(request.starts_with("POST /internal/app-update "));
        assert!(request.contains(&format!("x-qywork-update-key: {}", owner.key)));
        assert!(request.ends_with(r#"{"action":"preferences"}"#));

        let due = CHECK_INTERVAL;
        assert_eq!(
            plan(Some(prefs), &snapshot("idle", None), false, due),
            Plan {
                check: true,
                download: false,
                unpause: false
            }
        );
        assert_eq!(
            plan(Some(prefs), &snapshot("available", Some(0)), false, due - 1),
            Plan {
                check: false,
                download: true,
                unpause: false
            }
        );
        // 用户取消过下载：自动下载开启时不重新开始。
        assert_eq!(
            plan(Some(prefs), &snapshot("available", Some(0)), true, due - 1),
            Plan::default()
        );
    }

    #[test]
    fn offered_and_downloaded_updates_are_checked_again_when_due() {
        let prefs = Preferences {
            auto_check: true,
            auto_download: true,
        };
        for stage in ["available", "ready"] {
            for paused in [true, false] {
                let decision = plan(
                    Some(prefs),
                    &snapshot(stage, Some(0)),
                    paused,
                    CHECK_INTERVAL,
                );
                assert!(decision.check);
                assert!(!decision.download);
                assert!(!decision.unpause);
            }
        }
    }

    #[test]
    fn disabled_preferences_trigger_nothing_and_clear_the_download_pause() {
        let prefs = Preferences {
            auto_check: false,
            auto_download: false,
        };
        for stage in ["idle", "available"] {
            assert_eq!(
                plan(Some(prefs), &snapshot(stage, None), true, CHECK_INTERVAL),
                Plan {
                    check: false,
                    download: false,
                    unpause: true
                }
            );
        }
    }

    /// sidecar 重启期间端口上没有进程监听：本轮不做任何自动操作，下一轮重新查询。
    #[tokio::test]
    async fn unreachable_sidecar_triggers_no_automatic_operation() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        assert!(preferences(&owner_at(&base)).await.is_err());
        assert!(preferences(&owner()).await.is_err());
        assert_eq!(
            plan(None, &snapshot("available", None), false, CHECK_INTERVAL),
            Plan::default()
        );
    }

    /// 手工写入配置的不合法取值由 sidecar 原样返回，外壳不采用。
    #[tokio::test]
    async fn invalid_preferences_are_not_used() {
        for body in [
            "null",
            "[]",
            r#"{"autoCheck":"false","autoDownload":true}"#,
            r#"{"autoCheck":true}"#,
        ] {
            let (base, _request) = serve_once(body);
            assert!(preferences(&owner_at(&base)).await.is_err(), "{body}");
        }
    }
}
