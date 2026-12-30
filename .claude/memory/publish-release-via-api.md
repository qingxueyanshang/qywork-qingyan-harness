---
name: publish-release-via-api
description: 按安装平台登记本机构建和补丁；公开发行单独核对，云端部署和苹果分发独立授权
metadata:
  type: reference
  modified: 2026-12-30
---

正式发布不需要 `gh`：`.tmp/scratch/release-api.ps1` 从 Git 凭据管理器（`git credential fill`）取得已保存的
GitHub 令牌，直接调用仓库接口。该脚本在 `.tmp/` 下、不入库；文件丢失时按下方接口自行调用。

**区分补丁与发版**：先执行 `bun run release:plan` 和 `bun run release:local history`。更新操作按 `scripts/release/delivery/README.md`；内测和正式分开。仅界面且与目标安装兼容时使用 `web`，其余同版本修复使用 `patch`，都不改产品版本。`release` 单独递增产品版本。Windows 在本机、Linux 在 WSL 或 Linux 主机、安卓在本机构建；macOS 由苹果构建环境准备，iOS 走独立审核。旧安装首次接入同号补丁需核对当前更新能力。绝不把内测包附到正式发行。

**GitHub 正式发行入口**：工作流须先进入默认分支。本地改动不代表已推送、已配置签名或已发布。推送、公开、云端部署、苹果分发须在相应授权范围内执行。

1. 通过既有代理和凭据检查 GitHub 已公开的各平台安装包及待处理草稿。执行 `bun run release:plan` 预览本机改动；它按同一比较标签估算，不替代正式工作流对各平台最后交付的判断。
2. 确认前一版已公开。根 `VERSION` 为唯一产品版本，执行 `bun run version:sync`，补齐 `.github/release-notes/v<版本>.md`。运行 `bun run gate`，核对跨平台检查。不要直接修改各清单、复用已公开标签或提前创建标签。
3. 获准推送且核对主分支后，为本次构建的 Windows、Linux、macOS 和安卓逐平台执行 `bun run release:local release stable <平台> --github`，将登记输出合并为同一提交与各平台整数构建号的 JSON 字符串，作为 `inputs.builds`；仅验证 iOS 时留空。通过 `POST /actions/workflows/product-release.yml/dispatches` 调用一次，指定 `ref=master`、`inputs.scope` 及 `inputs.builds`。默认 `auto` 按改动选择受影响客户端；`all` 是全部客户端，`desktop`、`android`、`ios` 只用于已明确指定的范围。核对返回的运行和各任务的提交。所有构建使用同一提交；不再次并行触发独立工作流。
4. 在同一份 `v<版本>` 草稿中核对安装包、附件摘要、清单地址、签名与验收结果。Windows 和 Linux 完成后先公开，不等待 macOS。安卓的两个 APK、独立清单、校验文件属于同一组，不能只发布一部分。迟到的附件在同一运行中追加到同一提交的版本，不覆盖同名异内容的包。尚未完成的任务分别跟进，不以工作流整体状态代替已验收平台。
5. 从 `GET /releases/<id>` 保存单条原始 JSON，使用 `bun scripts/release/review.ts <草稿JSON> <已核对的完整提交> windows linux`，按实际已验收附件调整末尾的平台名。仅在退出码为零且平台、标签、更新清单及签名已核对后，才将标准输出原样作为 `PATCH /releases/<id>` 的请求体。安卓单发为 `make_latest: "false"`；有桌面端才为 `"true"`。写入前重新核对草稿状态及附件，避免将未核验的新增包同时公开。复核命令本身不发布。
6. 官网镜像定时同步安装包，查看 `/download/versions.json` 和 `/download/<系统>/latest.json`。桌面原有统一清单 `/download/latest.json` 不能指向安卓。Windows 正式发布后核对本机安装版本，必要时按原流程执行 `bun run install:release`。安卓单发不安装桌面包。
7. 网页不是安装平台。共用界面影响只作提示，站点部署不作为客户端发版前置条件。iOS 默认只验证，不提交商店；`QYWORK_IOS_BASE` 仅使用已核验的标签。签名归档、上传、外测、提审、手动上线依 `apps/ios/README.md` 分别授权。

**易错点**：

- 从 PowerShell 工具调用时在当前会话中点源（`. .\.tmp\scratch\release-api.ps1 -Mode Call ...`），先设置编码；
  `powershell -File` 另起的进程不继承编码设置，`git credential fill` 失败，请求不会发出（0.3.27 实测）。
- 发布工作流在 macOS 与 Linux 上运行同一套门禁，本机 Windows 门禁不覆盖按平台分支的用例（0.3.27 因运行环境清单在 Linux 上多一行而失败）；
  改动含平台分支时，发版前在 WSL 中运行相关测试文件（见 [[linux-e2e-via-wsl]]）。
- 发布工作流在门禁之前先把 sidecar 打包进 `apps/desktop/src-tauri/bin/sidecar/`（内嵌网页），门禁中的外壳编译按其中的文件检查资源；
  本机门禁的 sidecar 写入 `.tmp/gate-sidecar`，覆盖不到。改动网页的静态资源（新增数据目录、文件名）后，发版前本机先运行
  `bun run build:agent` 再运行 `bun run typecheck:rust`（0.3.27 因 pdf.js 数据中没有扩展名的许可证文件在 Windows 上失败）。
- 从 Git Bash 调用时须设置 `MSYS_NO_PATHCONV=1`：`/actions/...` 这类参数会被改写为 Windows 路径，
  脚本以「Expected a repository-relative API path」拒绝，请求不会发出。
- PowerShell 须先把 `[Console]::InputEncoding`、`[Console]::OutputEncoding` 与 `$OutputEncoding` 设为无 BOM 的 UTF-8，
  否则 `git credential fill` 报「missing protocol field」。
- 触发与公开属于写入请求，失败后先读取 `/actions/runs` 或 `/releases` 确认远端状态，再决定是否重发，避免重复构建。
- 同一提交的运行环境失败可以重新执行失败任务。改动构建提交后不得将不同提交的附件标成同一提交；先核对原草稿、产物与受影响平台，再决定重建范围。
- 公开后不要在前台运行 `verify-desktop-release.ps1`：它下载全部 18 个附件（约 400 MB），本机到 GitHub 下载约 50–70 KB/s，
  需要两小时以上。run_command 只在无输出且进程不占用 CPU、不读写磁盘时才终止，下载持续写入磁盘，命令不会超时；
  输出又重定向到文件时界面没有任何进展，只显示运行中（v0.3.7 停滞了 79 分钟，由用户中断）。
  公开前后的核对改为不下载安装包：核对每个已验收平台的附件均为 `uploaded`；下载各自的清单与签名核对版本、链接与摘要；
  公开后对各安装包的下载地址发送 HEAD 请求确认可访问。
  2026-11-21（v0.3.24）实测完整下载核对在 15 分钟内完成；网络状况变化时仍按上一条处理。
- `verify-desktop-release.ps1` 校验更新签名时调用 `.tmp/scratch/release-crypto.py verify <文件> <.sig> <公钥>`（只用公钥，
  minisign 格式的 Ed25519 签名，依赖本机 Python 的 `cryptography`）。该文件曾在清理 `.tmp` 时被删除，2026-11-21 重写，
  清理时保留它。
- 被点源的 `release-api.ps1` 带有 `param()`，调用方脚本中与其参数同名的变量（如 `$OutFile`）会被清空，调用方改用其他变量名。
- 构建失败时先读取失败任务的日志（`.tmp/scratch/fetch-job-log.ps1 -JobId <id> -Target <文件>`），区分代码导致的失败与运行环境的失败。
  后者以 `POST /actions/runs/<id>/rerun-failed-jobs` 只重新运行失败的任务：macOS 工作流的两个架构是两个任务，已成功并上传的任务不重新运行，
  草稿中的附件保留。v0.3.30 实测两例：Windows 门禁中 Bun 的测试进程崩溃（`worker crashed: exit code 0xC0000409`，全部断言通过），
  macOS x86_64 门禁通过后创建草稿时连接 GitHub 超时（`Connect Timeout Error`）；两者重新运行后均成功。
  重新运行的请求发出后立即开始等待时，运行仍是上一次尝试的 `completed` 状态，等待脚本随即退出；先确认 `run_attempt` 已增加、状态为 `in_progress`
  再等待（0.4.0 实测）。
  等待运行结束用 `.tmp/scratch/wait-release-runs.ps1 -Ids '<id>,<id>'`（每 60 秒输出一次状态）。编号须写成带引号的一个字符串：
  不加引号时 PowerShell 按数组传入、以空格连接，脚本按逗号拆分后得到一个无效编号，每次都输出 `?=unknown`，90 分钟后超时（v0.3.35 实测）。
- 调用 `.tmp/scratch/` 下这些脚本时，同样须先在当前会话中设置上述三项编码：脚本内部设置的 `$OutputEncoding` 只作用于脚本作用域，
  `git credential fill` 仍报「missing protocol field」（v0.3.30 实测）。
- 官网的下载清单地址是 `https://qywork.io/download/latest.json`（单数 `download`），由服务器每 10 分钟同步一次，
  同步记录在服务器的 `/opt/qywork-cloud/downloads/mirror.log`；同步后版本公告自动写入。公开 15 分钟后仍未同步时先读该日志，
  需要立即同步时经 SSH 执行 `/opt/qywork-cloud/infra/mirror-release.sh >> /opt/qywork-cloud/downloads/mirror.log 2>&1`。
  GitHub 返回的附件清单与 `latest.json` 可能分别是较早的内容（v0.3.39 两种都出现过，附件清单晚 10 分钟以上）；
  同步脚本此时同步能对应的平台、记为未完成并在下次执行时重新同步（云端 c1b8a6e）。核对官网清单的平台数与发布中的 `latest.json` 相同。
- 下载协议变化时单独核对镜像和服务端是否已支持新增格式。经授权更新同步程序后，核对 `mirror-release.sh`、`mirror-release.py` 同时存在。日常安装包发布无需重新部署网站。
- 安装之前先读取已安装的版本（卸载注册表项的 `DisplayVersion`）：用户可能已在应用内更新到同一版本，此时不需要安装（0.4.0 实测：只按安装版是否运行判断，用户更新后仍在等待）。版本较低且安装版正在运行时，`install:release` 拒绝执行，不强制结束安装版（进行中的任务随之中断）：后台每 60 秒重试，每次先核对版本（`.tmp/scratch/install-when-closed.sh`）。
