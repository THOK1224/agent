// 从注册的商店应用获取当前版本的程序路径，保留 Windows 包身份与原版窗口名称。
const path = require("node:path");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { start_meter } = require("./launch");

function installed_client() {
    const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const location = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
        "Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation"
    ], { windowsHide: true, encoding: "utf8", timeout: 15000 }).trim();
    const exe = path.join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps",
        "OpenAI.Codex_2p2nqsd0c76g0", "chatgpt-desktop.exe");
    const program = path.join(location, "app", "ChatGPT.exe");
    // Windows 执行别名是重解析点。existsSync 尝试跟随它，会误报文件不存在。
    if (!path.isAbsolute(location) || !fs.lstatSync(exe, { throwIfNoEntry: false }) || !fs.existsSync(program)) {
        throw new Error("未找到商店版 Codex 或其应用执行别名");
    }
    return { exe, program };
}

if (require.main === module) {
    const { client, was_connected } = start_meter(false, installed_client());
    client.child.once("error", () => { process.exitCode = 1; });
    client.child.once("exit", code => {
        if (code !== 0) process.exitCode = 1;
        else if (!was_connected()) {
            console.log("启动请求被已有客户端接收，未连接新页面。");
            process.exitCode = 2;
        }
    });
}

module.exports = { installed_client };
