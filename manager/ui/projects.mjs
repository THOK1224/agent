/**
 *******************************************************************************
 * @file  projects.mjs
 * @brief 「项目」多 Agent 群聊工作台（仿原生 Harness 双栏 + 可拖拽折叠 + 最大化 + Markdown）
 *******************************************************************************
 */
import { State, HARNESSES, PRESETS, api, run, el, icon, note, button, flex, split, stack, small,
  heading, field, input, pick, toggle, badge, brand, show_modal, workspace_picker,
  model_effort_picker, ensure_models, drawer, refresh } from './common.mjs';
import { render_markdown } from './markdown.mjs';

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
 * 【第 1 层】消息渲染与任务活动区
 *
 * ==========================================================================*/

function _render_msg(msg, open_task) {
  if (msg.role === 'user') {
    const tag = msg.target ? el('span', 'chat-target-tag', '@', HARNESSES[msg.target] || msg.target) : null;
    return el('div', 'chat-msg user',
      el('div', 'chat-user-bubble',
        el('div', 'chat-user-meta', tag, small(_rel_time(msg.created_at))),
        el('div', 'chat-user-text', msg.content)));
  }

  if (msg.role === 'handoff') {
    const item = el('div', 'chat-handoff',
      icon('cluster'),
      el('span', '', `${HARNESSES[msg.from_harness] || msg.from_harness} 调用了 ${HARNESSES[msg.target] || msg.target}`),
      small((msg.content || '').slice(0, 72)),
      msg.task_id && button('详情', () => open_task(msg.task_id), 'ghost'));
    return item;
  }

  const h = msg.harness || 'codex';
  const tags = [
    msg.model,
    msg.effort,
    msg.fast_mode ? 'Fast' : null,
    msg.duration_ms != null ? Math.max(1, Math.round(msg.duration_ms / 1000)) + 's' : null,
    msg.status === 'failed' ? '失败' : null,
  ].filter(Boolean).join(' · ');

  const head = el('div', 'chat-asst-head',
    el('strong', '', HARNESSES[h] || h),
    tags && el('span', 'chat-meta-pill', tags),
    small(_rel_time(msg.created_at)),
    msg.task_id && button('任务详情', () => open_task(msg.task_id), 'chat-link-btn'));

  const body = msg.status === 'failed'
    ? el('pre', 'danger', msg.error || msg.content || '执行失败')
    : render_markdown(msg.content || '(无文本回复)');

  return el('div', 'chat-msg assistant',
    el('span', 'avatar chat-avatar ' + h, icon(h)),
    el('div', 'chat-asst-col', head, body));
}

function _render_running(task, open_task) {
  const h = task.to_harness;
  const info = [task.model, task.effort, task.fast_mode ? 'Fast' : null].filter(Boolean).join(' · ');
  const stop_btn = button('停止', () => api('tasks/' + encodeURIComponent(task.id) + '/stop', 'POST', {}), 'ghost danger');
  const detail_btn = button('活动', () => open_task(task.id), 'chat-link-btn');
  return el('div', 'chat-msg assistant pending',
    el('span', 'avatar chat-avatar ' + h, icon(h)),
    el('div', 'chat-asst-col',
      el('div', 'chat-asst-head', el('strong', '', HARNESSES[h] || h), info && el('span', 'chat-meta-pill', info), badge(task.status), detail_btn, stop_btn),
      el('div', 'chat-thinking', el('span', 'dot-pulse'), task.status === 'waiting_approval' ? '等待审批确认…' : '正在处理…')));
}

/* ============================================================================
 *
 * 【第 2 层】「项目」主视图与拖拽布局区
 *
 * ==========================================================================*/

export async function projects_view(signal, room_param, { open_task, toggle_nav, set_max, is_max }) {
  await ensure_models();
  if (signal.aborted) return;

  const view_root = document.querySelector('#view');
  const shell = el('div', 'proj-shell');
  const side = el('section', 'proj-side');
  const tree_resizer = el('div', { className: 'resizer', title: '拖拽调整项目栏宽度（拖窄自动关闭）' });
  const chat_pane = el('section', 'chat-pane');

  const collapsed_projects = new Set();
  let current_room = null;
  let room_messages = [];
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

  // 底部仿图七圆角输入盒
  const target_sel = pick(HARNESSES, 'codex', '目标运行时');
  target_sel.className = 'ctl-select strong';
  const session_sel = el('select', { className: 'ctl-select' });
  session_sel.setAttribute('aria-label', '目标底层会话');
  const ctx_sel = pick({ smart: '智能增量', recent: '近期全部', none: '不携带' }, 'smart', '上下文模式');
  ctx_sel.className = 'ctl-select';
  const preset_sel = pick(PRESETS, State.settings.permissions?.default || 'default', '权限档位');
  preset_sel.className = 'ctl-select';
  const fast_tog = toggle('Fast', State.settings.defaults?.codex?.fast_mode);
  const edits_tog = toggle('允许写入', false);
  const me = model_effort_picker(() => target_sel.value, '', '', { compact: true });
  const input_box = el('textarea', {
    className: 'chat-input',
    rows: 2,
    placeholder: '输入指令，@codex / @antigravity / @dsh 可快速切换对象（Enter 发送，Shift+Enter 换行）',
  });
  const send_btn = el('button', { type: 'button', className: 'chat-send', title: '发送' }, icon('send'));

  async function sync_session_options() {
    const h = target_sel.value;
    session_sel.replaceChildren(new Option('新建独立会话', ''));
    if (!current_room) return;
    const bound = current_room.harness_sessions?.[h];
    const rows = new Map();
    for (const s of State.sessions.filter(x => x.harness === h && _same_dir(x.cwd, current_room.cwd))) {
      rows.set(s.external_id, s.title || s.external_id);
    }
    if (bound && !rows.has(bound)) rows.set(bound, '本群已绑定 · ' + bound.slice(0, 12));
    for (const [id, title] of rows) {
      session_sel.append(new Option(String(title).slice(0, 32), id));
    }
    session_sel.value = bound && rows.has(bound) ? bound : '';
    fast_tog.hidden = h !== 'codex';
  }

  target_sel.onchange = () => {
    me.sync('', '');
    sync_session_options();
  };

  input_box.addEventListener('input', () => {
    const m = /^@(codex|antigravity|dsh|反重力)\s+/i.exec(input_box.value);
    if (m) {
      const mapped = m[1] === '反重力' ? 'antigravity' : m[1].toLowerCase();
      if (target_sel.value !== mapped) {
        target_sel.value = mapped;
        me.sync('', '');
        sync_session_options();
      }
      input_box.value = input_box.value.slice(m[0].length);
    }
  });

  async function send_message() {
    const text = input_box.value.trim();
    if (!text) return;
    if (!current_room) {
      const proj = State.projects?.[0];
      if (!proj) return _project_modal(async p => { await new_room(p); });
      await new_room(proj);
    }
    input_box.value = '';
    const payload = {
      target: target_sel.value,
      prompt: text,
      external_session_id: session_sel.value || undefined,
      model: me.model(),
      effort: me.effort(),
      fast_mode: target_sel.value === 'codex' ? fast_tog.firstChild.checked : undefined,
      allow_edits: edits_tog.firstChild.checked,
      permission_preset: preset_sel.value,
      context_mode: ctx_sel.value,
    };
    const res = await api('rooms/' + encodeURIComponent(current_room.id) + '/messages', 'POST', payload);
    if (res?.room) {
      current_room = res.room;
      room_messages = res.room.messages || [];
      const idx = State.rooms.findIndex(r => r.id === current_room.id);
      if (idx >= 0) State.rooms[idx] = current_room;
    }
    if (res?.task && !State.tasks.some(t => t.id === res.task.id)) State.tasks.unshift(res.task);
    update_header();
    draw_tree();
    draw_chat(true);
  }

  send_btn.onclick = () => run(send_message, send_btn);
  input_box.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      run(send_message, send_btn);
    }
  });

  const composer = el('div', 'chat-composer',
    el('div', 'chat-ctl-top',
      flex(target_sel, session_sel, ctx_sel)),
    input_box,
    el('div', 'chat-ctl-bot',
      flex(me.model_node, me.effort_node, fast_tog, preset_sel, edits_tog),
      send_btn));

  chat_pane.append(chat_head, stream, el('div', 'chat-composer-wrap', composer));
  shell.append(side, tree_resizer, chat_pane);
  view_root.replaceChildren(shell);
  apply_tree_state();

  function update_header() {
    if (!current_room) {
      header_title.textContent = '选择一个项目或新建会话';
      header_cwd.textContent = '';
      header_ws_link.hidden = true;
      return;
    }
    header_title.textContent = current_room.title || '新会话';
    header_cwd.textContent = current_room.cwd;
    header_ws_link.hidden = false;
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
    const nodes = room_messages.map(m => _render_msg(m, open_task));
    const pending = State.tasks.filter(t => t.room_id === current_room.id && !DONE.includes(t.status));
    for (const t of pending) nodes.push(_render_running(t, open_task));
    if (!nodes.length) {
      stream.replaceChildren(el('div', 'chat-welcome',
        el('span', 'welcome-logo', icon('hub')),
        el('h2', '', current_room.title || '新会话'),
        small('选择下方的目标 Harness、底层会话、模型与思考深度即可开始协作。')));
    } else {
      stream.replaceChildren(...nodes);
    }
    if (scroll_bottom || near_bottom) stream.scrollTop = stream.scrollHeight;
  }

  async function open_room(id) {
    const data = await api('rooms/' + encodeURIComponent(id));
    if (signal.aborted) return;
    current_room = data;
    room_messages = data.messages || [];
    State.active_room = id;
    State.cwd = data.cwd;
    history.replaceState(null, '', '#projects/' + id);
    update_header();
    await sync_session_options();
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
    await sync_session_options();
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
          update_header();
          sync_session_options();
        }
      }
      draw_tree();
      return;
    }
    if (detail.kind === 'tasks' || detail.kind === 'snapshot') {
      draw_chat(false);
    }
    if (detail.kind === 'settings') {
      me.sync();
      run(async () => { State.projects = await api('projects'); draw_tree(); });
    }
  }, { signal });
}
