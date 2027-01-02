/** 以内存双向流模拟 app-server 和 ACP，以真实回环端口模拟 Desktop。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import http from 'node:http';
import { create_codex } from '../hub/runners/codex.mjs';
import { create_dsh } from '../hub/runners/dsh.mjs';
import { create_antigravity, project_id_for, read_transcript } from '../hub/runners/antigravity.mjs';
import { open_db } from '../hub/db.mjs';
import { create_permissions } from '../hub/permissions.mjs';
import { temp_dir, write } from './helpers.mjs';

/* === 【第 1 层】双向协议测试区 === */

function _fake(handle) {
  const frames = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill() { child.stdout.end(); child.emit('close', 0); } });
  const send = frame => child.stdout.write(JSON.stringify(frame) + '\n');
  child.stdin.on('data', line => {
    const frame = JSON.parse(line);
    frames.push(frame);
    queueMicrotask(() => handle(frame, send));
  });
  function spawn(bin, args, options) {
    Object.assign(child, { bin, args, options });
    return child;
  }
  return { spawn, frames, child };
}

for (const harness of ['codex', 'dsh']) {
  test(harness + ' 双向 RPC、挂起与确认', { timeout: 5000 }, async t => {
    const cwd = temp_dir(t);
    const db = open_db(cwd);
    const task = db.tasks.create({ cwd, allow_edits: true, prompt: 'run', model: 'm', effort: 'high',
      fast_mode: true, call_chain_json: ['antigravity', harness] });
    const created = Promise.withResolvers();
    const permissions = create_permissions(db, (type, row) => {
      if (type === 'approval.created') created.resolve(row);
    });
    const codex = harness === 'codex';
    let prompt;
    const fake = _fake(({ id, method }, send) => {
      if (!method) {
        if (codex) {
          send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'done' } } });
          send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } });
        } else {
          send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'done' } } } });
          send({ id: prompt, result: { stopReason: 'end_turn' } });
        }
        return;
      }
      if (method === 'initialized' || method === 'session/cancel') return;
      if (method === 'turn/start' || method === 'session/prompt') {
        prompt = id;
        if (codex) send({ id, result: { turn: { id: 'turn' } } });
        send({ id: 'approval', method: codex ? 'item/commandExecution/requestApproval' : 'session/request_permission',
          params: codex ? { command: 'git status' } : { toolCall: { kind: 'execute', title: 'git status' },
            options: [{ kind: 'allow_once', optionId: 'yes' }] } });
        return;
      }
      const responses = { initialize: { protocolVersion: 1 }, 'session/new': { sessionId: 'd' },
        'project/list': { data: [{ id: 'parent', roots: [path.dirname(cwd)] }, { id: 'right', roots: [cwd] }] },
        'thread/start': { thread: { id: 'c' } }, 'model/list': { data: ['m'] } };
      send({ id, result: responses[method] || {} });
    });
    const create = codex ? create_codex : create_dsh;
    const runner = create({ task, cwd, home: cwd, bin: 'fake', spawn: fake.spawn, settings: { mode: 'manual', proxy_url: 'localhost:1' },
      authorize: req => permissions.authorize({ ...req, task_id: task.id, harness, cwd }) });
    try {
      const running = runner.run(task);
      const approval = await created.promise;
      await sleep(20);
      assert.equal(db.tasks.get(task.id).status, 'waiting_approval');
      assert.equal(fake.frames.some(f => f.id === 'approval'), false);
      assert.equal(fake.child.options.env.AGENT_HUB_TASK_ID, task.id);
      assert.equal(fake.child.options.env.AGENT_HUB_CALL_CHAIN, JSON.stringify(task.call_chain_json));
      if (codex) {
        const thread = fake.frames.find(f => f.method === 'thread/start').params;
        assert.equal(thread.projectId, 'right');
        assert.equal(thread.serviceTier, 'priority');
        assert.equal(thread.approvalPolicy, 'on-request');
        assert.equal(fake.frames.find(f => f.method === 'turn/start').params.serviceTierForTurn, 'priority');
        assert.equal(fake.child.options.env.HTTP_PROXY, 'http://localhost:1');
        await runner.steer('extra');
        assert.equal(fake.frames.at(-1).params.expectedTurnId, 'turn');
        assert.deepEqual(await runner.models(), { data: ['m'] });
      } else {
        assert.equal(fake.child.options.env.HTTPS_PROXY, undefined);
        assert.deepEqual(fake.child.args, ['fake', '--profile', 'acp']);
        assert.deepEqual(fake.frames.filter(f => f.method === 'session/set_config_option').map(f => f.params.configId),
          ['model', 'reasoning_effort']);
      }
      permissions.resolve_approval(approval.id, 'allow_once');
      assert.equal((await running).result, 'done');
      const reply = fake.frames.find(f => f.id === 'approval').result;
      assert.deepEqual(reply, codex ? { decision: 'accept' } : { outcome: { outcome: 'selected', optionId: 'yes' } });
      if (!codex) assert.equal(fake.frames.at(-1).method, 'session/close');
    } finally { runner.close(); db.close(); }
  });
}

test('Codex 建项目、写锁退避及 THREAD_CHANGED', async () => {
  let count = 0;
  const fake = _fake(({ method, id }, send) => {
    if (method === 'project/list') send({ id, result: { data: [] } });
    else if (method === 'project/create') send({ id, result: { project: { id: 'new' } } });
    else if (!count++) send({ id, error: { message: 'WRITER_BUSY' } });
    else send({ id, result: { thread: { id: 'id', updatedAt: 123 } } });
  });
  const runner = create_codex({ spawn: fake.spawn, retry_ms: 1, settings: { mode: 'direct' } });
  try {
    assert.equal(await runner.project(process.cwd()), 'new');
    await assert.rejects(runner.resume({ threadId: 'id' }, 122), /THREAD_CHANGED/);
    assert.equal(count, 2);
  } finally { runner.close(); }
});

test('Codex fork、关闭 Fast 和多文件审批逐项检查', async () => {
  const targets = [];
  const fake = _fake(({ method, id }, send) => {
    if (method === 'initialized') return;
    if (!method) {
      send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
      return;
    }
    if (method === 'project/list') send({ id, result: { data: [{ id: 'p', path: process.cwd() }] } });
    else if (method === 'thread/fork') send({ id, result: { thread: { id: 'fork' } } });
    else if (method === 'turn/start') {
      send({ id, result: { turn: { id: 't' } } });
      send({ method: 'item/started', params: { item: { type: 'fileChange', id: 'files',
        changes: [{ path: 'ok' }, { path: 'denied' }] } } });
      send({ id: 'file', method: 'item/fileChange/requestApproval', params: { itemId: 'files' } });
    } else send({ id, result: {} });
  });
  const runner = create_codex({ spawn: fake.spawn, settings: { mode: 'direct' }, authorize(request) {
    targets.push(request.target);
    return request.target === 'ok' ? 'allow_once' : 'deny';
  } });
  try {
    const result = await runner.run({ cwd: process.cwd(), external_session_id: 'old', fork: true,
      fast_mode: false, permission_preset: 'fast', title: 'fork title', prompt: 'question' });
    assert.equal(result.external_session_id, 'fork');
    assert.deepEqual(targets, ['ok', 'denied']);
    assert.equal(fake.frames.at(-1).result.decision, 'decline');
    const params = fake.frames.find(f => f.method === 'thread/fork').params;
    assert.equal(params.serviceTier, 'default');
    assert.equal(params.approvalPolicy, 'never');
    assert.equal(fake.frames.find(f => f.method === 'thread/name/set').params.name, 'fork title');
  } finally { runner.close(); }
});

test('ACP bridge-acp 会话列表、续聊、取消与拒绝', async t => {
  const home = temp_dir(t);
  write(path.join(home, 'profiles/bridge-acp/package.json'), {});
  let prompt;
  const fake = _fake(({ method, id }, send) => {
    if (!method) send({ id: prompt, result: { stopReason: 'end_turn' } });
    else if (method === 'session/prompt') {
      prompt = id;
      send({ id: 'req', method: 'session/request_permission', params: { toolCall: { title: 'foo' },
        options: [{ kind: 'reject_once', optionId: 'no' }] } });
    } else if (method !== 'session/cancel') send({ id, result: { protocolVersion: 1 } });
  });
  const runner = create_dsh({ home, spawn: fake.spawn, settings: { mode: 'direct' }, authorize: () => 'deny' });
  try {
    await runner.run({ external_session_id: 'old', cwd: home, prompt: 'go' });
    await runner.list(home);
    runner.stop();
    assert.equal(fake.child.args.at(-1), 'bridge-acp');
    assert.equal(fake.frames.find(f => f.method === 'session/resume').params.sessionId, 'old');
    assert.equal(fake.frames.find(f => f.id === 'req').result.outcome.optionId, 'no');
    assert.equal(fake.frames.at(-1).method, 'session/cancel');
  } finally { runner.close(); }
});

/* === 【第 2 层】Desktop 与 CLI 测试区 === */
test('Desktop 发现、最长路径、四个接口、轮询与摘要续聊', async t => {
  const home = temp_dir(t);
  const cwd = path.join(home, 'repo');
  for (const [id, folderUri] of [['a', 'file:///o%3A/VS%20Code'], ['b', 'file:///o%3A/VS%20Code/child'],
    ['current', new URL('file:///' + cwd.replaceAll('\\', '/')).href]]) {
    write(path.join(home, 'config/projects', id + '.json'), { projectId: id, projectResources: { resources: [{ folderUri }] } });
  }
  assert.equal(project_id_for(home, 'O:\\VS Code\\child\\sub'), 'b');
  assert.equal(project_id_for(home, 'O:\\VS Code\\child2'), 'a');
  let calls = 0;
  const received = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    received.push({ headers: req.headers, body: JSON.parse(raw), path: req.url });
    const runState = req.url.endsWith('GetConversation') && ++calls > 1 ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING';
    res.end(JSON.stringify({ conversationId: 'x', state: { runState } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  write(path.join(home, 'antigravity/daemon/hub_local.json'), { pid: process.pid, httpPort: server.address().port, csrfToken: 't' });
  const rows = [{ type: 'PLANNER_RESPONSE', status: 'DONE', text: 'old' },
    { type: 'PLANNER_RESPONSE', status: 'DONE', content: [{ text: 'answer' }] },
    { role: 'assistant', status: 'RUNNING', text: 'ignore' }];
  write(path.join(home, 'antigravity/brain/x/.system_generated/logs/transcript.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  const runner = create_antigravity({ home, bin: '', env: {}, poll_ms: 1 });
  await runner.list({});
  const result = await runner.run({ cwd, prompt: 'continue', external_session_id: 'old', context: 'first' });
  await runner.update({ conversationId: 'x' });
  assert.equal(result.result, 'answer');
  assert.equal(result.metadata.continued_via_context, true);
  assert.equal(received[1].headers['x-antigravity-csrf-token'], 't');
  assert.equal(received[1].body.projectId, 'current');
  assert.match(received[1].body.prompt[0].text, /first/);
  assert.equal(calls, 2);
  assert.equal(received.at(-1).path, '/product.v1.ConversationService/UpdateConversation');
});

test('agy 原生续聊、effort 与代理注入', async t => {
  const home = temp_dir(t);
  let invocation;
  const runner = create_antigravity({ home, env: { AGENT_HUB_AGY_BIN: 'fake-agy' },
    settings: { mode: 'manual', proxy_url: '127.0.0.1:9999' },
    spawn(bin, args, opts) {
      invocation = { bin, args, opts };
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      queueMicrotask(() => {
        child.stdout.end('{"type":"result","result":"ok","conversationId":"session"}\n');
        child.emit('close', 0);
      });
      return child;
    } });
  const reply = await runner.run({ cwd: home, prompt: 'x', external_session_id: 'session', effort: 'high' });
  assert.equal(invocation.bin, 'fake-agy');
  assert.deepEqual(invocation.args, ['-p', 'x', '--output-format', 'stream-json', '--conversation', 'session', '--effort', 'high']);
  assert.equal(invocation.opts.env.HTTPS_PROXY, 'http://127.0.0.1:9999');
  assert.equal(reply.result, 'ok');
});

test('read_transcript 优先读取 transcript_full.jsonl 避免截断，无则回退 transcript.jsonl', t => {
  const home = temp_dir(t);
  write(path.join(home, 'antigravity/brain/full1/.system_generated/logs/transcript.jsonl'),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', text: 'short\n<truncated 1573 bytes>' }));
  write(path.join(home, 'antigravity/brain/full1/.system_generated/logs/transcript_full.jsonl'),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', text: '```text\ncomplete body\n```\n\n**结论**' }));
  assert.equal(read_transcript(home, 'full1'), '```text\ncomplete body\n```\n\n**结论**');

  write(path.join(home, 'antigravity/brain/onlycompact/.system_generated/logs/transcript.jsonl'),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', text: 'fallback reply' }));
  assert.equal(read_transcript(home, 'onlycompact'), 'fallback reply');
});
