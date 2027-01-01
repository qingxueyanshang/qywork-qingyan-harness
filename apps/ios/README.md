# QyWork iOS 客户端

默认打开“远程”，由 `https://qywork.io/cloud` 处理网页登录和已授权设备的项目。切换至“本机”可使用原生设备登录，在应用内创建项目、选择型号和思考强度、导入文件副本、发送与停止任务、重新打开历史。切换页面不会转移任务。两个入口使用同一账号体系，分别验证登录，不共享凭证。

本机登录要求设备服务在登录及资料接口返回相同的 `accountId` 和 `deviceId`，资料中的 `platform` 为 `ios`。保存在本机钥匙串的设备凭证不参与云端同步。同账号重新登记仍可读取这台设备上原有的项目；同账号换设备不自动复制项目。离线可查看已验证账号的本机历史，不能发起模型请求。

## 受控本地 Mac 入口

在受控 Mac 上，从待验证源码的仓库根目录直接运行 `apps/ios/distribute.py`。不需要推送、创建标签、触发 GitHub Actions 或等待其结果。使用完整检出中的根 `VERSION`、`apps/ios/`、`packages/`、`scripts/release/delivery/installation.py` 与锁定的工作区依赖。先按根 `package.json` 的 `packageManager` 安装 Bun，执行 `bun install --frozen-lockfile`。Bun 只在构建机将共享循环打包为 `Local.js`，不随应用分发。不另建发号记录，不从 GitHub 下载归档。

需要 Python 3.9 或更高版本、完整 Xcode 16.3 或更高版本、iOS 18.4 或更高版本的 SDK 和可用的 iPhone 模拟器。仅安装 Command Line Tools 不足以构建。分发另需 Xcode 和 iOS SDK 均至少为 26。先核对当前工具链：

```bash
xcode-select -p
xcodebuild -version
xcrun --sdk iphoneos --show-sdk-version
xcrun simctl list devices available
```

### 默认验证，不签名发行

```bash
python3 -B apps/ios/distribute.py unsigned
```

不带参数也只执行 `unsigned`，由现有 `bash apps/ios/check.sh` 在本机完成。模拟器使用临时签名，设备构建禁用签名。本阶段不需要 Apple 分发凭据，不登记正式构建号。也可在 Xcode 打开 `apps/ios/QyWork.xcodeproj`，选择共享方案 `QyWork` 和模拟器运行测试。

脚本从已安装的可用运行时选择 iPhone 模拟器，执行宿主应用内的 XCTest，再为通用 iOS 设备编译未签名的 Release 应用，核对 ARM64、仓库根 `VERSION` 和测试包隔离。产物位于 `.tmp/ios/DerivedData/Build/Products/Release-iphoneos/QyWork.app`，测试结果在 `.tmp/ios/DerivedData/Logs/Test/`。该应用不能直接安装或分发。宿主会访问正式入口；测试不输入账号、不发业务消息，不需要账号密钥。

### 离线检查，不调用真实 Apple 工具

在 WSL 或 macOS 上验证本地入口、构建号和授权边界，不需要 `.github/` 或 Git 元数据：

```bash
python3 -B -m unittest discover -s apps/ios/Tests -p test_distribution.py -k DistributionTests -v
```

测试在 `.tmp/ios/` 内使用临时记录、模拟归档及模拟工具，不访问实际签名记录、钥匙串或 Apple 服务。完整仓库中去掉 `-k DistributionTests` 可一并检查可选工作流的配置，不会触发工作流。GitHub 验证不承担签名或分发。

## 权限与生命周期

- WebKit 默认持久数据存储保留主站允许保存的登录状态，应用不复制 Cookie、设备凭据或网页存储。与 Safari 不共享登录保证。会话到期须由网页再次验证。
- 顶层限正式 HTTPS 主机的 `/cloud`、其子路径、`/login` 与 `/account`。用户点击官网、条款和隐私链接时使用系统浏览器视图。设备子域只用作受限子框架或文件来源，不能替换主页面。远程控制页不注册脚本消息接口，不授予网页摄像头、麦克风、任意本机路径或命令权限。
- 网页文件输入使用系统“文件”选择器，只接收明确选择的普通文件副本。取消不交付内容。网页按原会话上传字节，不应把 iOS 路径发送给执行端。不是相册或目录的长期授权。
- 下载仅处理工作区文件、附件、会话导出接口和同源 Blob。由 WebKit 保留原请求，禁止下载重定向。主站异步创建的 Blob 无点击手势时另行确认，设备子框架不能自动下载。临时文件按次隔离，完成后在前台打开系统分享面板，选择“存储到‘文件’”或分享；取消、失败或分享完成后释放临时文件。网页生成 Blob 的内存开销仍须用真机验证。
- 应用失去前台焦点时遮蔽窗口。网页仍在时不因换网或切回应用刷新，重连和草稿由网页处理。首屏失败可重试；断网后恢复或网页进程退出时仅在前台重新打开固定入口。不自动重发消息，不承诺保留已被系统回收的页面内存。没有后台常驻、待机接单或离线队列。

## 本机执行与验证

- 在会话文件菜单中导入或分享副本、打开网页、管理本次会话的 HTTPS MCP 服务。添加服务后，调用工具发送参数仍需逐次确认。只读 Git 不执行本机 Git 命令。文档渲染只使用随包资源和本机字体；导出的是没有可检索文本的图像型 PDF。画布文件菜单可取帧和导出时间线。
- 通话、画面共享均需用户在前台发起。共享的单帧经确认保存到当前项目，不授予远程控制页本机访问权。离开会话停止采集，进入后台关闭本机执行上下文；重新打开按已保存的历史核对，不自动重新发送未完成的请求。
- 定时任务仅在前台联网、打开本机会话时检查。发回原会话的任务要求原会话已打开；指定每次新建会话的任务使用当前项目所选型号与思考档位，不继承当前会话的受控网页或 MCP 授权。

主应用将本机任务交给独立 JavaScriptCore 上下文中的 `createMobileRuntime`。原生设备凭证由调用方绑定到 `GatewayTransport`，不进入脚本、网页或项目文件。`ProjectFiles` 使用应用私有目录，导入为副本。项目读写、工具回执、停止和重开由 `Tests/LocalEngineTests.swift` 等测试覆盖。模型响应来自测试包，不代表真实账号、扣费、iPhone、iPad 或后台行为通过。控制端不会自动开启本机执行、录音或画面共享。

在已有 JavaScriptCoreGTK 4.1、SQLite3、OpenSSL 开发库的 Linux 环境，可用同一临时目录验证主目标脚本及 C 驱动。`work` 须指向已创建的专用临时目录，`StorageBehavior.c` 要求其下 `storage` 尚不存在。以下测试不访问真实模型。

```bash
bun apps/ios/build-local.ts "$work/Local.js"
bun build apps/ios/Tests/StorageBehavior.ts --target=browser --format=iife --outfile="$work/storage.js"
gcc -std=gnu11 -Wall -Wextra -Werror -fPIC -shared apps/ios/Local/{Database,ProjectIO}.c -o "$work/ios.so" $(pkg-config --cflags --libs javascriptcoregtk-4.1 sqlite3 openssl)
gcc -std=gnu11 -Wall -Wextra -Werror apps/ios/Local/{Database,ProjectIO}.c apps/ios/Tests/StorageBehavior.c -o "$work/check" $(pkg-config --cflags --libs javascriptcoregtk-4.1 sqlite3 openssl)
"$work/check" "$work/storage" "$work/storage.js"
python3 -B apps/ios/Tests/jsc_host.py "$work/ios.so" "$work/Local.js"
```

该对照使用真实 SQLite 和项目文件；Python 代替 Swift 的消息转发、系统基元和模型应答，不模拟 iOS 系统权限。此结果不能代替 Xcode 主目标、系统选择器、分享面板、录音或屏幕采集的真机验收。

## 探针与验收

`Probe` 仅编入 `QyWorkTests`，不向主应用、网页或远程设备注册能力。用 Xcode 的 **Product → Test** 或上述脚本运行。文件测试在应用临时目录内创建独占子目录，核对真实字节、拒绝越界、链接和覆盖，在分块读写期间取消 Swift 任务并检查原件与临时目录。脚本测试使用独立 JavaScriptCore 上下文执行固定计算并检查无宿主绑定。SQLite 测试在磁盘上提交、回滚，关闭后只读重开并检查结果。这不证明支持 Bun、Shell、任意脚本、任意 SQL 或持续后台工作。

在已授权的测试设备上另行验收以下项目。记录系统、构建号、目标设备、项目和同一运行号，禁止记录令牌和含凭据的完整网址。

1. 从 `/cloud` 登录，确认有可用设备时进入统一侧栏。冷启动确认登录保持；退出、换账号、撤销设备后验证旧项目和下载不再可用。切换到“本机”后，确认控制网页没有取得任何本机项目或原生工具权限。
2. 分别在电脑和安卓同名项目发起任务，切换项目、停止、换网、锁屏、回前台和重启应用。对比原会话历史、运行号、产物位置和终态，不应重复发送或改由其他设备执行。断网冷启动和首屏失败分别核对恢复与手动重试。
3. 通过系统选择器取消、单选和多选，在两端核对同名不同内容文件的长度与摘要。测试下载断线、保存与分享取消、文件过大、空间不足及 iPad 分享弹窗。失败时不得出现可分享的半文件。检查切换账号或页面时未完成的选择已失效。
4. 在签名真机前台运行同一 XCTest，单独记录权限、文件提供程序、脚本、SQLite、系统回收和恢复结果。模拟器或其他系统的通过记录不代替真机验收。

## 受控 Mac 分阶段分发

每次只授权一个阶段、一个构建。验证不授权签名，签名不授权上传，上传不授权内测、外测、提审或上线。命令行的 `--authorize 阶段:构建号` 用于防止误操作，不能代替实际审批、Mac 登录权限或 Apple 角色。下面的示例分别执行，不要串联。

| 本地命令 | 实际操作 | 到此为止 |
|---|---|---|
| `archive` | 保留正式构建号，签名并核验本地归档 | 不上传 |
| `inspect` | 核对指定归档及签名摘要 | 不发号、不上传 |
| `testflight` | **实际上传**原归档至 App Store Connect | 不分配测试组、不提审、不上线 |
| `external`、`review`、`release` | 只检查本地记录与人工输入的条件 | 各阶段另行授权，在 Apple 平台手动操作 |

### 1. 未签名验证

在受控 Mac 上核对待分发源码、仓库根 `VERSION` 和上述验收记录，执行[默认验证](#默认验证不签名发行)。产品版本必须是三段数字；不接受另传产品版本。模拟器和本机开发使用的默认构建号不作为正式归档依据。

### 2. 单独授权签名归档

- 使用一台固定 Mac 的同一受控用户，配置符合 [Apple 当前上传要求](https://developer.apple.com/news/upcoming-requirements/) 的 Xcode 和 iOS SDK（均至少 26），安装 Apple Distribution 证书及对应私钥、有效 App Store Connect 描述文件。只使用本机钥匙串和 Xcode 账号，不向仓库、工作流或命令行传递私钥和密码。团队标识为 10 位大写字母或数字，描述文件使用 UUID，应用标识固定为 `dev.qywork.ios`。真机开发测试使用开发签名，不能用分发归档代替。
- 正式构建号使用无前导零的正整数。**首次启用**先核对所有历史归档（包括未上传的构建）、旧构建记录和 App Store Connect，在下方命令末尾仅此次追加 `--last-used "$HIGHEST_BUILD"`，确认无历史记录时才填 `0`。后续不再指定此参数。采用[统一的安装序号规则](../../scripts/release/delivery/README.md#安装序号)：产品版本前缀加两位批次，例如 `0.4.35` 首次归档为 `403500`，下次为 `403501`。遇到更高历史值则在该版本号段内顺延，超过 `99` 须提升产品版本。安装批次与对外补丁号分开计算：同一产品版本首次成功归档只显示产品版本，后续从补丁 `01` 起计；失败保留安装序号，不占补丁号。不同产品版本及 TestFlight 与正式分发共用本平台序列，使用同一归档不另行取号。并发操作被拒绝；签名启动前即保留号码，签名失败、中断或删除归档均不释放。
- 唯一记录目录是 `~/Library/Application Support/QyWork-iOS/dev.qywork.ios/`，由同一用户所有检出目录共用。备份 `history.json` 及所需归档。不得在不同机器或不同用户上各自发号。迁移须停用原机并完整恢复记录；记录缺失、损坏或历史最高号不确定时停止，不得从零重建。不得直接使用 Organizer 或自定义构建设置绕过登记。

```bash
python3 -B apps/ios/distribute.py archive --team "$TEAM_ID" --profile "$PROFILE_UUID" \
  --build "$BUILD_NUMBER" --authorize "archive:$BUILD_NUMBER"
```

输出为记录目录下 `<构建号>/QyWork.xcarchive`。自动检查归档元数据、产品版本、构建号、设备平台、ARM64、测试包隔离、分发签名、团队和描述文件。`inspect` 可单独复核同一归档与签名摘要，不上传：

```bash
python3 -B apps/ios/distribute.py inspect --team "$TEAM_ID" --build "$BUILD_NUMBER"
```

### 3. 单独授权上传至 App Store Connect / TestFlight

确认应用记录、协议与 Xcode 账号的上传权限。事先关闭 App Store Connect 测试组自动分发，确认没有自动邀请、自动提审或发布规则。`--manual-distribution` 表示操作者已核对该项，不会替操作者改动平台配置。使用与归档一致的根版本和团队，只上传已核对的原归档：

```bash
python3 -B apps/ios/distribute.py testflight --team "$TEAM_ID" --build "$BUILD_NUMBER" \
  --manual-distribution --authorize "testflight:$BUILD_NUMBER"
```

此命令使用 Xcode 已登录账号和手动签名配置，以 `app-store-connect` 方式上传，不再编译，不允许 Xcode 改号，不公开 IPA。命令成功仅表示上传工具返回成功。按 [Apple 上传说明](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/) 核对交付记录、版本、构建号、处理状态和合规信息。`uploading` 表示上传中或结果不明，`uploaded` 表示命令成功。相同构建均禁止重复上传；中断须先查明平台结果，不自动重试。无法确认的构建不继续分发。

#### 同版本 TestFlight 内测

仅在 App Store Connect 仍接受该产品版本的构建时，保持根 `VERSION`（`CFBundleShortVersionString`）不变。在同一台受控 Mac 上，按 `history.json` 中的历史最高号递增 `CFBundleVersion`，依次单独授权归档和上传。每次使用对应构建号检查归档与上传状态，不重复初始化登记账，不使用桌面补丁、应用内更新或公开 IPA 分发。

上传不等于内测分发。待 Apple 处理完成并另获授权后，在 [TestFlight 内部测试组](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/) 核对成员，保持自动分发关闭，手动选择 **Add Builds**，按产品版本和构建号选定本次构建，填写测试说明，再确认添加。在测试设备上核对实际安装的版本和构建号。仅限内部测试的构建不能用于外测或商店提审。

同版本内测不能覆盖已上架的版本。Apple 不再接受该版本的构建时停止上传；[商店更新](https://developer.apple.com/help/app-store-connect/update-your-app/create-a-new-version/)须使用递增的产品版本，重新提审，获批后单独授权手动上线。

### 4. 单独授权外部测试

以下三个阶段的命令**只校验本机上传记录及人工输入的参数，不连接 Apple，不改变任何平台状态**。每阶段须由具备相应角色的人员在 App Store Connect 核实 iOS 应用、版本、构建号和真实状态，取得本阶段授权后手动执行。不要将示例状态当成平台回执。

```bash
python3 -B apps/ios/distribute.py external --team "$TEAM_ID" --build "$BUILD_NUMBER" \
  --group "$TEST_GROUP" --status "$BETA_STATUS" --authorize "external:$BUILD_NUMBER"
```

核对 [构建状态](https://developer.apple.com/help/app-store-connect/reference/app-build-statuses/) 为 `Ready to Submit`、`Ready to Test` 或 `Testing`，且不是仅限内部测试的构建。在 TestFlight 中确认已有内部组，再选指定外部组、构建及测试内容；按需提交 TestFlight 测试审核，关闭自动通知。通过后按授权范围手动开始测试、通知测试者，核对邀请对象及实际可安装版本。不要自行创建公开邀请链接。参见 [邀请外部测试者](https://developer.apple.com/help/app-store-connect/test-a-beta-version/invite-external-testers/)。

### 5. 单独授权正式提审

在 App Store 版本页面核对构建、截图、隐私、分级、出口合规、登录审核资料和应用最低功能要求。选择并保存 **Manually release this version**，禁止自动或定时上线。选择 **Add for Review** 后应是 `Ready for Review`，尚未送审。

```bash
python3 -B apps/ios/distribute.py review --team "$TEAM_ID" --build "$BUILD_NUMBER" \
  --status 'Ready for Review' --release-mode manual --authorize "review:$BUILD_NUMBER"
```

核对草稿中没有未授权项目，再由操作者按 [Apple 提审流程](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/submit-an-app/) 点击 **Submit for Review**。核对 `Waiting for Review` 或 `In Review`。外测审核不等于正式审核，正式提交也不等于上线。

### 6. 单独授权手动上线

仅在正式审核通过、状态为 `Pending Developer Release` 时核对目标地区、协议、商店信息及上线授权：

```bash
python3 -B apps/ios/distribute.py release --team "$TEAM_ID" --build "$BUILD_NUMBER" \
  --status 'Pending Developer Release' --release-mode manual --authorize "release:$BUILD_NUMBER"
```

在对应 iOS 版本页按 [手动发布说明](https://developer.apple.com/help/app-store-connect/manage-your-apps-availability/select-an-app-store-version-release-option/) 点击 **Release This Version → Confirm**。待目标地区显示 `Available` 后，实测商店链接、安装与升级。`Pending Apple Release`、处理中或仅审核通过均不能报告已上线。
