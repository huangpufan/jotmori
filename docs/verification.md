# 验证记录

## 0.2.0 架构拆分、缺陷清零、性能与特性演进验证（2026-12-02，代码提交 `7859132`）

本轮基于 `d889966 → 7859132` 完成全仓模块化重构、Wave 1 八线缺陷清零、Wave 2 性能与核心特性演进、以及 Wave 3 双端模糊/属性测试与混沌种子挖掘。最新生产安装包为 `artifacts/jotmori_0.2.0_x64-setup.exe`，**2,098,603 字节（2.10 MB，硬上限 ≤ 2.30 MB）**，SHA-256 为 `c13960542325cd4293e47350154b438fcae961948bf40ddac90e989f981fcd03`，包内 `payload/jotmori.exe` SHA-256 为 `7300c50c4f43cbcd3c73352aca3a9a52f4f35ac022a0ebc3dc3f2b393876b99f`；已通过 `sha256sum -c`、`7z t`、`7z x`、`llvm-readobj`（PE32+ AMD64 `IMAGE_SUBSYSTEM_WINDOWS_GUI`）与零 QA/`__test`/`test_driver` 残留校验。

| 门禁 | 执行环境与结果（代码 `7859132`） |
| --- | --- |
| `npm run typecheck:tests` | **0 错误**（全仓源码与全部测试文件严格通过 `tsc -p tsconfig.test.json --noEmit`）。 |
| `npm run check` (`build` + `check:bundle` + `check:drift` + `vitest run` + `cargo test -p notes-core --locked`) | 产物体积：JS **313,589 / 320,000 B**（gzip **100,640 / 105,000 B**），CSS **25,077 / 35,000 B**（gzip **5,973 / 10,000 B**）；`check:drift` 通过（`0.2.0`，`INV-07` 解析差异上限收紧至 **10/10**，基准覆盖 **18 份 spec**）；Vitest **23 文件 1,305/1,305** 通过（含 100,000 步状态机 fuzz、12,288 迭代编辑器属性 fuzz、192 例解析器 ReDoS/128 例清理器变异测试、19/19 前端↔Rust IPC 静态契约与 `windows_memory.js` 状态机、1 MiB Markdown 200 次编辑 P95 5.6–6.7 ms）；`notes-core` **79 passed / 0 failed / 2 ignored**（含 `w3_chaos_fuzzer.rs` 648 步 WAL 差分状态机、36 例损坏备份原子拒绝、56 样本 ZIP 往返、5,000 组窗口几何边界）。 |
| 原生 Windows `src-tauri` 单元测试（WSL2 执行 `.exe`） | `cargo xwin test -p jotmori --lib --target x86_64-pc-windows-msvc --no-run --locked` 实跑产物 **33/33 通过（0.04s）**，覆盖新增的 `windows_dwm` COLORREF 打包、剪贴板重试与 8 MiB 上限、快捷键按住防死锁、`paths` 逐字前缀校验、双语托盘与自启动路径加引号。 |
| `npm run benchmark:feishu` | **45/45 通过（`accepted: true`，0 失败、0 重试）**，回执 `artifacts/feishu-benchmark/run-teTeYp/receipt.json`；另以 `--explore 8` 跑过 11 个 D6 混沌种子（零逻辑缺陷）。 |
| `npm run benchmark:markdown` | **18 份 spec 268/268 通过（`accepted: true`，0 失败、0 跳过、0 重试、0 跟踪 PNG 变更）**，回执 `artifacts/markdown-benchmark/run-YnuCSJ/receipt.json`；CommonMark 0.31.2 + GFM 0.29 官方 HTML 精确一致由 647/680 提升至 **670/680**（退役 23 项差异，仅留 10 项锚定例外）；T4 最慢打开 **126.4 ms**（上限 500 ms）；另以 `--explore 4` 覆盖 7 个连续使用种子（发现并修复表格单元格 `Enter`/`Shift+Enter` 快捷键冲突）。 |
| 本机 Windows 11 桌面静默升级（`INV-01`） | 交叉编译与离线核对批目录已完备就绪（含 `setup.exe`、`payload/jotmori.exe`、`verify.py`、`upgrade.ps1`）。因检测到用户日常生产进程 `PID 64080`（`C:\Users\59730\AppData\Local\Jotmori\jotmori.exe`，持有 10.5 MB `notes.db` 与 4.2 MB `notes.db-wal`）正在运行，按 `SSOT/process.md#本机桌面升级` 严禁强杀或盲注输入；待用户确认「已保存」并经托盘「退出」后执行静默升级与前后库一致性读回。 |

**尚未覆盖的环境边界**：本机宿主无 `rustfmt`/`clippy` 组件（留待 Windows CI 复核）；实体微软拼音候选窗、无 WebView2 引导安装、真实磁盘满与实机 Win11 深色 DWM 1px 边框视觉确认仍待对应 Windows 实机条件复验。

---

## 0.2.0-rc 验证记录（2026-12-01）

生产候选安装包为 `artifacts/jotmori_0.2.0_x64-setup.exe`，**2,043,821 字节（2.04 MB，硬上限 ≤ 2.30 MB）**，SHA-256 为 `87372402c8394eb7b0d0d9b2456ebd5b3d873b5c4a9ec501911413da7c5d1029`，已通过 `7z t`、`7z x`、PE32+ AMD64 与无 QA 标识符/快捷键污染核验。隔离 QA 二进制（`app.jotmori.qa.v020` / `Ctrl+Alt+Shift+F9`，SHA-256 `6c21e22344b4220720b1888a41084c4f6bd062503860ca3785525916f2072af8`）加载的 `dist/assets/*.js` 与 `*.css` 与生产包逐字节一致。源码包为 `artifacts/jotmori-0.2.0-source.zip`，其最终 SHA-256 记录于包外 `artifacts/jotmori-0.2.0-source.zip.sha256` 与 `artifacts/markdown-benchmark/0.2.0/release-latest.json`（避免将 ZIP 自身哈希写入包内文档导致自循环），包内另附逐文件 `source-files.sha256`。

| 门禁 | 执行环境与结果 |
| --- | --- |
| `cargo fmt --all -- --check` & `cargo clippy --workspace --all-targets --locked -- -D warnings` | 零格式差异、零编译告警通过。 |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib --locked` | **29/29** 通过（覆盖启动容错、退出防死锁、DWM 常量、受限外部链接、目录约束 IPC、唯一备份时间戳、剪贴板焦点恢复守卫、呼出阶段追踪与双语托盘）。 |
| `npm run check` (`tsc --noEmit && vite build && vitest run && cargo test -p notes-core --locked`) | TypeScript 与 Vite 生产构建通过（JS 227.36 KB / gzip 72.42 KB，CSS 19.76 KB / gzip 4.92 KB）；Vitest **12 文件 981/981** 通过（含 100,000 步确定性状态机 fuzz + 1 MiB Markdown 200 次编辑 P95 < 12 ms + 1,000 篇干净切换隐藏 0 RPC + 24 项红队回归）；`notes-core` **41 passed / 0 failed / 2 ignored**（2 项 ignored 为 `crash_writer_helper` 与 `w2f_crash_child` 子进程辅助入口，由 SIGKILL 恢复测试显式拉起；覆盖 SQLite 3.54.1 断言、WAL 读写分离、万篇检索 ≤ 50 ms P95 门禁、5/5 真实 OS `SIGKILL` 崩溃恢复、嵌入式 NUL 精确一致、热备份/ZIP/导入/完整性检查）。 |
| 真实 `v0.1.3` (`135ed19`) 二进制回滚实测 | 使用真实 `v0.1.3` (`rusqlite 0.38.0`) 创建 `schema v1` 数据库，由 `v0.2.0` (`SQLite 3.54.1`) 迁移至 `v2` 并生成 `notes.db.v1.bak`（36,864 B），再由真实 `v0.1.3` 二进制重开 `notes.db.v1.bak` 验证正文、历史版本与设置逐字节一致（已登记于 `release-latest.json`）。 |
| `npm run benchmark:markdown` | 16 份 Playwright spec 文件 **223/223** 通过（0 失败、0 跳过、0 重试），含 CommonMark 0.31.2 + GFM 0.29 全部 680 例（`official-html-check.json` 独立核验 646 官方精确一致 + 34 例 `parserDifferenceHTML` 精确锚定棘轮，0 新增差异）、W1 P0 回归、W2A 编辑器、v0.2.0 全特性端到端与 `300×320` 零横向溢出。 |
| 独立红队审计（Wave 3） | 独立只读 Codex `xhigh` 审阅全量 diff 定位 4 项 P0、9 项 P1、4 项 P2，全部按因果根因修复并沉淀至 `w3_redteam_fixes.rs` 与 `w3-redteam-fixes.test.ts` 回归门禁。 |
| 隔离 Windows 11 实机性能与验收 | 见 [Windows 11 实机验收](windows-acceptance.md)：可见空闲峰值 **33.93 MB / 0.0195% CPU**、隐藏空闲峰值 **23.46 MB / 0.0125% CPU**；1 KiB 呼出 P95 **69.70 ms**（中位 53.59 ms，最大 105.28 ms，N=100）；Markdown 阅读态零等待首键 **25/25**（0 丢字/0 重复/0 错位）；DWM 圆角 `hr=0/pref=2`；热备份、ZIP 导出、路径越界拦截、恶意 URL 拦截、找回删掉的句子、中英双语持久化、MOTW 探针全部实机通过；日常生产 `PID 53940` 与注册表 `Run\Jotmori` 回读确认零变更。 |

---

## 0.1.3 验证记录（2026-11-28 至 11-29）

生产安装包为 `artifacts/jotmori_0.1.3_x64-setup.exe`，1,885,339 字节，SHA256 为 `a4596f42566eb5c2e5fae19697aa648d9705e3b452baf8d235bbf7ea77495d65`。生产包已解包核验为未签名的 AMD64 程序。隔离版在 Windows 11 实际加载的 JS、CSS 与生产包内资源逐字节相符。源码包 `artifacts/jotmori-0.1.3-source.zip` 含代码、测试、锁文件、最新文档和包内逐文件清单 `source-files.sha256`。最终 ZIP 的 SHA256 记录在包外，以便独立校验。[v0.1.3 发布附件与校验文件](https://github.com/huangpufan/jotmori/releases/tag/v0.1.3)

浏览器与 Windows 原始回执保存在工作区的 `artifacts/markdown-benchmark/`，源码 ZIP 仅收录验证摘要、测试和公开样例截图等打包清单内的文件。

| 门禁 | 执行环境与结果 |
| --- | --- |
| `npm run check` | 11 月 29 日文档更新后在 WSL 复跑，TypeScript 检查、Vite 生产构建、Vitest 811/811、`notes-core` 10 项通过。Rust 另列 1 个 ignored 的子进程辅助入口，由崩溃恢复测试调用。 |
| Windows 桌面单测 | 阶段二在 Windows x64 执行 `src-tauri` 库单测 2/2，覆盖已有启动命令补入隐藏参数及区分手动/登录启动。PowerShell 构建脚本已补上打包前的桌面单测。 |
| `npm run benchmark:markdown` | 最终工作区源码的隔离副本执行全部 12 个 spec 文件，189/189 通过，0 失败、0 重试、0 跳过。含 `app.spec.ts` 的拖窗手势回归和 `markdown-spec-conformance.spec.ts`。 |
| CommonMark 0.31.2 与 GFM 0.29 扩展示例 | 从同次运行的 `results` 生成报告，按项目断言 652/652 + 28/28 = 680/680，0 failed、0 unresolved、0 missing。直接与官方解析语义 HTML 比较为 646/680 相同，34 个已登记差异。阅读视图另有 6 个分块 DOM 预期。[规范样例与断言说明](markdown-editor-audit.md) |

**从实机发现并修复的两处缺陷**

- 空闲时，主进程与 WebView2 后代的私有工作集峰值曾达可见 184.72 MB、隐藏 164.68 MB，均超过 150 MB 目标。加入 WebView2 空闲内存目标切换后，阶段三修复版复测分别为 40.97 MB 和 25.29 MB，平均整机 CPU 分别为 0.0224% 和 0.0032%。[修复版实测](windows-acceptance.md#性能)
- 从工具栏按钮拖窗时，Windows 可能接管释放事件，使旧手势的监听器吞掉下一次点击。`src/app.ts` 在新手势按下时清理旧监听器，点击抑制只作用于本次拖动。浏览器回归覆盖缺失 `pointerup` 的路径，修复版实机也观察到拖过图钉后第一次点击即切换置顶。[Windows 交互验收](windows-acceptance.md)

**11 月 28 日 Windows 11 阶段三验收**共 40 项，31 项通过、9 项未执行。31 项含 27 项功能、资源与桌面行为核验、1 项生产包体积检查及 3 项性能门禁。除上述工作集和 CPU 外，100 次从隐藏呼出到正文实际收到字符的 P95 为 107.43 ms（目标 ≤ 200 ms）。实测包括已有运行时的隔离 NSIS 安装和卸载、托盘/快捷键/单实例、保存与故障恢复，以及 WebView2 空行编辑 18/18。[通过项与性能表](windows-acceptance.md)

**11 月 29 日生产卸载与升级。** W1d 通过。正常退出旧生产构建后运行卸载程序，程序文件、卸载注册项和开始菜单项均已移除，SQLite 主文件、WAL 和 SHM 逐字节保留。随后用本地生产包的图形向导安装，从开始菜单单独启动 AMD64 进程。主程序哈希与安装包内一致，已保存状态可见。启动后便签、删除状态和版本历史的逻辑摘要与升级前一致。W1b 的本地向导与启动通过，安装文件没有 MOTW，下载来源下的 SmartScreen 提示待验。

**11 月 29 日双屏补验。** W4 在 150% 主屏和位于左侧的 175% 副屏间往返移动时，窗口 DPI 与 WebView2 缩放均随屏切换。副屏退出重开恢复到 `(-2200, 100)`。在已关闭的隔离数据库中写入 `(-12000, -9000)` 后重开，窗口回落到主屏工作区 `(0, 0)`，正文可输入，关闭按钮可用。物理热拔触发的 `WM_DISPLAYCHANGE` 未重演。

两轮合计 **32/40 项完整通过，W1b、W4 部分通过，其余 6 项受阻，0 项观察到失败**。E1 的微软拼音已注册但当前账户未启用，进程级激活返回 `0x80004005`。E5b 无独立测试卷，非提权 `diskpart` 返回 740。W3e 缺 125% 实屏。W2a 无缺少 WebView2 的隔离 VM/Sandbox。W2c 不能断开宿主网络。S7c 不能注销在用的交互会话 3。[逐项条件与已覆盖场景](windows-acceptance.md#尚未实测的场景)

---

## 0.1.0 历史记录（2026-09-09 至 09-10）

记录日期：2026-09-09；Jotmori 发布准备更新于 2026-09-10。任务依据：用户给出的“随手记：轻量 Windows 桌面便签”实现方案。

## 已交付的可检查产物

- 源码、npm/Cargo 锁文件、Windows PowerShell 构建脚本、Linux 交叉构建脚本、Windows CI 配置、使用说明。
- Windows x64 NSIS 安装包：`artifacts/jotmori_0.1.0_x64-setup.exe`，**1,847,165 字节（1.85 MB）**，低于 20 MB 目标。
- SHA256：`b859bcbcaf57aa7d6910a70b5982328e99b0bc284fa5fbbc9b1cdce7a82c1734`，旁附 `.sha256` 文件。
- 安装包是未签名的 Linux 交叉构建产物。已通过 WSL 访问宿主 Windows 11，完成当前用户安装并运行，详见下方原生验证。

## 环境与检查

Ubuntu 24.04.4 x64；Node 24.15.0、npm 12.0.2、Rust/Cargo 1.95.0、TypeScript 5.9.3、Vite 7.3.6；Tauri Rust 2.11.5 / CLI 2.11.4 / JS API 2.11.1；cargo-xwin 0.23.1、LLVM/Clang 18、NSIS 3.09-4；浏览器 Playwright 1.63.0 / Chromium 153.0.8010.12。全部应用依赖锁定在本仓库锁文件。

| 实际操作 | 观察表面与结果 | 不能据此声称 |
| --- | --- | --- |
| `npm run build` | TypeScript 检查、生产资源输出成功，JS 约 26.22 KB / CSS 8.86 KB（未 gzip） | Windows WebView2 的真实运行 |
| `npm test` | 7 个编辑逻辑检查通过：撤销合并/选区、中文组合分组、按便签分离、每次提交、最新确认、旧失败不覆盖新成功、定时快照与失败阻止边界动作 | 真实输入法候选窗口行为 |
| `cargo test -p notes-core --locked` | 9 个数据/几何检查通过：实际 SQLite 文件保存及重开、乱序/冲突修订、写失败与重试、200 版本保留、事务恢复、回收站、并发队列、异常进程终止、删除最后一篇的失败回滚。一个 helper 标记 ignored，由异常终止测试作为子进程明确调用 | 显示器热插拔或磁盘硬件故障已实测 |
| `npm run test:ui` | 8 组 Chromium 界面流程通过，数据来自真实 Rust/SQLite：输入/中文剪贴板粘贴、撤销重做、切换、隐藏事件后继续编辑、退出事件/数据线程重启后恢复正文选区、删除恢复、版本预览恢复、真实 SQLite 故障反馈/重试、快速输入、浅深色/跟随系统、键盘与 300×320 窗口、退出请求在切换中排队 | 原生托盘、全局快捷键注册、Windows 焦点与真实 IME |
| `cargo fmt --all -- --check`、Rust clippy（数据模块与 Windows 目标，警告视为错误） | 格式和静态检查通过 | 运行结果或性能 |
| `scripts/build-windows-cross.sh` | 从源码生成 Windows x64 GUI 可执行文件和 NSIS 安装包，字节数及 SHA256 已记录 | 安装、卸载、SmartScreen、WebView2 引导安装已通过 |
| 7-Zip 列出并解包安装包；LLVM 读取 PE 头和导入项 | 包含 AMD64 / Windows GUI 主程序；未夹带完整浏览器运行时或测试数据驱动 | 可在 Windows 正常启动 |
| agent-browser 手动打开便签和历史，选择版本后截图；查看浅/深/设置/最小尺寸截图 | 主编辑区、状态栏、按需面板可见，文字与版本预览一致；截图见 artifacts | Windows 字体、DPI 和原生边框的最终效果 |

浏览器连接层只模拟窗口、托盘、快捷键事件。故障注入通过测试驱动在 SQLite 建立失败触发器，测试的是实际数据库写入失败传播，不是直接伪造前端失败文案。中文组合输入检查是浏览器事件序列；中文剪贴板粘贴使用真实浏览器剪贴板。

## 检查中发现并修正的问题

- 操作进行中触发退出原先被忽略：现在排队执行，退出优先；增加受控延迟下的界面检查。
- 删除最后一篇原先跨两个事务：现在删除、建立新空白页、设置活动便签共同提交；注入新页创建失败后原便签保持可用。
- Linux 交叉打包宿主依赖不完整、Tauri 清除 NSISDIR 导致默认 stub 路径错误：真实宿主依赖解包及本地 makensis 入口纳入脚本，重新运行同一构建流程生成安装包。

初次交付（搜索框修复前）的包内主程序 SHA256 为 `28939a9748422246704ef6e5a3fe6f10d941302d7389db73bca804063dc4d31e`。它与构建目录主程序仅有 Tauri 的三个字节包类型标记差异（`NSS` / `UNK`）；在内存中归一化这个标记后逐字节相同，未修改交付文件。7-Zip 完整性检查通过，生产资源未包含测试桥接或故障注入入口。

## Windows 原生安装与视觉检查（用户要求安装后补充）

下文 `artifacts/windows-*.png` 是仅保留在本机的原生验证证据，可能含真实便签，不随公开仓库或源码压缩包发布。公开截图只使用测试数据。

宿主系统为 Windows 11 家庭版 Build 26200，交互会话 1。此前将 WSL 构建环境当作无法访问 Windows 的环境，遗漏了 PowerShell 互操作入口；本轮实际确认后直接安装。

- 安装前未发现既有随手记安装、运行进程或应用数据库。运行交付的 NSIS 安装包 `/S`，退出码 0。
- 已安装到 `%LOCALAPPDATA%\随手记\suishouji.exe`，主程序 4,485,120 字节；启动后进程响应正常，原生窗口可见。
- 实际查看 Windows 窗口截图：浅色工具栏、中文占位文字、正文和“已保存”状态显示正常。客户区截图为 660 × 840 物理像素。证据：`artifacts/windows-native-input.png`。
- 通过 Windows 键盘输入临时中文验证文字；实际截图显示正文、首行标题、23 字计数及“已保存”。这证明原生输入与保存反馈，不等于真实拼音候选窗口检查或重启持久化检查。
- 后续窗口出现非自动化产生的新增便签和正文变化，推测用户已开始操作。为避免干扰，停止自动输入及退出尝试，保留运行中的应用与全部数据。未完成本次原生退出重启检查。
- 从 WSL 直接只读打开运行中的 Windows SQLite 数据库出现 `disk I/O error`；这是跨系统检查路径的失败，不能用于判定应用保存失败或成功。后续持久化验证应通过应用正常退出重开，或在 Windows 侧一致性读取，不能直接跨 WSL 读取正在使用的 WAL 数据库。

## 搜索框顶部聚焦线修复与原生验证

用户报告“我的便签”搜索框聚焦时缺少顶部蓝线。根因是 `.search:focus-within` 使用正向 `outline-offset: 1px`，外扩线条超出紧贴搜索框顶部的滚动容器，被 `#panel-body` 的 `overflow: auto` 裁掉。将偏移改为 `-2px`，聚焦线绘制在搜索框内部；不依赖面板额外留白，回收站复用搜索框也采用同样规则。

- 重新运行 `scripts/build-windows-cross.sh`：TypeScript 检查、Vite 构建、Windows Rust 编译和 NSIS 打包成功；上方安装包大小及 SHA256 已更新。
- 经应用菜单正常退出，Windows 当前用户覆盖安装返回 0，再启动更新后的程序。
- 在真实 Windows 应用打开“我的便签”并聚焦搜索框，查看 `artifacts/windows-search-fixed.png`：四条蓝线均完整可见，顶部及圆角没有裁切；更新前的三篇便签仍在列表中，中文预览一致。
- 应用保持运行，留在搜索面板供用户检查。此修复只修改一条 CSS 规则，没有为样式变更新增逻辑单元测试。
- 更新前停止应用后保留了本地临时数据备份（数据库及 WAL）；在 Linux 本地副本读取确认 3 篇便签。备份不纳入源码交付包。

## 我的便签列表删除入口

按此前列表操作上下文，将“历史便签”解释为“我的便签”里的旧便签，新增每篇右侧的垃圾桶按钮。与现有“删除这篇便签”一致，移入回收站并可恢复；没有增加历史快照的永久删除。

- 列表删除保留搜索条件。删除其他便签不切换当前正文；删除当前便签选择剩余便签，删除最后一篇则原子创建空白便签。
- Rust 删除事务优先保留仍存在的 active_id，避免删除其他条目时意外改变下次启动恢复的便签。
- `npm run build`、`cargo test -p notes-core --locked`（10 项通过）、`cargo clippy -p notes-core --all-targets --locked -- -D warnings`、`npm run test:ui`（9 组通过）。新增检查覆盖删除非当前便签后重启保持活动便签、回收站恢复、筛选时删除、最后一篇删除。浏览器桥接仍使用真实 Rust/SQLite。
- 重新构建 Windows 安装包，正常退出并覆盖安装返回 0，启动更新后的实际应用。
- 原生窗口创建“删除功能验证-临时”，打开列表并点击其专属删除按钮，条目消失且显示移入回收站提示；仅删除本次创建的临时条目。Windows 截图 `artifacts/windows-list-delete.png` 已实际查看，窄窗口下右侧删除按钮与搜索框显示正常。
- 应用保持运行。临时验证便签留在回收站，原有便签保留；Windows 原生恢复按钮流程未在这次重复验证，浏览器恢复流程已通过。

## Jotmori 公开发布验证（2026-09-10）

应用品牌改为 Jotmori · 随手记，Windows 产品名称和进程为 Jotmori / jotmori.exe；沿用 `app.suishouji.desktop` 标识及数据目录。源码使用 MIT License，发布平台范围及预览版边界见 README。

- 改名后 `npm run check` 通过：生产前端构建、7 项编辑逻辑检查、10 项数据检查；`npm run test:ui` 9 组通过。
- 交叉构建得到 `jotmori_0.1.0_x64-setup.exe`，当前大小与 SHA256 见本页开头。
- Windows 上先正常退出旧版，再安装 Jotmori，安装程序返回 0。实际启动 `%LOCALAPPDATA%\Jotmori\jotmori.exe`，窗口可见且设置面板正常显示；数据路径沿用原目录。
- 原生截图 `artifacts/windows-jotmori-settings.png` 留在本机；公开材料只纳入 5 张使用合成测试文字的截图。源码打包采用明确允许列表，排除原生截图、数据库、本机工具、构建目录和日志；MIT LICENSE 随包提供。

## 0.1.0 当时尚未确认

Windows 11 的卸载、WebView2 缺失时引导安装、真实输入法组合及异常终止情况下的原生持久化、原生快捷键占用和保留、单实例、真实托盘/置顶、真实拼音组合输入、125%/150% 缩放、多显示器热插拔均未实机验证。空闲私有工作集、呼出至可输入 P95、平均 CPU 没有测量值。Windows CI 与附带的 PowerShell 验收辅助脚本也未在本次环境运行。

因此当前结果是**实现与 Linux 可执行检查、Windows 安装包构建、Windows 原生安装启动和浅色视觉检查已提供；整体 Windows 11 验收尚未完成**。下一步按 [Windows 验收步骤](windows-acceptance.md) 在记录配置的机器上运行该安装包，补充原始结果后再判断是否达到全部目标。
