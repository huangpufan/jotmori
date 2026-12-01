# 随手记的富文档交互基准

这道门禁供维护者判断候选版能否通过本地编辑验收。用户把一个已完成的任务从中间拆开，第二项应当带空复选框，紧接着输入的字应落在第二项，重读 SQLite 应当看到两项。只检查 Markdown 能否解析，会漏掉整个错误。这里的“飞书文档级”指下文约定的编辑体验；多人协作、线上飞书客户端、原生系统输入法及桌面 WebView2 都需要各自的证据。

## 判据来源

| 参照 | 用在随手记上的判据 |
| --- | --- |
| CommonMark 0.31.2、GFM 0.29 | 旧套件覆盖 652 个 CommonMark 示例及 28 个 GFM 扩展示例。仓内历史记录为 680/680 通过，其中 646 个与官方语义 HTML 直接相同，34 个有逐例记录的解析差异。这个分母继续归规范套件。[规范审计](markdown-editor-audit.md) · [CommonMark](https://spec.commonmark.org/0.31.2/) · [GFM](https://github.github.com/gfm/) |
| W3C Web Platform Tests | 按输入事件、DOM 选区、系统剪贴板和编辑默认行为分开观察。产品层再检查这些动作实际改动了哪段文字、选区和存盘内容。[input-events](https://github.com/web-platform-tests/wpt/tree/master/input-events) · [selection](https://github.com/web-platform-tests/wpt/tree/master/selection) · [clipboard-apis](https://github.com/web-platform-tests/wpt/tree/master/clipboard-apis) · [editing](https://github.com/web-platform-tests/wpt/tree/master/editing) |
| ProseMirror | model 描述文档结构，transform 描述步骤及位置映射，state 通过事务更新文档和选区。本套件借用可逆性检查，整篇原文恢复后，在恢复的选区继续键入。[官方变换指南](https://github.com/ProseMirror/website/blob/master/markdown/guide/transform.md) |
| Lexical | 编辑状态与 DOM 的协调更新可能跨越事件边界。组合输入分别在预编辑、取消、提交和焦点转移时取证。[编辑状态](https://lexical.dev/docs/concepts/editor-state) · [Playground E2E，含 Composition](https://github.com/facebook/lexical/tree/main/packages/lexical-playground/__tests__/e2e) |
| CKEditor 5 | 官方将 29,000+ 计为跨层测试总量，另有浏览器内存泄漏测试和双向剪贴板管线。D2 检查外部输入、可见内容输出和再粘贴，内存增长需单独采样。[测试环境与计数口径](https://ckeditor.com/docs/ckeditor5/latest/framework/contributing/testing-environment.html) · [Clipboard](https://ckeditor.com/docs/ckeditor5/latest/framework/deep-dive/clipboard.html) |
| Tiptap、BlockNote、Milkdown | 文档模型与 Markdown 之间有导入和序列化边界，BlockNote 明示 Markdown 转换可能有损。对随手记支持的块，用单元格数、列表父子关系、语言标记、保存原文及重开结果约束往返。[Tiptap Markdown](https://tiptap.dev/docs/editor/markdown) · [BlockNote Markdown](https://www.blocknotejs.org/docs/features/import/markdown) · [Milkdown 架构](https://milkdown.dev/docs/guide/architecture-overview) |
| Obsidian Live Preview | 对本地 Markdown 的同一处内容，光标进入时可显露语法，离开后回到排版。采用这一可观察的交互作为参照，检查局部 AST 渲染附近的兄弟块、滚动位置和落盘原文。官方资料描述的是产品行为。[编辑与阅读视图](https://obsidian.md/help/edit-and-read) |

## 六个维度与可观察标准

| 维度 | 仓内原有证据 | 新用例如何判分 |
| --- | --- | --- |
| D1 块边界与结构化排版 | W2A 已有行末任务续项、源码缩进和格式命令 | 在列表、有序项、已勾任务、引用的行中拆分并继续输入。首项或标题的可见行首退格退去一级结构。Tab/Shift+Tab 检查嵌套关系、邻项、输入位置和整篇持久化。局部选区加粗、斜体、行内代码、删除线，再按一次移除。嵌套强调和链接另验可见 DOM 和地址。上下键越过单行块后，用一个字符见证落点。 |
| D2 剪贴板与外部粘贴韧性 | 已有局部短文本、图片粘贴保护和代码复制 | 同一份标题、列表、代码、表格分别粘到段中、列表中和阅读态保存的光标处，前后显式空行隔开 Markdown 块。按 Esc 前就须看到新块，一次撤销还原整篇。另测 CRLF/CR 归一化、未闭合围栏、零宽字符、CJK 与 emoji、512 段、双 MIME 和非执行性 HTML 清理样本。跨段复制需保留可见换行与正文，粘回另一段再重开。 |
| D3 零跳动排版与几何稳定性 | 连续使用套件已有长链接光标、滚动场景 | 在可滚动长文中预先把目标定位到视窗中部，再测点击和 Esc。320、440、960 CSS px 各覆盖 H1–H6、段落、无序/有序/嵌套/任务列表、引用、围栏、表格。每次切换等两帧，文档横向溢出 ≤1 px，每次及往返滚动差 ≤4 px，短 textarea 完整可见。比对兄弟结构、文字、复选状态和落盘修订。 |
| D4 中文输入法与多字节字符无损 | W1 有文末、空围栏 IME 撤销；W2A 有组件快捷键探针 | 段落、列表、引用、代码和表格分别用 CDP 产生候选串，取消保持修订，提交加一，一步撤销。组合态向应用派发 Ctrl+B、Enter、Tab、Esc，验证焦点和候选串。点另一段时允许宿主提交或取消未决候选，两条路径各有精确的文本、修订和撤销预期。点击字形后删除家庭 ZWJ 序列，旁边的 😀 和汉字保留。 |
| D5 表格与代码块深度编辑 | 已有点击映射、空代码行和复制按钮 | 在空表格单元格写字，直接换到邻格清空，Esc 和重载后逐格核对表头、行列和原文。从空的 ts 围栏开始输入换行、粘贴反引号，编辑前后和重载后点击复制，读系统剪贴板核对完整代码正文。 |
| D6 端到端状态机 | 现有状态机覆盖模型变换，连续使用基准有生成路线 | 固定种子决定编辑目标和动作组顺序，在同一篇富文档上累计修改。逐步核对预期全文、实际编辑器全文、SQLite 的正文和便签 ID、模式、横向宽度、页面及控制台错误。候选串仅出现在编辑器中，提交才写入 SQLite。结尾插入独立标记、撤销，再重开同一篇核对。 |

D6 每条路线包含真实点击、输入、组合提交和取消、Enter/Shift+Enter、双向删除和缩进、Ctrl+B/I/E、任务勾选、查找与替换、粘贴、撤销重做、Esc、调整窗口和重载。块间保留定位词，独立字符串模型在动作前生成预期。只有测试入口暴露当前编辑器全文的只读 getter，读取时保留光标。每一步用 Playwright step 记录序号及动作，可用种子重放。D6 的合法模式限于路线可到达的 reading、local、source；文末插入专用模式由原套件覆盖。[连续使用基准](markdown-use-benchmark.md) · [既有状态机](../tests/fuzz/state-machine.fuzz.test.ts)

## 运行与读回

```sh
npm run benchmark:feishu
npm run benchmark:feishu -- --explore 2
JOTMORI_FEISHU_SEEDS=123,456 npm run benchmark:feishu
```

固定种子为 1709、4211、8077。探索追加 1–32 个不重复种子，重放时传入回执里的种子。固定分母为 45 条 Playwright 用例，依次为 19、10、3、8、2、3。D3 每宽度一项，内部 14 种块全部通过才得分；D6 每多一个种子增加一项。固定运行按单 worker、零重试设计，热缓存耗时目标为 30–90 秒，首次 Rust 编译另计。

runner 分配两个私有回环端口，使用 Vite 的验证入口、真实 Rust actor 和临时 SQLite。只有新 spec 进入本门禁。每次写入 `artifacts/feishu-benchmark/run-*/receipt.json`，记录源码 SHA-256、种子、起止时间、维度计数和错误。Playwright 启动后查看同目录 JSON，断言失败可结合 trace。每个维度报告计划数和实际发现数；跳过、flaky 和失败各列计数。通过要求进程退出 0、所有维度分母齐全、所有种子均执行一次且全部通过，任何缺测、预期失败、重试或报告错误都会拒绝。端口或桥接启动失败时保留缺口，用例没有执行就没有产品分数。

候选与基线使用相同套件指纹、种子、视窗和浏览器版本，逐个对照失败标题、实际输入、SQLite 结果与附件。若需修正夹具或判据，两组重跑。一次失败可否定该路径的可靠性；有限样本全绿只支持此版本、此表面和这组流程。

v0.2.0 有两个可以先定位的 D1 风险。局部行中 Enter 的键盘分支跳过了能正确补标记的 `smartEnter`。另一个已做函数级核验：把有序第二项缩进后，`indentList` 只在 `2.` 前加两个空格，当前 Marked 仍解析出两个顶层项；相同操作在无序列表得到了子项。两者的浏览器按键、光标和保存结果留待基线实跑。[局部键盘处理](../src/markdown.ts) · [缩进命令](../src/editor/ergonomics.ts)

## 实测基线与优化回执 (Baseline → Candidate Receipts)

| 构建 | Chromium / 测量环境 | D1–D6 与耗时 | 回执 |
| --- | --- | --- | --- |
| v0.2.0 基线（`107fba9`） | Linux 无头 Chromium + 真实 Rust/SQLite 桥，Node v22.23.1，单 worker 零重试，种子 `1709,4211,8077` | **32/45**（D1 8/19、D2 8/10、D3 3/3、D4 8/8、D5 2/2、D6 3/3），50.9 s，`accepted: false` | `artifacts/feishu-benchmark/run-MeNEqA/receipt.json` |
| 优化候选（Codex 修复后） | 同环境、同种子 `1709,4211,8077`（注：有序列表缩进按 CommonMark §5.2 规范将新嵌套首项归 `1.`，`Shift+Tab` 恢复邻项编号；无序/引用行中 `Enter` 结构化拆分，`Shift+Enter` 保留字面换行） | **45/45**（D1 19/19、D2 10/10、D3 3/3、D4 8/8、D5 2/2、D6 3/3），31.6 s，0 跳过、0 重试，`accepted: true` | `artifacts/feishu-benchmark/run-kGZrkJ/receipt.json` |
| 既有全量回归与数据层门禁 | `npm run benchmark:markdown` + `npm run check`（`tsc --noEmit && vite build`、Vitest、Cargo `notes-core`） | Playwright **226/226**（2.2 m，0 失败/0 跳过/0 重试）；Vitest **996/996**（12 文件，1 MiB P95=3.01 ms）；Rust **41 passed / 0 failed** | `artifacts/markdown-benchmark/run-d3O4Pg/receipt.json` |

### 基线暴露并已清零的 5 类根因缺陷

1. **局部模式行中 `Enter` 未续项拆分（D1，4 项）**：`src/markdown.ts` 原先仅在行尾触发 `smartEnter`，导致无序/有序/任务/引用在行中按 `Enter` 退化为纯换行。已改为结构化拆分续项并落焦新行，`Shift+Enter` 保留字面换行回归。
2. **结构块首字符 `Backspace` 未解包前缀（D1，4 项）**：在标题、无序、任务、引用局部编辑起点按 `Backspace` 时，原逻辑直接吞掉前置换行而非剥离块标记。已按块前缀精确解包为普通段落（单步可撤销），同时保持普通段落首字符 `Backspace` 合并上段的既有行为。
3. **有序列表 `Tab` / `Shift+Tab` 未遵循 CommonMark §5.2 嵌套宽度与编号规则（D1，1 项）**：原 `indentList` 固定缩进 2 空格且不归一化子项起始号，Marked 仍解析为顶层续行。已改为按父项标记宽度缩进并将新嵌套首项归一为 `1.`，`Shift+Tab` 退回时按前项自动恢复编号。
4. **局部块内 `ArrowUp` / `ArrowDown` 光标被困（D1，2 项）**：单块 `<textarea>` 在首尾视觉行拦截方向键。已实现跨可编辑叶块的上下平滑穿行，同时保留多行/软折行块内的正常垂直移动。
5. **局部模式粘贴多块 Markdown 未即时渲染（D2，2 项）**：`renderPaste()` 原先仅在 `source` 态生效，导致在段落或列表局部态粘贴含标题/列表/代码/表格的 Markdown 停留在源码框内。已扩展至局部态安全触发并保留单步撤销。
