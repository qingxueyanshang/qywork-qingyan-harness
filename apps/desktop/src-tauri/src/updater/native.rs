//! 原生更新只接受当前安装系统和渠道的清单。未标注构建号的正式发行只按产品版本升级。

use super::{install_location_error, package::Package, UpdateOwner};
use reqwest::header::{HeaderValue, AUTHORIZATION};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterBuilder, UpdaterExt};

#[cfg(test)]
mod tests;

const DOWNLOAD: &str = "https://qywork.io/download";
const MAX_BUILD: u32 = 2_100_000_000;
pub(super) const PUBLIC_KEY: Option<&str> = option_env!("QYWORK_UPDATER_PUBLIC_KEY");
pub(super) const CHANNEL: &str = match option_env!("QYWORK_UPDATE_CHANNEL") {
    Some(channel) => channel,
    None => "stable",
};

pub(super) struct Source {
    pub build: u32,
    channel: &'static str,
    token: Option<&'static str>,
}

pub(super) fn source() -> Result<Source, String> {
    Source::new(
        CHANNEL,
        option_env!("QYWORK_BUILD_NUMBER"),
        option_env!("QYWORK_PREVIEW_TOKEN"),
    )
}

impl Source {
    fn new(
        channel: &'static str,
        build: Option<&str>,
        token: Option<&'static str>,
    ) -> Result<Self, String> {
        let build = match build {
            None if channel == "stable" => 0,
            Some(raw) => raw
                .parse::<u32>()
                .ok()
                .filter(|n| (1..=MAX_BUILD).contains(n) && n.to_string() == raw)
                .ok_or("安装包构建号无效")?,
            _ => return Err("安装包缺少构建号".into()),
        };
        let token = match channel {
            "stable" => None,
            "preview" => Some(
                token
                    .filter(|value| hex(value, 64))
                    .ok_or("内测更新凭据无效")?,
            ),
            _ => return Err("安装包更新通道无效".into()),
        };
        Ok(Self {
            build,
            channel,
            token,
        })
    }

    fn urls(&self, os: &str) -> Vec<String> {
        let mut urls = vec![format!(
            "{DOWNLOAD}/updates/{}/{os}/latest.json",
            self.channel
        )];
        if self.channel == "stable" {
            urls.push(format!("{DOWNLOAD}/{os}/latest.json"));
            urls.push(format!("{DOWNLOAD}/latest.json"));
        }
        urls
    }

    fn configure(
        &self,
        builder: UpdaterBuilder,
        known: Option<String>,
    ) -> Result<UpdaterBuilder, String> {
        // 回调不包含附加字段。同版本先取得原始清单，再与本机构建号及待安装构建号比较。
        let builder = builder.version_comparator(move |installed, release| {
            release.version.pre.is_empty()
                && release.version.build.is_empty()
                && release.version >= installed
                && known.as_ref().map_or(true, |version| {
                    version.parse().is_ok_and(|v| release.version >= v)
                })
        });
        let Some(token) = self.token else {
            return Ok(builder);
        };
        // 插件将同一组请求头用于检查和下载；下载地址必须在下载前完成核对。
        let mut value =
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| "内测更新凭据无效")?;
        value.set_sensitive(true);
        builder
            .header(AUTHORIZATION, value)
            .map_err(|_| "内测更新凭据无效".into())
    }
}

fn hex(text: &str, length: usize) -> bool {
    text.len() == length
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Artifact {
    pub build: u32,
    bytes: u64,
    sha256: String,
}

impl Artifact {
    pub fn verify(&self, data: &[u8]) -> Result<(), String> {
        if self.bytes != data.len() as u64 || self.sha256 != format!("{:x}", Sha256::digest(data)) {
            return Err("安装包与更新清单不符".into());
        }
        Ok(())
    }
}

fn filename(os: &str, version: &str, deb: bool) -> String {
    match os {
        "windows" => format!("QyWork_{version}_x64-setup.exe"),
        "macos" => "QyWork_universal.app.tar.gz".into(),
        "linux" if deb => format!("QyWork_{version}_amd64.deb"),
        "linux" => format!("QyWork_{version}_amd64.AppImage"),
        _ => unreachable!(),
    }
}

/// 旧发行没有构建信息，不允许部分字段缺失的分渠道清单按旧发行处理。
fn artifact(
    source: &Source,
    os: &str,
    deb: bool,
    version: &str,
    raw: &Value,
    url: &str,
) -> Result<Option<Artifact>, String> {
    let name = filename(os, version, deb);
    if raw.get("version").and_then(Value::as_str) != Some(version)
        || raw.get("os").is_some_and(|value| value != os)
        || raw.get("revision").is_some()
        || !raw["platforms"].is_object()
    {
        return Err("更新清单与本机不符".into());
    }
    if source.channel == "stable"
        && ["channel", "kind", "build", "files"]
            .iter()
            .all(|key| raw.get(*key).is_none())
    {
        if url != format!("{DOWNLOAD}/v{version}/{name}") {
            return Err("发行版下载地址不符".into());
        }
        return Ok(None);
    }
    if raw["channel"] != source.channel
        || !matches!(raw["kind"].as_str(), Some("patch" | "release"))
    {
        return Err("更新通道或类型不符".into());
    }
    let build = raw["build"]
        .as_u64()
        .filter(|n| (1..=u64::from(MAX_BUILD)).contains(n))
        .ok_or("更新构建号无效")? as u32;
    if url != format!("{DOWNLOAD}/updates/{}/{os}/{build}/{name}", source.channel) {
        return Err("安装包下载地址不符".into());
    }
    let file = &raw["files"][&name];
    let bytes = file["bytes"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("安装包长度无效")?;
    let sha256 = file["sha256"]
        .as_str()
        .filter(|s| hex(s, 64))
        .ok_or("安装包校验值无效")?
        .to_owned();
    Ok(Some(Artifact {
        build,
        bytes,
        sha256,
    }))
}

/// 缺少本平台时不提示安装；正式发行的各平台可以分批发布。
fn platform_absent(error: &tauri_plugin_updater::Error) -> bool {
    matches!(
        error,
        tauri_plugin_updater::Error::TargetNotFound(_)
            | tauri_plugin_updater::Error::TargetsNotFound(_)
    )
}

fn candidate(
    source: &Source,
    update: Update,
    pending: Option<(&str, u32)>,
) -> Result<Option<Package>, String> {
    use tauri::utils::{config::BundleType, platform::bundle_type};
    let deb = matches!(bundle_type(), Some(BundleType::Deb));
    let artifact = artifact(
        source,
        std::env::consts::OS,
        deb,
        &update.version,
        &update.raw_json,
        update.download_url.as_str(),
    )?;
    if update.signature.trim().is_empty() {
        return Err("安装包缺少签名".into());
    }
    let build = artifact.as_ref().map_or(0, |item| item.build);
    if (artifact.is_some() && build <= source.build)
        || (artifact.is_none() && update.version == update.current_version)
        || pending.is_some_and(|(version, known)| update.version == version && build < known)
    {
        return Ok(None);
    }
    Ok(Some(Package::Native {
        update: Box::new(update),
        artifact,
        bytes: None,
    }))
}

/// 清单与安装包都禁用重定向，内测凭据仅发送至已核对的原始地址。
fn transport(client: reqwest_updater::ClientBuilder) -> reqwest_updater::ClientBuilder {
    client
        .https_only(true)
        .redirect(reqwest_updater::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(30))
        // 只限制两次读取之间的间隔，不限制整个安装包的下载时长。
        .read_timeout(Duration::from_secs(60))
}

pub(super) async fn check(
    app: &AppHandle,
    pending: Option<(String, u32)>,
) -> Result<Option<Package>, String> {
    let source = source()?;
    let known = pending.as_ref().map(|(version, _)| version.clone());
    let builder = source
        .configure(app.updater_builder(), known)?
        .pubkey(PUBLIC_KEY.unwrap_or_default().trim())
        .endpoints(
            source
                .urls(std::env::consts::OS)
                .iter()
                .map(|url| url.parse().map_err(|_| "更新地址无效"))
                .collect::<Result<_, _>>()?,
        )
        .map_err(|e| e.to_string())?
        .configure_client(transport);
    query(&source, builder, pending).await
}

async fn query(
    source: &Source,
    builder: UpdaterBuilder,
    pending: Option<(String, u32)>,
) -> Result<Option<Package>, String> {
    match builder.build().map_err(|e| e.to_string())?.check().await {
        Ok(Some(update)) => candidate(
            source,
            update,
            pending
                .as_ref()
                .map(|(version, build)| (version.as_str(), *build)),
        ),
        Ok(None) => Ok(None),
        Err(error) if platform_absent(&error) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub(super) async fn download(
    update: &Update,
    artifact: Option<&Artifact>,
    owner: &UpdateOwner,
) -> Result<Vec<u8>, String> {
    if let Some(error) = install_location_error() {
        return Err(error.into());
    }
    let mut received: u64 = 0;
    let verified = update
        .download(
            |chunk, total| {
                received += chunk as u64;
                owner.inner.lock().snapshot.progress = total
                    .filter(|t| *t > 0)
                    .map(|t| (received as f64 / t as f64 * 100.0).min(100.0));
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    if let Some(file) = artifact {
        file.verify(&verified)?;
    }
    Ok(verified)
}
