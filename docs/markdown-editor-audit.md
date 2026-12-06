# Markdown 编辑状态检查

> 历史基准与早期实机记录（0.1.0–0.1.3）已归档至 [历史记录（冷读）](markdown-editor-audit-history.md)；当前交互契约同步维护于[架构与数据契约](architecture.md#markdown-阅读与局部编辑)。

## 用户结果与责任边界

用户点击文字后在当前位置编辑，不因有序/无序列表与普通段落的差异而把整个结构展开成文本框。未编辑的项保留原有序号、缩进、字号和位置。Esc 恢复阅读；无内容变化的状态切换不写正文、不改变原文。文末没有“继续书写”提示。

`MarkdownEditor` 拥有阅读 DOM、局部源范围与光标映射。`App` 拥有 IME 与历史记录的提交、操作锁和窗口拖动；`NoteSession` 拥有正文修订与保存确认。数据库与版本仍保存原始 Markdown。

## 发现的原因

1. 原方案按顶层 Markdown token 进入编辑：一个列表 token 包含整个列表，而一个普通段落 token 只包含一段。将二者统一替换为无结构 textarea 必然破坏列表布局。
2. 仅比较普通段落的横向宽度，漏掉列表的项数量、缩进、未编辑项的纵向位置以及跨类型连续切换。
3. Escape 已返回阅读后，输入控件失焦的延迟回调仍会重建一遍正文；存在节点失效与重复切换。
4. 固定最小高度与整数 scrollHeight 会改变行高；表格直接用 textarea 替换单元格内容会触发列宽重新计算。

## 状态与不变量

| 状态 | 所有者 | 关键不变量 |
| --- | --- | --- |
| 读取中/不可编辑 | App | 不响应正文编辑，不覆盖未打开会话 |
| 阅读 R | MarkdownEditor | 全文原文与持久化会话一致，语义容器保留 |
| 局部编辑 E(range) | MarkdownEditor | 仅当前叶正文进入控件，结构前后缀原样保留，全文选区 = range.start + 局部选区 |
| 组合输入 C(range) | App | 不替换当前输入 DOM，不保存未确认的输入 |
| 全文源码 A | MarkdownEditor | 仅显式 Ctrl+A 进入；不伪装成局部编辑 |
| 保存中/失败 | NoteSession | 阅读状态不能把保存动作当作确认；失败保留正文与重试路径 |
| 边界操作 B | App | 等待 IME 提交、冻结编辑、排空保存，再切换/隐藏/退出 |

## 转移与证据入口

| 转移/连续路径 | 重要观察 | 回归入口 |
| --- | --- | --- |
| 启动/重开 → R | 原文、结构和显示内容保持 | markdown-states 各结构用例；app 重启用例 |
| R → E（鼠标） | 点击位置可编辑，不触发窗口拖动 | markdown 点击回归；各结构几何检查 |
| R → E（键盘 Enter） | 叶节点获得输入焦点，范围正确 | markdown-states keyboard activation |
| E(list item) → E(paragraph) → E(heading) | 修改造成的源长度差被补偿，邻项不被展开 | markdown-states ordered item 连续路径 |
| E → R（Esc） | 无延迟二次重建，结构、位置、源文本保持 | 各结构几何检查 |
| E → 输入 → 保存确认 | 完整原文包含未编辑前后缀 | Markdown 保存 readback；app rapid typing |
| E → C → E | 中文组合输入不提前提交，撤销一步恢复 | Markdown 局部/列表 IME；app composition |
| E/R → A → 粘贴 → R → 撤销 | Ctrl+A 为全文选择；撤销恢复完整原文 | Markdown whole-document 与 list IME 连续路径 |
| E → B → 新建/切换 → R | 前一会话保存，不串写另一便签 | markdown-states keyboard/session；app switch |
| R/E → undo → redo → 冷重开 | 内容与列表结构一致 | markdown-states ordered item 连续路径 |
| E → 保存失败 → 边界操作被阻止 → 重试 | 不丢文字，不错误退出 | app SQLite write failure / snapshot failure |

结构分母包括普通段落、有序列表、无序列表、嵌套列表、松散列表、多段列表项、列表续行、自动折行长列表、标题、单行/多行引用、围栏代码、表格单元格。相应浏览器用例观察点击前后源范围、焦点、x/width、末尾未编辑锚点的 y，以及 Esc 与重开后的原文。

## 范围与限制

这里验证的是 Markdown 常用文本结构的局部编辑，不是所有 Markdown 扩展语法的形式化证明。局部正文仍允许显示行内 Markdown 标记；实际输入改变长度后，正常换行属于内容变化。HTML、图片等未登记源范围的节点点击时保持阅读态；可显式 Ctrl+A 编辑全文源码，不提供隐式整块回退。代码块作为一个语义单元编辑。原生 IME、不同 DPI、屏幕阅读器等平台能力不能用模拟组合事件代替。

## v0.2.0 架构与防回归棘轮

- **模块化拆分**：原单体 `src/markdown.ts` 拆分为 `src/editor/*`（`field-codec`、`render-tree`、`selection-bridge`、`caret-geometry`、`find-view`、`outline`、`wikilink`、`slash-menu`、`line-ops`、`table-edit`、`autopair`、`ergonomics`、`find-replace` 等），保留 `src/markdown-{offsets,quote}.ts` 兼容重导出。
- **P0 缺陷与性能加固**：覆盖非文本/纯图片粘贴不毁选区、IME 取消、Markdown 阅读态首键零丢字、未改块 0ms 快速退出、单块局部增量更新、极深嵌套字面回退对结构化命令的保护。
- **活体写作与知识组织**：支持任务清单点击、受限 `Ctrl+Click` 外部链接、Enter 智能续写与缩进、表格 `Tab`/`Shift+Tab`/`Ctrl+Enter`（跨行与增行）/`Alt+Enter`（格内 `<br>`）及列对齐轮换且保留裸 `Enter`/`Shift+Enter` 字面换行、`Alt+↑/↓` 行/子树移动、行内算式求值、`F1` 快捷键面板、大纲跳转（`Ctrl+Shift+O`）、快切（`Ctrl+Tab`）、本地 `[[双链]]`、反向链接与 `#标签`、空行 `/` 快捷插入、有界线性时间 PikeVM 正则/全词查找替换。
- **规范一致性单向棘轮**：`tests/markdown-spec-conformance.spec.ts` 以 `parserDifferenceHTML` 精确锚定预期语义 HTML，CommonMark 0.31.2 + GFM 0.29 已推进至 **672/680 官方精确一致**（退役 `#174`/`#175`，仅剩 8 项锚定例外，`scripts/check-drift.mjs` 强制上限 `<= 8`）。差异评估清单见 [Marked 差异清单](../src/editor/marked-fixes.md)。
