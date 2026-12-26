// Local task monitor. The browser receives a per-launch capability in the URL fragment.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hub, TERMINAL } from './hub.js';
import { paths } from './paths.js';
import { cancel, refresh } from './tasks.js';
import { steer, controlledTask, setPaused, pauseRequested } from './codex_control.js';
import { cancelRequested } from './runner.js';

const assets = new Map([
  ['/', ['monitor.html', 'text/html']], ['/style.css', ['monitor.css', 'text/css']],
  ['/ui.js', ['monitor_ui.js', 'text/javascript']],
]);

function _read_tail(file, size) {
  if (!fs.existsSync(file)) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const length = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, length));
    const bytes = fs.readSync(fd, buf, 0, buf.length, length - buf.length);
    return (length > size ? '… 已截取末尾部分 …\n' : '') + buf.toString('utf8', 0, bytes);
  } finally { fs.closeSync(fd); }
}

// Only public items for the current run. Discard RPC results, private reasoning and raw tool payloads.
function _items(dir) {
  const items = new Map();
  for (const line of _read_tail(path.join(dir, 'events.jsonl'), 2 ** 20).split('\n')) {
    if (!line.includes('"item/')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!['item/started', 'item/completed'].includes(event.method)) continue;
    const item = event.params?.item;
    if (!item) continue;
    const done = event.method === 'item/completed';
    let label, body;
    if (item.type === 'commandExecution') {
      label = done ? '命令 · ' + (item.exitCode ?? '结束') : '命令执行中';
      body = (item.command || '') + (item.aggregatedOutput ? '\n' + item.aggregatedOutput.slice(-2400) : '');
    } else if (item.type === 'agentMessage' && item.text) {
      label = 'Codex';
      body = item.text;
    } else if (item.type === 'fileChange') {
      label = done ? '文件修改 · ' + (item.status || '结束') : '正在修改';
      body = (item.changes || []).map(c => c.path + '\n' + (c.diff || '')).join('\n');
    } else if (item.type === 'mcpToolCall') {
      label = done ? '工具调用结束' : '调用工具';
      body = item.server + ' / ' + item.tool;
    } else continue;
    items.set(item.id ?? items.size, { label, body: body.length > 6000 ? body.slice(0,6000) + '\n…' : body });
  }
  return [...items.values()].slice(-60);
}

function _summary(task) {
  const { id, title, cwd, status, created_at, updated_at, finished_at, external_id, parent_id, meta, options } = task;
  const live = !TERMINAL.has(status);
  const waiting = live && meta.writer_until;
  const state = !live ? status : cancelRequested(id) ? 'stopping' : waiting ? 'waiting' :
    meta.paused ? 'paused' : pauseRequested(id) ? 'pausing' : status;
  return { id, title, cwd, state, created_at, updated_at, finished_at, external_id, parent_id,
    model: options.model || meta.model, effort: options.effort || meta.effort, writable: options.allow_edits,
    until: waiting, steps: meta.steps || 0, activity: meta.activity, folder: meta.worktree?.cwd,
    closed: meta.worktree?.closed, live, canPause: !!meta.pause_supported,
    active: state === 'running' && !!meta.turn_id && meta.backend === 'app-server' };
}

function _snapshot(id) {
  const tasks = hub().db.prepare(`SELECT id,title,cwd,status,created_at,updated_at,finished_at,external_id,parent_id,meta,options
    FROM tasks WHERE from_agent='antigravity' AND to_agent='codex'
    ORDER BY status IN ('queued','running') DESC, created_at DESC LIMIT 100`).all()
    .map(t => _summary(refresh({ ...t, meta: JSON.parse(t.meta), options: JSON.parse(t.options) })));
  id ||= tasks[0]?.id;
  if (!id) return { tasks };
  const task = controlledTask(id);
  const dir = path.join(paths.jobsDir, task.id);
  const history = [];
  let t = task;
  while (t && history.length < 20 && t.from_agent === 'antigravity' && t.to_agent === 'codex') {
    history.unshift({ id: t.id, prompt: t.prompt.slice(0,24000), answer: (t.result || t.error || '').slice(0,32000) });
    t = t.parent_id ? hub().getTask(t.parent_id) : null;
  }
  return { tasks, task: _summary(task), history, error: task.error?.slice(0,4000),
    items: _items(dir), diff: _read_tail(path.join(dir,'changes.diff'), 512 * 1024) };
}

async function _control(req) {
  let data = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 12000) throw new Error('指令过长。');
  }
  const { id, action, prompt } = JSON.parse(data);
  if (!/^t_[a-f0-9]{8}$/.test(id)) throw new Error('任务编号无效。');
  const task = controlledTask(id);
  if (TERMINAL.has(task.status)) throw new Error('任务已结束。');
  if (action === 'stop') {
    const result = await cancel(id);
    return result.status === 'cancelled' ? '任务已停止。' : '请核对最新任务状态。';
  }
  if (action === 'pause' || action === 'resume') {
    setPaused(id, action === 'pause');
    return '已请求' + (action === 'pause' ? '暂停' : '继续') + '，请等待确认。';
  }
  if (action === 'steer' && typeof prompt === 'string' && prompt.trim() && !pauseRequested(id)) {
    await steer(id, prompt.trim());
    return 'Codex 已接收补充指令。';
  }
  throw new Error('操作无效。');
}

/** Start a loopback-only monitor with no changes to the MCP transport or the project. */
export async function start_monitor() {
  const token = randomBytes(32).toString('hex');
  let host, last = Date.now();
  const server = http.createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
    const send = (status,body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) return send(403,{});
      const url = new URL(req.url, 'http://' + host);
      if (req.method === 'GET' && assets.has(url.pathname)) {
        const [file,type] = assets.get(url.pathname);
        const body = fs.readFileSync(new URL(file,import.meta.url));
        res.writeHead(200,{'Content-Type': type + '; charset=utf-8'});
        return res.end(body);
      }
      if (req.headers.authorization !== 'Bearer ' + token) return send(403,{});
      last = Date.now();
      if (req.method === 'GET' && url.pathname === '/state') return send(200,_snapshot(url.searchParams.get('id')));
      if (req.method === 'POST' && url.pathname === '/control' && req.headers.origin === 'http://' + host &&
          req.headers['content-type'] === 'application/json') return send(200,{message:await _control(req)});
      send(404,{});
    } catch (e) { send(400,{message:e.message}); }
  });
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  host = '127.0.0.1:' + server.address().port;
  const timer = setInterval(() => { if (Date.now() - last > 600000) server.close(); },30000);
  timer.unref();
  server.once('close', () => clearInterval(timer));
  return { server, url: 'http://' + host + '/#' + token };
}

let Monitor;
/** Open in the user's browser without returning the control token to the agent. */
export async function open_monitor(standalone = false) {
  if (process.platform !== 'win32' || process.env.DUET_DELEGATED === '1') throw new Error('请从本机 Windows 反重力端打开任务监视器。');
  if (!Monitor?.server.listening) Monitor = await start_monitor();
  if (!standalone) Monitor.server.unref();
  await new Promise((resolve,reject) => {
    const app = spawn(path.join(process.env.SystemRoot, 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', Monitor.url], { windowsHide: true });
    app.once('error', reject);
    app.once('exit', code => code === 0 ? resolve() : reject(new Error('请检查默认浏览器设置。')));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await open_monitor(true);
}
