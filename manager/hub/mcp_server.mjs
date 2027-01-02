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
  if (process.platform === 'win32') {
    const edge_candidates = [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft/Edge/Application/msedge.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft/Edge/Application/msedge.exe'),
    ].filter(Boolean);
    const edge = edge_candidates.find(p => fs.existsSync(p));
    if (edge) {
      const child = spawn(edge, ['--app=' + url], { windowsHide: false, stdio: 'ignore', detached: true });
      child.on('error', err => console.error(err.message));
      child.unref();
      return { url, mode: 'edge-app' };
    }
  }
  const bin = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(bin, [url], { windowsHide: true, stdio: 'ignore', detached: true });
  child.on('error', err => console.error(err.message));
  child.unref();
  return { url, mode: 'browser' };
}

async function _api(info, method, endpoint, args = {}) {
  const url = new URL('/api/' + endpoint, info.url);
  if (method === 'GET' || method === 'DELETE') {
    for (const [k, v] of Object.entries(args)) if (v != null) url.searchParams.set(k, v);
  }
  const has_body = method === 'POST' || method === 'PUT';
  const response = await local_fetch(url, { method, headers: { 'x-hub-token': info.token, 'content-type': 'application/json' },
    body: has_body ? JSON.stringify(args) : undefined });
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
  register('task_dispatch', '向其他运行时派发任务（默认不写入原生 Harness 会话列表并存入缓存区）', { ...WORKER, cwd: z.string(), wait_seconds: WAIT,
    room_id: ID.optional(), external_session_id: ID.optional(), fork: z.boolean().optional(),
    keep_native_session: z.boolean().optional(), expected_updated_at: z.number().optional() },
    (info, args) => dispatch(info, args, 'tasks'));
  register('room_read_history', '读取项目群聊室的完整对话历史', { room_id: ID, limit: z.number().int().min(1).max(100).optional() },
    (info, { room_id, limit }) => _api(info, 'GET', 'rooms/' + room_id, limit ? { limit } : {}));
  const tasks = {
    wait: ['等待任务；默认遇到待审批立即返回摘要和 UI 地址，设 wait_for_approval=true 可等待审批解决并继续执行完', { wait_seconds: WAIT, wait_for_approval: z.boolean().optional() }],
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
  register('swarm_launch', '并发派发多个 worker（默认不写入原生 Harness 会话列表并存入缓存区）', { title: z.string().optional(), cwd: z.string(),
    room_id: ID.optional(), keep_native_session: z.boolean().optional(), workers: z.array(z.object(WORKER)).min(1) }, (info, args) => dispatch(info, args, 'swarms'));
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
  // 工作流定义、执行、缓存审查与节点间双向通信打断控制
  register('workflow_list', '列出指定项目或全部工作流', { cwd: z.string().optional() },
    (info, args) => _api(info, 'GET', 'workflows', args));
  register('workflow_get', '获取工作流画布节点、连线与配置详情', { workflow_id: ID },
    (info, { workflow_id }) => _api(info, 'GET', 'workflows/' + workflow_id));
  register('workflow_create', '在指定项目下创建新工作流', {
    cwd: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    template: z.enum(['plan_confirm_build', 'parallel_dev_comm', 'parallel_review', 'blank']).optional(),
    assistant_permission_preset: z.enum(['default', 'strict', 'fast']).optional(),
    nodes: z.array(z.record(z.any())).optional(),
    edges: z.array(z.record(z.any())).optional(),
  }, (info, args) => _api(info, 'POST', 'workflows', args));
  register('workflow_save', '更新工作流画布节点、连线、名称或默认权限', {
    workflow_id: ID,
    name: z.string().optional(),
    description: z.string().optional(),
    assistant_permission_preset: z.enum(['default', 'strict', 'fast']).optional(),
    nodes: z.array(z.record(z.any())).optional(),
    edges: z.array(z.record(z.any())).optional(),
  }, (info, { workflow_id, ...body }) => _api(info, 'PUT', 'workflows/' + workflow_id, body));
  register('workflow_delete', '删除工作流及其助手会话', { workflow_id: ID },
    (info, { workflow_id }) => _api(info, 'DELETE', 'workflows/' + workflow_id));
  register('ask_user_questionnaire', '向 Agent-Hub 待审批发送单选/多选决策问卷（可标注 recommended 推荐项），等待用户提交后继续执行', {
    title: z.string().optional(),
    summary: z.string().optional(),
    cwd: z.string().optional(),
    task_id: ID.optional(),
    wait_seconds: WAIT,
    questions: z.array(z.object({
      id: z.string().optional(),
      header: z.string().optional(),
      question: z.string().min(1),
      multi_select: z.boolean().optional(),
      allow_other: z.boolean().optional(),
      options: z.array(z.object({
        label: z.string().min(1),
        description: z.string().optional(),
        recommended: z.boolean().optional(),
      })).min(1),
    })).min(1),
  }, (info, args) => _api(info, 'POST', 'approvals/questionnaire', {
    ...args,
    harness: caller,
    task_id: args.task_id || process.env.AGENT_HUB_TASK_ID || undefined,
  }));
  register('workflow_run', '启动工作流、断点续跑、单节点试跑或从指定节点向下游局部返工', {
    workflow_id: ID,
    input: z.string().optional(),
    resume_run_id: ID.optional(),
    single_node_id: ID.optional(),
    start_node_id: ID.optional(),
  }, (info, { workflow_id, ...body }) => _api(info, 'POST', 'workflows/' + workflow_id + '/run', body));
  register('workflow_status', '查看工作流运行状态与全部节点进度', { run_id: ID },
    (info, { run_id }) => _api(info, 'GET', 'workflows/runs/' + run_id));
  register('workflow_stop', '停止正在运行的工作流', { run_id: ID },
    (info, { run_id }) => _api(info, 'POST', 'workflows/runs/' + run_id + '/stop', {}));
  register('workflow_read_cache', '读取工作流运行或临时任务缓存输出与事件日志', {
    kind: z.enum(['workflow_runs', 'mcp_tasks']).default('workflow_runs'),
    id: ID,
    node_id: ID.optional(),
  }, (info, { kind, id, node_id }) => _api(info, 'GET', `cache/${kind}/${id}`, node_id ? { node_id } : {}));
  register('workflow_node_input', '管控任意工作流节点（注入指令、打断重规划，或通过/打回人工卡点）', {
    run_id: ID,
    node_id: ID,
    message: z.string().optional(),
    action: z.enum(['approve', 'reject']).optional(),
    interrupt: z.boolean().optional(),
  }, (info, { run_id, node_id, ...body }) => _api(info, 'POST', `workflows/runs/${run_id}/nodes/${node_id}/input`, { ...body, sender: 'assistant' }));
  register('workflow_node_message', '在工作流内向任意节点（上游/同级/下游）发送通信消息，可触发打断重规划', {
    run_id: ID.optional(),
    from_node_id: ID.optional(),
    target_node_id: ID,
    message: z.string().min(1),
    interrupt: z.boolean().optional(),
    priority: z.enum(['P0', 'P1', 'P2']).optional(),
  }, (info, args) => {
    const run_id = args.run_id || process.env.AGENT_HUB_WORKFLOW_RUN_ID;
    if (!run_id) throw new Error('缺少 run_id');
    const from_node_id = args.from_node_id || process.env.AGENT_HUB_WORKFLOW_NODE_ID || null;
    return _api(info, 'POST', `workflows/runs/${run_id}/comm`, {
      from_node_id, target_node_id: args.target_node_id, message: args.message,
      interrupt: args.interrupt, priority: args.priority, sender: 'agent',
    });
  });
  register('workflow_route', '在动态路由节点完成前指定激活的一个或多个下游节点', {
    run_id: ID.optional(),
    node_id: ID.optional(),
    next_nodes: z.array(ID).min(1),
  }, (info, args) => {
    const run_id = args.run_id || process.env.AGENT_HUB_WORKFLOW_RUN_ID;
    const node_id = args.node_id || process.env.AGENT_HUB_WORKFLOW_NODE_ID;
    if (!run_id || !node_id) throw new Error('缺少 run_id 或 node_id');
    return _api(info, 'POST', `workflows/runs/${run_id}/nodes/${node_id}/route`, { next_nodes: args.next_nodes });
  });
  register('hub_open_ui', '打开本机控制台', {}, info => open_ui(info.url));
  return server;
}

export async function start_mcp(caller) {
  const server = create_mcp(caller);
  await ensure_daemon();
  await server.connect(new StdioServerTransport());
}
