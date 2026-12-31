# 在本机构建 macOS 通用包

Windows 管理机负责登记、Tauri 更新签名、审核和导入。已启动的本机 Intel macOS 虚拟机负责离线构建、Developer ID 签名、Apple 公证和验证。两个架构共用一次登记、一份更新归档和一个安装镜像。不创建远端任务，不自动分发。

## 操作

在仓库根使用已提交、无改动的源码和本地正式版本标签。正式渠道使用 `master`。按[登记规则](README.md)选择一条命令：

```sh
python -B scripts/release/delivery/main.py patch stable macos --notes "修复附件上传状态显示"
python -B scripts/release/delivery/main.py release stable macos
```

读取成功结果中的 `id`（不是安装构建号），由 Windows 入口继续执行。外层已自动调用时，不要重复执行：

```sh
python -B scripts/release/macos/build.py <id>
```

只接受 `building` 状态、修订号为零的 macOS `patch` 或 `release`。登记提交、产品版本、说明与界面公钥必须一致。正式发行沿用当前提交的版本说明。构建前和取回后都使用登记入口的来源检查：其他平台先发行并创建同版本标签时，只能按相同提交补齐尚未发行的平台。失败的构建号不再使用，修正后重新登记。若进程被强制中止，先检查登记状态、在途进程和审核目录，不要删除登记或覆盖原件。

## 受控本机配置

- Windows：Python 3.10 以上、Paramiko 3.3 以上、`cryptography`、支持 `--no-lazy-fetch` 的 Git、项目固定版本的 Bun、Node.js 22 以上，以及已用锁文件安装的桌面 Tauri CLI。默认登记目录为 `~/.qywork-delivery`，可用 `QYWORK_DELIVERY_DIR` 指定源码树外的受控目录。登记和构建使用同一目录。
- 外层进程提供 `QYWORK_WEB_PUBLIC_KEY`（登记使用的 P-256 DER SPKI 的 Base64）、`QYWORK_UPDATER_PUBLIC_KEY`、`TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，无密码时密码变量设为空。只在 Windows 校验签名密钥并对原始更新归档签名。内测 `preview` 另需 `QYWORK_PREVIEW_TOKEN`（64 位小写十六进制），该凭据会编入内测客户端。不得将内测产物交给未授权人员。
- 只连接 `127.0.0.1` 的 SSH 转发端口。通过进程环境提供 `QYWORK_MACOS_PASSWORD`，或用 `QYWORK_MACOS_SSH_KEY` 指定源码树外的 SSH 身份文件；两者都未指定时使用 SSH 代理。钥匙串密码另用 `QYWORK_MACOS_KEYCHAIN_PASSWORD` 指定，未设置时沿用 `QYWORK_MACOS_PASSWORD`。身份文件只供 Windows 建立连接，禁止将私钥、密码或内测凭据写入下列配置。

非敏感参数可写入 `scripts/release/macos/guest.local.json`（不进 Git），同名环境变量优先。主机指纹应在来宾控制台用 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 等方式独立核实，须与 SSH 实际协商的主机密钥一致。

| 本地字段 | 环境变量 | 要求或默认值 |
|---|---|---|
| `user` | `QYWORK_MACOS_USER` | 必填，来宾用户名 |
| `fingerprint` | `QYWORK_MACOS_FINGERPRINT` | 必填，完整 `SHA256:…` 指纹 |
| `port` | `QYWORK_MACOS_PORT` | `2222` |
| `root` | `QYWORK_MACOS_ROOT` | `qywork-build`，来宾主目录下已有的独立子目录，名称只含英文字母、数字、下划线和连字符 |
| `office_python` | `QYWORK_MACOS_OFFICE_PYTHON` | `office-venv/bin/python`，相对于构建根的 Office 虚拟环境解释器 |
| `jobs` | `QYWORK_MACOS_JOBS` | `4`，正整数，控制 Cargo 并发 |
| `signing_identity` | `QYWORK_MACOS_SIGNING_IDENTITY` | 必填，如 `Developer ID Application: 名称 (TEAMID)` |
| `notary_profile` | `QYWORK_MACOS_NOTARY_PROFILE` | 必填，来宾钥匙串中 `notarytool store-credentials` 保存的配置名 |

## 来宾准备与验收

来宾须有可用的图形登录会话、Apple Command Line Tools（含 SDK、Git、Python 3.9 以上、`lipo` 和 `codesign`）及系统的 `sandbox-exec`、`textutil`、`notarytool`、`stapler`、`hdiutil`。构建根仅允许受控用户访问。登录钥匙串须安装带私钥的 `Developer ID Application` 证书及 Apple 中间证书，且允许 `codesign` 访问；`notarytool` 的配置名由 `notary_profile` 指定。预先准备以下内容，构建入口不会下载工具链：

- `tools/bin`：`python`、Node.js 22 以上、与根 `package.json` 一致的 Intel Bun、稳定版 `rustc` 和 `cargo`，Rust 标准库包含 `x86_64-apple-darwin` 与 `aarch64-apple-darwin`。`bun-darwin-aarch64.tgz` 为同版本的官方 `@oven/bun-darwin-aarch64` 包，预先核实来源及完整性。
- `home/.bun/install/cache` 和 `cargo`：与锁文件匹配的 macOS Bun 安装缓存、Cargo 稀疏索引与依赖包。Office 虚拟环境预先通过 `packages/runtime/office/install.py` 安装依赖。锁文件或工具版本变化时先更新本地缓存。
- 脚本只传输登记提交及其文件树，在独立作业目录中检出；`cache/<渠道>` 保留编译缓存，同一渠道不能并行构建。每次使用独立的主目录、临时目录和应用数据目录。作业结束清理本次检出，不复用旧应用和镜像。

Intel 执行 `bun run gate`、sidecar 版本、桌面控制程序、应用启动及本地健康检查。ARM 执行全目标交叉检查和测试程序链接，不执行原生测试，不等待其他设备。对外壳、运行时与桌面控制程序的两种架构逐一验签，核实 Developer ID 签名、强化运行时、时间戳、外挂公钥、安装构建号及 `Info.plist`，并验证已贴票的应用和镜像可被 Gatekeeper 认可。只读挂载 DMG，核对许可和应用内容。构建过程分别对应用和镜像执行 Apple 公证并贴票，应用内启用 JIT 与库加载权限。Tauri 生成更新归档后要求私钥；仅接受此阶段明确的缺少私钥提示，随后用已贴票的应用重建归档，并由 Windows 对取回的原件签名并验签。

## 结果

`<登记目录>/review/macos/<构建号>/` 下的 `update/` 只有 `latest.json` 与 `QyWork_universal.app.tar.gz`，两个 `darwin` 目标指向同一归档。`review/` 单独保存 `QyWork_<版本>_universal.dmg`、`SHA256SUMS-macos-universal.txt` 和独立签名。入口调用现有 `receive`、`verify`，成功后登记为 `verified`。需要复核时使用 `python -B scripts/release/delivery/main.py verify <id>`，不要再次构建或导入。审核通过不等于已经投放。
