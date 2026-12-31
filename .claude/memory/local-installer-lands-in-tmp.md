---
name: local-installer-lands-in-tmp
description: 本地打包测试的安装包收集到 .tmp/installer/；正式发布使用独立的本机登记目录
metadata:
  node_type: memory
  type: feedback
  modified: 2026-08-27
---

本地打包测试的产物放在 `.tmp/installer/`，由 `bun run tauri:build` 末尾的
`scripts/collect-installer.ts` 自动收集，不要留在 cargo 的 `target/` 中。

**为什么**：`target/` 下是构建中间产物，且路径有两种：带 `--target` 时位于
`target/<三元组>/release/bundle/nsis`，不带时位于 `target/release/bundle/nsis`。
交付物分散在两处，由其他人打包时无法找到。`.tmp/<用途>` 这一位置由 CLAUDE.md B6
规定，由 `scripts/temp-dir.test.ts` 在门禁中检查。

**用法**：`bun run tauri:build` 打包完成后自动收集；只需收集一次已有产物时单独运行
`bun run scripts/collect-installer.ts`。

**边界：本条只适用于本地测试包。** 正式发布按 `scripts/release/delivery/README.md` 执行版本检查、门禁、构建与验签。只分发已登记并复核的文件，不从日常测试目录提取安装包。
发布步骤见 `docs/releasing.md`。
