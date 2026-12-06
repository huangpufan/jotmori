---
ssot_format: 4
language: zh-CN
reviewed_through: 847dfa0
---

# 随手记开发入口

随手记（Jotmori）是 Windows 11 本地便签。用户用快捷键唤出窗口，直接记下第一句话，稍后能从本机找回已保存的内容。此入口覆盖从首版到 `847dfa0` 的产品、存储、编辑、验证和桌面交付。历史实机结果随各自的构建与环境解读。

## 文件地图

| 要了解什么 | 归属 |
|---|---|
| 随手记对用户的承诺、离线边界及下载 | [项目说明](../README.md) |
| 输入何时算已保存，谁控制窗口、写入、读回和恢复 | [架构与数据契约](../docs/architecture.md) |
| 阅读、局部编辑、源码和选区间的转换 | [Markdown 编辑状态检查](../docs/markdown-editor-audit.md#状态与不变量) |
| 如何选择检查、打包和实际升级桌面 | [开发与升级流程](process.md) |
| 编辑或测试结果异常 | [常见误判](gotchas.md) |
| 追溯发行版本或既往验证（冷读） | [发布记录](../docs/release-notes.md) · [验证记录](../docs/verification.md) |

## 任务路由

- 改动保存、热备或迁移时，先核对[正文确认边界](../docs/architecture.md#正文与确认)，再对照[恢复约定](../docs/architecture.md#快照与恢复)和[读写职责](../docs/architecture.md#责任边界)。
- 修改呼出或退出时，沿[窗口生命周期](../docs/architecture.md#生命周期)检查焦点、保存与退出顺序。涉及系统快捷键、输入法或安装时，转到 [Windows 复验步骤](../docs/windows-acceptance.md#复验步骤)。
- 修改 Markdown 时，从[用户结果](../docs/markdown-editor-audit.md#用户结果与责任边界)选择操作路径。连续使用看[用户动作判据](../docs/markdown-use-benchmark.md#从用户动作判断对错)，富文档交互看[飞书六维判据](../docs/feishu-class-benchmark.md#六个维度与可观察标准)。
- 升级解析器时，用[当前 Marked 差异清单](../src/editor/marked-fixes.md)判断哪些例外可退役；清理 HTML 时，另核[阅读区控件](gotchas.md#阅读区混入表单控件)。涉及长输入或卡顿，再核[极深嵌套](gotchas.md#极深嵌套使窗口失去响应)。
- 交付开发或修复改动时，从[本机桌面升级](process.md#本机桌面升级)走到已安装程序和原数据读回。定位历史发行物时，使用[验证记录](../docs/verification.md)中与该包相符的证据。

## 待决问题

实体微软拼音候选、缺 WebView2 的首次安装、真实磁盘满等场景仍缺对应 Windows 条件下的实测。涉及这些场景的验收应从[待验场景](../docs/windows-acceptance.md#尚未实测的场景)继续。当前没有阻塞日常开发的产品决策。

## 不变量

`confirmed` 由用户确立，修改须取得用户明确决定。`candidate` 从测试和修复中归纳，默认遵守，工作确需偏离时再请用户裁决。

| ID | 类型 | 规则 | 解释位置 | 状态 | 来源 |
|---|---|---|---|---|---|
| INV-01 | 流程规则 | 开发或修复完成后立即交叉编译并静默升级本机桌面，保留用户数据并重启验证。 | [桌面升级](process.md#本机桌面升级) | confirmed | user, 2026-12-01 |
| INV-02 | 产品承诺 | 便签只保存在本机，无云同步、账号或遥测。 | [产品说明](../README.md) | confirmed | 用户，2026-12-01；README |
| INV-03 | 产品承诺 | 已确认的正文在崩溃、迁移、热备和升级后零丢失。 | [正文与确认](../docs/architecture.md#正文与确认) | confirmed | 用户任务，2026-12-01；README |
| INV-04 | 架构不变量 | 写入独占串行，列表和检索使用独立只读 WAL 连接；v1 迁移前保留已校验的 notes.db.v1.bak。 | [存储职责](../docs/architecture.md#责任边界) | confirmed | 用户任务，2026-12-01；架构与数据契约 |
| INV-05 | 产品承诺 | 用快捷键（默认 Ctrl+Alt+N）呼出时立即可写，阅读态首次有效键入在恢复的选区或随后聚焦的正文位置生效一次。 | [编辑状态检查](../docs/markdown-editor-audit.md) | confirmed | 用户任务，2026-12-01；README |
| INV-06 | 产品承诺 | Markdown 原文是保存依据；阅读切换和局部编辑保留修改范围以外的原文字节。 | [Markdown 阅读与局部编辑](../docs/architecture.md#markdown-阅读与局部编辑) | confirmed | 用户任务，2026-12-01；架构与编辑审计 |
| INV-07 | 流程规则 | 官方语料的解析差异只减不增，保留差异钉住精确结果，与官方一致后删除例外。 | [差异清单](../src/editor/marked-fixes.md) | candidate | 规范测试与修复，2026-12-01，b64f2fe、4030fba |
| INV-08 | 架构不变量 | 不可信笔记 HTML 经清理后才进入阅读区，拦截危险内容以及会冒充正文输入区的外来控件，保留安全格式与禁用的任务复选框。 | [阅读区控件](gotchas.md#阅读区混入表单控件) | candidate | HTML 回归测试与修复，2026-12-01，4030fba |
