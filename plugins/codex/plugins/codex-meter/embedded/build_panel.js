// 在当前插件目录构建统计进程，不启动或改动 Codex。
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const compiler = path.join(process.env.SystemRoot || "", "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
if (process.platform !== "win32" || !fs.existsSync(compiler)) {
    console.error("找不到 64 位 .NET Framework 4.x 编译器，请在 Windows 上检查 " + compiler);
    process.exit(1);
}
execFileSync(compiler,
    ["/nologo", "/codepage:65001", "/optimize+", "/r:System.Web.Extensions.dll", "/out:meter_source.exe",
        path.join(__dirname, "..", "usage.cs"), "usage_ledger.cs", "meter_source.cs"], { cwd: __dirname, stdio: "inherit" });
console.log("Compiled meter_source.exe");
