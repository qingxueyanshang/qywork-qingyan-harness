//! 覆盖签名、更新来源、原子激活、降级拒绝、损坏回退、Tauri 资源加载和内容安全策略。

use super::assets::{valid_path, Bundle, Loaded, WebAssets};
use super::manifest::{bounded, Target, MAX_MANIFEST};
use super::store::Store;
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::HashMap;
use std::io::{Cursor, Write};
use std::{fs, path::Path};
use tauri::test::{mock_builder, mock_context, MockRuntime};
use tauri::Assets;
use tauri_utils::assets::{AssetKey, AssetsIter, CspHash};
use zip::{write::SimpleFileOptions, ZipWriter};

fn pages() -> HashMap<String, Vec<u8>> {
    let page = br#"<script type="module" src="/assets/app.js"></script>"#;
    HashMap::from([
        (
            "index.html".into(),
            [
                b"<script>one\r\ntwo</script><style>body{margin:0}</style>".as_slice(),
                page,
            ]
            .concat(),
        ),
        ("pet.html".into(), page.to_vec()),
        ("render.html".into(), page.to_vec()),
        ("assets/app.js".into(), b"console.log(1)".to_vec()),
    ])
}

fn archive(files: HashMap<String, Vec<u8>>) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in files {
        zip.start_file(
            name,
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated),
        )
        .unwrap();
        zip.write_all(&bytes).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

fn signing_key() -> (EcdsaKeyPair, String) {
    let rng = SystemRandom::new();
    let algorithm = &ECDSA_P256_SHA256_ASN1_SIGNING;
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(algorithm, &rng).unwrap();
    let key = EcdsaKeyPair::from_pkcs8(algorithm, pkcs8.as_ref(), &rng).unwrap();
    let mut spki = STANDARD
        .decode("MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgA=")
        .unwrap();
    spki.extend_from_slice(key.public_key().as_ref());
    (key, STANDARD.encode(spki))
}

fn signed(key: &EcdsaKeyPair, bytes: &[u8], revision: u32) -> Value {
    let hash = format!("{:x}", Sha256::digest(bytes));
    let len = bytes.len();
    let payload = format!("QyWork-Web-1\npreview\nwindows\n1.0.0\n12\n{revision}\n{len}\n{hash}\n");
    let signature = key.sign(&SystemRandom::new(), payload.as_bytes()).unwrap();
    json!({"channel":"preview", "os":"windows", "version":"1.0.0", "build":12,
        "revision":revision, "bytes":len, "sha256":hash, "notes":"界面更新", "signature":STANDARD.encode(signature.as_ref())})
}

fn preview(public_key: &str) -> Target<'_> {
    Target {
        channel: "preview",
        os: "windows",
        version: "1.0.0",
        build: 12,
        public_key,
        token: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    }
}

#[tokio::test]
async fn feed_and_download_are_bound_to_the_installed_target() {
    let (key, public) = signing_key();
    let target = preview(&public);
    let feed = target.request(None).unwrap().build().unwrap();
    assert_eq!(
        feed.url().as_str(),
        "https://qywork.io/download/updates/preview/windows/web/1.0.0/12/latest.json"
    );
    assert!(feed.headers()["authorization"].is_sensitive());
    let data = archive(pages());
    let mut doc = signed(&key, &data, 5);
    doc["url"] = json!("https://example.com/untrusted");
    let response = |status, bytes| {
        tauri::http::Response::builder()
            .status(status)
            .body::<Vec<u8>>(bytes)
            .unwrap()
            .into()
    };
    let patch = target
        .latest(response(200u16, serde_json::to_vec(&doc).unwrap()))
        .await
        .unwrap()
        .unwrap();
    let request = target
        .request(Some(patch.revision))
        .unwrap()
        .build()
        .unwrap();
    assert_eq!(
        request.url().as_str(),
        "https://qywork.io/download/updates/preview/windows/web/1.0.0/12/5/web.zip"
    );
    assert_eq!(
        request.headers()["authorization"],
        feed.headers()["authorization"]
    );
    let stable = Target {
        channel: "stable",
        ..preview(&public)
    };
    assert!(!stable
        .request(None)
        .unwrap()
        .build()
        .unwrap()
        .headers()
        .contains_key("authorization"));
    assert!(stable.verify(&patch).is_err());
    assert!(preview(&signing_key().1).verify(&patch).is_err());
    for (field, value) in [
        ("version", json!("1.0.1")),
        ("os", json!("linux")),
        ("build", json!(13)),
        ("revision", json!(6)),
        ("bytes", json!(1)),
        ("sha256", json!("f".repeat(64))),
        ("signature", json!("AAAA")),
    ] {
        let mut altered = doc.clone();
        altered[field] = value;
        assert!(
            target
                .parse(&serde_json::to_vec(&altered).unwrap())
                .is_err(),
            "{field}"
        );
    }
    for status in [204, 404] {
        assert!(target
            .latest(response(status, vec![]))
            .await
            .unwrap()
            .is_none());
    }
    for status in [206, 302, 403, 500] {
        assert!(target.latest(response(status, vec![])).await.is_err());
        assert!(bounded(response(status, vec![]), patch.bytes)
            .await
            .is_err());
    }
    assert!(target
        .latest(response(200, vec![b' '; MAX_MANIFEST + 1]))
        .await
        .is_err());
    assert!(bounded(response(200, data.clone()), patch.bytes - 1)
        .await
        .is_err());
    let bytes = bounded(response(200, data), patch.bytes).await.unwrap();
    assert!(patch.unpack(&bytes, &Default::default()).is_ok());
}

#[test]
fn only_verified_activation_changes_the_next_launch_and_never_rolls_back() {
    let (key, public) = signing_key();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../.tmp/cargo-tests");
    fs::create_dir_all(&dir).unwrap();
    let temp = tempfile::tempdir_in(dir).unwrap();
    let store = Store {
        target: preview(&public),
        dir: temp.path().join("web"),
        policy: &Default::default(),
    };
    let bytes = archive(pages());
    let patch = |n| {
        store
            .target
            .parse(&serde_json::to_vec(&signed(&key, &bytes, n)).unwrap())
            .unwrap()
    };
    let first = patch(1);
    let next = patch(2);
    assert!(store.stage(&first, &bytes[1..], 0).is_err());
    assert!(!store.dir.exists());
    store.stage(&first, &bytes, 0).unwrap();
    assert!(store.load().unwrap().is_none());
    store.activate(&first, 0).unwrap();
    let running = store.load().unwrap().unwrap();
    store.stage(&next, &bytes, 1).unwrap();
    let mut damaged = bytes.clone();
    damaged[0] ^= 1;
    fs::write(store.archive(&next), &damaged).unwrap();
    assert!(store.activate(&next, 1).is_err());
    assert_eq!(store.load().unwrap().unwrap().revision, 1);
    store.stage(&next, &bytes, 1).unwrap();
    store.activate(&next, 1).unwrap();
    assert_eq!(running.revision, 1);
    assert_eq!(store.load().unwrap().unwrap().revision, 2);
    assert!(store.activate(&next, 0).is_err());
    assert!(store.stage(&first, &bytes, 0).is_err());
    fs::write(store.archive(&first), &bytes).unwrap();
    fs::write(
        store.dir.join("active-1.json"),
        serde_json::to_vec(&first).unwrap(),
    )
    .unwrap();
    fs::write(store.archive(&next), &damaged).unwrap();
    assert!(store.load().is_err());
    assert!(store.activate(&first, 0).is_err());
    fs::write(
        store.dir.join("active-2.json"),
        serde_json::to_vec(&first).unwrap(),
    )
    .unwrap();
    assert!(store.load().is_err());
    assert_eq!(store.highest().unwrap(), 2);
    let third = patch(3);
    store.stage(&third, &bytes, 0).unwrap();
    store.activate(&third, 0).unwrap();
    assert_eq!(store.load().unwrap().unwrap().revision, 3);
}

#[test]
fn even_signed_archives_must_only_include_valid_web_assets() {
    let (key, public) = signing_key();
    let target = preview(&public);
    let rejected = |bytes: &[u8]| {
        let patch = target
            .parse(&serde_json::to_vec(&signed(&key, bytes, 1)).unwrap())
            .unwrap();
        assert!(patch.unpack(bytes, &Default::default()).is_err());
    };
    for path in [
        "startup.html",
        "assets/../escape.js",
        "assets/file.HTML",
        "assets/C:drive",
        "plugin.exe",
    ] {
        let mut files = pages();
        files.insert(path.to_owned(), vec![1]);
        rejected(&archive(files));
    }
    let mut files = pages();
    files.insert("assets/bad.js".to_owned(), vec![1]);
    let mut data = archive(files);
    let at = data
        .windows(13)
        .position(|s| s == b"assets/bad.js")
        .unwrap();
    data[at..at + 13].copy_from_slice(b"../outside.js");
    rejected(&data);
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    zip.add_symlink("assets/out.js", "../outside", SimpleFileOptions::default())
        .unwrap();
    for (name, data) in pages() {
        zip.start_file(name, SimpleFileOptions::default()).unwrap();
        zip.write_all(&data).unwrap();
    }
    rejected(&zip.finish().unwrap().into_inner());
}

struct Embedded;
impl Assets<MockRuntime> for Embedded {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        self.iter()
            .find(|(p, _)| p == key.as_ref())
            .map(|(_, bytes)| bytes)
    }
    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(
            ["/startup.html", "/index.html", "/assets/previous.js"]
                .into_iter()
                .map(|path| (Cow::Borrowed(path), Cow::Borrowed(b"embedded".as_slice()))),
        )
    }
    fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::once(CspHash::Script("'sha256-embedded'")))
    }
}

#[test]
fn module_is_complete_and_uses_the_original_tauri_resolver() {
    let loaded = Loaded::default();
    let assets = WebAssets {
        embedded: Box::new(Embedded),
        loaded: loaded.clone(),
    };
    assert_eq!(
        assets.get(&"index.html".into()).unwrap().as_ref(),
        b"embedded"
    );
    assert!(loaded
        .set(Bundle::prepare(3, pages(), &Default::default()).unwrap())
        .is_ok());
    assert_eq!(loaded.get().unwrap().revision, 3);
    assert!(assets.get(&"assets/previous.js".into()).is_none());
    let mut context = mock_context(assets);
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    context.config_mut().app.security =
        serde_json::from_value(config["app"]["security"].clone()).unwrap();
    let app = mock_builder().build(context).unwrap();
    let resolver = app.asset_resolver();
    let startup = resolver.get("/startup.html".into()).unwrap();
    assert_eq!(startup.bytes(), b"embedded");
    assert!(startup.csp_header().unwrap().contains("sha256-embedded"));
    assert_eq!(resolver.iter().count(), 5);
    assert_eq!(
        resolver.get("/assets/app.js".into()).unwrap().bytes(),
        b"console.log(1)"
    );
    let main = resolver.get("/".into()).unwrap();
    let hash = STANDARD.encode(Sha256::digest(b"one\ntwo"));
    let csp = main.csp_header().unwrap();
    assert!(csp.contains(&format!("'sha256-{hash}'")));
    assert!(csp.contains("'wasm-unsafe-eval'"));
    assert!(!csp.contains("sha256-embedded"));
    let html = std::str::from_utf8(main.bytes()).unwrap();
    let nonce = html
        .split("nonce=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap();
    assert!(!nonce.contains("__TAURI"));
    assert!(csp.contains(&format!("'nonce-{nonce}'")));
    for key in ["/pet.html", "/render.html"] {
        let page = resolver.get(key.into()).unwrap();
        assert!(!page.csp_header().unwrap().contains(&hash));
        assert!(std::str::from_utf8(page.bytes())
            .unwrap()
            .contains("/assets/app.js"));
    }
}

#[test]
fn rejects_escapes_missing_files_and_external_resources() {
    for path in [
        "../index.html",
        "startup.html",
        "/assets/a.js",
        "assets/../a.js",
        "assets//x",
        "assets/%2e%2e/x",
        "assets/a\\x",
        "assets/x:ads",
        "assets/a.html",
        "https://example.com/a.js",
    ] {
        assert!(!valid_path(path), "{path}");
    }
    for missing in ["index.html", "pet.html", "render.html", "assets/app.js"] {
        let mut files = pages();
        files.remove(missing);
        assert!(Bundle::prepare(1, files, &Default::default()).is_err());
    }
    for html in [
        r#"<base href="https://example.com">"#,
        r#"<script type="module" src="//example.com/a.js"></script>"#,
        r#"<link rel="stylesheet" href="https&#58;//example.com/a.css">"#,
        "<iframe srcdoc='hello'></iframe>",
        "<meta http-equiv='refresh' content='0;url=https://example.com'>",
        "<style>@import 'https://example.com/a.css';</style>",
    ] {
        let mut files = pages();
        files
            .get_mut("index.html")
            .unwrap()
            .extend_from_slice(html.as_bytes());
        assert!(
            Bundle::prepare(1, files, &Default::default()).is_err(),
            "{html}"
        );
    }
    for css in [
        r"a{background:u\72l(//example.com)}",
        r#"@media screen{a{background:url("https://example.com")}}"#,
        "body{background:image-set('//example.com' 1x)}",
    ] {
        let mut files = pages();
        files.insert("assets/app.css".into(), css.as_bytes().to_vec());
        assert!(
            Bundle::prepare(1, files, &Default::default()).is_err(),
            "{css}"
        );
    }
}
