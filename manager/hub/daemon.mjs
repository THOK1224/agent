/** 仅监听 IPv4 回环的 Hub REST 与 SSE 服务。 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import YAML from 'yaml';
import { ALL_HARNESSES, ALL_SCOPES, check_all_status, resolve_mcp_for_harness,
  resolve_skills_for_harness } from '../adapters.mjs';
import { sync_registry } from '../cli.mjs';
import { load_yaml_file, backup_file } from '../fs_utils.mjs';
import { data_dir, open_db } from './db.mjs';
import { create_engine, derive_session_title } from './engine.mjs';
import { worktree_diff } from './worktree.mjs';
import { validate_rule } from './permissions.mjs';
import { diagnose_network } from './network.mjs';
import { create_codex } from './runners/codex.mjs';
import { create_dsh, cleanup_dsh_session } from './runners/dsh.mjs';
import { create_antigravity, project_id_for } from './runners/antigravity.mjs';
import { list_projects, create_project, delete_project, create_room, list_rooms, get_room,
  update_room, delete_room, preview_undo_room, undo_room_to_message, save_room_attachment,
  unbind_session_from_rooms } from './rooms.mjs';
import { workflow_templates, list_workflows, get_workflow, create_workflow, save_workflow,
  delete_workflow, list_workspace_assistant_rooms, create_workspace_assistant_room,
  get_workspace_assistant_room, update_workspace_assistant_room, delete_workspace_assistant_room,
  list_assistant_rooms, create_assistant_room, get_assistant_room,
  update_assistant_room, delete_assistant_room, create_workflow_engine } from './workflows.mjs';
import { list_cache, read_cache_item, delete_cache_item, clear_cache } from './cache.mjs';
import { get_usage_report } from './usage.mjs';
import { read_local_file, stream_raw_file, open_external_url, open_external_file } from './file_viewer.mjs';

const MANAGER = path.resolve(import.meta.dirname, '..');
const REGISTRY = path.resolve(MANAGER, '../registry.yaml');
const HOST = '127.0.0.1';
const MODEL_CACHE = { at: 0, data: null };

const BUILTIN_MODELS = {
  codex: [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], defaultEffort: 'low', supportsFast: true },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low', supportsFast: true },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low', supportsFast: true },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low', supportsFast: true },
    { id: 'gpt-6-astra', name: 'GPT-6-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low', supportsFast: true },
  ],
  dsh: [
    { id: 'deepseek-flash', name: 'DeepSeek Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFast: false },
    { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFast: false },
    { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsFast: false },
    { id: 'deepseek-chat', name: 'DeepSeek Chat', efforts: [], defaultEffort: '', supportsFast: false },
    { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFast: false },
  ],
  antigravity: [
    { id: 'flash', name: 'Flash（快速）', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsFast: false },
    { id: 'flash_lite', name: 'Flash Lite（极轻）', efforts: ['low', 'medium'], defaultEffort: 'low', supportsFast: false },
    { id: 'pro', name: 'Pro（最强）', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFast: false },
    { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFast: false },
    { id: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsFast: false },
    { id: 'gemini-4-helium-high', name: 'Gemini Helium (High)', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFast: false },
    { id: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFast: false },
  ],
};

function _normalize_model(item) {
  if (typeof item === 'string') return { id: item, name: item, efforts: ['low', 'medium', 'high'], defaultEffort: '', supportsFast: false };
  const id = item.id || item.model;
  if (!id) return null;
  const efforts = (item.efforts || item.supportedReasoningEfforts || []).map(e => typeof e === 'string' ? e : (e.reasoningEffort || e.id)).filter(Boolean);
  const supportsFast = item.supportsFast ?? Boolean(item.serviceTiers?.some(t => t.id === 'priority'));
  return { id, name: item.displayName || item.name || id, efforts, defaultEffort: item.defaultReasoningEffort || item.defaultEffort || '', supportsFast };
}

function _merge_models(base, extra = []) {
  const map = new Map();
  for (const item of [...base, ...extra]) {
    const norm = _normalize_model(item);
    if (norm && !map.has(norm.id)) map.set(norm.id, norm);
  }
  return [...map.values()];
}

function _dsh_desktop_model(registry) {
  try {
    const patch = registry?.harnesses?.dsh?.cordis_patch;
    if (!patch || !fs.existsSync(patch)) return [];
    const doc = YAML.parseDocument(fs.readFileSync(patch, 'utf8'));
    const entry = doc.contents?.items?.find?.(i => i.get?.('name') === '@deepseek-ai/dsh-agent-default-model');
    const cfg = entry?.get?.('config');
    const id = cfg?.get?.('model');
    const effort = cfg?.get?.('reasoningEffort') || 'high';
    return id ? [{ id, name: id + '（Desktop 默认）', efforts: ['low', 'medium', 'high'], defaultEffort: effort, supportsFast: false }] : [];
  } catch { return []; }
}

function _pick_folder(initial_dir = '') {
  if (process.platform !== 'win32') return Promise.resolve({ cancelled: true, error: '仅 Windows 支持原生文件夹选择' });
  const safe_init = String(initial_dir || '').replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; Width = 0; Height = 0; ShowInTaskbar = $false; StartPosition = "Manual"; Location = New-Object System.Drawing.Point(-32000, -32000) }',
    '$owner.Show()',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dlg.Description = "选择项目工作区文件夹"',
    '$dlg.ShowNewFolderButton = $true',
    safe_init ? `if (Test-Path -LiteralPath '${safe_init}') { $dlg.SelectedPath = '${safe_init}' }` : '',
    '$res = $dlg.ShowDialog($owner)',
    '$owner.Close(); $owner.Dispose()',
    'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { Write-Output $dlg.SelectedPath }',
  ].filter(Boolean).join('; ');
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { windowsHide: true, timeout: 120000 }, (err, stdout) => {
      if (err) return resolve({ cancelled: true, error: err.message });
      const selected = String(stdout || '').trim();
      resolve(selected ? { path: selected, cancelled: false } : { cancelled: true });
    });
  });
}

const ATT_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json; charset=utf-8',
};

function _pick_files(initial_dir = '') {
  if (process.platform !== 'win32') return Promise.resolve({ cancelled: true, files: [], error: '仅 Windows 支持原生文件选择' });
  const safe_init = String(initial_dir || '').replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; Width = 0; Height = 0; ShowInTaskbar = $false; StartPosition = "Manual"; Location = New-Object System.Drawing.Point(-32000, -32000) }',
    '$owner.Show()',
    '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
    '$dlg.Title = "选择要附加的文件或图片"',
    '$dlg.Multiselect = $true',
    safe_init ? `if (Test-Path -LiteralPath '${safe_init}') { $dlg.InitialDirectory = '${safe_init}' }` : '',
    '$res = $dlg.ShowDialog($owner)',
    '$owner.Close(); $owner.Dispose()',
    'if ($res -eq [System.Windows.Forms.DialogResult]::OK) { $dlg.FileNames | ForEach-Object { Write-Output $_ } }',
  ].filter(Boolean).join('; ');
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { windowsHide: true, timeout: 120000 }, (err, stdout) => {
      if (err) return resolve({ cancelled: true, files: [], error: err.message });
      const paths = String(stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const files = paths.filter(p => fs.existsSync(p)).map(p => {
        const ext = path.extname(p).toLowerCase();
        const is_image = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'].includes(ext);
        return {
          id: 'att-' + randomUUID().slice(0, 8),
          name: path.basename(p),
          path: path.resolve(p),
          size: fs.statSync(p).size,
          mime: ATT_TYPES[ext] || 'application/octet-stream',
          is_image,
        };
      });
      resolve({ files, cancelled: !files.length });
    });
  });
}

function _serve_attachment(res, home, scope, room_id, filename) {
  if (!['brain', 'assistant-rooms'].includes(scope) || !/^[\w-]+$/.test(room_id)) {
    return _json(res, 404, { error: '附件不存在' });
  }
  const safe_file = path.basename(decodeURIComponent(filename || ''));
  if (!safe_file || safe_file === '.' || safe_file === '..') return _json(res, 404, { error: '附件不存在' });
  const root = path.resolve(home, scope, room_id, 'artifacts');
  const full = path.resolve(root, safe_file);
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) return _json(res, 404, { error: '附件不存在' });
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, { 'content-type': ATT_TYPES[ext] || 'application/octet-stream', 'x-content-type-options': 'nosniff' });
  res.end(fs.readFileSync(full));
}

/* === 【第 1 层】请求与查询区 === */
async function _body(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 24 * 1024 * 1024) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error('需要 JSON 对象');
  return body;
}

function _json(res, status, result) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(result ?? {}));
}

function _targets(name) {
  if (!name) return ALL_HARNESSES;
  if (!ALL_HARNESSES.includes(name)) throw new Error('未知运行时');
  return [name];
}

function _capabilities(registry, target) {
  const result = {};
  for (const h of _targets(target)) {
    const entry = { mcp: Object.keys(resolve_mcp_for_harness(registry, h)),
      plugins: (registry.plugins || []).filter(p => p.targets.includes(h)).map(p => p.name) };
    try { entry.skills = resolve_skills_for_harness(registry, h); }
    catch (err) { entry.error = err.message; }
    result[h] = entry;
  }
  return result;
}

async function _query(kind, registry, settings, target, cwd, factories, refresh = false) {
  if (kind === 'models' && !target && !refresh && !factories && MODEL_CACHE.data && Date.now() - MODEL_CACHE.at < 60000) {
    return MODEL_CACHE.data;
  }
  const result = {};
  const clients = { codex: create_codex, dsh: create_dsh, antigravity: create_antigravity, ...factories };
  await Promise.all(_targets(target).map(async h => {
    let runner;
    let timer;
    try {
      const cfg = registry.harnesses?.[h] || {};
      if (kind === 'models' && h !== 'codex') {
        const extra = h === 'dsh' ? [..._dsh_desktop_model(registry), ...(cfg.models || [])] : (cfg.models || []);
        result[h] = {
          models: _merge_models(BUILTIN_MODELS[h] || [], extra),
          defaults: settings.defaults?.[h],
          source: cfg.models?.length ? 'registry+builtin' : 'builtin',
        };
        return;
      }
      runner = clients[h]({ registry, settings, cwd });
      const query = async () => {
        if (h === 'antigravity') {
          const projectId = cfg.home && project_id_for(cfg.home, cwd);
          if (!projectId) throw new Error('未匹配 Antigravity 项目');
          return runner.list({ projectId });
        }
        await runner.initialize();
        if (kind === 'models') return runner.models();
        return h === 'dsh' ? runner.list(cwd) : runner.call('thread/list', { cwd });
      };
      const raw = await Promise.race([query(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('查询超时')), 10000);
      })]);
      if (kind === 'models' && h === 'codex') {
        const live_list = raw?.data || raw?.models || [];
        result[h] = {
          data: live_list,
          models: _merge_models(live_list.length ? live_list : BUILTIN_MODELS.codex, cfg.models || []),
          defaults: settings.defaults?.codex,
          source: live_list.length ? 'live' : 'builtin',
        };
      } else {
        result[h] = raw;
      }
    } catch (err) {
      if (kind === 'models') {
        result[h] = {
          error: err.message,
          models: _merge_models(BUILTIN_MODELS[h] || [], registry.harnesses?.[h]?.models || []),
          defaults: settings.defaults?.[h],
          source: 'builtin-fallback',
        };
      } else {
        result[h] = { error: err.message, models: registry.harnesses?.[h]?.models };
      }
    } finally {
      clearTimeout(timer);
      runner?.close?.();
    }
  }));
  if (kind === 'models' && !target && !factories) {
    MODEL_CACHE.at = Date.now();
    MODEL_CACHE.data = result;
  }
  return result;
}

function _static(res, pathname) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.ico': 'image/x-icon',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  };
  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!/^[\w-]+\.(html|css|m?js|ico|png|svg)$/.test(name)) return _json(res, 404, { error: '资源不存在' });
  const file = path.join(MANAGER, 'ui', name);
  if (!fs.existsSync(file)) return _json(res, 404, { error: '资源不存在' });
  res.writeHead(200, { 'content-type': types[path.extname(name)],
    'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
  res.end(fs.readFileSync(file));
}

/* === 【第 2 层】任务与配置路由区 === */
function _routes({ db, registry, registry_path, info, engine, workflows, factories }) {
  const { permissions, swarm, settings, emit } = engine;
  const assets = path.resolve(registry_path) === REGISTRY ? MANAGER : path.dirname(registry_path);
  const backup_root = path.join(assets, '.backups');
  const public_info = { pid: info.pid, url: info.url, startedAt: info.startedAt };
  // 兼容早期清单里省略 id 的规则，首次编辑后随设置持久化。
  const permission_rules = () => (permissions.config().rules || []).map((rule, index) =>
    rule.id ? rule : { ...rule, id: 'registry-rule-' + index });

  function _save_settings(input) {
    if (input.permissions) {
      const policy = { ...permissions.config(), ...input.permissions };
      policy.rules = (policy.rules || []).map(validate_rule);
      input.permissions = policy;
    }
    db.transaction(() => {
      for (const [key, value] of Object.entries(input)) db.settings.set(key, value);
    });
    emit('settings.updated', settings());
    return settings();
  }

  return async function route(method, pathname, query, data) {
    const key = method + ' ' + pathname;
    const target = query.get('target') || query.get('harness');
    switch (key) {
      case 'GET /api/bootstrap': return info;
      case 'GET /api/status':
        return { ...public_info, tasks: db.sql.prepare('SELECT status, count(*) AS count FROM tasks GROUP BY status').all(),
          network: await diagnose_network(registry, settings()) };
      case 'GET /api/doctor': return diagnose_network(registry, settings());
      case 'GET /api/usage': return get_usage_report(registry, {
        window: query.get('window') || 'today',
        from: query.get('from') || undefined,
        to: query.get('to') || undefined,
        refresh: query.get('refresh') === '1',
        cache_home: db.home,
      });
      case 'GET /api/models': return _query('models', registry, settings(), target, undefined, factories, query.get('refresh') === '1');
      case 'POST /api/fs/pick-folder': return _pick_folder(data.initial_dir);
      case 'POST /api/fs/pick-files': return _pick_files(data.initial_dir);
      case 'GET /api/fs/read': {
        const result = read_local_file(query.get('path'), { base_dir: query.get('base_dir') || '' });
        if (result.kind === 'pdf' || result.kind === 'image') {
          result.raw_url = `/api/fs/raw?path=${encodeURIComponent(result.path)}&token=${encodeURIComponent(info.token)}`;
        }
        return result;
      }
      case 'POST /api/fs/open-url': return open_external_url(data.url);
      case 'POST /api/fs/open-external': return open_external_file(data.path, { reveal: Boolean(data.reveal), base_dir: data.base_dir || '' });
      case 'GET /api/projects': return list_projects(db.home, registry, db);
      case 'POST /api/projects': {
        const proj = create_project(db.home, data);
        emit('settings.updated', { key: 'projects' });
        return proj;
      }
      case 'GET /api/rooms': return list_rooms(db.home, { cwd: query.get('cwd') || undefined });
      case 'POST /api/rooms': {
        const room = create_room(db.home, data);
        emit('room.updated', room);
        return room;
      }
      case 'GET /api/capabilities': return _capabilities(registry, target);
      case 'GET /api/sessions': {
        const cwd = query.get('cwd');
        if (cwd && !path.isAbsolute(cwd)) throw new Error('需要绝对路径');
        const sessions = db.sessions.list().map(s => {
          if (s.title && s.title.trim()) return s;
          const task = s.last_task_id ? db.tasks.get(s.last_task_id) : null;
          const fallback = task
            ? derive_session_title(task, db.home)
            : derive_session_title({ to_harness: s.harness, prompt: '', created_at: s.updated_at }, db.home);
          return db.sessions.update(s.id, { title: fallback });
        }).filter(s => (!cwd || !path.relative(s.cwd, cwd)) && (!target || s.harness === target));
        const live = cwd && query.get('live') !== 'false' ? await _query('sessions', registry, settings(), target, cwd, factories) : {};
        return { sessions, live };
      }
      case 'GET /api/tasks': return db.tasks.list().reverse();
      case 'POST /api/tasks': {
        const task = engine.dispatch(data);
        return data.wait_seconds ? engine.wait(task.id, data.wait_seconds) : task;
      }
      case 'GET /api/approvals': {
        const status = query.get('status') || 'pending';
        return db.approvals.list(status === 'all' ? {} : { status });
      }
      case 'POST /api/approvals/questionnaire': {
        const { approval, promise } = permissions.request_questionnaire({
          task_id: data.task_id || null,
          harness: data.harness || data.from_harness || 'codex',
          cwd: data.cwd || '',
          title: data.title || '用户决策问卷',
          summary: data.summary || '',
          questions: data.questions || [],
        });
        const wait_sec = Number(data.wait_seconds ?? 40);
        if (wait_sec <= 0) return { approval, status: 'pending', ui_url: info.url + '/#approvals' };
        let timer;
        const reply = await Promise.race([
          promise,
          new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.min(wait_sec, 45) * 1000); }),
        ]);
        clearTimeout(timer);
        if (!reply) return { approval, status: 'pending', ui_url: info.url + '/#approvals' };
        return { approval: db.approvals.get(approval.id), status: reply.decision, answers: reply.answers || {}, note: reply.note || '' };
      }
      case 'GET /api/assistant-rooms': return list_workspace_assistant_rooms(db.home, { cwd: query.get('cwd') || undefined });
      case 'POST /api/assistant-rooms': {
        const room = create_workspace_assistant_room(db.home, data);
        emit('workflow.assistant.room', room);
        return room;
      }
      case 'GET /api/swarms': return swarm.list_swarms();
      case 'POST /api/swarms': return swarm.launch_swarm(data);
      case 'GET /api/workflows': return list_workflows(db.home, { cwd: query.get('cwd') || undefined });
      case 'GET /api/workflows/templates': return workflow_templates();
      case 'POST /api/workflows': {
        const wf = create_workflow(db.home, data);
        emit('workflow.updated', wf);
        return wf;
      }
      case 'GET /api/cache': return list_cache(db.home);
      case 'DELETE /api/cache': return clear_cache(db.home, query.get('kind') || data.kind || undefined);
      case 'GET /api/settings': return settings();
      case 'PUT /api/settings': return _save_settings(data);
      case 'GET /api/permissions/rules': return permission_rules();
      case 'POST /api/permissions/rules':
      case 'PUT /api/permissions/rules':
      case 'DELETE /api/permissions/rules': {
        const rules = permission_rules();
        const index = rules.findIndex(rule => rule.id === (data.id || query.get('id')));
        if (method === 'POST') {
          if (index >= 0) throw new Error('规则 ID 已存在');
          rules.push(validate_rule(data));
        } else {
          if (index < 0) throw new Error('规则不存在');
          if (method === 'DELETE') rules.splice(index, 1);
          else rules[index] = validate_rule({ ...rules[index], ...data });
        }
        return _save_settings({ permissions: { rules } }).permissions.rules;
      }
      case 'GET /api/registry': return query.get('format') === 'yaml'
        ? { yaml: fs.readFileSync(registry_path, 'utf8') } : registry;
      case 'PUT /api/registry': {
        const raw = query.get('format') === 'yaml';
        const text = raw ? data.yaml : YAML.stringify(data);
        const next = YAML.parse(text);
        if (!next?.harnesses || typeof next.harnesses !== 'object' || Array.isArray(next.harnesses)) {
          throw new Error('缺少有效的 harnesses');
        }
        if (raw && data.original !== undefined && data.original !== fs.readFileSync(registry_path, 'utf8')) {
          throw new Error('清单已被修改，请重新载入后编辑');
        }
        for (const rule of next.permissions?.rules || []) validate_rule(rule);
        backup_file(registry_path, backup_root, 'registry.yaml');
        const temp = registry_path + '.' + randomUUID();
        fs.writeFileSync(temp, text, { flag: 'wx' });
        fs.renameSync(temp, registry_path);
        for (const k of Object.keys(registry)) delete registry[k];
        for (const [key, value] of Object.entries(next)) {
          Object.defineProperty(registry, key, { value, writable: true, enumerable: true, configurable: true });
        }
        emit('settings.updated', { key: 'registry' });
        return registry;
      }
      case 'POST /api/registry/sync': {
        const scopes = new Set(data.scopes || ALL_SCOPES);
        const harnesses = new Set(data.harnesses || ALL_HARNESSES);
        if (![...scopes].every(s => ALL_SCOPES.includes(s)) || ![...harnesses].every(h => ALL_HARNESSES.includes(h))) {
          throw new Error('无效的同步范围');
        }
        return sync_registry(registry, { scopes, harnesses, backup_root,
          archive_root: path.join(backup_root, 'migrated-originals'), state_path: path.join(assets, '.state.json') });
      }
      case 'GET /api/registry/status': return check_all_status(registry, {
        scopes: new Set(query.get('only')?.split(',') || ALL_SCOPES), harnesses: new Set(_targets(target)),
      });
    }
    const [, , group, id, action, sub_id, sub_action] = pathname.split('/');
    if (group === 'cache') {
      if (id && action && !sub_id && method === 'GET') {
        return read_cache_item(db.home, id, action, { node_id: query.get('node_id') || undefined });
      }
      if (id && action && !sub_id && method === 'DELETE') {
        return delete_cache_item(db.home, id, action);
      }
    }
    if (group === 'assistant-rooms' && id) {
      if (!action && method === 'GET') return get_workspace_assistant_room(db.home, id, { limit: Number(query.get('limit')) || undefined });
      if (!action && method === 'PUT') {
        const room = update_workspace_assistant_room(db.home, id, data);
        emit('workflow.assistant.room', room);
        return room;
      }
      if (!action && method === 'DELETE') {
        const res = delete_workspace_assistant_room(db.home, id);
        emit('workflow.assistant.room', { id, deleted: true });
        return res;
      }
      if (action === 'messages' && method === 'POST') {
        return workflows.send_workspace_assistant_message(id, data);
      }
      if (action === 'attachments' && method === 'POST') {
        return save_room_attachment(db.home, id, data, { base_dir: path.join(db.home, 'assistant-rooms') });
      }
      if (action === 'undo-preview' && method === 'GET') {
        return preview_undo_room(db.home, id, Number(query.get('seq')), { base_dir: path.join(db.home, 'assistant-rooms') });
      }
      if (action === 'undo' && method === 'POST') {
        engine.stop_room_tasks(id);
        const res = undo_room_to_message(db.home, id, Number(data.seq), {
          restore_files: Boolean(data.restore_files),
          base_dir: path.join(db.home, 'assistant-rooms'),
        });
        emit('workflow.assistant.room', res.room);
        return res;
      }
    }
    if (group === 'workflows' && id === 'runs' && action) {
      if (!sub_id && method === 'GET') return workflows.get_run(action);
      if (sub_id === 'stop' && !sub_action && method === 'POST') return workflows.stop_run(action);
      if (sub_id === 'comm' && !sub_action && method === 'POST') return workflows.send_comm(action, data);
      if (sub_id === 'nodes' && sub_action && method === 'POST') {
        const [, , , , , , node_id, node_action] = pathname.split('/');
        if (node_action === 'input') return workflows.node_input(action, node_id, data);
        if (node_action === 'route') return workflows.select_route(action, node_id, data.next_nodes || data.targets);
      }
    }
    if (group === 'workflows' && id && id !== 'templates' && id !== 'runs') {
      if (!action && method === 'GET') return get_workflow(db.home, id);
      if (!action && method === 'PUT') {
        const wf = save_workflow(db.home, id, data);
        emit('workflow.updated', wf);
        return wf;
      }
      if (!action && method === 'DELETE') {
        const res = delete_workflow(db.home, id);
        emit('workflow.updated', { id, deleted: true });
        return res;
      }
      if (action === 'run' && !sub_id && method === 'POST') return workflows.run_workflow(id, data);
      if (action === 'runs' && !sub_id && method === 'GET') return workflows.list_runs(id);
      if (action === 'assistant-rooms') {
        if (!sub_id && method === 'GET') return list_assistant_rooms(db.home, id);
        if (!sub_id && method === 'POST') {
          const room = create_assistant_room(db.home, id, data);
          emit('workflow.assistant.room', { ...room, workflow_id: id });
          return room;
        }
        if (sub_id && !sub_action && method === 'GET') return get_assistant_room(db.home, id, sub_id, { limit: Number(query.get('limit')) || undefined });
        if (sub_id && !sub_action && method === 'PUT') {
          const room = update_assistant_room(db.home, id, sub_id, data);
          emit('workflow.assistant.room', { ...room, workflow_id: id });
          return room;
        }
        if (sub_id && !sub_action && method === 'DELETE') {
          const res = delete_assistant_room(db.home, id, sub_id);
          emit('workflow.assistant.room', { id: sub_id, workflow_id: id, deleted: true });
          return res;
        }
        if (sub_id && sub_action === 'messages' && method === 'POST') {
          return workflows.send_assistant_message(id, sub_id, data);
        }
      }
    }
    const extra = pathname.split('/').slice(5);
    if (id && !extra.length) {
      if (group === 'tasks') {
        if (method === 'GET' && !action) {
          const task = engine.get(id);
          const diff = task.worktree_path && query.get('diff') === 'true' ? worktree_diff(task).diff : undefined;
          return { ...task, diff, events: db.task_events.list({ task_id: id }) };
        }
        if (method === 'POST') {
          switch (action) {
            case 'wait': return engine.wait(id, data.wait_seconds, { wait_for_approval: Boolean(data.wait_for_approval) });
            case 'resume': return engine.resume_paused(id, data.note || data.prompt || '');
            case 'followup': {
              const task = engine.followup(id, data);
              return data.wait_seconds ? engine.wait(task.id, data.wait_seconds) : task;
            }
            case 'steer': return engine.steer(id, data.text || data.prompt);
            case 'stop': return engine.stop(id);
            case 'apply':
            case 'discard': return engine.patch(id, action);
          }
        }
      }
      if (group === 'approvals' && action === 'resolve' && method === 'POST') {
        const resolved = permissions.resolve_approval(id, data.decision,
          data.decision === 'answered' ? { answers: data.answers || {}, note: data.note || '' } : null);
        if (data.auto_resume && resolved.task_id) {
          const task = db.tasks.get(resolved.task_id);
          if (task?.status === 'paused') {
            try { return { ...resolved, resumed_task: engine.resume_paused(task.id, data.note || '') }; }
            catch { /* 续跑条件不满足时仍返回已解决的审批 */ }
          }
        }
        return resolved;
      }
      if (group === 'projects' && !action && method === 'DELETE') {
        const res = delete_project(db.home, id, { cwd: query.get('cwd') || data.cwd || undefined, registry, db });
        for (const room_id of res.removed_rooms || []) emit('room.updated', { id: room_id, deleted: true });
        emit('settings.updated', { key: 'projects' });
        return res;
      }
      if (group === 'sessions' && !action) {
        const row = db.sessions.get(id);
        if (!row) throw Object.assign(new Error('会话不存在'), { status: 404 });
        if (method === 'PUT') {
          const title = String(data.title || '').trim().slice(0, 120);
          if (!title) throw new Error('会话名称不能为空');
          const updated = db.sessions.update(id, { title });
          let native_renamed = false;
          try {
            const client_factory = factories?.[row.harness] || ({ codex: create_codex, antigravity: create_antigravity, dsh: create_dsh })[row.harness];
            if (row.harness !== 'dsh' && client_factory && row.external_id) {
              const runner = client_factory({ registry, settings: settings(), cwd: row.cwd });
              try {
                if (runner?.rename) { await runner.rename(row.external_id, title); native_renamed = true; }
              } finally { runner?.close?.(); }
            }
          } catch { /* 原生端重命名失败不阻塞本地记录更新 */ }
          emit('sessions.updated', { id, action: 'renamed', title });
          return { ...updated, native_renamed };
        }
        if (method === 'DELETE') {
          const delete_native = data.delete_native !== false && query.get('delete_native') !== '0';
          let native_deleted = false;
          let native_error = null;
          if (delete_native && row.external_id) {
            try {
              const custom_factory = factories?.[row.harness];
              if (custom_factory) {
                const runner = custom_factory({ registry, settings: settings(), cwd: row.cwd });
                try {
                  if (runner?.remove) { await runner.remove(row.external_id); native_deleted = true; }
                } finally { runner?.close?.(); }
              } else if (row.harness === 'dsh') {
                const dsh_home = registry?.harnesses?.dsh?.home || path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
                native_deleted = cleanup_dsh_session(dsh_home, row.external_id);
              } else {
                const client_factory = row.harness === 'codex' ? create_codex : create_antigravity;
                const runner = client_factory({ registry, settings: settings(), cwd: row.cwd });
                try {
                  if (runner?.remove) { await runner.remove(row.external_id); native_deleted = true; }
                } finally { runner?.close?.(); }
              }
            } catch (err) {
              native_error = err.message;
            }
          }
          const unbound = unbind_session_from_rooms(db.home, row.harness, row.external_id);
          db.sessions.delete(id);
          for (const item of unbound) {
            try {
              if (item.assistant) {
                emit('workflow.assistant.room', get_workspace_assistant_room(db.home, item.id));
              } else {
                emit('room.updated', get_room(db.home, item.id));
              }
            } catch { /* 忽略已删除房间 */ }
          }
          emit('sessions.updated', { id, action: 'deleted', harness: row.harness, external_id: row.external_id });
          return { deleted: id, native_deleted, native_error, unbound_rooms: unbound.map(u => u.id) };
        }
      }
      if (group === 'rooms') {
        if (!action && method === 'GET') return get_room(db.home, id, { limit: Number(query.get('limit')) || undefined });
        if (!action && method === 'PUT') {
          const room = update_room(db.home, id, data);
          emit('room.updated', room);
          return room;
        }
        if (!action && method === 'DELETE') {
          const res = delete_room(db.home, id);
          emit('room.updated', { id, deleted: true });
          return res;
        }
        if (action === 'attachments' && method === 'POST') {
          return save_room_attachment(db.home, id, data);
        }
        if (action === 'undo-preview' && method === 'GET') {
          return preview_undo_room(db.home, id, Number(query.get('seq')));
        }
        if (action === 'undo' && method === 'POST') {
          engine.stop_room_tasks(id);
          const res = undo_room_to_message(db.home, id, Number(data.seq), { restore_files: Boolean(data.restore_files) });
          emit('room.updated', res.room);
          return res;
        }
        if (action === 'messages' && method === 'POST') {
          const room = get_room(db.home, id);
          const task = engine.dispatch({
            ...data,
            room_id: id,
            cwd: data.cwd || room.cwd,
            target: data.target || 'codex',
            prompt: data.prompt || data.content,
            context_mode: data.context_mode || 'smart',
          });
          return { task, room: get_room(db.home, id) };
        }
      }
      if (group === 'swarms') {
        if (!action && method === 'GET') return swarm.get_swarm(id);
        if (action === 'stop' && method === 'POST') return swarm.stop_swarm(id);
        if (action === 'board' && method === 'GET') return swarm.read_board(id);
        if (action === 'board' && method === 'POST') return swarm.post_board(id, data);
      }
    }
    throw Object.assign(new Error('接口不存在'), { status: 404 });
  };
}

/* === 【第 3 层】服务启动与回收区 === */
export async function serve(options = {}) {
  const home = path.resolve(options.home || data_dir());
  const registry_path = options.registry_path || process.env.AGENT_HUB_REGISTRY || REGISTRY;
  const registry = options.registry || load_yaml_file(registry_path);
  const port = options.port ?? Number(process.env.AGENT_HUB_PORT ?? registry.hub?.port ?? 18421);
  const server = http.createServer();
  server.listen(port, HOST);
  await once(server, 'listening');
  const actual = server.address().port;
  const info = { pid: process.pid, port: actual, token: randomBytes(32).toString('hex'),
    url: 'http://' + HOST + ':' + actual, startedAt: new Date().toISOString() };
  const file = path.join(home, 'daemon.json');
  let db;
  let engine;
  let workflows;
  try {
    if (fs.existsSync(file)) {
      const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
      try {
        process.kill(previous.pid, 0);
        throw new Error('该数据目录已有运行中的 Daemon ' + previous.url);
      } catch (err) {
        if (err.code !== 'ESRCH') throw err;
        fs.unlinkSync(file);
      }
    }
    db = open_db(home);
    const temp = file + '.' + randomUUID();
    fs.writeFileSync(temp, JSON.stringify(info), { mode: 0o600 });
    // 原子占用同一个数据目录，避免两个动态端口的实例同时恢复任务。
    try { fs.linkSync(temp, file); }
    finally { fs.unlinkSync(temp); }
    engine = create_engine(db, registry, info.url, options.factories);
    workflows = create_workflow_engine(db, engine);
  } catch (err) {
    workflows?.close();
    db?.close();
    server.close();
    throw err;
  }
  const route = _routes({ db, registry, registry_path, info, engine, workflows, factories: options.factories });
  const streams = new Set();
  engine.events.on('event', (type, row) => {
    for (const res of streams) res.write('event: ' + type + '\ndata: ' + JSON.stringify(row) + '\n\n');
  });
  server.on('request', async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    const { method, headers } = req;
    const host = headers.host;
    if (req.socket.remoteAddress !== HOST || ![HOST + ':' + actual, 'localhost:' + actual].includes(host) ||
        (headers.origin && headers.origin !== 'http://' + host) || headers['sec-fetch-site'] === 'cross-site' ||
        (method !== 'GET' && headers['x-hub-token'] !== info.token)) {
      return _json(res, 403, { error: '拒绝访问' });
    }
    try {
      const { pathname, searchParams } = new URL(req.url, info.url);
      if (method === 'GET' && !pathname.startsWith('/api/')) return _static(res, pathname);
      if (method === 'GET' && pathname.startsWith('/api/attachments/')) {
        const [, , , scope, room_id, filename] = pathname.split('/');
        return _serve_attachment(res, db.home, scope, room_id, filename);
      }
      if (method === 'GET' && pathname === '/api/fs/raw') {
        if (searchParams.get('token') !== info.token) return _json(res, 403, { error: '拒绝访问' });
        return stream_raw_file(res, searchParams.get('path'), { base_dir: searchParams.get('base_dir') || '' });
      }
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
        res.write(': connected\n\n');
        streams.add(res);
        res.on('close', () => streams.delete(res));
        return;
      }
      const result = await route(method, pathname, searchParams, method === 'GET' ? {} : await _body(req));
      _json(res, 200, result);
    } catch (err) {
      _json(res, err.status || 400, { error: err.message });
    }
  });

  async function close() {
    for (const res of streams) res.end();
    streams.clear();
    const done = new Promise(resolve => server.close(resolve));
    server.closeAllConnections?.();
    workflows?.close();
    await engine.close();
    await done;
    db.close();
    if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).token === info.token) fs.unlinkSync(file);
  }
  return { info, db, engine, workflows, close };
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  serve().catch(err => { console.error(err.message); process.exitCode = 1; });
}
