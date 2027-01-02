/**
 *******************************************************************************
 * @file  rooms.mjs
 * @brief 项目登记、brain/<room-id>/ 群聊室目录、transcript.md 同步与三层智能增量上下文
 *******************************************************************************
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const HARNESS_NAMES = { codex: 'Codex', antigravity: 'Antigravity', dsh: 'DSH' };
const SAFE_ID = /^[\w-]+$/;
const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);

function _norm(dir) {
  if (!dir) return '';
  return path.resolve(String(dir)).replace(/[\\/]+$/, '').toLowerCase();
}

function _read_json(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function _write_json(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function _room_dir(home, room_id, base_dir) {
  if (!SAFE_ID.test(String(room_id || ''))) throw new Error('无效的群聊室 ID');
  return path.join(base_dir || path.join(home, 'brain'), room_id);
}

function _projects_file(home) {
  return path.join(home, 'projects.json');
}

/* ============================================================================
 *
 * 【第 1 层】项目管理区
 *
 * ==========================================================================*/

function _discover_external_projects(registry, db) {
  const found = [];
  const agy_home = registry?.harnesses?.antigravity?.home || path.join(os.homedir(), '.gemini');
  const agy_dir = path.join(agy_home, 'config/projects');
  if (fs.existsSync(agy_dir)) {
    for (const file of fs.readdirSync(agy_dir)) {
      if (!file.endsWith('.json')) continue;
      const data = _read_json(path.join(agy_dir, file), null);
      for (const res of data?.projectResources?.resources || []) {
        const folder_uri = res?.folderUri || res?.gitFolder?.folderUri || res?.localFolder?.folderUri || res?.directory?.folderUri;
        if (!folder_uri?.startsWith('file:')) continue;
        try {
          const dir = decodeURIComponent(new URL(folder_uri).pathname).replace(/^\/([a-z]:)/i, '$1');
          found.push({ cwd: path.resolve(dir), name: data.name || path.basename(dir), source: 'antigravity' });
        } catch { /* 跳过无效 URI */ }
      }
    }
  }

  const dsh_home = registry?.harnesses?.dsh?.home || path.join(os.homedir(), '.dsh');
  const dsh_ws = _read_json(path.join(dsh_home, 'storages/workspace.json'), null);
  for (const ws of Object.values(dsh_ws?.tables?.workspaces || {})) {
    const env = dsh_ws?.tables?.environments?.[ws.defaultEnvironmentId];
    for (const res of env?.resources || []) {
      if (res?.kind === 'dir' && res.path) {
        found.push({ cwd: path.resolve(res.path), name: ws.title || path.basename(res.path), source: 'dsh' });
      }
    }
  }

  if (db) {
    for (const row of [...db.sessions.list(), ...db.tasks.list()]) {
      if (row.cwd) found.push({ cwd: path.resolve(row.cwd), name: path.basename(row.cwd), source: 'hub' });
    }
  }
  return found;
}

function _load_project_store(home) {
  const raw = _read_json(_projects_file(home), []);
  if (Array.isArray(raw)) return { projects: raw, hidden: [] };
  return {
    projects: Array.isArray(raw?.projects) ? raw.projects : [],
    hidden: Array.isArray(raw?.hidden) ? raw.hidden : [],
  };
}

function _save_project_store(home, store) {
  _write_json(_projects_file(home), {
    projects: store.projects,
    hidden: [...new Set(store.hidden.map(_norm).filter(Boolean))],
  });
}

/**
 * @brief  合并手动登记项目与三家已发现工作区路径（过滤已移除项）
 */
export function list_projects(home, registry = {}, db = null) {
  const store = _load_project_store(home);
  const hidden_set = new Set(store.hidden.map(_norm));
  const by_key = new Map();
  for (const item of store.projects) {
    if (!item?.cwd) continue;
    const key = _norm(item.cwd);
    if (hidden_set.has(key)) continue;
    by_key.set(key, {
      id: item.id,
      name: item.name || path.basename(item.cwd),
      cwd: path.resolve(item.cwd),
      source: 'user',
      created_at: item.created_at,
      pinned: Boolean(item.pinned),
    });
  }
  for (const ext of _discover_external_projects(registry, db)) {
    if (!path.isAbsolute(ext.cwd) || !fs.existsSync(ext.cwd)) continue;
    const key = _norm(ext.cwd);
    if (hidden_set.has(key)) continue;
    if (!by_key.has(key)) {
      by_key.set(key, {
        id: 'auto-' + Buffer.from(key).toString('base64url').slice(0, 18),
        name: ext.name || path.basename(ext.cwd),
        cwd: ext.cwd,
        source: ext.source,
        pinned: false,
      });
    }
  }
  return [...by_key.values()].sort((a, b) => Number(b.source === 'user') - Number(a.source === 'user') || a.name.localeCompare(b.name, 'zh-CN'));
}

/**
 * @brief  登记新项目（仅记录名称与绝对目录，不修改磁盘项目内容；若曾隐藏则自动恢复）
 */
export function create_project(home, { name, cwd }) {
  const target = String(cwd || '').trim();
  if (!target || !path.isAbsolute(target) || !fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error('请选择有效的本机绝对目录路径');
  }
  const resolved = path.resolve(target);
  const key = _norm(resolved);
  const store = _load_project_store(home);
  store.hidden = store.hidden.filter(h => _norm(h) !== key);
  const existing = store.projects.find(p => _norm(p.cwd) === key);
  if (existing) {
    if (name?.trim()) existing.name = name.trim();
    _save_project_store(home, store);
    return { ...existing, source: 'user' };
  }
  const entry = {
    id: 'proj-' + randomUUID().slice(0, 8),
    name: name?.trim() || path.basename(resolved),
    cwd: resolved,
    created_at: new Date().toISOString(),
  };
  store.projects.push(entry);
  _save_project_store(home, store);
  return { ...entry, source: 'user' };
}

/**
 * @brief  从 Agent-Hub 移除项目并删除其 brain 群聊会话（不删本地文件夹与各 Harness 原生会话）
 */
export function delete_project(home, id, { cwd, registry = {}, db = null } = {}) {
  const store = _load_project_store(home);
  const match = store.projects.find(p => p.id === id) || (cwd ? store.projects.find(p => _norm(p.cwd) === _norm(cwd)) : null);
  let target_cwd = match?.cwd || cwd || null;
  if (!target_cwd) {
    const visible = list_projects(home, registry, db);
    target_cwd = visible.find(p => p.id === id)?.cwd || null;
  }
  if (!target_cwd) throw new Error('项目不存在');
  const key = _norm(target_cwd);
  store.projects = store.projects.filter(p => p.id !== id && _norm(p.cwd) !== key);
  if (!store.hidden.some(h => _norm(h) === key)) store.hidden.push(key);
  _save_project_store(home, store);

  const removed_rooms = [];
  for (const room of list_rooms(home, { cwd: target_cwd })) {
    delete_room(home, room.id);
    removed_rooms.push(room.id);
  }
  return { deleted: id, cwd: path.resolve(target_cwd), removed_rooms };
}

/* ============================================================================
 *
 * 【第 2 层】群聊室目录与消息存储区
 *
 * ==========================================================================*/

function _render_transcript(meta, messages) {
  const lines = [
    `# ${meta.title || '未命名会话'}`,
    '',
    `- **Room ID**: \`${meta.id}\``,
    `- **工作区**: \`${meta.cwd}\``,
    `- **更新时间**: ${meta.updated_at}`,
    '',
    '---',
    '',
  ];
  for (const msg of messages) {
    const label = msg.role === 'user'
      ? `用户${msg.target ? ` → @${HARNESS_NAMES[msg.target] || msg.target}` : ''}`
      : msg.role === 'handoff'
        ? `协作 · ${HARNESS_NAMES[msg.from_harness] || msg.from_harness} → ${HARNESS_NAMES[msg.target] || msg.target}`
        : `${HARNESS_NAMES[msg.harness] || msg.harness || 'Assistant'}`;
    const tags = [
      msg.model,
      msg.effort,
      msg.fast_mode ? 'Fast' : null,
      msg.status === 'failed' ? '失败' : null,
    ].filter(Boolean).join(' · ');
    lines.push(`## #${msg.seq} ${label}${tags ? ` (${tags})` : ''}`);
    lines.push(`*${msg.created_at}*${msg.task_id ? ` · task: \`${msg.task_id}\`` : ''}`);
    lines.push('');
    lines.push(msg.content || msg.error || '');
    if (Array.isArray(msg.attachments) && msg.attachments.length) {
      lines.push('');
      lines.push('**附件**: ' + msg.attachments.map(a => `\`${a.name || path.basename(a.path || '')}\` (${a.path || ''})`).join(', '));
    }
    lines.push('');
    lines.push('---');
    lines.push('');
  }
  return lines.join('\n');
}

function _sync_transcript(dir, meta, messages) {
  const target = path.join(dir, 'transcript.md');
  const tmp = target + '.' + randomUUID();
  fs.writeFileSync(tmp, _render_transcript(meta, messages), 'utf8');
  fs.renameSync(tmp, target);
}

/**
 * @brief  创建新的项目群聊室（brain/<room-id>/{meta.json, messages.jsonl, transcript.md, artifacts/}）
 */
export function create_room(home, { cwd, project_id, title, base_dir }) {
  const resolved = path.resolve(String(cwd || '').trim());
  if (!cwd || !path.isAbsolute(resolved) || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error('需要有效的项目工作区绝对路径');
  }
  const now = new Date().toISOString();
  const id = 'room-' + randomUUID().slice(0, 12);
  const dir = _room_dir(home, id, base_dir);
  fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
  const meta = {
    id,
    title: title?.trim() || '新会话',
    cwd: resolved,
    project_id: project_id || null,
    cursors: {},
    harness_sessions: {},
    message_count: 0,
    created_at: now,
    updated_at: now,
  };
  _write_json(path.join(dir, 'meta.json'), meta);
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), '', 'utf8');
  _sync_transcript(dir, meta, []);
  return { ...meta, transcript_path: path.join(dir, 'transcript.md') };
}

/**
 * @brief  读取单个群聊室的全部消息
 */
export function read_messages(home, room_id, { limit, base_dir } = {}) {
  const file = path.join(_room_dir(home, room_id, base_dir), 'messages.jsonl');
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); }
    catch { /* 跳过损坏行 */ }
  }
  return limit ? rows.slice(-limit) : rows;
}

/**
 * @brief  获取群聊室元数据与消息列表
 */
export function get_room(home, room_id, { limit, base_dir } = {}) {
  const dir = _room_dir(home, room_id, base_dir);
  const meta = _read_json(path.join(dir, 'meta.json'), null);
  if (!meta) throw new Error('群聊室不存在');
  return {
    ...meta,
    transcript_path: path.join(dir, 'transcript.md'),
    messages: read_messages(home, room_id, { limit, base_dir }),
  };
}

/**
 * @brief  列出所有群聊室（可按 cwd 与 base_dir 过滤）
 */
export function list_rooms(home, { cwd, base_dir } = {}) {
  const root = base_dir || path.join(home, 'brain');
  if (!fs.existsSync(root)) return [];
  const key = cwd ? _norm(cwd) : null;
  const rooms = [];
  for (const name of fs.readdirSync(root)) {
    if (!SAFE_ID.test(name)) continue;
    const meta = _read_json(path.join(root, name, 'meta.json'), null);
    if (!meta) continue;
    if (key && _norm(meta.cwd) !== key) continue;
    rooms.push({ ...meta, transcript_path: path.join(root, name, 'transcript.md') });
  }
  return rooms.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
}

/**
 * @brief  更新群聊室标题或元数据
 */
export function update_room(home, room_id, patch = {}, { base_dir } = {}) {
  const dir = _room_dir(home, room_id, base_dir);
  const meta = _read_json(path.join(dir, 'meta.json'), null);
  if (!meta) throw new Error('群聊室不存在');
  if (typeof patch.title === 'string' && patch.title.trim()) meta.title = patch.title.trim().slice(0, 120);
  if (patch.cursors && typeof patch.cursors === 'object') meta.cursors = { ...meta.cursors, ...patch.cursors };
  if (patch.harness_sessions && typeof patch.harness_sessions === 'object') {
    meta.harness_sessions = { ...meta.harness_sessions, ...patch.harness_sessions };
  }
  meta.updated_at = new Date().toISOString();
  _write_json(path.join(dir, 'meta.json'), meta);
  _sync_transcript(dir, meta, read_messages(home, room_id, { base_dir }));
  return { ...meta, transcript_path: path.join(dir, 'transcript.md') };
}

/**
 * @brief  删除群聊室目录
 */
export function delete_room(home, room_id, { base_dir } = {}) {
  const dir = _room_dir(home, room_id, base_dir);
  if (!fs.existsSync(dir)) throw new Error('群聊室不存在');
  fs.rmSync(dir, { recursive: true, force: true });
  return { deleted: room_id };
}

/**
 * @brief  向群聊室追加消息，同步更新 meta.json 与 transcript.md
 */
export function append_message(home, room_id, msg, { base_dir } = {}) {
  const dir = _room_dir(home, room_id, base_dir);
  const meta = _read_json(path.join(dir, 'meta.json'), null);
  if (!meta) throw new Error('群聊室不存在');
  const existing = read_messages(home, room_id, { base_dir });
  const seq = (existing.at(-1)?.seq || 0) + 1;
  const entry = {
    id: msg.id || 'msg-' + randomUUID().slice(0, 10),
    room_id,
    seq,
    role: msg.role || 'assistant',
    target: msg.target || null,
    from_harness: msg.from_harness || null,
    harness: msg.harness || null,
    model: msg.model || null,
    effort: msg.effort || null,
    fast_mode: msg.fast_mode ?? null,
    task_id: msg.task_id || null,
    external_session_id: msg.external_session_id || null,
    status: msg.status || 'done',
    content: msg.content || '',
    error: msg.error || null,
    duration_ms: msg.duration_ms ?? null,
    attachments: Array.isArray(msg.attachments) && msg.attachments.length ? msg.attachments : undefined,
    checkpoint: msg.checkpoint?.tree ? msg.checkpoint : undefined,
    created_at: new Date().toISOString(),
  };
  fs.appendFileSync(path.join(dir, 'messages.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
  meta.message_count = seq;
  meta.updated_at = entry.created_at;
  if (entry.role === 'user' && (meta.title === '新会话' || !meta.title) && entry.content.trim()) {
    meta.title = entry.content.trim().replace(/\s+/g, ' ').slice(0, 32);
  }
  _write_json(path.join(dir, 'meta.json'), meta);
  _sync_transcript(dir, meta, [...existing, entry]);
  return { message: entry, meta: { ...meta, transcript_path: path.join(dir, 'transcript.md') } };
}

/* ============================================================================
 *
 * 【第 3 层】三层智能增量上下文区
 *
 * ==========================================================================*/

function _format_ctx_msg(msg) {
  const who = msg.role === 'user'
    ? '用户'
    : msg.role === 'handoff'
      ? `${HARNESS_NAMES[msg.from_harness] || msg.from_harness} → ${HARNESS_NAMES[msg.target] || msg.target}`
      : (HARNESS_NAMES[msg.harness] || msg.harness || 'Assistant');
  const body = (msg.content || msg.error || '').trim();
  if (!body) return '';
  return `[${who}] ${body.length > 1500 ? body.slice(0, 1500) + '…' : body}`;
}

/**
 * @brief  构建发送给目标 Harness 的群聊上下文前缀（智能增量 / 近期全部 / 不携带 + transcript.md 指针）
 */
export function build_room_context(home, room_id, target, {
  mode = 'smart',
  has_session = false,
  exclude_seq = null,
  max_messages = 8,
  max_chars = 6000,
  base_dir,
} = {}) {
  const dir = _room_dir(home, room_id, base_dir);
  const meta = _read_json(path.join(dir, 'meta.json'), null);
  if (!meta) return { prefix: '', latest_seq: 0 };
  const transcript = path.join(dir, 'transcript.md');
  const all = read_messages(home, room_id, { base_dir });
  const latest_seq = all.at(-1)?.seq || 0;
  const pointer = `[Agent-Hub 群聊室 room_id="${room_id}"；完整对话记录: ${transcript}；若需向其他 Harness 派发协作任务，请携带 room_id="${room_id}"；如需更早细节可读取该文件或调用 room_read_history]`;

  if (mode === 'none') return { prefix: pointer, latest_seq };

  const candidates = all.filter(m => m.seq !== exclude_seq && (m.role === 'user' || m.role === 'assistant'));
  let selected = [];
  if (mode === 'recent') {
    selected = candidates.slice(-max_messages);
  } else {
    const cursor = meta.cursors?.[target] || 0;
    const unread = candidates.filter(m => m.seq > cursor);
    const has_other = unread.some(m => m.role === 'assistant' && m.harness !== target);
    if (has_session && !has_other) {
      return { prefix: pointer, latest_seq };
    }
    selected = (unread.length ? unread : (has_session ? [] : candidates)).slice(-max_messages);
  }

  if (!selected.length) return { prefix: pointer, latest_seq };
  const chunks = [];
  let total = 0;
  for (let i = selected.length - 1; i >= 0; i -= 1) {
    const text = _format_ctx_msg(selected[i]);
    if (!text) continue;
    if (total + text.length > max_chars && chunks.length) break;
    chunks.unshift(text);
    total += text.length;
  }
  if (!chunks.length) return { prefix: pointer, latest_seq };
  return {
    prefix: `${pointer}\n\n<shared_room_context>\n${chunks.join('\n\n')}\n</shared_room_context>`,
    latest_seq,
  };
}

/**
 * @brief  标记目标 Harness 已读到指定 seq，并记录其在该群聊室绑定的底层 session_id
 */
export function mark_room_seen(home, room_id, target, seq, external_session_id = null, { base_dir } = {}) {
  const dir = _room_dir(home, room_id, base_dir);
  const meta = _read_json(path.join(dir, 'meta.json'), null);
  if (!meta) return null;
  meta.cursors = { ...meta.cursors, [target]: Math.max(meta.cursors?.[target] || 0, seq || 0) };
  if (external_session_id) {
    meta.harness_sessions = { ...meta.harness_sessions, [target]: external_session_id };
  }
  meta.updated_at = new Date().toISOString();
  _write_json(path.join(dir, 'meta.json'), meta);
  return meta;
}

/* ============================================================================
 *
 * 【第 4 层】Git 快照、撤销、附件与会话解绑区
 *
 * ==========================================================================*/

function _git(args, cwd, env = process.env) {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });
}

function _with_temp_index(repo_root, fn) {
  const tmp_idx = path.join(os.tmpdir(), 'agent-hub-idx-' + randomUUID());
  try {
    const raw_idx = _git(['rev-parse', '--git-path', 'index'], repo_root).trim();
    const real_idx = path.resolve(repo_root, raw_idx);
    if (fs.existsSync(real_idx)) fs.copyFileSync(real_idx, tmp_idx);
    return fn({ ...process.env, GIT_INDEX_FILE: tmp_idx });
  } finally {
    try { fs.rmSync(tmp_idx, { force: true }); } catch { /* 忽略清理异常 */ }
  }
}

function _parse_name_status_z(output) {
  const parts = String(output || '').split('\0');
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const rel_path = parts[i + 1];
    if (!status || !rel_path) continue;
    changes.push({ status: status[0], path: rel_path });
  }
  return changes;
}

function _snapshot_tree(repo_root) {
  return _with_temp_index(repo_root, env => {
    _git(['add', '-A'], repo_root, env);
    return _git(['write-tree'], repo_root, env).trim();
  });
}

/**
 * @brief  使用临时索引抓取当前 Git 工作区快照（包含未跟踪文件，不改动真实暂存区）
 */
export function capture_git_checkpoint(cwd) {
  try {
    if (!cwd || !fs.existsSync(cwd)) return null;
    const repo_root = _git(['rev-parse', '--show-toplevel'], cwd).trim();
    if (!repo_root) return null;
    const tree = _snapshot_tree(repo_root);
    return /^[\da-f]{40,64}$/i.test(tree) ? { repo_root: path.resolve(repo_root), tree } : null;
  } catch {
    return null;
  }
}

/**
 * @brief  对比快照与当前工作区的文件变更清单
 */
export function diff_git_checkpoint(cwd, checkpoint) {
  if (!checkpoint?.tree || !checkpoint?.repo_root) {
    return { git_available: false, changed_files: [], changed_count: 0 };
  }
  try {
    const repo_root = checkpoint.repo_root;
    if (!fs.existsSync(repo_root)) return { git_available: false, changed_files: [], changed_count: 0 };
    const obj_type = _git(['cat-file', '-t', checkpoint.tree], repo_root).trim();
    if (obj_type !== 'tree') return { git_available: false, changed_files: [], changed_count: 0 };
    const cur_tree = _snapshot_tree(repo_root);
    if (cur_tree === checkpoint.tree) return { git_available: true, changed_files: [], changed_count: 0 };
    const raw = _git(['diff-tree', '-r', '--no-renames', '--name-status', '-z', checkpoint.tree, cur_tree], repo_root);
    const changed_files = _parse_name_status_z(raw);
    return { git_available: true, changed_files, changed_count: changed_files.length };
  } catch (err) {
    return { git_available: false, changed_files: [], changed_count: 0, error: err.message };
  }
}

/**
 * @brief  将 Git 工作区还原到指定快照（删除新增文件并覆盖改动/删除文件，不污染真实暂存区）
 */
export function restore_git_checkpoint(cwd, checkpoint) {
  const diff = diff_git_checkpoint(cwd, checkpoint);
  if (!diff.git_available) return { restored: false, changed_count: 0, error: diff.error || '当前目录无可用 Git 快照' };
  const repo_root = path.resolve(checkpoint.repo_root);
  const root_prefix = repo_root.endsWith(path.sep) ? repo_root : repo_root + path.sep;
  for (const item of diff.changed_files) {
    if (item.status !== 'A') continue;
    const segments = item.path.split(/[\\/]/);
    if (segments.includes('.git')) continue;
    const abs = path.resolve(repo_root, item.path);
    if (!abs.startsWith(root_prefix)) continue;
    try { fs.rmSync(abs, { force: true }); } catch { /* 单文件删除失败继续 */ }
    let parent = path.dirname(abs);
    while (parent.startsWith(root_prefix) && parent !== repo_root) {
      try {
        if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
        else break;
      } catch { break; }
      parent = path.dirname(parent);
    }
  }
  _with_temp_index(repo_root, env => {
    _git(['read-tree', checkpoint.tree], repo_root, env);
    _git(['checkout-index', '-a', '-f'], repo_root, env);
  });
  return { restored: true, changed_count: diff.changed_count };
}

/**
 * @brief  预览撤销到某条用户消息时的文件变更情况
 */
export function preview_undo_room(home, room_id, target_seq, { base_dir } = {}) {
  const all = read_messages(home, room_id, { base_dir });
  const target = all.find(m => m.seq === Number(target_seq) && m.role === 'user');
  if (!target) throw new Error('未找到对应的用户消息');
  const room = get_room(home, room_id, { base_dir });
  const diff = diff_git_checkpoint(room.cwd, target.checkpoint);
  return {
    seq: target.seq,
    removed_messages: all.filter(m => m.seq >= target.seq).length,
    ...diff,
  };
}

/**
 * @brief  将群聊室回退到指定用户消息之前，可选同时还原工作区文件快照
 */
export function undo_room_to_message(home, room_id, target_seq, { restore_files = false, base_dir } = {}) {
  const dir = _room_dir(home, room_id, base_dir);
  const meta = _read_json(path.join(dir, 'meta.json'), null);
  if (!meta) throw new Error('群聊室不存在');
  const seq_num = Number(target_seq);
  const all = read_messages(home, room_id, { base_dir });
  const target = all.find(m => m.seq === seq_num && m.role === 'user');
  if (!target) throw new Error('未找到对应的用户消息');

  const files_res = restore_files && target.checkpoint?.tree
    ? restore_git_checkpoint(meta.cwd, target.checkpoint)
    : { restored: false, changed_count: 0 };

  const kept = all.filter(m => m.seq < seq_num);
  const msg_file = path.join(dir, 'messages.jsonl');
  const tmp_msg = msg_file + '.' + randomUUID();
  fs.writeFileSync(tmp_msg, kept.map(m => JSON.stringify(m)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
  fs.renameSync(tmp_msg, msg_file);

  const last_seq = kept.at(-1)?.seq || 0;
  meta.message_count = last_seq;
  meta.updated_at = new Date().toISOString();
  const next_cursors = {};
  for (const [h, cur] of Object.entries(meta.cursors || {})) {
    next_cursors[h] = Math.min(Number(cur) || 0, last_seq);
  }
  meta.cursors = next_cursors;

  const kept_sessions = new Set(kept.map(m => m.external_session_id).filter(Boolean));
  const next_bindings = {};
  for (const [h, sid] of Object.entries(meta.harness_sessions || {})) {
    if (kept_sessions.has(sid)) next_bindings[h] = sid;
  }
  meta.harness_sessions = next_bindings;
  _write_json(path.join(dir, 'meta.json'), meta);
  _sync_transcript(dir, meta, kept);

  return {
    room: get_room(home, room_id, { base_dir }),
    restored_prompt: target.content || '',
    restored_attachments: target.attachments || [],
    files_restored: files_res,
  };
}

/**
 * @brief  保存粘贴/拖拽上传的附件至群聊室 artifacts/ 目录
 */
export function save_room_attachment(home, room_id, { name, mime, data_base64 }, { base_dir } = {}) {
  const dir = _room_dir(home, room_id, base_dir);
  if (!fs.existsSync(path.join(dir, 'meta.json'))) throw new Error('群聊室不存在');
  const raw_b64 = String(data_base64 || '').replace(/^data:[^;]+;base64,/, '');
  const buf = Buffer.from(raw_b64, 'base64');
  if (!buf.length) throw new Error('附件内容为空');
  if (buf.length > MAX_ATTACHMENT_BYTES) throw new Error('单个附件不能超过 16 MB');

  const original = path.basename(String(name || 'attachment.bin'));
  const safe_name = original.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(0, 80) || 'attachment.bin';
  const ext = path.extname(safe_name).toLowerCase();
  const is_image = String(mime || '').startsWith('image/') || IMAGE_EXTS.has(ext);
  const filename = `${Date.now()}-${randomUUID().slice(0, 6)}-${safe_name}`;
  const artifacts_dir = path.join(dir, 'artifacts');
  fs.mkdirSync(artifacts_dir, { recursive: true });
  const abs_path = path.join(artifacts_dir, filename);
  fs.writeFileSync(abs_path, buf);

  const scope = base_dir ? 'assistant-rooms' : 'brain';
  return {
    id: 'att-' + randomUUID().slice(0, 8),
    name: original,
    mime: mime || (is_image ? 'image/' + (ext.slice(1).replace('jpg', 'jpeg') || 'png') : 'application/octet-stream'),
    size: buf.length,
    path: abs_path,
    is_image,
    scope,
    room_id,
    filename,
    preview_url: is_image ? `/api/attachments/${scope}/${encodeURIComponent(room_id)}/${encodeURIComponent(filename)}` : null,
  };
}

/**
 * @brief  从所有群聊室与工作流助手房间中解绑指定原生会话 ID
 */
export function unbind_session_from_rooms(home, harness, external_id) {
  if (!harness || !external_id) return [];
  const updated_rooms = [];
  for (const base_dir of [path.join(home, 'brain'), path.join(home, 'assistant-rooms')]) {
    if (!fs.existsSync(base_dir)) continue;
    for (const name of fs.readdirSync(base_dir)) {
      if (!SAFE_ID.test(name)) continue;
      const meta_file = path.join(base_dir, name, 'meta.json');
      const meta = _read_json(meta_file, null);
      if (!meta?.harness_sessions || meta.harness_sessions[harness] !== external_id) continue;
      delete meta.harness_sessions[harness];
      meta.updated_at = new Date().toISOString();
      _write_json(meta_file, meta);
      updated_rooms.push({ id: meta.id || name, assistant: base_dir.endsWith('assistant-rooms') });
    }
  }
  return updated_rooms;
}
