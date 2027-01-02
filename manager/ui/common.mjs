/** 本机 API、DOM 组件和共享会话状态。动态文本只通过文本节点插入。 */
export const HARNESSES = { codex: 'Codex', antigravity: 'Antigravity', dsh: 'DSH' };
export const PRESETS = { fast: '极速 · fast', default: '默认 · default', strict: '严格 · strict' };
export const State = { settings: {}, tasks: [], approvals: [], sessions: [], swarms: [], workflows: [], projects: [], rooms: [], models: {}, cwd: '', active: '', active_room: null, active_workflow: null };
export let view = document.querySelector('#view');
export let actions = document.querySelector('#actions');
export const drawer = document.querySelector('#drawer');

export function set_mount(next_view, next_actions) {
  view = next_view;
  actions = next_actions;
}
let Token;
let NoticeTimer;

export async function api(path, method = 'GET', body) {
  const headers = method === 'GET' ? {} : { 'x-hub-token': Token, 'Content-Type': 'application/json' };
  const response = await fetch('/api/' + path, { method, headers, body: JSON.stringify(body), cache: 'no-store' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求失败 ' + response.status);
  if (path === 'bootstrap') Token = result.token;
  return result;
}

export function note(text, error = false) {
  const box = document.querySelector('#notice');
  (drawer.open ? drawer : document.body).append(box);
  box.className = error ? 'error' : '';
  box.textContent = text;
  box.hidden = false;
  clearTimeout(NoticeTimer);
  NoticeTimer = setTimeout(() => { box.hidden = true; }, error ? 7500 : 3000);
}

export async function run(fn, control) {
  if (control) control.disabled = true;
  try { await fn(); }
  catch (err) { note(err.message, true); }
  finally { if (control) control.disabled = false; }
}

export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (typeof attrs === 'string') node.className = attrs;
  else Object.assign(node, attrs);
  node.append(...children.flat(Infinity).filter(v => v != null && v !== false));
  return node;
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#' + name);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

export const flex = (...nodes) => el('div', 'flex', ...nodes);
export const split = (...nodes) => el('div', 'split', ...nodes);
export const stack = (...nodes) => el('div', 'stack', ...nodes);
export const grid = (...nodes) => el('div', 'grid', ...nodes);
export const small = text => el('small', '', text);
export const card = (...nodes) => el('section', 'card', ...nodes);
export const heading = text => el('h2', '', text);
export const field = (title, node) => el('label', 'field', title, node);
export const input = (placeholder = '', value = '', required = false) => el('input', { placeholder, value: value ?? '', required });
export const area = (placeholder, value = '', rows = 4) => el('textarea', { placeholder, value, required: true, rows });
export const line = (title, hint, ...nodes) => el('div', 'row', el('div', 'grow', title, hint && small(hint)), ...nodes);
export const title_of = t => t?.title || t?.prompt?.slice(0, 60) || '未命名任务';
export const time = date => new Date(date).toLocaleString('zh-CN', { hour12: false });
export const json = value => JSON.stringify(value, null, 2);

export function button(label, fn, style = '', symbol) {
  const btn = el('button', { type: 'button', className: style }, symbol && icon(symbol), label);
  btn.onclick = () => run(fn, btn);
  return btn;
}

export function pick(items, value, label) {
  const node = el('select', {}, Object.entries(items).map(([key, text]) => new Option(text, key)));
  if (value != null) node.value = value;
  if (label) node.setAttribute('aria-label', label);
  return node;
}

export function toggle(label, checked) {
  const control = el('input', { type: 'checkbox', checked: !!checked, role: 'switch' });
  return el('label', 'toggle', control, label);
}

export function empty(title, body, symbol = 'list', action) {
  return el('div', 'empty', el('span', 'empty-icon', icon(symbol)), el('strong', '', title), small(body), action);
}

export function badge(status) {
  const labels = { running: '运行中', queued: '排队中', done: '已完成', paused: '已暂停',
    failed: '失败', cancelled: '已取消', waiting_approval: '待审批',
    replanning: '重规划', waiting_review: '等待确认', skipped: '未触发', idle: '待机' };
  return el('span', 'badge ' + status, labels[status] || status);
}

export function brand(h) {
  return flex(el('span', 'avatar ' + h, icon(h)), el('strong', '', HARNESSES[h] || h));
}

export function show_modal(title, content, submit, save, options = {}) {
  const close = button('', () => drawer.close(), 'ghost', 'close');
  close.setAttribute('aria-label', '关闭');
  const head = el('div', 'drawer-head', heading(title), close);
  const form = el('form', 'drawer-body', head, el('div', 'drawer-content stack', content));
  if (submit) {
    const send = el('button', { type: 'submit', className: 'primary' }, submit);
    form.append(el('div', 'drawer-foot flex', button('取消', () => drawer.close()), send));
    form.onsubmit = event => {
      event.preventDefault();
      if (!send.disabled) run(save, send);
    };
  }
  drawer.classList.toggle('wide', Boolean(options.wide));
  document.body.append(document.querySelector('#notice'));
  drawer.replaceChildren(form);
  if (!drawer.open) drawer.showModal();
  return form;
}

export const show_drawer = show_modal;

export async function ensure_models(force = false) {
  if (!force && State.models && Object.keys(State.models).length) return State.models;
  try {
    State.models = await api('models' + (force ? '?refresh=1' : ''));
  } catch {
    State.models = State.models || {};
  }
  return State.models;
}

/**
 * @brief  工作区目录选择器（已登记项目下拉 + 原生浏览文件夹按钮 + 可编辑路径）
 */
export function workspace_picker(initial = '', { required = true, on_change } = {}) {
  const path_input = input('选择或浏览本机项目目录', initial, required);
  const select = el('select', { className: 'ws-select' });
  select.setAttribute('aria-label', '已登记项目');

  function sync_options(current = path_input.value.trim()) {
    const items = State.projects || [];
    select.replaceChildren(new Option('选择已登记项目…', ''));
    for (const p of items) {
      const opt = new Option(`${p.name} — ${p.cwd}`, p.cwd);
      select.append(opt);
    }
    const match = items.find(p => p.cwd.toLowerCase() === String(current || '').toLowerCase());
    select.value = match ? match.cwd : '';
  }

  sync_options(initial);
  select.onchange = () => {
    if (select.value) {
      path_input.value = select.value;
      on_change?.(select.value);
    }
  };
  path_input.onchange = () => {
    sync_options(path_input.value.trim());
    on_change?.(path_input.value.trim());
  };

  const browse = button('浏览…', async () => {
    const res = await api('fs/pick-folder', 'POST', { initial_dir: path_input.value.trim() });
    if (res?.path) {
      path_input.value = res.path;
      sync_options(res.path);
      on_change?.(res.path);
    }
  }, '', 'folder');

  const node = stack(flex(select, browse), path_input);
  node.classList.add('ws-picker');
  return { node, input: path_input, select, refresh: sync_options, value: () => path_input.value.trim() };
}

/**
 * @brief  联动模型与思考深度下拉选择器（带运行时默认和自定义输入回退）
 */
export function model_effort_picker(target_getter, initial_model = '', initial_effort = '', { compact = false, on_change } = {}) {
  const model_sel = el('select', { className: compact ? 'ctl-select' : '' });
  model_sel.setAttribute('aria-label', '模型');
  const effort_sel = el('select', { className: compact ? 'ctl-select' : '' });
  effort_sel.setAttribute('aria-label', '思考深度');
  const custom_model = input('输入自定义模型 ID', '', false);
  const custom_effort = input('输入自定义深度', '', false);
  custom_model.hidden = true;
  custom_effort.hidden = true;

  function _list_for(h) {
    return State.models?.[h]?.models || [];
  }

  function _sync_effort(h, model_id, want_effort) {
    const list = _list_for(h);
    const meta = list.find(m => m.id === model_id);
    const efforts = meta?.efforts?.length ? meta.efforts : ['low', 'medium', 'high', 'xhigh', 'max'];
    const def_eff = want_effort ?? '';
    effort_sel.replaceChildren(new Option('默认深度', ''));
    for (const e of efforts) effort_sel.append(new Option(e, e));
    effort_sel.append(new Option('自定义…', '__custom__'));
    if (def_eff && !efforts.includes(def_eff)) {
      effort_sel.value = '__custom__';
      custom_effort.value = def_eff;
      custom_effort.hidden = false;
    } else {
      effort_sel.value = def_eff;
      custom_effort.hidden = true;
    }
  }

  function sync(want_model = model_sel.value, want_effort = effort_sel.value) {
    const h = typeof target_getter === 'function' ? target_getter() : target_getter;
    const list = _list_for(h);
    const def = State.settings.defaults?.[h] || {};
    const def_label = def.model ? `默认 (${def.model})` : '运行时默认';
    model_sel.replaceChildren(new Option(def_label, ''));
    for (const m of list) model_sel.append(new Option(m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id, m.id));
    model_sel.append(new Option('自定义…', '__custom__'));

    if (want_model && want_model !== '__custom__' && !list.some(m => m.id === want_model)) {
      model_sel.value = '__custom__';
      custom_model.value = want_model;
      custom_model.hidden = false;
    } else {
      model_sel.value = want_model === '__custom__' ? '__custom__' : (want_model || '');
      custom_model.hidden = model_sel.value !== '__custom__';
    }
    const active_model = model_sel.value === '__custom__' ? custom_model.value.trim() : model_sel.value;
    _sync_effort(h, active_model || def.model, want_effort === '__custom__' ? custom_effort.value.trim() : want_effort);
    on_change?.();
  }

  model_sel.onchange = () => {
    const h = typeof target_getter === 'function' ? target_getter() : target_getter;
    custom_model.hidden = model_sel.value !== '__custom__';
    const active_model = model_sel.value === '__custom__' ? custom_model.value.trim() : model_sel.value;
    const meta = _list_for(h).find(m => m.id === active_model);
    _sync_effort(h, active_model, meta?.defaultEffort || '');
    on_change?.();
  };
  effort_sel.onchange = () => {
    custom_effort.hidden = effort_sel.value !== '__custom__';
    on_change?.();
  };

  sync(initial_model || '', initial_effort || '');

  return {
    model_node: el('div', 'picker-wrap', model_sel, custom_model),
    effort_node: el('div', 'picker-wrap', effort_sel, custom_effort),
    model_sel,
    effort_sel,
    sync,
    model: () => (model_sel.value === '__custom__' ? custom_model.value.trim() : model_sel.value) || undefined,
    effort: () => (effort_sel.value === '__custom__' ? custom_effort.value.trim() : effort_sel.value) || undefined,
  };
}

export function refresh(kind, payload) {
  document.dispatchEvent(new CustomEvent('hub', { detail: { kind, payload } }));
}
