// 在临时 CODEX_HOME 里验证会话切换、同账号额度和缺失数据，不启动 Codex。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("按指定会话读取上下文，按账号共享最新额度", t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "余量测试 "));
    const folder = path.join(home, "sessions", "2026", "01", "01");
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.mkdirSync(folder, { recursive: true });
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    ids.slice(0, 3).forEach((id, i) => {
        const timestamp = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
        const meta = { id, source: "vscode", creator_account_id: i === 2 ? "b" : "a" };
        const info = { model_context_window: 1000, last_token_usage: { total_tokens: 100 + i * 200 },
            total_token_usage: { total_tokens: 9000 } };
        const rate_limits = { limit_id: "codex",
            primary: { window_minutes: 10080, used_percent: 12, resets_at: 1 },
            secondary: { window_minutes: 300, used_percent: 10 + i * 20, resets_at: 4102444800 } };
        fs.writeFileSync(path.join(folder, "rollout-" + id + ".jsonl"),
            JSON.stringify({ timestamp, type: "session_meta", payload: meta }) + "\n" +
            JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count", info, rate_limits } }) + "\n");
    });
    const requests = [ids[0], ids[1], ids[0], ids[2], ids[3]];
    const output = execFileSync(path.join(__dirname, "../embedded/meter_source.exe"), [], {
        input: requests.join("\n") + "\n", encoding: "utf8", windowsHide: true,
        env: { ...process.env, CODEX_HOME: home }
    });
    const results = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(results.length, requests.length);
    assert.deepEqual(results.map((r, i) => r[requests[i]]?.map(row => row.value)), [
        [90, 70, null], [70, 70, null], [90, 70, null], [50, 50, null], undefined
    ]);
    assert.deepEqual(results[4], {});
});
