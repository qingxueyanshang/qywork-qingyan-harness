# 本机构建和补丁登记

`bun run release:local` 是准备和核验入口，不会上传、创建标签、更新公告或公开安装包。先执行 `bun run release:plan`，核对涉及的平台。共用界面同时核对电脑、安卓、iOS 容器和网页。不同平台可并行验证，使用同一提交、按平台登记。正式发行和云端部署分别授权。

| 操作 | 使用范围 | 编号 |
|---|---|---|
| `patch` | 原生功能、宿主、服务、权限、打包依赖以及不兼容的界面改动 | 保持 `VERSION`，递增构建号，完整安装包 |
| `web` | 仅替换工作区页面、样式、脚本与其静态资源，接口与当前安装完全兼容 | 绑定当前原生构建，只递增界面修订号 |
| `release` | 新产品版本 | 先按发行流程调整 `VERSION`，再递增构建号 |

内测 `preview` 与正式 `stable` 使用不同清单和下载地址。内测客户端仅获得内测读取权限，持有内测包的人也可取得这一权限；不要在公开仓库或公开附件放置内测包。应用不允许在检查失败时切换渠道。切换安装渠道须另行核实包名、签名和更高构建号。旧客户端按产品版本检查，首次使用同号补丁机制需要手动安装支持该机制的包，或者通过原渠道升级至更高产品版本。

## 安装序号

每个平台独立取 `max(100000, 历史最高构建号, 首次接管下限) + 1`。内测、正式、补丁和跨版本升级共用序列。失败或仅保留的构建也占号，界面补丁不占用原生构建号。iOS 使用受控 Mac 的归档记录，测试和商店分发同一归档不重复取号。

GitHub 发行草稿先按目标平台执行 `bun run release:local release stable <平台> --github`。该命令仅在本机将号码记为 `reserved`，不签名、不投放。把同一提交的各次输出合为一个 JSON 对象，例如 `{"commit":"<完整提交>","windows":100001,"linux":100002}`，作为 `product-release.yml` 的 `builds` 字符串。单平台工作流的 `build` 输入对应登记值。只验证 iOS 无须取号。新增构建须重新登记，不能复用失败号码。发行结果以已核验的发布附件为准，不把登记当作投放。

## 补丁编号

用户看到的编号按平台、渠道、产品版本分别从 `01` 起登记，例如 `1.2.3 · 补丁 02`。同一范围的安装包补丁与界面补丁按登记顺序共用序列；两个架构共用一次登记。失败的安装构建号不复用；构建失败时释放末尾的展示序号，已登记的后续补丁不重排。产品升版时不显示补丁号，新版本的首次补丁重新从 `01` 起。iOS 以同一产品版本的首个归档为基准，后续归档按同一规则标注，仍经 Apple 分发。

登记程序自动在补丁说明首行生成标题，构建界面与更新提示均使用这一标题。`history` 中的 `patch` 为展示序号；`build` 和 `revision` 是安装与验签使用的内部编号，不能由补丁序号推算。旧界面在更新前仍按其原有格式显示。

## 准备

- 使用同一台受控构建管理机，检查本地正式标签和主分支；计划构建的源码必须已提交。准备 Python 3.10 及以上版本、`cryptography`、项目指定的 Bun 与各平台工具链。可直接运行 `python3 -B scripts/release/delivery/main.py`。执行 `bun run gate` 和 `python -B -m unittest discover -s scripts/release/delivery`，核对目标平台测试。
- 产品版本取自根 `VERSION`。补丁与最近的正式产品标签同号，发版必须更高。`history` 查询本机 SQLite 记录；默认目录为用户主目录下的 `.qywork-delivery`，可用 `QYWORK_DELIVERY_DIR` 指定源码树以外的受保护目录。构建目录按渠道、系统、原生构建号和界面修订号保存。内测与正式共用各平台的递增序列；失败或中断不退号。迁移构建管理机时复制完整记录与已验收产物。首次接管旧流程先核对各渠道最高构建号，通过 `--floor` 指定下限。
- 所有渠道的 `QYWORK_WEB_PUBLIC_KEY` 为 P-256 公钥（DER SPKI 的标准 Base64）。仅构建界面模块时提供匹配的 `QYWORK_WEB_SIGNING_KEY`（DER PKCS#8 的标准 Base64），不交给网页构建进程。各渠道分别保管签名材料。内测原生构建另需 `QYWORK_PREVIEW_TOKEN`（64 位小写十六进制，专用读取凭据）。不要使用账号、设备、部署或签名凭据代替。
- Windows 和 Linux：设置 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 与 `QYWORK_UPDATER_PUBLIC_KEY`。Windows 使用本机工具链，Linux 使用 Linux 主机或 Windows 的 WSL Ubuntu。构建复用按系统隔离的编译缓存；签名验证与实际系统安装分开验收。
- 安卓：见[签名要求](../../../apps/android/README.md)。设置 `QYWORK_ANDROID_SIGNING` 和独立校验的 `QYWORK_ANDROID_CERT_SHA256`。Windows 的受控签名脚本也可通过 `QYWORK_ANDROID_SIGN_SCRIPT` 调用；脚本必须运行同一工作区的 `build.ts --distribution`，保留传入的构建参数，随后由本入口独立复验。两个架构同时交付。

## 操作

```sh
bun run release:local history
bun run release:local patch preview android --notes '修复附件上传状态显示'
bun run release:local web preview android --base <当前已分发构建号> --notes '修复窄屏样式'
bun run release:local verify <记录号>
```

`verify` 给出可投放目录和逐文件摘要。构建记录中的 `verified` 仅代表本机产物已核对。分发前检查真实安装与数据保留，按指定渠道、系统、构建号和清单摘要批准。运维端投放后执行 `bun run release:local confirm <记录号>`，从对应渠道重新取得清单和每份附件，核对一致后标记 `published`。内测记录的该状态仅指已分发给内测渠道。网络中断时先核对线上记录，不能重建同号包覆盖原件。修复已分发的错误时使用更高构建号或修订号。

界面模块是完整的工作区前端资源包，不是对 APK 或可执行文件做二进制差分。原生更新优先。模块签名包含渠道、系统、产品版本、原生构建号、修订号、长度和 SHA-256。不能用界面更新替代原生权限、后端或运行库更新。

macOS 原生构建先由本入口保留构建号，再由受控的 macOS 工作流按同一提交生成通用安装包；以 `receive <记录号> <产物目录>` 登记已核验的结果。iOS 不使用上述程序包更新接口，按 [iOS 分发规则](../../../apps/ios/README.md)单独保留 Apple 构建号。TestFlight 与商店提交分开操作，正式商店更新需新版本审核。
