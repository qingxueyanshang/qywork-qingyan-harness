//! 只有主界面的系统拖放事件能授予读取权限。保存目标由系统对话框决定，文件内容经二进制 IPC 分段传递。

use std::path::PathBuf;
use std::sync::Arc;
use tauri::{ipc, AppHandle, DragDropEvent, Manager, Resource, ResourceId, Webview};
use tauri_plugin_dialog::DialogExt;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

#[derive(Default)]
pub struct DroppedFiles(parking_lot::Mutex<Vec<PathBuf>>);

impl DroppedFiles {
    fn claim(&self, path: &str) -> Result<PathBuf, String> {
        let mut paths = self.0.lock();
        let index = paths
            .iter()
            .position(|p| p.to_str() == Some(path))
            .ok_or("请重新拖入文件")?;
        // 只打开原生事件中的路径，不将前端参数用作文件系统路径。
        Ok(paths.swap_remove(index))
    }
}

pub fn record_drop(app: &AppHandle, label: &str, event: &DragDropEvent) {
    if label == "main" {
        if let DragDropEvent::Drop { paths, .. } = event {
            app.state::<DroppedFiles>().0.lock().clone_from(paths);
        }
    }
}

/// 切换执行设备会重新加载主页面。WebView 的资源表跨页面保留，不能把文件权限留给下一页。
pub fn release_on_reload(view: &Webview, payload: &tauri::webview::PageLoadPayload<'_>) {
    if view.label() != "main" || !matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
    {
        return;
    }
    view.state::<DroppedFiles>().0.lock().clear();
    let mut table = view.resources_table();
    let ids: Vec<_> = table.names().map(|(rid, _)| rid).collect();
    for rid in ids {
        if table.get::<Input>(rid).is_ok() || table.get::<Output>(rid).is_ok() {
            let _ = table.close(rid);
        }
    }
}

struct Input(Mutex<File>);
impl Resource for Input {}

#[tauri::command]
pub async fn open_dropped_file(
    webview: Webview,
    path: String,
) -> Result<(ResourceId, u64), String> {
    let source = webview.state::<DroppedFiles>().claim(&path)?;
    if !tokio::fs::symlink_metadata(&source)
        .await
        .map_err(io_error)?
        .is_file()
    {
        return Err("只能拖入普通文件".into());
    }
    let file = File::open(source).await.map_err(io_error)?;
    let size = file.metadata().await.map_err(io_error)?.len();
    let rid = webview.resources_table().add(Input(Mutex::new(file)));
    Ok((rid, size))
}

#[tauri::command]
pub async fn read_dropped_file(webview: Webview, rid: ResourceId) -> Result<ipc::Response, String> {
    let input = webview
        .resources_table()
        .get::<Input>(rid)
        .map_err(|e| e.to_string())?;
    let mut chunk = vec![0; 1024 * 1024];
    let count = input
        .0
        .lock()
        .await
        .read(&mut chunk)
        .await
        .map_err(io_error)?;
    chunk.truncate(count);
    Ok(ipc::Response::new(chunk))
}

struct Output {
    file: Mutex<File>,
    pending: tempfile::TempPath,
    path: PathBuf,
}
impl Resource for Output {}

impl Output {
    fn create(path: PathBuf) -> Result<Self, String> {
        let dir = path.parent().ok_or("保存路径无效")?;
        let (file, pending) = tempfile::NamedTempFile::new_in(dir)
            .map_err(io_error)?
            .into_parts();
        Ok(Self {
            file: Mutex::new(File::from_std(file)),
            pending,
            path,
        })
    }

    async fn commit(self, size: u64) -> Result<(), String> {
        let mut file = self.file.into_inner();
        file.flush().await.map_err(io_error)?;
        if file.metadata().await.map_err(io_error)?.len() != size {
            return Err("保存的文件大小不符".into());
        }
        drop(file);
        self.pending
            .persist(self.path)
            .map_err(|e| io_error(e.error))
    }
}

fn io_error(error: std::io::Error) -> String {
    error.to_string()
}

#[tauri::command]
pub async fn begin_file_save(
    webview: Webview,
    file_name: String,
) -> Result<Option<ResourceId>, String> {
    if matches!(file_name.as_str(), "" | "." | "..") || file_name.contains(['/', '\\', ':', '\0']) {
        return Err("文件名无效".into());
    }
    let window = webview.window();
    let dialog = window.dialog().file().set_file_name(file_name);
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.save_file(move |file| {
        let _ = tx.send(file);
    });
    let Some(file) = rx.await.map_err(|_| "无法打开保存窗口")? else {
        return Ok(None);
    };
    let output = Output::create(file.into_path().map_err(|e| e.to_string())?)?;
    Ok(Some(webview.resources_table().add(output)))
}

/// 二进制请求的前四字节为资源编号（小端），其余为文件内容。
#[tauri::command]
pub async fn write_file_chunk(webview: Webview, request: ipc::Request<'_>) -> Result<(), String> {
    let ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("文件内容无效".into());
    };
    let (header, chunk) = bytes.split_first_chunk::<4>().ok_or("缺少文件编号")?;
    let output = webview
        .resources_table()
        .get::<Output>(u32::from_le_bytes(*header))
        .map_err(|e| e.to_string())?;
    let mut file = output.file.lock().await;
    file.write_all(chunk).await.map_err(io_error)
}

#[tauri::command]
pub async fn finish_file_save(webview: Webview, rid: ResourceId, size: u64) -> Result<(), String> {
    let output = webview
        .resources_table()
        .take::<Output>(rid)
        .map_err(|e| e.to_string())?;
    Arc::try_unwrap(output)
        .map_err(|_| "文件仍在写入")?
        .commit(size)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_claim_the_original_drop_once() {
        let drops = DroppedFiles::default();
        drops.0.lock().push(PathBuf::from("/selected/测试.png"));
        assert!(drops.claim("/other/测试.png").is_err());
        assert!(drops.claim("/selected/../other/测试.png").is_err());
        assert!(drops.claim("/selected/测试.png").is_ok());
        assert!(drops.claim("/selected/测试.png").is_err());
    }

    #[tokio::test]
    async fn cancelled_or_short_download_preserves_destination() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("下载.bin");
        std::fs::write(&path, b"original").unwrap();
        for expected in [None, Some(4), Some(3)] {
            let output = Output::create(path.clone()).unwrap();
            output
                .file
                .lock()
                .await
                .write_all(&[0, 255, 3])
                .await
                .unwrap();
            match expected {
                None => drop(output),
                Some(n) => assert_eq!(output.commit(n).await.is_ok(), n == 3),
            }
            assert_eq!(dir.path().read_dir().unwrap().count(), 1);
            if expected == Some(3) {
                assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 3]);
            } else {
                assert_eq!(std::fs::read(&path).unwrap(), b"original");
            }
        }
    }
}
