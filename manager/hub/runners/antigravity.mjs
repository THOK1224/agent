/** Antigravity Desktop 本机服务与 agy 流式输出。 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { local_fetch, runtime_bins } from '../network.mjs';
import { closest_project, runner_env } from './rpc.mjs';

function _files(dir, pattern) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => pattern.test(f)).map(f => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
}

export function discover_desktop(home, env = process.env) {
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  if (address && env.ANTIGRAVITY_CSRF_TOKEN) {
    const url = /^\d+$/.test(address) ? 'http://127.0.0.1:' + address :
      address.includes('://') ? address : 'http://' + address;
    return { url: new URL(url).origin, token: env.ANTIGRAVITY_CSRF_TOKEN };
  }
  for (const file of _files(path.join(home, 'antigravity/daemon'), /^hub_.*\.json$/)) {
    try {
      const hub = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Number.isInteger(hub.pid) || hub.pid <= 0 || !hub.httpPort || !hub.csrfToken) continue;
      process.kill(hub.pid, 0);
      return { url: 'http://127.0.0.1:' + hub.httpPort, token: hub.csrfToken };
    } catch { /* 跳过已失效或仍在写入的记录 */ }
  }
  return null;
}

function _extract_uris(resources = []) {
  const uris = [];
  for (const res of resources) {
    if (!res || typeof res !== 'object') continue;
    const direct = res.folderUri || res.gitFolder?.folderUri || res.localFolder?.folderUri || res.directory?.folderUri;
    if (typeof direct === 'string' && direct.startsWith('file:')) {
      uris.push(direct);
      continue;
    }
    for (const val of Object.values(res)) {
      if (val && typeof val === 'object' && typeof val.folderUri === 'string' && val.folderUri.startsWith('file:')) {
        uris.push(val.folderUri);
      }
    }
  }
  return uris;
}

export function project_id_for(home, cwd) {
  const projects = [];
  for (const file of _files(path.join(home, 'config/projects'), /\.json$/)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const roots = [];
      for (const folderUri of _extract_uris(data.projectResources?.resources || [])) {
        roots.push(decodeURIComponent(new URL(folderUri).pathname).replace(/^\/([a-z]:)/i, '$1'));
      }
      projects.push({ id: data.projectId || data.id || path.basename(file, '.json'), roots });
    } catch { /* 损坏的项目文件不参与匹配 */ }
  }
  return closest_project(cwd, projects)?.id;
}

function _text(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(_text).join('');
  if (!value) return '';
  return _text(value.text || value.content || value.message || value.response || value.plannerResponse ||
    value.planner_response || value.output || value.result || value.parts || value.delta || value.data);
}

export function read_transcript(home, id) {
  if (!/^[\w-]+$/.test(id)) throw new Error('无效的会话 ID');
  const logs_dir = path.join(home, 'antigravity/brain', id, '.system_generated/logs');
  const full_file = path.join(logs_dir, 'transcript_full.jsonl');
  const compact_file = path.join(logs_dir, 'transcript.jsonl');
  for (const file of [full_file, compact_file]) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).reverse()) {
      if (!line) continue;
      try {
        const item = JSON.parse(line);
        if (item.status !== 'DONE') continue;
        if (item.type === 'PLANNER_RESPONSE' || [item.role, item.type, item.message?.role].some(
          role => role?.toLowerCase() === 'assistant')) {
          const text = _text(item);
          if (text) return text;
        }
      } catch { /* 最后一帧可能未写完 */ }
    }
  }
  return '';
}

function _read_progress(home, id) {
  if (!/^[\w-]+$/.test(String(id || ''))) return { steps: 0, stage: 'thinking', preview: '' };
  const file = path.join(home, 'antigravity/brain', id, '.system_generated/logs/transcript.jsonl');
  if (!fs.existsSync(file)) return { steps: 0, stage: 'thinking', preview: '' };
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    const steps = Math.max(0, lines.length - 1);
    let stage = 'thinking';
    let preview = '';
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const item = JSON.parse(lines[i]);
        if (item.type === 'PLANNER_RESPONSE') {
          const text = _text(item).trim();
          if (text) {
            stage = 'generating';
            preview = text.slice(-260);
            break;
          }
          stage = 'thinking';
          break;
        }
        if (item.type === 'GENERIC' || item.type === 'TOOL_USE' || item.tool_name || item.toolName) {
          stage = 'tool';
          preview = String(item.tool_name || item.toolName || '').trim();
          break;
        }
      } catch { /* 最后一帧可能未写完 */ }
    }
    return { steps, stage, preview };
  } catch {
    return { steps: 0, stage: 'thinking', preview: '' };
  }
}

export function create_antigravity(options = {}) {
  const home = options.home || options.registry?.harnesses?.antigravity?.home || path.join(os.homedir(), '.gemini');
  const env = options.env || process.env;
  const desktop = discover_desktop(home, env);
  const bin = options.bin ?? runtime_bins(options.registry, env).antigravity;
  const installed = Boolean(bin && (options.spawn || fs.existsSync(bin)));
  const abort = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
  let child;

  async function call(method, body = {}) {
    if (!desktop) throw new Error('Antigravity Desktop 未运行');
    const response = await local_fetch(desktop.url + '/product.v1.ConversationService/' + method, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: { 'content-type': 'application/json', 'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': desktop.token },
    });
    if (!response.ok) throw new Error(method + ' HTTP ' + response.status + ' ' + await response.text());
    return response.json();
  }

  function _cli(task) {
    const args = ['-p', task.prompt, '--output-format', 'stream-json'];
    if (task.external_session_id) args.push('--conversation', task.external_session_id);
    if (task.effort) args.push('--effort', task.effort);
    if (task.model) args.push('--model', task.model);
    return new Promise((resolve, reject) => {
      child = (options.spawn || spawn)(bin, args, { cwd: options.cwd || task.cwd, windowsHide: true,
        env: runner_env('antigravity', options), signal, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
      child.on('error', reject);
      child.on('close', code => {
        if (code) return reject(new Error('agy ' + code + ' ' + stderr));
        let id = task.external_session_id;
        let result = '';
        for (const line of output.split(/\r?\n/).filter(Boolean)) {
          try {
            const item = JSON.parse(line);
            id = item.conversationId || item.conversation_id || item.session_id || id;
            if (item.type === 'result') result = _text(item) || result;
            else if (item.role !== 'user' && !['tool_use', 'tool_result', 'init'].includes(item.type)) result += _text(item);
          } catch { result += line; }
        }
        resolve({ result, external_session_id: id, backend: 'agy' });
      });
    });
  }

  async function run(task) {
    const previous = task.external_session_id;
    if (installed && (previous || task.effort || !desktop)) return _cli(task);
    if (installed) {
      try { await call('ListConversations'); }
      catch (err) {
        signal.throwIfAborted();
        return _cli(task);
      }
    }
    const cwd = options.cwd || task.cwd;
    const project_id = project_id_for(home, cwd);
    if (!project_id && installed) return _cli(task);
    if (!project_id) throw new Error('未匹配 Antigravity 项目 ' + cwd);
    const context = previous ? task.context || read_transcript(home, previous) : '';
    if (previous && !context) throw new Error('找不到前置会话上下文');
    const text = previous ? '前置会话摘要\n' + context.slice(-12000) + '\n本轮请求\n' + task.prompt : task.prompt;
    const created = await call('CreateConversation', { projectId: project_id, title: task.title || task.prompt.slice(0, 60),
      model: task.model || undefined, tags: task.ephemeral_native ? ['agent-hub-ephemeral'] : [], prompt: [{ text }] });
    const id = created.conversationId || created.conversation?.id || created.conversation?.conversationId || created.id;
    if (!id) throw new Error('Desktop 未返回会话 ID');
    options.on_session?.(id, project_id);
    options.on_event?.('antigravity/progress', { run_state: 'RUN_STATE_RUNNING', steps: 0, stage: 'connected', preview: '' });
    if (task.ephemeral_native) {
      await call('UpdateConversation', { conversationId: id, annotations: { archived: true } }).catch(() => {});
    }
    try {
      let retries = 0;
      let last_sig = '';
      for (;;) {
        const response = await call('GetConversation', { conversationId: id });
        const state = (response.conversation || response).state;
        const progress = _read_progress(home, id);
        const sig = `${state?.runState || ''}|${progress.steps}|${progress.stage}|${progress.preview.slice(-60)}`;
        if (sig !== last_sig) {
          last_sig = sig;
          options.on_event?.('antigravity/progress', { run_state: state?.runState || '', ...progress });
        }
        if (state?.runState === 'RUN_STATE_IDLE') {
          const result = read_transcript(home, id);
          if (result) return { result, project_id, external_session_id: id, backend: 'desktop',
            metadata: { continued_via_context: Boolean(previous), effort_applied: false, ephemeral_native: Boolean(task.ephemeral_native) } };
          if (++retries >= 20) throw new Error('会话已空闲，未找到完成的回复');
        } else if (/ERROR|FAILED|CANCELLED/.test(state?.runState)) throw new Error(state.runState);
        await sleep(options.poll_ms ?? 500, undefined, { signal });
      }
    } finally {
      if (task.ephemeral_native) {
        await call('DeleteConversation', { conversationId: id }).catch(() => {});
      }
    }
  }

  function stop() {
    abort.abort();
    child?.kill();
  }
  return { run, call, stop, close: stop, list: params => call('ListConversations', params),
    update: params => call('UpdateConversation', params),
    rename: (id, title) => call('UpdateConversation', { conversationId: id, title }),
    remove: id => call('DeleteConversation', { conversationId: id }) };
}
