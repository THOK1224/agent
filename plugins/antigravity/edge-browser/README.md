# Edge Browser & Gemini Web (`edge-browser`)

独立 Antigravity 插件：复用本地安装的 `chrome-devtools-mcp` 连接本机 Microsoft Edge（CDP `127.0.0.1:9222`），配套独立调试配置启动脚本、本地文件夹筛选/打包脚本和 `gemini-web` Skill。

## 目录结构

```text
edge-browser/
├── package.json
├── plugin.json
├── mcp_config.json
├── README.md
├── scripts/
│   ├── start_edge_debug.ps1   # 检查或启动带 CDP 9222 端口的独立 Edge
│   └── pack_folder.mjs        # 本地目录筛选、Markdown 汇总打包与增量检测
└── skills/
    └── gemini-web/
        └── SKILL.md           # 网页端 Gemini 协作与通用 Edge 操控流程
```

## 首次使用

1. 运行启动脚本拉起独立调试版 Edge（不会关闭你日常使用的 Edge 窗口）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\edge-browser\scripts\start_edge_debug.ps1"
   ```
   仅检查端口状态可加 `-CheckOnly`；若 Edge 安装在非标准路径，可传 `-EdgePath "<msedge.exe>"` 或设置环境变量 `EDGE_EXE`。默认使用持久化目录 `%LOCALAPPDATA%\AntigravityEdgeProfile`。如果由 agent 在工具内自动拉起保活，需在守护模式下加 `-Wait`（用户在自己终端手动运行无需此参数）。
2. 在弹出的 Edge 窗口中手动登录 Google 账号并确认能打开 `https://gemini.google.com/app`。登录态会保留在该独立目录中，后续无需重复登录。

## 所需权限与授权方式

本插件**不会**直接写入或提供全局 `config.json` 模板。不同电脑上的 `%USERPROFILE%\.gemini\config\config.json` 保存各自的本机设置与权限记录，由 Antigravity 原子管理，不应手动编辑或跨机直接覆盖；在新电脑首次触发相关工具时，通过 Antigravity UI 弹窗按需点「允许 / 始终允许」即可。

使用本插件涉及的权限清单与最小权限做法：

1. **插件启用权限**：在 Antigravity 插件管理页启用 `edge-browser`。
2. **MCP 工具调用权限**：放行 `edge-browser_edge-browser-devtools` 提供的浏览器工具（导航、标签页选择、快照、点击、输入、上传、脚本执行等）。
3. **终端执行权限（可按需拆分）**：
   - 运行 `pack_folder.mjs` 打包本地目录只需要默认沙箱内终端权限。
   - 若要由 agent 自动检查或拉起本地调试版 Edge，需要允许 `start_edge_debug.ps1` 在沙箱外以守护模式运行（加 `-Wait`）。
   - 最小权限替代：由用户自己在外部终端或桌面快捷方式提前运行 `start_edge_debug.ps1`（不加 `-Wait`），agent 只需调用 MCP 工具，无需沙箱外终端权限。
4. **本地文件与端口范围**：
   - 文件读取：仅读取待打包或待上传的目录/文件。
   - 文件写入：仅写入独立浏览器配置目录 `%LOCALAPPDATA%\AntigravityEdgeProfile` 和打包输出目录 `%TEMP%\edge-gemini-bundles\`（可由 `--out` / `--since` 覆盖）。
   - 本地端口：仅监听与访问本机回环地址 `127.0.0.1:9222`，不对局域网开放。如需改用其它端口，请同步修改启动参数 `-Port` 与 `mcp_config.json` 中的 `--browserUrl`。
5. **账号与校验边界**：Google 登录、二次验证和人机校验必须由用户在可见的 Edge 窗口中手动完成，自动化流程不得绕过。

## 跨电脑迁移与环境要求

- **前置依赖**：
  - Windows（脚本为 PowerShell 5.1+ 语法）
  - Microsoft Edge（`start_edge_debug.ps1` 自动探测 `Program Files`、`Program Files (x86)`、`%LOCALAPPDATA%`、注册表 `App Paths` 与 `PATH`，也可通过 `-EdgePath` 或 `EDGE_EXE` 指定）
  - Node.js `>= 20.19` 且 `node` 命令在 `PATH` 中
- **迁移步骤**：
  1. 将整个 `edge-browser` 目录复制到目标电脑的 `%USERPROFILE%\.gemini\config\plugins\edge-browser\`（`mcp_config.json` 使用 `${PLUGIN_ROOT}`，无需改用户名或盘符）。
  2. 若迁移时未包含 `node_modules`，在目标电脑的插件目录中执行：
     ```powershell
     npm install --no-audit --no-fund
     ```
  3. 在目标电脑的 Antigravity 插件页确认 `edge-browser` 已启用。
  4. 在目标电脑运行一次 `start_edge_debug.ps1` 并手动登录 Google 账号。登录态保存在各自的 `%LOCALAPPDATA%\AntigravityEdgeProfile` 中，不随插件目录跨机同步。
  5. 首次使用时在 Antigravity 授权弹窗中按需放行上述权限即可。

## 常用打包命令 (`pack_folder.mjs`)

仅使用 Node 内置模块，默认输出到系统临时目录 `%TEMP%\edge-gemini-bundles\`，不污染工作区；二进制文件不写入 Markdown，而是列在 stdout JSON 的 `binaryFiles` 中供单独上传。

```powershell
# 全量打包目录
node "$HOME\.gemini\config\plugins\edge-browser\scripts\pack_folder.mjs" --dir "D:\path\to\project"

# 增量打包（仅包含新增/变更文件，并在头部列出已删除文件）
node "$HOME\.gemini\config\plugins\edge-browser\scripts\pack_folder.mjs" --dir "D:\path\to\project" --since "$env:TEMP\edge-gemini-bundles\project.state.json"

# 限定后缀并只查看清单（不写文件）
node "$HOME\.gemini\config\plugins\edge-browser\scripts\pack_folder.mjs" --dir "D:\path\to\project" --include ".c,.h,.md" --manifest-only
```

可用参数：`--dir`（必填）、`--out`、`--include`、`--exclude`、`--max-file-kb`（默认 `256`）、`--max-total-kb`（默认 `2048`）、`--since`、`--manifest-only`。

说明：`chrome-devtools-mcp` 在客户端未协商 MCP `roots` 时，默认仅允许读取/写入系统临时目录。`pack_folder.mjs` 默认把汇总包写入系统临时目录，可直接配合 `upload_file` 使用。如需直接上传任意目录文件，可在调用方配置中追加 `--workspace=<目录>`。

## 其它本地 harness 复用

Codex 或其它支持 stdio MCP 的本地 harness 可直接复用同一个 `chrome-devtools-mcp` 入口连接本机 Edge（将 `<USER_HOME>` 替换为目标电脑的用户目录路径）：

```json
{
  "mcpServers": {
    "edge-browser-devtools": {
      "command": "node",
      "args": [
        "<USER_HOME>\\.gemini\\config\\plugins\\edge-browser\\node_modules\\chrome-devtools-mcp\\out\\Default\\gen\\src\\bin\\chrome-devtools-mcp.js",
        "--browserUrl=http://127.0.0.1:9222"
      ]
    }
  }
}
```
