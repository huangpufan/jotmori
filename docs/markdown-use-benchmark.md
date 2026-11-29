# 随手记 0.1.2 的 Markdown 连续使用基准

在 0.1.1 上，原来的 100 条回归都通过。新增 30 条后，同一个版本有 29 条失败。其中有多个场景触发同一个缺陷。候选版修正后，同一组 130 条全部通过。

## 从用户动作判断对错

| 实际操作 | 0.1.1 的可观察结果 | 判据 |
| --- | --- | --- |
| 在中段连续回车，切到另一段，再点回来写空行 | 字写进了另一段 | 给不同空行输入不同字符，对照整篇原文的位置和换行数 |
| 拆段后切走，回来在段首退格或段末 Delete | 删不掉两段之间的换行 | 一次按键只删一个换行；紧接着的字留在合并处 |
| 撤销一个回车或一次选区替换，立即输入 | 下一次键入丢失 | 读回新字，检查恢复的光标或选区两端 |
| 粘贴文字后接回车、输入；从文末空白接着写 | 少一个换行、丢首字或粘上末段 | 分别检查局部粘贴和整篇 Markdown 粘贴后的文本、末尾行与标点 |
| 点长链接之后的字，或在有末尾空格的段落按 End、回车 | 长链接展开后光标滑出窗口；末尾空格移到下一行 | 核对光标所在行的屏幕坐标及保存的空格 |
| 给空围栏代码块输入两行再重开，点击缩进代码和引用内列表 | 结束围栏粘上正文，或点击的内容无法修改 | 检查代码行、围栏、列表标记以及后续段落 |
| 编辑省略了引用标记的续行、跨行加粗和列表续行 | 文字或强调样式在预览中消失 | 检查可见内容、样式、点击命中和原文 |

固定基准包含 18 条连续操作反例和对照、12 条生成路线，以及既有的 100 条回归。既有回归包括两方向的跨段拖选、拖出窗口自动滚动、编辑后反选、重复复制、替换与撤销、代码复制、组合输入事件、保存失败、切换笔记和重开。原有的组合输入撤销用例增加了整篇落盘核对，随后按 Esc 核对阅读画面。两个版本使用相同的测试文件。

生成路线使用四种便签，分别包含纯段落、标题与列表和引用、强调与代码和表格、需要滚动的长文。每条路线连续做 12 轮，中间保留上一轮的编辑和历史。种子决定点击的目标、回车次数和操作组合。每轮用屏幕上可见字符的坐标点击，接 0 至 3 次 Enter 或 Shift+Enter，再输入、退格、向左或向右选择替换、撤销重做或重新加载。预期原文由独立字符串模型逐步修改，测试从 Rust/SQLite 读回整篇便签；路线最后还核对界面里的全文。长链接另有光标行可见性检查。

## 结果和证据

| 运行表面 | 0.1.1 | 0.1.2 |
| --- | ---: | ---: |
| Chromium，固定全套 | 101/130 | 130/130 |
| Windows WebView2，新增场景中不操作系统剪贴板的部分 | 1/27 | 27/27 |
| Chromium，固定全套再随机生成两个种子 | — | 首次 136/138，完整复跑 138/138 |

固定种子为 1709、4211、8077。另选 93017 和 61853，在浏览器各跑四种便签，又重放了 1709。该次共 12 条路线通过，其中 8 条来自这两个额外种子。随机探索运行抽到了 903235546 和 1111278015。首次随机运行有两项停在便签加载之前。Chromium 的 trace 记录了回环地址的模块请求返回 `net::ERR_NETWORK_CHANGED`，其余 136 项通过。保留首次失败记录，随后用相同五个种子重跑全套。不同运行共享用例。

Windows 验证通过 CDP 在隐藏的 Tauri QA 窗口里发送鼠标和键盘事件，使用独立数据库、WebView2 用户目录和便签。QA 宿主关闭了启动时的全局快捷键、自启动配置和托盘注册。已核对 WebView2 实际加载的 JS、CSS 与安装包内的资源 SHA-256 一致。剪贴板内容在独立 Chromium 中读写；此次 Windows 桌面验证覆盖 WebView2 内的编辑交互，物理鼠标、系统中文输入法候选窗及系统剪贴板留待现场验证。

- 固定套件的各用例、源文件指纹和失败附件见[基线记录](../artifacts/markdown-benchmark/0.1.2/baseline-browser/receipt.json)与[候选记录](../artifacts/markdown-benchmark/0.1.2/candidate-browser/receipt.json)。
- 种子、完整输入路线和执行到的步骤见[探索运行](../artifacts/markdown-benchmark/0.1.2/exploration-browser/playwright.json)。[首次探索汇总](../artifacts/markdown-benchmark/0.1.2/exploration-browser/receipt.json) · [相同种子的完整复跑](../artifacts/markdown-benchmark/0.1.2/exploration-replay/receipt.json)
- Windows 的同名场景可从两次旧版运行逐条对照候选结果。[基线 24 项](../artifacts/markdown-benchmark/0.1.2/native-old/playwright.json) · [基线追加 3 项](../artifacts/markdown-benchmark/0.1.2/native-old-extra/playwright.json) · [候选 27 项](../artifacts/markdown-benchmark/0.1.2/native-new/playwright.json)
- 窗口、构建和安装包的对应关系见[运行时资源摘要](../artifacts/markdown-benchmark/0.1.2/native-new/status-final.json)、[打包核验](../artifacts/markdown-benchmark/0.1.2/release.json)和[QA 宿主差异](../artifacts/markdown-benchmark/0.1.2/qa-host.patch)。

## 重放与继续探索

运行固定全套。

```sh
npm run benchmark:markdown
```

保留固定用例，另抽四个新种子，在四种文档上生成 16 条新路线。

```sh
npm run benchmark:markdown -- --explore 4
```

将发现问题的种子带回全套复测。

```sh
JOTMORI_USE_SEEDS=93017,61853 npm run benchmark:markdown
```

每次使用独立端口和临时 SQLite 库，单工作进程执行，自动重试次数为零。结果保存在 `artifacts/markdown-benchmark/run-*/` 中。每个生成用例都在 Playwright JSON 中附有 `continuous-use.json`，含种子、起始全文、操作路线和通过的步骤前缀。失败时保留截图和 trace，可用 `npx playwright show-trace <trace.zip>` 回看。
