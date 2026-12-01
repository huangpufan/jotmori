# 容易误判的编辑与测试结果

## 测试桥断连

浏览器等待本机服务启动时，先看请求是否发到了回环地址。环境代理可能接管 localhost 探活；Markdown 基准会为子进程设置 `NO_PROXY` 和 `no_proxy`。直接启动 Playwright 时，确保两者包含 `127.0.0.1,localhost`。[基准入口](../scripts/benchmark-markdown.mjs)（`5c9899e`）

探活成功后出现 `ECONNRESET`，还要看测试桥响应。桥在 HTTP/1.1 的健康检查和成功数据响应中显式返回 `Connection: close`，避免客户端复用已关闭的连接。改桥或另写测试入口时保留这一条件，再查真实保存路径。[测试桥](../tests/server.py)（`34524b5`）

在 WSL2 宿主机同时运行大量会创建/销毁网络命名空间的无关进程时，Chromium 可能因收到宿主机 Netlink 变更而中止回环请求并报 `net::ERR_NETWORK_CHANGED`。可在隔离回环命名空间内执行基准（`unshare -r -n bash -c 'ip link set lo up && ...'`），无需改动任何测试超时或断言。若 WSL2 宿主机虚拟磁盘（`/tmp`）存在高并发 I/O 争用导致测试桥 SQLite `synchronous=FULL` 偶发刷盘超时，运行基准时可设置 `TMPDIR=/dev/shm` 将临时测试库置于内存盘（仍执行真实 `test_driver` 与 `synchronous=FULL`，不放宽断言超时）。在 WSL2 调用 `powershell.exe` 或运行交叉编译的 Windows 单元测试 `.exe` 时务必附加 `< /dev/null`，避免标准输入互操作挂起。

## 阅读区混入表单控件

原始 Markdown 可包含 `<textarea>`、`<form>`、`<dialog>` 或 `<label>`。如果它们留在阅读 DOM，笔记作者就能插入一个看似编辑器原生输入区或弹窗的控件。阅读区会移除外来按钮、选择框、弹窗、标签等表单与交互控件，input 仅保留禁用的 checkbox；内联样式、`popover`、`tabindex`、编辑器源范围属性和可能遮蔽 DOM 名称或宿主壳层元素的保留 `id`/`name`（DOM Clobbering）一并清除，普通安全锚点保留。基准可调用生产入口 `sanitizeReadingFragment(html, purifier)`，传入绑定到测试 DOM 的 DOMPurify 实例。校验时既要检查危险元素、事件属性和危险地址被清除，也要检查普通格式、代码字面量及 GFM 禁用复选框能保留；全删会让安全用例失去意义。产品的任务切换由编辑器处理。[清理入口](../src/editor/html.ts) · [反例与保留样本](../tests/markdown-bench-regression.test.ts)

## 极深嵌套使窗口失去响应

深层列表会在同步解析中反复拆解缩进，密集未闭合强调也可能耗尽预览时间。对触及保护条件的输入，退回可编辑的字面原文，保留换行与再次打开后的内容。普通围栏代码中的标记仍按代码处理。改动解析入口时，分别检查解析耗时、真实编辑器打开和保存重开。[进入解析前的判断](../src/editor/safe-marked.ts) · [浏览器覆盖](../tests/markdown-spec-conformance.spec.ts)

## 同一个解析器得出两套分数

编辑器将 Chromium 建树后的语义 DOM 与官方样本逐项比，外部 T1 对普通文本空白的归一化及 GFM 分母不同。当前差异及可移除条件由[Marked 差异清单](../src/editor/marked-fixes.md)维护。比较版本时还要区分解析结果与为局部编辑保留的阅读 DOM 分块。
