/** 权限、资产与网络设置。 */
import { State, HARNESSES, PRESETS, actions, view, drawer, show_modal, api, run, el, icon, note, button,
  flex, split, stack, grid, small, card, heading, field, input, area, pick, toggle, empty, line, brand,
  workspace_picker, model_effort_picker, ensure_models } from './common.mjs';

const CATEGORIES = {
  file: ['文件访问规则', '文件路径或 glob，例如 **/*.md', 'folder'],
  command: ['终端命令', '命令前缀或正则，例如 git status', 'terminal'],
  mcp: ['MCP 工具', '服务与工具，例如 blender/*', 'box'],
  network_handoff: ['网络与跨端规则', '目标运行时、调用深度和工作区边界', 'globe'],
};
const ACTIONS = { allow: '允许', ask: '询问', deny: '拒绝' };
const INHERIT = { '': '继承默认', ...PRESETS };
const names = Object.keys(HARNESSES);

async function _save(data) {
  State.settings = await api('settings', 'PUT', data);
  note('设置已保存');
}

/* === 【第 1 层】权限策略与规则区 === */
function _scope(scope = {}) {
  return [HARNESSES[scope.harness], scope.workspace, scope.operation, scope.depth != null && '深度 ' + scope.depth,
    scope.cross_workspace != null && (scope.cross_workspace ? '跨工作区' : '同工作区')].filter(Boolean).join(' · ') || '所有运行时与工作区';
}

function _rule_editor(category, rule, reload) {
  const scope = rule?.scope || {};
  const pattern = input(CATEGORIES[category][1], rule?.pattern, true);
  const action = pick(ACTIONS, rule?.action || 'ask');
  const harness = pick({ '': '所有运行时', ...HARNESSES }, scope.harness);
  const workspace = input('留空表示所有工作区', scope.workspace);
  const memo = input('可选', rule?.note);
  const op = pick({ '': '读写', read: '只读', write: '只写' }, scope.operation);
  const depth = el('input', { type: 'number', min: 1, value: scope.depth ?? '', placeholder: '不限' });
  const boundary = pick({ '': '不限', true: '跨工作区', false: '同工作区' }, String(scope.cross_workspace ?? ''));
  const content = stack(grid(field('动作', action), field('运行时', harness)), field('匹配模式', pattern),
    small('支持 glob、prefix: 前缀、exact: 精确匹配和 regex: 正则表达式。'),
    field('限定工作区', workspace), category === 'file' && field('文件操作', op),
    category === 'network_handoff' && grid(field('调用深度', depth), field('工作区边界', boundary)), field('备注', memo));
  show_modal(rule ? '编辑规则' : '添加规则', content, '保存规则', async () => {
    const next = { ...scope, harness: harness.value || undefined, workspace: workspace.value.trim() || undefined };
    if (category === 'file') next.operation = op.value || undefined;
    if (category === 'network_handoff') {
      next.depth = depth.value ? Number(depth.value) : undefined;
      next.cross_workspace = boundary.value ? boundary.value === 'true' : undefined;
    }
    await api('permissions/rules', rule ? 'PUT' : 'POST', { id: rule?.id, category, pattern: pattern.value.trim(),
      action: action.value, scope: next, note: memo.value.trim() });
    drawer.close();
    note('规则已保存');
    await reload();
  });
}

export function permissions(signal, section) {
  const mount_view = view;
  const category = Object.hasOwn(CATEGORIES, section) ? section : null;
  let revision = 0;
  async function draw() {
    const version = ++revision;
    const [settings, rules] = await Promise.all([api('settings'), api('permissions/rules')]);
    if (signal.aborted || version !== revision) return;
    State.settings = settings;
    const policy = settings.permissions;
    if (category) {
      const rows = rules.filter(r => r.category === category).map(rule => {
        const action = pick(ACTIONS, rule.action, '规则动作');
        action.onchange = () => run(async () => {
          try { await api('permissions/rules', 'PUT', { id: rule.id, action: action.value }); }
          finally { await draw(); }
        }, action);
        const remove = button('删除', async () => {
          if (!confirm('删除规则 ' + rule.pattern + '？')) return;
          await api('permissions/rules', 'DELETE', { id: rule.id });
          await draw();
        }, 'ghost danger');
        return el('div', 'row rule', action, el('div', 'grow', el('code', '', rule.pattern), small(_scope(rule.scope)),
          rule.note && small(rule.note)), flex(button('编辑', () => _rule_editor(category, rule, draw), 'ghost'), remove));
      });
      mount_view.replaceChildren(el('a', { href: '#permissions', className: 'back' }, icon('back'), '返回'),
        split(heading(CATEGORIES[category][0]), button('添加', () => _rule_editor(category, null, draw), 'primary', 'plus')),
        small(CATEGORIES[category][1]), rows.length ? card(rows) : empty('暂无规则', '未配置规则时使用权限档位。', 'shield'));
      return;
    }
    async function change(key, value) {
      try { await _save({ permissions: { [key]: value } }); }
      finally { await draw(); }
    }
    const preset = pick(PRESETS, policy.default || policy.preset || 'default', '默认权限档位');
    preset.onchange = () => run(() => change('default', preset.value), preset);
    const per_harness = names.map(h => {
      const choice = pick(INHERIT, policy.harnesses?.[h], HARNESSES[h] + ' 覆写');
      choice.onchange = () => run(() => change('harnesses', { ...policy.harnesses, [h]: choice.value || undefined }), choice);
      return line(brand(h), '', choice);
    });
    const per_dir = Object.entries(policy.workspaces || {}).map(([dir, value]) => {
      const choice = pick(INHERIT, typeof value === 'string' ? value : value.preset || '', dir);
      choice.onchange = () => run(() => change('workspaces', { ...policy.workspaces, [dir]: typeof value === 'string'
        ? choice.value || undefined : { ...value, preset: choice.value || undefined } }), choice);
      const remove = button('移除', async () => {
        if (confirm('移除此工作区的覆写？')) await change('workspaces', { ...policy.workspaces, [dir]: undefined });
      }, 'ghost danger');
      return line(dir, typeof value === 'object' && names.filter(h => value[h]).map(h => HARNESSES[h] + ' · ' + value[h]).join('，'),
        choice, remove);
    });
    const add = button('添加工作区', () => {
      const ws = workspace_picker(State.cwd, { required: true });
      const level = pick(PRESETS, 'default');
      show_modal('添加工作区覆写', stack(field('工作区目录', ws.node), field('权限档位', level)), '添加', async () => {
        const key = ws.value();
        if (!/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(key)) throw new Error('请选择或填写绝对路径');
        if (Object.hasOwn(policy.workspaces || {}, key)) throw new Error('此工作区已存在');
        await change('workspaces', { ...policy.workspaces, [key]: level.value });
        drawer.close();
      });
    }, 'ghost', 'plus');
    const entries = Object.entries(CATEGORIES).map(([key, [title, hint, symbol]]) =>
      el('a', { className: 'row drill', href: '#permissions/' + key }, icon(symbol), el('div', 'grow', title, small(hint)),
        el('span', 'pill', rules.filter(r => r.category === key).length), icon('next')));
    mount_view.replaceChildren(card(line('默认权限档位', '极速自动允许，默认询问高风险操作，严格逐项询问。', preset)),
      heading('运行时覆写'), card(per_harness), split(heading('工作区覆写'), add),
      per_dir.length ? card(per_dir) : small('暂无工作区覆写。工作区设置优先于运行时设置。'),
      heading('细粒度规则'), small('拒绝规则优先，其余规则按匹配模式的具体程度生效。'), card(entries));
  }
  document.addEventListener('hub', ({ detail }) => {
    if (['settings', 'snapshot'].includes(detail.kind)) run(draw);
  }, { signal });
  return draw();
}

/* === 【第 2 层】资产清单与能力目录区 === */
export async function assets(signal) {
  const mount_view = view;
  const mount_actions = actions;
  const report = stack();
  let revision = 0;
  async function draw() {
    const version = ++revision;
    const [registry, caps] = await Promise.all([api('registry'), api('capabilities')]);
    if (signal.aborted || version !== revision) return;
    const categories = { Rules: registry.rules ? [{ ...registry.rules, name: 'AGENTS.md' }] : [],
      Skills: registry.skills?.groups || [], MCP: Object.entries(registry.mcp || {}).map(([name, item]) => ({ ...item, name })),
      Plugins: registry.plugins || [] };
    if (registry.hub?.enabled) categories.MCP.push({ name: 'agent-hub', targets: names });
    const matrix = Object.entries(categories).map(([key, items]) => el('tr', '', el('th', '', key), names.map(h => {
      const list = items.filter(item => item.targets?.includes(h)).map(item => item.name);
      return el('td', '', list.length ? list.join('、') : small('未启用'));
    })));
    const table = el('table', '', el('thead', '', el('tr', '', el('th', '', '资产'), names.map(h => el('th', '', HARNESSES[h])))),
      el('tbody', '', matrix));
    const entries = names.map(h => {
      const item = caps[h];
      const content = Object.entries({ MCP: item.mcp, Plugins: item.plugins, Skills: item.skills?.map(s => s.name) })
        .map(([type, list]) => el('details', 'catalog', el('summary', '', type + ' · ' + (list?.length || 0)),
          el('p', '', list?.join('、') || '无条目')));
      return card(brand(h), content, item.error && small(item.error));
    });
    mount_view.replaceChildren(report, split(heading('清单分配'), button('编辑 registry.yaml', edit)),
      el('div', 'table-wrap', table), heading('能力目录'), el('div', 'three', entries));
  }
  async function edit() {
    const { yaml } = await api('registry?format=yaml');
    if (signal.aborted) return;
    const editor = area('YAML', yaml, 24);
    editor.className = 'editor';
    editor.spellcheck = false;
    show_modal('编辑 registry.yaml', stack(small('保存前会校验 YAML 并备份原文件。同步操作需单独执行。'), editor), '保存清单', async () => {
      await api('registry?format=yaml', 'PUT', { yaml: editor.value, original: yaml });
      drawer.close();
      note('清单已保存');
      await draw();
    }, { wide: true });
  }
  async function check(sync) {
    if (sync && !confirm('确认按已保存的清单同步资产？此操作会写入三家运行时配置，并可能替换或归档已有文件。')) return;
    report.replaceChildren(small(sync ? '正在同步…' : '正在检查…'));
    try {
      const rows = sync ? await api('registry/sync', 'POST', {}) : await api('registry/status');
      const results = rows.map(row => {
        const details = sync ? [...row.actions, ...row.warnings] : row.issues;
        const good = sync ? !row.warnings.length : row.ok;
        return el('details', { open: !good }, el('summary', '', HARNESSES[row.harness || row.name] + ' · ' +
          (good ? sync ? '同步完成' : '正常' : '需要检查')), el('pre', '', details.join('\n') || '清单与配置一致'));
      });
      report.replaceChildren(card(heading(sync ? '同步结果' : '检查结果'), results));
      if (sync) await draw();
    } catch (err) { report.replaceChildren(el('pre', 'danger', err.message)); }
  }
  mount_actions.append(button('状态检查', () => check(false), '', 'check'), button('立即同步', () => check(true), 'primary', 'refresh'));
  await draw();
}

/* === 【第 3 层】网络与健康诊断区 === */
function _health(title, description, ok) {
  return line(title, description, flex(el('i', 'lamp ' + (ok == null ? '' : ok ? 'good' : 'bad')),
    small(ok == null ? '未启用' : ok ? '正常' : '不可用')));
}

export async function network(signal) {
  const mount_view = view;
  const mount_actions = actions;
  const [{ network: config, defaults }] = await Promise.all([api('settings'), ensure_models()]);
  if (signal.aborted) return;
  const mode = pick({ follow_system: '跟随系统', manual: '手动', direct: '直连' }, config.mode || 'follow_system', '代理模式');
  const proxy = input('http://127.0.0.1:7877', config.proxy_url);
  const manual = line('代理地址', '填写 Clash HTTP 或混合端口', proxy);
  mode.onchange = () => { manual.hidden = mode.value !== 'manual'; };
  mode.onchange();
  const bypass = area('按逗号或换行分隔，例如 *.internal', String(config.no_proxy || ''), 2);
  bypass.required = false;
  const routes = {};
  const models = {};
  const fast = toggle('Codex Fast 模式', defaults.codex?.fast_mode);
  const routing = names.map(h => {
    routes[h] = pick({ proxy: '代理', direct: '直连' }, config.routes?.[h] || config.harnesses?.[h] ||
      (h === 'dsh' ? 'direct' : 'proxy'), HARNESSES[h] + ' 分流');
    return line(brand(h), '', routes[h]);
  });
  const rows = names.map(h => {
    const me = model_effort_picker(h, defaults[h]?.model || '', defaults[h]?.effort || '');
    models[h] = me;
    return line(brand(h), '', grid(field('默认模型', me.model_node), field('思考深度', me.effort_node)));
  });
  const result = stack();
  const doctor = button('运行 Doctor', async () => {
    result.replaceChildren(small('正在检查已保存的网络配置…'));
    try {
      const { system, loopback, ports, runtimes } = await api('doctor');
      const system_address = [...new Set(Object.values(system || {}))].join(' / ');
      result.replaceChildren(card(_health('系统代理', system_address || '未检测到系统代理', system ? true : null),
        ports.length ? ports.map(p => _health('代理端口', p.address, p.reachable)) : _health('代理端口', '当前配置不使用代理', null),
        _health('本地回环', '127.0.0.1', loopback), names.map(h =>
          _health(HARNESSES[h] + (h === 'antigravity' ? ' · agy CLI' : ''), runtimes[h].bin, runtimes[h].exists))));
    } catch (err) { result.replaceChildren(el('pre', 'danger', err.message)); }
  }, '', 'pulse');
  mount_actions.append(button('保存设置', async () => {
    const url = URL.parse(proxy.value.trim());
    if (mode.value === 'manual' && (!url || !['http:', 'https:'].includes(url.protocol))) {
      throw new Error('请填写 HTTP 或 HTTPS 代理地址');
    }
    const next = { ...defaults };
    const route = {};
    for (const h of names) {
      next[h] = { ...defaults[h], model: models[h].model() || undefined, effort: models[h].effort() || undefined };
      route[h] = routes[h].value;
    }
    next.codex.fast_mode = fast.firstChild.checked;
    const network = { ...config, mode: mode.value, proxy_url: proxy.value.trim(), routes: route, no_proxy: bypass.value.trim() };
    await _save({ network, defaults: next });
    result.replaceChildren();
  }, 'primary'));
  mount_view.replaceChildren(heading('Clash 代理'), card(line('代理模式', '直连模式会清除所有运行时的代理变量。', mode), manual, routing),
    card(field('NO_PROXY 附加列表', bypass), small('localhost、127.0.0.1、::1、私网地址段和 <local> 始终直连。')),
    heading('运行时默认值'), card(rows, line('优先服务', '仅影响 Codex 的服务层级。', fast)),
    split(heading('健康诊断'), doctor), result);
}
