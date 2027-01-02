/** DSH ACP v1 客户端。 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runtime_bins } from '../network.mjs';
import { CLIENT, open_rpc } from './rpc.mjs';

export function cleanup_dsh_session(home, session_id) {
  if (!/^[\w-]+$/.test(String(session_id || ''))) return false;
  const root = path.join(home, 'sessions');
  if (!fs.existsSync(root)) return false;
  let removed = false;
  for (const dir_name of fs.readdirSync(root)) {
    const sub = path.join(root, dir_name);
    try {
      if (!fs.statSync(sub).isDirectory()) continue;
      for (const file of fs.readdirSync(sub)) {
        if (file.startsWith(session_id)) {
          fs.rmSync(path.join(sub, file), { recursive: true, force: true });
          removed = true;
        }
      }
    } catch { /* 清理失败不影响主结果 */ }
  }
  return removed;
}

export function create_dsh(options = {}) {
  const cfg = options.registry?.harnesses?.dsh || {};
  const home = options.home || cfg.home || path.join(os.homedir(), '.dsh');
  const profile = fs.existsSync(path.join(home, 'profiles/bridge-acp/package.json')) ? 'bridge-acp' : 'acp';
  const bin = options.bin || runtime_bins(options.registry).dsh;
  let session_id;
  let text = '';

  async function _request(method, params) {
    if (method !== 'session/request_permission') throw new Error('不支持的 ACP 请求 ' + method);
    const tool = params.toolCall || {};
    const input = tool.rawInput || {};
    const kind = ['read', 'edit', 'delete', 'move'].includes(tool.kind) ? 'file' :
      tool.kind === 'execute' || input.command ? 'command' : 'mcp';
    const target = input.command || input.path || tool.locations?.[0]?.path ||
      (input.server && input.tool && input.server + '/' + input.tool) || tool.title || tool.toolCallId || method;
    const decision = await options.authorize?.({ kind, target: [target].flat().join(' '),
      operation: kind === 'file' ? tool.kind === 'read' ? 'read' : 'write' : undefined,
      summary: tool.title, payload: params });
    const wanted = decision === 'deny' ? 'reject_once' : decision;
    const selected = params.options.find(o => o.kind === wanted) ||
      (wanted === 'allow_always' && params.options.find(o => o.kind === 'allow_once'));
    return { outcome: selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' } };
  }

  function _event(method, params) {
    if (method === 'session/update' && params.update?.sessionUpdate === 'agent_message_chunk') {
      text += params.update.content?.text || '';
    }
    options.on_event?.(method, params);
  }

  const rpc = open_rpc('dsh', options.node_bin || process.execPath, [bin, '--profile', profile], options, _request, _event);
  const { call } = rpc;
  async function initialize() {
    const hello = await call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: CLIENT });
    if (hello.protocolVersion !== 1) throw new Error('DSH ACP 版本不匹配');
    return hello;
  }

  async function run(task) {
    await initialize();
    const params = { cwd: options.cwd || task.cwd, mcpServers: [] };
    session_id = task.external_session_id;
    if (session_id) await call('session/resume', { ...params, sessionId: session_id });
    else session_id = (await call('session/new', params)).sessionId;
    options.on_session?.(session_id);
    for (const [configId, value] of [['model', task.model], ['reasoning_effort', task.effort]]) {
      if (value) await call('session/set_config_option', { sessionId: session_id, configId, value });
    }
    text = '';
    try {
      const prompt_text = task.ephemeral_native && task.context
        ? `前置会话摘要\n${String(task.context).slice(-12000)}\n\n本轮请求\n${task.prompt}` : task.prompt;
      const prompt_items = [{ type: 'text', text: prompt_text }];
      for (const att of task.meta_json?.attachments || []) {
        if (!att?.is_image || !att.path || !fs.existsSync(att.path)) continue;
        try {
          if (fs.statSync(att.path).size > 8 * 1024 * 1024) continue;
          prompt_items.push({
            type: 'image',
            mimeType: att.mime || 'image/png',
            data: fs.readFileSync(att.path).toString('base64'),
          });
        } catch { /* 单图读取失败不阻塞发送 */ }
      }
      const reply = await call('session/prompt', { sessionId: session_id, prompt: prompt_items });
      await call('session/close', { sessionId: session_id }).catch(() => {});
      return { result: text || reply.text || '', external_session_id: session_id, backend: profile,
        metadata: { stop_reason: reply.stopReason, ephemeral_native: Boolean(task.ephemeral_native) } };
    } finally {
      if (task.ephemeral_native) cleanup_dsh_session(home, session_id);
    }
  }

  return { initialize, call, run, close: rpc.close, list: cwd => call('session/list', { cwd }),
    remove: id => cleanup_dsh_session(home, id),
    stop: () => session_id && rpc.notify('session/cancel', { sessionId: session_id }) };
}
