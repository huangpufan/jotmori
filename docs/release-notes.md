# Jotmori v0.1.3

Jotmori 是一款简体中文的 Windows 11 x64 离线便签。此版本支持 Markdown 阅读与局部编辑，并降低窗口空闲时的内存占用。

## 使用上的变化

- 粘贴或打开 Markdown 便签即可阅读排版后的正文。点击段落、标题、列表项、引用、表格单元格或代码块可就地编辑，Esc 返回阅读。段间空行也能直接落笔，复制代码只取该块内容。保存与版本历史保留 Markdown 原文。
- 设置中启用开机自启后，登录启动命令带 `--autostart`，窗口默认隐藏到托盘。手动打开、左击托盘或按快捷键可呼出窗口。
- 可从工具栏空白、按钮及状态栏拖动窗口，正文内拖动用于选字。修复了拖过图钉后第一次原地点击失效的问题。
- Windows WebView2 在窗口空闲时降低内存目标，交互时恢复正常，后台保存继续运行。

## 验证结果与适用范围

浏览器回归 189/189 通过。CommonMark 0.31.2 的 652 例与 GFM 0.29 的 28 个扩展示例按项目断言 680/680 通过。直接对照官方语义 HTML，646 例一致，34 例有已登记的解析差异。阅读视图另有 6 例按局部编辑所需的分块 DOM 核验。[Markdown 编辑器审计](https://github.com/huangpufan/jotmori/blob/v0.1.3/docs/markdown-editor-audit.md)

Windows 11 实机验收共 40 项，32 项完整通过、2 项部分通过、6 项受环境限制。生产卸载保留了便签数据，本地图形向导安装后可从开始菜单启动 x64 主程序。升级前后的便签、删除状态与历史版本一致。隔离窗口在 150% 与 175% 实屏之间移动时随屏缩放，在负坐标副屏重启后恢复位置，离屏坐标在重启时回落到主屏工作区。

在所测机器上，隔离实例的 WebView2 加载了与生产包一致的 JS/CSS，18 项空行编辑检查通过。可见和隐藏空闲时，主进程及 WebView2 后代的私有工作集峰值分别为 40.97 MB 和 25.29 MB，平均整机 CPU 占用分别为 0.0224% 和 0.0032%。100 次快捷键呼出至正文收到字符的 P95 为 107.43 ms。[测试配置、性能与验收记录](https://github.com/huangpufan/jotmori/blob/v0.1.3/docs/windows-acceptance.md)

仍待实测的场景包括带下载来源标记（MOTW）的 SmartScreen 提示、物理热拔显示器、125% 实屏、缺少 WebView2 时的安装引导与失败反馈、整机断网、实际注销后登录、微软拼音候选与组合操作，以及独立卷写满后的恢复。[各项原因与已覆盖范围](https://github.com/huangpufan/jotmori/blob/v0.1.3/docs/windows-acceptance.md#尚未实测的场景)

## 安装包与数据

Windows 11 x64 安装包为 `jotmori_0.1.3_x64-setup.exe`，1,885,339 字节，SHA-256 为 `a4596f42566eb5c2e5fae19697aa648d9705e3b452baf8d235bbf7ea77495d65`。安装包尚未签名，Windows 可能提示发布者未知。程序使用系统 WebView2，缺少运行时的机器需要联网下载。安装包和源码 ZIP 各附一份 `.sha256` 校验文件。[下载安装包](https://github.com/huangpufan/jotmori/releases/download/v0.1.3/jotmori_0.1.3_x64-setup.exe)

数据只保存在本机，无同步、无加密。更新或备份前，从“更多 → 退出 Jotmori”正常退出，再复制设置中显示的整个数据文件夹，包括其中的 SQLite WAL 文件。早期“随手记”用户沿用原数据目录。源码采用 MIT 许可证。[许可证](https://github.com/huangpufan/jotmori/blob/v0.1.3/LICENSE)
