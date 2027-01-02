/** 控制台入口：浏览器式多标签页、文件内嵌阅读、外部链接拦截与实时事件调度。 */
import { State, api, run, set_mount, drawer, refresh, button, note, empty, ensure_models, el, icon, heading, small } from './common.mjs';
import { projects_view } from './projects.mjs';
import { workflows_view } from './workflows.mjs';
import { workspaces, approvals, swarms, update_detail, open_task_detail } from './work.mjs';
import { permissions, assets, network } from './settings.mjs';
import { usage_view } from './usage.mjs';
import { file_viewer_view } from './file_viewer.mjs';
import { create_assistant_dock } from './assistant_dock.mjs';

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

let Tabs = [];
let ActiveTabId = null;
let TabSeq = 0;

function _apply_layout() {
  const closed = Maximized || !NavOpen;
  document.body.classList.toggle('nav-closed', closed);
  document.body.classList.toggle('maximized', Maximized);
  document.documentElement.style.setProperty('--side', NavWidth + 'px');
  const resizer = document.querySelector('#nav-resizer');
  if (resizer) resizer.hidden = closed;
  if (Tabs.length) _render_tab_bar();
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
  projects: ['项目', '在一个会话中调度三家 Harness 协作对话。', (sig, sec, ctx) =>
    projects_view(sig, sec, { open_task: open_task_detail, toggle_nav: _toggle_nav, set_max: _set_max, is_max: () => Maximized, set_title: ctx.set_title }), 'chat'],
  workspaces: ['工作区与会话', '按项目管理会话，跟踪跨端任务进度。', workspaces, 'folder'],
  approvals: ['待审批', '任务会等待你的决定，审批永不自动超时。', approvals, 'check'],
  workflows: ['工作流', '搭非单线程协作画布，支持节点间双向通信与打断重规划。', (sig, sec, ctx) =>
    workflows_view(sig, sec, { toggle_nav: _toggle_nav, open_task: open_task_detail, set_title: ctx.set_title }), 'cluster'],
  swarms: ['Swarm 并行', '分配并行任务，通过共享留言板协调进度。', swarms, 'cluster'],
  permissions: ['权限策略', '设置默认权限，并为特定操作添加例外规则。', permissions, 'shield'],
  usage: ['用量管理', '独立查看 Codex 与 Antigravity 剩余额度、DSH 钱包余额及各窗口 Token 用量。', usage_view, 'chart'],
  assets: ['资产管理', '查看各运行时的公共资产，检查配置与清单是否一致。', assets, 'box'],
  network: ['网络与健康', '配置 Clash 分流、运行时默认参数和本机连接。', network, 'pulse'],
};

const QUICK_PAGES = ['projects', 'workflows', 'workspaces', 'approvals', 'permissions', 'usage', 'assets', 'network'];

let Revision = 0;
let TaskTimer;
let LiveTimer;
let SessionTimer;
let Connected = false;
const Link = document.querySelector('#connection');
const TabBar = document.querySelector('#tab-bar');
const TabStage = document.querySelector('#tab-stage');
const DefaultPanel = document.querySelector('#tab-default-panel');
State.task_live ??= new Map();

function _norm_file_key(p) {
  return String(p || '').replace(/^file:\/\/\/?/i, '').replace(/#.*$/, '').replace(/\\/g, '/').toLowerCase();
}

function _active_tab() {
  return Tabs.find(t => t.id === ActiveTabId) || Tabs[0] || null;
}

function _make_tab_dom(reuse_default = false) {
  if (reuse_default && DefaultPanel) {
    return {
      panel: DefaultPanel,
      h1_el: document.querySelector('h1'),
      intro_el: document.querySelector('#intro'),
      actions_el: document.querySelector('#actions'),
      view_el: document.querySelector('#view'),
    };
  }
  const h1_el = el('h1', '');
  const intro_el = el('p', '');
  const actions_el = el('div', 'flex');
  const toggle_btn = el('button', { type: 'button', className: 'ghost icon-only', title: '展开/收起导航栏', onclick: _toggle_nav }, icon('sidebar'));
  const header_el = el('header', 'page-header', el('div', 'head-left', toggle_btn, el('div', '', h1_el, intro_el)), actions_el);
  const view_el = el('div', 'stack tab-view');
  const panel = el('section', 'tab-panel', header_el, view_el);
  TabStage.append(panel);
  return { panel, h1_el, intro_el, actions_el, view_el };
}

function _sync_nav_current(tab) {
  for (const a of document.querySelectorAll('nav a')) {
    if (tab?.kind === 'page' && a.hash === '#' + tab.page) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

let DraggingTabId = null;

function _dock_mode_for_tab(tab) {
  if (!tab) return 'projects';
  if (tab.kind === 'file') return 'file';
  if (tab.kind === 'page' && tab.page === 'projects') return 'projects';
  if (tab.kind === 'page' && tab.page === 'workflows') return 'workflows';
  return 'other';
}

function _render_tab_bar() {
  if (!TabBar) return;
  const items = [];
  if (!NavOpen || Maximized) {
    const reopen = button('', _toggle_nav, 'ghost icon-only tab-nav-toggle', 'sidebar');
    reopen.title = '展开导航栏';
    items.push(reopen);
  }
  const strip = el('div', 'tab-strip');
  for (const tab of Tabs) {
    const active = tab.id === ActiveTabId;
    const close_btn = el('button', {
      type: 'button',
      className: 'tab-close',
      title: '关闭标签页',
      onclick: ev => {
        ev?.stopPropagation?.();
        _close_tab(tab.id);
      },
    }, icon('close'));
    const tab_btn = el('div', {
      className: 'tab-item' + (active ? ' active' : ''),
      title: tab.tooltip || tab.title,
      draggable: true,
      onclick: () => _activate_tab(tab.id),
      onauxclick: ev => {
        if (ev.button === 1) { ev.preventDefault(); _close_tab(tab.id); }
      },
    }, icon(tab.icon || 'document'), el('span', 'tab-title', tab.title || '新标签页'), close_btn);
    tab_btn.setAttribute('role', 'tab');
    tab_btn.setAttribute('aria-selected', String(active));
    tab_btn.setAttribute('data-tab-id', tab.id);

    tab_btn.addEventListener('dragstart', ev => {
      if (ev.target?.closest?.('.tab-close')) { ev.preventDefault(); return; }
      DraggingTabId = tab.id;
      tab_btn.classList?.add('dragging');
      if (ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = 'move';
        ev.dataTransfer.setData?.('text/plain', tab.id);
      }
    });
    tab_btn.addEventListener('dragover', ev => {
      if (!DraggingTabId || DraggingTabId === tab.id) return;
      ev.preventDefault();
      const rect = tab_btn.getBoundingClientRect?.();
      const after = rect ? ev.clientX > rect.left + rect.width / 2 : false;
      tab_btn.classList?.toggle('drag-before', !after);
      tab_btn.classList?.toggle('drag-after', after);
    });
    tab_btn.addEventListener('dragleave', () => {
      tab_btn.classList?.remove('drag-before', 'drag-after');
    });
    tab_btn.addEventListener('drop', ev => {
      if (!DraggingTabId || DraggingTabId === tab.id) return;
      ev.preventDefault();
      const rect = tab_btn.getBoundingClientRect?.();
      const after = rect ? ev.clientX > rect.left + rect.width / 2 : false;
      const from_idx = Tabs.findIndex(t => t.id === DraggingTabId);
      const to_idx = Tabs.findIndex(t => t.id === tab.id);
      if (from_idx >= 0 && to_idx >= 0 && from_idx !== to_idx) {
        const [moved] = Tabs.splice(from_idx, 1);
        let insert_at = Tabs.findIndex(t => t.id === tab.id);
        if (after) insert_at += 1;
        Tabs.splice(insert_at, 0, moved);
      }
      DraggingTabId = null;
      _render_tab_bar();
    });
    tab_btn.addEventListener('dragend', () => {
      DraggingTabId = null;
      tab_btn.classList?.remove('dragging', 'drag-before', 'drag-after');
      for (const n of TabBar.querySelectorAll?.('.tab-item') || []) {
        n.classList?.remove('dragging', 'drag-before', 'drag-after');
      }
    });
    strip.append(tab_btn);
  }
  strip.addEventListener('wheel', ev => {
    if (ev.deltaY && !ev.deltaX) {
      strip.scrollLeft += ev.deltaY;
    }
  }, { passive: true });
  const add_btn = button('', () => _open_new_tab(), 'tab-add', 'plus');
  add_btn.title = '新建标签页';
  const cur_tab = _active_tab();
  const dock_toggle = (_dock_mode_for_tab(cur_tab) !== 'projects' && State.assistant_dock)
    ? button('', () => State.assistant_dock.toggle_open(), 'ghost icon-only tab-dock-toggle', 'sidebar')
    : null;
  if (dock_toggle) dock_toggle.title = '展开/收起右侧工作区助手';
  TabBar.replaceChildren(...[...items, strip, add_btn, dock_toggle].filter(Boolean));
}

function _render_newtab_content(tab) {
  const cards = QUICK_PAGES.map(key => {
    const [title, subtitle, , sym] = PAGES[key];
    const btn = el('button', {
      type: 'button',
      className: 'nt-card',
      onclick: () => _load_page_in_tab(tab, key, ''),
    }, el('span', 'nt-icon', icon(sym)), el('strong', '', title), small(subtitle));
    return btn;
  });
  const pick_btn = button('打开本地文件…', async () => {
    const res = await api('fs/pick-files', 'POST', { initial_dir: State.cwd || '' });
    if (res?.files?.length) {
      for (let i = 0; i < res.files.length; i += 1) {
        const f = res.files[i];
        if (i === 0 && tab.kind === 'newtab') {
          _load_file_in_tab(tab, f.path, {});
        } else {
          _open_file_tab(f.path, {});
        }
      }
    }
  }, 'primary', 'document');
  tab.view_el.replaceChildren(el('div', 'nt-wrap',
    el('div', 'nt-head', heading('新标签页'), small('点击下方入口或左侧导航栏，在当前标签页打开功能；按住 Ctrl 点击导航可在新标签页打开。'), pick_btn),
    el('div', 'nt-grid', cards)));
}

function _reset_tab_controller(tab) {
  tab.abort?.abort();
  tab.abort = new AbortController();
  tab.controller = null;
  tab.view_el.replaceChildren();
  tab.actions_el.replaceChildren();
}

function _apply_panel_mode(tab) {
  const is_full = tab.kind === 'file' || (tab.kind === 'page' && ['projects', 'workflows'].includes(tab.page));
  tab.panel.classList.toggle('is-full', is_full);
  tab.panel.classList.toggle('is-projects', tab.kind === 'page' && tab.page === 'projects');
  tab.panel.classList.toggle('is-workflows', tab.kind === 'page' && tab.page === 'workflows');
}

function _load_page_in_tab(tab, raw_page, section = '', push_hash = true) {
  const page = raw_page === 'swarms' ? 'workflows' : (Object.hasOwn(PAGES, raw_page) ? raw_page : 'projects');
  const [title, subtitle, render, sym] = PAGES[page];
  _reset_tab_controller(tab);
  tab.kind = 'page';
  tab.page = page;
  tab.section = section || '';
  tab.file_key = null;
  tab.title = title;
  tab.tooltip = title;
  tab.icon = sym;
  tab.h1_el.textContent = title;
  tab.intro_el.textContent = subtitle;
  _apply_panel_mode(tab);
  set_mount(tab.view_el, tab.actions_el);
  if (tab.id === ActiveTabId) {
    State.active = page;
    document.body.classList.toggle('is-projects', page === 'projects');
    document.body.classList.toggle('is-workflows', page === 'workflows');
    if (page !== 'projects' && Maximized) _set_max(false);
    if (push_hash) {
      const target_hash = '#' + page + (section ? '/' + section : '');
      if (location.hash !== target_hash && typeof globalThis.history?.replaceState === 'function') {
        globalThis.history.replaceState(null, '', target_hash);
      }
    }
    _sync_nav_current(tab);
    State.assistant_dock?.set_host_mode(_dock_mode_for_tab(tab), State.cwd || '');
  }
  _render_tab_bar();
  run(() => render(tab.abort.signal, section, {
    set_title(next) {
      if (!next) return;
      tab.title = String(next).slice(0, 28);
      tab.tooltip = String(next);
      _render_tab_bar();
    },
  }));
}

function _load_file_in_tab(tab, file_path, { lines = '', base_dir = '' } = {}) {
  const key = _norm_file_key(file_path);
  const guess_name = String(file_path || '').replace(/#.*$/, '').split(/[\\/]/).filter(Boolean).pop() || '文件预览';
  _reset_tab_controller(tab);
  tab.kind = 'file';
  tab.page = null;
  tab.file_key = key;
  tab.file_path = file_path;
  tab.base_dir = base_dir || '';
  tab.title = guess_name;
  tab.tooltip = file_path;
  tab.icon = 'document';
  _apply_panel_mode(tab);
  set_mount(tab.view_el, tab.actions_el);
  if (tab.id === ActiveTabId) {
    State.assistant_dock?.set_host_mode('file', base_dir || State.cwd || '');
  }
  _render_tab_bar();
  run(async () => {
    const ctrl = await file_viewer_view(tab.abort.signal, { path: file_path, lines, base_dir }, {
      set_title(next) {
        if (!next) return;
        tab.title = String(next).slice(0, 28);
        tab.tooltip = file_path;
        _render_tab_bar();
      },
    });
    if (!tab.abort.signal.aborted) tab.controller = ctrl;
  });
}

function _activate_tab(tab_id) {
  const target = Tabs.find(t => t.id === tab_id);
  if (!target) return;
  ActiveTabId = target.id;
  for (const t of Tabs) {
    t.panel.hidden = t.id !== ActiveTabId;
  }
  if (drawer.open) drawer.close();
  if (target.kind === 'page') {
    State.active = target.page;
    document.body.classList.toggle('is-projects', target.page === 'projects');
    document.body.classList.toggle('is-workflows', target.page === 'workflows');
    if (target.page !== 'projects' && Maximized) _set_max(false);
    const target_hash = '#' + target.page + (target.section ? '/' + target.section : '');
    if (location.hash !== target_hash && typeof globalThis.history?.replaceState === 'function') {
      globalThis.history.replaceState(null, '', target_hash);
    }
  } else {
    document.body.classList.remove('is-projects', 'is-workflows');
    if (Maximized) _set_max(false);
  }
  set_mount(target.view_el, target.actions_el);
  _sync_nav_current(target);
  State.assistant_dock?.set_host_mode(_dock_mode_for_tab(target), target.base_dir || State.cwd || '');
  _render_tab_bar();
}

function _create_tab(reuse_default = false) {
  const id = 'tab-' + (++TabSeq);
  const dom = _make_tab_dom(reuse_default);
  const tab = {
    id,
    kind: 'newtab',
    page: null,
    section: '',
    file_key: null,
    title: '新标签页',
    tooltip: '新标签页',
    icon: 'plus',
    ...dom,
    abort: null,
    controller: null,
  };
  Tabs.push(tab);
  return tab;
}

function _open_new_tab() {
  const tab = _create_tab(false);
  _reset_tab_controller(tab);
  tab.kind = 'newtab';
  tab.title = '新标签页';
  tab.tooltip = '新标签页';
  tab.icon = 'plus';
  tab.h1_el.textContent = '新标签页';
  tab.intro_el.textContent = '';
  _apply_panel_mode(tab);
  _render_newtab_content(tab);
  _activate_tab(tab.id);
  return tab;
}

function _open_page_tab(raw_page, section = '') {
  const tab = _create_tab(false);
  _activate_tab(tab.id);
  _load_page_in_tab(tab, raw_page, section, true);
  return tab;
}

function _open_file_tab(file_path, opts = {}) {
  const key = _norm_file_key(file_path);
  const existing = Tabs.find(t => t.kind === 'file' && t.file_key === key);
  if (existing) {
    _activate_tab(existing.id);
    if (opts.lines) existing.controller?.jump?.(opts.lines);
    return existing;
  }
  const tab = _create_tab(false);
  _activate_tab(tab.id);
  _load_file_in_tab(tab, file_path, opts);
  return tab;
}

function _close_tab(tab_id) {
  const idx = Tabs.findIndex(t => t.id === tab_id);
  if (idx < 0) return;
  const tab = Tabs[idx];
  tab.abort?.abort();
  if (Tabs.length === 1) {
    _load_page_in_tab(tab, 'projects', '', true);
    return;
  }
  tab.panel.remove();
  Tabs.splice(idx, 1);
  if (ActiveTabId === tab_id) {
    const fallback = Tabs[Math.max(0, idx - 1)] || Tabs[0];
    _activate_tab(fallback.id);
  } else {
    _render_tab_bar();
  }
}

State.open_file = _open_file_tab;
State.open_tab = _open_page_tab;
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
  let tab = _active_tab();
  if (!tab) {
    tab = _create_tab(true);
    ActiveTabId = tab.id;
  }
  _load_page_in_tab(tab, raw_page || 'projects', section || '', false);
  _activate_tab(tab.id);
}

// 拦截侧边栏点击：Ctrl+点击/中键新开标签页，普通点击切换当前标签页
document.addEventListener('click', ev => {
  const nav_link = ev.target?.closest?.('nav a');
  if (nav_link && nav_link.hash) {
    ev.preventDefault();
    const [raw_page, section] = nav_link.hash.slice(1).split('/');
    if (ev.ctrlKey || ev.metaKey || ev.button === 1) _open_page_tab(raw_page, section || '');
    else {
      const tab = _active_tab() || _create_tab(true);
      ActiveTabId = tab.id;
      _load_page_in_tab(tab, raw_page, section || '', true);
    }
    return;
  }

  const file_link = ev.target?.closest?.('a[data-file-path]');
  if (file_link) {
    ev.preventDefault();
    const file_path = file_link.dataset?.filePath || file_link.getAttribute?.('data-file-path');
    const lines = file_link.dataset?.fileLines || file_link.getAttribute?.('data-file-lines') || '';
    const base_dir = file_link.dataset?.baseDir || file_link.getAttribute?.('data-base-dir') || State.cwd || '';
    if (file_path) _open_file_tab(file_path, { lines, base_dir });
    return;
  }

  const web_link = ev.target?.closest?.('a[data-ext-url]');
  if (web_link) {
    ev.preventDefault();
    const url = web_link.dataset?.extUrl || web_link.getAttribute?.('data-ext-url');
    if (url) run(() => api('fs/open-url', 'POST', { url }));
  }
});

document.addEventListener('auxclick', ev => {
  if (ev.button !== 1) return;
  const nav_link = ev.target?.closest?.('nav a');
  if (nav_link && nav_link.hash) {
    ev.preventDefault();
    const [raw_page, section] = nav_link.hash.slice(1).split('/');
    _open_page_tab(raw_page, section || '');
  }
});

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
  if (!Tabs.length) {
    State.assistant_dock ??= create_assistant_dock({
      open_task: open_task_detail,
      on_change: () => { if (Tabs.length) _render_tab_bar(); },
    });
    _route();
  } else {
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
    document.querySelector('#view').replaceChildren(empty('无法连接本机服务', err.message, 'pulse', button('重试', _start)));
  }
}

try { State.notifications = localStorage.getItem('hub-notifications') === 'true'; } catch { State.notifications = false; }
drawer.addEventListener('close', () => document.body.append(document.querySelector('#notice')));
document.addEventListener('hub', ({ detail }) => {
  if (detail.kind === 'approval.resolved') _counter();
});
_start();
