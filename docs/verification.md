# 验证记录

> 历史版本及早期批次（`0.1.0`–`0.2.0` `7859132`）验证记录已归档至 [验证历史（冷读）](verification-history.md)。

## 0.2.0 深度加固、视觉工艺、规范收敛与开源发布验证（2026-12-07）

本轮完成全栈可靠性加固（桌面 IPC 强制修订与回收站令牌校验、防时钟跳变备份轮转、恢复可写性探针、剪贴板手势序列绑定、线性时间 PikeVM 正则引擎、面板控件作用域隔离与 `<dialog>` 选区所有权解耦）、编辑器与视觉工艺打磨（CommonMark `#174`/`#175` 退役至 672/680、行内算式求值、表格列对齐、`F1` 快捷键面板、208 组 WCAG AA 对比度校验与 5 张展示截图更新）、以及开源发布基础设施（双语 README、`CONTRIBUTING.md`、`SECURITY.md`、Scoop/Winget 打包与 TypeScript `TypeChecker` 校验密排多语言构建）。

最新生产安装包为 `artifacts/jotmori_0.2.0_x64-setup.exe`，**2,118,156 字节（2.12 MB，硬上限 ≤ 2.30 MB）**，SHA-256 为 `422293b1d454c259cebd75d4698994288b62e4b7ea164e987c04f07ebba2a2fa`，包内 `payload/jotmori.exe`（5,086,720 字节）SHA-256 为 `b3a46328bf1815f33ab670f797e97adbd3bb1aaa2721d348152bd7dd6b7668d4`；已通过 `sha256sum -c`、`7z t`、`7z x`、`llvm-readobj`（PE32+ AMD64 `IMAGE_SUBSYSTEM_WINDOWS_GUI`）与零 QA/`__test`/`test_driver` 残留校验。

| 门禁 | 执行环境与结果（2026-12-07 终版） |
| --- | --- |
| Rust 格式与静态分析 | `cargo +1.99.1 fmt --all -- --check` 与 `cargo +1.99.1 clippy -p notes-core --all-targets -- -D warnings` 均 **0 错误、0 告警**。 |
| `npm run check` + `npm run typecheck:tests` | 产物体积：JS **310,075 / 320,000 B**（gzip **104,905 / 105,000 B**，完整保留 Marked、`@tauri-apps/api`、DOMPurify 与 `regenerator-runtime` 许可声明），CSS **27,632 / 35,000 B**（gzip **6,449 / 10,000 B**）；`check:drift` 通过（`0.2.0`，`INV-07` 解析差异上限收紧至 **8/8**，覆盖 **18 份 spec**）；Vitest **27 文件 1,450/1,450** 通过（含 PikeVM 差分预言机、208 组 WCAG AA 对比度校验、AST 级前端↔Rust IPC 契约、壳层与编辑加固回归、1 MiB Markdown 编辑 P95 6.2 ms）；`notes-core` **86 passed / 0 failed / 2 ignored**；`typecheck:tests` **0 错误**。 |
| 原生 Windows `src-tauri` 单元测试（WSL2 执行 `.exe`） | `cargo xwin test -p jotmori --lib --target x86_64-pc-windows-msvc --no-run --locked` 实跑产物 **36/36 通过（0.02s）**，覆盖新增桌面 IPC 修订/回收站令牌校验、`GetClipboardSequenceNumber()` 手势绑定与 8 KiB 启动诊断上限。 |
| `npm run benchmark:feishu` | **45/45 通过（`accepted: true`，0 失败、0 重试）**，回执 `artifacts/feishu-benchmark/run-3ksTfm/receipt.json`。 |
| `npm run benchmark:markdown` | **18 份 spec 271/271 通过（`accepted: true`，0 失败、0 跳过、0 重试）**，回执 `artifacts/markdown-benchmark/run-LDkNVX/receipt.json`；CommonMark 0.31.2 + GFM 0.29 官方 HTML 精确一致提升至 **672/680**（仅留 8 项锚定例外）；T4 最慢打开 **140.3 ms**（上限 500 ms）。 |
| 生产 `dist/` 真实 Chromium 冒烟 | 实测托管 `dist/`，验证简中/英文设置无 `undefined`、F1 快捷键面板、真实 `<dialog>` 异步 `close` 下「更多 → 命令面板 → 复制 Markdown」精确复制 `First`、PikeVM `(a+)+$` 10.4 ms 无卡死、0 控制台/页面报错。 |
| 独立对抗审阅（Codex `gpt-6.2-astra`） | 历经 E1–E4 四轮只读独立对抗审阅与 JSDOM 复现，终审结论 **`VERDICT — APPROVE`**（0 个 P1 阻塞）。 |
| 本机 Windows 11 桌面静默升级（`INV-01`） | 确认麦克风 `MIC_IDLE` 后先停旧进程再取离线快照，执行静默 `/S` 覆盖安装，核对 `%LOCALAPPDATA%\Jotmori\jotmori.exe` SHA-256 与包内 `b3a46328bf1815f33ab670f797e97adbd3bb1aaa2721d348152bd7dd6b7668d4` 完全一致，启动唯一实例（PID `8480`，私有内存 6.35 MB），`verify.py` 校验升级前后独立快照一致（`notes=11, versions=418, schema_version=2`）。 |

**尚未覆盖的环境边界与延后低频项**：实体微软拼音候选窗、无 WebView2 引导安装、真实磁盘满与实机 Win11 深色 DWM 1px 边框视觉确认仍待对应 Windows 实机条件复验；另有 2 项低概率 P2 边界延后（冲突另存回执丢失后的跨重启去重需新增 IPC/schema 字段；命令面板触发剪贴板速记路径在保存冲刷前绑定剪贴板序列号，快捷键与托盘路径已完成绑定）。
