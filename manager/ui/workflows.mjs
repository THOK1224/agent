/**
 *******************************************************************************
 * @file  workflows.mjs
 * @brief 工作流可视化画布、双击节点配置、缓存区管理与最右侧多会话助手群聊
 *******************************************************************************
 */
import { State, HARNESSES, PRESETS, api, run, el, icon, note, button, flex, split, stack, grid, small,
  heading, field, input, area, pick, toggle, badge, show_modal, model_effort_picker, ensure_models,
  drawer, workspace_picker, time, json, view } from './common.mjs';
import { render_markdown } from './markdown.mjs';

const LAYOUT_KEY = 'hub-wf-layout';
const NODE_W = 228;
const NODE_H = 104;
const SVG_NS = 'http://www.w3.org/2000/svg';
const NODE_TYPES = { start: '开始节点', agent: 'Agent 执行节点', review: '人工确认卡点', output: '汇总输出' };
const PRIO_OPTIONS = { high: '高（优先处理）', normal: '常规', low: '低' };
const PERM_OPTIONS = { inherit: '继承工作流助手权限', default: '默认 · default', strict: '严格 · strict', fast: '极速 · fast' };
const ROUTE_OPTIONS = { all: '全部并行触发', agent: '由 Agent 自主决定下游' };

function _load_layout() {
  try { return JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}'); }
  catch { return {}; }
}

function _save_layout(patch) {
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ ..._load_layout(), ...patch })); }
  catch { /* 忽略存储异常 */ }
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

function _svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function _fmt_bytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function _auto_layout_nodes(wf) {
  const indeg = new Map();
  const adj = new Map();
  for (const n of wf.nodes) { indeg.set(n.id, 0); adj.set(n.id, []); }
  for (const e of wf.edges.filter(x => x.kind === 'flow')) {
    if (!adj.has(e.from) || !indeg.has(e.to)) continue;
    adj.get(e.from).push(e.to);
    indeg.set(e.to, indeg.get(e.to) + 1);
  }
  const depth = new Map();
  const queue = wf.nodes.filter(n => n.type === 'start' || indeg.get(n.id) === 0).map(n => n.id);
  for (const id of queue) depth.set(id, 0);
  for (let i = 0; i < queue.length && i < 200; i++) {
    const cur = queue[i];
    const d = depth.get(cur) || 0;
    for (const next of adj.get(cur) || []) {
      if (!depth.has(next) || (depth.get(next) < d + 1 && d + 1 < wf.nodes.length)) {
        depth.set(next, d + 1);
        queue.push(next);
      }
    }
  }
  const cols = new Map();
  for (const n of wf.nodes) {
    const col = depth.get(n.id) ?? 0;
    if (!cols.has(col)) cols.set(col, []);
    cols.get(col).push(n);
  }
  for (const [col, list] of cols) {
    const start_y = Math.max(60, 240 - Math.floor(((list.length - 1) * 148) / 2));
    list.forEach((n, idx) => {
      n.x = 60 + col * 290;
      n.y = start_y + idx * 148;
    });
  }
}

/* ============================================================================
 *
 * 【第 1 层】弹窗：新建工作流、节点详细配置与缓存区管理
 *
 * ==========================================================================*/

async function _create_wf_modal(default_cwd, on_created) {
  const templates = await api('workflows/templates');
  const name = input('例如：功能开发流', '', false);
  const ws = workspace_picker(default_cwd || State.cwd || State.projects?.[0]?.cwd || '', { required: true });
  const tpl_items = Object.fromEntries(templates.map(t => [t.id, `${t.name}`]));
  const tpl = pick(tpl_items, templates[0]?.id);
  const desc = small(templates[0]?.description || '');
  tpl.onchange = () => {
    const hit = templates.find(t => t.id === tpl.value);
    desc.textContent = hit?.description || '';
  };
  show_modal('新建工作流', stack(
    field('所属项目目录', ws.node),
    field('工作流名称', name),
    field('选择模板', tpl),
    desc,
  ), '创建工作流', async () => {
    const cwd = ws.value();
    if (!cwd) throw new Error('请选择项目工作区目录');
    const wf = await api('workflows', 'POST', { cwd, name: name.value.trim() || undefined, template: tpl.value });
    drawer.close();
    note('工作流已创建');
    await on_created?.(wf);
  });
}

async function _cache_modal(focus_run_id = null, focus_node_id = null) {
  const data = await api('cache');
  const tabs = flex();
  const body = stack();
  let tab = 'workflow_runs';

  async function _preview(kind, id, node_id = null) {
    const detail = await api(`cache/${kind}/${encodeURIComponent(id)}` + (node_id ? `?node_id=${encodeURIComponent(node_id)}` : ''));
    if (kind === 'mcp_tasks') {
      body.replaceChildren(
        split(button('返回列表', draw, 'ghost', 'back'), small(_fmt_bytes(detail.size_bytes))),
        heading(detail.meta?.title || id),
        small(`${HARNESSES[detail.meta?.from_harness] || '外部'} → ${HARNESSES[detail.meta?.to_harness] || ''} · ${detail.meta?.status || ''}`),
        detail.output ? render_markdown(detail.output) : small('无文本输出'),
        el('details', '', el('summary', '', `事件日志 (${detail.events?.length || 0})`), el('pre', '', json(detail.events || []))),
      );
      return;
    }
    const entries = Object.entries(detail.nodes || {});
    body.replaceChildren(...[
      split(button('返回列表', draw, 'ghost', 'back'), small(`${detail.run?.workflow_name || ''} · ${_fmt_bytes(detail.size_bytes)}`)),
      ...(entries.length ? entries.map(([nid, info]) => el('div', 'card wf-cache-node',
        split(el('strong', '', `${info.meta?.title || nid} (${nid})`), badge(info.meta?.status || 'done')),
        info.output ? render_markdown(info.output) : small('无产出'),
        el('details', '', el('summary', '', `运行事件 (${info.events?.length || 0})`), el('pre', '', json(info.events || []))),
      )) : [small('该运行尚无节点输出')]),
      detail.comms?.length ? el('div', 'card', heading('节点间通信记录'), el('pre', '', json(detail.comms))) : null,
    ].filter(Boolean));
  }

  function draw() {
    tabs.replaceChildren(
      button(`工作流运行 (${data.workflow_runs.length})`, () => { tab = 'workflow_runs'; draw(); }, tab === 'workflow_runs' ? 'primary' : 'ghost'),
      button(`跨端 MCP 任务 (${data.mcp_tasks.length})`, () => { tab = 'mcp_tasks'; draw(); }, tab === 'mcp_tasks' ? 'primary' : 'ghost'),
      el('span', 'pill', `上限 ${data.max_items} 条 · ${_fmt_bytes(data.total_bytes)}`),
    );
    const list = data[tab] || [];
    if (!list.length) {
      body.replaceChildren(small('当前缓存区为空。'));
      return;
    }
    body.replaceChildren(...list.map(item => el('div', 'card wf-cache-row',
      split(
        el('div', 'grow',
          el('strong', '', tab === 'workflow_runs' ? `${item.workflow_name} · ${item.id}` : item.title),
          small(`${item.cwd} · ${_fmt_bytes(item.size_bytes)} · ${time(item.updated_at || item.created_at)}`)),
        flex(
          badge(item.status || 'done'),
          button('查看', () => _preview(tab, item.id), 'ghost'),
          button('删除', async () => {
            if (!confirm('删除此条缓存记录？')) return;
            await api(`cache/${tab}/${encodeURIComponent(item.id)}`, 'DELETE');
            data[tab] = data[tab].filter(x => x.id !== item.id);
            draw();
          }, 'ghost danger'),
        ),
      ),
    )));
  }

  const clear_btn = button('清空全部缓存', async () => {
    if (!confirm('清空全部工作流与跨端 MCP 缓存？此操作不可撤销。')) return;
    await api('cache', 'DELETE');
    data.workflow_runs = [];
    data.mcp_tasks = [];
    data.total_bytes = 0;
    note('缓存区已清空');
    draw();
  }, 'danger');

  show_modal('临时会话缓存区 (.agent-hub/cache/)', stack(split(tabs, clear_btn), body), null, null, { wide: true });
  if (focus_run_id) {
    try { await _preview('workflow_runs', focus_run_id, focus_node_id); }
    catch { draw(); }
  } else {
    draw();
  }
}

async function _node_config_modal(wf, node, active_run, ctx) {
  await ensure_models();
  const title_in = input('节点名称', node.title, true);
  const harness_sel = pick(HARNESSES, node.harness);
  const type_sel = pick(NODE_TYPES, node.type);
  const me = model_effort_picker(() => harness_sel.value, node.model, node.effort);
  const fast_tg = toggle('Codex Fast 模式', node.fast_mode);
  const iso_tg = toggle('自动隔离 Git Worktree', node.isolate);
  const edits_tg = toggle('允许写入文件', node.allow_edits);
  const send_tg = toggle('允许向其他节点发送通信消息', node.allow_send_msg !== false);
  const intr_tg = toggle('允许被其他节点/助手通信打断并重新规划', node.allow_interrupt !== false);
  const prio_sel = pick(PRIO_OPTIONS, node.priority || 'normal');
  const max_rev = el('input', { type: 'number', min: 0, max: 10, value: node.max_revisions ?? 3 });
  const route_sel = pick(ROUTE_OPTIONS, node.route_mode || 'all');
  const perm_sel = pick({
    ...PERM_OPTIONS,
    inherit: `继承工作流助手权限 (${wf.assistant_permission_preset || 'default'})`,
  }, node.permission_mode || 'inherit');
  const prompt_in = area('描述该节点的任务指令。支持 {{节点名}} 引用上游产出，留空占位符则自动拼接上游与收件箱消息。', node.prompt || '', 4);
  prompt_in.required = false;

  const fast_row = flex(fast_tg, iso_tg);
  function sync_harness_ui() {
    me.sync(node.model && harness_sel.value === node.harness ? node.model : '', node.effort && harness_sel.value === node.harness ? node.effort : '');
    fast_tg.hidden = harness_sel.value !== 'codex';
  }
  harness_sel.onchange = sync_harness_ui;
  fast_tg.hidden = harness_sel.value !== 'codex';

  const edges_box = el('div', 'wf-edge-chips');
  function draw_edges() {
    const out = wf.edges.filter(e => e.from === node.id && e.kind === 'flow');
    const inc = wf.edges.filter(e => e.to === node.id && e.kind === 'flow');
    edges_box.replaceChildren(...[
      ...out.map(e => {
        const dst = wf.nodes.find(n => n.id === e.to);
        return el('span', 'wf-chip', `→ ${dst?.title || e.to}`,
          button('×', () => {
            wf.edges = wf.edges.filter(x => x.id !== e.id);
            draw_edges();
            ctx.render_canvas();
          }, 'wf-chip-x'));
      }),
      ...inc.map(e => {
        const src = wf.nodes.find(n => n.id === e.from);
        return el('span', 'wf-chip in', `← ${src?.title || e.from}`,
          button('×', () => {
            wf.edges = wf.edges.filter(x => x.id !== e.id);
            draw_edges();
            ctx.render_canvas();
          }, 'wf-chip-x'));
      }),
      (!out.length && !inc.length) ? small('暂无连线，可在画布上左键选中节点后 Ctrl+点击其他节点相连') : null,
    ].filter(Boolean));
  }
  draw_edges();

  const header_ops = flex(
    active_run && button('查看本次缓存', () => _cache_modal(active_run.id, node.id), 'ghost'),
    button('删除节点', async () => {
      if (!confirm(`删除节点「${node.title}」及其相关连线？`)) return;
      wf.nodes = wf.nodes.filter(n => n.id !== node.id);
      wf.edges = wf.edges.filter(e => e.from !== node.id && e.to !== node.id);
      await ctx.save_wf();
      drawer.close();
      note('节点已删除');
    }, 'ghost danger', 'trash'),
  );

  const sec1 = el('div', 'wf-sec',
    heading('运行时与模型'),
    grid(field('执行 Harness', harness_sel), field('节点类型', type_sel)),
    grid(field('模型', me.model_node), field('思考深度', me.effort_node)),
    fast_row,
  );
  const sec2 = el('div', 'wf-sec',
    heading('节点指令与角色'),
    field('任务指令 (Prompt)', prompt_in),
  );
  const sec3 = el('div', 'wf-sec wf-sec-soft',
    split(heading('流转与动态路由'), route_sel),
    small('全部并行触发：完成后激活所有出边；由 Agent 自主决定下游：调用 workflow_route 选择 1 个或多个下游。'),
    edges_box,
  );
  const sec4 = el('div', 'wf-sec wf-sec-soft',
    heading('节点间通信、打断与优先级'),
    send_tg,
    intr_tg,
    grid(field('节点优先级', prio_sel), field('最大修订次数（防死循环）', max_rev)),
  );
  const sec5 = el('div', 'wf-sec',
    heading('权限与会话缓存'),
    grid(field('权限档位', perm_sel), edits_tg),
    el('div', 'wf-cache-hint', icon('folder'), small('每次运行开启隔离新会话（不写入原生 Harness 列表），过程与产出存入 .agent-hub/cache/ 供助手审查与手动清理。')),
  );

  const trial_btn = node.type === 'agent' ? button('单独试跑此节点', async () => {
    Object.assign(node, _collect());
    await ctx.save_wf();
    await ctx.start_run({ single_node_id: node.id });
    drawer.close();
  }, '') : null;

  const from_here_btn = button('从此节点向下运行', async () => {
    Object.assign(node, _collect());
    await ctx.save_wf();
    await ctx.start_run({ start_node_id: node.id });
    drawer.close();
  }, '');

  function _collect() {
    return {
      title: title_in.value.trim() || node.title,
      type: type_sel.value,
      harness: harness_sel.value,
      model: me.model() || '',
      effort: me.effort() || '',
      fast_mode: fast_tg.firstChild.checked,
      isolate: iso_tg.firstChild.checked,
      allow_edits: edits_tg.firstChild.checked,
      permission_mode: perm_sel.value,
      prompt: prompt_in.value,
      route_mode: route_sel.value,
      allow_send_msg: send_tg.firstChild.checked,
      allow_interrupt: intr_tg.firstChild.checked,
      priority: prio_sel.value,
      max_revisions: Math.max(0, Math.min(10, Number(max_rev.value) || 0)),
    };
  }

  const form = show_modal(`配置节点 · ${node.title}`, stack(
    split(field('节点名称', title_in), header_ops),
    sec1, sec2, sec3, sec4, sec5,
  ), '保存配置', async () => {
    Object.assign(node, _collect());
    await ctx.save_wf();
    drawer.close();
    note('节点配置已保存');
  }, { wide: true });

  const foot = form.querySelector('.drawer-foot');
  if (foot) foot.prepend(el('div', 'grow', flex(from_here_btn, trial_btn)));
}

/* ============================================================================
 *
 * 【第 2 层】四栏工作流工作台主视图区
 *
 * ==========================================================================*/

export function workflows_view(signal, _sec, { toggle_nav } = {}) {
  const layout = _load_layout();
  let asst_open = layout.asst_open !== false;
  let asst_max = false;
  let asst_w = Math.max(260, Number(layout.asst_w) || 340);
  let sess_open = layout.sess_open !== false;
  let sess_w = Math.min(320, Math.max(150, Number(layout.sess_w) || 184));

  let active_cwd = State.cwd || State.projects?.[0]?.cwd || '';
  let wf_list = [];
  let wf = null;
  let active_run = null;
  let rooms = [];
  let active_room = null;
  let selected_node = null;
  let selected_edge = null;
  let retargeting_edge = null;
  let scale = 1;
  let pan_x = 0;
  let pan_y = 0;

  const shell = el('div', 'wf-shell');
  const main_col = el('section', 'wf-main');
  const toolbar = el('header', 'wf-toolbar');
  const canvas_wrap = el('div', 'wf-canvas-wrap');
  const canvas_stage = el('div', 'wf-stage');
  const edge_svg = _svg('svg', { class: 'wf-edges' });
  const node_layer = el('div', 'wf-nodes');
  const zoom_pill = el('div', 'wf-zoom-pill');
  const retarget_banner = el('div', 'wf-retarget-banner', '双击改指向：单击任意节点切换终点，点击空白或按 Esc 取消');
  retarget_banner.hidden = true;

  const asst_resizer = el('div', 'resizer wf-resizer', '');
  const asst_pane = el('aside', 'wf-asst-pane');
  const asst_head = el('div', 'wf-asst-head');
  const asst_stream = el('div', 'wf-asst-stream');
  const asst_composer_wrap = el('div', 'wf-asst-composer-wrap');

  const sess_resizer = el('div', 'resizer wf-resizer', '');
  const sess_pane = el('aside', 'wf-sess-pane');

  canvas_stage.append(edge_svg, node_layer);
  canvas_wrap.append(canvas_stage, zoom_pill, retarget_banner);
  main_col.append(toolbar, canvas_wrap);
  asst_pane.append(asst_head, asst_stream, asst_composer_wrap);
  // 严格按四栏顺序：主导航(外部) | 画布 | 工作流助手群聊 | 最右侧：助手会话列表
  shell.append(main_col, asst_resizer, asst_pane, sess_resizer, sess_pane);
  view.append(shell);

  function apply_layout() {
    shell.style.setProperty('--wf-asst', asst_w + 'px');
    shell.style.setProperty('--wf-sess', sess_w + 'px');
    shell.classList.toggle('asst-closed', !asst_open);
    shell.classList.toggle('asst-max', asst_open && asst_max);
    shell.classList.toggle('sess-closed', !asst_open || !sess_open);
    asst_resizer.hidden = !asst_open || asst_max;
    sess_resizer.hidden = !asst_open || !sess_open;
  }

  function apply_transform() {
    canvas_stage.style.transform = `translate(${pan_x}px, ${pan_y}px) scale(${scale})`;
    zoom_pill.replaceChildren(
      button('-', () => { scale = Math.max(0.45, +(scale - 0.1).toFixed(2)); apply_transform(); }, 'ghost'),
      el('span', 'wf-zoom-val', Math.round(scale * 100) + '%'),
      button('+', () => { scale = Math.min(1.8, +(scale + 0.1).toFixed(2)); apply_transform(); }, 'ghost'),
      button('复位', () => { scale = 1; pan_x = 0; pan_y = 0; apply_transform(); }, 'ghost'),
    );
  }

  function bind_resizer(handle, get_w, set_w, min_w, max_fn, collapse_fn, save_key, on_full) {
    handle.addEventListener('pointerdown', ev => {
      ev.preventDefault();
      const start_x = ev.clientX;
      const start_w = get_w();
      handle.setPointerCapture(ev.pointerId);
      document.body.classList.add('resizing');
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
        document.body.classList.remove('resizing');
        handle.removeEventListener('pointermove', on_move);
        handle.removeEventListener('pointerup', on_up);
        _save_layout({ [save_key]: get_w(), asst_open, sess_open });
      };
      handle.addEventListener('pointermove', on_move);
      handle.addEventListener('pointerup', on_up);
    });
  }

  bind_resizer(
    asst_resizer,
    () => asst_w,
    v => { asst_w = v; },
    260,
    () => Math.max(480, shell.getBoundingClientRect().width - (sess_open ? sess_w : 0) - 40),
    v => { asst_open = v; if (!v) asst_max = false; },
    'asst_w',
    v => { asst_max = v; },
  );
  bind_resizer(sess_resizer, () => sess_w, v => { sess_w = v; }, 150, () => 360, v => { sess_open = v; }, 'sess_w');

  // 画布空白处平移 + 滚轮缩放
  canvas_wrap.addEventListener('wheel', ev => {
    if (ev.target.closest('.wf-node')) return;
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.08 : 0.92;
    scale = Math.min(1.8, Math.max(0.45, +(scale * factor).toFixed(2)));
    apply_transform();
  }, { passive: false });

  canvas_wrap.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || ev.target.closest('.wf-node') || ev.target.closest('.wf-zoom-pill') || ev.target.closest('.wf-edge-hit') || ev.target.closest('.wf-edge-handle') || ev.target.closest('.wf-empty')) return;
    selected_node = null;
    selected_edge = null;
    retargeting_edge = null;
    _sync_selection();
    render_toolbar();
    const sx = ev.clientX - pan_x;
    const sy = ev.clientY - pan_y;
    canvas_wrap.setPointerCapture(ev.pointerId);
    const on_move = e => { pan_x = e.clientX - sx; pan_y = e.clientY - sy; apply_transform(); };
    const on_up = () => {
      canvas_wrap.removeEventListener('pointermove', on_move);
      canvas_wrap.removeEventListener('pointerup', on_up);
    };
    canvas_wrap.addEventListener('pointermove', on_move);
    canvas_wrap.addEventListener('pointerup', on_up);
  });

  // Delete / Backspace 删除选中连线；Esc 取消连线控制或退出助手全屏
  const on_key = ev => {
    if (drawer.open) return;
    if (ev.key === 'Escape') {
      if (retargeting_edge) {
        retargeting_edge = null;
        _sync_selection();
        return;
      }
      if (asst_max) {
        asst_max = false;
        apply_layout();
        render_assistant();
        return;
      }
    }
    if (!wf || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if ((ev.key === 'Delete' || ev.key === 'Backspace') && selected_edge) {
      ev.preventDefault();
      wf.edges = wf.edges.filter(e => e.id !== selected_edge);
      selected_edge = null;
      retargeting_edge = null;
      run(save_wf);
    }
  };
  const on_doc_click = ev => {
    if (retargeting_edge && !ev.target.closest('.wf-node') && !ev.target.closest('.wf-edge-hit')) {
      retargeting_edge = null;
      _sync_selection();
    }
  };
  window.addEventListener('keydown', on_key);
  document.addEventListener('pointerdown', on_doc_click);
  signal.addEventListener('abort', () => {
    window.removeEventListener('keydown', on_key);
    document.removeEventListener('pointerdown', on_doc_click);
  });

  /* === 保存、运行与加载 === */
  async function save_wf(patch = null) {
    if (!wf) return;
    const payload = patch || {
      name: wf.name,
      assistant_permission_preset: wf.assistant_permission_preset,
      nodes: wf.nodes,
      edges: wf.edges,
    };
    wf = await api('workflows/' + encodeURIComponent(wf.id), 'PUT', payload);
    const idx = wf_list.findIndex(x => x.id === wf.id);
    if (idx >= 0) wf_list[idx] = wf;
    render_toolbar();
    render_canvas();
  }

  async function start_run(opts = {}) {
    if (!wf) return;
    active_run = await api(`workflows/${encodeURIComponent(wf.id)}/run`, 'POST', opts);
    wf.last_run_id = active_run.id;
    render_toolbar();
    render_canvas();
  }

  async function load_assistant_rooms() {
    if (!active_cwd) {
      rooms = [];
      active_room = null;
      render_sessions();
      render_assistant();
      return;
    }
    rooms = await api('assistant-rooms?cwd=' + encodeURIComponent(active_cwd));
    const keep = active_room && rooms.find(r => r.id === active_room.id);
    const target_id = keep?.id || rooms[0]?.id;
    active_room = target_id ? await api('assistant-rooms/' + encodeURIComponent(target_id)) : null;
    render_sessions();
    render_assistant();
  }

  async function load_workflows(prefer_id = null, reload_rooms = false) {
    wf_list = await api('workflows' + (active_cwd ? `?cwd=${encodeURIComponent(active_cwd)}` : ''));
    State.workflows = wf_list;
    const hit = (prefer_id && wf_list.find(x => x.id === prefer_id)) || (wf && wf_list.find(x => x.id === wf.id)) || wf_list[0] || null;
    await select_workflow(hit);
    if (reload_rooms) await load_assistant_rooms();
  }

  async function select_workflow(next_wf) {
    wf = next_wf;
    State.active_workflow = wf?.id || null;
    selected_node = null;
    selected_edge = null;
    retargeting_edge = null;
    active_run = null;
    if (wf?.last_run_id) {
      try { active_run = await api(`workflows/runs/${encodeURIComponent(wf.last_run_id)}`); }
      catch { active_run = null; }
    }
    render_toolbar();
    render_canvas();
  }

  /* === 渲染顶部工具栏 === */
  function render_toolbar() {
    const nav_btn = button('', () => toggle_nav?.(), 'ghost icon-only', 'sidebar');
    nav_btn.title = '展开/收起导航栏';

    const proj_sel = el('select', { className: 'ctl-select strong' });
    proj_sel.setAttribute('aria-label', '选择项目');
    proj_sel.append(new Option('全部项目', ''));
    const proj_list = State.projects || [];
    for (const p of proj_list) proj_sel.append(new Option(p.name, p.cwd));
    const matched_proj = active_cwd ? proj_list.find(p => _same_dir(p.cwd, active_cwd)) : null;
    if (active_cwd && !matched_proj) {
      const label = active_cwd.split(/[\\/]/).filter(Boolean).pop() || active_cwd;
      proj_sel.append(new Option(label, active_cwd));
    }
    proj_sel.value = matched_proj ? matched_proj.cwd : (active_cwd || '');
    proj_sel.onchange = () => { active_cwd = proj_sel.value; State.cwd = active_cwd; run(() => load_workflows(null, true)); };

    const wf_sel = el('select', { className: 'ctl-select strong wf-sel' });
    wf_sel.setAttribute('aria-label', '选择工作流');
    if (!wf_list.length) wf_sel.append(new Option('暂无工作流', ''));
    for (const item of wf_list) wf_sel.append(new Option(item.name, item.id));
    if (wf) wf_sel.value = wf.id;
    wf_sel.onchange = () => {
      const target = wf_list.find(x => x.id === wf_sel.value);
      if (target) run(() => select_workflow(target));
    };

    const add_wf = button('', () => _create_wf_modal(active_cwd, created => {
      const dir_changed = !_same_dir(active_cwd, created.cwd);
      active_cwd = created.cwd;
      return load_workflows(created.id, dir_changed);
    }), 'ghost icon-only', 'plus');
    add_wf.title = '新建工作流';

    const del_wf = wf ? button('', async () => {
      if (!confirm(`删除工作流「${wf.name}」？（不影响工作区助手会话与项目代码）`)) return;
      await api('workflows/' + encodeURIComponent(wf.id), 'DELETE');
      note('工作流已删除');
      await load_workflows(null, false);
    }, 'ghost danger icon-only', 'trash') : null;
    if (del_wf) del_wf.title = '删除当前工作流';

    const add_node_btn = wf ? button('新建节点', () => {
      const id = 'n-' + Math.random().toString(36).slice(2, 7);
      const offset = (wf.nodes.length % 5) * 28;
      wf.nodes.push({
        id, type: 'agent', title: '新节点 ' + wf.nodes.length, harness: 'codex',
        model: '', effort: '', fast_mode: false, allow_edits: false, isolate: false,
        permission_mode: 'inherit', prompt: '', route_mode: 'all',
        allow_send_msg: true, allow_interrupt: true, priority: 'normal', max_revisions: 3,
        x: 240 + offset, y: 160 + offset,
      });
      return save_wf();
    }, 'ghost', 'plus') : null;

    const layout_btn = wf ? button('自动排布', () => { _auto_layout_nodes(wf); return save_wf(); }, 'ghost') : null;
    const cache_btn = button('缓存区', () => _cache_modal(), 'ghost', 'folder');

    const is_running = active_run?.status === 'running';
    const can_resume = active_run && ['failed', 'cancelled'].includes(active_run.status);
    const run_btn = wf ? (is_running
      ? button('停止', () => api(`workflows/runs/${encodeURIComponent(active_run.id)}/stop`, 'POST', {}).then(r => { active_run = r; render_toolbar(); render_canvas(); }), 'danger')
      : button('运行', () => start_run({}), 'primary', 'play')) : null;
    const sel_node_obj = wf && selected_node ? wf.nodes.find(n => n.id === selected_node) : null;
    const from_node_btn = (wf && !is_running && sel_node_obj)
      ? button(`从「${sel_node_obj.title}」开始`, () => start_run({ start_node_id: sel_node_obj.id }), '') : null;

    const resume_btn = (wf && can_resume) ? button('断点续跑', () => start_run({ resume_run_id: active_run.id }), '') : null;

    const out_node = wf?.nodes.find(n => n.type === 'output');
    const out_text = out_node ? active_run?.nodes?.[out_node.id]?.output : '';
    const send_proj_btn = (wf && active_run?.status === 'done' && out_text)
      ? button('发回项目群聊', () => _send_to_project_modal(wf, out_text), '') : null;

    const asst_toggle = button('', () => {
      asst_open = !asst_open;
      if (!asst_open) asst_max = false;
      _save_layout({ asst_open });
      apply_layout();
    }, 'ghost icon-only', 'sidebar');
    asst_toggle.title = '展开/收起工作流助手';

    toolbar.replaceChildren(
      flex(nav_btn, proj_sel, wf_sel, add_wf, del_wf),
      flex(add_node_btn, layout_btn, cache_btn, wf && el('span', 'wf-hint', 'Ctrl+点击连线 · 双击连线改指向 · 拖动弯曲')),
      flex(send_proj_btn, from_node_btn, resume_btn, run_btn, asst_toggle),
    );
  }

  async function _send_to_project_modal(cur_wf, summary_text) {
    let proj_rooms = await api('rooms?cwd=' + encodeURIComponent(cur_wf.cwd));
    const room_sel = el('select', {});
    room_sel.append(new Option('新建群聊会话并打开', '__new__'));
    for (const r of proj_rooms) room_sel.append(new Option(r.title, r.id));
    const target_sel = pick(HARNESSES, 'antigravity');
    show_modal('将工作流结果发回项目群聊', stack(
      field('目标群聊会话', room_sel),
      field('通知接收 Harness', target_sel),
      el('pre', '', summary_text.slice(0, 600) + (summary_text.length > 600 ? '\n…' : '')),
    ), '发送到群聊', async () => {
      let room_id = room_sel.value;
      if (room_id === '__new__') {
        const created = await api('rooms', 'POST', { cwd: cur_wf.cwd, title: `工作流 · ${cur_wf.name}` });
        room_id = created.id;
      }
      await api(`rooms/${encodeURIComponent(room_id)}/messages`, 'POST', {
        target: target_sel.value,
        content: `以下是工作流「${cur_wf.name}」的汇总输出，请基于此继续协助：\n\n${summary_text}`,
      });
      drawer.close();
      note('已发送到项目群聊');
      State.cwd = cur_wf.cwd;
      location.hash = 'projects';
    });
  }

  function _sync_selection() {
    retarget_banner.hidden = !retargeting_edge;
    for (const el_node of node_layer.querySelectorAll('.wf-node')) {
      el_node.classList.toggle('selected', el_node.dataset.nodeId === selected_node);
      el_node.classList.toggle('retarget-candidate', Boolean(retargeting_edge));
    }
    for (const el_edge of edge_svg.querySelectorAll('.wf-edge')) {
      const id = el_edge.dataset.edgeId;
      const is_sel = id === selected_edge;
      const is_rt = id === retargeting_edge;
      el_edge.classList.toggle('selected', is_sel);
      el_edge.classList.toggle('retargeting', is_rt);
      if (is_rt) el_edge.setAttribute('stroke', '#7C3AED');
      else if (is_sel) el_edge.setAttribute('stroke', '#DC2626');
      else if (el_edge.dataset.baseStroke) el_edge.setAttribute('stroke', el_edge.dataset.baseStroke);
    }
    for (const h of edge_svg.querySelectorAll('.wf-edge-handle')) {
      h.style.display = h.dataset.edgeId === selected_edge ? '' : 'none';
    }
  }

  function _edge_geom(edge, by_id) {
    const a = by_id.get(edge.from);
    const b = by_id.get(edge.to);
    if (!a || !b) return null;
    const is_back = b.x < a.x - 40;
    const x1 = is_back ? a.x : a.x + NODE_W;
    const y1 = a.y + NODE_H / 2;
    const x2 = is_back ? b.x + NODE_W : b.x;
    const y2 = b.y + NODE_H / 2;
    const def_cx = (x1 + x2) / 2;
    const def_cy = is_back ? Math.min(y1, y2) - 85 : (y1 + y2) / 2;
    const cx = Number.isFinite(edge.cx) ? edge.cx : def_cx;
    const cy = Number.isFinite(edge.cy) ? edge.cy : def_cy;
    const d = `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`;
    // t=0.5 处的二次贝塞尔点，用于显示拖拽圆柄。
    const hx = Math.round(0.25 * x1 + 0.5 * cx + 0.25 * x2);
    const hy = Math.round(0.25 * y1 + 0.5 * cy + 0.25 * y2);
    return { is_back, x1, y1, x2, y2, cx, cy, hx, hy, d };
  }

  function _render_edges() {
    edge_svg.replaceChildren();
    if (!wf) return;
    const defs = _svg('defs', {});
    for (const [id, color] of [['wf-arr', '#94A3B8'], ['wf-arr-active', '#2563EB'], ['wf-arr-comm', '#7C3AED'], ['wf-arr-done', '#087553']]) {
      const m = _svg('marker', { id, markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto' });
      m.append(_svg('path', { d: 'M0,0 L8,4 L0,8 Z', fill: color }));
      defs.append(m);
    }
    edge_svg.append(defs);

    const by_id = new Map(wf.nodes.map(n => [n.id, n]));
    const max_x = Math.max(1200, ...wf.nodes.map(n => n.x + NODE_W + 160));
    const max_y = Math.max(700, ...wf.nodes.map(n => n.y + NODE_H + 160));
    edge_svg.setAttribute('width', max_x);
    edge_svg.setAttribute('height', max_y);
    edge_svg.style.width = max_x + 'px';
    edge_svg.style.height = max_y + 'px';
    canvas_stage.style.width = max_x + 'px';
    canvas_stage.style.height = max_y + 'px';

    for (const edge of wf.edges) {
      const g = _edge_geom(edge, by_id);
      if (!g) continue;
      const st_a = active_run?.nodes?.[edge.from]?.status;
      const st_b = active_run?.nodes?.[edge.to]?.status;
      const selected = selected_edge === edge.id;
      const retarget = retargeting_edge === edge.id;
      let base_stroke = '#94A3B8';
      let marker = 'url(#wf-arr)';
      let cls = 'wf-edge';
      if (g.is_back || edge.kind === 'comm') { base_stroke = '#7C3AED'; marker = 'url(#wf-arr-comm)'; cls += ' comm'; }
      else if (st_b === 'skipped') { base_stroke = '#CBD5E1'; cls += ' skipped'; }
      else if (st_a === 'done' && ['running', 'replanning'].includes(st_b)) { base_stroke = '#2563EB'; marker = 'url(#wf-arr-active)'; cls += ' active'; }
      else if (st_a === 'done' && st_b === 'done') { base_stroke = '#087553'; marker = 'url(#wf-arr-done)'; }
      if (selected) cls += ' selected';
      if (retarget) cls += ' retargeting';

      const path_el = _svg('path', {
        d: g.d, class: cls, stroke: retarget ? '#7C3AED' : selected ? '#DC2626' : base_stroke,
        'data-edge-id': edge.id, 'data-base-stroke': base_stroke, 'marker-end': marker,
      });
      const hit = _svg('path', { d: g.d, class: 'wf-edge-hit' });
      const handle = _svg('circle', {
        cx: g.hx, cy: g.hy, r: 6, class: 'wf-edge-handle', 'data-edge-id': edge.id,
      });
      handle.style.display = selected ? '' : 'none';

      function bind_edge_drag(target_el) {
        target_el.addEventListener('pointerdown', ev => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          selected_edge = edge.id;
          selected_node = null;
          _sync_selection();
          const start_x = ev.clientX;
          const start_y = ev.clientY;
          const orig_cx = g.cx;
          const orig_cy = g.cy;
          let moved = false;
          target_el.setPointerCapture?.(ev.pointerId);
          const on_move = e => {
            const dx = (e.clientX - start_x) / scale;
            const dy = (e.clientY - start_y) / scale;
            if (!moved && Math.hypot(dx, dy) < 4) return;
            moved = true;
            edge.cx = Math.round(orig_cx + dx * 2);
            edge.cy = Math.round(orig_cy + dy * 2);
            const next_g = _edge_geom(edge, by_id);
            if (next_g) {
              path_el.setAttribute('d', next_g.d);
              hit.setAttribute('d', next_g.d);
              handle.setAttribute('cx', next_g.hx);
              handle.setAttribute('cy', next_g.hy);
            }
          };
          const on_up = () => {
            target_el.removeEventListener('pointermove', on_move);
            target_el.removeEventListener('pointerup', on_up);
            if (moved) run(save_wf);
          };
          target_el.addEventListener('pointermove', on_move);
          target_el.addEventListener('pointerup', on_up);
        });
        target_el.addEventListener('dblclick', ev => {
          ev.stopPropagation();
          selected_edge = edge.id;
          retargeting_edge = edge.id;
          _sync_selection();
        });
      }
      bind_edge_drag(hit);
      bind_edge_drag(handle);

      edge_svg.append(path_el, hit, handle);
    }

    for (const comm of (active_run?.comms || []).slice(-12)) {
      if (!comm.from_node_id || !comm.target_node_id) continue;
      const a = by_id.get(comm.from_node_id);
      const b = by_id.get(comm.target_node_id);
      if (!a || !b) continue;
      const x1 = a.x + NODE_W / 2;
      const y1 = a.y + NODE_H / 2;
      const x2 = b.x + NODE_W / 2;
      const y2 = b.y + NODE_H / 2;
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2 - 28;
      edge_svg.append(_svg('path', {
        d: `M ${x1} ${y1} Q ${mx} ${my} ${x2} ${y2}`,
        class: 'wf-comm-wire',
        'marker-end': 'url(#wf-arr-comm)',
      }));
    }
  }

  /* === 渲染画布与 SVG 贝塞尔连线/紫色通信虚线 === */
  function render_canvas() {
    edge_svg.replaceChildren();
    node_layer.replaceChildren();
    canvas_wrap.querySelector('.wf-empty')?.remove();
    if (!wf) {
      canvas_wrap.append(el('div', 'wf-empty',
        heading('还没有工作流'),
        small('选择项目后点击右上角「+」创建第一条工作流，或套用内置模板。'),
        button('新建工作流', () => _create_wf_modal(active_cwd, created => {
          active_cwd = created.cwd;
          return load_workflows(created.id);
        }), 'primary', 'plus')));
      return;
    }

    _render_edges();
    const by_id = new Map(wf.nodes.map(n => [n.id, n]));

    // 节点卡片
    for (const node of wf.nodes) {
      const state = active_run?.nodes?.[node.id];
      const status = state?.status || 'idle';
      const card = el('div', `wf-node type-${node.type} st-${status}${selected_node === node.id ? ' selected' : ''}`);
      card.dataset.nodeId = node.id;
      card.style.left = node.x + 'px';
      card.style.top = node.y + 'px';

      const head = el('div', 'wf-node-head',
        node.type === 'agent'
          ? el('span', 'avatar wf-node-av ' + node.harness, icon(node.harness))
          : el('span', 'wf-node-dot ' + node.type),
        el('strong', 'wf-node-title', node.title),
      );
      const tags = el('div', 'wf-node-tags',
        node.type === 'agent' ? el('span', 'wf-mini-tag', node.model || HARNESSES[node.harness]) : el('span', 'wf-mini-tag', NODE_TYPES[node.type]),
        node.type === 'agent' ? el('span', 'wf-mini-tag', node.permission_mode === 'inherit' ? '继承权限' : node.permission_mode) : null,
        node.type === 'agent' && node.allow_edits ? el('span', 'wf-mini-tag edit', node.isolate ? 'Worktree' : '可写') : null,
        status !== 'idle' ? badge(status) : null,
      );
      card.append(head, tags);
      if (node.type === 'review' && status === 'waiting_review' && active_run) {
        const ops = flex(
          button('通过', ev => {
            return api(`workflows/runs/${encodeURIComponent(active_run.id)}/nodes/${encodeURIComponent(node.id)}/input`, 'POST', { action: 'approve', sender: 'user' })
              .then(r => { active_run = r; render_canvas(); });
          }, 'primary wf-inline-btn'),
          button('打回', () => {
            const reason = prompt('输入打回修改意见（将唤醒上游节点返工）', '请补充异常处理后重试');
            if (reason == null) return;
            return api(`workflows/runs/${encodeURIComponent(active_run.id)}/nodes/${encodeURIComponent(node.id)}/input`, 'POST', { action: 'reject', message: reason, sender: 'user' })
              .then(r => { active_run = r; render_canvas(); });
          }, 'wf-inline-btn danger'),
        );
        card.append(ops);
      } else if (node.type === 'start') {
        card.append(small('工作区与入口目标'));
      } else if (node.type === 'output' && state?.output) {
        card.append(small(state.output.replace(/\s+/g, ' ').slice(0, 48)));
      } else if (node.prompt) {
        card.append(small(node.prompt.replace(/\s+/g, ' ').slice(0, 42)));
      }

      // 单击选中 / 双击连线改指向目标 / Ctrl+点击连线 / 长按左键拖动
      let dragged = false;
      card.addEventListener('pointerdown', ev => {
        if (ev.button !== 0 || ev.target.closest('button')) return;
        ev.stopPropagation();
        if (retargeting_edge) {
          const edge = wf.edges.find(e => e.id === retargeting_edge);
          retargeting_edge = null;
          if (edge && edge.from !== node.id) {
            edge.to = node.id;
            edge.cx = null;
            edge.cy = null;
            run(save_wf);
            note('已切换连线指向 → ' + node.title);
          } else {
            _sync_selection();
          }
          return;
        }
        if (ev.ctrlKey || ev.metaKey) {
          if (selected_node && selected_node !== node.id) {
            const exists = wf.edges.some(e => e.from === selected_node && e.to === node.id && e.kind === 'flow');
            if (!exists) {
              wf.edges.push({ id: 'edge-' + Math.random().toString(36).slice(2, 9), from: selected_node, to: node.id, kind: 'flow', label: '', cx: null, cy: null });
              run(save_wf);
              note('已建立连线');
            }
          } else {
            selected_node = node.id;
            _sync_selection();
            render_toolbar();
          }
          return;
        }
        selected_node = node.id;
        selected_edge = null;
        _sync_selection();
        render_toolbar();
        const start_x = ev.clientX;
        const start_y = ev.clientY;
        const orig_x = node.x;
        const orig_y = node.y;
        dragged = false;
        card.setPointerCapture(ev.pointerId);
        const on_move = e => {
          const dx = (e.clientX - start_x) / scale;
          const dy = (e.clientY - start_y) / scale;
          if (!dragged && Math.hypot(dx, dy) < 4) return;
          dragged = true;
          node.x = Math.max(0, Math.round(orig_x + dx));
          node.y = Math.max(0, Math.round(orig_y + dy));
          card.style.left = node.x + 'px';
          card.style.top = node.y + 'px';
          _render_edges();
        };
        const on_up = () => {
          card.removeEventListener('pointermove', on_move);
          card.removeEventListener('pointerup', on_up);
          if (dragged) run(save_wf);
        };
        card.addEventListener('pointermove', on_move);
        card.addEventListener('pointerup', on_up);
      });

      card.addEventListener('dblclick', ev => {
        ev.stopPropagation();
        run(() => _node_config_modal(wf, node, active_run, { render_canvas, save_wf, start_run }));
      });

      node_layer.append(card);
    }

    // 最近通信气泡标签
    const latest_comm = (active_run?.comms || []).at(-1);
    if (latest_comm && latest_comm.from_node_id && latest_comm.target_node_id) {
      const a = by_id.get(latest_comm.from_node_id);
      const b = by_id.get(latest_comm.target_node_id);
      if (a && b) {
        const tag = el('div', 'wf-comm-label', `通信: ${latest_comm.message.slice(0, 18)}`);
        tag.style.left = Math.round((a.x + b.x + NODE_W) / 2 - 58) + 'px';
        tag.style.top = Math.round((a.y + b.y + NODE_H) / 2 - 42) + 'px';
        node_layer.append(tag);
      }
    }
  }

  /* === 渲染最右侧「助手会话」列表栏（按工作区独立归属，与工作流多对多解耦） === */
  function render_sessions() {
    const head = el('div', 'wf-sess-head',
      el('strong', '', '助手会话'),
      active_cwd && button('', async () => {
        const room = await api('assistant-rooms', 'POST', { cwd: active_cwd, title: '新助手会话' });
        if (!rooms.some(r => r.id === room.id)) rooms.unshift(room);
        active_room = await api('assistant-rooms/' + encodeURIComponent(room.id));
        render_sessions();
        render_assistant();
      }, 'ghost icon-only', 'plus'),
    );
    const list = el('div', 'wf-sess-list');
    if (!active_cwd) {
      list.append(small('先在顶部选择工作区'));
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
          render_assistant();
        }, 'ghost danger icon-only', 'trash');
        const row = el('div', 'wf-sess-row' + (is_cur ? ' active' : ''),
          button(room.title, async () => {
            active_room = await api('assistant-rooms/' + encodeURIComponent(room.id));
            render_sessions();
            render_assistant();
          }, 'wf-sess-btn'),
          small(_rel_time(room.updated_at)),
          el('div', 'wf-sess-ops', edit_btn, del_btn),
        );
        list.append(row);
      }
    }
    sess_pane.replaceChildren(head, list);
  }

  // 统一与「项目」群聊一致的双排圆角输入盒（仅创建一次，避免 SSE 刷新丢失草稿）
  const asst_target = pick(HARNESSES, 'antigravity', '目标运行时');
  asst_target.className = 'ctl-select strong';
  const asst_session = el('select', { className: 'ctl-select' });
  asst_session.setAttribute('aria-label', '目标底层会话');
  const asst_ctx = pick({ smart: '智能增量', recent: '近期全部', none: '不携带' }, 'smart', '上下文模式');
  asst_ctx.className = 'ctl-select';
  const asst_me = model_effort_picker(() => asst_target.value, '', '', { compact: true });
  const asst_fast = toggle('Fast', State.settings.defaults?.codex?.fast_mode);
  const asst_perm = pick(PRESETS, State.settings.permissions?.default || 'default', '权限档位');
  asst_perm.className = 'ctl-select';
  const asst_edits = toggle('允许写入', false);
  const asst_draft = el('textarea', {
    className: 'chat-input',
    rows: 2,
    placeholder: '输入指令，@codex / @antigravity / @dsh 可快速切换对象（Enter 发送，Shift+Enter 换行）',
  });
  const asst_send = button('', async () => {
    if (!active_room) return;
    const text = asst_draft.value.trim();
    if (!text) return;
    asst_draft.value = '';
    await api(`assistant-rooms/${encodeURIComponent(active_room.id)}/messages`, 'POST', {
      active_workflow_id: wf?.id || undefined,
      target: asst_target.value,
      external_session_id: asst_session.value || undefined,
      context_mode: asst_ctx.value,
      model: asst_me.model(),
      effort: asst_me.effort(),
      fast_mode: asst_target.value === 'codex' ? asst_fast.firstChild.checked : undefined,
      permission_preset: asst_perm.value,
      allow_edits: asst_edits.firstChild.checked,
      content: text,
    });
  }, 'chat-send', 'send');
  asst_send.title = '发送';

  function sync_asst_sessions() {
    const h = asst_target.value;
    asst_session.replaceChildren(new Option('新建独立会话', ''));
    if (active_room) {
      const bound = active_room.harness_sessions?.[h];
      const rows = new Map();
      for (const s of State.sessions.filter(x => x.harness === h && _same_dir(x.cwd, active_room.cwd))) {
        rows.set(s.external_id, s.title || s.external_id);
      }
      if (bound && !rows.has(bound)) rows.set(bound, '本群已绑定 · ' + bound.slice(0, 12));
      for (const [id, title] of rows) asst_session.append(new Option(String(title).slice(0, 32), id));
      asst_session.value = bound && rows.has(bound) ? bound : '';
    }
    asst_fast.hidden = h !== 'codex';
  }

  asst_target.onchange = () => { asst_me.sync('', ''); sync_asst_sessions(); };
  asst_perm.onchange = () => { if (wf) run(() => save_wf({ assistant_permission_preset: asst_perm.value })); };
  asst_draft.addEventListener('input', () => {
    const m = /^@(codex|antigravity|dsh|反重力)\s+/i.exec(asst_draft.value);
    if (m) {
      const mapped = m[1] === '反重力' ? 'antigravity' : m[1].toLowerCase();
      if (asst_target.value !== mapped) {
        asst_target.value = mapped;
        asst_me.sync('', '');
        sync_asst_sessions();
      }
      asst_draft.value = asst_draft.value.slice(m[0].length);
    }
  });
  asst_draft.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); asst_send.click(); }
  });
  const asst_composer_box = el('div', 'chat-composer wf-composer',
    el('div', 'chat-ctl-top', flex(asst_target, asst_session, asst_ctx)),
    asst_draft,
    el('div', 'chat-ctl-bot', flex(asst_me.model_node, asst_me.effort_node, asst_fast, asst_perm, asst_edits), asst_send),
  );
  asst_composer_wrap.append(asst_composer_box);

  /* === 渲染右侧「工作流助手」群聊栏 === */
  function render_assistant() {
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
      asst_open = false;
      asst_max = false;
      _save_layout({ asst_open });
      apply_layout();
    }, 'ghost icon-only', 'close');

    asst_head.replaceChildren(
      el('div', 'wf-asst-title', el('strong', '', active_room?.title || '工作流助手')),
      flex(max_btn, sess_toggle, close_btn),
    );

    asst_stream.replaceChildren();
    asst_composer_wrap.hidden = !active_cwd || !active_room;
    if (!active_cwd || !active_room) {
      asst_stream.append(small('选择项目工作区后，可在这里指挥三家 Harness 同时管理该工作区的多条工作流。'));
      return;
    }

    const msgs = active_room.messages || [];
    if (!msgs.length) {
      asst_stream.append(el('div', 'wf-asst-empty',
        small('试试：“先建一个前后端并行流，如果后端改接口就通知前端重规划”')));
    } else {
      for (const msg of msgs) {
        if (msg.role === 'user') {
          asst_stream.append(el('div', 'chat-msg user',
            el('div', 'chat-user-bubble',
              el('div', 'chat-user-meta', msg.target && el('span', 'chat-target-tag', '@' + (HARNESSES[msg.target] || msg.target)), small(_rel_time(msg.created_at))),
              el('div', 'chat-user-text', msg.content))));
        } else {
          const h = msg.harness || 'antigravity';
          asst_stream.append(el('div', 'chat-msg assistant',
            el('span', 'avatar chat-avatar ' + h, icon(h)),
            el('div', 'chat-asst-col',
              el('div', 'chat-asst-head', el('strong', '', HARNESSES[h] || h), msg.model && el('span', 'chat-meta-pill', msg.model), small(_rel_time(msg.created_at))),
              msg.status === 'failed' ? el('pre', 'danger', msg.error || msg.content) : render_markdown(msg.content || '(无文本回复)'))));
        }
      }
      asst_stream.scrollTop = asst_stream.scrollHeight;
    }

    asst_perm.value = wf?.assistant_permission_preset || State.settings.permissions?.default || 'default';
    sync_asst_sessions();
  }

  // 实时 SSE 更新
  document.addEventListener('hub', ({ detail }) => {
    const { kind, payload } = detail;
    if (kind === 'workflow.updated') {
      if (payload?.deleted && wf?.id === payload.id) { run(() => load_workflows(null, false)); return; }
      if (payload?.id && payload.id === wf?.id) { wf = payload; render_toolbar(); render_canvas(); }
      else if (payload?.id && _same_dir(payload.cwd, active_cwd)) run(() => load_workflows(wf?.id, false));
    }
    if (kind === 'workflow.run' && payload?.workflow_id === wf?.id) {
      active_run = payload;
      render_toolbar();
      render_canvas();
    }
    if (kind === 'workflow.comm' && active_run && payload?.run_id === active_run.id) {
      if (!active_run.comms.some(c => c.id === payload.id)) active_run.comms.push(payload);
      render_canvas();
    }
    if (kind === 'workflow.assistant.message' && payload?.room_id === active_room?.id) {
      if (!active_room.messages.some(m => m.id === payload.id)) active_room.messages.push(payload);
      render_assistant();
    }
    if (kind === 'workflow.assistant.room' && (!payload?.cwd || _same_dir(payload.cwd, active_cwd))) {
      if (payload.deleted) rooms = rooms.filter(r => r.id !== payload.id);
      else {
        const idx = rooms.findIndex(r => r.id === payload.id);
        if (idx >= 0) rooms[idx] = { ...rooms[idx], ...payload };
        else rooms.unshift(payload);
      }
      render_sessions();
    }
  }, { signal });

  apply_layout();
  apply_transform();
  run(async () => {
    await ensure_models();
    await load_workflows(null, true);
  });
}
