//! 客服附件由主窗口选择保存位置。只向本机服务请求附件，不经界面传递文件内容或目标路径。

use crate::sidecar::SidecarInfo;
use std::path::Path;
use tauri_plugin_dialog::DialogExt;
use tokio::io::AsyncWriteExt;

#[tauri::command]
pub async fn save_support_file(
    window: tauri::Window,
    info: tauri::State<'_, SidecarInfo>,
    id: String,
    file_name: String,
    size: u64,
) -> Result<Option<String>, String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("附件编号无效".into());
    }
    let name = suggested_name(&file_name);
    let dialog = window.dialog().file().set_file_name(name);
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);
    #[cfg(windows)]
    let dialog = match Path::new(name).extension().and_then(|s| s.to_str()) {
        Some(ext) if !ext.is_empty() && ext.bytes().all(|b| b.is_ascii_alphanumeric()) => dialog
            .add_filter(
                format!("{} 文件 (*.{ext})", ext.to_ascii_uppercase()),
                &[ext],
            )
            .add_filter("所有文件 (*.*)", &["*"]),
        _ => dialog,
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.save_file(move |file| {
        let _ = tx.send(file);
    });
    let Some(file) = rx.await.map_err(|_| "无法打开保存窗口")? else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    download(&info, &id, &path, size).await?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// 附件名来自发送方，不能指定保存目录。
fn suggested_name(name: &str) -> &str {
    match name.rsplit(['/', '\\']).next() {
        Some(s) if !matches!(s, "" | "." | "..") && !s.contains([':', '\0']) => s,
        _ => "附件",
    }
}

async fn download(info: &SidecarInfo, id: &str, path: &Path, size: u64) -> Result<(), String> {
    let mut response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?
        .get(format!("{}/api/cloud/support/files/{id}", info.base))
        .bearer_auth(&info.token)
        .send()
        .await
        .map_err(|_| "无法连接本机服务")?;
    let status = response.status();
    if !status.is_success() {
        let error = response.json::<serde_json::Value>().await.ok();
        return Err(error
            .as_ref()
            .and_then(|v| v["message"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("无法下载附件（{}）", status.as_u16())));
    }
    if !response
        .headers()
        .contains_key(reqwest::header::CONTENT_DISPOSITION)
    {
        return Err("未收到附件".into());
    }

    // 同目录内接收完整后才替换目标文件，下载中断或写入失败时保留原件。
    let dir = path.parent().ok_or("保存路径无效")?;
    let (file, temp) = tempfile::NamedTempFile::new_in(dir)
        .map_err(write_error)?
        .into_parts();
    let mut output = tokio::fs::File::from_std(file);
    let mut received = 0;
    while let Some(bytes) = response.chunk().await.map_err(|_| "附件下载中断")? {
        received += bytes.len() as u64;
        output.write_all(&bytes).await.map_err(write_error)?;
    }
    if received != size {
        return Err("附件大小与消息记录不符".into());
    }
    output.flush().await.map_err(write_error)?;
    drop(output);
    temp.persist(path).map_err(|e| write_error(e.error))
}

fn write_error(e: std::io::Error) -> String {
    format!("写入失败：{e}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    #[test]
    fn only_suggest_a_filename() {
        assert_eq!(suggested_name("目录/示例.tar.gz"), "示例.tar.gz");
        assert_eq!(suggested_name(r"C:\dir\配置.conf"), "配置.conf");
        assert_eq!(suggested_name(".."), "附件");
    }

    #[tokio::test]
    async fn replace_only_with_complete_attachment() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let info = SidecarInfo {
            base: format!("http://127.0.0.1:{port}"),
            port,
            token: "test".into(),
        };
        let server = std::thread::spawn(move || {
            for headers in [
                "Content-Type: text/html",
                "Content-Disposition: attachment",
                "Content-Disposition: attachment",
            ] {
                let (mut socket, _) = listener.accept().unwrap();
                let request: Vec<_> = BufReader::new(&socket)
                    .lines()
                    .map(Result::unwrap)
                    .take_while(|s| !s.is_empty())
                    .collect();
                assert_eq!(request[0], "GET /api/cloud/support/files/41 HTTP/1.1");
                assert!(request
                    .iter()
                    .any(|s| s.eq_ignore_ascii_case("authorization: Bearer test")));
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\n{headers}\r\nContent-Length: 3\r\n\r\n"
                )
                .unwrap();
                socket.write_all(&[0, 255, 42]).unwrap();
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("原件.conf");
        std::fs::write(&path, b"original").unwrap();
        for size in [3, 4] {
            assert!(download(&info, "41", &path, size).await.is_err());
            assert_eq!(std::fs::read(&path).unwrap(), b"original");
            assert_eq!(dir.path().read_dir().unwrap().count(), 1);
        }
        download(&info, "41", &path, 3).await.unwrap();
        assert_eq!(std::fs::read(path).unwrap(), [0, 255, 42]);
        server.join().unwrap();
    }
}
