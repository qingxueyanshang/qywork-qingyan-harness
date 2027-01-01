# QyWork 安卓宿主

Kotlin 原生应用，在手机上启动随包的安卓版 Bun 与 `qy serve`，并在 WebView 中显示同一份 QyWork 界面。运行不依赖电脑。

支持 Android 9（API 28）及以上，`targetSdk` 为 36，架构为 `arm64-v8a` 与 `x86_64`。

## 构建

```bash
bun run apps/android/scripts/build.ts                   # 正式包与测试包
bun run apps/android/scripts/build.ts --only release    # 只构建一种：release 或 lab
bun run apps/android/scripts/build.ts --sidecar <目录>   # 使用已有的服务脚本目录
bun run apps/android/scripts/build.ts --outdir <目录>    # 隔离本地构建产物，不写入默认目录
```

产物写入 `generated/android/`，每种包按架构各一个。脚本依次构建 `qy serve` 与网页、准备 Bun、运行单元测试与 lint、打包签名，并核对签名、包名、版本、架构与可调试标记。

JDK、Gradle、Android SDK 与 Bun 按固定的 SHA-256 下载到 `.tmp/android/`，不修改本机环境。自动安装只支持 Windows x64；其他平台以 `JAVA_HOME`、`ANDROID_HOME`、`GRADLE` 指向已安装的工具。首次构建会接受 Android SDK 许可。

升级仓库的 Bun 时，同时更新 `scripts/toolchain.ts` 中的版本与哈希，两者不一致时构建失败。版本号取自根 `VERSION`。

## 签名

`QYWORK_ANDROID_SIGNING` 指向仓库之外的属性文件：

```properties
storeFile=/path/to/release.p12
storePassword=…
keyAlias=…
keyPassword=…
```

未设置时使用本机生成的测试签名（`.tmp/android/signing/`）。测试签名的包不用于分发，也不能升级为正式签名的包。

## 两种包

| | 正式包 | 测试包 |
|---|---|---|
| 包名 | `dev.qywork.android` | `dev.qywork.android.lab` |
| 可调试 | 否 | 是 |
| 指定云端入口 | 不支持，代码不在包中 | `--es cloud <来源>` |
| 明文访问 | `127.0.0.1` | 另加 `localhost` 及其子域名 |

## 联调

```bash
bun run apps/android/scripts/emulator.ts start          # 首次运行会下载模拟器与系统镜像
bun run apps/android/scripts/emulator.ts adb install -r generated/android/<测试包>.apk
bun run apps/android/scripts/verify.ts                  # 会重新启动测试包，不清除数据
bun run apps/android/scripts/emulator.ts stop
```

adb 使用独立的服务端口 5041，不影响本机其他 adb。指定隔离的云端：

```bash
bun run apps/android/scripts/emulator.ts adb reverse tcp:18124 tcp:18124
bun run apps/android/scripts/emulator.ts adb shell am start -S \
  -n dev.qywork.android.lab/dev.qywork.android.MainActivity --es cloud http://127.0.0.1:18124
```

该地址保存到清除数据或传入空值为止。

核对应用内更新，须先运行过 `build.ts`：

```bash
bun run apps/android/test/update.ts                     # 构建两个版本的测试宿主并覆盖升级
bun run apps/android/test/update.ts --reuse             # 使用上次构建的测试宿主
```

测试宿主使用独立包名 `dev.qywork.android.update`，版本写入 `.tmp/android/update/` 中的工程副本，不修改根 `VERSION`，也不影响其他两种包的数据。测试包缺省不检查更新，以 `--es updates <来源>` 指定清单与安装包的来源，正式包不支持该参数。内测通道的测试包只接受 `http://127.0.0.1:<端口>` 作为联调来源。

`bun run apps/android/test/update.ts --web <测试目录>` 使用独立的 `dev.qywork.android.patchtest` 复验同版本覆盖安装和签名界面补丁。目录中应有测试公钥 `pub.txt` 和 `preview/android/<目标构建号>/1/` 下的 `latest.json`、`web.zip`。联调使用独立测试序列，目标构建号为 `100002`，修订号为 1。联调使用专用测试凭据。每次运行都会重新安装相应测试宿主，不要在该宿主中保存个人数据。

核对文件夹授权，同样须先运行过 `build.ts`：

```bash
bun run apps/android/test/tree.ts                       # 构建测试包，经真实的系统选择器授权后读写原文件
bun run apps/android/test/tree.ts --reuse               # 使用上次构建的测试包
bun run apps/android/test/tree.ts --reboot              # 另外重新启动模拟器，核对授权仍然有效
```

该脚本使用测试包 `dev.qywork.android.lab`，不清除数据，但会清除测试包已有的全部文件夹授权。系统界面须为英文。

## 文件夹授权

用户在系统选择器中选择文件夹后，应用直接读写其中的原文件，不另存副本。应用不申请存储权限，只能访问用户选择的文件夹。

- 授权由系统保存，应用或手机重新启动后仍然有效。授权后数秒内重新启动手机时，系统可能尚未保存，须重新选择。
- 页面与服务只取得文件夹的标识和名称，不取得系统地址。标识为系统地址的 SHA-256，重新选择同一文件夹时不变。
- 用户可在系统的「应用信息 › 存储」中清除访问权限，应用随即无法访问。解除授权不删除原文件。
- 覆盖前核对原文件的 SHA-256，已被其他应用修改时拒绝写入。系统不提供原子替换：写入失败时恢复原内容，应用在写入期间被终止时，原文件可能不完整。
- 新建、改名与移动不覆盖已有条目。仅大小写不同的名称按重名处理。
- 每次操作从所选文件夹逐级查找，经过条目很多的文件夹时较慢。

## 应用内更新

在「设置 › 通用 › 更新」中操作，只更新当前手机上的应用。`release` 与 `lab` 区分安装包，`stable` 与 `preview` 区分更新通道，二者相互独立。构建变量见[安卓发行附件](scripts/release.md)。

应用先检查 `https://qywork.io/download/updates/<通道>/android/latest.json`。仅 `stable` 在该清单不存在时查询原入口 `/download/android/latest.json`，`preview` 不更换通道。

- 应用在前台时按「自动检查更新」「自动下载更新」执行：启动后检查一次，之后至少间隔 6 小时，检查失败后间隔 10 分钟。安装只由用户发起，并在系统窗口中确认。
- 下载地址只接受同一来源下的指定路径，不跟随跳转。安装前核对长度、SHA-256、包名、签名、通道、版本、构建号与架构。构建号须严格递增，产品版本不得降低。原格式的正式发行清单还要求产品版本严格递增。
- 连接中断后从断点重试。安装包保存在应用的缓存目录，重新启动后沿用，更新完成后删除。
- 有任务运行时等待任务结束。等待用户确认期间不接受新任务，取消后恢复。
- 安装 APK 时系统关闭应用，完成后须由用户重新打开。
- 没有适用的原生更新时，带验签公钥的安装包检查本通道同一版本、同一原生构建的界面补丁。仅接受修订号更高、P-256 签名及内容核对通过的完整网页包。应用补丁时等待任务结束，重启本机服务，在原 WebView 中刷新页面，不请求安装权限。每次启动从签名原件重新校验并解压，校验失败时使用随包界面。

## 能力边界

- 本机服务只在应用使用中或有任务运行时存在。切到后台且没有任务满 60 秒后停止，其他设备随之看到本机离线；回到前台后在原端口恢复。
- 运行中使用 `dataSync` 前台服务。最后一个任务结束后即释放 CPU 唤醒锁，空闲宽限期不会一直持锁。Android 13 起，拒绝通知权限时，通知栏没有任务按钮，仍可在系统的「正在运行的应用」中查看。
- 应用退到后台后再发来的任务，系统可能拒绝启动前台服务。短任务仍可能完成，但没有持续运行保证。需要长时间处理时，先在手机前台打开应用，确认任务已经启动再切走。
- Android 15 起，`dataSync` 在后台的预算为每 24 小时累计 6 小时，用户将应用带回前台后重置。超时且仍处于后台时停止本机服务。系统终止应用后，须重新打开应用查看原任务状态，不自动重发。
- 本机浏览器要求已核实的账号及支持独立资料的系统 WebView。它不共享 Chrome 或电脑的登录状态。登录、验证码由用户在原页完成，交还后需要重新观察。下载只接受本次点击触发、可核实的同源链接。
- 前台听写和通话要求 Android 13 及以上和已安装的端侧中文识别资源。通话还需要本机中文语音。麦克风、系统分享及屏幕采集由本人确认；共享仅供查看，不提供跨应用触摸。
- 本机文档工具采用结构化内容读写 DOCX、PPTX 和 XLSX。保存时重算支持的本表公式；查看页面和导出图像型 PDF 需要前台渲染窗口。导出的 PDF 不含可检索文字。
- 视频取帧与 Office 开关无关。时间线在本机页面探测 H.264、AAC 与混音能力，按实际输出尺寸核对是否能编码。
- 普通本地 Git 仓库可查看分支、第一父提交历史、暂存和工作树差异。不能切换分支或提交。MCP 仅支持 HTTP，项目服务须经用户确认。不启动系统 Shell、stdio 服务、桌面插件或外部 CLI。
- 构建机用 Python 3 准备固定摘要的 CPython WebAssembly 与许可证。安卓本机自检通过后，普通会话可使用 `run_python`，在“新开预览”中可打开“Python 终端”。交互输入按行提交，同一终端保留变量；独立工具调用不共享变量。解释器没有项目目录、宿主文件、网络或系统进程权限。远程入口不提供本机解释器。
- 单个文件经系统选择器导入，经系统「另存为」导出。共享存储中只有用户授权的文件夹可以直接读写。
