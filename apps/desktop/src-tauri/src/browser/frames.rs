//! 宿主连接的帧。字段名与 `packages/core/src/protocol/native-browser.ts` 逐字对应，
//! 契约由两侧共用的 JSON 样例锁定。
//!
//! 缺省值一律使用 `Option` + `skip_serializing_if`：多发送一个 `null` 字段会使
//! 服务端的可选字段判定从「不存在」变为「存在且为空」。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSnapshot {
    pub tab_id: String,
    pub url: String,
    pub title: String,
    pub marker: String,
    pub workspace_id: String,
    pub conversation_id: Option<String>,
    pub controlled: bool,
    /// 不列入界面页签条的页：文件页的 HTML 预览与服务端内部渲染用的页。
    pub hidden: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostReady {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub host_instance_id: String,
    pub connection_epoch: u64,
    pub platform: &'static str,
    /// 页面的显示位置：`embedded` 嵌入面板，`window` 位于浏览器自身的窗口。由引擎决定。
    pub presentation: &'static str,
    pub runtime_version: String,
    pub debug_port: u16,
    pub tabs: Vec<TabSnapshot>,
}

/// 宿主已连接，但当前没有可用的浏览器：未找到浏览器，或浏览器进程已退出。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostUnavailable {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub connection_epoch: u64,
    pub reason: &'static str,
}

/// 连接的首帧，以及浏览器进程重启后在同一条连接上重发的首帧。
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Hello {
    Ready(HostReady),
    Unavailable(HostUnavailable),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestFrame {
    #[serde(rename = "type")]
    pub kind: String,
    pub request_id: String,
    pub connection_epoch: u64,
    pub deadline: u64,
    pub op: String,
    #[serde(default)]
    pub tab_id: Option<String>,
    /// `create` / `bind` 必须携带且非空，其余 op 忽略该字段。按 op 校验，缺失时不回退到任何默认工作区。
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub controlled: bool,
    #[serde(default)]
    pub url: Option<String>,
    /// `navigate` 必须携带：`goto` / `back` / `forward` / `reload`，与界面地址栏的导航执行同一路径。
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    /// `download.arm` / `download.disarm` 使用的本次下载身份。服务端每次生成一个不复用的值。
    #[serde(default)]
    pub download_id: Option<String>,
    /// `create` 为真时：该页只供服务端内部渲染，不列入界面的页签条。其余 op 忽略该字段。
    #[serde(default)]
    pub hidden: bool,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultFrame {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub request_id: String,
    pub connection_epoch: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<ResultData>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventFrame {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub connection_epoch: u64,
    pub seq: u64,
    #[serde(rename = "kind")]
    pub event: &'static str,
    pub tab_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker: Option<String>,
    /// `opened` 必须携带：新页只经由该事件进入服务端的存活表，缺少该字段时该页没有工作区归属。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub controlled: Option<bool>,
    /// `opened` 必须携带：该页是否不列入界面的页签条。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub success: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_name: Option<String>,
    /// `download.progress` 专有：已写入的字节数。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub received_bytes: Option<u64>,
    /// 被消费授权的身份。缺失表示本次下载未命中授权，不得结算任何工具调用。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_id: Option<String>,
}

impl EventFrame {
    pub fn new(connection_epoch: u64, seq: u64, event: &'static str, tab_id: String) -> Self {
        Self {
            kind: "browser.event",
            connection_epoch,
            seq,
            event,
            tab_id,
            url: None,
            title: None,
            marker: None,
            workspace_id: None,
            conversation_id: None,
            controlled: None,
            hidden: None,
            path: None,
            success: None,
            reason: None,
            suggested_name: None,
            received_bytes: None,
            download_id: None,
        }
    }
}

/// 请求准入检查。返回 `Some(原因)` 即拒绝，调用方将原因原样放入 `ok:false` 结果返回。
///
/// 两条判据都必须在执行之前检查：过期请求的发起方已放弃等待；
/// 跨重连的旧纪元请求属于上一条连接，执行它等于使已作废的控制权继续生效。
pub fn reject_reason(
    current_epoch: u64,
    frame: &RequestFrame,
    now_ms: u64,
) -> Option<&'static str> {
    if frame.kind != "browser.request" {
        return Some("unknown_frame");
    }
    if frame.connection_epoch != current_epoch {
        return Some("stale_epoch");
    }
    if frame.deadline <= now_ms {
        return Some("deadline_passed");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{
        reject_reason, EventFrame, Hello, HostReady, HostUnavailable, RequestFrame, ResultData,
        ResultFrame, TabSnapshot,
    };
    use serde_json::{json, Value};

    /// 与 server 侧使用同一份样例。两侧各写一份样例就不再构成契约，
    /// 只修改一侧时，运行期字段会读取为 `undefined`。
    const SAMPLES: &str =
        include_str!("../../../../../packages/core/src/protocol/native-browser.samples.json");

    fn sample(key: &str) -> Value {
        let all: Value = serde_json::from_str(SAMPLES).expect("样例文件必须能解析");
        all.get(key).cloned().unwrap_or_else(|| panic!("样例中没有 {key}"))
    }

    fn frame(epoch: u64, deadline: u64) -> RequestFrame {
        RequestFrame {
            kind: "browser.request".into(),
            request_id: "r1".into(),
            connection_epoch: epoch,
            deadline,
            op: "close".into(),
            tab_id: Some("t1".into()),
            workspace_id: None,
            conversation_id: None,
            controlled: false,
            url: None,
            action: None,
            path: None,
            download_id: None,
            hidden: false,
        }
    }

    #[test]
    fn stale_epoch_and_passed_deadline_are_refused_before_execution() {
        assert_eq!(reject_reason(7, &frame(7, 1_000), 999), None);
        assert_eq!(reject_reason(7, &frame(6, 1_000), 999), Some("stale_epoch"));
        assert_eq!(reject_reason(7, &frame(7, 1_000), 1_000), Some("deadline_passed"));
    }

    #[test]
    fn request_sample_decodes_into_the_dispatch_shape() {
        let parsed: RequestFrame =
            serde_json::from_value(sample("request")).expect("样例必须能反序列化");
        assert_eq!(parsed.op, "download.arm");
        assert_eq!(parsed.connection_epoch, 3);
        assert_eq!(parsed.conversation_id.as_deref(), Some("cv_a1"));
        assert_eq!(parsed.tab_id.as_deref(), Some("bt_1"));
        assert_eq!(parsed.path.as_deref(), Some(r"D:\work\out.bin"));
        assert_eq!(parsed.download_id.as_deref(), Some("dl_4"));
        assert_eq!(parsed.url, None);
        assert_eq!(parsed.workspace_id, None);
    }

    #[test]
    fn create_request_sample_carries_the_workspace() {
        let parsed: RequestFrame =
            serde_json::from_value(sample("createRequest")).expect("样例必须能反序列化");
        assert_eq!(parsed.op, "create");
        assert_eq!(parsed.workspace_id.as_deref(), Some("ws_a"));
        assert_eq!(parsed.conversation_id.as_deref(), Some("cv_a1"));
        assert_eq!(parsed.url.as_deref(), Some("http://127.0.0.1:9000/page"));
        assert!(parsed.controlled);
        assert!(!parsed.hidden);
    }

    #[test]
    fn render_request_sample_is_hidden() {
        let parsed: RequestFrame =
            serde_json::from_value(sample("renderRequest")).expect("样例必须能反序列化");
        assert_eq!(parsed.op, "create");
        assert_eq!(parsed.url.as_deref(), Some("about:blank"));
        assert!(parsed.hidden);
    }

    #[test]
    fn host_ready_encodes_to_the_sample_bytes() {
        let ready = HostReady {
            kind: "host.ready",
            host_instance_id: "6f2a0c11".into(),
            connection_epoch: 3,
            platform: "windows",
            presentation: "embedded",
            runtime_version: "152.0.4191.66".into(),
            debug_port: 51234,
            tabs: vec![
                TabSnapshot {
                    tab_id: "bt_1".into(),
                    url: "http://127.0.0.1:9000/page".into(),
                    title: "夹具页".into(),
                    marker: "9a3f".into(),
                    workspace_id: "ws_a".into(),
                    conversation_id: Some("cv_a1".into()),
                    controlled: true,
                    hidden: false,
                },
                TabSnapshot {
                    tab_id: "bt_2".into(),
                    url: "http://127.0.0.1:9000/page".into(),
                    title: "夹具页".into(),
                    marker: "b1c4".into(),
                    workspace_id: "ws_a".into(),
                    conversation_id: Some("cv_a1".into()),
                    controlled: false,
                    hidden: false,
                },
            ],
        };
        assert_eq!(serde_json::to_value(Hello::Ready(ready)).unwrap(), sample("hostReady"));
    }

    #[test]
    fn host_unavailable_encodes_to_the_sample_bytes() {
        let hello = Hello::Unavailable(HostUnavailable {
            kind: "host.unavailable",
            connection_epoch: 3,
            reason: "not_found",
        });
        assert_eq!(serde_json::to_value(&hello).unwrap(), sample("hostUnavailable"));
    }

    #[test]
    fn result_and_event_encode_to_the_sample_bytes() {
        let result = ResultFrame {
            kind: "browser.result",
            request_id: "br_12".into(),
            connection_epoch: 3,
            ok: true,
            data: Some(ResultData {
                tab_id: Some("bt_1".into()),
                marker: Some("9a3f".into()),
                url: Some("http://127.0.0.1:9000/page".into()),
                title: Some("夹具页".into()),
                removed: None,
            }),
            error: None,
        };
        assert_eq!(serde_json::to_value(&result).unwrap(), sample("result"));

        let mut event = EventFrame::new(3, 11, "download.blocked", "bt_1".into());
        event.url = Some("http://127.0.0.1:9000/file.bin".into());
        event.reason = Some("unauthorized");
        event.suggested_name = Some("file.bin".into());
        assert_eq!(serde_json::to_value(&event).unwrap(), sample("event"));

        // 新页只经由 `opened` 进入服务端存活表，工作区归属随该帧发送。
        let mut opened = EventFrame::new(3, 10, "opened", "bt_1".into());
        opened.url = Some("http://127.0.0.1:9000/page".into());
        opened.title = Some("夹具页".into());
        opened.marker = Some("9a3f".into());
        opened.workspace_id = Some("ws_a".into());
        opened.conversation_id = Some(Some("cv_a1".into()));
        opened.controlled = Some(true);
        opened.hidden = Some(false);
        assert_eq!(serde_json::to_value(&opened).unwrap(), sample("opened"));

        // 终态携带被消费授权的身份；服务端按该身份认领，不按 tabId。
        let mut finished = EventFrame::new(3, 12, "download.finished", "bt_1".into());
        finished.path = Some(r"D:\work\out.bin".into());
        finished.success = Some(true);
        finished.download_id = Some("dl_4".into());
        assert_eq!(serde_json::to_value(&finished).unwrap(), sample("downloadFinished"));

        // 进展携带已写入的字节数与授权的身份，服务端据此重新计时。
        let mut progress = EventFrame::new(3, 13, "download.progress", "bt_1".into());
        progress.received_bytes = Some(1_048_576);
        progress.download_id = Some("dl_4".into());
        assert_eq!(serde_json::to_value(&progress).unwrap(), sample("downloadProgress"));
    }

    /// 缺省字段不得发送为 `null`：接收端的可选字段判定会从「不存在」变为「存在且为空」。
    #[test]
    fn absent_optional_fields_are_omitted_not_nulled() {
        let event = EventFrame::new(1, 1, "closed", "bt_9".into());
        assert_eq!(
            serde_json::to_value(&event).unwrap(),
            json!({"type":"browser.event","connectionEpoch":1,"seq":1,"kind":"closed","tabId":"bt_9"})
        );
    }
}
