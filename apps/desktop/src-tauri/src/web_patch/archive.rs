//! 已验签清单中的摘要覆盖整个 ZIP；只在内存中展开，不把条目路径交给文件系统。

use super::{
    assets::{valid_path, Bundle},
    Patch,
};
use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Cursor, Read};
use tauri_utils::config::DisabledCspModificationKind;
use zip::ZipArchive;

const MAX_FILES: usize = 4096;
const MAX_CONTENT: u64 = 256 * 1024 * 1024;

impl Patch {
    pub(super) fn unpack(
        &self,
        bytes: &[u8],
        policy: &DisabledCspModificationKind,
    ) -> Result<Bundle> {
        ensure!(
            bytes.len() == self.bytes && format!("{:x}", Sha256::digest(bytes)) == self.sha256,
            "界面补丁与签名清单不符"
        );
        // 发布格式为无注释的普通 ZIP。读取原始条目数，避免同名条目在索引中被合并。
        let end = bytes.last_chunk::<22>().context("界面补丁压缩包不完整")?;
        ensure!(
            end.starts_with(b"PK\x05\x06") && end[20..] == [0, 0],
            "界面补丁压缩包格式无效"
        );
        let count = u16::from_le_bytes([end[10], end[11]]) as usize;
        ensure!(
            (1..=MAX_FILES).contains(&count) && end[8..10] == end[10..12],
            "界面补丁资源数量无效"
        );
        let mut zip = ZipArchive::new(Cursor::new(bytes))?;
        ensure!(
            zip.len() == count && zip.offset() == 0 && !zip.has_overlapping_files()?,
            "界面补丁包含重复或重叠的资源"
        );
        let mut files = HashMap::new();
        let mut remaining = MAX_CONTENT;
        for index in 0..count {
            let file = zip.by_index(index)?;
            let path = file.name().to_string();
            ensure!(
                file.is_file() && file.name_raw() == path.as_bytes() && valid_path(&path),
                "界面补丁包含无效的资源路径"
            );
            // 目录记录与本地文件头必须指向同一文件。
            let header = bytes
                .get(usize::try_from(file.header_start())?..)
                .context("界面补丁文件头无效")?;
            ensure!(
                header.len() >= 30
                    && u16::from_le_bytes([header[26], header[27]]) as usize == path.len()
                    && header[30..].starts_with(path.as_bytes()),
                "界面补丁文件名不一致"
            );
            let size = file.size();
            ensure!(size > 0 && size <= remaining, "界面补丁资源长度无效");
            remaining -= size;
            let mut data = Vec::new();
            file.take(size + 1).read_to_end(&mut data)?;
            ensure!(data.len() as u64 == size, "界面补丁解压长度不符");
            files.insert(path, data);
        }
        Bundle::prepare(self.revision, files, policy)
    }
}
