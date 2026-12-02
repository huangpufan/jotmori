# 验证记录 — 历史归档（冷读）

本文件归档 `0.1.0`–`0.2.0-rc` 期间的发行验证记录；最新 `0.2.0` 全量验证见 [验证记录](verification.md)。

## 0.2.0-rc 验证记录（2026-12-01）

生产候选安装包为 `artifacts/jotmori_0.2.0_x64-setup.exe`（**2,043,821 字节**，SHA-256 `87372402c8394eb7b0d0d9b2456ebd5b3d873b5c4a9ec501911413da7c5d1029`）。

- `cargo fmt` / `cargo clippy`、`cargo test --lib` **29/29**、`npm run check`（Vitest **981/981**、`notes-core` **41 passed / 2 ignored**）、真实 `v0.1.3` (`135ed19`) 二进制迁移与回滚读回、`npm run benchmark:markdown`（16 份 spec **223/223**，646/680 官方 HTML 一致）、独立红队审计与 Windows 11 实机性能验收（可见 33.93 MB / 隐藏 23.46 MB / 呼出 P95 69.70 ms / 首键 25/25）均已通过，详见 [Windows 11 实机验收](windows-acceptance.md)。

## 0.1.3 验证记录（2026-11-28 至 11-29）

生产安装包为 `artifacts/jotmori_0.1.3_x64-setup.exe`（1,885,339 字节，SHA-256 `a4596f42566eb5c2e5fae19697aa648d9705e3b452baf8d235bbf7ea77495d65`，[v0.1.3 发布附件与校验文件](https://github.com/huangpufan/jotmori/releases/tag/v0.1.3)）。

- `npm run check`（Vitest 811/811、`notes-core` 10 项）、`npm run benchmark:markdown`（12 份 spec 189/189，680/680 规范用例通过）。
- Windows 11 阶段三验收与双屏补验：**32/40 项完整通过**，W1b/W4 部分通过，6 项受环境限制未测；修复了空闲内存峰值（184.72 → 40.97 MB）与工具栏按钮拖窗吞点击问题。

## 0.1.0 历史记录（2026-09-09 至 09-10）

首个公开发布版本 `jotmori_0.1.0_x64-setup.exe`（1,847,165 字节，SHA-256 `b859bcbcaf57aa7d6910a70b5982328e99b0bc284fa5fbbc9b1cdce7a82c1734`），完成跨平台交叉构建、Windows 11 首次静默安装与基础输入/删除/搜索框聚焦验证，并确立 Jotmori · 随手记品牌与 `app.suishouji.desktop` 数据目录约定。
