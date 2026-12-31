# 安卓本地发行

从已提交的源码生成两份 APK，统一登记安装序号并在本机验签。内测与正式渠道分开，安装包、应用内更新和官网归档均不依赖远程构建。

## 构建入口

使用 Windows x64、JDK 21、根 `package.json` 指定的 Bun 和 Android SDK 36、Build Tools 36.0.0。构建机保留本地依赖缓存。按[本机登记规则](../../../scripts/release/delivery/README.md)先核对发布范围、版本和门禁，从以下命令选择一条：

```sh
bun run release:local patch preview android --notes "$NOTES"
bun run release:local patch stable android --notes "$NOTES"
bun run release:local release stable android
```

- 正式发行使用根 `VERSION` 与已提交的 `.github/release-notes/v<版本>.md`。同版本补丁不修改产品版本。安装序号由登记入口分配，写入 `versionCode`；两个架构共用同一号码。
- 配置仓库外的 `QYWORK_ANDROID_SIGNING` 正式属性文件（`storeFile`、`storePassword`、`keyAlias`、`keyPassword`），或指定 `QYWORK_ANDROID_SIGN_SCRIPT` 由受控本机脚本完成签名构建。密钥、密码不写入命令行或仓库。
- 独立配置 `QYWORK_ANDROID_CERT_SHA256`（正式证书 SHA-256，64 位十六进制，不含冒号）和 `QYWORK_WEB_PUBLIC_KEY`（P-256 公钥，DER SPKI 的标准 Base64）。不得从待验 APK 取得预期指纹。只有内测包需要 `QYWORK_PREVIEW_TOKEN`；内测包不能公开分发。

## 复核与交付

登记入口设置 `QYWORK_BUILD_NUMBER`、`QYWORK_UPDATE_CHANNEL`、`QYWORK_UPDATE_KIND`、`QYWORK_UPDATE_COMMIT` 和 `QYWORK_UPDATE_NOTES`。安装包生成后，由 `release.ts create` 与 `release.ts verify` 分别检查 APK 签名、包名、渠道、版本、架构与公钥。独立复验需要相同的登记参数和工具链，不需要签名私钥。

登记的 `latest.json` 同时包含 `arm64-v8a` 和 `x86_64` 的地址、字节数和 SHA-256。地址为 `https://qywork.io/download/updates/<通道>/android/<构建号>/<APK 文件名>`。两份 APK 必须一并交付。完整正式版另生成官网版本目录、原有客户端清单和 `SHA256SUMS-android.txt`；同号补丁不覆盖官网的原始安装包。

`bun run release:local verify <记录号>` 只检查本机产物。获准分发后执行 `bun run release:local confirm <记录号>` 核对线上清单与两份 APK。应用内下载后仍由 Android 系统确认安装。
