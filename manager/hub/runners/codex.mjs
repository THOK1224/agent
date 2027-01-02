/** Codex Desktop app-server 客户端，每个任务独立持有写锁。 */
import fs from 'node:fs';
import { basename as path_basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runtime_bins } from '../network.mjs';
import { open_rpc, CLIENT, closest_project } from './rpc.mjs';

export function create_codex(options = {}) {
  let thread_id;
  let turn_id;
  let completion;
  let answer;
  let delta;
  const changes = new Map();

  async function _request(method, params) {
    // 原生问卷决策（requestUserInput）转交 Agent-Hub 待审批队列
    if (method === 'item/tool/requestUserInput') {
      const questions = (params.questions || []).map(q => ({
        id: q.id,
        header: q.header,
        question: q.question,
        multi_select: false,
        allow_other: Boolean(q.isOther),
        options: (q.options || []).map(o => ({
          label: o.label,
          description: o.description || '',
          recommended: /推荐|recommended/i.test(String(o.label || '')),
        })),
      }));
      const reply = await options.ask_user?.({ title: 'Codex 请求你的决定', summary: questions[0]?.question || '请回答问题以继续', questions });
      const answers = {};
      if (reply?.decision === 'answered' && reply.answers) {
        for (const q of questions) {
          const val = reply.answers[q.id];
          answers[q.id] = { answers: Array.isArray(val) ? val.map(String) : val != null ? [String(val)] : [] };
        }
      }
      return { answers };
    }

    let kind = 'mcp';
    const server = params.serverName || params.server;
    const tool = params._meta?.tool_name || params.tool;
    let target = server ? server + '/' + (tool || '*') : method;
    let summary = params.reason || params.message || target;
    if (method.includes('commandExecution')) {
      kind = 'command';
      target = [params.command].flat().join(' ') || method;
    } else if (method.includes('fileChange')) {
      kind = 'file';
      const files = params.changes || changes.get(params.itemId) || [];
      const paths = files.map(file => file.path).filter(Boolean);
      if (paths.length) {
        for (const file of new Set(paths)) {
          const decision = await options.authorize?.({ kind, target: file, operation: 'write',
            summary: params.reason || file, payload: params });
          if (!decision?.startsWith('allow_')) return { decision: 'decline' };
        }
        return { decision: 'accept' };
      }
      target = params.path || params.grantRoot || params.itemId || method;
    }
    const decision = await options.authorize?.({ kind, target, operation: kind === 'file' ? 'write' : undefined,
      summary, payload: params });
    const allow = decision?.startsWith('allow_');
    if (method === 'item/permissions/requestApproval') {
      return { permissions: allow ? params.permissions : {}, scope: 'turn' };
    }
    if (method === 'mcpServer/elicitation/request') {
      // 协议要求 mode=form 接受时返回对象 content，避免返回 null 导致 Codex 无法继续。
      return { action: allow ? 'accept' : 'decline', content: allow ? {} : null };
    }
    return { decision: allow ? 'accept' : 'decline' };
  }

  function _event(method, params) {
    if (params.threadId && thread_id && params.threadId !== thread_id) return;
    if (method === 'item/agentMessage/delta') delta += params.delta;
    if (method === 'item/started' && params.item?.type === 'fileChange') changes.set(params.item.id, params.item.changes);
    if (method === 'item/completed') changes.delete(params.item?.id);
    if (method === 'item/completed' && params.item?.type === 'agentMessage') answer = params.item.text;
    if (method === 'turn/completed') completion?.resolve(params.turn);
    options.on_event?.(method, params);
  }

  const bin = options.bin || runtime_bins(options.registry).codex;
  const rpc = open_rpc('codex', bin, ['app-server'], options, _request, _event);
  const { call } = rpc;
  async function initialize() {
    const result = await call('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: true } });
    rpc.notify('initialized', {});
    return result;
  }

  async function project(cwd) {
    const projects = [];
    let cursor;
    do {
      const page = await call('project/list', { cursor });
      projects.push(...(page.data || page.projects || []));
      cursor = page.nextCursor;
    } while (cursor);
    const match = closest_project(cwd, projects);
    const created = match || await call('project/create', { idempotencyKey: 'agent-hub:' + cwd, name: path_basename(cwd), roots: [{ path: cwd }] });
    const item = created.project || created;
    const id = item.id || item.projectId;
    if (!id) throw new Error('Codex 未返回 projectId');
    return id;
  }

  async function resume(params, expected) {
    let delay = options.retry_ms ?? 250;
    for (;;) {
      options.signal?.throwIfAborted();
      try {
        const result = await call('thread/resume', params);
        if (result.thread.id !== params.threadId ||
            (expected != null && result.thread.updatedAt !== expected)) throw new Error('THREAD_CHANGED');
        return result;
      } catch (err) {
        const detail = [err.message, err.code, JSON.stringify(err.data)].join(' ');
        if (detail.includes('THREAD_CHANGED') || !(detail.includes('WRITER_BUSY') || detail.includes('already has an active writer'))) throw err;
        await sleep(delay, undefined, { signal: options.signal });
        delay = Math.min(delay * 2, 4000);
      }
    }
  }

  async function run(task) {
    await initialize();
    const cwd = options.cwd || task.cwd;
    const project_id = await project(cwd);
    const tier = task.fast_mode == null ? undefined : task.fast_mode ? 'priority' : 'default';
    const params = { cwd, projectId: project_id, model: task.model || undefined, serviceTier: tier,
      sandbox: task.allow_edits ? 'workspace-write' : 'read-only',
      approvalPolicy: task.permission_preset === 'fast' ? 'never' : 'on-request' };
    if (task.ephemeral_native) params.ephemeral = true;
    let result;
    if (task.external_session_id) {
      params.threadId = task.external_session_id;
      result = task.fork ? await call('thread/fork', params) : await resume(params, task.expected_updated_at);
    } else {
      result = await call('thread/start', params);
    }
    thread_id = result.thread.id;
    options.on_session?.(thread_id, project_id);
    if (task.title) await call('thread/name/set', { threadId: thread_id, name: task.title });
    completion = Promise.withResolvers();
    delta = '';
    answer = '';
    const prompt_text = task.ephemeral_native && task.context
      ? `前置会话摘要\n${String(task.context).slice(-12000)}\n\n本轮请求\n${task.prompt}` : task.prompt;
    const input_items = [{ type: 'text', text: prompt_text }];
    for (const att of task.meta_json?.attachments || []) {
      if (att?.is_image && att.path && fs.existsSync(att.path)) {
        input_items.push({ type: 'localImage', path: att.path });
      }
    }
    const start = await call('turn/start', { threadId: thread_id, input: input_items,
      model: task.model || undefined, effort: task.effort || undefined, serviceTierForTurn: tier });
    turn_id = start.turn.id;
    const turn = await Promise.race([completion.promise, rpc.closed]);
    if (turn instanceof Error) throw turn;
    if (turn.error || ['failed', 'interrupted'].includes(turn.status)) throw new Error(turn.error?.message || turn.status);
    return { result: answer || delta, external_session_id: thread_id, project_id, backend: 'app-server' };
  }

  async function rename(id, name) {
    await initialize();
    return call('thread/name/set', { threadId: id, name });
  }

  async function remove(id) {
    await initialize();
    return call('thread/archive', { threadId: id });
  }

  return { initialize, project, resume, run, call, close: rpc.close, rename, remove,
    models: () => call('model/list'),
    steer: text => call('turn/steer', { threadId: thread_id, expectedTurnId: turn_id, input: [{ type: 'text', text }] }),
    stop: () => turn_id && call('turn/interrupt', { threadId: thread_id, turnId: turn_id }) };
}
