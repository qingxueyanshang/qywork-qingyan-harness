---
name: usage-zero-shows-zero
description: 接口回报的用量为 0 时界面显示 0，不改为 N/A；null 才是 N/A。提出用量显示的改动前先核对这条既定口径
metadata:
  type: project
---

用量的显示口径：`null = N/A、0 = 真实 0、数字 = 真实值`。接口明确回报 0（包括全零的整次回报、缺少的缓存字段）时显示 0，不改写为未回报。

依据：`docs/plans/archive/2026-08-28-内部注记重复确认根治.md` 的验证项；3074f7ba（11-16）「回报 0 不判定」；029bca3f、699c227b（11-17）缓存字段缺失时记为 0、不再显示 N/A；`apps/web/src/lib/step-view.ts` 的 `hitRate` 注释。

**Why:** 2026-11-28 的方案第一稿把全零用量改记为未回报（显示 N/A），用户否决：这是退回已经做过的优化。

**How to apply:** 用量与金额的显示改动先查本条与 git 历史。金额列另有「0 表示金额不明」的约定（`catalog.ts` 的 `computeCost`，用于没有单价的型号），两条约定在全零的行上冲突；按 token 的口径处理。相关：[[hit-rate-shows-latest-call]]。
