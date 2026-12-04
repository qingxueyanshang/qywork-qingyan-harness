//! Linux 上无装饰主窗口的四边缩放。
//!
//! 主 WebView 以子视图创建（`unstable` 特性），运行时只为整窗 WebView 连接边缘缩放的处理，主窗口因此没有；
//! 窗口自身也判定边缘，但 WebKitGTK 处理全部指针事件且不再向窗口传递，那里的判定不会执行。
//! 本模块在 WebView 上判定：左键在距窗口边缘 `INSET` 以内按下时交给窗口管理器缩放，指针经过该区域时显示缩放光标。

use std::cell::Cell;
use std::rc::Rc;

use gtk::gdk::{Cursor, ModifierType, WindowEdge};
use gtk::glib::Propagation;
use gtk::prelude::*;

/// 边缘判定区的宽度（逻辑像素），位于窗口内侧。
const INSET: f64 = 5.0;

/// 为主窗口的 WebView 连接缩放处理。失败只影响缩放，不阻止启动。
pub fn attach(window: &tauri::WebviewWindow) {
    let attached = window.with_webview(|platform| {
        let view = platform.inner().upcast::<gtk::Widget>();
        // 光标是否由本模块设置：离开判定区时只恢复本模块设置过的光标，其余时间由 WebKit 按页面设置。
        let shown = Rc::new(Cell::new(false));
        view.connect_motion_notify_event(move |view, event| {
            // 按住按键的移动属于页面中的拖动（选择文字、拖动分隔条），不改变光标。
            let pressed = event.state().intersects(
                ModifierType::BUTTON1_MASK | ModifierType::BUTTON2_MASK | ModifierType::BUTTON3_MASK,
            );
            let edge = if pressed { None } else { edge_under(view, event.position()) };
            let Some(gdk_window) = view.window() else {
                return Propagation::Proceed;
            };
            match edge {
                Some((_, name)) => {
                    gdk_window.set_cursor(Cursor::from_name(&view.display(), name).as_ref());
                    shown.set(true);
                    // 不交给 WebKit：它按页面内容重设光标，缩放光标随即被覆盖。
                    Propagation::Stop
                }
                None => {
                    if shown.replace(false) {
                        gdk_window.set_cursor(None);
                    }
                    Propagation::Proceed
                }
            }
        });
        view.connect_button_press_event(|view, event| {
            if event.button() != 1 {
                return Propagation::Proceed;
            }
            let Some((edge, _)) = edge_under(view, event.position()) else {
                return Propagation::Proceed;
            };
            let Some(toplevel) = view.toplevel().and_then(|w| w.downcast::<gtk::Window>().ok()) else {
                return Propagation::Proceed;
            };
            let (x, y) = event.root();
            toplevel.begin_resize_drag(edge, 1, x as i32, y as i32, event.time());
            // 不交给 WebKit：按下同时开始页面中的文字选择或拖动区处理。
            Propagation::Stop
        });
    });
    if let Err(e) = attached {
        log::warn!("主窗口边缘缩放未启用：{e}");
    }
}

/// WebView 中某一点所在的缩放边缘。WebView 铺满窗口，它的边缘即窗口的边缘。最大化时窗口不能缩放，返回 `None`。
fn edge_under(view: &gtk::Widget, (x, y): (f64, f64)) -> Option<(WindowEdge, &'static str)> {
    let maximized = view
        .toplevel()
        .and_then(|w| w.downcast::<gtk::Window>().ok())
        .is_some_and(|w| w.is_maximized());
    if maximized {
        return None;
    }
    edge_at(
        (f64::from(view.allocated_width()), f64::from(view.allocated_height())),
        (x, y),
    )
}

/// 尺寸为 `size` 的区域中坐标 `at` 所在的边缘与对应的光标名称；不在任何边缘的判定区内时返回 `None`。
fn edge_at((width, height): (f64, f64), (x, y): (f64, f64)) -> Option<(WindowEdge, &'static str)> {
    let left = x < INSET;
    let right = x >= width - INSET;
    let top = y < INSET;
    let bottom = y >= height - INSET;
    Some(match (top, bottom, left, right) {
        (true, _, true, _) => (WindowEdge::NorthWest, "nw-resize"),
        (true, _, _, true) => (WindowEdge::NorthEast, "ne-resize"),
        (_, true, true, _) => (WindowEdge::SouthWest, "sw-resize"),
        (_, true, _, true) => (WindowEdge::SouthEast, "se-resize"),
        (true, ..) => (WindowEdge::North, "n-resize"),
        (_, true, ..) => (WindowEdge::South, "s-resize"),
        (.., true, _) => (WindowEdge::West, "w-resize"),
        (.., true) => (WindowEdge::East, "e-resize"),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::edge_at;
    use gtk::gdk::WindowEdge;

    fn edge(x: f64, y: f64) -> Option<WindowEdge> {
        edge_at((1280.0, 820.0), (x, y)).map(|(e, _)| e)
    }

    #[test]
    fn points_within_the_inset_map_to_the_nearest_edge() {
        assert_eq!(edge(0.0, 400.0), Some(WindowEdge::West));
        assert_eq!(edge(1279.0, 400.0), Some(WindowEdge::East));
        assert_eq!(edge(640.0, 4.9), Some(WindowEdge::North));
        assert_eq!(edge(640.0, 815.0), Some(WindowEdge::South));
    }

    #[test]
    fn corners_resize_both_directions() {
        assert_eq!(edge(2.0, 2.0), Some(WindowEdge::NorthWest));
        assert_eq!(edge(1278.0, 1.0), Some(WindowEdge::NorthEast));
        assert_eq!(edge(1.0, 819.0), Some(WindowEdge::SouthWest));
        assert_eq!(edge(1279.0, 819.0), Some(WindowEdge::SouthEast));
    }

    #[test]
    fn points_outside_the_inset_stay_with_the_page() {
        assert_eq!(edge(5.0, 400.0), None);
        assert_eq!(edge(1274.9, 400.0), None);
        assert_eq!(edge(640.0, 5.0), None);
        assert_eq!(edge(640.0, 814.9), None);
    }
}
