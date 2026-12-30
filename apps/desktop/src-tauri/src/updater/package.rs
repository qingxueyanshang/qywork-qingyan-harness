//! 只保留一个更新候选。已验签的安装包字节与下载它的清单绑定，不能用于界面补丁。

use super::{
    native::{self, Artifact},
    Snapshot, UpdateOwner,
};
use crate::web_patch::{self, Patch};
use std::sync::Arc;
use tauri::AppHandle;
use tauri_plugin_updater::Update;

#[derive(Clone)]
pub(super) enum Package {
    Native {
        update: Box<Update>,
        artifact: Option<Artifact>,
        bytes: Option<Arc<Vec<u8>>>,
    },
    Web {
        patch: Patch,
        ready: bool,
    },
}

impl Package {
    pub(super) fn ready(&self) -> bool {
        match self {
            Self::Native { bytes, .. } => bytes.is_some(),
            Self::Web { ready, .. } => *ready,
        }
    }

    pub(super) fn describe(&self, snapshot: &mut Snapshot) {
        match self {
            Self::Native {
                update, artifact, ..
            } => {
                snapshot.kind = Some(if update.version == snapshot.current_version {
                    "patch"
                } else {
                    "release"
                });
                snapshot.version = Some(update.version.clone());
                snapshot.build = artifact.as_ref().map(|file| file.build);
                snapshot.available_revision = None;
                snapshot.notes = update.body.clone().unwrap_or_default();
            }
            Self::Web { patch, .. } => {
                snapshot.kind = Some("web");
                snapshot.version = Some(snapshot.current_version.clone());
                snapshot.build = None;
                snapshot.available_revision = Some(patch.revision);
                snapshot.notes.clone_from(&patch.notes);
            }
        }
    }

    /// 清单更新说明可以单独修改。界面补丁在激活时按本次复核取得的描述重新校验文件。
    pub(super) fn select(&mut self, previous: Option<&Self>, action: &str) -> &'static str {
        match (&mut *self, previous) {
            (
                Self::Native {
                    update,
                    artifact,
                    bytes,
                },
                Some(Self::Native {
                    update: old,
                    artifact: old_file,
                    bytes: cached,
                }),
            ) => {
                if update.version == old.version
                    && artifact == old_file
                    && update.signature == old.signature
                    && update.download_url == old.download_url
                {
                    bytes.clone_from(cached);
                }
            }
            (
                Self::Web { patch, ready },
                Some(Self::Web {
                    patch: old,
                    ready: cached,
                }),
            ) if patch.revision == old.revision && patch.sha256 == old.sha256 => {
                *ready = *cached;
            }
            // 不能将界面补丁的安装确认用于其他修订或完整安装包，反之亦然。
            _ => return "available",
        }
        if self.ready() {
            "ready"
        } else if action == "check" {
            "available"
        } else {
            "downloading"
        }
    }

    pub(super) async fn download(
        &mut self,
        app: &AppHandle,
        owner: &UpdateOwner,
    ) -> Result<(), String> {
        match self {
            Self::Native {
                update,
                artifact,
                bytes,
            } => {
                *bytes = Some(Arc::new(
                    native::download(update, artifact.as_ref(), owner).await?,
                ));
            }
            Self::Web { patch, ready } => {
                web_patch::download(app, patch).await?;
                *ready = true;
            }
        }
        Ok(())
    }
}
