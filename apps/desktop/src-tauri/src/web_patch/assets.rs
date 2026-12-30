//! 模块仅提供同一版本的页面和静态资源。启动页始终由安装包提供。

use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use cssparser::{ParseError, Parser, ParserInput, Token};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use tauri::{App, Assets, Manager, Runtime};
use tauri_utils::assets::{AssetKey, AssetsIter, CspHash, SCRIPT_NONCE_TOKEN, STYLE_NONCE_TOKEN};
use tauri_utils::config::DisabledCspModificationKind;
use tauri_utils::html2::{inject_nonce_token, normalize_script_for_csp, parse_doc, serialize_doc};

const PAGES: [&str; 3] = ["index.html", "pet.html", "render.html"];
const STARTUP: &str = "/startup.html";
type Files = HashMap<String, Vec<u8>>;

pub(super) struct Bundle {
    pub revision: u32,
    files: Files,
    hashes: HashMap<String, Vec<String>>,
}

/// 文件名只作为内存索引，不转换为本机路径，也不对其做 URL 解码。
pub(super) fn valid_path(path: &str) -> bool {
    PAGES.contains(&path)
        || (path.starts_with("assets/")
            && path.len() <= 512
            && !path.contains("..")
            && path.split('/').all(|part| {
                !part.is_empty()
                    && !part.starts_with('.')
                    && !part.ends_with('.')
                    && part
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
            })
            && !path.to_ascii_lowercase().ends_with(".html"))
}

impl Bundle {
    pub fn prepare(
        revision: u32,
        mut files: Files,
        policy: &DisabledCspModificationKind,
    ) -> Result<Self> {
        for (path, bytes) in &files {
            if path.ends_with(".js") || path.ends_with(".mjs") {
                std::str::from_utf8(bytes).context("界面脚本编码无效")?;
            } else if path.ends_with(".css") {
                check_css(std::str::from_utf8(bytes)?, &files)?;
            }
        }
        let mut hashes = HashMap::new();
        for path in PAGES {
            let source = files
                .remove(path)
                .with_context(|| format!("缺少界面入口：{path}"))?;
            ensure!(source.len() <= 1024 * 1024, "界面入口过大");
            let html = String::from_utf8(source)?;
            ensure!(
                !html.contains(SCRIPT_NONCE_TOKEN) && !html.contains(STYLE_NONCE_TOKEN),
                "界面入口包含保留标记"
            );
            let doc = parse_doc(html);
            let mut entry = false;
            let mut scripts = Vec::new();
            for element in doc.select("*").nodes() {
                let tag = element.node_name().context("界面元素无效")?;
                for attr in element.attrs() {
                    let key = attr.name.local.as_ref();
                    match key {
                        "src" | "href" => {
                            let path = attr.value.strip_prefix('/').unwrap_or(&attr.value);
                            ensure!(
                                path.starts_with("assets/") && files.contains_key(path),
                                "界面引用了模块以外的资源"
                            );
                            let js = path.ends_with(".js") || path.ends_with(".mjs");
                            match (tag.as_ref(), key) {
                                ("script", "src")
                                    if js && element.attr("type").as_deref() == Some("module") =>
                                {
                                    entry = true
                                }
                                ("link", "href")
                                    if (element.attr("rel").as_deref()
                                        == Some("modulepreload")
                                        && js)
                                        || (element.attr("rel").as_deref()
                                            == Some("stylesheet")
                                            && path.ends_with(".css")) => {}
                                _ => anyhow::bail!("界面资源类型无效"),
                            }
                        }
                        "fill" | "stroke" => check_css(&attr.value, &files)?,
                        "id" | "class" | "lang" | "charset" | "name" | "content" | "media"
                        | "type" | "rel" | "crossorigin" | "width" | "height" | "viewBox"
                        | "stroke-width" | "stroke-linecap" | "stroke-linejoin"
                        | "vector-effect" | "aria-hidden" | "aria-label" | "d" | "opacity" => {}
                        _ => anyhow::bail!("界面元素属性无效：{key}"),
                    }
                }
                match tag.as_ref() {
                    "style" => check_css(&element.text(), &files)?,
                    "script" => {
                        let text = element.text();
                        if !text.is_empty() && policy.can_modify("script-src") {
                            let hash = Sha256::digest(normalize_script_for_csp(text.as_bytes()));
                            scripts.push(format!("'sha256-{}'", STANDARD.encode(hash)));
                        }
                    }
                    "html" | "head" | "body" | "meta" | "title" | "link" | "div" | "output"
                    | "svg" | "path" => {}
                    _ => anyhow::bail!("界面入口包含不支持的元素：{tag}"),
                }
            }
            ensure!(entry, "界面缺少入口脚本：{path}");
            inject_nonce_token(&doc, policy);
            hashes.insert(path.to_string(), scripts);
            files.insert(path.to_string(), serialize_doc(&doc));
        }
        Ok(Self {
            revision,
            files,
            hashes,
        })
    }
}

/// CSS 中的函数名和地址可以转义，按解析后的词法单元校验。
fn check_css(text: &str, files: &Files) -> Result<()> {
    fn local(url: &str, files: &Files) -> bool {
        url.starts_with("data:image/")
            || (url.starts_with("/assets/") && files.contains_key(&url[1..]))
    }
    fn scan<'i>(
        p: &mut Parser<'i, '_>,
        files: &Files,
        depth: usize,
    ) -> Result<(), ParseError<'i, ()>> {
        if depth > 64 {
            return Err(p.new_custom_error(()));
        }
        while let Ok(token) = p.next() {
            match token {
                Token::UnquotedUrl(url) if !local(url, files) => return Err(p.new_custom_error(())),
                Token::AtKeyword(name) if name.eq_ignore_ascii_case("import") => {
                    return Err(p.new_custom_error(()))
                }
                Token::Function(name) if name.eq_ignore_ascii_case("url") => {
                    p.parse_nested_block(|p| {
                        if !local(p.expect_string()?, files) {
                            return Err(p.new_custom_error(()));
                        }
                        Ok(())
                    })?;
                }
                Token::Function(name)
                    if matches!(
                        name.to_ascii_lowercase().as_str(),
                        "image-set" | "-webkit-image-set" | "image" | "src"
                    ) =>
                {
                    return Err(p.new_custom_error(()))
                }
                Token::Function(_)
                | Token::CurlyBracketBlock
                | Token::SquareBracketBlock
                | Token::ParenthesisBlock => {
                    p.parse_nested_block(|p| scan(p, files, depth + 1))?;
                }
                t if t.is_parse_error() => return Err(p.new_custom_error(())),
                _ => {}
            }
        }
        Ok(())
    }
    scan(&mut Parser::new(&mut ParserInput::new(text)), files, 0)
        .map_err(|_| anyhow::anyhow!("界面样式无效或引用了模块以外的资源"))
}

pub(super) type Loaded = Arc<OnceLock<Bundle>>;

pub(super) struct WebAssets<R: Runtime> {
    pub embedded: Box<dyn Assets<R>>,
    pub loaded: Loaded,
}

impl<R: Runtime> Assets<R> for WebAssets<R> {
    fn setup(&self, app: &App<R>) {
        self.embedded.setup(app);
        app.manage(self.loaded.clone());
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        match self.loaded.get() {
            Some(bundle) if key.as_ref() != STARTUP => bundle
                .files
                .get(key.as_ref().strip_prefix('/')?)
                .map(|bytes| Cow::Borrowed(bytes.as_slice())),
            _ => self.embedded.get(key),
        }
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        let Some(bundle) = self.loaded.get() else {
            return self.embedded.iter();
        };
        let startup = self.embedded.iter().filter(|(path, _)| path == STARTUP);
        Box::new(startup.chain(bundle.files.iter().map(|(path, bytes)| {
            (
                Cow::Owned(format!("/{path}")),
                Cow::Borrowed(bytes.as_slice()),
            )
        })))
    }

    fn csp_hashes(&self, key: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        match self.loaded.get() {
            Some(bundle) if key.as_ref() != STARTUP => Box::new(
                bundle
                    .hashes
                    .get(key.as_ref().trim_start_matches('/'))
                    .into_iter()
                    .flatten()
                    .map(|s| CspHash::Script(s)),
            ),
            _ => self.embedded.csp_hashes(key),
        }
    }
}
