/**
 *******************************************************************************
 * @file  chat_composer.mjs
 * @brief 项目区与工作流助手完全统一的输入盒（自适应高度、附件粘贴/拖拽、可滚动会话管理）
 *******************************************************************************
 */
import { State, HARNESSES, PRESETS, api, run, el, icon, note, button, flex, stack, small,
  field, input, pick, toggle, show_modal, model_effort_picker, drawer } from './common.mjs';

const MAX_INPUT_HEIGHT = 220;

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

function _fmt_bytes(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function _read_file_base64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function _auto_grow(textarea) {
  if (!textarea?.style) return;
  textarea.style.height = 'auto';
  const h = Number(textarea.scrollHeight) || 0;
  if (h > 0) textarea.style.height = Math.min(MAX_INPUT_HEIGHT, Math.max(44, h)) + 'px';
}

function _session_display_title(s) {
  const title = String(s?.title || '').trim();
  if (title) return title;
  return `${HARNESSES[s?.harness] || s?.harness || '会话'} · ${String(s?.external_id || '').slice(0, 8)}`;
}

/* ============================================================================
 *
 * 【第 1 层】会话重命名与删除弹窗区
 *
 * ==========================================================================*/

function _rename_session_modal(session, on_done) {
  const name_in = input('输入新的会话名称', _session_display_title(session), true);
  show_modal('重命名挂载会话', field('会话名称', name_in), '保存', async () => {
    const next_title = name_in.value.trim();
    if (!next_title) throw new Error('会话名称不能为空');
    const updated = await api('sessions/' + encodeURIComponent(session.id), 'PUT', { title: next_title });
    const idx = State.sessions.findIndex(x => x.id === session.id);
    if (idx >= 0) State.sessions[idx] = { ...State.sessions[idx], title: updated.title };
    drawer.close();
    note('会话已重命名');
    on_done?.(updated);
  });
}

function _delete_session_modal(session, on_done) {
  const del_native = el('input', { type: 'checkbox', checked: true });
  const label = el('label', 'undo-check', del_native, el('span', '', '同时删除原生 Harness 会话'));
  show_modal('删除挂载会话', stack(
    el('p', 'undo-desc', `确认删除挂载会话「${_session_display_title(session)}」？将同步解除当前群聊中的会话绑定。`),
    label,
  ), '确认删除', async () => {
    const res = await api('sessions/' + encodeURIComponent(session.id), 'DELETE', { delete_native: del_native.checked });
    State.sessions = State.sessions.filter(x => x.id !== session.id);
    drawer.close();
    if (del_native.checked && res.native_error) {
      note(`已移除挂载记录（原生删除提示：${res.native_error}）`, true);
    } else {
      note(res.native_deleted ? '已删除挂载记录及原生会话' : '已删除挂载记录');
    }
    on_done?.(res);
  });
}

/* ============================================================================
 *
 * 【第 2 层】统一输入盒工厂区
 *
 * ==========================================================================*/

/**
 * @brief  创建统一的圆角多模态输入盒（项目区与工作流助手共用）
 */
export function create_chat_composer({
  get_room,
  api_prefix = 'rooms',
  default_target = 'codex',
  on_send,
  on_preset_change,
  on_ensure_room,
  placeholder = '输入指令，@codex / @antigravity / @dsh 可快速切换对象（Enter 发送，Shift+Enter 换行）',
} = {}) {
  let attachments = [];
  let selected_session_id = '';
  let menu_open = false;
  let attach_menu_open = false;
  let user_picked_session = false;
  let last_room_id = null;
  let last_harness = default_target;

  const target_sel = pick(HARNESSES, default_target, '目标运行时');
  target_sel.className = 'ctl-select strong';
  const ctx_sel = pick({ smart: '智能增量', recent: '近期全部', none: '不携带' }, 'smart', '上下文模式');
  ctx_sel.className = 'ctl-select';
  const preset_sel = pick(PRESETS, State.settings.permissions?.default || 'default', '权限档位');
  preset_sel.className = 'ctl-select';
  const fast_tog = toggle('Fast', State.settings.defaults?.codex?.fast_mode);
  const edits_tog = toggle('允许写入', false);
  const me = model_effort_picker(() => target_sel.value, '', '', { compact: true });

  /* --- 自定义可滚轮滚动的挂载会话下拉组件 --- */
  const sess_wrap = el('div', 'sess-dd-wrap');
  const sess_label = el('span', 'sess-dd-label', '新建独立会话');
  const sess_trigger = el('button', { type: 'button', className: 'ctl-select sess-dd-trigger' }, sess_label, icon('chevron-down'));
  sess_trigger.setAttribute('aria-label', '目标底层会话');
  const sess_menu = el('div', 'sess-dd-menu');
  sess_menu.hidden = true;
  sess_wrap.append(sess_trigger, sess_menu);

  function _current_sessions() {
    const room = get_room?.();
    const h = target_sel.value;
    if (!room?.cwd) return [];
    const by_ext = new Map();
    for (const s of State.sessions || []) {
      if (s.harness !== h || !_same_dir(s.cwd, room.cwd)) continue;
      if (!by_ext.has(s.external_id)) by_ext.set(s.external_id, s);
    }
    const bound = room.harness_sessions?.[h];
    if (bound && !by_ext.has(bound)) {
      by_ext.set(bound, { id: null, harness: h, external_id: bound, title: `本群绑定 · ${bound.slice(0, 8)}`, updated_at: room.updated_at });
    }
    return [...by_ext.values()].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  }

  function _resolve_default_session(room, h, rows) {
    if (!room) return '';
    // 1. 优先沿用该房间已记录的绑定会话
    const bound = room.harness_sessions?.[h];
    if (bound && (!rows.length || rows.some(r => r.external_id === bound))) return bound;
    // 2. 从当前房间消息记录倒序查找该 Harness 最近使用的会话
    const msgs = room.messages || [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (m?.harness === h && m?.external_session_id && rows.some(r => r.external_id === m.external_session_id)) {
        return m.external_session_id;
      }
    }
    // 3. 按工作区回退：有历史交流记录则选最后一次会话，从未发过消息则保持新建独立会话
    return rows.length ? rows[0].external_id : '';
  }

  function _persist_session_binding(sid) {
    const room = get_room?.();
    const h = target_sel.value;
    if (!room?.id || !sid) return;
    room.harness_sessions = { ...(room.harness_sessions || {}), [h]: sid };
    api(`${api_prefix}/${encodeURIComponent(room.id)}`, 'PUT', {
      harness_sessions: { [h]: sid },
    }).catch(() => { /* 持久化失败不阻塞当前选择 */ });
  }

  function _render_session_menu() {
    const rows = _current_sessions();
    const current_hit = selected_session_id ? rows.find(r => r.external_id === selected_session_id) : null;
    sess_label.textContent = current_hit ? _session_display_title(current_hit) : '新建独立会话';
    sess_trigger.title = sess_label.textContent;

    const items = [];
    const new_item = el('button', {
      type: 'button',
      className: 'sess-dd-new' + (!selected_session_id ? ' active' : ''),
      onclick: () => {
        selected_session_id = '';
        user_picked_session = true;
        menu_open = false;
        sess_menu.hidden = true;
        _render_session_menu();
      },
    }, icon('plus'), el('span', '', '新建独立会话'));
    items.push(new_item);

    for (const s of rows) {
      const is_cur = selected_session_id === s.external_id;
      const pick_btn = el('button', {
        type: 'button',
        className: 'sess-dd-item-btn',
        onclick: () => {
          selected_session_id = s.external_id;
          user_picked_session = true;
          menu_open = false;
          sess_menu.hidden = true;
          _persist_session_binding(s.external_id);
          _render_session_menu();
        },
      }, el('span', 'sess-dd-item-title', _session_display_title(s)), el('span', 'sess-dd-item-time', _rel_time(s.updated_at)));
      pick_btn.title = _session_display_title(s);

      const ops = s.id ? el('div', 'sess-dd-ops',
        button('', ev => {
          ev?.stopPropagation?.();
          menu_open = false;
          sess_menu.hidden = true;
          _rename_session_modal(s, () => _render_session_menu());
        }, 'ghost icon-only', 'edit'),
        button('', ev => {
          ev?.stopPropagation?.();
          menu_open = false;
          sess_menu.hidden = true;
          _delete_session_modal(s, () => {
            if (selected_session_id === s.external_id) selected_session_id = '';
            _render_session_menu();
          });
        }, 'ghost danger icon-only', 'trash'),
      ) : null;
      if (ops) {
        ops.childNodes[0].title = '重命名会话';
        ops.childNodes[1].title = '删除会话';
      }
      items.push(el('div', 'sess-dd-row' + (is_cur ? ' active' : ''), pick_btn, ops));
    }
    if (!rows.length) items.push(el('div', 'sess-dd-empty', small('当前工作区暂无历史会话')));
    sess_menu.replaceChildren(...items);
  }

  function sync_sessions({ reset_selection = false } = {}) {
    const room = get_room?.();
    const h = target_sel.value;
    const room_id = room?.id || null;
    const context_changed = room_id !== last_room_id || h !== last_harness;
    last_room_id = room_id;
    last_harness = h;
    const rows = _current_sessions();
    if (reset_selection || context_changed || !user_picked_session) {
      user_picked_session = false;
      selected_session_id = _resolve_default_session(room, h, rows);
    } else if (selected_session_id && !rows.some(s => s.external_id === selected_session_id)) {
      selected_session_id = _resolve_default_session(room, h, rows);
    }
    fast_tog.hidden = h !== 'codex';
    _render_session_menu();
  }

  function _position_floating(menu, anchor, want_w = 340) {
    if (!anchor?.getBoundingClientRect || !menu?.style) return;
    const rect = anchor.getBoundingClientRect();
    const vw = Number(globalThis.innerWidth) || 1280;
    const vh = Number(globalThis.innerHeight) || 800;
    const w = Math.min(want_w, Math.max(240, vw - 24));
    const left = Math.max(12, Math.min(rect.left, vw - w - 12));
    const bottom = Math.max(12, vh - rect.top + 6);
    menu.style.position = 'fixed';
    menu.style.left = Math.round(left) + 'px';
    menu.style.bottom = Math.round(bottom) + 'px';
    menu.style.width = Math.round(w) + 'px';
    menu.style.maxWidth = 'calc(100vw - 24px)';
    menu.style.maxHeight = Math.max(140, Math.min(260, Math.round(rect.top - 18))) + 'px';
  }

  sess_trigger.onclick = ev => {
    ev?.stopPropagation?.();
    attach_menu_open = false;
    attach_menu.hidden = true;
    menu_open = !menu_open;
    sess_menu.hidden = !menu_open;
    if (menu_open) {
      _render_session_menu();
      _position_floating(sess_menu, sess_trigger, 340);
    }
  };

  /* --- 附件预览栏与上传 --- */
  const att_bar = el('div', 'composer-att-bar');
  att_bar.hidden = true;

  function _render_attachments() {
    att_bar.hidden = !attachments.length;
    if (!attachments.length) { att_bar.replaceChildren(); return; }
    att_bar.replaceChildren(...attachments.map(att => {
      const rm = button('', () => {
        attachments = attachments.filter(x => x.id !== att.id);
        _render_attachments();
      }, 'composer-att-rm', 'close');
      rm.title = '移除附件';
      if (att.is_image && att.preview_url) {
        return el('div', 'composer-att-item is-img',
          el('img', { src: att.preview_url, alt: att.name || '图片' }),
          rm);
      }
      return el('div', 'composer-att-item',
        icon('file'),
        el('span', 'composer-att-name', att.name || '附件'),
        att.size ? small(_fmt_bytes(att.size)) : null,
        rm);
    }));
  }

  async function _upload_files(file_list) {
    const files = [...(file_list || [])];
    if (!files.length) return;
    let room = get_room?.();
    if (!room && on_ensure_room) room = await on_ensure_room();
    if (!room?.id) return note('请先选择或创建会话', true);
    for (const file of files) {
      const data_base64 = await _read_file_base64(file);
      const saved = await api(`${api_prefix}/${encodeURIComponent(room.id)}/attachments`, 'POST', {
        name: file.name || 'image.png',
        mime: file.type || 'application/octet-stream',
        data_base64,
      });
      attachments.push(saved);
    }
    _render_attachments();
    note(`已添加 ${files.length} 个附件`);
  }

  const file_input = el('input', { type: 'file', multiple: true, hidden: true });
  file_input.onchange = () => run(async () => {
    await _upload_files(file_input.files);
    file_input.value = '';
  });

  const attach_wrap = el('div', 'composer-plus-wrap');
  const attach_btn = button('', ev => {
    ev?.stopPropagation?.();
    menu_open = false;
    sess_menu.hidden = true;
    attach_menu_open = !attach_menu_open;
    attach_menu.hidden = !attach_menu_open;
    if (attach_menu_open) _position_floating(attach_menu, attach_btn, 240);
  }, 'composer-plus-btn', 'plus');
  attach_btn.title = '添加文件或图片';
  const attach_menu = el('div', 'sess-dd-menu attach-menu');
  attach_menu.hidden = true;
  attach_menu.append(
    el('button', {
      type: 'button',
      className: 'sess-dd-new',
      onclick: () => run(async () => {
        attach_menu_open = false;
        attach_menu.hidden = true;
        const room = get_room?.();
        const res = await api('fs/pick-files', 'POST', { initial_dir: room?.cwd || '' });
        if (res?.files?.length) {
          attachments.push(...res.files);
          _render_attachments();
          note(`已引用 ${res.files.length} 个本机文件`);
        }
      }),
    }, icon('folder'), el('span', '', '选择本机文件（保留原路径）')),
    el('button', {
      type: 'button',
      className: 'sess-dd-new',
      onclick: () => {
        attach_menu_open = false;
        attach_menu.hidden = true;
        file_input.click();
      },
    }, icon('paperclip'), el('span', '', '上传图片或文件')),
  );
  attach_wrap.append(attach_btn, attach_menu, file_input);

  /* --- 自适应高度输入框、粘贴图片与拖拽文件 --- */
  const textarea = el('textarea', { className: 'chat-input', rows: 2, placeholder });
  const send_btn = el('button', { type: 'button', className: 'chat-send', title: '发送' }, icon('send'));

  textarea.addEventListener('input', () => {
    const m = /^@(codex|antigravity|dsh|反重力)\s+/i.exec(textarea.value);
    if (m) {
      const mapped = m[1] === '反重力' ? 'antigravity' : m[1].toLowerCase();
      if (target_sel.value !== mapped) {
        target_sel.value = mapped;
        me.sync('', '');
        sync_sessions({ reset_selection: true });
      }
      textarea.value = textarea.value.slice(m[0].length);
    }
    _auto_grow(textarea);
  });

  textarea.addEventListener('paste', ev => {
    const items = [...(ev.clipboardData?.items || [])];
    const files = items.filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
    if (files.length) {
      ev.preventDefault();
      run(() => _upload_files(files));
    }
  });

  async function _submit() {
    const text = textarea.value.trim();
    if (!text && !attachments.length) return;
    const sent_attachments = attachments.slice();
    const payload = {
      target: target_sel.value,
      prompt: text || '请查看附件内容并协助处理。',
      content: text || '请查看附件内容并协助处理。',
      external_session_id: selected_session_id,
      model: me.model(),
      effort: me.effort(),
      fast_mode: target_sel.value === 'codex' ? fast_tog.firstChild.checked : undefined,
      allow_edits: edits_tog.firstChild.checked,
      permission_preset: preset_sel.value,
      context_mode: ctx_sel.value,
      attachments: sent_attachments,
    };
    const prev_text = textarea.value;
    textarea.value = '';
    attachments = [];
    _render_attachments();
    _auto_grow(textarea);
    try {
      await on_send?.(payload);
      // 发送完成后重新跟随最新会话，保证下一轮自动延续当前对话
      user_picked_session = false;
      sync_sessions();
    } catch (err) {
      textarea.value = prev_text;
      attachments = sent_attachments;
      _render_attachments();
      _auto_grow(textarea);
      throw err;
    }
  }

  send_btn.onclick = () => run(_submit, send_btn);
  textarea.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      run(_submit, send_btn);
    }
  });

  target_sel.onchange = () => {
    me.sync('', '');
    sync_sessions({ reset_selection: true });
  };
  preset_sel.onchange = () => on_preset_change?.(preset_sel.value);

  const element = el('div', 'chat-composer',
    att_bar,
    el('div', 'chat-ctl-top', flex(target_sel, sess_wrap, ctx_sel)),
    textarea,
    el('div', 'chat-ctl-bot',
      flex(attach_wrap, me.model_node, me.effort_node, fast_tog, preset_sel, edits_tog),
      send_btn),
  );

  // 拖放文件高亮与上传
  let drag_depth = 0;
  element.addEventListener('dragenter', ev => {
    if (ev.dataTransfer?.types?.includes?.('Files')) {
      ev.preventDefault();
      drag_depth += 1;
      element.classList.add('drag-over');
    }
  });
  element.addEventListener('dragover', ev => {
    if (ev.dataTransfer?.types?.includes?.('Files')) {
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    }
  });
  element.addEventListener('dragleave', () => {
    drag_depth = Math.max(0, drag_depth - 1);
    if (!drag_depth) element.classList.remove('drag-over');
  });
  element.addEventListener('drop', ev => {
    drag_depth = 0;
    element.classList.remove('drag-over');
    const files = [...(ev.dataTransfer?.files || [])];
    if (files.length) {
      ev.preventDefault();
      run(() => _upload_files(files));
    }
  });

  function _on_outside_click(ev) {
    if (menu_open && !sess_wrap.contains?.(ev.target)) {
      menu_open = false;
      sess_menu.hidden = true;
    }
    if (attach_menu_open && !attach_wrap.contains?.(ev.target)) {
      attach_menu_open = false;
      attach_menu.hidden = true;
    }
  }
  document.addEventListener('pointerdown', _on_outside_click);

  function destroy() {
    document.removeEventListener('pointerdown', _on_outside_click);
  }

  function set_draft(text = '', next_attachments = []) {
    textarea.value = text;
    attachments = Array.isArray(next_attachments) ? next_attachments.slice() : [];
    _render_attachments();
    _auto_grow(textarea);
    textarea.focus?.();
  }

  function set_preset(preset) {
    if (preset) preset_sel.value = preset;
  }

  function sync_models() {
    me.sync();
  }

  sync_sessions({ reset_selection: true });

  return {
    element,
    textarea,
    sync_sessions,
    sync_models,
    set_draft,
    set_preset,
    destroy,
  };
}
