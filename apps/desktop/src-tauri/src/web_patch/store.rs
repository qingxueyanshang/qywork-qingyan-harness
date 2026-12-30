//! 下载文件按摘要存放。只有原子发布的最高修订清单可以决定启动时使用的模块。

use super::{
    assets::Bundle,
    manifest::{Target, MAX_MANIFEST},
    Patch,
};
use anyhow::{ensure, Context, Result};
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use tauri_utils::config::DisabledCspModificationKind;
use tempfile::NamedTempFile;

pub(super) struct Store<'a> {
    pub target: Target<'a>,
    pub dir: PathBuf,
    pub policy: &'a DisabledCspModificationKind,
}

fn plain(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return false;
        }
    }
    !meta.is_symlink()
}

fn read(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        plain(&meta) && meta.is_file() && meta.len() <= limit as u64,
        "界面补丁文件无效"
    );
    let mut bytes = Vec::new();
    File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "界面补丁文件过大");
    Ok(bytes)
}

impl Store<'_> {
    fn manifest(&self, revision: u32) -> PathBuf {
        self.dir.join(format!("active-{revision}.json"))
    }

    pub fn archive(&self, patch: &Patch) -> PathBuf {
        self.dir
            .join(format!("{}-{}.zip", patch.revision, patch.sha256))
    }

    /// 清单损坏时仍保留修订号下限，不尝试加载较早的模块。
    pub fn highest(&self) -> Result<u32> {
        let meta = match fs::symlink_metadata(&self.dir) {
            Ok(meta) => meta,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e.into()),
        };
        ensure!(plain(&meta) && meta.is_dir(), "界面补丁目录无效");
        let mut highest = 0;
        for item in fs::read_dir(&self.dir)? {
            let name = item?.file_name();
            if let Some(number) = name
                .to_str()
                .and_then(|s| s.strip_prefix("active-"))
                .and_then(|s| s.strip_suffix(".json"))
                .and_then(|s| s.parse::<u32>().ok())
            {
                highest = highest.max(number);
            }
        }
        Ok(highest)
    }

    fn write(&self, bytes: &[u8]) -> Result<NamedTempFile> {
        let mut temp = NamedTempFile::new_in(&self.dir)?;
        temp.write_all(bytes)?;
        temp.as_file().sync_all()?;
        Ok(temp)
    }

    pub fn stage(&self, patch: &Patch, bytes: &[u8], running: u32) -> Result<()> {
        self.target.verify(patch)?;
        ensure!(
            patch.revision > running.max(self.highest()?),
            "界面修订号未递增"
        );
        patch.unpack(bytes, self.policy)?;
        fs::create_dir_all(&self.dir)?;
        ensure!(plain(&fs::symlink_metadata(&self.dir)?), "界面补丁目录无效");
        self.write(bytes)?.persist(self.archive(patch))?;
        Ok(())
    }

    fn selected(&self, revision: u32) -> Result<Patch> {
        let patch = self
            .target
            .parse(&read(&self.manifest(revision), MAX_MANIFEST)?)?;
        ensure!(patch.revision == revision, "界面修订号与激活记录不符");
        Ok(patch)
    }

    fn open(&self, patch: &Patch) -> Result<Bundle> {
        let bytes = read(&self.archive(patch), patch.bytes).context("无法读取已下载的界面补丁")?;
        patch.unpack(&bytes, self.policy)
    }

    pub fn activate(&self, patch: &Patch, running: u32) -> Result<()> {
        self.target.verify(patch)?;
        let previous = self.highest()?;
        ensure!(patch.revision > running.max(previous), "界面修订号未递增");
        self.open(patch)?;
        let temp = self.write(&serde_json::to_vec(patch)?)?;
        ensure!(patch.revision > self.highest()?, "界面修订号未递增");
        temp.persist_noclobber(self.manifest(patch.revision))?;
        if previous != 0 {
            if let Ok(old) = self.selected(previous) {
                let _ = fs::remove_file(self.archive(&old));
            }
            let _ = fs::remove_file(self.manifest(previous));
        }
        Ok(())
    }

    pub fn load(&self) -> Result<Option<Bundle>> {
        let revision = self.highest()?;
        if revision == 0 {
            return Ok(None);
        }
        self.open(&self.selected(revision)?).map(Some)
    }
}
