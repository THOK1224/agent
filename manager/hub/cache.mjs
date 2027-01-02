/**
 *******************************************************************************
 * @file  cache.mjs
 * @brief 临时会话与工作流运行缓存区（.agent-hub/cache/，默认保留最近 20 条）
 *******************************************************************************
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const MAX_CACHE_ITEMS = 20;
const SAFE_ID = /^[\w-]+$/;

function _safe(id, label = 'ID') {
  const val = String(id || '');
  if (!SAFE_ID.test(val)) throw new Error('无效的' + label);
  return val;
}

function _kind_dir(home, kind) {
  const map = { workflow_runs: 'workflow-runs', mcp_tasks: 'mcp-tasks' };
  const sub = map[kind];
  if (!sub) throw new Error('未知缓存类型: ' + kind);
  return path.join(home, 'cache', sub);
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

function _read_jsonl(file, limit = 500) {
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); }
    catch { /* 跳过未写完的末尾行 */ }
  }
  return limit ? rows.slice(-limit) : rows;
}

function _dir_size(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += _dir_size(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

function _prune_kind(home, kind, max_items = MAX_CACHE_ITEMS) {
  const root = _kind_dir(home, kind);
  if (!fs.existsSync(root)) return 0;
  const items = [];
  for (const name of fs.readdirSync(root)) {
    const full = path.join(root, name);
    try {
      const st = fs.statSync(full);
      if (st.isDirectory()) items.push({ name, full, mtime: st.mtimeMs });
    } catch { /* 忽略已删除项 */ }
  }
  if (items.length <= max_items) return 0;
  items.sort((a, b) => b.mtime - a.mtime);
  let removed = 0;
  for (const old of items.slice(max_items)) {
    fs.rmSync(old.full, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/* ============================================================================
 *
 * 【第 1 层】写入与裁剪区
 *
 * ==========================================================================*/

/**
 * @brief  保存跨端 MCP 临时任务的过程与输出缓存
 */
export function save_mcp_task_cache(home, task, events = [], max_items = MAX_CACHE_ITEMS) {
  const id = _safe(task?.id, '任务 ID');
  const dir = path.join(_kind_dir(home, 'mcp_tasks'), id);
  fs.mkdirSync(dir, { recursive: true });
  const meta = {
    id,
    kind: 'mcp_tasks',
    title: task.title || String(task.prompt || '').slice(0, 60) || id,
    from_harness: task.from_harness || null,
    to_harness: task.to_harness || null,
    cwd: task.cwd || '',
    model: task.model || null,
    effort: task.effort || null,
    fast_mode: Boolean(task.fast_mode),
    allow_edits: Boolean(task.allow_edits),
    status: task.status || 'done',
    error: task.error || null,
    created_at: task.created_at || new Date().toISOString(),
    updated_at: task.updated_at || new Date().toISOString(),
  };
  _write_json(path.join(dir, 'meta.json'), meta);
  fs.writeFileSync(path.join(dir, 'output.md'), String(task.result || task.error || ''), 'utf8');
  const lines = events.map(e => JSON.stringify(e)).join('\n');
  fs.writeFileSync(path.join(dir, 'events.jsonl'), lines ? lines + '\n' : '', 'utf8');
  _prune_kind(home, 'mcp_tasks', max_items);
  return { ...meta, dir };
}

/**
 * @brief  保存工作流单次运行的完整快照（run.json），并按保留上限自动裁剪
 */
export function save_workflow_run_cache(home, run, max_items = MAX_CACHE_ITEMS) {
  const run_id = _safe(run?.id, '运行 ID');
  const dir = path.join(_kind_dir(home, 'workflow_runs'), run_id);
  fs.mkdirSync(path.join(dir, 'nodes'), { recursive: true });
  _write_json(path.join(dir, 'run.json'), run);
  _prune_kind(home, 'workflow_runs', max_items);
  return dir;
}

/**
 * @brief  保存工作流单个节点的最终交付物与元数据
 */
export function save_workflow_node_output(home, run_id, node_id, content, meta = {}) {
  const dir = path.join(_kind_dir(home, 'workflow_runs'), _safe(run_id, '运行 ID'), 'nodes', _safe(node_id, '节点 ID'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'output.md'), String(content || ''), 'utf8');
  _write_json(path.join(dir, 'meta.json'), { ...meta, node_id, updated_at: new Date().toISOString() });
  return path.join(dir, 'output.md');
}

/**
 * @brief  追加工作流单个节点的运行事件到 events.jsonl
 */
export function append_workflow_node_event(home, run_id, node_id, event) {
  const dir = path.join(_kind_dir(home, 'workflow_runs'), _safe(run_id, '运行 ID'), 'nodes', _safe(node_id, '节点 ID'));
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ ...event, created_at: event.created_at || new Date().toISOString() }) + '\n', 'utf8');
}

/**
 * @brief  追加工作流节点间通信记录到 messages.jsonl
 */
export function append_workflow_comm(home, run_id, comm) {
  const dir = path.join(_kind_dir(home, 'workflow_runs'), _safe(run_id, '运行 ID'));
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'messages.jsonl'), JSON.stringify(comm) + '\n', 'utf8');
}

/* ============================================================================
 *
 * 【第 2 层】查询、读取与清理区
 *
 * ==========================================================================*/

/**
 * @brief  列出全部缓存项及占用字节数
 */
export function list_cache(home) {
  const result = { workflow_runs: [], mcp_tasks: [], max_items: MAX_CACHE_ITEMS, total_bytes: 0 };
  for (const kind of ['workflow_runs', 'mcp_tasks']) {
    const root = _kind_dir(home, kind);
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root)) {
      if (!SAFE_ID.test(name)) continue;
      const dir = path.join(root, name);
      if (!fs.statSync(dir).isDirectory()) continue;
      const size_bytes = _dir_size(dir);
      result.total_bytes += size_bytes;
      if (kind === 'workflow_runs') {
        const run = _read_json(path.join(dir, 'run.json'), null);
        if (!run) continue;
        result.workflow_runs.push({
          id: run.id,
          kind,
          workflow_id: run.workflow_id,
          workflow_name: run.workflow_name || run.workflow_id,
          cwd: run.cwd || '',
          status: run.status || 'done',
          node_count: Object.keys(run.nodes || {}).length,
          comm_count: (run.comms || []).length,
          size_bytes,
          created_at: run.created_at,
          updated_at: run.updated_at,
        });
      } else {
        const meta = _read_json(path.join(dir, 'meta.json'), null);
        if (!meta) continue;
        result.mcp_tasks.push({ ...meta, kind, size_bytes });
      }
    }
    result[kind].sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
  }
  return result;
}

/**
 * @brief  读取单条缓存详情（支持工作流运行按节点过滤）
 */
export function read_cache_item(home, kind, id, { node_id } = {}) {
  const dir = path.join(_kind_dir(home, kind), _safe(id, '缓存 ID'));
  if (!fs.existsSync(dir)) throw new Error('缓存项不存在');
  if (kind === 'mcp_tasks') {
    const meta = _read_json(path.join(dir, 'meta.json'), {});
    const output = fs.existsSync(path.join(dir, 'output.md')) ? fs.readFileSync(path.join(dir, 'output.md'), 'utf8') : '';
    const events = _read_jsonl(path.join(dir, 'events.jsonl'), 200);
    return { kind, meta, output, events, size_bytes: _dir_size(dir) };
  }
  const run = _read_json(path.join(dir, 'run.json'), null);
  if (!run) throw new Error('运行缓存损坏');
  const comms = _read_jsonl(path.join(dir, 'messages.jsonl'), 500);
  const nodes_dir = path.join(dir, 'nodes');
  const nodes = {};
  if (node_id) {
    const ndir = path.join(nodes_dir, _safe(node_id, '节点 ID'));
    nodes[node_id] = {
      meta: _read_json(path.join(ndir, 'meta.json'), run.nodes?.[node_id] || {}),
      output: fs.existsSync(path.join(ndir, 'output.md')) ? fs.readFileSync(path.join(ndir, 'output.md'), 'utf8') : '',
      events: _read_jsonl(path.join(ndir, 'events.jsonl'), 200),
    };
  } else if (fs.existsSync(nodes_dir)) {
    for (const name of fs.readdirSync(nodes_dir)) {
      if (!SAFE_ID.test(name)) continue;
      const ndir = path.join(nodes_dir, name);
      if (!fs.statSync(ndir).isDirectory()) continue;
      nodes[name] = {
        meta: _read_json(path.join(ndir, 'meta.json'), run.nodes?.[name] || {}),
        output: fs.existsSync(path.join(ndir, 'output.md')) ? fs.readFileSync(path.join(ndir, 'output.md'), 'utf8') : '',
        events: _read_jsonl(path.join(ndir, 'events.jsonl'), 100),
      };
    }
  }
  return { kind, run, comms, nodes, size_bytes: _dir_size(dir) };
}

/**
 * @brief  删除单条缓存
 */
export function delete_cache_item(home, kind, id) {
  const dir = path.join(_kind_dir(home, kind), _safe(id, '缓存 ID'));
  if (!fs.existsSync(dir)) throw new Error('缓存项不存在');
  fs.rmSync(dir, { recursive: true, force: true });
  return { deleted: id, kind };
}

/**
 * @brief  清空指定类型或全部缓存
 */
export function clear_cache(home, kind) {
  const kinds = kind ? [kind] : ['workflow_runs', 'mcp_tasks'];
  let removed = 0;
  for (const k of kinds) {
    const root = _kind_dir(home, k);
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root)) {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
      removed += 1;
    }
  }
  return { cleared: kinds, removed };
}
