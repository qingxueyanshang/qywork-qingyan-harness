# Windows 和 Linux 本机打包

在仓库根运行，两个平台使用不同的空目录。命令只构建和验签，不安装、不获取远程提交、不分配构建号、不上传。待分发的构建请使用[登记入口](../delivery/README.md)；直接运行本命令可验证未提交的工作区，不代表该提交已包含全部改动。

```sh
bun scripts/release/local.ts windows .tmp/packages/windows
bun scripts/release/local.ts linux .tmp/packages/linux
```

Windows 在本机生成 x64 NSIS。Linux 命令在 Windows 调用 WSL 的 Ubuntu，在 Linux 直接构建，均生成 x86_64 AppImage 和 amd64 deb。输出路径相对调用目录。已有内容不覆盖。

## 构建参数

通过受控父进程注入环境变量，不将私钥、密码或内测凭据写入命令行、源码目录或日志。WSL 子进程通过标准输入接收参数，不依赖 `WSLENV`。签名在打包后单独调用锁定版本的 Tauri CLI，安装依赖、编译和解包均不接收签名私钥。

| 变量 | 要求 |
| --- | --- |
| `QYWORK_UPDATE_CHANNEL` | `preview` 或 `stable` |
| `QYWORK_BUILD_NUMBER` | 1 到 2100000000 的十进制整数，不带前导零。不是产品版本。 |
| `QYWORK_PREVIEW_TOKEN` | 仅 `preview` 必须提供 64 位小写十六进制读取凭据。正式构建不传入该值。 |
| `QYWORK_WEB_PUBLIC_KEY` | P-256 界面模块验签公钥，DER SPKI 的标准 Base64，不提供界面签名私钥。 |
| `QYWORK_UPDATE_COMMIT` | 登记入口传入的 40 位小写提交号，必须与本地 HEAD 一致。直接验证未指定时使用 HEAD。 |
| `QYWORK_UPDATE_KIND`、`QYWORK_UPDATE_NOTES` | `patch` 或 `release`；非空更新说明，UTF-8 不超过 16000 字节，保留换行。 |
| `QYWORK_UPDATER_PUBLIC_KEY`、`TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 匹配的 Tauri 公钥、私钥文件全文（不是路径）及密码。无密码时密码留空。 |

## 依赖与缓存

- 使用 Git、根 `package.json` 固定的 Bun、Node.js 22 或更高版本、Python 3、目标平台的 x86_64 Rust 工具链。构建机须预先缓存 `bun.lock`、外壳和 computer-host 的 `Cargo.lock` 所需依赖。在独立检出目录以对应系统执行 `bun install --frozen-lockfile`，对两个 crate 分别执行 `cargo fetch --locked --manifest-path <Cargo.toml>`。本命令只离线使用缓存，依赖不足时停止。无需 GitHub 账户、仓库令牌或工作流。
- Windows：需要 MSVC、Windows SDK、PowerShell，以及支持 NSIS 解包的完整 7-Zip。可用 `PATH` 的 `7z`、`.tmp/local-release/tools/7z.exe`（同目录有 `7z.dll`）或标准安装目录。保留 `%LOCALAPPDATA%\tauri\NSIS` 完整工具目录和 Tauri 插件。
- Ubuntu：需要 `build-essential pkg-config libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev file patchelf xdg-utils dpkg`。WSL 使用名为 `Ubuntu` 的发行版，Bun 优先取 `~/qy-ci/bun-<固定版本>/bin`，再查 `~/.bun/bin` 和系统路径；Rust 支持 `~/.cargo/bin`。使用 Linux 自己的 Node.js、Bun、Cargo 与缓存。
- Linux 的 `${XDG_CACHE_HOME:-~/.cache}/tauri/` 需要可执行的 AppRun、linuxdeploy、GTK、GStreamer 和 AppImage 插件，以及 `runtime-x86_64`。使用 `LDAI_RUNTIME_FILE` 指定本地运行时，不在打包时下载。两端打包工具的文件名、SHA-256 见 [bundler.ts](bundler.ts)。迁移构建机时从受控构建机复制已校验的工具目录，保留执行权限。
- 原生编译缓存为 `.tmp/local-release/<系统>/.tmp/cargo-target`，Windows 驱动的 Linux 编译缓存为 Ubuntu 的 `~/.cache/qywork-release/<仓库路径摘要>/.tmp/cargo-target`。实际缓存目录在构建时打印。同一缓存一次只允许一个构建；异常断电后应先确认无正在使用该目录的进程，再移除其空 `build.lock` 目录。内测包内含专用读取权限，缓存、包和输出目录均需限制访问。

## 来源与复核

以 `git ls-files` 确定[桌面输入范围](snapshot.ts)，读取工作区实际字节，包含未暂存和未忽略的新源码，不包含已删除文件、开发目录产物、`.env` 与私钥文件。输出 HEAD、是否含未提交改动，以及按路径、字节长度和内容计算的快照 SHA-256。Windows 与 Linux 共用相同快照算法。每次新建独立编译目录，复用 Cargo 依赖与 worker 缓存，不在主目录安装依赖或重建开发版。产品版本由 `VERSION` 和 `sync-version.ts --check` 校验。

安装包解开后校验 x86_64 外壳、Bun 和 worker，检查安装程序或 deb 元数据、打包后的 sidecar 版本、更新公钥与许可文件。每个安装包配同名 `.sig`，以 Tauri 公钥校验签名后才写 `latest.json`。可在仅设置 `QYWORK_UPDATER_PUBLIC_KEY` 时再次执行：

```sh
node scripts/release/local/verify.mjs <安装文件路径> [其他安装文件路径]
bun run test scripts/release/local/local.test.ts
```

`ROOT` 为 `https://qywork.io/download/updates/<channel>/<系统>`。安装文件位于 `ROOT/<build>/`，`latest.json` 使用最终下载地址，分发时作为 `ROOT/latest.json`。`files` 只登记安装文件的字节数和 SHA-256；`platforms` 内嵌 `.sig` 全文，Linux 默认项为 AppImage，deb 使用专用项。独立 `.sig` 保留在本机供复核。测试钥签出的包不能用于正式更新。
