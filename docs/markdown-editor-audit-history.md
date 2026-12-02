# Markdown 编辑状态检查 — 历史记录（冷读）

本文件归档 `0.1.0`–`0.1.3` 期间的 Markdown 编辑基准与实机复验记录；当前活跃状态机、边界与 `v0.2.0` 架构见 [Markdown 编辑状态检查](markdown-editor-audit.md)。

## 0.1.3 规范基准与实机复验（2026-11-27 至 28）

11 月 27 日的全量基准覆盖 CommonMark 0.31.2 全部 652 例（26 节），以及 GFM 0.29 的 28 个扩展示例（5 节）。680/680 的分母按原始示例去重，每例的所有适用断言都须通过。CRLF 变体、清理危险 HTML 的对照和同一示例的编辑检查单独列数。[规范样本来源](../tests/fixtures/README.md) · `artifacts/markdown-benchmark/run-FMa6MC/receipt.json`

11 月 28 日在最终源码上运行 `npm run benchmark:markdown`，12 个 spec 文件、189/189 项通过，0 重试、0 跳过，包含工具栏拖窗后的首次点击回归。用同次运行的 `results` 生成规范报告，CommonMark 652/652、GFM 扩展 28/28，合计 **680/680 通过，0 失败、0 未解、0 缺失**。各类检查中没有适用目标的示例另列。`artifacts/markdown-benchmark/run-jlRYQx/receipt.json` · `artifacts/markdown-benchmark/run-jlRYQx/spec-report.md`

解析器与阅读视图各自有明确预期。解析器检查对 33 个 CommonMark 示例和 1 个 GFM 示例要求 Marked 18.2.0 的语义 HTML 与官方预期仍有差异。独立逐例直比官方语义 HTML 得到 CommonMark 619/652、GFM 扩展 27/28，合计 **646/680 相同**。阅读视图与清理后的解析结果对照，其中另外 6 个原始 HTML 示例按编辑器分块后的固定 DOM 核对。`artifacts/markdown-benchmark/run-jlRYQx/official-html.json` · [一致性断言](../tests/markdown-spec-conformance.spec.ts) · [浏览器比较方法](../tests/markdown-harness.ts)

11 月 28 日在 Windows 11 隔离 WebView2 回读了与生产包一致的 JS/CSS。18/18 项空行与边距用例通过，含列表、嵌套引用、表格与代码围栏间空行的定位、输入和撤销。工具栏图钉拖窗后的首次点击恢复生效，复制代码到另一便签、跨源码选区删除及撤销/重做也已实测。`artifacts/markdown-benchmark/0.1.3/windows-phase3-acceptance.json`

0.1.3 较早候选的浏览器 148 项和隔离 WebView2 空白点击 18 项另存于 `artifacts/markdown-benchmark/0.1.3/receipt.json`。当前交互约定见[架构与数据契约](architecture.md#markdown-阅读与局部编辑)。

此前的持续编辑、撤销续写和 WebView2 验证见 [0.1.2 连续使用基准](markdown-use-benchmark.md)。

## 0.1.1 候选版编辑、渲染与复制基准测试（2026-11-26）

验收以用户的下一步操作为准。点击一个字后，下一次输入必须落到那个字的位置。按回车后，局部编辑框、阅读排版和重新打开的原文都要保留换行。向上或向下拖动鼠标后，连续两次 Ctrl+C 都要复制完整选区，笔记原文保持一致。复制后单击旧选区，要能立即在该处继续写。

| 检查组 | 实际操作和判据 | 开发前源码 | 0.1.1 候选 |
| --- | --- | ---: | ---: |
| 光标与换行，22 项 | 用浏览器字符矩形定位鼠标，核对 UTF-16 源坐标与实际插入字符。长段落在第 90 行输入，测量滚动差；段间及文末空行在重开后测量高度。标题、嵌套列表、引用、代码、表格分别检查回车、撤销、重做和完整原文 | 9/22 | 22/22 |
| 拖选与复制，17 项 | 两个方向分别检查纯阅读、起点/中间/终点正在编辑、同一阅读段及同一输入框。继续检查两端跨屏自动滚动、改长段落后反选和替换、从链接跨过代码块与列表拖选、复制后单击接着按回车。剪贴板与事先写定的文字核对 | 6/17 | 17/17 |
| 既有回归，61 项 | 原有各类 Markdown 结构、选区修改、代码块复制、宽度和设备倍率、保存失败、切换便签、模拟中文组合输入、重开。9 个宽度与倍率组合各自运行多条命中路径 | 61/61 | 61/61 |
| **总计** | **每个用例都执行，零跳过、零自动重试，所有必测组均需达到登记的覆盖数** | **76/100** | **100/100** |

运行 `npm run benchmark:markdown` 可重做整套检查。`artifacts/markdown-benchmark/2026-11-26/baseline/receipt.json` · `artifacts/markdown-benchmark/2026-11-26/candidate/receipt.json` · `artifacts/markdown-benchmark/2026-11-26/candidate-network-error/receipt.json` · `artifacts/markdown-benchmark/2026-11-26/packaged-frontend.json`

## 早期原型验证记录（2026-11-10 至 2026-11-11）

- **2026-11-10**：`npm run build`、`npm test` 7/7、Playwright 33/33 通过；Windows 原生 UIA + 鼠标检查列表项 12 → 12（二进制 SHA-256 `3fd50a5cea41f2e29410ae7a8f8294175b126204e6b201c3af49ce333d41cc68`），前后 WAL 快照比对一致。
- **2026-11-11 渲染选区删除修复**：新增阅读态非空选区 S 处理，通过两端叶节点源坐标映射为全文范围并统一走 `beforeinput → input → 会话保存` 边界；`tests/markdown-selection.spec.ts` 39/39 通过；Windows 实机（SHA-256 `492f11901cdad30868af76947c55f960aca9ccf8396247769a58b244341b8682`）拖选删除及撤销/重做验证通过。
- **2026-11-11 命中路由与代码块复制**：改为唯一委托命中路由与按 `list.items/tokens` 绑定 DOM，代码按宽度换行、宽表格按行折成网格、每块独立复制按钮；Playwright 61/61 通过（含 306 次命中转换矩阵）；Windows 实机（SHA-256 `35796713b47e94c28364f8bbbfa41fb61f2ec83a06bc667b92c8984e27784ec5`）验证通过。
