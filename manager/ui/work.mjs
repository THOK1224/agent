/** 工作区、任务抽屉、审批与并行协作。 */
import { State, HARNESSES, PRESETS, actions, view, drawer, show_modal, api, run, el, icon, note, button,
  flex, split, stack, grid, small, card, heading, field, input, area, pick, toggle, empty, badge, brand,
  title_of, time, json, refresh, workspace_picker, model_effort_picker, ensure_models } from './common.mjs';
import { render_markdown } from './markdown.mjs';

const DONE = ['done', 'cancelled', 'failed'];
const names = Object.keys(HARNESSES);
let Detail;
let DetailTimer;

/* === 【第 1 层】任务与并行表单区 === */
function _worker(target, single) {
  const select = pick(HARNESSES, target);
  const title = input(single ? '可选，留空使用任务内容' : '例如，接口审查');
  const prompt = area('描述需要完成的工作和交付要求', '', single ? 5 : 3);
  const me = model_effort_picker(() => select.value);
  const fast = toggle('Codex Fast 模式', State.settings.defaults?.codex?.fast_mode);
  const edits = toggle('允许写入', false);
  function defaults() {
    me.sync('', '');
    fast.hidden = select.value !== 'codex';
  }
  select.onchange = defaults;
  fast.hidden = select.value !== 'codex';
  const fields = stack(grid(field('目标运行时', select), field(single ? '标题' : 'Worker 名称', title)),
    field('任务内容', prompt), grid(field('模型', me.model_node), field('思考深度', me.effort_node)), flex(edits, fast));
  function read() {
    return { target: select.value, title: title.value.trim() || undefined, prompt: prompt.value.trim(),
      model: me.model(), effort: me.effort(),
      fast_mode: select.value === 'codex' ? fast.firstChild.checked : undefined, allow_edits: edits.firstChild.checked };
  }
  return { fields, read, select, me };
}

async function _create(cwd = '', target = 'codex', session) {
  await ensure_models();
  const task = _worker(target, true);
  const ws = workspace_picker(cwd, { required: true });
  if (session) {
    task.select.disabled = true;
    ws.select.disabled = true;
    ws.input.readOnly = true;
  }
  const isolate = toggle('独立 Git Worktree', false);
  const preset = pick({ '': '继承权限策略', ...PRESETS });
  const content = stack(field('工作区目录', ws.node), session && small('会话 ' + session), task.fields, isolate,
    field('权限档位', preset), small('默认只读。Fast 只控制推理服务层级，与权限档位相互独立。'));
  show_modal(session ? '继续会话' : '新建任务', content, '派发任务', async () => {
    const dir = ws.value();
    if (!dir) throw new Error('请选择工作区目录');
    const row = await api('tasks', 'POST', { ...task.read(), cwd: dir, external_session_id: session,
      isolate: isolate.firstChild.checked, permission_preset: preset.value || undefined });
    State.cwd = row.cwd;
    refresh('workspace');
    _detail(row.id);
  });
}

async function _launch() {
  await ensure_models();
  const title = input('例如，并行代码审查', '', true);
  const ws = workspace_picker(State.cwd, { required: true });
  const list = stack();
  const workers = new Map();
  let sequence = 0;
  function add() {
    const item = _worker(names[sequence % 3]);
    const remove = button('移除', () => {
      if (workers.size === 1) throw new Error('至少需要一名 worker');
      workers.delete(item);
      group.remove();
    }, 'ghost danger');
    const group = card(split(heading('Worker ' + ++sequence), remove), item.fields);
    workers.set(item, group);
    list.append(group);
  }
  add();
  add();
  show_modal('新建 Swarm', stack(field('标题', title), field('工作区目录', ws.node),
    small('同一仓库中有 2 个或更多可写 worker 时，自动为每个写手启用独立 Git Worktree。'),
    list, button('添加 Worker', add, '', 'plus')), '启动并行任务', async () => {
    const dir = ws.value();
    if (!dir) throw new Error('请选择工作区目录');
    const group = await api('swarms', 'POST', { title: title.value.trim(), cwd: dir,
      workers: [...workers.keys()].map(item => item.read()) });
    if (!State.swarms.some(item => item.id === group.id)) State.swarms.unshift(group);
    for (const worker of group.workers) {
      if (!State.tasks.some(task => task.id === worker.id)) State.tasks.unshift(worker);
    }
    drawer.close();
    refresh('select-swarm', group.id);
  }, { wide: true });
}

/* === 【第 2 层】任务详情与实时活动区 === */
function _duration(task) {
  const end = DONE.includes(task.status) ? Date.parse(task.updated_at) : Date.now();
  const seconds = Math.max(0, Math.floor((end - Date.parse(task.created_at)) / 1000));
  return (seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' : '') + seconds % 60 + ' 秒';
}

function _meta(task) {
  const duration = el('time', '', _duration(task));
  if (!DONE.includes(task.status)) duration.dateTime = task.created_at;
  return el('small', '', HARNESSES[task.from_harness] || '控制台', ' → ', HARNESSES[task.to_harness], ' · ',
    task.model || '默认模型', task.effort && ' · ' + task.effort, task.fast_mode && ' · Fast',
    task.isolate && ' · Worktree', ' · ', duration);
}

window.setInterval(() => {
  for (const node of document.querySelectorAll('time[datetime]')) node.textContent = _duration({ created_at: node.dateTime });
}, 1000);

function _chain(task) {
  return (task.call_chain_json || []).map(h => HARNESSES[h] || h).join(' → ');
}

function _task(task) {
  const node = button('', () => _detail(task.id), 'task');
  node.append(icon('list'), el('div', 'grow', el('strong', '', title_of(task)), _meta(task),
    task.call_chain_json?.length > 1 && small('调用链  ' + _chain(task))), badge(task.status), icon('next'));
  return node;
}

function _activity(event) {
  const text = event.message || event.payload_json?.delta || event.payload_json?.update?.content?.text;
  return el('details', 'activity', el('summary', '', small(new Date(event.created_at).toLocaleTimeString()),
    el('span', '', event.type, text ? ' · ' + String(text).slice(0, 120) : '')), el('pre', '', json(event.payload_json || event.message)));
}

async function _load_detail(detail) {
  const { id, body, controls, draft } = detail;
  const version = ++detail.version;
  const endpoint = 'tasks/' + encodeURIComponent(id);
  const task = await api(endpoint);
  if (Detail !== detail || version !== detail.version || !drawer.open) return;
  const done = DONE.includes(task.status);
  const items = task.events.slice(-100).reverse().map(_activity);
  const flow = el('div', 'flow', items.length ? items : small('正在等待运行时响应'));
  const patch = stack();
  if (task.worktree_path) {
    const preview = el('pre', { hidden: true });
    const buttons = flex(button('完整补丁', async () => {
      const result = await api(endpoint + '?diff=true');
      preview.textContent = result.diff || '没有文件变更';
      preview.hidden = false;
    }));
    if (done) for (const [action, label] of [['apply', '应用'], ['discard', '丢弃']]) {
      buttons.append(button(label, async () => {
        if (!confirm(label + '补丁并清理独立工作树？')) return;
        await api(endpoint + '/' + action, 'POST', {});
        note('已' + label + '补丁');
        update_detail(id);
      }, action === 'apply' ? 'primary' : 'danger'));
    }
    patch.append(heading('工作树补丁'), small(task.worktree_path), el('pre', '', task.diff_summary || '暂无统计'), buttons, preview);
  }
  const old_flow = body.querySelector('.flow');
  const position = old_flow?.scrollTop || 0;
  body.replaceChildren(split(brand(task.to_harness), badge(task.status)), heading(title_of(task)), small(task.cwd), _meta(task),
    small('调用链  ' + _chain(task) + '  ·  ' + task.permission_preset + (task.allow_edits ? '  ·  可写' : '  ·  只读')),
    el('pre', '', task.prompt));
  if (task.error) body.append(el('pre', 'danger', task.error));
  if (task.result) body.append(heading('回复'), render_markdown(task.result));
  if (patch.childElementCount) body.append(patch);
  detail.flow = flow;
  detail.count = task.events.length;
  detail.caption = heading('实时活动 · ' + detail.count);
  body.append(detail.caption, flow);
  flow.scrollTop = position;
  if (detail.status === task.status && detail.session === task.external_session_id) return;
  detail.status = task.status;
  detail.session = task.external_session_id;
  controls.replaceChildren();
  const row = flex();
  const steer = task.status === 'running' && task.to_harness === 'codex';
  if (steer || ((done || task.status === 'paused') && task.external_session_id && !task.meta_json?.continued_by)) {
    draft.placeholder = steer ? '向运行中的 Codex 追加指令' : '输入下一轮内容';
    controls.append(draft);
    row.append(button(steer ? '中途插话' : '续聊', async () => {
      if (!draft.value.trim()) throw new Error('请输入内容');
      const result = await api(endpoint + (steer ? '/steer' : '/followup'), 'POST', { prompt: draft.value.trim() });
      draft.value = '';
      if (!steer) _detail(result.id);
      else note('已发送指令');
    }, 'primary'));
  }
  if (!done) row.append(button('停止', async () => {
    if (confirm('停止此任务并取消挂起的审批？')) await api(endpoint + '/stop', 'POST', {});
  }, 'danger'));
  if (task.status === 'waiting_approval') row.append(button('处理审批', () => {
    drawer.close();
    location.hash = 'approvals';
  }));
  controls.append(row);
}

export function update_detail(id, event) {
  if (!Detail || (id && Detail.id !== id) || !drawer.open || !Detail.body.isConnected) return;
  // 增量消息直接插入，避免每个文本片段都请求一次完整历史。
  if (event && Detail.flow) {
    if (!Detail.count) Detail.flow.replaceChildren();
    Detail.flow.prepend(_activity(event));
    if (Detail.flow.childElementCount > 100) Detail.flow.lastElementChild.remove();
    Detail.caption.textContent = '实时活动 · ' + ++Detail.count;
    return;
  }
  DetailTimer ??= setTimeout(() => {
    DetailTimer = null;
    if (Detail?.body.isConnected && drawer.open) run(() => _load_detail(Detail));
  }, 220);
}

function _detail(id) {
  const body = stack(small('正在加载任务…'));
  const controls = stack();
  Detail = { id, body, controls, draft: area('', '', 2), version: 0 };
  show_modal('任务详情', stack(body, controls), null, null, { wide: true });
  run(() => _load_detail(Detail));
}

export { _detail as open_task_detail };

/* === 【第 3 层】按工作区挂载会话与调用树区 === */
function _sessions(h, cwd, live) {
  const rows = new Map();
  for (const item of State.sessions.filter(s => s.harness === h && s.cwd === cwd)) rows.set(item.external_id, item);
  const list = live?.sessions || live?.conversations || live?.data || live?.threads || live;
  if (Array.isArray(list)) for (const item of list) {
    const id = item.sessionId || item.conversationId || item.id;
    if (id) rows.set(id, { ...rows.get(id), ...item });
  }
  const panel = card(split(brand(h), el('span', 'pill', rows.size)));
  const links = el('div', 'session-list');
  for (const [id, item] of rows) {
    const name = item.title || item.name || item.preview || id;
    const link = button(name, () => _create(cwd, h, id), 'session');
    link.title = '继续会话 · ' + id;
    links.append(link);
  }
  if (!rows.size) links.append(small('暂无挂载会话'));
  if (live?.error) links.append(small(live.error));
  panel.append(links);
  if (cwd) panel.append(button('新建任务', () => _create(cwd, h), 'subtle', 'plus'));
  return panel;
}

export function workspaces(signal) {
  const mount_view = view;
  const mount_actions = actions;
  const cwd = input('输入项目绝对路径，查询三家会话', State.cwd);
  cwd.setAttribute('aria-label', '工作区目录');
  cwd.setAttribute('list', 'paths');
  const paths = el('datalist', { id: 'paths' });
  const projects = stack();
  const remote = new Map();
  const status = pick({ '': '全部状态', running: '运行中', waiting_approval: '待审批', done: '已完成',
    failed: '失败', paused: '已暂停', queued: '排队中', cancelled: '已取消' }, '', '任务状态');
  function draw() {
    const dirs = [...new Set([...State.tasks, ...State.sessions].map(row => row.cwd).filter(Boolean))];
    paths.replaceChildren(...dirs.map(dir => new Option(dir, dir)));
    const groups = State.cwd ? [State.cwd] : dirs.length ? dirs : [''];
    projects.replaceChildren();
    for (const dir of groups) {
      const tasks = State.tasks.filter(t => t.cwd === dir && (!status.value || status.value === t.status));
      const ids = new Set(tasks.map(t => t.id));
      const children = Map.groupBy(tasks, t => ids.has(t.parent_task_id) ? t.parent_task_id : '');
      function tree(parent) {
        return (children.get(parent) || []).map(t => el('div', 'branch', _task(t), tree(t.id)));
      }
      const session_cards = el('div', 'three', names.map(h => _sessions(h, dir, remote.get(dir)?.[h])));
      const title = dir ? flex(icon('folder'), el('strong', 'path', dir)) : heading('挂载会话');
      const board = el('section', 'board', split(flex(heading('任务调用树'), el('span', 'pill', tasks.length)),
        dir && button('新建任务', () => _create(dir), 'ghost', 'plus')),
        tasks.length ? tree('') : empty(status.value ? '没有符合条件的任务' : '暂无任务',
          status.value ? '切换状态筛选以查看其他任务。' : '创建任务后，可在这里跟踪进度和父子调用关系。',
          'cluster', !status.value && button('新建任务', () => _create(dir), '', 'plus')));
      projects.append(el('article', 'project', title, session_cards, board));
    }
  }
  const lookup = button('查询会话', async () => {
    const dir = cwd.value.trim();
    if (!dir) throw new Error('请先填写工作区绝对路径');
    const data = await api('sessions?cwd=' + encodeURIComponent(dir));
    if (signal.aborted) return;
    State.cwd = data.sessions[0]?.cwd || dir;
    remote.set(State.cwd, data.live);
    draw();
  }, '', 'refresh');
  cwd.onkeydown = e => { if (e.key === 'Enter') lookup.click(); };
  status.onchange = draw;
  const reset = button('全部项目', () => { State.cwd = cwd.value = ''; draw(); }, 'ghost');
  mount_actions.append(button('新建任务', () => _create(cwd.value.trim()), 'primary', 'plus'));
  mount_view.append(el('div', 'toolbar', el('label', 'path-input', icon('folder'), cwd), lookup, reset, status), paths, projects);
  document.addEventListener('hub', ({ detail }) => {
    if (detail.kind === 'workspace') cwd.value = State.cwd;
    if (['tasks', 'sessions', 'snapshot', 'workspace'].includes(detail.kind)) draw();
  }, { signal });
  draw();
}

/* === 【第 4 层】审批与 Swarm 看板区 === */
export function approvals(signal) {
  const mount_view = view;
  const mount_actions = actions;
  const notifications = toggle('桌面通知', State.notifications && globalThis.Notification?.permission === 'granted');
  const check = notifications.firstChild;
  check.onchange = () => run(async () => {
    if (check.checked && (!globalThis.Notification || await Notification.requestPermission() !== 'granted')) {
      check.checked = false;
      throw new Error('浏览器未授予桌面通知权限');
    }
    State.notifications = check.checked;
    localStorage.setItem('hub-notifications', String(check.checked));
  }, check);
  mount_actions.append(notifications);
  function _questionnaire_card(row, task) {
    const questions = row.payload_json?.questions || [];
    const answers = {};
    const blocks = questions.map(q => {
      const opts = el('div', 'q-opts');
      for (const opt of q.options || []) {
        const ctrl = el('input', {
          type: q.multi_select ? 'checkbox' : 'radio',
          name: 'q-' + row.id + '-' + q.id,
          value: opt.label,
          checked: Boolean(opt.recommended),
        });
        if (opt.recommended) {
          answers[q.id] = q.multi_select ? [...(answers[q.id] || []), opt.label] : opt.label;
        }
        ctrl.onchange = () => {
          if (q.multi_select) {
            const set = new Set(Array.isArray(answers[q.id]) ? answers[q.id] : []);
            if (ctrl.checked) set.add(opt.label);
            else set.delete(opt.label);
            answers[q.id] = [...set];
          } else {
            answers[q.id] = opt.label;
          }
        };
        opts.append(el('label', 'q-opt',
          ctrl,
          el('div', 'grow',
            el('div', 'flex', el('strong', '', opt.label), opt.recommended && el('span', 'q-rec', '推荐')),
            opt.description && small(opt.description))));
      }
      return el('div', 'q-block', el('strong', '', `${q.header ? q.header + ' · ' : ''}${q.question}`), opts);
    });
    const extra_note = input('可选：补充说明或自定义决定…', '', false);
    const cmds = flex(
      button('提交决定并继续', async () => {
        await api('approvals/' + row.id + '/resolve', 'POST', {
          decision: 'answered', answers, note: extra_note.value.trim(), auto_resume: true,
        });
        State.approvals = await api('approvals');
        refresh('approval.resolved');
        note('已提交决定，模型正在继续执行');
      }, 'primary'),
      button('跳过 / 取消', async () => {
        await api('approvals/' + row.id + '/resolve', 'POST', { decision: 'deny' });
        State.approvals = await api('approvals');
        refresh('approval.resolved');
        note('已取消本次问卷');
      }, 'danger'),
    );
    return card(
      split(flex(brand(row.harness), el('span', 'pill q-pill', '决策问卷')), small(time(row.created_at))),
      task && button(title_of(task), () => _detail(row.task_id), 'link'),
      heading(row.payload_json?.title || row.summary),
      ...blocks,
      extra_note,
      split(small('永不自动超时 · 提交后模型自动继续'), cmds),
    );
  }

  function draw() {
    const cards = State.approvals.map(row => {
      const task = State.tasks.find(t => t.id === row.task_id);
      if (row.kind === 'questionnaire') return _questionnaire_card(row, task);
      const cmds = flex();
      for (const [decision, title, style] of [
        ['allow_once', '本次允许', 'primary'],
        ['allow_task', '本任务后续全部允许', ''],
        ['allow_always', '加入白名单并允许', ''],
        ['deny', '拒绝', 'danger'],
      ]) {
        cmds.append(button(title, async () => {
          if (decision === 'allow_always' && !confirm('将此目标加入当前工作区和运行时的白名单？')) return;
          const res = await api('approvals/' + row.id + '/resolve', 'POST', { decision, auto_resume: true });
          State.approvals = await api('approvals');
          refresh('approval.resolved');
          note(res?.resumed_task ? '已允许并自动续跑原任务' : decision === 'deny' ? '已拒绝，结果已回传模型' : '已允许，模型正在继续执行');
        }, style));
      }
      return card(split(flex(brand(row.harness), el('span', 'pill', row.kind)), small(time(row.created_at))),
        task && button(title_of(task), () => _detail(row.task_id), 'link'), small(task?.cwd),
        heading(row.summary), el('pre', '', row.target),
        el('details', '', el('summary', '', '完整参数与授权范围'), el('pre', '', json(row.payload_json)),
          el('pre', '', json(row.rule_suggestion_json))),
        split(small('永不自动超时 · 审批后自动继续'), cmds));
    });
    const paused = State.tasks.filter(t => t.status === 'paused' && t.external_session_id).slice(0, 5);
    const paused_cards = paused.map(t => card(
      split(flex(brand(t.to_harness), badge('paused')), small(time(t.updated_at))),
      button(title_of(t), () => _detail(t.id), 'link'),
      small(t.error || '因服务重启暂停，点击可带着上下文继续执行'),
      flex(button('立即续跑任务', async () => {
        const next = await api('tasks/' + encodeURIComponent(t.id) + '/resume', 'POST', {});
        note('已续跑任务');
        _detail(next.id);
      }, 'primary')),
    ));
    const all = [...cards, ...paused_cards];
    mount_view.replaceChildren(...(all.length ? all : [empty('暂无待审批请求', '收到新的请求或决策问卷后，数量会自动更新。', 'check')]));
  }
  document.addEventListener('hub', ({ detail }) => {
    if (detail.kind.startsWith('approval.') || detail.kind === 'snapshot') draw();
  }, { signal });
  draw();
}

export function swarms(signal) {
  const mount_view = view;
  const mount_actions = actions;
  mount_actions.append(button('新建 Swarm', _launch, 'primary', 'plus'));
  const menu = pick({}, '', '选择 Swarm');
  const overview = stack();
  const messages = el('div', 'messages');
  const draft = input('在共享留言板中发送消息');
  const send = button('发送', async () => {
    if (!draft.value.trim()) throw new Error('请填写留言');
    await api('swarms/' + menu.value + '/board', 'POST', { content: draft.value.trim(), sender: '用户', role: 'user' });
    draft.value = '';
    await board();
  }, 'primary');
  draft.onkeydown = e => { if (e.key === 'Enter') send.click(); };
  const chat = card(heading('共享留言板'), messages, flex(draft, send));
  let revision = 0;
  async function board() {
    const version = ++revision;
    if (!menu.value) return;
    const rows = await api('swarms/' + menu.value + '/board');
    if (version !== revision) return;
    messages.replaceChildren(...rows.map(m => el('div', 'message', small(m.sender + ' · ' + time(m.created_at)),
      el('div', '', m.content))));
    if (!rows.length) messages.append(small('暂无留言'));
    messages.scrollTop = messages.scrollHeight;
  }
  function draw(selected = menu.value) {
    if (!State.swarms.length) {
      mount_view.replaceChildren(empty('还没有 Swarm', '添加多个 worker，并行处理同一工作区的任务。', 'cluster',
        button('新建 Swarm', _launch, '', 'plus')));
      return;
    }
    if (!menu.isConnected) mount_view.replaceChildren(menu, overview, chat);
    menu.replaceChildren(...State.swarms.map(g => new Option(g.title || g.id, g.id)));
    if (State.swarms.some(g => g.id === selected)) menu.value = selected;
    const group = State.swarms.find(g => g.id === menu.value);
    const workers = State.tasks.filter(t => t.swarm_id === group.id);
    const stop = button('停止 Swarm', async () => {
      if (confirm('停止整个 Swarm 的所有运行中任务？')) await api('swarms/' + group.id + '/stop', 'POST', {});
    }, 'danger');
    const done = workers.filter(w => w.status === 'done').length;
    overview.replaceChildren(card(split(flex(heading(group.title || 'Swarm'), badge(group.status)), !DONE.includes(group.status) && stop),
      small(group.cwd), split(heading('任务板'), small(done + ' / ' + workers.length + ' 已完成')),
      el('progress', { max: workers.length || 1, value: done })),
      el('div', 'grid', workers.map(task => card(brand(task.to_harness), _task(task), small(task.allow_edits ? '可写' : '只读')))));
  }
  menu.onchange = () => { draft.value = ''; draw(); run(board); };
  document.addEventListener('hub', ({ detail: { kind, payload } }) => {
    if (kind === 'select-swarm') { draft.value = ''; draw(payload); run(board); }
    if (['tasks', 'snapshot', 'swarm.updated'].includes(kind)) draw();
    if (kind === 'snapshot' || kind === 'swarm.message' || (kind === 'swarm.updated' && !messages.childNodes.length)) run(board);
  }, { signal });
  draw();
  run(board);
}
