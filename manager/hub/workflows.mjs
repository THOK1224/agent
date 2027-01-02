/**
 *******************************************************************************
 * @file  workflows.mjs
 * @brief 工作流定义、助手多会话群聊、非单线程图调度、双向通信与打断重规划引擎
 *******************************************************************************
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { repo_key } from './worktree.mjs';
import { create_room, list_rooms, get_room, update_room, delete_room } from './rooms.mjs';
import { save_workflow_run_cache, save_workflow_node_output, append_workflow_node_event,
  append_workflow_comm, read_cache_item } from './cache.mjs';

const SAFE_ID = /^[\w-]+$/;
const HARNESSES = ['codex', 'antigravity', 'dsh'];
const NODE_TYPES = ['start', 'agent', 'review', 'output'];
const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 };
const NODE_PRIO_RANK = { high: 0, normal: 1, low: 2 };
const COALESCE_MS = 300;

function _safe_id(id, label = 'ID') {
  const val = String(id || '');
  if (!SAFE_ID.test(val)) throw new Error('无效的' + label);
  return val;
}

function _norm(dir) {
  return dir ? path.resolve(String(dir)).replace(/[\\/]+$/, '').toLowerCase() : '';
}

function _wf_root(home) {
  return path.join(home, 'workflows');
}

function _wf_dir(home, wf_id) {
  return path.join(_wf_root(home), _safe_id(wf_id, '工作流 ID'));
}

function _wf_file(home, wf_id) {
  return path.join(_wf_dir(home, wf_id), 'workflow.json');
}

function _workspace_assistant_base(home) {
  return path.join(home, 'assistant-rooms');
}

function _migrate_legacy_assistant_rooms(home) {
  const wf_root = _wf_root(home);
  if (!fs.existsSync(wf_root)) return;
  const target_base = _workspace_assistant_base(home);
  for (const wf_name of fs.readdirSync(wf_root)) {
    const old_base = path.join(wf_root, wf_name, 'assistant-rooms');
    if (!fs.existsSync(old_base)) continue;
    fs.mkdirSync(target_base, { recursive: true });
    for (const room_name of fs.readdirSync(old_base)) {
      const src = path.join(old_base, room_name);
      const dst = path.join(target_base, room_name);
      if (fs.existsSync(dst)) continue;
      try { fs.cpSync(src, dst, { recursive: true, force: false }); }
      catch { /* 跳过无法迁移的目录 */ }
    }
    try { fs.rmSync(old_base, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

function _read_json(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function _write_json(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/* ============================================================================
 *
 * 【第 1 层】模板、工作流 CRUD 与助手多会话群聊区
 *
 * ==========================================================================*/

function _node(id, patch = {}) {
  const type = NODE_TYPES.includes(patch.type) ? patch.type : 'agent';
  return {
    id: _safe_id(id, '节点 ID'),
    type,
    title: String(patch.title || (type === 'start' ? '开始' : type === 'review' ? '人工确认' : type === 'output' ? '汇总输出' : 'Agent 节点')).slice(0, 80),
    harness: HARNESSES.includes(patch.harness) ? patch.harness : 'codex',
    model: patch.model || '',
    effort: patch.effort || '',
    fast_mode: patch.fast_mode === true,
    allow_edits: patch.allow_edits === true,
    isolate: patch.isolate === true,
    permission_mode: ['inherit', 'default', 'strict', 'fast'].includes(patch.permission_mode) ? patch.permission_mode : 'inherit',
    prompt: String(patch.prompt || ''),
    route_mode: patch.route_mode === 'agent' ? 'agent' : 'all',
    allow_send_msg: patch.allow_send_msg !== false,
    allow_interrupt: patch.allow_interrupt !== false,
    priority: ['high', 'normal', 'low'].includes(patch.priority) ? patch.priority : 'normal',
    max_revisions: Number.isInteger(patch.max_revisions) ? Math.max(0, Math.min(10, patch.max_revisions)) : 3,
    x: Number.isFinite(patch.x) ? Math.round(patch.x) : 120,
    y: Number.isFinite(patch.y) ? Math.round(patch.y) : 180,
  };
}

function _edge(patch = {}) {
  const from = _safe_id(patch.from, '源节点 ID');
  const to = _safe_id(patch.to, '目标节点 ID');
  if (from === to) throw new Error('节点不能连接到自身');
  return {
    id: SAFE_ID.test(String(patch.id || '')) ? String(patch.id) : 'edge-' + randomUUID().slice(0, 8),
    from,
    to,
    label: String(patch.label || '').slice(0, 60),
    kind: patch.kind === 'comm' ? 'comm' : 'flow',
    cx: Number.isFinite(patch.cx) ? Math.round(patch.cx) : null,
    cy: Number.isFinite(patch.cy) ? Math.round(patch.cy) : null,
  };
}

/**
 * @brief  返回内置工作流模板列表
 */
export function workflow_templates() {
  return [
    {
      id: 'plan_confirm_build',
      name: '规划 → 确认 → 并行开发',
      description: 'Antigravity 出方案，人工确认后 Codex 开发与 DSH 测试并行执行并汇总。',
      nodes: [
        _node('start', { type: 'start', title: '开始', prompt: '输入本次开发目标与背景信息。', x: 60, y: 200 }),
        _node('plan', { type: 'agent', title: '架构规划', harness: 'antigravity', effort: 'high', prompt: '分析需求与代码结构，输出清晰的实现方案与模块接口。', x: 310, y: 200 }),
        _node('review', { type: 'review', title: '人工确认', prompt: '请确认规划方案是否通过。', x: 560, y: 200 }),
        _node('code', { type: 'agent', title: '代码实现', harness: 'codex', fast_mode: true, allow_edits: true, isolate: true, prompt: '按确认方案实现功能代码，如有接口变更请用 workflow_node_message 通知测试节点。', x: 810, y: 110 }),
        _node('tests', { type: 'agent', title: '编写测试', harness: 'dsh', allow_edits: true, isolate: true, prompt: '根据规划编写对应测试用例与边界检查。', x: 810, y: 290 }),
        _node('output', { type: 'output', title: '汇总输出', prompt: '汇总实现结果与测试结论。', x: 1080, y: 200 }),
      ],
      edges: [
        _edge({ id: 'e1', from: 'start', to: 'plan' }),
        _edge({ id: 'e2', from: 'plan', to: 'review' }),
        _edge({ id: 'e3', from: 'review', to: 'code' }),
        _edge({ id: 'e4', from: 'review', to: 'tests' }),
        _edge({ id: 'e5', from: 'code', to: 'output' }),
        _edge({ id: 'e6', from: 'tests', to: 'output' }),
      ],
    },
    {
      id: 'parallel_dev_comm',
      name: '前后端并行 + 双向通信',
      description: '后端与前端并行推进，开启通信打断与动态审查路由，支持上游返工。',
      nodes: [
        _node('start', { type: 'start', title: '开始', prompt: '描述需要协作开发的功能需求。', x: 60, y: 200 }),
        _node('backend', { type: 'agent', title: '后端开发', harness: 'codex', priority: 'high', allow_edits: true, isolate: true, route_mode: 'agent', prompt: '实现后端接口。如果数据结构有变动，立即调用 workflow_node_message 通知 frontend 节点（interrupt=true）。完成后用 workflow_route 选择审查节点。', x: 330, y: 110 }),
        _node('frontend', { type: 'agent', title: '前端联调', harness: 'dsh', allow_edits: true, isolate: true, prompt: '实现前端交互并与后端接口联调。若收到后端变更通知，立即重规划调整代码。', x: 330, y: 300 }),
        _node('audit', { type: 'agent', title: '代码审查', harness: 'antigravity', effort: 'high', prompt: '审查前后端改动；若发现接口不一致，可直接调用 workflow_node_message 通知对应上游节点返工。', x: 650, y: 110 }),
        _node('perf', { type: 'agent', title: '性能压测', harness: 'codex', prompt: '仅在需要时由后端节点动态触发性能评估。', x: 650, y: 300 }),
        _node('output', { type: 'output', title: '汇总输出', x: 960, y: 200 }),
      ],
      edges: [
        _edge({ id: 'e1', from: 'start', to: 'backend' }),
        _edge({ id: 'e2', from: 'start', to: 'frontend' }),
        _edge({ id: 'e3', from: 'backend', to: 'audit' }),
        _edge({ id: 'e4', from: 'backend', to: 'perf', label: '可选' }),
        _edge({ id: 'e5', from: 'frontend', to: 'output' }),
        _edge({ id: 'e6', from: 'audit', to: 'output' }),
        _edge({ id: 'e7', from: 'perf', to: 'output' }),
      ],
    },
    {
      id: 'parallel_review',
      name: '三家并行评审',
      description: 'Codex、DSH、Antigravity 并行只读分析同一个目标并汇聚结果。',
      nodes: [
        _node('start', { type: 'start', title: '开始', x: 60, y: 220 }),
        _node('r_codex', { type: 'agent', title: 'Codex 审查', harness: 'codex', prompt: '从工程稳定性与边界缺陷角度进行只读评审。', x: 360, y: 70 }),
        _node('r_dsh', { type: 'agent', title: 'DSH 审查', harness: 'dsh', prompt: '从代码可读性与潜在性能风险角度进行只读评审。', x: 360, y: 220 }),
        _node('r_agy', { type: 'agent', title: 'Antigravity 审查', harness: 'antigravity', prompt: '从架构分层与用户体验角度进行只读评审。', x: 360, y: 370 }),
        _node('output', { type: 'output', title: '汇总输出', x: 690, y: 220 }),
      ],
      edges: [
        _edge({ id: 'e1', from: 'start', to: 'r_codex' }),
        _edge({ id: 'e2', from: 'start', to: 'r_dsh' }),
        _edge({ id: 'e3', from: 'start', to: 'r_agy' }),
        _edge({ id: 'e4', from: 'r_codex', to: 'output' }),
        _edge({ id: 'e5', from: 'r_dsh', to: 'output' }),
        _edge({ id: 'e6', from: 'r_agy', to: 'output' }),
      ],
    },
    {
      id: 'blank',
      name: '空白工作流',
      description: '从最小的三节点结构开始自由搭建。',
      nodes: [
        _node('start', { type: 'start', title: '开始', x: 80, y: 200 }),
        _node('step1', { type: 'agent', title: '执行节点', harness: 'codex', x: 360, y: 200 }),
        _node('output', { type: 'output', title: '汇总输出', x: 640, y: 200 }),
      ],
      edges: [
        _edge({ id: 'e1', from: 'start', to: 'step1' }),
        _edge({ id: 'e2', from: 'step1', to: 'output' }),
      ],
    },
  ];
}

function _normalize_graph(nodes_raw, edges_raw) {
  const nodes = (Array.isArray(nodes_raw) ? nodes_raw : []).map(n => _node(n.id || 'n-' + randomUUID().slice(0, 6), n));
  const ids = new Set();
  for (const n of nodes) {
    if (ids.has(n.id)) throw new Error('节点 ID 重复: ' + n.id);
    ids.add(n.id);
  }
  const edges = [];
  const pairs = new Set();
  for (const raw of Array.isArray(edges_raw) ? edges_raw : []) {
    const edge = _edge(raw);
    if (!ids.has(edge.from) || !ids.has(edge.to)) continue;
    const key = edge.from + '->' + edge.to + ':' + edge.kind;
    if (pairs.has(key)) continue;
    pairs.add(key);
    edges.push(edge);
  }
  return { nodes, edges };
}

/**
 * @brief  列出工作流（可按项目 cwd 过滤）
 */
export function list_workflows(home, { cwd } = {}) {
  const root = _wf_root(home);
  if (!fs.existsSync(root)) return [];
  const filter = cwd ? _norm(cwd) : '';
  const list = [];
  for (const name of fs.readdirSync(root)) {
    if (!SAFE_ID.test(name)) continue;
    const wf = _read_json(_wf_file(home, name), null);
    if (!wf) continue;
    if (filter && _norm(wf.cwd) !== filter) continue;
    list.push(wf);
  }
  return list.sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
}

/**
 * @brief  获取单个工作流定义
 */
export function get_workflow(home, wf_id) {
  const wf = _read_json(_wf_file(home, wf_id), null);
  if (!wf) throw new Error('工作流不存在: ' + wf_id);
  return wf;
}

/**
 * @brief  创建工作流（支持从模板或自定义节点/连线创建），自动初始化一个默认助手群聊会话
 */
export function create_workflow(home, input = {}) {
  const cwd = String(input.cwd || '').trim();
  if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error('请选择有效的项目工作区绝对目录');
  }
  const templates = workflow_templates();
  const tpl = templates.find(t => t.id === input.template) || templates[0];
  const graph = _normalize_graph(input.nodes || tpl.nodes, input.edges || tpl.edges);
  const now = new Date().toISOString();
  const id = SAFE_ID.test(String(input.id || '')) ? String(input.id) : 'wf-' + randomUUID().slice(0, 10);
  const wf = {
    id,
    name: String(input.name || tpl.name).trim().slice(0, 100) || '新工作流',
    description: String(input.description || tpl.description || '').slice(0, 400),
    cwd: path.resolve(cwd),
    assistant_permission_preset: ['default', 'strict', 'fast'].includes(input.assistant_permission_preset)
      ? input.assistant_permission_preset : 'default',
    last_run_id: null,
    nodes: graph.nodes,
    edges: graph.edges,
    created_at: now,
    updated_at: now,
  };
  _write_json(_wf_file(home, id), wf);
  return wf;
}

/**
 * @brief  保存工作流定义变更
 */
export function save_workflow(home, wf_id, patch = {}) {
  const current = get_workflow(home, wf_id);
  const next = { ...current };
  if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim().slice(0, 100);
  if (typeof patch.description === 'string') next.description = patch.description.slice(0, 400);
  if (patch.cwd && path.isAbsolute(patch.cwd) && fs.existsSync(patch.cwd)) next.cwd = path.resolve(patch.cwd);
  if (['default', 'strict', 'fast'].includes(patch.assistant_permission_preset)) {
    next.assistant_permission_preset = patch.assistant_permission_preset;
  }
  if (patch.last_run_id !== undefined) next.last_run_id = patch.last_run_id;
  if (patch.nodes !== undefined || patch.edges !== undefined) {
    const graph = _normalize_graph(patch.nodes ?? current.nodes, patch.edges ?? current.edges);
    next.nodes = graph.nodes;
    next.edges = graph.edges;
  }
  next.updated_at = new Date().toISOString();
  _write_json(_wf_file(home, wf_id), next);
  return next;
}

/**
 * @brief  仅删除工作流本身（不影响工作区助手会话、项目目录与运行缓存）
 */
export function delete_workflow(home, wf_id) {
  const dir = _wf_dir(home, wf_id);
  if (!fs.existsSync(dir)) throw new Error('工作流不存在: ' + wf_id);
  fs.rmSync(dir, { recursive: true, force: true });
  return { deleted: wf_id };
}

/**
 * @brief  工作区级助手多会话群聊（独立保存在 .agent-hub/assistant-rooms/，与工作流多对多解耦）
 */
export function list_workspace_assistant_rooms(home, { cwd } = {}) {
  _migrate_legacy_assistant_rooms(home);
  const base_dir = _workspace_assistant_base(home);
  const rooms = list_rooms(home, { cwd: cwd || undefined, base_dir });
  if (!rooms.length && cwd && path.isAbsolute(cwd) && fs.existsSync(cwd)) {
    return [create_room(home, { cwd, title: '主控规划', base_dir })];
  }
  return rooms;
}

export function create_workspace_assistant_room(home, { cwd, title } = {}) {
  _migrate_legacy_assistant_rooms(home);
  return create_room(home, { cwd, title: title || '新助手会话', base_dir: _workspace_assistant_base(home) });
}

export function get_workspace_assistant_room(home, room_id, { limit } = {}) {
  _migrate_legacy_assistant_rooms(home);
  return get_room(home, room_id, { limit, base_dir: _workspace_assistant_base(home) });
}

export function update_workspace_assistant_room(home, room_id, patch = {}) {
  _migrate_legacy_assistant_rooms(home);
  return update_room(home, room_id, patch, { base_dir: _workspace_assistant_base(home) });
}

export function delete_workspace_assistant_room(home, room_id) {
  _migrate_legacy_assistant_rooms(home);
  return delete_room(home, room_id, { base_dir: _workspace_assistant_base(home) });
}

// 旧按 workflow_id 访问接口，内部统一委托至该工作流所属工作区的共享助手会话。
export function list_assistant_rooms(home, wf_id) {
  const wf = get_workflow(home, wf_id);
  return list_workspace_assistant_rooms(home, { cwd: wf.cwd });
}

export function create_assistant_room(home, wf_id, { title } = {}) {
  const wf = get_workflow(home, wf_id);
  return create_workspace_assistant_room(home, { cwd: wf.cwd, title });
}

export function get_assistant_room(home, _wf_id, room_id, { limit } = {}) {
  return get_workspace_assistant_room(home, room_id, { limit });
}

export function update_assistant_room(home, _wf_id, room_id, patch = {}) {
  return update_workspace_assistant_room(home, room_id, patch);
}

export function delete_assistant_room(home, _wf_id, room_id) {
  return delete_workspace_assistant_room(home, room_id);
}

/* ============================================================================
 *
 * 【第 2 层】优先级与收件箱合并区
 *
 * ==========================================================================*/

function _sort_inbox(items) {
  return [...items].sort((a, b) => {
    const pa = PRIORITY_RANK[a.priority] ?? 2;
    const pb = PRIORITY_RANK[b.priority] ?? 2;
    if (pa !== pb) return pa - pb;
    const na = NODE_PRIO_RANK[a.from_priority] ?? 1;
    const nb = NODE_PRIO_RANK[b.from_priority] ?? 1;
    if (na !== nb) return na - nb;
    return String(a.created_at).localeCompare(String(b.created_at));
  });
}

function _format_inbox(items) {
  if (!items.length) return '';
  const sorted = _sort_inbox(items);
  return sorted.map(m => {
    const src = m.from_node_title || m.from_node_id || m.sender || '系统';
    const tag = `${m.priority || 'P2'}${m.interrupt ? '·打断' : ''}`;
    return `[来自 ${src} | ${tag}]\n${m.message}`;
  }).join('\n\n---\n\n');
}

function _build_node_prompt(run, node, pending_msgs) {
  const outputs = {};
  const title_map = {};
  for (const n of run.snapshot.nodes) {
    title_map[n.id] = n.title;
    const state = run.nodes[n.id];
    if (state?.output) outputs[n.id] = state.output;
  }
  const incoming_edges = run.snapshot.edges.filter(e => e.to === node.id && e.kind === 'flow');
  const outgoing_edges = run.snapshot.edges.filter(e => e.from === node.id && e.kind === 'flow');
  const upstream_chunks = [];
  for (const edge of incoming_edges) {
    if (outputs[edge.from]) {
      upstream_chunks.push(`### 上游 [${title_map[edge.from] || edge.from}]\n${outputs[edge.from]}`);
    }
  }

  let body = String(node.prompt || '').trim();
  let used_placeholder = false;
  body = body.replace(/\{\{([^}]+)\}\}/g, (match, key) => {
    const k = key.trim();
    const matched = run.snapshot.nodes.find(n => n.id === k || n.title === k);
    if (matched && outputs[matched.id]) {
      used_placeholder = true;
      return outputs[matched.id];
    }
    return match;
  });

  const parts = [];
  if (run.nodes[node.id]?.output && pending_msgs.length) {
    parts.push(`[本节点上一轮产出摘要]\n${String(run.nodes[node.id].output).slice(0, 3000)}`);
  }
  if (!used_placeholder && upstream_chunks.length) {
    parts.push(`[上游节点产出]\n${upstream_chunks.join('\n\n')}`);
  }
  if (pending_msgs.length) {
    parts.push(`[收件箱通信与指令（按优先级排序）]\n${_format_inbox(pending_msgs)}`);
  }
  if (run.input && !incoming_edges.length && !pending_msgs.length) {
    parts.push(`[工作流总目标]\n${run.input}`);
  }

  const hints = [
    `当前处于 Agent-Hub 工作流 run_id="${run.id}"，node_id="${node.id}"（${node.title}）。`,
  ];
  if (node.allow_send_msg) {
    const peers = run.snapshot.nodes.filter(n => n.id !== node.id && n.type !== 'start')
      .map(n => `${n.id}(${n.title})`).join(', ');
    if (peers) {
      hints.push(`如需向任意节点（上游/同级/下游）发送消息或打断重规划，可调用 MCP 工具 workflow_node_message（可选节点: ${peers}）。`);
    }
  }
  if (node.route_mode === 'agent' && outgoing_edges.length > 0) {
    const next_list = outgoing_edges.map(e => `${e.to}(${title_map[e.to] || e.to})`).join(', ');
    hints.push(`本节点采用动态路由：完成前请调用 MCP 工具 workflow_route 指定接下来激活的 1 个或多个下游节点（可选: ${next_list}）。`);
  }

  parts.push(body || '请根据上下文完成本节点任务并输出清晰结果。');
  parts.push(`[协作协议]\n${hints.join('\n')}`);
  return parts.join('\n\n');
}

function _auto_isolate_batch(nodes, cwd) {
  const grouped = new Map();
  for (const node of nodes) {
    if (!node.allow_edits) continue;
    let key;
    try { key = repo_key(cwd); }
    catch { key = path.resolve(cwd); }
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(node);
  }
  const isolated = new Set();
  for (const group of grouped.values()) {
    if (group.length > 1) for (const node of group) isolated.add(node.id);
  }
  return isolated;
}

/* ============================================================================
 *
 * 【第 3 层】非单线程图调度、动态路由、通信与打断重规划区
 *
 * ==========================================================================*/

/**
 * @brief  创建绑定到 Hub engine 的工作流调度引擎
 */
export function create_workflow_engine(db, engine) {
  const runs = new Map();
  const task_map = new Map(); // task_id -> { run_id, node_id }
  const coalesce_timers = new Map(); // `${run_id}:${node_id}` -> Timer

  function _emit_run(run) {
    run.updated_at = new Date().toISOString();
    save_workflow_run_cache(db.home, run);
    engine.emit('workflow.run', _public_run(run));
  }

  function _public_run(run) {
    return {
      ...run,
      nodes: Object.fromEntries(Object.entries(run.nodes).map(([k, v]) => [k, { ...v }])),
      comms: [...run.comms],
    };
  }

  function _get_live_run(run_id) {
    if (runs.has(run_id)) return runs.get(run_id);
    const cached = read_cache_item(db.home, 'workflow_runs', run_id);
    return cached.run;
  }

  function _node_def(run, node_id) {
    const node = run.snapshot.nodes.find(n => n.id === node_id);
    if (!node) throw new Error('节点不存在: ' + node_id);
    return node;
  }

  function _resolve_preset(wf, node) {
    if (node.permission_mode && node.permission_mode !== 'inherit') return node.permission_mode;
    return wf.assistant_permission_preset || 'default';
  }

  function _sync_run_status(run) {
    const states = Object.values(run.nodes).map(n => n.status);
    let next = 'running';
    if (run.cancelled) next = 'cancelled';
    else if (states.some(s => s === 'running' || s === 'replanning' || s === 'queued')) next = 'running';
    else if (states.some(s => s === 'waiting_review')) next = 'waiting_review';
    else if (states.some(s => s === 'failed')) next = 'failed';
    else next = 'done';
    run.status = next;
    _emit_run(run);
  }

  function _should_wait_upstream(run, node_id) {
    if (run.single_node_id) return false;
    const incoming = run.snapshot.edges.filter(e => e.to === node_id && e.kind === 'flow');
    if (incoming.length <= 1) return false;
    return incoming.some(e => {
      const st = run.nodes[e.from]?.status;
      return st === 'running' || st === 'replanning' || st === 'queued' || st === 'waiting_review';
    });
  }

  function _skip_if_unreachable(run, node_id) {
    const incoming = run.snapshot.edges.filter(e => e.to === node_id && e.kind === 'flow');
    if (!incoming.length) return;
    const all_dead = incoming.every(e => ['skipped', 'cancelled'].includes(run.nodes[e.from]?.status));
    if (all_dead && ['idle', 'queued'].includes(run.nodes[node_id]?.status)) {
      run.nodes[node_id].status = 'skipped';
      _emit_run(run);
    }
  }

  function _activate_downstream(run, from_node_id, selected_targets = null) {
    if (run.cancelled || run.single_node_id) return;
    const edges = run.snapshot.edges.filter(e => e.from === from_node_id && e.kind === 'flow');
    if (!edges.length) return;
    const chosen = selected_targets ? new Set(selected_targets) : null;
    const to_launch = [];
    for (const edge of edges) {
      if (chosen && !chosen.has(edge.to)) {
        _skip_if_unreachable(run, edge.to);
        if (run.nodes[edge.to]?.status === 'idle') {
          run.nodes[edge.to].status = 'skipped';
        }
        continue;
      }
      if (!_should_wait_upstream(run, edge.to)) {
        const st = run.nodes[edge.to]?.status;
        if (st === 'idle' || st === 'skipped' || run.snapshot.nodes.find(n => n.id === edge.to)?.type === 'output') {
          to_launch.push(edge.to);
        }
      }
    }
    if (to_launch.length) _launch_batch(run, to_launch);
    else _sync_run_status(run);
  }

  function _launch_batch(run, node_ids) {
    const defs = node_ids.map(id => _node_def(run, id));
    const isolated = _auto_isolate_batch(defs, run.cwd);
    for (const node of defs) {
      if (node.type === 'start') {
        const state = run.nodes[node.id];
        state.status = 'done';
        state.output = run.input || node.prompt || '工作流启动';
        save_workflow_node_output(db.home, run.id, node.id, state.output, { title: node.title, status: 'done' });
        _activate_downstream(run, node.id);
      } else if (node.type === 'review') {
        const state = run.nodes[node.id];
        state.status = 'waiting_review';
        const incoming = run.snapshot.edges.filter(e => e.to === node.id && e.kind === 'flow');
        state.output = incoming.map(e => run.nodes[e.from]?.output).filter(Boolean).join('\n\n---\n\n');
        save_workflow_node_output(db.home, run.id, node.id, state.output, { title: node.title, status: 'waiting_review' });
        _emit_run(run);
      } else if (node.type === 'output') {
        const state = run.nodes[node.id];
        const incoming = run.snapshot.edges.filter(e => e.to === node.id && e.kind === 'flow');
        const sections = [];
        for (const edge of incoming) {
          const src = _node_def(run, edge.from);
          const src_state = run.nodes[edge.from];
          if (src_state?.output) sections.push(`## ${src.title}\n\n${src_state.output}`);
        }
        state.output = sections.join('\n\n---\n\n') || run.input || '(无输出)';
        state.status = 'done';
        save_workflow_node_output(db.home, run.id, node.id, state.output, { title: node.title, status: 'done' });
        _emit_run(run);
      } else {
        _launch_agent_node(run, node, { force_isolate: isolated.has(node.id) });
      }
    }
    _sync_run_status(run);
  }

  function _launch_agent_node(run, node, { force_isolate = false, is_replan = false } = {}) {
    const state = run.nodes[node.id];
    const pending_msgs = state.inbox.splice(0, state.inbox.length);
    const prompt = _build_node_prompt(run, node, pending_msgs);
    state.status = is_replan ? 'replanning' : 'running';
    state.error = null;
    state.selected_routes = null;
    const preset = _resolve_preset(run.snapshot, node);
    const task = engine.dispatch({
      target: node.harness,
      cwd: run.cwd,
      title: `${run.workflow_name} · ${node.title}`,
      prompt,
      model: node.model || undefined,
      effort: node.effort || undefined,
      fast_mode: node.harness === 'codex' ? node.fast_mode : undefined,
      allow_edits: node.allow_edits,
      isolate: Boolean(node.isolate || force_isolate),
      permission_preset: preset,
      ephemeral_native: true,
      workflow_id: run.workflow_id,
      workflow_run_id: run.id,
      workflow_node_id: node.id,
      on_node_event: evt => {
        append_workflow_node_event(db.home, run.id, node.id, evt);
      },
    });
    state.current_task_id = task.id;
    state.task_ids.push(task.id);
    if (is_replan) {
      state.revisions = (state.revisions || 0) + 1;
      setTimeout(() => {
        if (state.current_task_id === task.id && state.status === 'replanning') {
          state.status = 'running';
          _emit_run(run);
        }
      }, 250).unref();
    }
    task_map.set(task.id, { run_id: run.id, node_id: node.id });
    _emit_run(run);
  }

  function _on_task_updated(task) {
    const ref = task_map.get(task.id);
    if (!ref) return;
    const run = runs.get(ref.run_id);
    if (!run) return;
    const state = run.nodes[ref.node_id];
    if (!state || state.current_task_id !== task.id) return;
    const node = _node_def(run, ref.node_id);

    if (task.status === 'waiting_approval') {
      state.status = 'waiting_approval';
      _emit_run(run);
      return;
    }
    if (!['done', 'failed', 'cancelled'].includes(task.status)) return;
    task_map.delete(task.id);

    if (state.interrupting && task.status === 'cancelled') {
      state.interrupting = false;
      _launch_agent_node(run, node, { is_replan: true });
      return;
    }

    if (task.status === 'done') {
      state.status = 'done';
      state.output = task.result || '';
      state.error = null;
      save_workflow_node_output(db.home, run.id, node.id, state.output, {
        title: node.title,
        harness: node.harness,
        model: task.model,
        effort: task.effort,
        status: 'done',
        revisions: state.revisions || 0,
      });
      // 若本轮执行期间收到了新的未消费消息且未超过修订上限，继续自动修订。
      if (state.inbox.length > 0 && (state.revisions || 0) < (node.max_revisions ?? 3)) {
        _launch_agent_node(run, node, { is_replan: true });
        return;
      }
      const next_routes = node.route_mode === 'agent' && state.selected_routes?.length
        ? state.selected_routes : null;
      _emit_run(run);
      _activate_downstream(run, node.id, next_routes);
    } else if (task.status === 'failed') {
      state.status = 'failed';
      state.error = task.error || '节点执行失败';
      save_workflow_node_output(db.home, run.id, node.id, state.error, { title: node.title, status: 'failed' });
      _sync_run_status(run);
    } else {
      state.status = 'cancelled';
      _sync_run_status(run);
    }
  }

  engine.events.on('event', (type, row) => {
    if (type === 'task.updated') _on_task_updated(row);
  });

  function _execute_interrupt(run, node, state) {
    if (!state.current_task_id || !['running', 'replanning'].includes(state.status)) {
      _launch_agent_node(run, node, { is_replan: true });
      return;
    }
    const merged = _format_inbox(state.inbox);
    if (node.harness === 'codex') {
      try {
        engine.steer(state.current_task_id, `收到高优先级通信，请立即据此调整当前规划：\n\n${merged}`);
        state.inbox = [];
        state.status = 'replanning';
        state.revisions = (state.revisions || 0) + 1;
        _emit_run(run);
        setTimeout(() => {
          if (state.status === 'replanning') {
            state.status = 'running';
            _emit_run(run);
          }
        }, 500).unref();
        return;
      } catch { /* 若当前不可插话则退回到中断并重启 */ }
    }
    state.interrupting = true;
    state.status = 'replanning';
    _emit_run(run);
    engine.stop(state.current_task_id);
  }

  /**
   * @brief  启动工作流运行（支持全量启动、断点续跑、单节点试跑、从指定节点向下游局部返工）
   */
  function run_workflow(wf_id, { input = '', resume_run_id, single_node_id, start_node_id } = {}) {
    const wf = get_workflow(db.home, wf_id);
    if (!wf.nodes.length) throw new Error('工作流没有可执行节点');
    let run;
    if (resume_run_id) {
      const prev = _get_live_run(resume_run_id);
      if (!prev) throw new Error('找不到待续跑的记录');
      run = { ...prev, status: 'running', cancelled: false, updated_at: new Date().toISOString() };
      const retry_ids = Object.entries(run.nodes)
        .filter(([, s]) => ['failed', 'cancelled', 'idle'].includes(s.status))
        .map(([id]) => id);
      const starts = retry_ids.filter(id => {
        const incoming = run.snapshot.edges.filter(e => e.to === id && e.kind === 'flow');
        return !incoming.length || incoming.every(e => run.nodes[e.from]?.status === 'done');
      });
      runs.set(run.id, run);
      _emit_run(run);
      _launch_batch(run, starts.length ? starts : retry_ids.slice(0, 1));
      return _public_run(run);
    }

    const now = new Date().toISOString();
    const run_id = 'run-' + randomUUID().slice(0, 10);
    const nodes = {};
    for (const node of wf.nodes) {
      nodes[node.id] = {
        status: 'idle',
        output: '',
        error: null,
        revisions: 0,
        inbox: [],
        task_ids: [],
        current_task_id: null,
        selected_routes: null,
        interrupting: false,
      };
    }

    // 局部返工：计算 start_node_id 可达下游集合，上游已完成的节点直接继承上次运行缓存。
    let prev_run = null;
    if (!single_node_id && start_node_id) {
      if (!wf.nodes.some(n => n.id === start_node_id)) throw new Error('起始节点不存在: ' + start_node_id);
      const downstream = new Set([start_node_id]);
      const queue = [start_node_id];
      while (queue.length) {
        const cur = queue.shift();
        for (const edge of wf.edges.filter(e => e.from === cur && e.kind === 'flow')) {
          if (!downstream.has(edge.to)) {
            downstream.add(edge.to);
            queue.push(edge.to);
          }
        }
      }
      prev_run = wf.last_run_id ? (() => { try { return _get_live_run(wf.last_run_id); } catch { return null; } })() : null;
      if (!prev_run) prev_run = list_runs(wf.id)[0] || null;
      if (prev_run) {
        for (const node of wf.nodes) {
          if (downstream.has(node.id)) continue;
          const prev_state = prev_run.nodes?.[node.id];
          if (prev_state?.status === 'done' && prev_state.output) {
            nodes[node.id].status = 'done';
            nodes[node.id].output = prev_state.output;
            save_workflow_node_output(db.home, run_id, node.id, prev_state.output, {
              title: node.title, status: 'done', inherited_from: prev_run.id,
            });
          }
        }
      }
    }

    run = {
      id: run_id,
      workflow_id: wf.id,
      workflow_name: wf.name,
      cwd: wf.cwd,
      input: String(input || prev_run?.input || '').trim(),
      single_node_id: single_node_id || null,
      start_node_id: start_node_id || null,
      snapshot: structuredClone({
        id: wf.id,
        name: wf.name,
        cwd: wf.cwd,
        assistant_permission_preset: wf.assistant_permission_preset,
        nodes: wf.nodes,
        edges: wf.edges,
      }),
      nodes,
      comms: [],
      status: 'running',
      cancelled: false,
      created_at: now,
      updated_at: now,
    };
    runs.set(run_id, run);
    save_workflow(db.home, wf.id, { last_run_id: run_id });
    _emit_run(run);

    if (single_node_id) {
      _node_def(run, single_node_id);
      _launch_batch(run, [single_node_id]);
    } else if (start_node_id) {
      _launch_batch(run, [start_node_id]);
    } else {
      const start_nodes = wf.nodes.filter(n => n.type === 'start').map(n => n.id);
      const roots = start_nodes.length
        ? start_nodes
        : wf.nodes.filter(n => !wf.edges.some(e => e.to === n.id && e.kind === 'flow')).map(n => n.id);
      _launch_batch(run, roots.length ? roots : [wf.nodes[0].id]);
    }
    return _public_run(run);
  }

  /**
   * @brief  发送节点间或助手到节点的通信消息（支持上游/同级/下游、优先级合并与打断重规划）
   */
  function send_comm(run_id, { from_node_id = null, target_node_id, message, interrupt = false, priority, sender = 'agent' }) {
    const run = runs.get(run_id);
    if (!run) throw new Error('运行记录不在活跃状态或不存在');
    const target = _node_def(run, target_node_id);
    const text = String(message || '').trim();
    if (!text) throw new Error('通信内容不能为空');
    const from_node = from_node_id ? run.snapshot.nodes.find(n => n.id === from_node_id) : null;
    if (from_node && from_node.allow_send_msg === false) throw new Error('源节点未开启发送通信权限');

    const prio = priority && PRIORITY_RANK[priority] != null ? priority
      : (sender === 'assistant' || sender === 'user') ? 'P0'
        : interrupt ? 'P1' : 'P2';
    const comm = {
      id: 'comm-' + randomUUID().slice(0, 8),
      run_id,
      from_node_id: from_node?.id || null,
      from_node_title: from_node?.title || (sender === 'user' ? '用户' : '工作流助手'),
      from_priority: from_node?.priority || 'high',
      target_node_id: target.id,
      target_node_title: target.title,
      message: text,
      priority: prio,
      interrupt: Boolean(interrupt || prio === 'P0'),
      sender,
      created_at: new Date().toISOString(),
    };
    run.comms.push(comm);
    append_workflow_comm(db.home, run_id, comm);
    engine.emit('workflow.comm', comm);

    const state = run.nodes[target.id];
    state.inbox.push(comm);

    const can_interrupt = prio === 'P0' || (comm.interrupt && target.allow_interrupt);
    const is_running = ['running', 'replanning'].includes(state.status);
    if (target.type !== 'agent') {
      _emit_run(run);
      return comm;
    }

    if (is_running && can_interrupt) {
      const key = `${run_id}:${target.id}`;
      clearTimeout(coalesce_timers.get(key));
      const timer = setTimeout(() => {
        coalesce_timers.delete(key);
        if (!run.cancelled && state.inbox.length > 0) _execute_interrupt(run, target, state);
      }, COALESCE_MS);
      timer.unref();
      coalesce_timers.set(key, timer);
    } else if (!is_running && (prio === 'P0' || (state.revisions || 0) < (target.max_revisions ?? 3))) {
      if (state.status !== 'idle' || prio === 'P0') {
        _launch_agent_node(run, target, { is_replan: state.status !== 'idle' });
      }
    }
    _emit_run(run);
    return comm;
  }

  /**
   * @brief  助手/用户/外部 Harness 对任意节点的管控与人工卡点决策
   */
  function node_input(run_id, node_id, { message = '', action, interrupt = true, sender = 'assistant' } = {}) {
    const run = runs.get(run_id);
    if (!run) throw new Error('运行记录不在活跃状态或不存在');
    const node = _node_def(run, node_id);
    const state = run.nodes[node_id];
    if (node.type === 'review' && action) {
      if (action === 'approve') {
        state.status = 'done';
        if (message.trim()) state.output = (state.output ? state.output + '\n\n' : '') + `[审批备注] ${message.trim()}`;
        save_workflow_node_output(db.home, run.id, node.id, state.output, { title: node.title, status: 'done' });
        _emit_run(run);
        _activate_downstream(run, node.id);
        return _public_run(run);
      }
      if (action === 'reject') {
        state.status = 'idle';
        const upstream = run.snapshot.edges.filter(e => e.to === node.id && e.kind === 'flow').map(e => e.from);
        for (const up_id of upstream) {
          send_comm(run_id, {
            from_node_id: node.id,
            target_node_id: up_id,
            message: message.trim() || '人工确认未通过，请根据要求修改后重新输出。',
            priority: 'P0',
            interrupt: true,
            sender,
          });
        }
        _sync_run_status(run);
        return _public_run(run);
      }
      throw new Error('未知审批动作: ' + action);
    }
    send_comm(run_id, { target_node_id: node_id, message, priority: 'P0', interrupt, sender });
    return _public_run(run);
  }

  /**
   * @brief  Agent 节点动态选择下一步激活的一个或多个下游节点
   */
  function select_route(run_id, node_id, next_nodes = []) {
    const run = runs.get(run_id);
    if (!run) throw new Error('运行记录不在活跃状态或不存在');
    const state = run.nodes[node_id];
    if (!state) throw new Error('节点不存在: ' + node_id);
    const allowed = new Set(run.snapshot.edges.filter(e => e.from === node_id && e.kind === 'flow').map(e => e.to));
    const list = (Array.isArray(next_nodes) ? next_nodes : [next_nodes]).filter(id => allowed.has(id));
    if (!list.length) throw new Error('未匹配任何合法的下游节点 ID');
    state.selected_routes = [...new Set(list)];
    _emit_run(run);
    return { run_id, node_id, selected_routes: state.selected_routes };
  }

  /**
   * @brief  停止整次工作流运行
   */
  function stop_run(run_id) {
    const run = runs.get(run_id);
    if (!run) throw new Error('运行记录不在活跃状态');
    run.cancelled = true;
    for (const [key, timer] of coalesce_timers) {
      if (key.startsWith(run_id + ':')) { clearTimeout(timer); coalesce_timers.delete(key); }
    }
    for (const state of Object.values(run.nodes)) {
      state.interrupting = false;
      if (state.current_task_id) engine.stop(state.current_task_id);
      if (['running', 'replanning', 'waiting_review', 'queued'].includes(state.status)) state.status = 'cancelled';
    }
    _sync_run_status(run);
    return _public_run(run);
  }

  /* ============================================================================
   *
   * 【第 4 层】查询与助手群聊派发区
   *
   * ==========================================================================*/

  function get_run(run_id) {
    const live = runs.get(run_id);
    if (live) return _public_run(live);
    return read_cache_item(db.home, 'workflow_runs', run_id).run;
  }

  function list_runs(wf_id) {
    const results = [];
    for (const run of runs.values()) {
      if (!wf_id || run.workflow_id === wf_id) results.push(_public_run(run));
    }
    const seen = new Set(results.map(r => r.id));
    const root = path.join(db.home, 'cache', 'workflow-runs');
    if (fs.existsSync(root)) {
      for (const name of fs.readdirSync(root)) {
        if (!SAFE_ID.test(name) || seen.has(name)) continue;
        const cached = _read_json(path.join(root, name, 'run.json'), null);
        if (cached && (!wf_id || cached.workflow_id === wf_id)) results.push(cached);
      }
    }
    return results.sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
  }

  function send_workspace_assistant_message(room_id, input = {}) {
    _migrate_legacy_assistant_rooms(db.home);
    const base_dir = _workspace_assistant_base(db.home);
    const room = get_room(db.home, room_id, { base_dir });
    const cwd = room.cwd;
    const all_wfs = list_workflows(db.home, { cwd });
    const active_wf_id = input.active_workflow_id || input.workflow_id || null;
    const active_wf = (active_wf_id && all_wfs.find(w => w.id === active_wf_id)) || all_wfs[0] || null;
    const target = HARNESSES.includes(input.target) ? input.target : 'antigravity';
    const preset = input.permission_preset || active_wf?.assistant_permission_preset || 'default';
    if (active_wf && ['default', 'strict', 'fast'].includes(preset) && preset !== active_wf.assistant_permission_preset) {
      save_workflow(db.home, active_wf.id, { assistant_permission_preset: preset });
    }
    const last_run = active_wf?.last_run_id ? (() => { try { return get_run(active_wf.last_run_id); } catch { return null; } })() : null;
    const summary = {
      cwd,
      workflows: all_wfs.map(w => ({ id: w.id, name: w.name, node_count: w.nodes.length, last_run_id: w.last_run_id })),
      active_workflow: active_wf ? {
        workflow_id: active_wf.id,
        name: active_wf.name,
        assistant_permission_preset: preset,
        nodes: active_wf.nodes.map(n => ({ id: n.id, title: n.title, type: n.type, harness: n.harness, route_mode: n.route_mode, allow_edits: n.allow_edits, allow_send_msg: n.allow_send_msg, allow_interrupt: n.allow_interrupt, priority: n.priority })),
        edges: active_wf.edges.map(e => ({ from: e.from, to: e.to, label: e.label })),
        last_run: last_run ? { id: last_run.id, status: last_run.status, nodes: Object.fromEntries(Object.entries(last_run.nodes).map(([k, v]) => [k, v.status])) } : null,
      } : null,
    };
    const system_prefix = [
      `[Agent-Hub 工作区助手 · cwd="${cwd}"${active_wf ? ` · 当前查看工作流="${active_wf.id}"` : ''}]`,
      '你独立归属于此工作区，可同时创建、查看、修改、运行此工作区下的多条工作流（workflow_list、workflow_get、workflow_create、workflow_save、workflow_run、workflow_stop、workflow_status、workflow_read_cache、workflow_node_input、workflow_node_message、ask_user_questionnaire）。',
      '当前工作区工作流摘要：\n```json\n' + JSON.stringify(summary, null, 2) + '\n```',
    ].join('\n');
    const resolved_session = Object.hasOwn(input, 'external_session_id')
      ? (input.external_session_id || undefined)
      : (room.harness_sessions?.[target] || undefined);
    const task = engine.dispatch({
      target,
      cwd,
      room_id,
      room_base_dir: base_dir,
      keep_native_session: true,
      ephemeral_native: false,
      allow_edits: input.allow_edits === true,
      model: input.model || undefined,
      effort: input.effort || undefined,
      fast_mode: input.fast_mode,
      permission_preset: preset,
      external_session_id: resolved_session,
      context_mode: input.context_mode || 'smart',
      workflow_id: active_wf?.id || undefined,
      attachments: input.attachments,
      prompt: input.prompt || input.content,
      system_prefix,
    });
    return { task, room: get_room(db.home, room_id, { base_dir }) };
  }

  function send_assistant_message(wf_id, room_id, input = {}) {
    return send_workspace_assistant_message(room_id, { ...input, active_workflow_id: wf_id });
  }

  function close() {
    for (const timer of coalesce_timers.values()) clearTimeout(timer);
    coalesce_timers.clear();
  }

  return {
    run_workflow,
    send_comm,
    node_input,
    select_route,
    stop_run,
    get_run,
    list_runs,
    send_workspace_assistant_message,
    send_assistant_message,
    close,
  };
}
