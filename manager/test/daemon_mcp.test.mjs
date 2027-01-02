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
