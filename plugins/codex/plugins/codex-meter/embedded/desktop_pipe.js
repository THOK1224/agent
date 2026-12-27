// 仅连接由本启动器创建的 Codex 进程。通信使用父子进程管道，不监听网络端口。
const { spawn } = require("node:child_process");
const path = require("node:path");

function start_client(testing = false, installed = null) {
    const exe = installed ? installed.exe : path.join(__dirname, "app", "ChatGPT.exe");
    const profile = installed ? installed.profile : path.join(__dirname, "profile");
    const args = ["--remote-debugging-pipe"];
    if (profile) args.unshift("--user-data-dir=" + profile);
    // 通过 Windows 应用别名启动时，沿用清单内的可执行文件名，避免按别名另建配置目录。
    const program = installed?.program || exe;
    const child = spawn(exe, args, { argv0: program, cwd: path.dirname(program), windowsHide: testing,
        stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    const pending = new Map();
    let counter = 0;
    let buffer = "";
    child.stdio[4].setEncoding("utf8");
    child.stdio[4].on("data", chunk => {
        const messages = (buffer + chunk).split("\0");
        buffer = messages.pop();
        for (const message of messages) {
            const { id, result, error } = JSON.parse(message);
            const task = pending.get(id);
            if (!task) continue;
            pending.delete(id);
            clearTimeout(task.timer);
            if (error) task.reject(new Error(error.message));
            else task.resolve(result);
        }
    });
    function _close() {
        for (const task of pending.values()) {
            clearTimeout(task.timer);
            task.reject(new Error("客户端已退出"));
        }
        pending.clear();
    }
    child.stdio[3].on("error", _close);
    child.once("exit", _close);

    function send(method, params = {}, sessionId) {
        return new Promise((resolve, reject) => {
            if (child.exitCode != null) return reject(new Error("客户端已退出"));
            const id = ++counter;
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error("等待客户端超时 " + method));
            }, 7000);
            pending.set(id, { resolve, reject, timer });
            child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
        });
    }

    async function pages() {
        const { targetInfos } = await send("Target.getTargets");
        return targetInfos.filter(t => t.type === "page" && /^app:\/\/-\/index\.html(?:[?#]|$)/.test(t.url));
    }

    async function evaluate(session, expression) {
        const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true }, session);
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
    }

    return { child, send, pages, evaluate };
}

module.exports = { start_client };
