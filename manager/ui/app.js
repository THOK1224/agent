/** 控制台入口。重连时重新拉取快照和令牌，实时更新不重建已打开的表单。 */
import { State, api, run, view, actions, drawer, refresh, button, note, empty, ensure_models } from './common.mjs';
import { projects_view } from './projects.mjs';
import { workflows_view } from './workflows.mjs';
import { workspaces, approvals, swarms, update_detail, open_task_detail } from './work.mjs';
import { permissions, assets, network } from './settings.mjs';
import { usage_view } from './usage.mjs';

const LAYOUT_KEY = 'hub-layout';
const COLLAPSE_NAV_AT = 115;

function _load_layout() {
  try { return JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}'); }
  catch { return {}; }
}

function _save_layout(patch) {
  try {
    const next = { ..._load_layout(), ...patch };
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
    return next;
  } catch { return patch; }
}

let Layout = _load_layout();
let NavOpen = Layout.nav_open !== false;
let NavWidth = Math.min(360, Math.max(160, Number(Layout.nav_width) || 238));
let Maximized = false;
let PreMaxNav = true;

function _apply_layout() {
  const closed = Maximized || !NavOpen;
  document.body.classList.toggle('nav-closed', closed);
  document.body.classList.toggle('maximized', Maximized);
  document.documentElement.style.setProperty('--side', NavWidth + 'px');
  const resizer = document.querySelector('#nav-resizer');
  if (resizer) resizer.hidden = closed;
}

function _toggle_nav() {
  if (Maximized) {
    Maximized = false;
    NavOpen = true;
  } else {
    NavOpen = !NavOpen;
  }
  _save_layout({ nav_open: NavOpen });
  _apply_layout();
}

function _set_max(next) {
  if (next === Maximized) return;
  if (next) {
    PreMaxNav = NavOpen;
    Maximized = true;
  } else {
    Maximized = false;
    NavOpen = PreMaxNav;
  }
  _apply_layout();
}

const nav_resizer = document.querySelector('#nav-resizer');
const nav_side = document.querySelector('#nav-side');
document.querySelector('#toggle-nav')?.addEventListener('click', _toggle_nav);
nav_resizer?.addEventListener('pointerdown', ev => {
  ev.preventDefault();
  const start_x = ev.clientX;
  const start_w = nav_side.getBoundingClientRect().width || NavWidth;
  nav_resizer.setPointerCapture(ev.pointerId);
  document.body.classList.add('resizing');
  const on_move = e => {
    const next = start_w + (e.clientX - start_x);
    if (next < COLLAPSE_NAV_AT) {
      NavOpen = false;
      _apply_layout();
      return;
    }
    NavOpen = true;
    NavWidth = Math.min(360, Math.max(160, Math.round(next)));
    _apply_layout();
  };
  const on_up = () => {
    document.body.classList.remove('resizing');
    nav_resizer.removeEventListener('pointermove', on_move);
    nav_resizer.removeEventListener('pointerup', on_up);
    _save_layout({ nav_open: NavOpen, nav_width: NavWidth });
  };
  nav_resizer.addEventListener('pointermove', on_move);
  nav_resizer.addEventListener('pointerup', on_up);
});
window.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && Maximized && !drawer.open) {
    _set_max(false);
    window.dispatchEvent(new Event('hub-unmaximize'));
  }
});
_apply_layout();

const PAGES = {
  projects: ['项目', '在一个会话中调度三家 Harness 协作对话。', (sig, sec) =>
    projects_view(sig, sec, { open_task: open_task_detail, toggle_nav: _toggle_nav, set_max: _set_max, is_max: () => Maximized })],
  workspaces: ['工作区与会话', '按项目管理会话，跟踪跨端任务进度。', workspaces],
  approvals: ['待审批', '任务会等待你的决定，审批永不自动超时。', approvals],
  workflows: ['工作流', '搭非单线程协作画布，支持节点间双向通信与打断重规划。', (sig, sec) =>
    workflows_view(sig, sec, { toggle_nav: _toggle_nav, open_task: open_task_detail })],
  swarms: ['Swarm 并行', '分配并行任务，通过共享留言板协调进度。', swarms],
  permissions: ['权限策略', '设置默认权限，并为特定操作添加例外规则。', permissions],
  usage: ['用量管理', '独立查看 Codex 与 Antigravity 剩余额度、DSH 钱包余额及各窗口 Token 用量。', usage_view],
  assets: ['资产管理', '查看各运行时的公共资产，检查配置与清单是否一致。', assets],
  network: ['网络与健康', '配置 Clash 分流、运行时默认参数和本机连接。', network],
};
let Page;
let Revision = 0;
let TaskTimer;
let LiveTimer;
let SessionTimer;
let Connected = false;
const Link = document.querySelector('#connection');
State.task_live ??= new Map();

function _update_task_live(ev) {
  const tid = ev?.task_id;
  if (!tid) return;
  const cur = State.task_live.get(tid) || { stage: 'thinking', tool: '', preview: '', steps: 0, updated_at: '' };
  const t = ev.type || '';
  const p = ev.payload_json || {};
  if (t === 'antigravity/progress') {
    cur.stage = p.stage || cur.stage;
    if (p.stage === 'tool') cur.tool = p.preview || '工具调用';
    else if (p.stage === 'generating') cur.preview = p.preview || cur.preview;
    if (Number.isFinite(p.steps)) cur.steps = p.steps;
  } else if (t === 'item/agentMessage/delta') {
    cur.stage = 'generating';
    cur.preview = (cur.preview + String(p.delta || '')).slice(-280);
  } else if (t === 'item/started') {
    const it = p.item || {};
    if (it.type === 'commandExecution') { cur.stage = 'tool'; cur.tool = '执行命令'; }
    else if (it.type === 'fileChange') { cur.stage = 'tool'; cur.tool = '修改文件'; }
    else if (it.type === 'mcpToolCall') { cur.stage = 'tool'; cur.tool = it.tool || it.server || 'MCP 工具'; }
    else if (it.type === 'reasoning') { cur.stage = 'thinking'; }
    else if (it.type === 'agentMessage') { cur.stage = 'generating'; }
  } else if (t === 'item/completed') {
    cur.steps = (cur.steps || 0) + 1;
    if (p.item?.type === 'agentMessage' && p.item.text) {
      cur.stage = 'generating';
      cur.preview = String(p.item.text).slice(-280);
    }
  } else if (t === 'session/update') {
    const upd = p.update || {};
    if (upd.sessionUpdate === 'agent_message_chunk') {
      cur.stage = 'generating';
      cur.preview = (cur.preview + String(upd.content?.text || '')).slice(-280);
    } else if (upd.sessionUpdate === 'tool_call') {
      cur.stage = 'tool';
      cur.tool = upd.title || upd.kind || '工具调用';
    } else if (upd.sessionUpdate === 'agent_thought_chunk') {
      cur.stage = 'thinking';
    }
  }
  cur.updated_at = ev.created_at || new Date().toISOString();
  State.task_live.set(tid, cur);
  LiveTimer ??= setTimeout(() => {
    LiveTimer = null;
    refresh('task.live');
  }, 120);
}

function _route() {
  const [raw_page, section] = location.hash.slice(1).split('/');
  const page = raw_page === 'swarms' ? 'workflows' : raw_page;
  State.active = Object.hasOwn(PAGES, page) ? page : 'projects';
  const [title, subtitle, render] = PAGES[State.active];
  Page?.abort();
  Page = new AbortController();
  if (drawer.open) drawer.close();
  const is_projects = State.active === 'projects';
  const is_workflows = State.active === 'workflows';
  document.body.classList.toggle('is-projects', is_projects);
  document.body.classList.toggle('is-workflows', is_workflows);
  if (!is_projects && Maximized) _set_max(false);
  document.querySelector('h1').textContent = title;
  document.querySelector('#intro').textContent = subtitle;
  for (const a of document.querySelectorAll('nav a')) {
    if (a.hash === '#' + State.active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  actions.replaceChildren();
  view.replaceChildren();
  run(() => render(Page.signal, section));
  window.scrollTo(0, 0);
}

function _counter() {
  const count = State.approvals.length;
  const badge = document.querySelector('#count');
  badge.hidden = !count;
  badge.textContent = count;
  document.title = (count ? '(' + count + ') ' : '') + 'Agent-Hub';
}

function _put(rows, row) {
  const index = rows.findIndex(item => item.id === row.id);
  if (index < 0) rows.unshift(row);
  else rows[index] = row;
}

function _event(event) {
  const row = JSON.parse(event.data);
  const kind = event.type;
  if (kind === 'task.event') {
    _update_task_live(row);
    update_detail(row.task_id, row);
    return;
  }
  if (kind === 'task.updated') {
    _put(State.tasks, row);
    if (['done', 'failed', 'cancelled'].includes(row.status)) State.task_live.delete(row.id);
    update_detail(row.id);
    TaskTimer ??= setTimeout(() => {
      TaskTimer = null;
      refresh('tasks');
    }, 160);
    if (row.external_session_id && !SessionTimer) {
      SessionTimer = setTimeout(() => {
        SessionTimer = null;
        run(async () => {
          State.sessions = (await api('sessions?live=false')).sessions;
          refresh('sessions');
        });
      }, 1000);
    }
    return;
  }
  if (kind === 'sessions.updated') {
    run(async () => {
      State.sessions = (await api('sessions?live=false')).sessions;
      refresh('sessions', row);
    });
    return;
  }
  if (kind === 'approval.created') {
    _put(State.approvals, row);
    if (State.notifications && globalThis.Notification?.permission === 'granted') {
      run(() => {
        const notification = new Notification('Agent-Hub · 待审批', { body: row.summary, tag: row.id });
        notification.onclick = () => { window.focus(); location.hash = 'approvals'; };
      });
    }
  }
  if (kind === 'approval.resolved') State.approvals = State.approvals.filter(a => a.id !== row.id);
  if (kind.startsWith('approval.')) _counter();
  if (kind === 'swarm.updated') _put(State.swarms, row);
  if (kind === 'settings.updated') {
    run(async () => {
      State.settings = await api('settings');
      refresh('settings', row);
    });
  }
  refresh(kind, row);
}

async function _snapshot() {
  const version = ++Revision;
  const [info, settings, tasks, sessions, pending, groups, projs, rms] = await Promise.all(
    ['bootstrap', 'settings', 'tasks', 'sessions?live=false', 'approvals', 'swarms', 'projects', 'rooms'].map(path => api(path)));
  if (version !== Revision) return;
  Object.assign(State, { settings, tasks, sessions: sessions.sessions, approvals: pending, swarms: groups.reverse(), projects: projs, rooms: rms });
  void ensure_models();
  document.querySelector('#host').textContent = new URL(info.url).host;
  _counter();
  if (!Page) _route();
  else {
    refresh('snapshot');
    update_detail();
  }
}

function _connection(ok) {
  Link.className = 'lamp ' + (ok ? 'good' : 'bad');
  Link.title = ok ? '实时连接正常' : '连接中断，正在重连';
  Link.setAttribute('aria-label', Link.title);
}

async function _start() {
  try {
    await _snapshot();
    const stream = new EventSource('/api/events');
    const queue = [];
    let loading = false;
    stream.onopen = async () => {
      _connection(true);
      loading = true;
      await run(_snapshot);
      loading = false;
      for (const event of queue.splice(0)) _event(event);
      if (Connected) note('已恢复实时连接');
      Connected = true;
    };
    stream.onerror = () => _connection(false);
    for (const kind of ['task.updated', 'task.event', 'approval.created', 'approval.resolved',
      'swarm.updated', 'swarm.message', 'settings.updated', 'room.message', 'room.updated', 'sessions.updated',
      'workflow.updated', 'workflow.run', 'workflow.comm', 'workflow.assistant.message', 'workflow.assistant.room']) {
      stream.addEventListener(kind, event => loading ? queue.push(event) : _event(event));
    }
    window.addEventListener('hashchange', _route);
  } catch (err) {
    _connection(false);
    view.replaceChildren(empty('无法连接本机服务', err.message, 'pulse', button('重试', _start)));
  }
}

try { State.notifications = localStorage.getItem('hub-notifications') === 'true'; } catch { State.notifications = false; }
drawer.addEventListener('close', () => document.body.append(document.querySelector('#notice')));
document.addEventListener('hub', ({ detail }) => {
  if (detail.kind === 'approval.resolved') _counter();
});
_start();
