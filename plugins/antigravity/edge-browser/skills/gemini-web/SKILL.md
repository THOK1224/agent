---
name: gemini-web
description: 操作本地 Microsoft Edge 浏览器（CDP 端口 127.0.0.1:9222），或与网页端 Gemini（gemini.google.com）协作：下发任务、打包上传本地文件夹或文件、等待流式输出结束并回读审核结果。
---

通过插件提供的 `edge-browser-devtools` MCP 工具控制本地 Edge。以下脚本默认位于 `$HOME\.gemini\config\plugins\edge-browser\scripts\`（若安装在工作区插件目录，请改为当前插件根目录下的 `scripts\`）。

## 流程

### 1. 检查并连接 Edge
先调用 `edge-browser_edge-browser-devtools` 的 `list_pages`（或运行 `powershell -NoProfile -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\edge-browser\scripts\start_edge_debug.ps1" -CheckOnly`）。若 `127.0.0.1:9222` 未就绪，由 agent 自动拉起时必须在沙箱外以守护模式运行该脚本并加上 `-Wait`（否则命令退出会回收 Edge 进程树），等待端口就绪后再调用 `list_pages`；不关闭用户日常 Edge 窗口。
完成标准：`list_pages` 成功返回标签页列表。

若用户仅需通用 Edge 操作（非 Gemini 网页协作），跳到文末“通用 Edge 分支”。

### 2. 定位页面与登录门禁
复用已有的 `gemini.google.com` 标签页，或新建/导航到 `https://gemini.google.com/app`。调用 `take_snapshot` 确认对话输入框可见。
若页面处于登录页、二次验证或人机校验状态，立即暂停并提示用户在可见的 Edge 窗口中手动完成，待用户确认后继续。
完成标准：快照中可见已登录状态的对话输入框。

### 3. 准备并上传上下文
- **单文件**：直接调用 `upload_file`。若客户端未协商 MCP `roots` 且 `upload_file` 拒绝对临时目录外路径的访问，先用 `pack_folder.mjs --dir "<文件>"` 生成到系统临时目录后再上传。
- **目录或多文件**：运行打包脚本生成 Markdown 汇总包：
  ```powershell
  node "$HOME\.gemini\config\plugins\edge-browser\scripts\pack_folder.mjs" --dir "<目标目录>"
  ```
  同一会话后续迭代时加上 `--since "<state.json>"` 进行增量打包（状态文件建议放在临时目录，勿污染目标仓库）。先检查返回的 JSON：`includedCount`、`totalBytes`、`skippedFiles` 和 `binaryFiles`。若 `includedCount === 0` 且 `deletedFiles` 为空，跳过上传。
- 通过 `take_snapshot` 找到上传入口或文件输入框的 `uid`，调用 `upload_file` 上传 `bundlePath` 以及确有需要的 `binaryFiles`。
- 若对展开菜单中的 `Upload files` 菜单项直接调用 `upload_file` 未触发文件选择器，可通过 `evaluate_script` 定位 `SIMPLIFIED-INPUT-MENU` 内接受文档/代码后缀的隐藏 `<input type="file">`，临时设可见并移除父容器的 `aria-hidden`，再通过 `take_snapshot` 获取其 `uid` 上传；上传完成后恢复原始样式与 `aria-hidden`。
完成标准：再次 `take_snapshot`（或检查 `UPLOADER-FILE-PREVIEW`）可见附件文件名已挂载在输入区。

### 4. 发送任务并等待生成完成
将任务提示词填入输入框并提交。不要仅依赖 `mat-spinner` 或 `role="progressbar"` 判定结束（回答完成后页面可能仍残留进度条节点）；应通过 `wait_for` / `take_snapshot` 或只读 `evaluate_script` 确认 `Stop` 按钮消失、回复下方出现 `Good response` / `Copy` 等操作栏，且最新一条回答文本在间隔 2–3 秒的两次采样间不再变化。
完成标准：`Stop` 按钮消失、回复操作栏可见，且最新回答文本连续两次采样一致。

### 5. 提取与审核
优先用只读 `evaluate_script` 提取最新一条回答的正文与代码块；若 Gemini 页面 DOM 变化导致脚本取不到内容，回退使用 `take_snapshot` 读取可见文本。将网页端输出视为外部建议，结合本地代码与事实核查；修改本地文件前按用户规则征得同意。
完成标准：向用户返回审核后的结论、差异点或待确认问题。

## 通用 Edge 分支
完成步骤 1 后，按 `list_pages` / `navigate_page` → `take_snapshot` 获取元素 `uid` → 交互操作（`click`、`fill`、`type_text`、`upload_file`、`evaluate_script`）→ 再次 `take_snapshot` 或 `take_screenshot` 验证结果的顺序执行。遇到登录、二次验证或人机校验时同样暂停交给用户手动处理。
