/** 一行一帧的双向 JSON-RPC。服务端审批独立等待，不阻塞其余帧。 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { child_env } from '../network.mjs';

export const CLIENT = { name: 'agent-hub', version: '1.0.0' };

export function runner_env(harness, options) {
  const hub = options.registry?.hub;
  const base = { ...(options.env || process.env), ...hub?.env, ...hub?.harness_env?.[harness] };
  const env = child_env(harness, options.settings || options.registry, base);
  if (options.task) {
    env.AGENT_HUB_TASK_ID = options.task.id;
    const chain = Array.isArray(options.task.call_chain_json) ? JSON.stringify(options.task.call_chain_json) : options.task.call_chain_json || '[]';
    env.AGENT_HUB_CALL_CHAIN = chain;
    if (options.task.room_id) env.AGENT_HUB_ROOM_ID = options.task.room_id;
    const meta = options.task.meta_json || {};
    if (meta.workflow_id) env.AGENT_HUB_WORKFLOW_ID = meta.workflow_id;
    if (meta.workflow_run_id) env.AGENT_HUB_WORKFLOW_RUN_ID = meta.workflow_run_id;
    if (meta.workflow_node_id) env.AGENT_HUB_WORKFLOW_NODE_ID = meta.workflow_node_id;
  }
  return env;
}

export function closest_project(cwd, projects) {
  let best;
  let length = -1;
  for (const project of projects) {
    const roots = project.roots || project.workspaceRoots || [project.root || project.path || project.cwd || project.rootPath];
    for (const entry of roots) {
      const root = typeof entry === 'string' ? entry : entry?.path;
      if (!root) continue;
      const is_win = /^[a-z]:/i.test(root) || /^[a-z]:/i.test(cwd);
      const api = is_win ? path.win32 : path;
      const lhs = is_win ? api.resolve(root).toLowerCase() : api.resolve(root);
      const rhs = is_win ? api.resolve(cwd).toLowerCase() : api.resolve(cwd);
      const relative = api.relative(lhs, rhs);
      if (api.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + api.sep)) continue;
      if (lhs.length > length) {
        best = project;
        length = lhs.length;
      }
    }
  }
  return best;
}

export function open_rpc(harness, bin, args, options, on_request, on_event) {
  const child = (options.spawn || spawn)(bin, args, {
    cwd: options.cwd, env: runner_env(harness, options), windowsHide: true, stdio: 'pipe',
  });
  const pending = new Map();
  const closed = Promise.withResolvers();
  let error;
  let stderr = '';
  let sequence = 0;

  function _fail(err) {
    if (error) return;
    error = err;
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
    closed.resolve(err);
  }

  function _send(frame) {
    if (!error) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  function call(method, params = {}) {
    if (error) return Promise.reject(error);
    const id = ++sequence;
    const waiter = Promise.withResolvers();
    pending.set(id, waiter);
    _send({ id, method, params });
    return waiter.promise;
  }

  child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
  child.stdin.on('error', _fail);
  child.on('error', _fail);
  child.on('close', code => _fail(new Error(harness + ' 已退出 (' + code + ') ' + stderr)));
  createInterface({ input: child.stdout }).on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      // 忽略子进程或第三方插件写入 stdout 的非 JSON-RPC 诊断日志
      stderr = (stderr + '\n[stdout] ' + trimmed).slice(-2048);
      return;
    }
    try {
      const { method, id, params, result, error: fault } = frame;
      if (method && id != null) {
        Promise.resolve().then(() => on_request(method, params || {})).then(
          reply => _send({ id, result: reply }),
          err => _send({ id, error: { code: -32603, message: err.message } })
        );
      } else if (method) {
        on_event(method, params || {});
      } else if (pending.has(id)) {
        const waiter = pending.get(id);
        pending.delete(id);
        if (fault) waiter.reject(Object.assign(new Error(fault.message), { code: fault.code, data: fault.data }));
        else waiter.resolve(result);
      }
    } catch (err) { _fail(err); }
  });
  function close() {
    if (child.killed) return;
    _fail(new Error('RPC 已关闭'));
    child.stdin.end();
    child.kill();
  }
  return { call, notify: (method, params) => _send({ method, params }), close, closed: closed.promise };
}
