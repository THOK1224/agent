/** DSH ACP v1 客户端。 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runtime_bins } from '../network.mjs';
import { CLIENT, open_rpc } from './rpc.mjs';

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
    const reply = await call('session/prompt', { sessionId: session_id, prompt: [{ type: 'text', text: task.prompt }] });
    await call('session/close', { sessionId: session_id });
    return { result: text || reply.text || '', external_session_id: session_id, backend: profile,
      metadata: { stop_reason: reply.stopReason } };
  }

  return { initialize, call, run, close: rpc.close, list: cwd => call('session/list', { cwd }),
    stop: () => session_id && rpc.notify('session/cancel', { sessionId: session_id }) };
}
