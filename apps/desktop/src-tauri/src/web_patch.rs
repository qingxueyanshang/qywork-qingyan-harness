//! 桌面界面模块只替换 Tauri 的资源提供者，不改变页面来源、窗口和 IPC 权限。

mod archive;
mod assets;
mod manifest;
mod store;
#[cfg(test)]
mod tests;

use anyhow::{ensure, Context, Result};
use assets::{Loaded, WebAssets};
pub(crate) use manifest::Patch;
use store::Store;
use tauri::{AppHandle, Manager};

pub(crate) fn context(mut context: tauri::Context) -> tauri::Context {
    if !tauri::is_dev() {
        context.assets = Box::new(WebAssets {
            embedded: context.assets,
            loaded: Loaded::default(),
        });
    }
    context
}

fn store(app: &AppHandle) -> Result<Option<Store<'_>>> {
    if tauri::is_dev() {
        return Ok(None);
    }
    let Some(target) = manifest::installed()? else {
        return Ok(None);
    };
    let dir = app.path().app_local_data_dir()?.join(format!(
        "web-{}-{}-{}-{}",
        target.channel, target.os, target.version, target.build
    ));
    let policy = &app
        .config()
        .app
        .security
        .dangerous_disable_asset_csp_modification;
    Ok(Some(Store {
        target,
        dir,
        policy,
    }))
}

/// 在启动页已创建、业务窗口尚未创建时调用。无效模块不能阻止应用启动。
pub(crate) fn load(app: &AppHandle) {
    match store(app).and_then(|s| s.map_or(Ok(None), |store| store.load())) {
        Ok(Some(bundle)) => {
            let _ = app.state::<Loaded>().set(bundle);
        }
        Ok(None) => {}
        Err(error) => log::warn!("界面补丁加载失败，使用内置界面：{error:#}"),
    }
}

pub(crate) fn current(app: &AppHandle) -> u32 {
    app.try_state::<Loaded>()
        .and_then(|loaded| loaded.get().map(|bundle| bundle.revision))
        .unwrap_or(0)
}

pub(crate) async fn check(app: &AppHandle) -> Result<Option<Patch>, String> {
    async {
        let Some(store) = store(app)? else {
            return Ok(None);
        };
        let response = store.target.request(None)?.send().await?;
        let patch = store.target.latest(response).await?;
        let floor = store.highest()?.max(current(app));
        Ok(patch.filter(|p| p.revision > floor))
    }
    .await
    .map_err(|e: anyhow::Error| e.to_string())
}

async fn fetch(app: &AppHandle, patch: &Patch) -> Result<()> {
    let store = store(app)?.context("本机不支持界面补丁")?;
    store.target.verify(patch)?;
    let running = current(app);
    ensure!(
        patch.revision > running.max(store.highest()?),
        "界面修订号未递增"
    );
    let response = store.target.request(Some(patch.revision))?.send().await?;
    let bytes = manifest::bounded(response, patch.bytes).await?;
    store.stage(patch, &bytes, running)
}

pub(crate) async fn download(app: &AppHandle, patch: &Patch) -> Result<(), String> {
    fetch(app, patch).await.map_err(|e| e.to_string())
}

pub(crate) fn activate(app: &AppHandle, patch: &Patch) -> Result<(), String> {
    store(app)
        .and_then(|store| {
            store
                .context("本机不支持界面补丁")?
                .activate(patch, current(app))
        })
        .map_err(|e| e.to_string())
}
