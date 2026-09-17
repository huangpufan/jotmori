# Jotmori · 随手记

**A quiet place for passing thoughts.**

Jotmori is a lightweight, offline sticky-note app for Windows 11. The interface is currently in Simplified Chinese.

一个留在手边的 Windows 11 离线纯文本便签。默认 440 × 560，窗口可拖动、缩放；正文自动保存，历史、回收站和设置按需打开。

![浅色便签](artifacts/light.png)

## 适用范围 / Scope

- **适合**：Windows 11 x64 上的个人随手记录、临时草稿、待办文字；需要随时呼出、离线保存的小型桌面便签。
- **语言**：当前界面为简体中文。英文品牌名不代表已提供英文界面。
- **系统**：使用系统 WebView2。首版只交付 Windows x64 安装包，未承诺 Windows ARM64、Windows 10、macOS 或 Linux 桌面支持；Linux 环境用于构建和测试。
- **功能边界**：纯文本，无账号、同步、协作、富文本、附件或自动更新；不适合作为团队知识库。正文及版本在本机保存，数据库未加密，不是密码管理器。
- **保存边界**：异常终止后恢复最后成功提交的正文；每篇最多保留 200 个历史版本。已删除便签可从回收站恢复，首版不自动清空。
- **发布状态**：预览版。真实输入法候选窗口、多显示器变化、完整缩放矩阵、快捷键冲突与性能目标仍有待实机验收。

**Supported release target:** Windows 11 x64 with WebView2; Simplified Chinese UI. Local plain-text notes only. No cloud sync, encryption, collaboration, or automatic updates. This preview is not yet fully validated across IMEs, multi-monitor setups, scaling configurations, or performance targets.

## 安装与使用

Windows x64 安装包：[下载 v0.1.0 预览版](https://github.com/huangpufan/jotmori/releases/tag/v0.1.0)。选择 `jotmori_0.1.0_x64-setup.exe`；同页提供 SHA256 校验文件和源码包。

这是未签名的预览版，Windows 可能显示发布者未知。已在 Windows 11 安装启动并检查原生界面，完整实机验收仍在补齐；详见 [验证记录](docs/verification.md)。

安装到当前用户，默认不启用开机启动。需要的话可在“更多 → 设置”打开“开机时自动启动”。应用使用系统 WebView2；缺少运行时时安装程序引导联网下载，应用运行本身完全离线。不捆绑完整浏览器运行时，配置采用 Tauri 的 `downloadBootstrapper`。[Tauri 官方 Windows 分发说明](https://v2.tauri.app/distribute/windows-installer/)

- 除正文、搜索框和快捷键输入外，按住左键拖动任意位置即可移动窗口，包括按钮；点按按钮且不移动时仍会触发点击。编辑区拖动用来选择文字。
- `Ctrl+Alt+N` 呼出并聚焦正文；窗口已聚焦时再次按下会隐藏。被遮挡时会带到前台。可在“更多 → 设置”修改。
- 快捷键占用时会显示提示，仍可从托盘打开。更换失败保留原有可用组合。
- 顶栏左侧切换便签并搜索正文；`+` 或 `Ctrl+N` 新建。标题取第一行，空白显示“未命名”，列表按最近编辑排序。
- 图钉切换置顶并记住选择。普通模式允许被其他窗口遮挡。置顶不保证覆盖安全桌面或独占全屏。
- 右上角关闭、系统关闭操作都会先处理保存，再隐藏到托盘。托盘提供打开、置顶、退出；也可从“更多”退出。重复启动只打开已有窗口。
- `Ctrl+Z` 撤销，`Ctrl+Y` / `Ctrl+Shift+Z` 重做。每篇便签有独立的本次运行编辑历史，切换和隐藏保留它；重启后使用持久版本历史。
- “我的便签”列表每篇右侧的垃圾桶按钮，或“更多 → 删除这篇便签”，可将便签移入回收站，点击回收站条目恢复。首版不自动清空，不提供永久删除。

## 保存与恢复

每次有效文本变化都会立即提交后台队列；中文输入法组合期间显示“正在输入”，确认后提交文字。保存确认不会重新设置编辑器内容或清空撤销记录。

状态栏只有在最新修订提交成功后显示“已保存”。“未保存 · 重试”表示当前文字仍留在编辑器里，点击即可重试；存储错误未解决时隐藏、切换、正常退出会被阻止。不要在未保存时强制结束进程。

版本快照在停笔 2 秒、切换、隐藏、退出时生成，持续输入每 30 秒补一次。相邻重复内容不重复保存；每篇保留最近 **200 个版本**。“更多 → 版本历史”可预览和恢复，恢复前的正文也会保留，恢复结果是一个新修订，可以撤销。

异常终止后可以恢复最后成功提交的正文；尚未提交的输入不保证保留。版本快照与即时正文是两套保存时机，重启恢复正文不必等待两秒的快照。

数据位置：`%LOCALAPPDATA%\app.suishouji.desktop\notes.db`，准确位置也显示在设置中。SQLite 使用 WAL 与 FULL 同步。备份时先从托盘正常退出，再复制整个数据目录；运行中的 `notes.db-wal` 可能含最新提交，不能只复制主文件。首版没有账号、同步或自动更新。

从早期“随手记”改名后仍沿用 `app.suishouji.desktop` 数据目录，以保留已有便签。旧版用户应先正常退出旧程序再运行 Jotmori，不要让两个版本同时写入同一数据库。

## 开发与构建

技术栈：Tauri 2、Rust、TypeScript、Vite、原生 HTML/CSS/textarea。没有 UI 框架、富文本框架、下载字体或装饰图片。`package-lock.json` 和 `Cargo.lock` 锁定依赖。

Windows 准备 Node.js 22.12+（本次构建使用 24）、Rust stable、Visual Studio C++ Build Tools / Windows SDK 和 WebView2。然后：

```powershell
npm ci
npm run tauri -- dev
# 构建 x64 安装包并运行数据和编辑逻辑检查
powershell -ExecutionPolicy Bypass -File scripts/build-windows.ps1
```

安装包与 SHA256 自动复制到 `artifacts/`，超过 20 MB 会使交付脚本失败。[Windows 构建工作流](.github/workflows/windows.yml) 可以在仓库中运行；每次 main 分支更新会构建并测试 Windows 安装包。

Linux 可独立检查数据和编辑逻辑：

```bash
npm ci
npm run check
npx playwright install chromium
npm run test:ui
```

浏览器检查依赖 Python 3；它通过测试专用本地连接层调用同一个 Rust 数据线程，模拟窗口/托盘事件。测试入口 `/tests/ui.html` 与故障注入驱动不会被打入生产前端或安装包。普通 `npm run dev` 只提供前端资源，需要通过 `npm run tauri -- dev` 启动桌面应用；没有把网页误当成已连接数据库的演示版。

Linux 交叉构建（Ubuntu/Debian，无需 sudo 解包宿主依赖）：

```bash
# 需要已有 clang、LLVM/LLD、pkg-config、apt-get、dpkg-deb
rustup target add x86_64-pc-windows-msvc
cargo install --locked cargo-xwin --version 0.23.1
scripts/prepare-linux-tools.sh
scripts/build-windows-cross.sh
```

宿主依赖放在 `.tools/`。脚本处理版本化 LLVM 路径、Tauri CLI 的 Linux 托盘库检查、NSIS 子进程清除 `NSISDIR` 的行为；不会修改全局配置或补丁已生成的安装包。交叉构建限制见 [Tauri 官方说明](https://v2.tauri.app/distribute/windows-installer/#build-windows-apps-on-linux-and-macos)。Linux 原生 Tauri 开发另外需要 GTK3、WebKitGTK 4.1 等运行和开发依赖；本次未运行 Linux 桌面壳。

## 代码与验收

- `src/app.ts`：便签界面、组合输入和保存边界；`history.ts`：文字差异与选区的撤销栈；`session.ts`：修订确认与快照定时。
- `crates/notes-core`：唯一 SQLite 所有者线程、事务、正文修订、版本、回收站和设置。
- `src-tauri`：原生窗口、单实例、托盘、全局快捷键、开机启动、显示器范围约束。前端只获得有限数据命令和窗口动作，不开放文件系统、Shell 或网络插件。
- [Windows 11 验收步骤](docs/windows-acceptance.md)：包括真实输入法、快捷键冲突、多显示器、缩放和性能。
- [架构与数据契约](docs/architecture.md)、[实际验证记录](docs/verification.md)。

## 名称与许可证

**Jotmori** 是组合造词：英文 *jot*（随手记下）与日语「森」的读音 *mori*，寓意让零散想法慢慢长成一片森林。

项目采用 [MIT License](LICENSE)，允许使用、修改和分发，并须保留许可证中的版权与许可声明。第三方依赖遵循各自许可证。
