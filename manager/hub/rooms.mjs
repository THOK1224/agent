/**
 *******************************************************************************
 * @file  rooms.mjs
 * @brief 项目登记、brain/<room-id>/ 群聊室目录、transcript.md 同步与三层智能增量上下文
 *******************************************************************************
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const HARNESS_NAMES = { codex: 'Codex', antigravity: 'Antigravity', dsh: 'DSH' };
const SAFE_ID = /^[\w-]+$/;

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
