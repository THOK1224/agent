/** 工作流图调度、双向通信打断、缓存区裁剪、助手群聊与 MCP 工具测试。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { serve } from '../hub/daemon.mjs';
import { create_mcp } from '../hub/mcp_server.mjs';
import { local_fetch } from '../hub/network.mjs';
import { save_mcp_task_cache, list_cache, read_cache_item, delete_cache_item, clear_cache } from '../hub/cache.mjs';
import { temp_dir, write } from './helpers.mjs';

async function _wait_for(fn, timeout_ms = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout_ms) {
    const val = await fn();
    if (val) return val;
    await sleep(25);
  }
  throw new Error('等待超时');
}

async function _setup(t, fake_factory) {
  let daemon;
  t.after(() => daemon?.close());
  const home = temp_dir(t);
  const registry_path = write(path.join(home, 'registry.yaml'), 'harnesses: {}\nnetwork: {mode: direct}\npermissions: {default: fast}\n');
  daemon = await serve({
    registry_path,
    home,
    port: 0,
    factories: { codex: fake_factory, dsh: fake_factory, antigravity: fake_factory },
  });
  const { url, token } = daemon.info;
  async function api(route, method = 'GET', body) {
    const res = await local_fetch(url + '/api/' + route, {
      method,
      headers: { origin: url, 'content-type': 'application/json', 'x-hub-token': token },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const val = await res.json();
    assert.equal(res.status, 200, JSON.stringify(val));
    return val;
  }
  return { daemon, home, url, token, api };
}

test('缓存区写入、读取、20 条上限裁剪与清理', async t => {
  const home = temp_dir(t);
  for (let i = 1; i <= 23; i++) {
    save_mcp_task_cache(home, {
      id: 'task-' + String(i).padStart(2, '0'),
      to_harness: 'codex',
      cwd: home,
      prompt: 'p' + i,
      result: 'out-' + i,
      status: 'done',
    }, [{ type: 'status', message: 'done' }]);
    await sleep(5);
  }
  const listed = list_cache(home);
  assert.equal(listed.mcp_tasks.length, 20);
  const detail = read_cache_item(home, 'mcp_tasks', 'task-23');
  assert.equal(detail.output, 'out-23');
  delete_cache_item(home, 'mcp_tasks', 'task-23');
  assert.equal(list_cache(home).mcp_tasks.length, 19);
  clear_cache(home);
  assert.equal(list_cache(home).mcp_tasks.length, 0);
});

test('单项目多工作流 CRUD、助手多会话群聊与权限继承', async t => {
  const seen = [];
  const fake = ({ task }) => ({
    async run(run_task) {
      seen.push({
        id: task.id,
        permission_preset: run_task.permission_preset,
        ephemeral_native: run_task.ephemeral_native,
        room_id: task.room_id,
      });
      return { result: 'ok:' + run_task.title, external_session_id: 'nat-' + task.id };
    },
  });
  const { home, api } = await _setup(t, fake);
  const wf1 = await api('workflows', 'POST', { cwd: home, name: '流程A', template: 'blank', assistant_permission_preset: 'strict' });
  const wf2 = await api('workflows', 'POST', { cwd: home, name: '流程B', template: 'parallel_review' });
  assert.equal((await api('workflows?cwd=' + encodeURIComponent(home))).length, 2);

  // 助手多会话群聊（保持原生会话）
  const rooms = await api(`workflows/${wf1.id}/assistant-rooms`);
  assert.equal(rooms.length, 1);
  const room2 = await api(`workflows/${wf1.id}/assistant-rooms`, 'POST', { title: '架构讨论' });
  await api(`workflows/${wf1.id}/assistant-rooms/${room2.id}`, 'PUT', { title: '重构草案' });
  const sent = await api(`workflows/${wf1.id}/assistant-rooms/${room2.id}/messages`, 'POST', { target: 'antigravity', content: '帮我加节点' });
  await _wait_for(async () => (await api(`workflows/${wf1.id}/assistant-rooms/${room2.id}`)).messages.length >= 2);
  const asst_call = seen.find(s => s.id === sent.task.id);
  assert.equal(asst_call.ephemeral_native, false);

  // 运行工作流：节点默认继承助手 strict 权限且使用隔离会话
  const run = await api(`workflows/${wf1.id}/run`, 'POST', { input: '目标X' });
  await _wait_for(async () => (await api(`workflows/runs/${run.id}`)).status === 'done');
  const node_call = seen.find(s => !s.room_id);
  assert.equal(node_call.ephemeral_native, true);
  assert.equal(node_call.permission_preset, 'strict');

  await api(`workflows/${wf1.id}/assistant-rooms/${room2.id}`, 'DELETE');
  assert.equal((await api(`workflows/${wf1.id}/assistant-rooms`)).length, 1);
  await api(`workflows/${wf2.id}`, 'DELETE');
  assert.equal((await api('workflows?cwd=' + encodeURIComponent(home))).length, 1);
});

test('人工确认通过/打回、动态路由与下游向上游通信返工', { timeout: 15000 }, async t => {
  const counts = {};
  const prompts = [];
  const fake = ({ task }) => ({
    async run(run_task) {
      const nid = task.meta_json?.workflow_node_id || 'x';
      counts[nid] = (counts[nid] || 0) + 1;
      prompts.push({ nid, prompt: run_task.prompt });
      return { result: `${nid}#${counts[nid]}`, external_session_id: 's-' + task.id };
    },
  });
  const { home, api } = await _setup(t, fake);
  const wf = await api('workflows', 'POST', {
    cwd: home,
    name: '确认与回流测试',
    nodes: [
      { id: 'start', type: 'start', title: '开始', x: 0, y: 0 },
      { id: 'plan', type: 'agent', title: '规划', harness: 'codex', route_mode: 'agent', max_revisions: 2, x: 200, y: 0 },
      { id: 'gate', type: 'review', title: '确认', x: 400, y: 0 },
      { id: 'opt', type: 'agent', title: '可选分支', harness: 'dsh', x: 400, y: 200 },
      { id: 'out', type: 'output', title: '输出', x: 600, y: 0 },
    ],
    edges: [
      { id: 'e1', from: 'start', to: 'plan' },
      { id: 'e2', from: 'plan', to: 'gate' },
      { id: 'e3', from: 'plan', to: 'opt' },
      { id: 'e4', from: 'gate', to: 'out' },
    ],
  });

  const run = await api(`workflows/${wf.id}/run`, 'POST', { input: '做导出' });
  await _wait_for(async () => (await api(`workflows/runs/${run.id}`)).nodes.gate.status === 'waiting_review');

  // 打回人工卡点，应唤醒上游 plan 修订一次
  await api(`workflows/runs/${run.id}/nodes/gate/input`, 'POST', { action: 'reject', message: '补充异常处理', sender: 'user' });
  await _wait_for(async () => (await api(`workflows/runs/${run.id}`)).nodes.plan.revisions >= 1 && (await api(`workflows/runs/${run.id}`)).nodes.gate.status === 'waiting_review');
  assert.ok(counts.plan >= 2);
  assert.ok(prompts.some(p => p.nid === 'plan' && p.prompt.includes('补充异常处理')));

  // 通过后推进到输出完成
  await api(`workflows/runs/${run.id}/nodes/gate/input`, 'POST', { action: 'approve', sender: 'user' });
  const done = await _wait_for(async () => {
    const r = await api(`workflows/runs/${run.id}`);
    return r.status === 'done' ? r : null;
  });
  assert.match(done.nodes.out.output, /plan#/);
});

test('工作流 MCP 工具组完整注册与运行期通信打断重规划', { timeout: 15000 }, async t => {
  let active_resolve;
  let calls = 0;
  const fake = ({ task, signal }) => ({
    async run(run_task) {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
          active_resolve = () => resolve({ result: 'never', external_session_id: 's1' });
        });
      }
      return { result: 'replanned:' + run_task.prompt.includes('接口字段变更'), external_session_id: 's2' };
    },
  });
  const { daemon, home } = await _setup(t, fake);
  const client = new Client({ name: 'wf-test', version: '1' });
  const mcp = create_mcp('antigravity', async () => daemon.info);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(b);
  await client.connect(a);
  try {
    const tools = (await client.listTools()).tools.map(x => x.name);
    for (const name of ['workflow_list', 'workflow_get', 'workflow_create', 'workflow_save', 'workflow_delete',
      'workflow_run', 'workflow_status', 'workflow_stop', 'workflow_read_cache', 'workflow_node_input',
      'workflow_node_message', 'workflow_route']) {
      assert.ok(tools.includes(name), '缺少 MCP 工具: ' + name);
    }
    const call = async (name, args) => {
      const r = await client.callTool({ name, arguments: args });
      assert.ok(!r.isError, r.content[0].text);
      return JSON.parse(r.content[0].text);
    };
    const wf = await call('workflow_create', { cwd: home, name: 'MCP流程', template: 'blank' });
    const run = await call('workflow_run', { workflow_id: wf.id, input: '开始' });
    await _wait_for(() => Boolean(active_resolve));
    await call('workflow_node_message', { run_id: run.id, target_node_id: 'step1', message: '接口字段变更', interrupt: true, priority: 'P1' });
    const finished = await _wait_for(async () => {
      const st = await call('workflow_status', { run_id: run.id });
      return st.status === 'done' ? st : null;
    });
    assert.equal(finished.nodes.step1.output, 'replanned:true');
    const cached = await call('workflow_read_cache', { kind: 'workflow_runs', id: run.id, node_id: 'step1' });
    assert.equal(cached.nodes.step1.output, 'replanned:true');
    assert.ok(fs.existsSync(path.join(home, 'cache/workflow-runs', run.id, 'run.json')));
  } finally {
    active_resolve?.();
    await client.close();
    await mcp.close();
  }
});

test('start_node_id 局部返工继承上游产物，工作流与助手会话解耦', { timeout: 15000 }, async t => {
  const ran = [];
  const fake = ({ task }) => ({
    async run(run_task) {
      const nid = task.meta_json?.workflow_node_id || 'x';
      ran.push({ nid, prompt: run_task.prompt });
      return { result: `${nid}-out-${ran.length}`, external_session_id: 's-' + task.id };
    },
  });
  const { home, api } = await _setup(t, fake);
  const wf = await api('workflows', 'POST', {
    cwd: home,
    name: '返工测试流',
    nodes: [
      { id: 'start', type: 'start', title: '开始', x: 0, y: 0 },
      { id: 'a', type: 'agent', title: '上游A', harness: 'codex', x: 200, y: 0 },
      { id: 'b', type: 'agent', title: '中游B', harness: 'codex', x: 420, y: 0 },
      { id: 'out', type: 'output', title: '输出', x: 640, y: 0 },
    ],
    edges: [
      { id: 'e1', from: 'start', to: 'a' },
      { id: 'e2', from: 'a', to: 'b', cx: 360, cy: 120 },
      { id: 'e3', from: 'b', to: 'out' },
    ],
  });
  assert.equal(wf.edges[1].cx, 360);
  const r1 = await api(`workflows/${wf.id}/run`, 'POST', { input: 'init' });
  await _wait_for(async () => (await api(`workflows/runs/${r1.id}`)).status === 'done');
  assert.equal(ran.filter(x => x.nid === 'a').length, 1);

  // 从 b 开始局部返工：不应重跑 a，且 b 应收到 a 的上次产出
  ran.length = 0;
  const r2 = await api(`workflows/${wf.id}/run`, 'POST', { start_node_id: 'b' });
  const done2 = await _wait_for(async () => {
    const st = await api(`workflows/runs/${r2.id}`);
    return st.status === 'done' ? st : null;
  });
  assert.equal(ran.filter(x => x.nid === 'a').length, 0);
  assert.equal(ran.filter(x => x.nid === 'b').length, 1);
  assert.ok(ran[0].prompt.includes('a-out-1'));
  assert.equal(done2.nodes.a.status, 'done');

  // 删除工作流不应删除独立归属工作区的助手会话
  const room = await api('assistant-rooms', 'POST', { cwd: home, title: '共享助手' });
  await api(`workflows/${wf.id}`, 'DELETE');
  const remaining = await api('assistant-rooms?cwd=' + encodeURIComponent(home));
  assert.ok(remaining.some(r => r.id === room.id));
});

test('allow_task 后续全部允许与 ask_user_questionnaire 决策问卷', { timeout: 15000 }, async t => {
  const seen = [];
  const fake = ({ authorize, task }) => ({
    async run() {
      const d1 = await authorize({ kind: 'command', target: 'cmd1' });
      const d2 = await authorize({ kind: 'command', target: 'cmd2' });
      seen.push({ id: task.id, d1, d2 });
      return { result: d1 + ',' + d2, external_session_id: 's-' + task.id };
    },
  });
  const { daemon, home, api } = await _setup(t, fake);
  await api('settings', 'PUT', { permissions: { default: 'default' } });
  const task = await api('tasks', 'POST', { target: 'codex', cwd: home, prompt: 'run' });
  const [ap1] = await _wait_for(async () => {
    const list = await api('approvals');
    return list.length ? list : null;
  });
  await api(`approvals/${ap1.id}/resolve`, 'POST', { decision: 'allow_task' });
  const finished = await api(`tasks/${task.id}/wait`, 'POST', { wait_seconds: 5 });
  assert.equal(finished.result, 'allow_task,allow_once');

  // 问卷 MCP 调用：先创建问卷，提交回答后立即返回用户答案
  const client = new Client({ name: 'q-test', version: '1' });
  const mcp = create_mcp('antigravity', async () => daemon.info);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(b);
  await client.connect(a);
  try {
    const pending_call = client.callTool({
      name: 'ask_user_questionnaire',
      arguments: {
        title: '选择方案',
        cwd: home,
        wait_seconds: 10,
        questions: [{
          id: 'arch',
          header: '架构',
          question: '使用哪种方案？',
          options: [
            { label: '方案 A', description: '最轻量', recommended: true },
            { label: '方案 B', description: '功能多' },
          ],
        }],
      },
    });
    const [q] = await _wait_for(async () => {
      const list = await api('approvals');
      const hit = list.find(x => x.kind === 'questionnaire');
      return hit ? [hit] : null;
    });
    await api(`approvals/${q.id}/resolve`, 'POST', { decision: 'answered', answers: { arch: '方案 A' }, note: '按推荐执行' });
    const tool_res = await pending_call;
    const parsed = JSON.parse(tool_res.content[0].text);
    assert.equal(parsed.status, 'answered');
    assert.equal(parsed.answers.arch, '方案 A');
    assert.equal(parsed.note, '按推荐执行');
  } finally {
    await client.close();
    await mcp.close();
  }
});
