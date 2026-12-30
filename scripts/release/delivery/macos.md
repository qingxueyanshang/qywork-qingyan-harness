# macOS 登记构建与审核

`.github/workflows/release-macos.yml` 的 `workflow_call` 和手动默认 `operation=github-release` 用于 GitHub 发行草稿，`build` 必须填写本机为该提交预留的 macOS 构建号。以下两种独立构建只生成加密审核制品，不写入 GitHub Release、官网或更新目录：

- `operation=patch`：产品版本与当前提交包含的最高正式版本标签相同，递增本机登记的构建号。
- `operation=release`：产品版本高于该标签，使用本机分配的新构建号。

## 构建前配置

- 沿用正式构建的 `QYWORK_UPDATER_PUBLIC_KEY`、Tauri 签名密钥及 Apple 签名配置。仓库变量 `QYWORK_WEB_PUBLIC_KEY` 使用本机登记的界面验签公钥（P-256，Base64 编码的 DER SPKI）。不要上传界面签名私钥。
- 在 GitHub 创建 `macos-delivery` Environment，部署规则只允许主仓库的 `master` 分支，不允许标签，按需设置审核人。仅在该环境保存 `QYWORK_PREVIEW_TOKEN`（内测读取凭据）和 `QYWORK_MACOS_ARTIFACT_PASSWORD`（独立的随机审核口令），两者各为 64 位小写十六进制，不得相同。不要设置同名仓库或组织机密。只有内测构建使用读取凭据；口令由审核人另行安全保管。
- 公开仓库的登录读者可以下载 Actions 制品。包含内测读取凭据的应用只允许交付获准的测试人员。不得在工作流输入、说明或日志中填写任何凭据。

## 登记与构建

在本机核对干净提交和根 `VERSION`。按[本机登记规则](README.md)选择操作和渠道，只执行对应的一条登记命令，例如：

```bash
bun run release:local patch preview macos --notes "$NOTES"
bun run release:local release stable macos --notes "$NOTES"
```

记录登记编号、构建号和提交。GitHub Actions 选择 **macOS Release → Run workflow**，选定 `master`，填写 `operation`（登记的 `patch` 或 `release`）、`build`（登记的构建号）、`channel`（`preview` 或 `stable`）、`notes`（复制 `bun run release:local history` 中本条记录的完整说明，保留自动生成的补丁标题与换行）。核对本次运行的完整提交与登记一致。`build` 写入原生构建号和 `CFBundleVersion`，不改 `CFBundleShortVersionString`。失败的构建号不再使用。

## 审核和接收

须待同次运行的 Intel 与 Apple 芯片门禁、通用包打包和两项启动验证全部成功。按所选操作下载 `macos-patch` 或 `macos-release` 制品，将其中的 `macos-delivery.tar.gpg` 存放在仓库外的受控空目录中。下列命令在仓库根执行，`REVIEW` 指向该目录，`ID` 是本机登记编号而非构建号。通过 GnuPG 提示输入口令，解密成功后再解包。

```bash
gpg --output "$REVIEW/delivery.tar" --decrypt "$REVIEW/macos-delivery.tar.gpg" &&
  tar -xf "$REVIEW/delivery.tar" -C "$REVIEW"
```

`update/` 中只能有 `latest.json` 和 `QyWork_universal.app.tar.gz`。复核清单中的操作、产品版本、构建号、渠道、提交、说明及文件摘要。两种 `darwin` 目标都指向这一份通用更新包。`review/` 单独保存 DMG、更新包签名及 DMG 校验和，不进入更新目录。校验和文件名含 `-unsigned` 时，应用只有临时签名，未经 Apple 公证。核对后只接收 `update/`：

```bash
bun run release:local receive "$ID" "$REVIEW/update"
bun run release:local verify "$ID"
```

本机接收和核验不代表已分发。分发须另行审核和授权，不得将内测构建改作正式构建。
