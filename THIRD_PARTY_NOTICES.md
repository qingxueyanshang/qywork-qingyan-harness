# 第三方依赖许可证清单

本文件记录 QyWork 直接声明的 Bun、npm 与 Cargo 依赖及其许可证。第三方组件及其源码、修改、再分发权利不受 QyWork 社区许可中的商业限制约束。

版本及传递依赖以 `bun.lock`、`apps/desktop/src-tauri/Cargo.lock` 和 `apps/desktop/native/computer-host/Cargo.lock` 为准。发布桌面安装包时，应将本文件随安装包一同提供，并在升级依赖后重新核对。

## Bun / npm 运行时依赖

| 组件 | 锁定版本 | 许可证 |
| --- | ---: | --- |
| `@anthropic-ai/sdk` | 0.80.0 | MIT |
| `@codemirror/lang-css` | 6.3.1 | MIT |
| `@codemirror/lang-html` | 6.4.12 | MIT |
| `@codemirror/lang-javascript` | 6.2.5 | MIT |
| `@codemirror/lang-json` | 6.0.2 | MIT |
| `@codemirror/lang-markdown` | 6.5.2 | MIT |
| `@codemirror/lang-python` | 6.2.1 | MIT |
| `@codemirror/lang-rust` | 6.0.2 | MIT |
| `@codemirror/state` | 6.7.1 | MIT |
| `@codemirror/view` | 6.43.8 | MIT |
| `@silvia-odwyer/photon-node` | 0.3.4 | Apache-2.0 |
| `@xterm/addon-fit` | 0.11.0 | MIT |
| `@xterm/xterm` | 6.0.0 | MIT |
| `codemirror` | 6.0.2 | MIT |
| `fflate` | 0.8.2 | MIT |
| `highlight.js` | 11.11.1 | BSD-3-Clause |
| `marked` | 18.0.9 | MIT |
| `mediabunny` | 1.61.0 | MPL-2.0 |
| `modern-screenshot` | 4.7.0 | MIT |
| `openai` | 6.49.0 | Apache-2.0 |
| `pdfjs-dist` | 6.5.438 | Apache-2.0 |
| `solid-js` | 1.9.14 | MIT |
| `three` | 0.186.1 | MIT |
| `unpdf` | 1.8.1 | MIT |
| `uqr` | 0.1.3 | MIT |
| `xss` | 1.0.15 | MIT |

## Rust / Cargo 桌面运行时依赖

| 组件 | 锁定版本 | 许可证 |
| --- | ---: | --- |
| `anyhow` | 1.0.104 | MIT OR Apache-2.0 |
| `atspi` | 0.30.0 | Apache-2.0 OR MIT |
| `block2` | 0.6.2 | MIT |
| `dunce` | 1.0.5 | CC0-1.0 OR MIT-0 OR Apache-2.0 |
| `gtk` | 0.18.2 | MIT |
| `gtk-sys` | 0.18.2 | MIT |
| `libc` | 0.2.189 | MIT OR Apache-2.0 |
| `log` | 0.4.33 | MIT OR Apache-2.0 |
| `miniz_oxide` | 0.8.9 | MIT OR Zlib OR Apache-2.0 |
| `objc2` | 0.6.4 | MIT |
| `objc2-application-services` | 0.3.2 | Zlib OR Apache-2.0 OR MIT |
| `objc2-core-foundation` | 0.3.2 | Zlib OR Apache-2.0 OR MIT |
| `objc2-core-graphics` | 0.3.2 | Zlib OR Apache-2.0 OR MIT |
| `objc2-foundation` | 0.3.2 | MIT |
| `objc2-screen-capture-kit` | 0.3.2 | Zlib OR Apache-2.0 OR MIT |
| `parking_lot` | 0.12.5 | MIT OR Apache-2.0 |
| `portable-pty` | 0.9.0 | MIT |
| `reqwest` | 0.12.28 | MIT OR Apache-2.0 |
| `rfd` | 0.16.0 | MIT |
| `serde` | 1.0.229 | MIT OR Apache-2.0 |
| `serde_json` | 1.0.151 | MIT OR Apache-2.0 |
| `tauri` | 2.11.5 | Apache-2.0 OR MIT |
| `tauri-plugin-dialog` | 2.7.2 | Apache-2.0 OR MIT |
| `tauri-plugin-opener` | 2.5.4 | Apache-2.0 OR MIT |
| `tauri-plugin-shell` | 2.3.5 | Apache-2.0 OR MIT |
| `tauri-plugin-updater` | 2.11.0 | Apache-2.0 OR MIT |
| `tempfile` | 3.27.0 | MIT OR Apache-2.0 |
| `tokio` | 1.53.1 | MIT |
| `webview2-com` | 0.38.2 | MIT |
| `windows` | 0.61.3 | MIT OR Apache-2.0 |
| `x11rb` | 0.14.0 | MIT OR Apache-2.0 |
| `zbus` | 5.19.0 | MIT |

## 构建与开发依赖

这些组件用于构建、测试或打包，不作为 QyWork 的业务运行时依赖发布。

| 组件 | 锁定版本 | 许可证 |
| --- | ---: | --- |
| `@babel/core` | 7.29.7 | MIT |
| `@babel/preset-typescript` | 7.29.7 | MIT |
| `@biomejs/biome` | 2.3.5 | MIT OR Apache-2.0 |
| `@happy-dom/global-registrator` | 20.11.6 | MIT |
| `@tauri-apps/cli` | 2.11.4 | Apache-2.0 OR MIT |
| `@types/babel__core` | 7.20.5 | MIT |
| `@types/bun` | 1.3.14 | MIT |
| `babel-preset-solid` | 1.9.15 | MIT |
| `fake-indexeddb` | 6.2.8 | Apache-2.0 |
| `happy-dom` | 20.11.6 | MIT |
| `playwright` | 1.62.1 | Apache-2.0 |
| `tauri-build` | 2.6.3 | Apache-2.0 OR MIT |
| `typescript` | 5.9.3 | Apache-2.0 |
| `vite` | 7.3.6 | MIT |
| `vite-plugin-solid` | 2.11.14 | MIT |

## 说明

- QyWork 自有内容见随版本提供的 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。历史 Apache-2.0 授权保持有效。Apache-2.0 和 MPL-2.0 的许可全文分别为 `Apache-2.0.txt` 和 `MPL-2.0.txt`，在源码仓库及安装包的 `licenses/` 目录内。
- MPL-2.0 组件的对应源代码可免费下载：[mediabunny](https://registry.npmjs.org/mediabunny/-/mediabunny-1.61.0.tgz)（含 `src/`）；Cargo 依赖图还包括 [cssparser](https://crates.io/api/v1/crates/cssparser/0.36.0/download)、[cssparser-macros](https://crates.io/api/v1/crates/cssparser-macros/0.6.1/download)、[dtoa-short](https://crates.io/api/v1/crates/dtoa-short/0.3.5/download)、[option-ext](https://crates.io/api/v1/crates/option-ext/0.2.0/download) 和 [selectors](https://crates.io/api/v1/crates/selectors/0.36.1/download)。这些源文件仍按 MPL-2.0 授权。
- `pdfjs-dist` 附带的标准字体、字符映射表、色彩配置与图片解码模块各有许可证（BSD、MIT、CC0；Liberation 字体为带字体例外条款的 GPL-2.0，未经修改原样分发），许可证文本随这些数据一同发布在界面资源的 `assets/pdfjs-*/` 目录中（没有扩展名的文件以 `.txt` 结尾）。
- 「运行环境」中安装的内置浏览器（Chromium）在安装时下载，不随安装包分发，其许可证随下载的文件提供。
