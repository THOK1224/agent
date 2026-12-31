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
        [10, 70, null, null, null, 27000], [30, 70, null, null, null, 27000],
        [10, 70, null, null, null, 27000], [50, 50, null, null, null, 27000], undefined
    ]);
    assert.equal(results[4]._total.value, 27000);
    assert.match(results[0][ids[0]][0].detail, /已用 100 \/ 1,000/);
});

test("按轮计算输出，重复快照和跨会话继承的用量只记一次", t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "用量账本 "));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const folder = path.join(home, "sessions");
    const archive = path.join(home, "archived_sessions");
    fs.mkdirSync(folder);
    fs.mkdirSync(archive);
    const id = randomUUID(), child = randomUUID();
    const timestamp = new Date().toISOString();
    const event = (payload, type = "event_msg") => JSON.stringify({ timestamp, type, payload }) + "\n";
    const meta = (id, extra) => event({ id, ...extra }, "session_meta");
    const start = event({ type: "task_started", turn_id: "one" });
    const end = event({ type: "task_complete", turn_id: "one", duration_ms: 2000 });
    const usage = (total, output, cached = 80) => event({ type: "token_count", info: {
        model_context_window: 1000,
        total_token_usage: { total_tokens: total, output_tokens: output },
        last_token_usage: { input_tokens: 100, cached_input_tokens: cached, output_tokens: 20, total_tokens: 120 }
    } });
    const query = (key = id) => JSON.parse(execFileSync(path.join(__dirname, "../embedded/meter_source.exe"), [], {
        input: key + "\n", encoding: "utf8", windowsHide: true, env: { ...process.env, CODEX_HOME: home }
    }));
    const base = "rollout-" + id + ".jsonl";
    const original = path.join(folder, base);
    fs.writeFileSync(original, meta(id) + start + usage(120, 20) + end + start + usage(120, 20) +
        usage(240, 40) + usage(360, 60) + usage(360, 60) + end);
    fs.copyFileSync(original, path.join(archive, base));
    fs.writeFileSync(path.join(archive, "rollout-" + child + ".jsonl"),
        meta(child, { forked_from_id: id, history_base: { thread_id: id, end_byte_offset: 200 } }) +
        start + usage(480, 80, 0) + end);
    assert.deepEqual(query()[id].map(row => row.value), [12, null, null, 80, 20, 480]);
    assert.deepEqual(query(child)[child].map(row => row.value), [12, null, null, 0, 10, 480]);
    const next = path.join(folder, "rollout-" + randomUUID() + ".jsonl");
    fs.writeFileSync(next, meta(id, { history_base: { thread_id: id, end_byte_offset: 300 } }) +
        start + usage(480, 80, 33) + end + '{"partial":');
    fs.utimesSync(next, new Date(), new Date(Date.now() + 10000));
    assert.deepEqual(query()[id].map(row => row.value), [12, null, null, 33, 10, 600]);
    assert.equal(query("*")._total.value, 600);
    fs.unlinkSync(path.join(archive, "rollout-" + child + ".jsonl"));
    assert.equal(query()._total.value, 600);
    const ledger = JSON.parse(fs.readFileSync(path.join(home, "codex-meter", "usage.json"), "utf8"));
    assert.deepEqual(Object.values(ledger).sort(), [120, 120, 360]);
});

test("超过 64 条会话也计入累计量", t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "全部会话 "));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const folder = path.join(home, "sessions");
    fs.mkdirSync(folder);
    const timestamp = new Date().toISOString();
    for (let n = 0; n < 70; n++) {
        const id = randomUUID();
        fs.writeFileSync(path.join(folder, "rollout-" + id + ".jsonl"),
            JSON.stringify({ timestamp, type: "session_meta", payload: { id } }) + "\n" +
            JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count",
                info: { total_token_usage: { total_tokens: 200 } } } }) + "\n");
    }
    const result = execFileSync(path.join(__dirname, "../embedded/meter_source.exe"), [], {
        input: "*\n", encoding: "utf8", windowsHide: true, env: { ...process.env, CODEX_HOME: home }
    });
    assert.equal(JSON.parse(result)._total.value, 14000);
});
