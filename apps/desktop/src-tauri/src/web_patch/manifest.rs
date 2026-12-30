//! 更新目标和下载地址仅由安装包决定。签名绑定该目标、修订号、压缩包长度和摘要。

use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{redirect, Client, RequestBuilder, StatusCode};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_ASN1};
use serde::{Deserialize, Serialize};
use std::time::Duration;

const MAX_NUMBER: u32 = 2_100_000_000;
const MAX_ARCHIVE: usize = 64 * 1024 * 1024;
pub(super) const MAX_MANIFEST: usize = 256 * 1024;

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Patch {
    pub revision: u32,
    pub notes: String,
    channel: String,
    os: String,
    version: String,
    build: u32,
    pub(super) bytes: usize,
    pub(crate) sha256: String,
    signature: String,
}

pub(super) struct Target<'a> {
    pub channel: &'a str,
    pub os: &'a str,
    pub version: &'a str,
    pub build: u32,
    pub public_key: &'a str,
    pub token: Option<&'a str>,
}

fn hex64(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn installed() -> Result<Option<Target<'static>>> {
    let Some(public_key) = option_env!("QYWORK_WEB_PUBLIC_KEY").filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let channel = option_env!("QYWORK_UPDATE_CHANNEL").unwrap_or("stable");
    let build = option_env!("QYWORK_BUILD_NUMBER").context("安装包缺少构建号")?;
    let number = build.parse::<u32>().context("安装包构建号无效")?;
    ensure!(
        (1..=MAX_NUMBER).contains(&number) && number.to_string() == build,
        "安装包构建号无效"
    );
    let token = match channel {
        "stable" => None,
        "preview" => Some(
            option_env!("QYWORK_PREVIEW_TOKEN")
                .filter(|token| hex64(token))
                .context("内测更新凭据无效")?,
        ),
        _ => anyhow::bail!("安装包更新通道无效"),
    };
    Ok(Some(Target {
        channel,
        os: std::env::consts::OS,
        version: env!("CARGO_PKG_VERSION"),
        build: number,
        public_key,
        token,
    }))
}

impl Target<'_> {
    pub fn verify(&self, patch: &Patch) -> Result<()> {
        ensure!(
            patch.channel == self.channel
                && patch.os == self.os
                && patch.version == self.version
                && patch.build == self.build,
            "界面补丁与本机版本、系统、构建号或更新通道不符"
        );
        ensure!(
            (1..=MAX_NUMBER).contains(&patch.revision)
                && (1..=MAX_ARCHIVE).contains(&patch.bytes)
                && hex64(&patch.sha256),
            "界面补丁清单无效"
        );
        // DER SPKI 固定为 id-ecPublicKey、prime256v1 和未压缩的公钥点。
        const SPKI: &[u8] = b"\x30\x59\x30\x13\x06\x07\x2a\x86\x48\xce\x3d\x02\x01\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07\x03\x42\x00";
        let der = STANDARD
            .decode(self.public_key)
            .context("界面补丁公钥无效")?;
        let point = der
            .strip_prefix(SPKI)
            .filter(|p| p.len() == 65 && p[0] == 4)
            .context("界面补丁公钥无效")?;
        let payload = format!(
            "QyWork-Web-1\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
            self.channel,
            self.os,
            self.version,
            self.build,
            patch.revision,
            patch.bytes,
            patch.sha256
        );
        let signature = STANDARD
            .decode(&patch.signature)
            .context("界面补丁签名无效")?;
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, point)
            .verify(payload.as_bytes(), &signature)
            .map_err(|_| anyhow::anyhow!("界面补丁签名无效"))
    }

    pub fn parse(&self, bytes: &[u8]) -> Result<Patch> {
        ensure!(bytes.len() <= MAX_MANIFEST, "界面补丁清单过长");
        let patch = serde_json::from_slice(bytes).context("界面补丁清单无效")?;
        self.verify(&patch)?;
        Ok(patch)
    }

    pub fn request(&self, revision: Option<u32>) -> Result<RequestBuilder> {
        let root = format!(
            "https://qywork.io/download/updates/{}/{}/web/{}/{}",
            self.channel, self.os, self.version, self.build
        );
        let url = match revision {
            Some(number) => format!("{root}/{number}/web.zip"),
            None => format!("{root}/latest.json"),
        };
        let request = Client::builder()
            .https_only(true)
            .redirect(redirect::Policy::none())
            .connect_timeout(Duration::from_secs(30))
            .read_timeout(Duration::from_secs(60))
            .build()?
            .get(url);
        match self.channel {
            "stable" => Ok(request),
            "preview" => Ok(request.bearer_auth(self.token.context("缺少内测更新凭据")?)),
            _ => anyhow::bail!("安装包更新通道无效"),
        }
    }

    pub async fn latest(&self, response: reqwest::Response) -> Result<Option<Patch>> {
        if matches!(
            response.status(),
            StatusCode::NO_CONTENT | StatusCode::NOT_FOUND
        ) {
            return Ok(None);
        }
        self.parse(&bounded(response, MAX_MANIFEST).await?)
            .map(Some)
    }
}

pub(super) async fn bounded(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>> {
    ensure!(
        response.status() == StatusCode::OK,
        "界面补丁请求失败：{}",
        response.status()
    );
    ensure!(
        response.content_length().unwrap_or(0) <= limit as u64,
        "界面补丁响应过大"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(chunk.len() <= limit - bytes.len(), "界面补丁响应过大");
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
