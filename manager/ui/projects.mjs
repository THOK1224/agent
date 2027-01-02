/**
 *******************************************************************************
 * @file  projects.mjs
 * @brief 「项目」多 Agent 群聊工作台（仿原生 Harness 双栏 + 可拖拽折叠 + 最大化 + Markdown）
 *******************************************************************************
 */
import { State, api, run, el, icon, note, button, flex, stack, small,
  field, input, show_modal, workspace_picker, ensure_models, drawer, view } from './common.mjs';
import { render_chat_messages } from './chat_stream.mjs';
import { create_chat_composer } from './chat_composer.mjs';

const DONE = ['done', 'failed', 'cancelled'];
const LAYOUT_KEY = 'hub-layout';
const COLLAPSE_TREE_AT = 130;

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

function _rel_time(iso) {
  if (!iso) return '';
  const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + 'm';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h';
  return Math.floor(diff / 86400) + 'd';
}

function _same_dir(a, b) {
  return String(a || '').replace(/[\\/]+$/, '').toLowerCase() === String(b || '').replace(/[\\/]+$/, '').toLowerCase();
}

function _project_modal(on_created) {
  const name = input('例如：Zero-Strafe', '', false);
  const ws = workspace_picker('', {
    required: true,
    on_change: dir => {
      if (!name.value.trim() && dir) {
        name.value = dir.split(/[\\/]/).filter(Boolean).pop() || '';
      }
    },
  });
  show_modal('新建项目', stack(field('项目名称', name), field('项目文件夹', ws.node),
    small('选择本地文件夹即可挂载为项目，不改动文件夹中的任何内容。')), '创建项目', async () => {
    const cwd = ws.value();
    if (!cwd) throw new Error('请选择项目文件夹');
    const proj = await api('projects', 'POST', { name: name.value.trim(), cwd });
    drawer.close();
    State.projects = await api('projects');
    note('项目已添加');
    await on_created?.(proj);
  });
}

function _rename_modal(room, on_done) {
  const title = input('会话标题', room.title, true);
  show_modal('重命名会话', field('会话标题', title), '保存', async () => {
    const updated = await api('rooms/' + encodeURIComponent(room.id), 'PUT', { title: title.value.trim() });
    drawer.close();
    await on_done?.(updated);
  });
}

/* ============================================================================
 *
 * 【第 1 层】「项目」主视图与拖拽布局区
 *
 * ==========================================================================*/

export async function projects_view(signal, room_param, { open_task, toggle_nav, set_max, is_max, set_title }) {
  const view_root = view;
  await ensure_models();
  if (signal.aborted) return;

  const shell = el('div', 'proj-shell');
  const side = el('section', 'proj-side');
  const tree_resizer = el('div', { className: 'resizer', title: '拖拽调整项目栏宽度（拖窄自动关闭）' });
  const chat_pane = el('section', 'chat-pane');

  const collapsed_projects = new Set();
  let current_room = null;
  let room_messages = [];
  let optimistic_tasks = [];
  let saved_layout = _load_layout();
  let tree_open = saved_layout.tree_open !== false;
  let pre_max_tree = tree_open;
  let tree_width = Math.min(420, Math.max(180, Number(saved_layout.tree_width) || 262));

  function apply_tree_state() {
    shell.classList.toggle('tree-closed', !tree_open);
    shell.style.setProperty('--tree', tree_width + 'px');
    tree_resizer.hidden = !tree_open;
    toggle_tree_btn.setAttribute('aria-pressed', String(tree_open));
  }

  function set_tree_open(open, persist = true) {
    tree_open = open;
    if (persist) _save_layout({ tree_open });
    apply_tree_state();
  }

  // 拖拽调整项目栏宽度，低于阈值自动折叠
  tree_resizer.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    const start_x = ev.clientX;
    const start_w = side.getBoundingClientRect().width || tree_width;
    tree_resizer.setPointerCapture(ev.pointerId);
    document.body.classList.add('resizing');
    const on_move = e => {
      const next = start_w + (e.clientX - start_x);
      if (next < COLLAPSE_TREE_AT) {
        tree_open = false;
        apply_tree_state();
        return;
      }
      tree_open = true;
      tree_width = Math.min(420, Math.max(180, Math.round(next)));
      apply_tree_state();
    };
    const on_up = () => {
      document.body.classList.remove('resizing');
      tree_resizer.removeEventListener('pointermove', on_move);
      tree_resizer.removeEventListener('pointerup', on_up);
      _save_layout({ tree_open, tree_width });
    };
    tree_resizer.addEventListener('pointermove', on_move);
    tree_resizer.addEventListener('pointerup', on_up);
  });

  /* --- 左栏：项目与会话树 --- */
  const side_list = el('div', 'proj-list');
  const side_head = el('div', 'proj-side-head',
    el('strong', '', '项目'),
    button('新建项目', () => _project_modal(async proj => {
      draw_tree();
      if (proj?.cwd) await new_room(proj);
    }), 'ghost', 'plus'));
  side.append(side_head, side_list);

  async function new_room(proj) {
    const room = await api('rooms', 'POST', { cwd: proj.cwd, project_id: proj.id, title: '新会话' });
    // SSE 可能已提前广播 room.updated，这里按 id 去重避免重复插入两项
    if (!State.rooms.some(x => x.id === room.id)) State.rooms.unshift(room);
    State.cwd = proj.cwd;
    await open_room(room.id);
    draw_tree();
  }

  function draw_tree() {
    const items = State.projects || [];
    const seen_rooms = new Set();
    const rooms = (State.rooms || []).filter(r => {
      if (!r?.id || seen_rooms.has(r.id)) return false;
      seen_rooms.add(r.id);
      return true;
    });
    if (!items.length) {
      side_list.replaceChildren(el('div', 'proj-empty', small('还没有项目'), button('添加第一个项目', () => _project_modal(draw_tree), 'primary', 'plus')));
      return;
    }
    const groups = items.map(proj => {
      const p_rooms = rooms.filter(r => _same_dir(r.cwd, proj.cwd));
      const closed = collapsed_projects.has(proj.id);
      const add_btn = button('', ev => { ev?.stopPropagation?.(); new_room(proj); }, 'ghost icon-only', 'plus');
      add_btn.title = '在 ' + proj.name + ' 下新建会话';
      const del_proj = button('', async ev => {
        ev?.stopPropagation?.();
        if (!confirm(`仅从 Agent-Hub 移除项目「${proj.name}」并删除该项目下的 Agent-Hub 群聊会话？\n（不会删除本地文件夹或各 Harness 原生会话）`)) return;
        const res = await api('projects/' + encodeURIComponent(proj.id) + '?cwd=' + encodeURIComponent(proj.cwd), 'DELETE', {});
        const removed = new Set(res.removed_rooms || []);
        State.projects = State.projects.filter(x => x.id !== proj.id && !_same_dir(x.cwd, proj.cwd));
        State.rooms = State.rooms.filter(r => !removed.has(r.id) && !_same_dir(r.cwd, proj.cwd));
        if (current_room && (removed.has(current_room.id) || _same_dir(current_room.cwd, proj.cwd))) {
          current_room = null;
          room_messages = [];
          State.active_room = null;
          update_header();
          draw_chat();
        }
        note('已移除项目（仅删除 Agent-Hub 会话）');
        draw_tree();
      }, 'ghost icon-only danger proj-del', 'trash');
      del_proj.title = '移除项目（仅删除 Agent-Hub 会话）';
      const head = el('div', 'proj-item-head',
        el('button', { type: 'button', className: 'proj-toggle', onclick: () => {
          if (closed) collapsed_projects.delete(proj.id);
          else collapsed_projects.add(proj.id);
          draw_tree();
        } }, icon('folder'), el('span', 'proj-name', proj.name)),
        el('div', 'proj-ops', del_proj, add_btn));
      head.title = proj.cwd;

      const children = el('div', 'proj-rooms');
      if (!closed) {
        for (const r of p_rooms) {
          const active = current_room?.id === r.id;
          const open_btn = el('button', { type: 'button', className: 'room-btn' + (active ? ' active' : ''), onclick: () => open_room(r.id) },
            el('span', 'room-title', r.title || '新会话'),
            el('span', 'room-time', _rel_time(r.updated_at)));
          const ren = button('', () => _rename_modal(r, async updated => {
            const idx = State.rooms.findIndex(x => x.id === updated.id);
            if (idx >= 0) State.rooms[idx] = updated;
            if (current_room?.id === updated.id) { current_room = updated; update_header(); }
            draw_tree();
          }), 'ghost icon-only', 'edit');
          ren.title = '重命名';
          const del = button('', async () => {
            if (!confirm(`删除会话「${r.title}」及其 brain 记录？`)) return;
            await api('rooms/' + encodeURIComponent(r.id), 'DELETE', {});
            State.rooms = State.rooms.filter(x => x.id !== r.id);
            if (current_room?.id === r.id) {
              current_room = null;
              room_messages = [];
              draw_chat();
            }
            draw_tree();
          }, 'ghost icon-only danger', 'trash');
          del.title = '删除会话';
          children.append(el('div', 'room-row' + (active ? ' active' : ''), open_btn, el('div', 'room-ops', ren, del)));
        }
        if (!p_rooms.length) children.append(small('暂无会话'));
      }
      return el('div', 'proj-group', head, children);
    });
    side_list.replaceChildren(...groups);
  }

  /* --- 右栏：聊天顶栏 + 消息流 + 输入控制盒 --- */
  const nav_btn = button('', () => toggle_nav(), 'ghost icon-only', 'sidebar');
  nav_btn.title = '展开/收起导航栏';
  const toggle_tree_btn = button('', () => set_tree_open(!tree_open), 'ghost icon-only', 'sidebar');
  toggle_tree_btn.title = '展开/收起项目栏';
  function sync_max_button(maxed) {
    max_btn.replaceChildren(icon(maxed ? 'minimize' : 'maximize'));
    max_btn.title = maxed ? '还原窗口 (Esc)' : '最大化会话窗口';
  }
  const max_btn = button('', () => {
    const next = !is_max();
    if (next) {
      pre_max_tree = tree_open;
      set_max(true);
      set_tree_open(false, false);
    } else {
      set_max(false);
      set_tree_open(pre_max_tree, false);
    }
    sync_max_button(next);
  }, 'ghost icon-only', is_max() ? 'minimize' : 'maximize');
  max_btn.title = is_max() ? '还原窗口 (Esc)' : '最大化会话窗口';
  window.addEventListener('hub-unmaximize', () => {
    set_tree_open(pre_max_tree, false);
    sync_max_button(false);
  }, { signal });

  const header_title = el('strong', 'chat-title', '选择一个项目或新建会话');
  const header_cwd = el('span', 'chat-cwd', '');
  const header_ws_link = button('底层会话', () => {
    if (current_room) State.cwd = current_room.cwd;
    location.hash = 'workspaces';
  }, 'ghost');
  const chat_head = el('div', 'chat-head',
    flex(nav_btn, toggle_tree_btn, el('div', 'chat-head-meta', header_title, header_cwd)),
    flex(header_ws_link, max_btn));

  const stream = el('div', 'chat-stream');

  // 与工作流助手完全统一的圆角输入盒
  const composer = create_chat_composer({
    get_room: () => current_room,
    api_prefix: 'rooms',
    default_target: 'codex',
    on_ensure_room: async () => {
      if (!current_room) {
        const proj = State.projects?.[0];
        if (!proj) {
          await new Promise(resolve => _project_modal(async p => { await new_room(p); resolve(); }));
        } else {
          await new_room(proj);
        }
      }
      return current_room;
    },
    on_send: async payload => {
      if (!current_room) {
        const proj = State.projects?.[0];
        if (!proj) { _project_modal(async p => { await new_room(p); }); return; }
        await new_room(proj);
      }
      const opt_id = 'opt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
      const opt_task = {
        id: opt_id,
        _optimistic: true,
        room_id: current_room.id,
        to_harness: payload.target,
        model: payload.model,
        effort: payload.effort,
        fast_mode: payload.fast_mode,
        status: 'queued',
        steps: 0,
        created_at: new Date().toISOString(),
      };
      optimistic_tasks.push(opt_task);
      draw_chat(true);
      try {
        const res = await api('rooms/' + encodeURIComponent(current_room.id) + '/messages', 'POST', payload);
        optimistic_tasks = optimistic_tasks.filter(t => t.id !== opt_id);
        if (res?.room) {
          current_room = res.room;
          room_messages = res.room.messages || [];
          const idx = State.rooms.findIndex(r => r.id === current_room.id);
          if (idx >= 0) State.rooms[idx] = current_room;
        }
        if (res?.task && !State.tasks.some(t => t.id === res.task.id)) State.tasks.unshift(res.task);
        update_header();
        draw_tree();
        composer.sync_sessions();
        draw_chat(true);
      } catch (err) {
        optimistic_tasks = optimistic_tasks.filter(t => t.id !== opt_id);
        draw_chat(false);
        throw err;
      }
    },
  });
  signal.addEventListener('abort', () => composer.destroy());

  chat_pane.append(chat_head, stream, el('div', 'chat-composer-wrap', composer.element));
  shell.append(side, tree_resizer, chat_pane);
  view_root.replaceChildren(shell);
  apply_tree_state();

  function update_header() {
    if (!current_room) {
      header_title.textContent = '选择一个项目或新建会话';
      header_cwd.textContent = '';
      header_ws_link.hidden = true;
      set_title?.('项目');
      return;
    }
    header_title.textContent = current_room.title || '新会话';
    header_cwd.textContent = current_room.cwd;
    header_ws_link.hidden = false;
    set_title?.(current_room.title || '项目');
  }

  function draw_chat(scroll_bottom = false) {
    if (!current_room) {
      stream.replaceChildren(el('div', 'chat-welcome',
        el('span', 'welcome-logo', icon('hub')),
        el('h2', '', '今天想让三家 Agent 一起构建什么？'),
        small('在左侧选择项目并新建会话，或点击下方快速开始。'),
        flex(button('新建项目', () => _project_modal(async p => { draw_tree(); await new_room(p); }), 'primary', 'plus'),
          State.projects?.[0] && button('在 ' + State.projects[0].name + ' 开始', () => new_room(State.projects[0]), '', 'chat'))));
      return;
    }
    const near_bottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 120;
    const pending = State.tasks.filter(t => t.room_id === current_room.id && !DONE.includes(t.status));
    const count = render_chat_messages(stream, {
      room_id: current_room.id,
      api_prefix: 'rooms',
      base_dir: current_room.cwd || '',
      messages: room_messages,
      pending_tasks: pending,
      optimistic_tasks,
      on_open_task: open_task,
      on_undo: res => {
        if (res?.room) {
          current_room = res.room;
          room_messages = res.room.messages || [];
          const idx = State.rooms.findIndex(r => r.id === current_room.id);
          if (idx >= 0) State.rooms[idx] = current_room;
        }
        composer.set_draft(res?.restored_prompt || '', res?.restored_attachments || []);
        composer.sync_sessions({ reset_selection: true });
        draw_tree();
        draw_chat(true);
      },
    });
    if (!count) {
      stream.replaceChildren(el('div', 'chat-welcome',
        el('span', 'welcome-logo', icon('hub')),
        el('h2', '', current_room.title || '新会话'),
        small('选择下方的目标 Harness、底层会话、模型与思考深度即可开始协作。')));
    }
    if (scroll_bottom || near_bottom) stream.scrollTop = stream.scrollHeight;
  }

  async function open_room(id) {
    const data = await api('rooms/' + encodeURIComponent(id));
    if (signal.aborted) return;
    current_room = data;
    room_messages = data.messages || [];
    optimistic_tasks = [];
    State.active_room = id;
    State.cwd = data.cwd;
    history.replaceState(null, '', '#projects/' + id);
    update_header();
    composer.sync_sessions({ reset_selection: true });
    draw_tree();
    draw_chat(true);
  }

  // 加载初始数据
  const [projs, rms] = await Promise.all([api('projects'), api('rooms')]);
  if (signal.aborted) return;
  State.projects = projs;
  State.rooms = rms;
  draw_tree();
  const initial_id = room_param || State.active_room || rms[0]?.id;
  if (initial_id && rms.some(r => r.id === initial_id)) await open_room(initial_id);
  else {
    update_header();
    composer.sync_sessions({ reset_selection: true });
    draw_chat();
  }

  document.addEventListener('hub', ({ detail }) => {
    if (detail.kind === 'room.message' && detail.payload?.room_id === current_room?.id) {
      if (!room_messages.some(m => m.id === detail.payload.id)) {
        room_messages.push(detail.payload);
        draw_chat(true);
      }
      return;
    }
    if (detail.kind === 'room.updated' && detail.payload) {
      const r = detail.payload;
      if (r.deleted) State.rooms = State.rooms.filter(x => x.id !== r.id);
      else {
        const idx = State.rooms.findIndex(x => x.id === r.id);
        if (idx >= 0) State.rooms[idx] = { ...State.rooms[idx], ...r };
        else State.rooms.unshift(r);
        if (current_room?.id === r.id) {
          current_room = { ...current_room, ...r };
          if (Array.isArray(r.messages)) room_messages = r.messages;
          update_header();
          composer.sync_sessions();
        }
      }
      draw_tree();
      return;
    }
    if (detail.kind === 'sessions') {
      composer.sync_sessions();
      return;
    }
    if (detail.kind === 'tasks' || detail.kind === 'task.live' || detail.kind === 'snapshot') {
      draw_chat(false);
    }
    if (detail.kind === 'settings') {
      composer.sync_models();
      run(async () => { State.projects = await api('projects'); draw_tree(); });
    }
  }, { signal });
}
