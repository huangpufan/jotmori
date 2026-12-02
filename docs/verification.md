# 验证记录

> 历史版本（`0.1.0`–`0.2.0-rc`）验证记录已归档至 [验证历史（冷读）](verification-history.md)。

## 0.2.0 架构拆分、缺陷清零、性能与特性演进验证（2026-12-02，代码提交 `7859132`）

本轮基于 `d889966 → 7859132` 完成全仓模块化重构、Wave 1 八线缺陷清零、Wave 2 性能与核心特性演进、以及 Wave 3 双端模糊/属性测试与混沌种子挖掘。最新生产安装包为 `artifacts/jotmori_0.2.0_x64-setup.exe`，**2,098,603 字节（2.10 MB，硬上限 ≤ 2.30 MB）**，SHA-256 为 `c13960542325cd4293e47350154b438fcae961948bf40ddac90e989f981fcd03`，包内 `payload/jotmori.exe` SHA-256 为 `7300c50c4f43cbcd3c73352aca3a9a52f4f35ac022a0ebc3dc3f2b393876b99f`；已通过 `sha256sum -c`、`7z t`、`7z x`、`llvm-readobj`（PE32+ AMD64 `IMAGE_SUBSYSTEM_WINDOWS_GUI`）与零 QA/`__test`/`test_driver` 残留校验。

| 门禁 | 执行环境与结果（代码 `7859132`） |
| --- | --- |
| `npm run typecheck:tests` | **0 错误**（全仓源码与全部测试文件严格通过 `tsc -p tsconfig.test.json --noEmit`）。 |
| `npm run check` (`build` + `check:bundle` + `check:drift` + `vitest run` + `cargo test -p notes-core --locked`) | 产物体积：JS **313,589 / 320,000 B**（gzip **100,640 / 105,000 B**），CSS **25,077 / 35,000 B**（gzip **5,973 / 10,000 B**）；`check:drift` 通过（`0.2.0`，`INV-07` 解析差异上限收紧至 **10/10**，基准覆盖 **18 份 spec**）；Vitest **23 文件 1,305/1,305** 通过（含 100,000 步状态机 fuzz、12,288 迭代编辑器属性 fuzz、192 例解析器 ReDoS/128 例清理器变异测试、19/19 前端↔Rust IPC 静态契约与 `windows_memory.js` 状态机、1 MiB Markdown 200 次编辑 P95 5.6–6.7 ms）；`notes-core` **79 passed / 0 failed / 2 ignored**（含 `w3_chaos_fuzzer.rs` 648 步 WAL 差分状态机、36 例损坏备份原子拒绝、56 样本 ZIP 往返、5,000 组窗口几何边界）。 |
| 原生 Windows `src-tauri` 单元测试（WSL2 执行 `.exe`） | `cargo xwin test -p jotmori --lib --target x86_64-pc-windows-msvc --no-run --locked` 实跑产物 **33/33 通过（0.04s）**，覆盖新增的 `windows_dwm` COLORREF 打包、剪贴板重试与 8 MiB 上限、快捷键按住防死锁、`paths` 逐字前缀校验、双语托盘与自启动路径加引号。 |
| `npm run benchmark:feishu` | **45/45 通过（`accepted: true`，0 失败、0 重试）**，回执 `artifacts/feishu-benchmark/run-teTeYp/receipt.json`；另以 `--explore 8` 跑过 11 个 D6 混沌种子（零逻辑缺陷）。 |
| `npm run benchmark:markdown` | **18 份 spec 268/268 通过（`accepted: true`，0 失败、0 跳过、0 重试、0 跟踪 PNG 变更）**，回执 `artifacts/markdown-benchmark/run-YnuCSJ/receipt.json`；CommonMark 0.31.2 + GFM 0.29 官方 HTML 精确一致由 647/680 提升至 **670/680**（退役 23 项差异，仅留 10 项锚定例外）；T4 最慢打开 **126.4 ms**（上限 500 ms）；另以 `--explore 4` 覆盖 7 个连续使用种子（发现并修复表格单元格 `Enter`/`Shift+Enter` 快捷键冲突）。 |
| 本机 Windows 11 桌面静默升级（`INV-01`） | 已确认本机未在收音后完成静默覆盖安装并重启（`PID 37276`，`%LOCALAPPDATA%\Jotmori\jotmori.exe` SHA-256 `7300c50c4f43cbcd3c73352aca3a9a52f4f35ac022a0ebc3dc3f2b393876b99f` 与包内一致），`verify.py` 核验升级前后独立数据库快照完全一致。 |

**尚未覆盖的环境边界**：本机宿主无 `rustfmt`/`clippy` 组件（留待 Windows CI 复核）；实体微软拼音候选窗、无 WebView2 引导安装、真实磁盘满与实机 Win11 深色 DWM 1px 边框视觉确认仍待对应 Windows 实机条件复验。
