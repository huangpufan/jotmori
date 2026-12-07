简体中文 | [English](README_EN.md)

# Jotmori · 随手记

一款安静的 Windows 11 原生 Markdown 便签。按 `Ctrl+Alt+N` 唤出窗口，直接记下第一句话，再按一次收起。便签只保存在本机，无云同步、无账号、无遥测。界面可切换简体中文和英文。

![显示合成示例笔记的便签窗口](artifacts/light.png)

## 下载 v0.2.0

[下载 Windows 11 x64 安装包](https://github.com/huangpufan/jotmori/releases/download/v0.2.0/jotmori_0.2.0_x64-setup.exe) · **2,043,821 字节**（2.04 MB）

SHA-256：`87372402c8394eb7b0d0d9b2456ebd5b3d873b5c4a9ec501911413da7c5d1029`

安装包尚未签名，Windows 可能提示发布者未知。若系统缺少 WebView2，首次安装需要联网下载运行时。安装完成后可离线记笔记。

v0.2.0 支持 Markdown 局部编辑、按原文或标签搜索、历史版本对比、找回删掉的句子、热备份、Markdown 和 ZIP 导出。Windows 11 发行候选实测空闲私有工作集峰值为隐藏 23.46 MB、可见 33.93 MB。在 1 KiB 纯文本便签上，100 次从隐藏呼出到输入首字的 P95 为 **69.70 ms**。[发布说明](docs/release-notes.md) · [实机验收](docs/windows-acceptance.md)

## main 开发中的功能

- **写作**。Markdown 实时预览支持已完成任务样式、提示块和表格列对齐。「复制 Markdown」可取出原文，空行输入 `/` 可插入结构，草稿纸可计算算式。开发工作树的解析器在 680 个 CommonMark 与 GFM 样本中有 **672 个**与预期语义 HTML 完全匹配。[解析差异](src/editor/marked-fixes.md)
- **导航**。用大纲跳到标题，用最近便签列表切换上下文。`[[双链]]` 和反向链接连起相关便签，`#标签` 与任务筛选帮助缩小范围。
- **找回内容**。输入记得的一小段原文，可在历史版本中找出它消失的位置，复制片段或恢复成新便签。滚动自动备份保留本地恢复副本。
- **阅读**。可调整纸张底色，打开统计浮层查看当前便签。各主题及纸色组合的可用文本以 WCAG AA 的 4.5:1 对比度为下限，Windows 11 原生 DWM 窗框随深色模式切换。

### 常用快捷键（开发版）

| 操作 | 快捷键 |
| --- | --- |
| 全局呼出 / 隐藏（默认，可改） | `Ctrl+Alt+N` |
| 新建便签 / 搜索便签 | `Ctrl+N` / `Ctrl+P` |
| 打开命令面板 | `Ctrl+Shift+P` |
| 打开大纲 / 最近便签 | `Ctrl+Shift+O` / `Ctrl+Tab` |
| 便签内查找 / 替换 | `Ctrl+F` / `Ctrl+H` |
| 打开插入菜单（空行） | `/` |
| 查看快捷键表 | `F1` |

[架构与数据契约](docs/architecture.md) · [富文档交互基准](docs/feishu-class-benchmark.md) · [跨引擎独立基准 markdown-bench](https://github.com/huangpufan/markdown-bench) · [发布说明](docs/release-notes.md) · [贡献指南](CONTRIBUTING.md) · [安全政策](SECURITY.md) · [MIT 许可证](LICENSE)
