/**
 *******************************************************************************
 * @file  assistant_dock.mjs
 * @brief 全局右侧工作区助手停靠栏（在工作流与文件阅读标签页之间常驻不断开）
 *******************************************************************************
 */
import { State, api, run, el, button, flex, small } from './common.mjs';
import { render_chat_messages } from './chat_stream.mjs';
import { create_chat_composer } from './chat_composer.mjs';

const LAYOUT_KEY = 'hub-wf-layout';

function _load_layout() {
  try { return JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}'); }
  catch { return {}; }
}

function _save_layout(patch) {
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ ..._load_layout(), ...patch })); }
  catch { /* 忽略存储异常 */ }
}

function _same_dir(a, b) {
  return String(a || '').replace(/[\\/]+$/, '').toLowerCase() === String(b || '').replace(/[\\/]+$/, '').toLowerCase();
}

function _rel_time(iso) {
  if (!iso) return '';
  const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + 'm';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h';
  return Math.floor(diff / 86400) + 'd';
}

/* ============================================================================
 *
 * 【第 1 层】全局停靠助手栏工厂区
 *
 * ==========================================================================*/

/**
 * @brief  创建挂载在 #assistant-dock 的工作区助手栏（含最右侧助手会话列表）
 */
export function create_assistant_dock({ open_task, on_change } = {}) {
  const main_el = document.querySelector('main');
  const dock = document.querySelector('#assistant-dock');
  const dock_resizer = document.querySelector('#dock-resizer');
  if (!dock || !dock_resizer) {
    return {
      set_context() {},
      set_host_mode() {},
      toggle_open() {},
      is_visible: () => false,
      is_open: () => false,
    };
  }

  const layout = _load_layout();
  let asst_open = layout.asst_open !== false;
  let asst_max = false;
  let asst_w = Math.max(260, Number(layout.asst_w) || 340);
  let sess_open = layout.sess_open !== false;
  let sess_w = Math.min(320, Math.max(150, Number(layout.sess_w) || 184));
  let host_mode = 'projects';
  let other_open = false;

  let active_cwd = '';
  let active_wf = null;
  let rooms = [];
  let active_room = null;
  let optimistic = [];
  let load_seq = 0;

  const asst_pane = el('aside', 'wf-asst-pane');
  const asst_head = el('div', 'wf-asst-head');
  const asst_stream = el('div', 'wf-asst-stream');
  const asst_composer_wrap = el('div', 'wf-asst-composer-wrap');
  const sess_resizer = el('div', 'resizer wf-resizer wf-sess-resizer', '');
  const sess_pane = el('aside', 'wf-sess-pane');

  asst_pane.append(asst_head, asst_stream, asst_composer_wrap);
  dock.replaceChildren(asst_pane, sess_resizer, sess_pane);

  function is_visible() {
    if (host_mode === 'projects') return false;
    if (host_mode === 'other') return other_open;
    return asst_open;
  }

  function apply_layout() {
    const show = is_visible();
    dock.hidden = !show;
    dock.style.setProperty('--wf-asst', asst_w + 'px');
    dock.style.setProperty('--wf-sess', sess_w + 'px');
    dock.classList.toggle('sess-closed', !show || !sess_open);
    dock_resizer.hidden = !show || asst_max;
    sess_resizer.hidden = !show || !sess_open;
    main_el?.classList?.toggle('dock-max', show && asst_max);
    on_change?.({ visible: show, open: is_visible(), host_mode });
  }

  function bind_resizer(handle, get_w, set_w, min_w, max_fn, collapse_fn, save_key, on_full) {
    handle.addEventListener('pointerdown', ev => {
      ev.preventDefault();
      const start_x = ev.clientX;
      const start_w = get_w();
      handle.setPointerCapture?.(ev.pointerId);
      document.body.classList?.add('resizing');
      const on_move = e => {
        const next = start_w - (e.clientX - start_x);
        if (next < min_w - 40) { collapse_fn(false); apply_layout(); return; }
        collapse_fn(true);
        const cap = max_fn();
        if (on_full && next >= cap * 0.92) {
          on_full(true);
          apply_layout();
          return;
        }
        on_full?.(false);
        set_w(Math.min(cap, Math.max(min_w, Math.round(next))));
        apply_layout();
      };
      const on_up = () => {
        document.body.classList?.remove('resizing');
        handle.removeEventListener('pointermove', on_move);
        handle.removeEventListener('pointerup', on_up);
        _save_layout({ [save_key]: get_w(), asst_open, sess_open });
      };
      handle.addEventListener('pointermove', on_move);
      handle.addEventListener('pointerup', on_up);
    });
  }

  bind_resizer(
    dock_resizer,
    () => asst_w,
    v => { asst_w = v; },
    260,
    () => Math.max(480, (main_el?.getBoundingClientRect?.().width || 1000) - (sess_open ? sess_w : 0) - 40),
    v => {
      if (host_mode === 'other') other_open = v;
      else asst_open = v;
      if (!v) asst_max = false;
    },
    'asst_w',
    v => { asst_max = v; },
  );
  bind_resizer(sess_resizer, () => sess_w, v => { sess_w = v; }, 150, () => 360, v => { sess_open = v; }, 'sess_w');

  window.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && asst_max && !document.querySelector('#drawer')?.open) {
      asst_max = false;
      apply_layout();
      render_assistant();
    }
  });

  // 统一输入盒：只创建一次，切标签或打开文件时草稿、附件与运行中状态完全保留
  const asst_composer = create_chat_composer({
    get_room: () => active_room,
    api_prefix: 'assistant-rooms',
    default_target: 'antigravity',
    on_preset_change: preset => {
      if (active_wf?.id) {
        api('workflows/' + encodeURIComponent(active_wf.id), 'PUT', { assistant_permission_preset: preset })
          .then(updated => { active_wf = updated; })
          .catch(() => {});
      }
    },
    on_send: async payload => {
      if (!active_room) return;
      const opt_id = 'wf-opt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
      optimistic.push({
        id: opt_id,
        _optimistic: true,
        room_id: active_room.id,
        to_harness: payload.target,
        model: payload.model,
        effort: payload.effort,
        fast_mode: payload.fast_mode,
        status: 'queued',
        steps: 0,
        created_at: new Date().toISOString(),
      });
      render_assistant(true);
      try {
        const res = await api(`assistant-rooms/${encodeURIComponent(active_room.id)}/messages`, 'POST', {
          active_workflow_id: active_wf?.id || undefined,
          ...payload,
        });
        optimistic = optimistic.filter(t => t.id !== opt_id);
        if (res?.room) {
          active_room = res.room;
          const idx = rooms.findIndex(r => r.id === active_room.id);
          if (idx >= 0) rooms[idx] = { ...rooms[idx], ...active_room };
        }
        if (res?.task && !State.tasks.some(t => t.id === res.task.id)) State.tasks.unshift(res.task);
        render_sessions();
        render_assistant(true);
      } catch (err) {
        optimistic = optimistic.filter(t => t.id !== opt_id);
        render_assistant(false);
        throw err;
      }
    },
  });
  asst_composer_wrap.append(asst_composer.element);

  function render_sessions() {
    const head = el('div', 'wf-sess-head',
      el('strong', '', '助手会话'),
      active_cwd && button('', async () => {
        const room = await api('assistant-rooms', 'POST', { cwd: active_cwd, title: '新助手会话' });
        if (!rooms.some(r => r.id === room.id)) rooms.unshift(room);
        active_room = await api('assistant-rooms/' + encodeURIComponent(room.id));
        render_sessions();
        render_assistant(true);
      }, 'ghost icon-only', 'plus'),
    );
    const list = el('div', 'wf-sess-list');
    if (!active_cwd) {
      list.append(small('先在工作流或项目中选择工作区'));
    } else {
      for (const room of rooms) {
        const is_cur = active_room?.id === room.id;
        const edit_btn = button('', async () => {
          const next = prompt('重命名助手会话', room.title);
          if (!next?.trim()) return;
          const upd = await api('assistant-rooms/' + encodeURIComponent(room.id), 'PUT', { title: next.trim() });
          room.title = upd.title;
          if (is_cur) active_room.title = upd.title;
          render_sessions();
          render_assistant();
        }, 'ghost icon-only', 'edit');
        const del_btn = button('', async () => {
          if (!confirm(`删除助手会话「${room.title}」？（不影响工作流）`)) return;
          await api('assistant-rooms/' + encodeURIComponent(room.id), 'DELETE');
          rooms = rooms.filter(r => r.id !== room.id);
          active_room = rooms[0] ? await api('assistant-rooms/' + encodeURIComponent(rooms[0].id)) : null;
          render_sessions();
          render_assistant(true);
        }, 'ghost danger icon-only', 'trash');
        const row = el('div', 'wf-sess-row' + (is_cur ? ' active' : ''),
          button(room.title, async () => {
            active_room = await api('assistant-rooms/' + encodeURIComponent(room.id));
            render_sessions();
            render_assistant(true);
          }, 'wf-sess-btn'),
          small(_rel_time(room.updated_at)),
          el('div', 'wf-sess-ops', edit_btn, del_btn),
        );
        list.append(row);
      }
    }
    sess_pane.replaceChildren(head, list);
  }

  function render_assistant(scroll_bottom = false) {
    const max_btn = button('', () => {
      asst_max = !asst_max;
      apply_layout();
      render_assistant();
    }, 'ghost icon-only', asst_max ? 'minimize' : 'maximize');
    max_btn.title = asst_max ? '还原助手窗口 (Esc)' : '全屏展开助手窗口';

    const sess_toggle = button('', () => {
      sess_open = !sess_open;
      _save_layout({ sess_open });
      apply_layout();
    }, 'ghost icon-only', 'sidebar');
    sess_toggle.title = '展开/收起助手会话列表';

    const close_btn = button('', () => {
      if (host_mode === 'other') other_open = false;
      else asst_open = false;
      asst_max = false;
      _save_layout({ asst_open });
      apply_layout();
    }, 'ghost icon-only', 'close');
    close_btn.title = '收起工作区助手';

    asst_head.replaceChildren(
      el('div', 'wf-asst-title', el('strong', '', active_room?.title || '工作区助手')),
      flex(max_btn, sess_toggle, close_btn),
    );

    asst_composer_wrap.hidden = !active_cwd || !active_room;
    if (!active_cwd || !active_room) {
      asst_stream.replaceChildren(small('选择项目工作区后，可在这里指挥三家 Harness 同时管理该工作区的多条工作流。'));
      return;
    }

    const near_bottom = asst_stream.scrollHeight - asst_stream.scrollTop - asst_stream.clientHeight < 120;
    const msgs = active_room.messages || [];
    const pending = State.tasks.filter(t => t.room_id === active_room.id && !['done', 'failed', 'cancelled'].includes(t.status));
    const count = render_chat_messages(asst_stream, {
      room_id: active_room.id,
      api_prefix: 'assistant-rooms',
      base_dir: active_room.cwd || active_cwd || '',
      messages: msgs,
      pending_tasks: pending,
      optimistic_tasks: optimistic,
      on_open_task: open_task,
      on_undo: res => {
        if (res?.room) {
          active_room = res.room;
          const idx = rooms.findIndex(r => r.id === active_room.id);
          if (idx >= 0) rooms[idx] = { ...rooms[idx], ...active_room };
        }
        asst_composer.set_draft(res?.restored_prompt || '', res?.restored_attachments || []);
        asst_composer.sync_sessions({ reset_selection: true });
        render_sessions();
        render_assistant(true);
      },
    });
    if (!count) {
      asst_stream.replaceChildren(el('div', 'wf-asst-empty',
        small('试试：“先建一个前后端并行流，如果后端改接口就通知前端重规划”')));
    } else if (scroll_bottom || near_bottom) {
      asst_stream.scrollTop = asst_stream.scrollHeight;
    }

    asst_composer.set_preset(active_wf?.assistant_permission_preset || State.settings.permissions?.default || 'default');
    asst_composer.sync_sessions();
  }

  async function _load_rooms(cwd) {
    const seq = ++load_seq;
    if (!cwd) {
      rooms = [];
      active_room = null;
      render_sessions();
      render_assistant();
      return;
    }
    const list = await api('assistant-rooms?cwd=' + encodeURIComponent(cwd));
    if (seq !== load_seq) return;
    rooms = list;
    const keep = active_room && rooms.find(r => r.id === active_room.id);
    const target_id = keep?.id || rooms[0]?.id;
    active_room = target_id ? await api('assistant-rooms/' + encodeURIComponent(target_id)) : null;
    if (seq !== load_seq) return;
    render_sessions();
    render_assistant(true);
  }

  function set_context({ cwd, workflow } = {}) {
    if (workflow !== undefined) active_wf = workflow;
    if (cwd !== undefined && cwd !== '' && !_same_dir(cwd, active_cwd)) {
      active_cwd = cwd;
      run(() => _load_rooms(active_cwd));
      return;
    }
    if (cwd === '' && !active_cwd) {
      render_sessions();
      render_assistant();
      return;
    }
    asst_composer.set_preset(active_wf?.assistant_permission_preset || State.settings.permissions?.default || 'default');
    asst_composer.sync_sessions();
  }

  function set_host_mode(mode, fallback_cwd = '') {
    host_mode = mode || 'other';
    if (host_mode === 'projects') asst_max = false;
    if (host_mode !== 'projects' && !active_cwd) {
      const next_cwd = fallback_cwd || State.cwd || State.projects?.[0]?.cwd || '';
      if (next_cwd) {
        active_cwd = next_cwd;
        run(() => _load_rooms(active_cwd));
      }
    }
    apply_layout();
  }

  function toggle_open() {
    if (host_mode === 'projects') return;
    if (host_mode === 'other') other_open = !other_open;
    else {
      asst_open = !asst_open;
      _save_layout({ asst_open });
    }
    if (!is_visible()) asst_max = false;
    if (is_visible() && !active_cwd) {
      const next_cwd = State.cwd || State.projects?.[0]?.cwd || '';
      if (next_cwd) {
        active_cwd = next_cwd;
        run(() => _load_rooms(active_cwd));
      }
    }
    apply_layout();
  }

  // 实时 SSE 监听（全局唯一，切标签或开文件均不断开）
  document.addEventListener('hub', ({ detail }) => {
    const { kind, payload } = detail;
    if (kind === 'workflow.assistant.message' && payload?.room_id === active_room?.id) {
      if (!active_room.messages.some(m => m.id === payload.id)) {
        active_room.messages.push(payload);
        render_assistant(true);
      }
    }
    if (kind === 'workflow.assistant.room' && (!payload?.cwd || _same_dir(payload.cwd, active_cwd))) {
      if (payload.deleted) rooms = rooms.filter(r => r.id !== payload.id);
      else {
        const idx = rooms.findIndex(r => r.id === payload.id);
        if (idx >= 0) rooms[idx] = { ...rooms[idx], ...payload };
        else rooms.unshift(payload);
        if (active_room?.id === payload.id) {
          active_room = { ...active_room, ...payload };
          if (Array.isArray(payload.messages)) render_assistant(false);
          else asst_composer.sync_sessions();
        }
      }
      render_sessions();
    }
    if (kind === 'workflow.updated' && payload?.id && payload.id === active_wf?.id) {
      active_wf = payload;
      asst_composer.set_preset(active_wf.assistant_permission_preset || State.settings.permissions?.default || 'default');
    }
    if (kind === 'sessions') {
      asst_composer.sync_sessions();
    }
    if (kind === 'tasks' || kind === 'task.live' || kind === 'snapshot') {
      render_assistant(false);
    }
    if (kind === 'settings') {
      asst_composer.sync_models();
    }
  });

  render_sessions();
  render_assistant();
  apply_layout();

  return {
    set_context,
    set_host_mode,
    toggle_open,
    is_visible,
    is_open: () => (host_mode === 'other' ? other_open : asst_open),
  };
}
