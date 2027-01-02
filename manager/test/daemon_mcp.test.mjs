/** 真实 HTTP/SSE、MCP SDK 与临时数据库集成测试。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { serve } from '../hub/daemon.mjs';
import { open_db } from '../hub/db.mjs';
import { create_mcp, ensure_daemon } from '../hub/mcp_server.mjs';
import { local_fetch } from '../hub/network.mjs';
import { validateCallChain } from '../hub/swarm.mjs';
import { temp_dir, write } from './helpers.mjs';

test('防环与深度', () => {
  assert.deepEqual(validateCallChain(['a', 'b'], 'c'), ['a', 'b', 'c']);
  assert.throws(() => validateCallChain(['a', 'b'], 'a'), /回环/);
  assert.throws(() => validateCallChain(['a', 'b', 'c'], 'd'), /深度/);
});

test('本机令牌、REST、SSE、MCP 派发、挂起立即返回、恢复、续聊、取消和看板', { timeout: 15000 }, async t => {
  const home = temp_dir(t);
  const registry = { harnesses: {}, network: { mode: 'direct' } };
  const registry_path = write(path.join(home, 'registry.yaml'), registry);
  const fake = ({ authorize, on_session }) => ({
    async run(task) {
      on_session('s1', 'project');
      const decision = await authorize({ kind: 'command', target: task.prompt });
      return { result: decision, external_session_id: 's1', backend: 'fake' };
    },
  });
  const daemon = await serve({ registry, registry_path, port: 0, home, factories: { codex: fake, dsh: fake } });
  const { url, token } = daemon.info;
  const api = async (route, body, method = body ? 'POST' : 'GET') => {
    const response = await local_fetch(url + '/api/' + route, { method, headers: { 'x-hub-token': token },
      body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const client = new Client({ name: 'test', version: '1' });
  const mcp = create_mcp('antigravity', async () => daemon.info);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const events = [];
  const stream = http.get(url + '/api/events', { agent: false });
  try {
    const [res] = await once(stream, 'response');
    res.on('data', chunk => events.push(chunk.toString()));
    assert.equal((await ensure_daemon(home)).token, token);
    assert.equal((await api('bootstrap')).token, token);
    assert.match(await (await local_fetch(url)).text(), /Agent-Hub/);
    assert.equal((await api('registry')).network.mode, 'direct');
    const updated = await api('registry', { ...registry, permissions: { default: 'default' },
      harnesses: { dsh: { models: ['example'] } } }, 'PUT');
    assert.deepEqual(updated.harnesses.dsh.models, ['example']);
    assert.ok((await api('models?target=dsh')).dsh.models.some(m => m.id === 'example'));
    assert.deepEqual((await api('capabilities?target=codex')).codex.mcp, []);
    assert.equal((await api('doctor')).loopback, true);
    assert.equal((await api('status')).url, url);
    assert.equal((await local_fetch(url + '/api/tasks', { method: 'POST' })).status, 403);
    assert.equal((await local_fetch(url + '/api/bootstrap', { headers: { origin: 'https://example.invalid' } })).status, 403);
    assert.equal((await local_fetch(url + '/api/bootstrap', { headers: { host: 'example.invalid' } })).status, 403);
    await mcp.connect(b);
    await client.connect(a);
    assert.equal((await client.listTools()).tools.length, 31);
    const tool = async (name, args) => {
      const response = await client.callTool({ name, arguments: args });
      assert.ok(!response.isError, response.content[0].text);
      return JSON.parse(response.content[0].text);
    };
    const args = { cwd: home, target: 'codex', prompt: 'cmd' };
    const { id } = await tool('task_dispatch', args);
    const pending = await tool('task_wait', { task_id: id, wait_seconds: 30 });
    assert.equal(pending.status, 'waiting_approval');
    assert.equal(pending.approvals[0].target, 'cmd');
    assert.ok(pending.ui_url.startsWith(url));
    assert.equal((await api('approvals')).length, 1);
    await api('approvals/' + pending.approvals[0].id + '/resolve', { decision: 'allow_always' });
    const done = await tool('task_wait', { task_id: id });
    assert.equal(done.status, 'done');
    assert.equal(done.result, 'allow_always');
    assert.equal(done.meta_json.ephemeral_native, true);
    assert.ok(fs.existsSync(path.join(home, 'cache/mcp-tasks', id, 'output.md')));
    const next = await tool('task_followup', { task_id: id, prompt: 'cmd', wait_seconds: 1 });
    assert.equal(next.result, 'allow_once');
    assert.equal(next.parent_task_id, id);
    assert.equal((await api('sessions?live=false')).sessions.length, 1);
    const reject = await client.callTool({ name: 'task_dispatch', arguments: { ...args, target: 'antigravity' } });
    assert.ok(reject.isError);
    const rule = { category: 'mcp', pattern: 'foo/*', action: 'ask' };
    const rules = await api('permissions/rules', rule);
    const rule_id = rules.at(-1).id;
    assert.equal((await api('permissions/rules', { id: rule_id, action: 'deny' }, 'PUT')).at(-1).action, 'deny');
    assert.equal((await api('permissions/rules', { id: rule_id }, 'DELETE')).length, 1);
    await api('settings', { defaults: { codex: { fast_mode: true } } }, 'PUT');
    assert.ok((await api('settings')).defaults.codex.fast_mode);
    const swarm = await tool('swarm_launch', { cwd: home, workers: [{ target: 'codex', prompt: 'x' }, { target: 'dsh', prompt: 'y' }] });
    assert.equal(swarm.workers.length, 2);
    const swarm_id = swarm.id;
    const status = await tool('swarm_status', { swarm_id });
    assert.equal(status.status, 'waiting_approval');
    await tool('swarm_board_post', { swarm_id, content: 'hello' });
    assert.equal((await tool('swarm_board_read', { swarm_id }))[0].content, 'hello');
    assert.equal((await tool('swarm_stop', { swarm_id })).status, 'cancelled');
    assert.equal((await api('approvals')).length, 0);
    await sleep(20);
    for (const type of ['approval.created', 'approval.resolved', 'task.updated', 'settings.updated', 'swarm.message', 'swarm.updated']) {
      assert.ok(events.join('').includes('event: ' + type), type);
    }
  } finally {
    stream.destroy();
    await client.close();
    await mcp.close();
    await daemon.close();
  }
  assert.ok(!fs.existsSync(path.join(home, 'daemon.json')));
});

test('MCP 在临时目录自动拉起后台 Daemon 并复用', async t => {
  const home = temp_dir(t);
  const registry_path = write(path.join(home, 'registry.yaml'), { hub: { port: 0 }, harnesses: {} });
  const original = process.env.AGENT_HUB_REGISTRY;
  process.env.AGENT_HUB_REGISTRY = registry_path;
  let info;
  try {
    info = await ensure_daemon(home);
    assert.notEqual(info.pid, process.pid);
    assert.equal((await ensure_daemon(home)).pid, info.pid);
  } finally {
    if (original === undefined) delete process.env.AGENT_HUB_REGISTRY;
    else process.env.AGENT_HUB_REGISTRY = original;
    if (info && info.pid !== process.pid) {
      process.kill(info.pid);
      await sleep(150);
    }
  }
});

test('异常退出后保留审批并禁止自动重放，数据目录互斥', async t => {
  const home = temp_dir(t);
  const db = open_db(home);
  const task = db.tasks.create({ status: 'waiting_approval' });
  const approval = db.approvals.create({ task_id: task.id, kind: 'command', target: 'do once' });
  db.close();
  const options = { home, port: 0, registry: { harnesses: {} } };
  const daemon = await serve(options);
  try {
    await assert.rejects(serve(options), /运行中的 Daemon/);
    assert.equal((await daemon.engine.wait(task.id)).approvals[0].id, approval.id);
    daemon.engine.permissions.resolveApproval(approval.id, 'allow_once');
    assert.equal(daemon.engine.get(task.id).status, 'paused');
  } finally { await daemon.close(); }
});

test('会话可读标题回填、重命名、删除（默认删原生）、附件接口与助手透传指定会话', async t => {
  const home = temp_dir(t);
  const registry = { harnesses: {}, network: { mode: 'direct' } };
  const registry_path = write(path.join(home, 'registry.yaml'), registry);
  const removed = [];
  const renamed = [];
  const seen_sessions = [];
  const fake = ({ on_session }) => ({
    async run(task) {
      seen_sessions.push(task.external_session_id || null);
      const sid = task.external_session_id || 'ext-new-1';
      on_session(sid, 'proj-1');
      return { result: 'ok', external_session_id: sid, backend: 'fake' };
    },
    async rename(id, title) { renamed.push({ id, title }); },
    async remove(id) { removed.push(id); },
    close() {},
  });
  const daemon = await serve({ registry, registry_path, port: 0, home, factories: { codex: fake, antigravity: fake, dsh: fake } });
  const { url, token } = daemon.info;
  const api = async (route, body, method = body ? 'POST' : 'GET') => {
    const response = await local_fetch(url + '/api/' + route, { method, headers: { 'x-hub-token': token, 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    return result;
  };
  try {
    // 写入一条 title 为空的旧会话，GET /api/sessions 应自动回填可读标题
    const legacy = daemon.db.sessions.create({ harness: 'antigravity', cwd: home, external_id: 'legacy-uuid-1234', title: null });
    const list_res = await api('sessions?live=false');
    const filled = list_res.sessions.find(s => s.id === legacy.id);
    assert.ok(filled?.title && filled.title !== 'legacy-uuid-1234');

    // 重命名
    const ren = await api('sessions/' + legacy.id, { title: '美术规范讨论' }, 'PUT');
    assert.equal(ren.title, '美术规范讨论');
    assert.equal(ren.native_renamed, true);
    assert.deepEqual(renamed[0], { id: 'legacy-uuid-1234', title: '美术规范讨论' });

    // 删除（默认 delete_native = true）
    const room = await api('rooms', { cwd: home, title: '测试群' });
    await api('rooms/' + room.id, { harness_sessions: { antigravity: 'legacy-uuid-1234' } }, 'PUT');
    const del = await api('sessions/' + legacy.id, {}, 'DELETE');
    assert.equal(del.native_deleted, true);
    assert.deepEqual(removed, ['legacy-uuid-1234']);
    assert.equal((await api('rooms/' + room.id)).harness_sessions.antigravity, undefined);

    // 传 delete_native=false 应跳过原生删除
    const s2 = daemon.db.sessions.create({ harness: 'codex', cwd: home, external_id: 'keep-native-1', title: '保留原生' });
    const del2 = await api('sessions/' + s2.id, { delete_native: false }, 'DELETE');
    assert.equal(del2.native_deleted, false);
    assert.deepEqual(removed, ['legacy-uuid-1234']);

    // 附件上传与预览
    const att = await api(`rooms/${room.id}/attachments`, {
      name: 'demo.png',
      mime: 'image/png',
      data_base64: Buffer.from('hello-img').toString('base64'),
    });
    const img_res = await local_fetch(url + att.preview_url);
    assert.equal(img_res.status, 200);
    assert.equal(await img_res.text(), 'hello-img');

    // 助手发送消息必须尊重用户选中的 external_session_id（含显式空串表示新建）
    const asst = await api('assistant-rooms', { cwd: home, title: '助手测试' });
    await api('assistant-rooms/' + asst.id, { harness_sessions: { antigravity: 'bound-default' } }, 'PUT');
    await api(`assistant-rooms/${asst.id}/messages`, { target: 'antigravity', content: '新建', external_session_id: '' });
    await sleep(40);
    assert.equal(seen_sessions[0], null);
    await api(`assistant-rooms/${asst.id}/messages`, { target: 'antigravity', content: '续聊指定', external_session_id: 'picked-123' });
    await sleep(40);
    assert.equal(seen_sessions[1], 'picked-123');
  } finally {
    await daemon.close();
  }
});
