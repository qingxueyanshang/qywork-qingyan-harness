# 安卓发行附件

`.github/workflows/release-android.yml` 的 `workflow_call` 和 `workflow_dispatch` 均要求传入本机登记的 `build` 字符串，仅在本仓库 `master` 构建。统一调度通过 `jobs.<job_id>.uses: ./.github/workflows/release-android.yml` 与桌面任务并行执行，同一次运行共用提交 SHA，不重新解析分支。版本取该提交根目录的 `VERSION`，更新说明取 `.github/release-notes/v<version>.md`。工作流只读仓库，不创建、修改或发布 GitHub Release。

## 发行环境

在 GitHub 创建 `android-release` Environment，将部署分支限制为 `master`，不要允许标签。为该环境配置以下条目，不能将密钥库或属性文件放入仓库。

| 类型 | 名称 | 内容 |
|---|---|---|
| Variable | `QYWORK_WEB_PUBLIC_KEY` | 登记的 P-256 界面验签公钥。 |
| Variable | `QYWORK_ANDROID_CERT_SHA256` | 独立登记的正式签名证书 SHA-256，64 位十六进制，不含冒号。不是公钥或密钥库文件的摘要。 |
| Secret | `QYWORK_ANDROID_KEYSTORE_BASE64` | 正式 PKCS#12 密钥库文件的 Base64 编码。 |
| Secret | `QYWORK_ANDROID_STORE_PASSWORD` | 密钥库密码。 |
| Secret | `QYWORK_ANDROID_KEY_ALIAS` | 正式签名条目的别名。 |
| Secret | `QYWORK_ANDROID_KEY_PASSWORD` | 私钥密码。与密钥库密码相同时仍须填写。 |

工作流使用 Windows x64、JDK 21、根 `package.json` 指定的 Bun 和仓库共用的构建环境。Gradle、Android SDK 36、Build Tools 36.0.0 与安卓运行时由 `toolchain.ts` 准备。签名步骤在运行器临时目录中解码密钥库，核对证书后生成 Gradle 属性文件，构建结束即移除。缺少配置时任务失败，不使用联调签名。

## 生成与复验

从仓库根目录执行。发行构建要求 `QYWORK_ANDROID_SIGNING` 指向仓库外的正式签名属性文件，其中须有 `storeFile`、`storePassword`、`keyAlias`、`keyPassword`。三条命令均要求预设 `QYWORK_BUILD_NUMBER`、`QYWORK_WEB_PUBLIC_KEY` 和 `QYWORK_ANDROID_CERT_SHA256`，**不得从待验 APK 自动取得期望值**。

```sh
bun run apps/android/scripts/build.ts --distribution
bun run apps/android/scripts/release.ts create generated/android .tmp/android-release
bun run apps/android/scripts/release.ts verify .tmp/android-release
```

`create` 的目标目录必须不存在。`create` 和 `verify` 不需要私钥，只读取现有 APK、版本、说明与预设指纹。单独复验需 JDK 21 和 Android SDK Build Tools 36.0.0；脚本使用 `JAVA_HOME`、`ANDROID_HOME` 或仓库内已安装的工具链，不下载依赖，不启动设备。脚本回归测试为 `bun run test apps/android/scripts/release.test.ts`，不依赖设备或正式密钥。

## 按通道构建

通过[本机构建入口](../../../scripts/release/delivery/README.md)准备分通道安装包。`build.ts --distribution`、`release.ts create` 和 `release.ts verify` 沿用上述目录与命令。未指定更新通道时生成 GitHub 发行清单。所有发行方式都须使用已登记的安装序号，不能从 `VERSION` 换算。

- `QYWORK_BUILD_NUMBER` 使用[登记入口](../../../scripts/release/delivery/README.md#安装序号)分配的版本前缀加两位批次，范围为 1 至 2100000000，直接写入 `versionCode`。`versionName` 仍取根 `VERSION`。`QYWORK_UPDATE_CHANNEL` 为 `preview` 或 `stable`，不由包名决定。
- `QYWORK_WEB_PUBLIC_KEY` 是 P-256 验签公钥（DER SPKI 的标准 Base64）。APK 复验同时检查通道和公钥。只有内测构建需要 `QYWORK_PREVIEW_TOKEN`，该读取凭据可从内测包中取得，内测包不能公开分发。
- 生成与复验清单另需 `QYWORK_UPDATE_KIND`（`patch` 或 `release`）、`QYWORK_UPDATE_NOTES` 和 `QYWORK_UPDATE_COMMIT`（40 位小写十六进制）。`android-latest.json` 写入 `kind`、`channel`、`build`、`commit`，`versionCode` 等于 `build`。安装包地址为 `https://qywork.io/download/updates/<通道>/android/<构建号>/<APK 文件名>`。由统一入口转换为投放目录中的 `latest.json`。

## GitHub 交接

上级发布任务须依赖安卓任务成功，从同一次运行按名称下载 `android-release`，不跨运行查找。解压到空目录，核对同一提交的 `VERSION` 和正式证书指纹，执行 `release.ts verify <目录>`。仅由统一发布流程将以下四个根目录文件附到同一 `v<version>`：

- `qywork-<version>-android-arm64-v8a.apk`
- `qywork-<version>-android-x86_64.apk`
- `android-latest.json`：`version`、`versionCode`、`notes`、`packages`。两个架构均含 `url`、`sha256`、`bytes`。地址为该仓库对应版本的 GitHub Release 直链。
- `SHA256SUMS-android.txt`：两份 APK 与原始 JSON 的 SHA-256。镜像端校验后单独将清单内的下载地址转换为 `https://qywork.io/download/v<version>/<apk文件名>`。
