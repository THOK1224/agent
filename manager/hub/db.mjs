/** Hub SQLite 存储。JSON 列在接口边界自动编解码。 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function data_dir() {
  return path.resolve(process.env.AGENT_HUB_HOME || path.join(import.meta.dirname, '../../.agent-hub'));
}

function _migrate_legacy_data(home) {
  if (process.env.AGENT_HUB_HOME) return;
  const legacy = path.resolve(import.meta.dirname, '../data');
  const next_db = path.join(home, 'hub.db');
  const old_db = path.join(legacy, 'hub.db');
  if (fs.existsSync(next_db) || !fs.existsSync(old_db)) return;
  fs.mkdirSync(home, { recursive: true });
  for (const name of ['hub.db', 'hub.db-wal', 'hub.db-shm']) {
    const src = path.join(legacy, name);
    const dst = path.join(home, name);
    if (fs.existsSync(src) && !fs.existsSync(dst)) fs.copyFileSync(src, dst);
  }
  const old_wt = path.join(legacy, 'worktrees');
  const new_wt = path.join(home, 'worktrees');
  if (fs.existsSync(old_wt) && !fs.existsSync(new_wt)) {
    fs.cpSync(old_wt, new_wt, { recursive: true, force: false });
  }
}

function _write_settings_mirror(sql, home) {
  try {
    const data = Object.fromEntries(sql.prepare('SELECT * FROM settings').all().map(r => [r.key, JSON.parse(r.value_json)]));
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify(data, null, 2) + '\n', 'utf8');
  } catch { /* 镜像失败不影响 SQLite 主存储 */ }
}

const SCHEMA = {
  tasks: "parent_task_id, root_task_id, swarm_id, room_id, from_harness, to_harness, cwd, title, prompt, allow_edits INTEGER DEFAULT 0, isolate INTEGER DEFAULT 0, model, effort, fast_mode INTEGER, permission_preset, call_chain_json, status TEXT DEFAULT 'queued' CHECK(status IN ('queued','running','waiting_approval','paused','done','failed','cancelled')), external_session_id, backend, worktree_path, worktree_branch, diff_summary, result, error, steps INTEGER DEFAULT 0, last_activity, meta_json, created_at, updated_at",
  sessions: 'harness, cwd, project_id, external_id, title, last_task_id, updated_at, UNIQUE(harness, external_id)',
  approvals: "task_id REFERENCES tasks(id), harness, kind CHECK(kind IN ('file','command','mcp','network_handoff','questionnaire')), target, summary, payload_json, rule_suggestion_json, response_json, status TEXT DEFAULT 'pending' CHECK(status IN ('pending','resolved','cancelled')), decision, decided_at, created_at",
  swarms: 'title, cwd, status, created_by, meta_json, created_at, updated_at',
  swarm_messages: 'swarm_id REFERENCES swarms(id), sender, role, content, task_id, created_at',
  task_events: 'task_id REFERENCES tasks(id), type, message, payload_json, created_at',
};

function _decode(row) {
  if (!row) return null;
  const result = { ...row };
  for (const [key, value] of Object.entries(row)) {
    if (key.endsWith('_json')) result[key] = JSON.parse(value);
    if (['allow_edits', 'isolate', 'fast_mode'].includes(key) && value != null) result[key] = Boolean(value);
  }
  return result;
}

// 仅允许从真实表结构中选择列名，所有值走绑定参数。
function _table(sql, name, definition) {
  sql.exec('CREATE TABLE IF NOT EXISTS ' + name + ' (id TEXT PRIMARY KEY, ' + definition + ')');
  const fields = new Set(sql.prepare('PRAGMA table_info(' + name + ')').all().map(c => c.name));
  function _params(data) {
    const keys = Object.keys(data).filter(k => data[k] !== undefined);
    for (const key of keys) if (!fields.has(key)) throw new Error('未知字段 ' + name + '.' + key);
    const values = keys.map(k => k.endsWith('_json') ? JSON.stringify(data[k]) :
      typeof data[k] === 'boolean' ? Number(data[k]) : data[k]);
    return { keys, values };
  }

  const get = id => _decode(sql.prepare('SELECT * FROM ' + name + ' WHERE id=?').get(id));
  return {
    get,
    list(filters = {}) {
      const { keys, values } = _params(filters);
      const where = keys.length ? ' WHERE ' + keys.map(k => k + ' IS ?').join(' AND ') : '';
      return sql.prepare('SELECT * FROM ' + name + where + ' ORDER BY rowid').all(...values).map(_decode);
    },
    create(data) {
      const now = new Date().toISOString();
      const row = { ...data, id: data.id || randomUUID() };
      if (fields.has('created_at')) row.created_at = now;
      if (fields.has('updated_at')) row.updated_at = now;
      const { keys, values } = _params(row);
      sql.prepare('INSERT INTO ' + name + '(' + keys + ') VALUES (' + keys.map(() => '?') + ')').run(...values);
      return get(row.id);
    },
    update(id, data) {
      const patch = { ...data };
      delete patch.id;
      if (fields.has('updated_at')) patch.updated_at = new Date().toISOString();
      const { keys, values } = _params(patch);
      if (keys.length) {
        const sets = keys.map(k => k + '=?').join(',');
        sql.prepare('UPDATE ' + name + ' SET ' + sets + ' WHERE id=?').run(...values, id);
      }
      return get(id);
    },
    delete(id) {
      return sql.prepare('DELETE FROM ' + name + ' WHERE id=?').run(id).changes;
    },
  };
}

/** 打开指定数据目录，所有事务回调同步执行。 */
export function open_db(home = data_dir()) {
  if (home === path.resolve(import.meta.dirname, '../../.agent-hub')) _migrate_legacy_data(home);
  fs.mkdirSync(home, { recursive: true });
  const sql = new DatabaseSync(path.join(home, 'hub.db'));
  sql.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  const tables = {};
  for (const [name, definition] of Object.entries(SCHEMA)) tables[name] = _table(sql, name, definition);
  const task_cols = new Set(sql.prepare('PRAGMA table_info(tasks)').all().map(c => c.name));
  if (!task_cols.has('room_id')) {
    sql.exec('ALTER TABLE tasks ADD COLUMN room_id TEXT');
    // 刷新 tasks 列缓存
    tables.tasks = _table(sql, 'tasks', SCHEMA.tasks);
  }
  const approval_sql = sql.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approvals'").get()?.sql || '';
  if (!approval_sql.includes("'questionnaire'") || !approval_sql.includes('response_json')) {
    sql.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;');
    try {
      sql.exec('CREATE TABLE approvals_new (id TEXT PRIMARY KEY, ' + SCHEMA.approvals + ')');
      const old_cols = new Set(sql.prepare('PRAGMA table_info(approvals)').all().map(c => c.name));
      const copy_cols = ['id', 'task_id', 'harness', 'kind', 'target', 'summary', 'payload_json', 'rule_suggestion_json',
        'status', 'decision', 'decided_at', 'created_at'].filter(c => old_cols.has(c));
      const col_list = copy_cols.join(',');
      sql.exec(`INSERT INTO approvals_new(${col_list}) SELECT ${col_list} FROM approvals`);
      sql.exec('DROP TABLE approvals; ALTER TABLE approvals_new RENAME TO approvals; COMMIT;');
    } catch (err) {
      sql.exec('ROLLBACK;');
      throw err;
    } finally {
      sql.exec('PRAGMA foreign_keys=ON;');
    }
    tables.approvals = _table(sql, 'approvals', SCHEMA.approvals);
  }
  sql.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT);' +
    'CREATE INDEX IF NOT EXISTS pending ON approvals(task_id,status);' +
    'CREATE INDEX IF NOT EXISTS workers ON tasks(swarm_id);' +
    'CREATE INDEX IF NOT EXISTS room_tasks ON tasks(room_id);' +
    'CREATE INDEX IF NOT EXISTS board ON swarm_messages(swarm_id);' +
    'CREATE INDEX IF NOT EXISTS events ON task_events(task_id);');
  return {
    ...tables, home, sql,
    settings: {
      get(key, fallback) {
        const row = sql.prepare('SELECT value_json FROM settings WHERE key=?').get(key);
        return row ? JSON.parse(row.value_json) : fallback;
      },
      list() {
        return Object.fromEntries(sql.prepare('SELECT * FROM settings').all().map(r => [r.key, JSON.parse(r.value_json)]));
      },
      set(key, value) {
        sql.prepare('INSERT OR REPLACE INTO settings VALUES (?,?,?)').run(key, JSON.stringify(value), new Date().toISOString());
        _write_settings_mirror(sql, home);
      },
      delete(key) {
        const changes = sql.prepare('DELETE FROM settings WHERE key=?').run(key).changes;
        _write_settings_mirror(sql, home);
        return changes;
      },
    },
    transaction(fn) {
      sql.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        sql.exec('COMMIT');
        return result;
      } catch (err) {
        sql.exec('ROLLBACK');
        throw err;
      }
    },
    close: () => sql.close(),
  };
}
