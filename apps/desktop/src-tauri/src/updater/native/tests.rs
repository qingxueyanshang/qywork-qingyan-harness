//! 覆盖三桌面发行清单、内测隔离、原生与界面补丁选择、验签下载和安装前复核。

use super::*;
use crate::updater::{
    latest_package, owner,
    tests::{serve, serve_once},
};
use serde_json::json;
use std::env::consts::OS;
use std::sync::Arc;
use tauri::test::{mock_builder, mock_context, noop_assets};
use tauri_plugin_updater::Error;

// 测试运行时使用菜单组件，TaskDialogIndirect 需要通用控件 v6。
#[cfg(all(windows, target_env = "msvc"))]
#[link(name = "resource", kind = "static", modifiers = "-bundle")]
extern "C" {}

const TOKEN: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
// 仅含测试公钥和固定样本的签名，不使用发行密钥。
const DATA: &str = "QyWork update test";
const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHRlc3QKUldSMFpYTjBMVzl1YkRxaU4xN1dmc2hweWJ4clFjLzRVeWdpWDhkVFN3Q1pCUWNHSUZwY2NrNHk=";
const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHRlc3QKUlVSMFpYTjBMVzl1Yk5YNHFDM05oZHZwaGllbmdsbXAyMmFqc3ZnZHhnaXNTY3Y0YXlDOU40Vld1NkM3OG9qSVl5bkZyamJYSUVWTGl0dytDeEt5S3JKbFFYMG0rbk0xN2dJPQp0cnVzdGVkIGNvbW1lbnQ6IGZpbGU6Zml4dHVyZQpsa0pZbnRTVDdCSVdpQm5Nd3h6ZEdiMkZFeE9wOGV2VTZraGlnV25IenNZb1R2cFFlblFIN1lta3MyeTFGSzFHaWdxdm85Q1ozbXo3aXpWZnhRY0dDdz09";
const SHA: &str = "26980f8fedf3112c19d0f3a54f3dcf91928e03f88908d146ddda34ad0252f8e4";

fn stable() -> Source {
    Source::new("stable", Some("14"), None).unwrap()
}
fn preview() -> Source {
    Source::new("preview", Some("14"), Some(TOKEN)).unwrap()
}

fn builder(source: &Source, address: &str, known: Option<String>) -> UpdaterBuilder {
    let mut ctx = mock_context(noop_assets());
    ctx.package_info_mut().version = "1.2.3".parse().unwrap();
    ctx.config_mut().plugins.0.insert(
        "updater".into(),
        json!({"pubkey":KEY,"dangerousInsecureTransportProtocol":true}),
    );
    let app = mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(ctx)
        .unwrap();
    source
        .configure(app.updater_builder(), known)
        .unwrap()
        .endpoints(vec![address.parse().unwrap()])
        .unwrap()
        .configure_client(|client| transport(client).https_only(false).no_proxy())
}

fn manifest(version: &str, channel: &str, build: u32) -> Value {
    let name = filename(OS, version, false);
    let url = format!("{DOWNLOAD}/updates/{channel}/{OS}/{build}/{name}");
    let target = tauri_plugin_updater::target().unwrap();
    json!({"version":version,"channel":channel,"build":build,"kind":"patch","notes":"说明",
        "commit":"a".repeat(40), "files":{name:{"bytes":DATA.len(),"sha256":SHA}},
        "platforms":{target:{"url":url,"signature":SIGNATURE}}})
}

async fn read(
    source: &Source,
    data: Value,
    pending: Option<(&str, u32)>,
) -> Result<Option<Package>, String> {
    let (address, request) = serve_once(data.to_string());
    let builder = builder(source, &address, pending.map(|(v, _)| v.into()));
    let result = query(source, builder, pending.map(|(v, b)| (v.into(), b))).await;
    // 请求在发出前失败时服务线程不会收到连接，限时等待避免门禁永久挂起。
    let header = request.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
    assert_eq!(
        header.contains(&format!("authorization: Bearer {TOKEN}")),
        source.channel == "preview"
    );
    result
}

#[test]
fn each_installation_uses_its_own_feed_before_the_shared_manifest() {
    for os in ["windows", "macos", "linux"] {
        assert_eq!(
            stable().urls(os),
            [
                format!("{DOWNLOAD}/updates/stable/{os}/latest.json"),
                format!("{DOWNLOAD}/{os}/latest.json"),
                format!("{DOWNLOAD}/latest.json"),
            ]
        );
        assert_eq!(
            preview().urls(os),
            [format!("{DOWNLOAD}/updates/preview/{os}/latest.json")]
        );
    }
    assert_eq!(Source::new("stable", None, None).unwrap().build, 0);
    for raw in [None, Some("0"), Some("01"), Some("+2"), Some("2100000001")] {
        assert!(Source::new("preview", raw, Some(TOKEN)).is_err());
    }
    for token in [None, Some(""), Some("bad\r\nheader")] {
        assert!(Source::new("preview", Some("1"), token).is_err());
    }
    assert!(Source::new("preveiw", Some("1"), Some(TOKEN)).is_err());
}

#[test]
fn missing_platform_in_manifest_is_not_an_error() {
    assert!(platform_absent(&Error::TargetNotFound(
        "darwin-aarch64".into()
    )));
    assert!(platform_absent(&Error::TargetsNotFound(vec![
        "darwin-aarch64-app".into()
    ])));
    assert!(!platform_absent(&Error::ReleaseNotFound));
}

#[test]
fn accepted_file_names_are_specific_to_system_and_installer() {
    let legacy = json!({"version":"1.2.4", "platforms":{}});
    for (os, deb, name) in [
        ("windows", false, "QyWork_1.2.4_x64-setup.exe"),
        ("linux", false, "QyWork_1.2.4_amd64.AppImage"),
        ("linux", true, "QyWork_1.2.4_amd64.deb"),
        ("macos", false, "QyWork_universal.app.tar.gz"),
    ] {
        let url = format!("{DOWNLOAD}/v1.2.4/{name}");
        assert_eq!(
            artifact(&stable(), os, deb, "1.2.4", &legacy, &url).unwrap(),
            None
        );
        assert!(artifact(&preview(), os, deb, "1.2.4", &legacy, &url).is_err());
        let data = json!({"version":"1.2.4","kind":"release","channel":"preview","build":22,
            "files":{name:{"bytes":DATA.len(),"sha256":SHA}},"platforms":{}});
        let url = format!("{DOWNLOAD}/updates/preview/{os}/22/{name}");
        let file = artifact(&preview(), os, deb, "1.2.4", &data, &url)
            .unwrap()
            .unwrap();
        file.verify(DATA.as_bytes()).unwrap();
        assert!(file.verify(b"short").is_err());
        assert!(file.verify(&[0; DATA.len()]).is_err());
        for bad in [
            url.replace("preview", "stable"),
            url.replace("/22/", "/23/"),
            url.replace("qywork.io", "example.com"),
            format!("{url}?v=1"),
            format!("{url}.sig"),
        ] {
            assert!(artifact(&preview(), os, deb, "1.2.4", &data, &bad).is_err());
        }
    }
}

#[tokio::test]
async fn product_and_build_must_advance_without_rolling_back_a_pending_update() {
    let source = stable();
    for (version, build, pending, available) in [
        ("1.2.2", 100, None, false),
        ("1.2.3", 13, None, false),
        ("1.2.3", 14, None, false),
        ("1.2.3", 15, None, true),
        ("1.2.4", 14, None, false),
        ("1.2.3", 15, Some(("1.2.3", 16)), false),
        ("1.2.3", 15, Some(("1.2.3", 15)), true),
        ("1.2.4", 16, Some(("1.2.10", 14)), false),
        ("1.2.10", 18, Some(("1.2.4", 17)), true),
        ("1.2.4-beta.1", 16, None, false),
    ] {
        assert_eq!(
            read(&source, manifest(version, "stable", build), pending)
                .await
                .unwrap()
                .is_some(),
            available,
            "{version}/{build}"
        );
    }
    for version in ["1.2.3", "1.2.4"] {
        let url = format!("{DOWNLOAD}/v{version}/{}", filename(OS, version, false));
        let target = tauri_plugin_updater::target().unwrap();
        let doc = json!({"version":version,"platforms":{target:{"url":url,"signature":SIGNATURE}}});
        assert_eq!(
            read(&source, doc.clone(), None).await.unwrap().is_some(),
            version == "1.2.4"
        );
        assert!(read(&preview(), doc, None).await.is_err());
    }
}

#[tokio::test]
async fn preview_cannot_accept_another_channel_or_invalid_build() {
    assert!(read(&preview(), manifest("1.2.4", "stable", 16), None)
        .await
        .is_err());
    assert!(read(&stable(), manifest("1.2.4", "preview", 16), None)
        .await
        .is_err());
    for (name, value) in [
        ("build", json!("15")),
        ("build", json!(1.5)),
        ("build", json!(null)),
        ("os", json!("android")),
        ("kind", json!("web")),
        ("revision", json!(1)),
        ("files", json!({})),
    ] {
        let mut data = manifest("1.2.3", "preview", 15);
        data[name] = value;
        assert!(read(&preview(), data, None).await.is_err(), "{name}");
    }
}

fn web(revision: u32) -> crate::web_patch::Patch {
    serde_json::from_value(json!({
        "version":"1.2.3", "os":OS, "channel":"preview", "build":14,
        "revision":revision, "sha256":SHA, "signature":"test", "bytes":DATA.len(), "notes":"界面说明"
    })).unwrap()
}

#[tokio::test]
async fn no_content_still_checks_web_but_preview_failure_never_falls_back() {
    let source = preview();
    for status in [
        "204 No Content",
        "404 Not Found",
        "302 Found\r\nLocation: /stable",
    ] {
        let (address, _) = serve(status, "");
        let result = query(&source, builder(&source, &address, None), None).await;
        if status.starts_with("204") {
            assert!(matches!(result, Ok(None)));
        } else {
            assert!(matches!(&result, Err(e) if e == &Error::ReleaseNotFound.to_string()));
        }
        let result = latest_package(result, async { Ok(Some(web(4))) }).await;
        if status.starts_with("204") {
            assert!(
                matches!(result, Ok(Some(Package::Web { patch, ready:false })) if patch.revision == 4)
            );
        } else {
            assert!(result.is_err());
        }
    }
}

#[tokio::test]
async fn confirmed_web_patch_never_activates_a_different_revision_or_native_package() {
    let native = read(&preview(), manifest("1.2.3", "preview", 15), None).await;
    let native = latest_package(native, async {
        panic!("原生更新可用时不应检查界面补丁")
    })
    .await
    .unwrap()
    .unwrap();
    let owner = owner();
    let mut inner = owner.inner.lock();
    inner.snapshot.current_version = "1.2.3".into();
    inner.snapshot.current_build = 14;
    inner.snapshot.revision = 2;
    inner.snapshot.channel = "preview";
    let previous = Package::Web {
        patch: web(4),
        ready: true,
    };
    inner.update = Some(previous.clone());
    let checked = Package::Web {
        patch: web(4),
        ready: false,
    };
    assert!(matches!(
        inner.select(Some(checked), "install"),
        Some(Package::Web { ready: true, .. })
    ));
    let snapshot = serde_json::to_value(&inner.snapshot).unwrap();
    assert_eq!(snapshot["kind"], "web");
    assert_eq!(snapshot["version"], "1.2.3");
    assert_eq!(snapshot["build"], Value::Null);
    assert_eq!(snapshot["currentBuild"], 14);
    assert_eq!(snapshot["revision"], 2);
    assert_eq!(snapshot["availableRevision"], 4);
    assert_eq!(snapshot["notes"], "界面说明");
    assert_eq!(snapshot["stage"], "waiting");
    let mut changed = web(4);
    changed.sha256 = "d".repeat(64);
    for replacement in [
        Package::Web {
            patch: changed,
            ready: false,
        },
        Package::Web {
            patch: web(5),
            ready: false,
        },
        native,
    ] {
        inner.update = Some(previous.clone());
        assert!(inner.select(Some(replacement), "install").is_none());
        assert_eq!(inner.snapshot.stage, "available");
        assert!(!inner.update.as_ref().unwrap().ready());
    }
    assert_eq!(inner.snapshot.available_revision, None);
    assert_eq!(inner.snapshot.kind, Some("patch"));
}

#[tokio::test]
async fn plugin_verifies_downloads_and_never_follows_package_redirects() {
    let package = read(&preview(), manifest("1.2.3", "preview", 15), None)
        .await
        .unwrap()
        .unwrap();
    let Package::Native {
        mut update,
        artifact,
        ..
    } = package
    else {
        panic!()
    };
    assert!(update.headers[AUTHORIZATION].is_sensitive());
    for (status, data) in [
        ("200 OK", DATA),
        ("200 OK", "QyWork update TEST"),
        ("302 Found\r\nLocation: /other", ""),
    ] {
        let (url, request) = serve(status, data);
        update.download_url = url.parse().unwrap();
        let result = download(&update, artifact.as_ref(), &owner()).await;
        assert!(request
            .recv()
            .unwrap()
            .contains(&format!("authorization: Bearer {TOKEN}")));
        if data == DATA {
            assert_eq!(result.unwrap(), DATA.as_bytes());
        } else if status.starts_with("302") {
            assert!(result.unwrap_err().contains("302"));
        } else {
            assert_ne!(result.unwrap_err(), "安装包与更新清单不符");
        }
    }
}

#[tokio::test]
async fn downloaded_package_must_match_the_current_release_and_signature() {
    let source = stable();
    let data = manifest("1.2.3", "stable", 15);
    let package = read(&source, data, None).await.unwrap().unwrap();
    let mut cached = package.clone();
    let Package::Native { bytes, .. } = &mut cached else {
        panic!()
    };
    *bytes = Some(Arc::new(DATA.as_bytes().to_vec()));
    let owner = owner();
    let mut inner = owner.inner.lock();
    inner.snapshot.current_version = "1.2.3".into();
    inner.snapshot.current_build = 14;
    inner.update = Some(cached.clone());
    assert!(inner.select(Some(package.clone()), "check").is_none());
    assert_eq!(inner.snapshot.stage, "ready");
    assert!(inner.select(Some(package.clone()), "install").is_some());
    let snapshot = serde_json::to_value(&inner.snapshot).unwrap();
    assert_eq!(snapshot["stage"], "waiting");
    assert_eq!(snapshot["kind"], "patch");
    assert_eq!(snapshot["currentBuild"], 14);
    assert_eq!(snapshot["build"], 15);
    assert_eq!(snapshot["availableRevision"], Value::Null);
    for field in ["version", "signature", "url", "build", "hash"] {
        let mut changed = package.clone();
        let Package::Native {
            update, artifact, ..
        } = &mut changed
        else {
            panic!()
        };
        match field {
            "version" => update.version = "1.2.4".into(),
            "signature" => update.signature.push('x'),
            "url" => update.download_url.set_path("/other"),
            "build" => artifact.as_mut().unwrap().build += 1,
            _ => artifact.as_mut().unwrap().sha256 = "0".repeat(64),
        }
        for (action, stage) in [
            ("check", "available"),
            ("download", "downloading"),
            ("install", "downloading"),
        ] {
            inner.update = Some(cached.clone());
            assert!(inner.select(Some(changed.clone()), action).is_none());
            assert_eq!(inner.snapshot.stage, stage, "{field}");
            assert!(!inner.update.as_ref().unwrap().ready());
        }
    }
    assert!(inner.select(None, "check").is_none());
    assert!(inner.update.is_none());
    assert_eq!(inner.snapshot.stage, "latest");
    assert!(
        inner.snapshot.version.is_none()
            && inner.snapshot.build.is_none()
            && inner.snapshot.kind.is_none()
    );
}
