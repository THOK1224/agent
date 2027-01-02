/** 任务生命周期、会话归属与运行时控制。 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { create_permissions, preset_for } from './permissions.mjs';
import { create_worktree, worktree_diff, apply_worktree, discard_worktree } from './worktree.mjs';
import { create_swarm, validate_call_chain } from './swarm.mjs';
import { create_codex } from './runners/codex.mjs';
import { create_dsh } from './runners/dsh.mjs';
import { create_antigravity } from './runners/antigravity.mjs';
import { append_message, build_room_context, mark_room_seen, capture_git_checkpoint, get_room } from './rooms.mjs';
import { save_mcp_task_cache } from './cache.mjs';

const RUNNERS = { codex: create_codex, dsh: create_dsh, antigravity: create_antigravity };
const HARNESS_LABELS = { codex: 'Codex', antigravity: 'Antigravity', dsh: 'DSH' };
const FINISHED = ['done', 'failed', 'cancelled'];

function _fmt_short_time(iso) {
  const d = iso ? new Date(iso) : new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function derive_session_title(task, home) {
  const explicit = String(task?.title || '').trim();
  if (explicit) return explicit.slice(0, 60);
  const cleaned = String(task?.prompt || '')
    .replace(/^@(codex|antigravity|dsh|反重力)\s+/i, '')
    .split(/\r?\n/)[0]
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length >= 4) return cleaned.slice(0, 28);
  let prefix = '';
  if (task?.room_id && home) {
    try {
      const room = get_room(home, task.room_id, { base_dir: task.meta_json?.room_base_dir });
      if (room?.title && room.title !== '新会话') prefix = room.title.slice(0, 16);
    } catch { /* 忽略不存在的房间 */ }
  }
  const label = prefix || HARNESS_LABELS[task?.to_harness] || task?.to_harness || '会话';
  return `${label} · ${cleaned ? cleaned + ' · ' : ''}${_fmt_short_time(task?.created_at)}`;
}

/* === 【第 1 层】任务状态与策略区 === */
export function create_engine(db, registry, url, factories = {}) {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const active = new Map();
  const settings = () => ({ network: registry.network || {}, permissions: registry.permissions || {},
    defaults: registry.hub?.defaults || {}, ...db.settings.list() });

  function emit(type, row) {
    events.emit('event', type, row);
    if (type === 'task.updated') {
      events.emit(row.id, row);
      if (row.swarm_id) swarm.refresh(row.swarm_id);
    }
  }

  const permissions = create_permissions(db, emit, () => registry.permissions);
  const swarm = create_swarm(db, { dispatch, validate, stop, emit });

  // 异常退出时保留未决审批，其他没有存活 Runner 的任务显式暂停。
  for (const status of ['queued', 'running', 'waiting_approval']) {
    for (const task of db.tasks.list({ status })) {
      const waiting = db.approvals.list({ task_id: task.id, status: 'pending' }).length > 0;
      _update(task.id, { status: waiting ? 'waiting_approval' : 'paused', error: 'Daemon 已重启，原运行时连接已断开' });
    }
  }

  function get(id) {
    const task = db.tasks.get(id);
    if (!task) throw new Error('任务不存在');
    return task;
  }

  function _update(id, patch) {
    const row = db.tasks.update(id, { ...patch, last_activity: new Date().toISOString() });
    if (patch.status) db.task_events.create({ task_id: id, type: 'status', message: patch.status });
    emit('task.updated', row);
    return row;
  }

  function validate(input) {
    const { target, cwd, prompt, from_harness, parent_task_id } = input;
    if (!Object.hasOwn(RUNNERS, target) || !path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory() ||
        !prompt?.trim()) throw new Error('需要有效的 target、绝对路径 cwd 和 prompt');
    if (input.swarm_id != null && !db.swarms.get(input.swarm_id)) throw new Error('Swarm 不存在');
    if (from_harness && !Object.hasOwn(RUNNERS, from_harness)) throw new Error('未知 caller');
    const parent = parent_task_id ? get(parent_task_id) : null;
    const chain = parent?.call_chain_json || input.call_chain || (from_harness ? [from_harness] : []);
    if (from_harness && chain.at(-1) !== from_harness) throw new Error('调用链与 caller 不匹配');
    const next = validate_call_chain(chain, target, registry.hub?.max_depth ?? 2);
    const preset = preset_for(permissions.config(), { harness: target, cwd, permission_preset: input.permission_preset });
    return { parent, next, preset };
  }

  function dispatch(input, previous) {
    const { next, parent, preset } = validate(input);
    const id = randomUUID();
    const { target, cwd, title, prompt, swarm_id, from_harness, room_id, room_base_dir } = input;
    const context_mode = input.context_mode || 'smart';
    const is_assistant_room = Boolean(room_base_dir);
    const attachments = Array.isArray(input.attachments) ? input.attachments.filter(a => a?.path) : [];
    const ephemeral_native = input.ephemeral_native !== undefined
      ? Boolean(input.ephemeral_native)
      : Boolean(from_harness && !room_id && input.keep_native_session !== true);
    const defaults = settings().defaults?.[target] || {};
    let exclude_seq = null;
    if (room_id && !previous) {
      const checkpoint = from_harness ? null : capture_git_checkpoint(cwd);
      const msg_data = from_harness
        ? { role: 'handoff', from_harness, target, content: prompt, status: 'running', attachments }
        : { role: 'user', target, content: prompt, status: 'done', attachments, checkpoint };
      const appended = append_message(db.home, room_id, msg_data, { base_dir: room_base_dir });
      exclude_seq = appended.message.seq;
      if (is_assistant_room) {
        emit('workflow.assistant.message', { ...appended.message, workflow_id: input.workflow_id || null });
        emit('workflow.assistant.room', { ...appended.meta, workflow_id: input.workflow_id || null });
      } else {
        emit('room.message', appended.message);
        emit('room.updated', appended.meta);
      }
    }
    const room_ctx = room_id
      ? build_room_context(db.home, room_id, target, {
          mode: context_mode,
          has_session: Boolean(input.external_session_id),
          exclude_seq,
          base_dir: room_base_dir,
        })
      : { prefix: '', latest_seq: 0 };
    const att_prefix = attachments.length
      ? `[用户附件]\n${attachments.map(a => `- ${a.name || path.basename(a.path)}: ${a.path}`).join('\n')}`
      : '';
    const ctx_prefix = [input.system_prefix, room_ctx.prefix, att_prefix].filter(Boolean).join('\n\n');
    const exec_prompt = ctx_prefix ? `${ctx_prefix}\n\n${prompt}` : undefined;
    const row = { id, parent_task_id: previous?.id || parent?.id,
      root_task_id: previous?.root_task_id || parent?.root_task_id || id, swarm_id, room_id: room_id || null, from_harness,
      to_harness: target, cwd: path.resolve(cwd), title, prompt, allow_edits: input.allow_edits === true,
      isolate: input.isolate === true, model: input.model ?? defaults.model, effort: input.effort ?? defaults.effort,
      fast_mode: input.fast_mode ?? defaults.fast_mode, permission_preset: preset,
      call_chain_json: next, external_session_id: input.external_session_id,
      meta_json: { round: (previous?.meta_json.round || 0) + 1,
        context_mode,
        ephemeral_native,
        keep_native_session: input.keep_native_session === true,
        attachments: attachments.length ? attachments : undefined,
        room_base_dir: room_base_dir || undefined,
        workflow_id: input.workflow_id || undefined,
        workflow_run_id: input.workflow_run_id || undefined,
        workflow_node_id: input.workflow_node_id || undefined,
        room_exec_prompt: exec_prompt,
        room_cursor_seq: room_ctx.latest_seq || 0,
        cross_workspace: previous?.meta_json.cross_workspace ?? Boolean(parent && path.relative(parent.cwd, cwd)) } };
    // 隔离续聊沿用同一个工作树，只有最新一轮能应用或丢弃补丁。
    const task = db.transaction(() => {
      if (previous?.worktree_path) {
        row.isolate = true;
        row.worktree_path = previous.worktree_path;
        row.worktree_branch = previous.worktree_branch;
        const { worktree_id, base, run_cwd } = previous.meta_json;
        Object.assign(row.meta_json, { worktree_id, base, run_cwd });
        db.tasks.update(previous.id, { worktree_path: null, worktree_branch: null,
          meta_json: { ...previous.meta_json, continued_by: id } });
      }
      return db.tasks.create(row);
    });
    if (previous?.worktree_path) emit('task.updated', get(previous.id));
    const control = { abort: new AbortController() };
    active.set(id, control);
    emit('task.updated', task);
    control.promise = Promise.resolve().then(() => _run(task, control, input));
    return task;
  }

  function followup(id, input) {
    const task = get(id);
    if (!input.prompt?.trim()) throw new Error('缺少续聊内容');
    if (![...FINISHED, 'paused'].includes(task.status) || active.has(id)) throw new Error('当前任务不可续聊');
    const was_ephemeral = Boolean(task.meta_json?.ephemeral_native);
    if (!was_ephemeral && !task.external_session_id) throw new Error('当前任务不可续聊');
    if (task.meta_json.round >= (registry.hub?.max_rounds ?? 8)) throw new Error('达到续聊轮数上限');
    if (task.meta_json.continued_by) throw new Error('请从最新的隔离任务续聊 ' + task.meta_json.continued_by);
    return dispatch({ ...task, ...input, target: task.to_harness, cwd: task.cwd, from_harness: task.from_harness,
      parent_task_id: undefined, call_chain: task.call_chain_json.slice(0, -1),
      external_session_id: was_ephemeral ? undefined : task.external_session_id,
      ephemeral_native: was_ephemeral ? true : undefined,
      context: task.prompt + '\n' + (task.result || '') }, task);
  }

  /* === 【第 2 层】Runner 调度区 === */
  async function _run(task, control, input) {
    const { id, to_harness: harness, cwd, permission_preset } = task;
    const signal = control.abort.signal;
    const authorize = request => {
      if (signal.aborted) return Promise.resolve('cancelled');
      if (!task.allow_edits && request.kind === 'file' && request.operation !== 'read') return Promise.resolve('deny');
      return permissions.authorize({ ...request, task_id: id, harness, cwd, permission_preset });
    };
    try {
      signal.throwIfAborted();
      _update(id, { status: 'running' });
      if (task.from_harness) {
        const decision = await authorize({ kind: 'network_handoff', target: harness,
          depth: task.call_chain_json.length - 1, cross_workspace: task.meta_json.cross_workspace,
          summary: task.from_harness + ' → ' + harness + ' ' + cwd });
        if (!decision.startsWith('allow_')) throw new Error('派发未获批准');
      }
      signal.throwIfAborted();
      if (task.isolate && !task.worktree_path) task = _update(id, create_worktree(task, db.home));
      function on_session(external_id, project_id) {
        if (!external_id || signal.aborted) return;
        const row = db.sessions.list({ harness, external_id })[0];
        const next_title = row?.title || derive_session_title(task, db.home);
        const data = { harness, cwd, external_id, project_id, title: next_title, last_task_id: id };
        if (row) db.sessions.update(row.id, data);
        else db.sessions.create(data);
        _update(id, { external_session_id: external_id });
      }
      function on_event(type, payload) {
        if (signal.aborted) return;
        const event = db.task_events.create({ task_id: id, type, payload_json: payload });
        emit('task.event', event);
        input.on_node_event?.(event);
        if (type === 'item/completed' || type === 'session/update') _update(id, { steps: get(id).steps + 1 });
      }
      const ask_user = request => {
        if (signal.aborted) return Promise.resolve({ decision: 'cancelled', answers: {}, note: '' });
        const { promise } = permissions.request_questionnaire({ ...request, task_id: id, harness, cwd });
        return promise;
      };
      const factory = factories[harness] || RUNNERS[harness];
      control.runner = factory({ registry, settings: settings(), cwd: task.meta_json.run_cwd || cwd, task,
        authorize, ask_user, on_event, on_session, signal });
      const runner_prompt = task.meta_json?.room_exec_prompt || task.prompt;
      const response = await control.runner.run({ ...task, prompt: runner_prompt,
        ephemeral_native: Boolean(task.meta_json?.ephemeral_native), fork: input.fork, context: input.context,
        expected_updated_at: input.expected_updated_at });
      signal.throwIfAborted();
      if (response.external_session_id !== get(id).external_session_id) on_session(response.external_session_id, response.project_id);
      const summary = task.isolate ? worktree_diff(task).summary : null;
      const finished = _update(id, { status: 'done', result: response.result, backend: response.backend, diff_summary: summary,
        meta_json: { ...task.meta_json, ...response.metadata } });
      if (task.meta_json?.ephemeral_native && !task.meta_json?.workflow_run_id) {
        try { save_mcp_task_cache(db.home, finished, db.task_events.list({ task_id: id })); }
        catch { /* 缓存写入失败不影响主任务结果 */ }
      }
      if (task.room_id) {
        try {
          const room_base_dir = task.meta_json?.room_base_dir;
          const duration_ms = Math.max(0, Date.now() - Date.parse(task.created_at));
          const appended = append_message(db.home, task.room_id, {
            role: 'assistant',
            harness,
            from_harness: task.from_harness || null,
            model: task.model || null,
            effort: task.effort || null,
            fast_mode: task.fast_mode ?? null,
            task_id: id,
            external_session_id: response.external_session_id || task.external_session_id || null,
            status: 'done',
            content: response.result || '',
            duration_ms,
          }, { base_dir: room_base_dir });
          const seen_meta = mark_room_seen(db.home, task.room_id, harness, appended.message.seq,
            response.external_session_id || task.external_session_id || null, { base_dir: room_base_dir });
          if (room_base_dir) {
            emit('workflow.assistant.message', { ...appended.message, workflow_id: task.meta_json?.workflow_id || null });
            emit('workflow.assistant.room', { ...(seen_meta || appended.meta), workflow_id: task.meta_json?.workflow_id || null });
          } else {
            emit('room.message', appended.message);
            emit('room.updated', seen_meta || appended.meta);
          }
        } catch { /* 群聊记录写入异常不影响主任务状态 */ }
      }
      void finished;
    } catch (err) {
      if (!signal.aborted) {
        const failed = _update(id, { status: 'failed', error: err.message });
        if (task.meta_json?.ephemeral_native && !task.meta_json?.workflow_run_id) {
          try { save_mcp_task_cache(db.home, failed, db.task_events.list({ task_id: id })); }
          catch { /* 忽略 */ }
        }
        if (task.room_id) {
          try {
            const room_base_dir = task.meta_json?.room_base_dir;
            const appended = append_message(db.home, task.room_id, {
              role: 'assistant',
              harness,
              from_harness: task.from_harness || null,
              model: task.model || null,
              effort: task.effort || null,
              fast_mode: task.fast_mode ?? null,
              task_id: id,
              external_session_id: get(id).external_session_id || null,
              status: 'failed',
              content: '',
              error: err.message,
              duration_ms: Math.max(0, Date.now() - Date.parse(task.created_at)),
            }, { base_dir: room_base_dir });
            if (room_base_dir) {
              emit('workflow.assistant.message', { ...appended.message, workflow_id: task.meta_json?.workflow_id || null });
              emit('workflow.assistant.room', { ...appended.meta, workflow_id: task.meta_json?.workflow_id || null });
            } else {
              emit('room.message', appended.message);
              emit('room.updated', appended.meta);
            }
          } catch { /* 忽略 */ }
        }
      }
    } finally {
      permissions.cancel_task_approvals(id);
      control.runner?.close?.();
      active.delete(id);
    }
  }

  /* === 【第 3 层】外部控制区 === */
  function stop(id) {
    const row = get(id);
    if (FINISHED.includes(row.status)) return row;
    const control = active.get(id);
    control?.abort.abort();
    permissions.cancel_task_approvals(id);
    if (control?.runner) {
      const runner = control.runner;
      Promise.resolve(runner.stop?.()).catch(() => {}).finally(() => runner.close?.());
      setTimeout(() => { if (active.has(id)) runner.close?.(); }, 1500).unref();
    }
    return _update(id, { status: 'cancelled' });
  }

  function steer(id, text) {
    const runner = active.get(id)?.runner;
    if (!runner?.steer || get(id).status !== 'running' || !text?.trim()) throw new Error('当前任务不支持插话');
    return runner.steer(text);
  }

  function patch(id, action) {
    const task = get(id);
    if (!FINISHED.includes(task.status) || active.has(id) || !task.worktree_path) throw new Error('没有可处理的隔离补丁');
    if (action === 'apply') apply_worktree(task);
    else if (action === 'discard') discard_worktree(task);
    else throw new Error('无效的补丁操作');
    return _update(id, { worktree_path: null, worktree_branch: null, meta_json: { ...task.meta_json, action } });
  }

  function resume_paused(id, note = '') {
    const task = get(id);
    const prompt = note?.trim()
      ? `审批/决策已完成：${note.trim()}。请据此继续执行未完成的任务。`
      : '审批已通过，请继续执行此前暂停的任务。';
    return followup(id, { prompt });
  }

  async function wait(id, seconds = 20, { wait_for_approval = false } = {}) {
    const ready = row => FINISHED.includes(row.status) || row.status === 'paused' || (!wait_for_approval && row.status === 'waiting_approval');
    if (!ready(get(id)) && seconds > 0) {
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer);
          events.off(id, changed);
          resolve();
        };
        const changed = row => { if (ready(row)) finish(); };
        const timer = setTimeout(finish, Math.min(seconds, 45) * 1000);
        events.on(id, changed);
      });
    }
    const row = get(id);
    if (row.status !== 'waiting_approval') return row;
    const approvals = db.approvals.list({ task_id: id, status: 'pending' }).map(
      ({ id, kind, target, summary }) => ({ id, kind, target, summary }));
    return { ...row, approvals, ui_url: url + '/#approvals' };
  }

  async function close() {
    const controls = [...active.values()];
    for (const id of active.keys()) stop(id);
    await Promise.allSettled(controls.map(c => c.promise));
  }

  function stop_room_tasks(room_id) {
    const stopped = [];
    for (const [id] of active) {
      const row = db.tasks.get(id);
      if (row?.room_id === room_id && !FINISHED.includes(row.status)) {
        stop(id);
        stopped.push(id);
      }
    }
    return stopped;
  }

  return { dispatch, followup, resume_paused, stop, stop_room_tasks, steer, wait, patch, get, events, emit, permissions, swarm, settings, close };
}
