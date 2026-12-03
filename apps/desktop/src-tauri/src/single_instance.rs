//! 安装版的单实例：同一数据目录（`QYWORK_HOME`，未设置时为 `~/.qywork`）同一时间只运行一个 QyWork 进程。
//! 再次启动时把已在运行的进程的窗口调到前台（包括隐藏到托盘与最小化的窗口），本进程随即退出。
//!
//! 只在 Windows 的安装版中启用。开发构建不参与：开发时需要与安装版同时运行。macOS 由系统保证同一个应用
//! 只运行一份；Linux 未启用。
//!
//! 不允许第二个进程并存的原因：关闭按钮只把窗口隐藏到托盘，再次双击图标得到的是第二个进程；而内置浏览器配置
//! 与电脑控制只能由一个进程持有，第二个进程中这两项不可用，两个后台还同时读写同一份数据目录。
//!
//! 协议：
//! - 占用：命名互斥体，由第一个进程的主线程创建并持有到进程结束。进程退出（包括被强制结束）时系统将其
//!   释放为「已放弃」，不留下残留，下一次启动直接取得。
//! - 交接：第一个进程在命名管道上逐个应答再次启动的请求，应答一个字节：`SHOWN` 已显示窗口；
//!   `EXITING` 正在退出；`START` 无法显示（启动失败对话框中、主线程无响应）。
//! - 再次启动的进程收到 `SHOWN` 即退出；收到 `EXITING` 或连接不上时等待互斥体（第一个进程退出后由它接替启动）；
//!   等待超时或收到 `START` 时照常启动、不持有互斥体，即退回到加入单实例之前的行为。
//!
//! 约束：任何失败都不能使一次启动没有结果。最坏情况是与旧进程并存，而不是什么也不显示。

use std::io::{Read, Write};
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tauri::AppHandle;
use windows::core::{HRESULT, HSTRING};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, ERROR_PIPE_CONNECTED, HANDLE,
    INVALID_HANDLE_VALUE, WAIT_ABANDONED, WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::{CreateMutexW, GetCurrentProcessId, WaitForSingleObject};
use windows::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};

/// 再次启动的进程发出的请求。
const REQUEST: &[u8] = b"show";
const SHOWN: u8 = b'S';
const EXITING: u8 = b'E';
const START: u8 = b'A';

/// 等待第一个进程开始应答的上限。它在创建启动窗口之后开始应答，正常在 1 秒之内。
const CONNECT_WITHIN: Duration = Duration::from_secs(5);
/// 等待正在退出的进程结束的上限。退出收尾合计不超过约 10 秒，见 `exit.rs`。
const EXIT_WITHIN: Duration = Duration::from_secs(15);
/// 应答之前等待主线程显示窗口的上限，超过即视为主线程无响应。
const SHOW_WITHIN: Duration = Duration::from_secs(3);

/// 本进程持有单实例时应答所用的管道名称。
static PIPE: OnceLock<String> = OnceLock::new();
/// 启动失败、即将退出：不再接管再次启动，见 `give_up`。
static GAVE_UP: AtomicBool = AtomicBool::new(false);

struct Names {
    mutex: String,
    pipe: String,
}

/// 互斥体在登录会话内有效（`Local\`），管道名称不分会话：管道名称中加入会话号，使两者的范围一致。
fn names(data_dir: &Path, session: u32) -> Names {
    let digest = crate::browser::profile::digest(data_dir);
    Names {
        mutex: format!("Local\\qywork-instance-{digest}"),
        pipe: format!("\\\\.\\pipe\\qywork-instance-{session}-{digest}"),
    }
}

fn session_id() -> u32 {
    let mut id = 0;
    // 失败时按会话 0 处理：只影响多个会话同时运行时管道名称是否区分会话。
    let _ = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut id) };
    id
}

/// 在创建任何窗口与后台进程之前、在主线程调用。已在运行的进程接管了本次启动时结束本进程，不返回。
pub fn claim_or_hand_over() {
    let Some(dir) = crate::logfile::data_dir() else {
        return;
    };
    let names = names(&dir, session_id());
    let handle = match claim(&names.mutex) {
        Ok(Claim::Owned) => {
            let _ = PIPE.set(names.pipe);
            return;
        }
        Ok(Claim::Taken(handle)) => handle,
        Err(e) => {
            log::warn!("单实例互斥体创建失败，照常启动：{e}");
            return;
        }
    };
    // 本进程由用户启动，拥有前台权限；转交给已在运行的进程，否则它显示的窗口不能成为前台窗口。
    let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
    match request(&names.pipe, CONNECT_WITHIN) {
        Reply::Shown => {
            log::info!("QyWork 已在运行，已切换到它的窗口，本进程退出");
            // 本进程尚未创建窗口与后台进程，没有需要收尾的内容。
            std::process::exit(0);
        }
        Reply::Start => log::warn!("已在运行的 QyWork 无法显示窗口，本进程照常启动"),
        reply => {
            log::info!("已在运行的 QyWork 未接管本次启动（{reply:?}），等待其退出");
            if wait_owned(handle, EXIT_WITHIN) {
                log::info!("已在运行的 QyWork 已退出，本进程接替启动");
                let _ = PIPE.set(names.pipe);
                return;
            }
            log::warn!("等待已在运行的 QyWork 退出超时，本进程照常启动");
        }
    }
    // 照常启动时不持有互斥体，也不保留句柄：句柄使互斥体在原持有者退出后继续存在。
    let _ = unsafe { CloseHandle(HANDLE(handle as *mut core::ffi::c_void)) };
}

/// 开始应答再次启动的请求。只在本进程持有单实例时生效；在启动窗口创建之后调用。
/// `show` 在主线程执行，把本进程的窗口调到前台。
pub fn serve(app: &AppHandle, show: fn(&AppHandle)) {
    let Some(pipe) = PIPE.get() else {
        return;
    };
    let app = app.clone();
    let answer = move || {
        if GAVE_UP.load(Ordering::Acquire) {
            return START;
        }
        if crate::exit::GATE.started() {
            return EXITING;
        }
        let (done, shown) = std::sync::mpsc::channel();
        let ui = app.clone();
        if app
            .run_on_main_thread(move || {
                show(&ui);
                let _ = done.send(());
            })
            .is_err()
        {
            // 事件循环已经结束：进程正在退出。
            return EXITING;
        }
        match shown.recv_timeout(SHOW_WITHIN) {
            Ok(()) => SHOWN,
            Err(_) => START,
        }
    };
    if let Err(e) = listen(pipe, answer) {
        log::error!("单实例应答无法启动，再次启动时将等待超时后另行启动：{e}");
    }
}

/// 启动失败、即将显示失败对话框并退出：此后再次启动的进程照常启动，不等待本进程退出。
pub fn give_up() {
    GAVE_UP.store(true, Ordering::Release);
}

enum Claim {
    /// 本线程持有互斥体，直到进程结束。
    Owned,
    /// 已被另一个进程持有。值为互斥体句柄的原始值，供 `wait_owned` 等待。
    Taken(isize),
}

fn claim(name: &str) -> windows::core::Result<Claim> {
    let handle = unsafe { CreateMutexW(None, true, &HSTRING::from(name)) }?;
    if unsafe { GetLastError() } != ERROR_ALREADY_EXISTS {
        // 句柄不关闭：互斥体由本线程持有到进程结束。
        return Ok(Claim::Owned);
    }
    let handle = handle.0 as isize;
    // 互斥体仍存在但原持有者已退出（被放弃）时直接取得，不经过交接。
    if wait_owned(handle, Duration::ZERO) {
        return Ok(Claim::Owned);
    }
    Ok(Claim::Taken(handle))
}

/// 在 `within` 之内等待取得互斥体。原持有者正常释放或退出（放弃）都算取得。
fn wait_owned(handle: isize, within: Duration) -> bool {
    let ms = u32::try_from(within.as_millis()).unwrap_or(u32::MAX);
    let result = unsafe { WaitForSingleObject(HANDLE(handle as *mut core::ffi::c_void), ms) };
    result == WAIT_OBJECT_0 || result == WAIT_ABANDONED
}

#[derive(Debug, PartialEq, Eq)]
enum Reply {
    Shown,
    Exiting,
    Start,
    /// `within` 之内连接不上，或连接中断。
    Unreachable,
}

fn request(pipe: &str, within: Duration) -> Reply {
    let deadline = Instant::now() + within;
    loop {
        match std::fs::OpenOptions::new().read(true).write(true).open(pipe) {
            Ok(mut file) => {
                let mut reply = [0u8];
                return match file
                    .write_all(REQUEST)
                    .and_then(|()| file.read_exact(&mut reply))
                {
                    Ok(()) => match reply[0] {
                        SHOWN => Reply::Shown,
                        EXITING => Reply::Exiting,
                        _ => Reply::Start,
                    },
                    Err(e) => {
                        log::warn!("与已在运行的 QyWork 的连接中断：{e}");
                        Reply::Unreachable
                    }
                };
            }
            // 尚未开始应答（管道不存在），或正在应答另一个请求（管道忙）。
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => {
                log::warn!("无法连接已在运行的 QyWork：{e}");
                return Reply::Unreachable;
            }
        }
    }
}

/// 在命名管道上逐个应答请求，`answer` 返回应答字节。第一个管道实例在返回之前创建：返回之后即可连接。
fn listen(pipe: &str, answer: impl Fn() -> u8 + Send + 'static) -> windows::core::Result<()> {
    let name = HSTRING::from(pipe);
    let first = create_pipe(&name)?;
    std::thread::Builder::new()
        .name("single-instance".into())
        .spawn(move || {
            let mut next = Some(first);
            loop {
                let handle = match next.take().map(Ok).unwrap_or_else(|| create_pipe(&name)) {
                    Ok(handle) => handle,
                    Err(e) => {
                        log::error!("单实例应答已停止：{e}");
                        return;
                    }
                };
                answer_one(handle, &answer);
            }
        })
        .map_err(|e| windows::core::Error::new(HRESULT(-1), e.to_string()))?;
    Ok(())
}

fn create_pipe(name: &HSTRING) -> windows::core::Result<isize> {
    let handle = unsafe {
        CreateNamedPipeW(
            name,
            PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            64,
            64,
            0,
            None,
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(windows::core::Error::from_win32());
    }
    Ok(handle.0 as isize)
}

/// 等待一个连接并应答。句柄由本函数关闭。
fn answer_one(handle: isize, answer: &impl Fn() -> u8) {
    let raw = HANDLE(handle as *mut core::ffi::c_void);
    if let Err(e) = unsafe { ConnectNamedPipe(raw, None) } {
        // 对方在创建与等待之间已经连接时返回 ERROR_PIPE_CONNECTED，连接同样可用。
        if e.code() != HRESULT::from_win32(ERROR_PIPE_CONNECTED.0) {
            let _ = unsafe { CloseHandle(raw) };
            return;
        }
    }
    // SAFETY: 句柄由本函数独占，交给 File 后由它关闭。
    let mut file = unsafe { std::fs::File::from_raw_handle(raw.0) };
    let mut request = [0u8; REQUEST.len()];
    if file.read_exact(&mut request).is_err() || request != REQUEST {
        return;
    }
    if file.write_all(&[answer()]).is_err() {
        return;
    }
    // 等对方读取后关闭连接再关闭本端：本端先断开时，对方尚未读取的应答被丢弃。
    let _ = file.read(&mut request);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::channel;
    use std::thread;

    fn unique(tag: &str) -> String {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        format!("qywork-test-{tag}-{}-{nanos}", std::process::id())
    }

    /// 持有者在时再次占用被拒绝；持有者结束（未释放即放弃）后，等待方接替，新的占用直接取得。
    /// 互斥体按线程持有，占用与等待分别在不同的线程中进行。
    #[test]
    fn a_held_instance_is_refused_and_taken_over_once_its_owner_ends() {
        let name = format!("Local\\{}", unique("mutex"));
        let (claimed, wait_claimed) = channel();
        let (end, wait_end) = channel::<()>();
        let owner_name = name.clone();
        let owner = thread::spawn(move || {
            assert!(matches!(claim(&owner_name).unwrap(), Claim::Owned));
            claimed.send(()).unwrap();
            wait_end.recv().unwrap();
        });
        wait_claimed.recv().unwrap();

        let second_name = name.clone();
        let second = thread::spawn(move || {
            let Claim::Taken(handle) = claim(&second_name).unwrap() else {
                panic!("持有者仍在时不应取得");
            };
            assert!(!wait_owned(handle, Duration::from_millis(200)));
            end.send(()).unwrap();
            assert!(wait_owned(handle, Duration::from_secs(5)), "持有者结束后应当接替");
        });
        second.join().unwrap();
        owner.join().unwrap();

        // 两个占用者都已结束、互斥体仍有句柄（被放弃）：新的占用直接取得，不经过交接。
        let third = thread::spawn(move || matches!(claim(&name).unwrap(), Claim::Owned));
        assert!(third.join().unwrap());
    }

    #[test]
    fn requests_receive_the_running_instance_answer() {
        for (answer, expected) in [(SHOWN, Reply::Shown), (EXITING, Reply::Exiting), (START, Reply::Start)] {
            let pipe = format!("\\\\.\\pipe\\{}", unique("pipe"));
            listen(&pipe, move || answer).unwrap();
            assert_eq!(request(&pipe, Duration::from_secs(5)), expected);
        }
    }

    /// 连续多次启动同时到达：逐个应答，每一个都得到应答，而不是因管道忙而失败。
    #[test]
    fn simultaneous_requests_are_all_answered() {
        let pipe = format!("\\\\.\\pipe\\{}", unique("pipe"));
        listen(&pipe, || {
            thread::sleep(Duration::from_millis(50));
            SHOWN
        })
        .unwrap();
        let requests: Vec<_> = (0..4)
            .map(|_| {
                let pipe = pipe.clone();
                thread::spawn(move || request(&pipe, Duration::from_secs(5)))
            })
            .collect();
        for r in requests {
            assert_eq!(r.join().unwrap(), Reply::Shown);
        }
    }

    #[test]
    fn nobody_answering_is_unreachable_after_the_deadline() {
        let pipe = format!("\\\\.\\pipe\\{}", unique("absent"));
        let started = Instant::now();
        assert_eq!(request(&pipe, Duration::from_millis(300)), Reply::Unreachable);
        assert!(started.elapsed() >= Duration::from_millis(300));
    }

    #[test]
    fn names_depend_on_the_data_directory_and_session() {
        let a = names(Path::new("C:\\Users\\X\\.qywork"), 1);
        let b = names(Path::new("c:/users/x/.qywork"), 1);
        assert_eq!(a.mutex, b.mutex);
        assert_eq!(a.pipe, b.pipe);
        assert_ne!(a.mutex, names(Path::new("C:\\Users\\X\\other-home"), 1).mutex);
        assert_ne!(a.pipe, names(Path::new("C:\\Users\\X\\.qywork"), 2).pipe);
    }
}
