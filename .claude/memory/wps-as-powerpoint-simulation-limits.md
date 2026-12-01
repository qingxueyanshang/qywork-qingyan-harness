---
name: wps-as-powerpoint-simulation-limits
description: 在本机把 PowerPoint.Application 指向 WPS 的模拟无法复现用户「找不到成员」的失败：0.3.38 的代码在模拟中同样成功；用户的定制版 WPS 另有差异
metadata:
  type: project
---

2026-12-01 一位用户的运营商定制版 WPS 注册为 `PowerPoint.Application` 的服务程序，0.3.38 中 PPT 的渲染与可编辑重建失败
（读取 `Application.HWND` 报「找不到成员」，「无法确定它所在的进程」）。0.3.39 改为按服务程序判定产品（`com.py` 的 `app_for_choice`）。

本机的模拟（当前用户注册表中 `Software\Classes\PowerPoint.Application\CLSID` 指向 KWPP 的 CLSID，服务程序为
`D:\WPS Office\...\wps.exe`）**不是原始失败的复现**：0.3.38 读取 HWND 失败后按「唯一新进程」识别成功，打开与导出都正常。
同一用户直接经 WPS 的接口执行时也报告无法识别进程，说明定制版的程序名或进程结构与标准版不同，本机无法得知。

**Why:** 用这个模拟作为修改前后的对照，会把「修改后通过」误当作已验证修复。
**How to apply:** 回答「该问题是否已解决」时写明只验证了新路径在标准 WPS 上可用；需要确认时，取得用户机器上
`PowerPoint.Application` 与 `KWPP.Application` 的服务程序路径，或 0.3.39 的报错原文（其中写明服务程序路径）。
模拟脚本：`.tmp/scratch/wps-probe/probe.py`、`.tmp/scratch/ppt-hijack/`；结束后删除 HKCU 中的键。
