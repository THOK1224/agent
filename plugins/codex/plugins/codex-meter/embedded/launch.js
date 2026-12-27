// 管理已连接的主页面。窗口重载后自动重新装载，切换时先清除旧数字再按 ID 查询。
const { start_client } = require("./desktop_pipe");
const { install_panel } = require("./usage_panel");
const { spawn } = require("node:child_process");
const path = require("node:path");
const readline = require("node:readline");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

function start_meter(testing = false, installed = null) {
    const client = start_client(testing, installed);
    const sessions = new Map();
    const source = spawn(path.join(__dirname, "meter_source.exe"), [], {
        windowsHide: true, stdio: ["pipe", "pipe", "ignore"]
    });
    let closing = false, connected = false;
    const lines = readline.createInterface({ input: source.stdout });
    source.stdin.on("error", () => source.stdin.destroy());
    client.child.once("exit", () => source.stdin.end());
    const install = "(" + install_panel.toString() + ")()";
    const poll = 'typeof window.codex_meter_refresh==="function"?window.codex_meter_refresh():null';

    async function _update(page) {
        let state = sessions.get(page.targetId);
        if (!state) {
            const { sessionId } = await client.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
            connected = true;
            state = { sessionId, key: "", readAt: 0 };
            sessions.set(page.targetId, state);
        }
        const session = state.sessionId;
        let ids = await client.evaluate(session, poll);
        if (!ids) {
            ids = await client.evaluate(session, install);
            state.readAt = 0;
        }
        if (!Array.isArray(ids)) return;
        const key = [...new Set(ids.filter(id => typeof id === "string" && /^[\da-f-]{36}$/i.test(id)))].join(",");
        const changed = key !== state.key;
        state.key = key;
        if (!key || (!changed && Date.now() - state.readAt < 1800)) return;
        if (source.exitCode != null || !source.stdin.writable) throw new Error("统计进程已退出");
        const next = once(lines, "line");
        source.stdin.write(key + "\n");
        const [data] = await next;
        // 返回时再次由页面核对会话 ID，防止快速连续切换后填入其他会话的统计。
        await client.evaluate(session, "window.codex_meter_refresh(" + JSON.stringify(JSON.parse(data)) + ")");
        state.readAt = Date.now();
    }

    async function _loop() {
        let pages = [], next_scan = 0;
        while (!closing && client.child.exitCode == null && !client.child.signalCode) {
            try {
                if (Date.now() >= next_scan) {
                    pages = await client.pages();
                    for (const key of sessions.keys()) {
                        if (!pages.some(p => p.targetId === key)) sessions.delete(key);
                    }
                    next_scan = Date.now() + 2000;
                }
                for (const page of pages) {
                    if (closing) break;
                    try { await _update(page); }
                    catch (error) {
                        if (/session.*not found|target.*closed/i.test(error.message)) sessions.delete(page.targetId);
                        else if (testing && !closing) console.warn(error.message.slice(0, 150));
                    }
                }
            } catch (error) {
                if (testing) console.warn(error.message.slice(0, 150));
                next_scan = 0;
            }
            await delay(360);
        }
    }
    _loop();
    return { client, sessions, was_connected() { return connected; }, stop_polling() { closing = true; } };
}

if (require.main === module) start_meter();
module.exports = { start_meter };
