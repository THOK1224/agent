# Codex 余量

在 Windows 商店版 Codex 的输入框上方显示上下文、5 小时额度和每周额度的剩余百分比。单击白底用量区可查看剩余 Token 和本地重置时间。切换聊天后，组件按当前会话 ID 重新读取统计。账号额度在同一账号下共享。

**只想看白底余量区，完成第 1、2 步即可。** 第 3 步用于在 Codex 的插件列表中注册用量查询技能。单独注册技能不会在桌面端加载白底组件。

## 1. 在新电脑上编译

需要 64 位 Windows、商店版 Codex（应用包 `OpenAI.Codex`）、Node.js 20 或更高版本、Windows Script Host 和 .NET Framework 4.x。先用原版客户端完成登录。已验证的商店包版本为 `26.1218.6710.0`，桌面端升级后可能需要适配页面结构。

从 [agent 仓库](https://github.com/THOK1224/agent) 下载或克隆源码，在仓库根目录打开 PowerShell。下面的命令不依赖指定盘符。

```powershell
$market = (Resolve-Path .\plugins\codex).Path
$meter = Join-Path $market 'plugins\codex-meter'
$pkg = Get-AppxPackage -Name OpenAI.Codex
$cli = Join-Path $pkg.InstallLocation 'app\resources\codex.exe'
node --version
node "$meter\embedded\build_panel.js"
node --test "$meter\tests\usage_test.js"
```

看到 `Compiled meter_source.exe` 和测试通过后即可使用。无需 `npm install`。测试用临时会话数据，不打开客户端。仓库不提供预编译的 EXE，也不包含账号、会话或客户端副本。

## 2. 打开桌面端

1. 等当前任务结束，从系统托盘**完全退出** Codex。只点关闭窗口可能会保留后台进程。
2. 双击本目录的 [start_original.vbs](start_original.vbs)。它会启动本机安装的商店应用，沿用当前 Windows 用户的 Codex 配置。可以在自己的电脑上为这个文件创建快捷方式。
3. 打开一条有用量记录的本地会话，检查输入框上方的白底余量区。切换到另一条会话，检查剩余 Token 是否随之变化。

同一进程仍在运行时，可以从原图标重新打开窗口。**完全退出后要再次用 `start_original.vbs` 启动。** 直接从商店原图标首次启动不会加载组件。想恢复普通显示时，完全退出再用原图标启动即可。

组件通过启动时建立的本机调试管道访问 Codex 页面，不开放网络调试端口，不改安装包或登录入口。管道能操作应用页面，请只运行自己信任的源码。统计程序读取 `%CODEX_HOME%\sessions`，未设置时使用 `%USERPROFILE%\.codex\sessions`。不需要复制其他电脑的登录文件。

## 3. 可选，注册本地插件

在第 1 步的 PowerShell 窗口中执行。请先编译，再注册，确保安装缓存包含统计程序。

```powershell
& $cli plugin marketplace add $market
& $cli plugin add codex-meter@agent-local
& $cli plugin list --marketplace agent-local --json
```

确认 `codex-meter@agent-local` 的 `installed` 和 `enabled` 都是 `true`。如果已经通过这个仓库注册了同路径的 `agent-local`，可以跳过第一条命令。已有 `codex-meter@codex-meter-local` 的电脑无需重复安装。

只安装此插件无需运行全仓库的 `agent-mgr.cmd sync`。该命令会同步多套工具，且仓库的 `registry.yaml` 包含原电脑的绝对路径。

## 常见问题

| 情况 | 处理方式 |
| --- | --- |
| 双击后没有白底组件 | 检查托盘里是否已有 Codex 进程。完全退出后再运行脚本。仍失败时，从第 1 步的 PowerShell 窗口执行 `node "$meter\embedded\original.js"` 查看报错。 |
| 找不到应用执行别名 | 确认安装了商店版 Codex，并在 Windows 的“应用执行别名”中检查 `chatgpt-desktop.exe`。 |
| 提示缺少编译器或程序 | 检查 `%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`。确认 Node.js 在 PATH 中，再运行第 1 步。 |
| 余量显示“—” | 暂无可用的本地统计，或已过重置时间。等待客户端写入下一条用量记录。 |
| 更新或卸载 | 更新前完全退出客户端，拉取代码并重新编译。若已注册，使用 `& $cli plugin remove codex-meter@agent-local` 移除缓存，更新时再执行第 3 步的安装命令。保留其他插件共用的市场。 |
