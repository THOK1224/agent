/** 三个 caller 共享的 stdio MCP 到本地 HTTP 桥。 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { local_fetch } from './network.mjs';
import { data_dir } from './db.mjs';

const HARNESS = z.enum(['antigravity', 'codex', 'dsh']);
const ID = z.string().regex(/^[\w-]+$/);
const WAIT = z.number().min(0).max(45).optional();
const OPTIONS = {
  title: z.string().optional(), model: z.string().optional(), effort: z.string().optional(),
  fast_mode: z.boolean().optional(), allow_edits: z.boolean().optional(), isolate: z.boolean().optional(),
  permission_preset: z.enum(['default', 'strict', 'fast']).optional(),
};
const WORKER = { ...OPTIONS, target: HARNESS, prompt: z.string().min(1), cwd: z.string().optional() };

async function _ready(home) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
    if (info.url !== 'http://127.0.0.1:' + info.port) return null;
    const res = await local_fetch(info.url + '/api/bootstrap', { signal: AbortSignal.timeout(1000) });
    if (res.ok && (await res.json()).token === info.token) return info;
  } catch { /* 尚未就绪，或上一次实例已退出 */ }
  return null;
}

export async function ensure_daemon(home = data_dir()) {
  const current = await _ready(home);
  if (current) return current;
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'daemon.mjs')], {
    windowsHide: true, detached: true, stdio: 'ignore', env: { ...process.env, AGENT_HUB_HOME: home },
  });
  let error;
  child.once('error', err => { error = err; });
  child.unref();
  for (let i = 0; i < 100; i++) {
    if (error) throw error;
    await sleep(100);
    const info = await _ready(home);
    if (info) return info;
  }
  throw new Error('Daemon 未就绪，请检查端口或运行 agent-hub serve');
}

export function open_ui(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('无效的控制台地址');
  const bin = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(bin, [url], { windowsHide: true, stdio: 'ignore', detached: true });
  child.on('error', err => console.error(err.message));
  child.unref();
  return { url };
}

async function _api(info, method, endpoint, args) {
  const url = new URL('/api/' + endpoint, info.url);
  if (method === 'GET') {
    for (const [k, v] of Object.entries(args)) if (v != null) url.searchParams.set(k, v);
  }
  const response = await local_fetch(url, { method, headers: { 'x-hub-token': info.token, 'content-type': 'application/json' },
    body: method === 'POST' ? JSON.stringify(args) : undefined });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

export function create_mcp(caller, connect = ensure_daemon) {
  HARNESS.parse(caller);
  const server = new McpServer({ name: 'agent-hub', version: '1.0.0' });
  function register(name, description, inputSchema, fn) {
    server.registerTool(name, { description, inputSchema }, async args => {
      const result = await fn(await connect(), args);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
  }
  function dispatch(info, args, endpoint) {
    const call_chain = JSON.parse(process.env.AGENT_HUB_CALL_CHAIN || '[]');
    if (!call_chain.length) call_chain.push(caller);
    return _api(info, 'POST', endpoint, { ...args, from_harness: caller, call_chain,
      parent_task_id: process.env.AGENT_HUB_TASK_ID,
      room_id: args.room_id || process.env.AGENT_HUB_ROOM_ID || undefined });
  }
  register('peer_status', '查看 Daemon、代理与运行时状态', {}, info => _api(info, 'GET', 'status', {}));
  register('peer_models', '查询模型、推理深度及 Fast 支持', { target: HARNESS.optional() },
    (info, args) => _api(info, 'GET', 'models', args));
  register('peer_capabilities', '按运行时查看技能、插件与 MCP', { target: HARNESS.optional() },
    (info, args) => _api(info, 'GET', 'capabilities', args));
  register('workspace_sessions', '按工作区绝对路径查询会话', { cwd: z.string(), target: HARNESS.optional() },
    (info, args) => _api(info, 'GET', 'sessions', args));
  register('task_dispatch', '向其他运行时派发任务', { ...WORKER, cwd: z.string(), wait_seconds: WAIT,
    room_id: ID.optional(), external_session_id: ID.optional(), fork: z.boolean().optional(), expected_updated_at: z.number().optional() },
    (info, args) => dispatch(info, args, 'tasks'));
  register('room_read_history', '读取项目群聊室的完整对话历史', { room_id: ID, limit: z.number().int().min(1).max(100).optional() },
    (info, { room_id, limit }) => _api(info, 'GET', 'rooms/' + room_id, limit ? { limit } : {}));
  const tasks = {
    wait: ['等待任务，遇到待审批立即返回摘要和 UI 地址', { wait_seconds: WAIT }],
    followup: ['继续同一会话', { ...OPTIONS, prompt: z.string().min(1), wait_seconds: WAIT }],
    steer: ['向运行中任务插话', { text: z.string().min(1) }],
    stop: ['取消任务及待审批项', {}],
    apply: ['检查并应用隔离补丁', {}],
    discard: ['丢弃隔离工作树', {}],
  };
  for (const [action, [description, schema]] of Object.entries(tasks)) {
    register('task_' + action, description, { task_id: ID, ...schema }, (info, { task_id, ...body }) =>
      _api(info, 'POST', 'tasks/' + task_id + '/' + action, body));
  }
  register('swarm_launch', '并发派发多个 worker', { title: z.string().optional(), cwd: z.string(),
    room_id: ID.optional(), workers: z.array(z.object(WORKER)).min(1) }, (info, args) => dispatch(info, args, 'swarms'));
  const swarms = {
    status: ['查看 Swarm 进度', 'GET', '', {}],
    board_post: ['发送共享留言', 'POST', '/board', { content: z.string(), role: z.string().optional() }],
    board_read: ['读取共享留言', 'GET', '/board', {}],
    stop: ['停止所有 worker', 'POST', '/stop', {}],
  };
  for (const [action, [description, method, suffix, schema]] of Object.entries(swarms)) {
    register('swarm_' + action, description, { swarm_id: ID, ...schema }, (info, { swarm_id, ...body }) =>
      _api(info, method, 'swarms/' + swarm_id + suffix, method === 'POST' ? { ...body, sender: caller } : body));
  }
  register('hub_open_ui', '打开本机控制台', {}, info => open_ui(info.url));
  return server;
}

export async function start_mcp(caller) {
  const server = create_mcp(caller);
  await ensure_daemon();
  await server.connect(new StdioServerTransport());
}
