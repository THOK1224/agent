/**
 *******************************************************************************
 * @file  chat_stream.mjs
 * @brief 项目区与工作流助手共享的消息流渲染、实时状态卡片与撤销确认弹窗
 *******************************************************************************
 */
import { State, HARNESSES, api, run, el, icon, note, button, flex, split, stack, small,
  badge, show_modal, drawer } from './common.mjs';
import { render_markdown } from './markdown.mjs';

const STAGE_TEXT = {
  sending: '正在发送…',
  queued: '排队中，等待启动…',
  connected: '已收到请求，正在初始化…',
  thinking: '正在思考…',
  tool: '正在调用工具…',
  generating: '正在生成回复…',
  waiting_approval: '等待你的审批确认…',
  paused: '任务已暂停',
};

let ElapsedTimer = null;

function _rel_time(iso) {
  if (!iso) return '';
  const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + 'm';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h';
  return Math.floor(diff / 86400) + 'd';
}

function _fmt_elapsed(started_at) {
  const sec = Math.max(0, Math.floor((Date.now() - Date.parse(started_at || Date.now())) / 1000));
  if (sec < 60) return sec + 's';
  const m = Math.floor(sec / 60);
  return `${m}m ${sec % 60}s`;
}

function _fmt_bytes(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function _ensure_elapsed_ticker() {
  if (ElapsedTimer || typeof globalThis.setInterval !== 'function') return;
  ElapsedTimer = globalThis.setInterval(() => {
    const nodes = document.querySelectorAll?.('[data-started-at]') || [];
    for (const node of nodes) {
      node.textContent = _fmt_elapsed(node.getAttribute?.('data-started-at') || node.dataset?.startedAt);
    }
  }, 1000);
}

/* ============================================================================
 *
 * 【第 1 层】附件预览与撤销确认弹窗区
 *
 * ==========================================================================*/

function _open_image_preview(att) {
  const img = el('img', { src: att.preview_url, alt: att.name || '图片预览', className: 'chat-lightbox-img' });
  show_modal(att.name || '图片预览', el('div', 'chat-lightbox', img, small(att.path || '')), null, null, { wide: true });
}

function _render_attachments(attachments = []) {
  if (!Array.isArray(attachments) || !attachments.length) return null;
  const items = attachments.map(att => {
    if (att.is_image && att.preview_url) {
      const btn = el('button', { type: 'button', className: 'chat-att-thumb-btn', title: att.name || att.path },
        el('img', { src: att.preview_url, alt: att.name || '图片', className: 'chat-att-thumb' }));
      btn.onclick = () => _open_image_preview(att);
      return btn;
    }
    const chip = el('span', 'chat-att-chip', icon('file'),
      el('span', 'chat-att-name', att.name || att.path || '附件'),
      att.size ? small(_fmt_bytes(att.size)) : null);
    chip.title = att.path || att.name || '';
    return chip;
  });
  return el('div', 'chat-att-row', ...items);
}

async function _confirm_undo_modal({ room_id, api_prefix, msg, on_done }) {
  const preview = await api(`${api_prefix}/${encodeURIComponent(room_id)}/undo-preview?seq=${encodeURIComponent(msg.seq)}`);
  const has_changes = Boolean(preview.git_available && preview.changed_count > 0);
  const restore_chk = el('input', {
    type: 'checkbox',
    checked: Boolean(preview.git_available),
    disabled: !preview.git_available,
  });
  const chk_label = el('label', 'undo-check',
    restore_chk,
    el('span', '', preview.git_available
      ? '还原文件更改'
      : '还原文件更改（非 Git 仓库或无快照，仅回退对话）'));

  const desc = preview.git_available
    ? (has_changes
      ? `将回退 ${preview.removed_messages} 条消息，并检测到 ${preview.changed_count} 个文件在发送后发生变动。`
      : '此撤销操作不会进行任何代码更改。')
    : `将回退 ${preview.removed_messages} 条消息；当前目录未检测到可用 Git 快照，不会改动文件。`;

  const files_detail = has_changes
    ? el('details', 'undo-files',
      el('summary', '', `查看受影响文件 (${preview.changed_count})`),
      el('pre', '', preview.changed_files.slice(0, 60).map(f => `${f.status}  ${f.path}`).join('\n')
        + (preview.changed_files.length > 60 ? `\n… 另有 ${preview.changed_files.length - 60} 个文件` : '')))
    : null;

  show_modal('确认撤销', stack(
    el('p', 'undo-desc', desc),
    files_detail,
    chk_label,
  ), '确认', async () => {
    const res = await api(`${api_prefix}/${encodeURIComponent(room_id)}/undo`, 'POST', {
      seq: msg.seq,
      restore_files: Boolean(preview.git_available && restore_chk.checked),
    });
    drawer.close();
    note(res.files_restored?.restored ? `已撤销并还原 ${res.files_restored.changed_count} 个文件` : '已撤销至该消息之前');
    await on_done?.(res);
  });
}

/* ============================================================================
 *
 * 【第 2 层】消息与实时任务状态卡片渲染区
 *
 * ==========================================================================*/

function _render_user_msg(msg, { room_id, api_prefix, on_undo }) {
  const tag = msg.target ? el('span', 'chat-target-tag', '@', HARNESSES[msg.target] || msg.target) : null;
  const copy_btn = button('', async () => {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(msg.content || '');
      note('已复制消息');
    } else {
      note('当前环境不支持剪贴板写入', true);
    }
  }, 'chat-act-btn', 'copy');
  copy_btn.title = '复制';

  const undo_btn = (room_id && on_undo)
    ? button('', () => _confirm_undo_modal({ room_id, api_prefix, msg, on_done: on_undo }), 'chat-act-btn', 'undo')
    : null;
  if (undo_btn) undo_btn.title = '撤销到此处';

  return el('div', 'chat-msg user',
    el('div', 'chat-user-wrap',
      el('div', 'chat-user-bubble',
        el('div', 'chat-user-meta', tag),
        _render_attachments(msg.attachments),
        el('div', 'chat-user-text', msg.content)),
      el('div', 'chat-user-actions', small(_rel_time(msg.created_at)), copy_btn, undo_btn)));
}

function _render_running_card(task, on_open_task) {
  _ensure_elapsed_ticker();
  const h = task.to_harness || 'codex';
  const live = State.task_live?.get?.(task.id) || {};
  const is_optimistic = Boolean(task._optimistic);
  const started_at = task.created_at || new Date().toISOString();
  const info = [task.model, task.effort, task.fast_mode ? 'Fast' : null].filter(Boolean).join(' · ');

  let stage = live.stage || (is_optimistic ? 'sending' : task.status === 'queued' ? 'queued' : 'thinking');
  if (task.status === 'waiting_approval') stage = 'waiting_approval';
  if (task.status === 'paused') stage = 'paused';
  let stage_label = STAGE_TEXT[stage] || '正在处理…';
  if (stage === 'tool' && live.tool) stage_label = `正在执行工具: ${live.tool}`;
  const steps = Math.max(Number(task.steps) || 0, Number(live.steps) || 0);

  const elapsed = el('span', { className: 'chat-elapsed' }, _fmt_elapsed(started_at));
  elapsed.setAttribute('data-started-at', started_at);

  const approve_btn = task.status === 'waiting_approval'
    ? button('前往审批', () => { location.hash = 'approvals'; }, 'primary chat-inline-btn', 'check')
    : null;
  const detail_btn = (!is_optimistic && on_open_task)
    ? button('活动', () => on_open_task(task.id), 'chat-link-btn')
    : null;
  const stop_btn = (!is_optimistic && !['done', 'failed', 'cancelled'].includes(task.status))
    ? button('停止', () => api('tasks/' + encodeURIComponent(task.id) + '/stop', 'POST', {}), 'ghost danger chat-inline-btn', 'stop')
    : null;

  const badge_key = task.status === 'waiting_approval' ? 'waiting_approval'
    : task.status === 'paused' ? 'paused'
      : task.status === 'queued' ? 'queued' : 'running';

  const preview_box = live.preview && stage === 'generating'
    ? el('div', 'chat-live-preview', live.preview)
    : null;

  return el('div', 'chat-msg assistant pending' + (task.status === 'waiting_approval' ? ' is-approval' : ''),
    el('span', 'avatar chat-avatar ' + h, icon(h)),
    el('div', 'chat-asst-col',
      el('div', 'chat-asst-head',
        el('strong', '', HARNESSES[h] || h),
        info && el('span', 'chat-meta-pill', info),
        badge(badge_key),
        steps > 0 ? el('span', 'chat-meta-pill', `步数 ${steps}`) : null,
        elapsed,
        approve_btn, detail_btn, stop_btn),
      el('div', 'chat-status-card',
        el('div', 'chat-thinking',
          el('span', 'dot-pulse' + (task.status === 'waiting_approval' ? ' warn' : '')),
          el('span', 'chat-stage-text', stage_label)),
        preview_box)));
}

function _render_single_msg(msg, opts) {
  if (msg.role === 'user') return _render_user_msg(msg, opts);
  if (msg.role === 'handoff') {
    return el('div', 'chat-handoff',
      icon('cluster'),
      el('span', '', `${HARNESSES[msg.from_harness] || msg.from_harness} 调用了 ${HARNESSES[msg.target] || msg.target}`),
      small((msg.content || '').slice(0, 72)),
      msg.task_id && opts.on_open_task && button('详情', () => opts.on_open_task(msg.task_id), 'ghost'));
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
    msg.task_id && opts.on_open_task && button('任务详情', () => opts.on_open_task(msg.task_id), 'chat-link-btn'));

  const body = msg.status === 'failed'
    ? el('pre', 'danger', msg.error || msg.content || '执行失败')
    : render_markdown(msg.content || '(无文本回复)', { base_dir: opts.base_dir });

  return el('div', 'chat-msg assistant',
    el('span', 'avatar chat-avatar ' + h, icon(h)),
    el('div', 'chat-asst-col', head, body));
}

/**
 * @brief  渲染统一聊天消息流与运行中状态卡片（项目区与工作流助手共用）
 */
export function render_chat_messages(container, {
  room_id = null,
  api_prefix = 'rooms',
  base_dir = '',
  messages = [],
  pending_tasks = [],
  optimistic_tasks = [],
  on_open_task = null,
  on_undo = null,
} = {}) {
  const opts = { room_id, api_prefix, base_dir, on_open_task, on_undo };
  const nodes = messages.map(m => _render_single_msg(m, opts));
  const seen_ids = new Set();
  for (const t of [...pending_tasks, ...optimistic_tasks]) {
    if (!t || seen_ids.has(t.id)) continue;
    seen_ids.add(t.id);
    nodes.push(_render_running_card(t, on_open_task));
  }
  if (nodes.length) container.replaceChildren(...nodes);
  return nodes.length;
}
