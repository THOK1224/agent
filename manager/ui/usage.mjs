/**
 *******************************************************************************
 * @file  usage.mjs
 * @brief 「用量管理」视图：三家 Harness 独立额度/余额进度条 + 按日期窗口 Token 统计
 *******************************************************************************
 */
import { actions, view, api, run, el, note, button, flex, split, stack, small, card, heading, brand, time } from './common.mjs';

function _fmt_num(n) {
  const v = Number(n || 0);
  if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + ' 万';
  return v.toLocaleString('zh-CN');
}

function _quota_bar(label, pct, subtext) {
  const valid = typeof pct === 'number' && Number.isFinite(pct);
  const clamped = valid ? Math.max(0, Math.min(100, pct)) : 0;
  const cls = !valid ? '' : clamped <= 15 ? 'low' : clamped <= 35 ? 'warn' : 'ok';
  return el('div', 'usage-meter',
    split(el('span', 'usage-meter-label', label), el('strong', 'usage-meter-val ' + cls, valid ? clamped.toFixed(1) + '%' : '暂无')),
    el('div', 'usage-bar', el('div', { className: 'usage-bar-fill ' + cls, style: `width:${clamped}%` })),
    subtext && small(subtext),
  );
}

function _stat_grid(pairs) {
  return el('div', 'usage-stats', pairs.map(([label, value]) =>
    el('div', 'usage-stat', small(label), el('strong', '', value))));
}

function _daily_table(rows, extra_col = null) {
  if (!rows?.length) return small('所选时间窗口内暂无本地 Token 记录。');
  const head_cells = ['日期', '总 Token', '输入', '缓存', '输出'];
  if (extra_col) head_cells.push(extra_col.label);
  return el('details', 'usage-daily',
    el('summary', '', `按日明细（${rows.length} 天）`),
    el('div', 'table-wrap',
      el('table', '',
        el('thead', '', el('tr', '', head_cells.map(h => el('th', '', h)))),
        el('tbody', '', rows.map(r => el('tr', '',
          el('td', '', r.day),
          el('td', '', _fmt_num(r.total)),
          el('td', '', _fmt_num(r.input)),
          el('td', '', _fmt_num(r.cached)),
          el('td', '', _fmt_num(r.output)),
          extra_col ? el('td', '', extra_col.format(r)) : null,
        ))))));
}

function _codex_card(data, range_label) {
  const q5 = data.quotas?.window_5h;
  const qw = data.quotas?.window_weekly;
  const q5_sub = q5?.resets_at ? (q5.expired ? '已过重置时间，等待新会话刷新' : `${time(q5.resets_at)} 重置`) : '暂无 5h 窗口数据';
  const qw_sub = qw?.resets_at ? (qw.expired ? '已过重置时间，等待新会话刷新' : `${time(qw.resets_at)} 重置`) : '暂无周窗口数据';
  return card(
    split(brand('codex'), data.quota_updated_at ? small('更新于 ' + time(data.quota_updated_at)) : small('仅本地记录')),
    el('div', 'usage-quotas',
      _quota_bar('5 小时剩余额度', q5?.remaining_percent, q5_sub),
      _quota_bar('周剩余额度', qw?.remaining_percent, qw_sub),
    ),
    el('div', 'usage-divider'),
    split(el('strong', '', `${range_label} Token 用量`), small(`历史总计 ${_fmt_num(data.total_usage?.display_total)}`)),
    _stat_grid([
      ['总 Token', _fmt_num(data.window_usage?.total)],
      ['输入', _fmt_num(data.window_usage?.input)],
      ['缓存命中', _fmt_num(data.window_usage?.cached)],
      ['输出', _fmt_num(data.window_usage?.output)],
    ]),
    _daily_table(data.daily),
  );
}

function _antigravity_card(data, range_label) {
  const pools = data.quota_pools || [];
  const plan = data.plan;
  const pool_nodes = pools.length
    ? pools.map((p, idx) => _quota_bar(
        pools.length === 1 ? '剩余额度（5h / 周池）' : `模型池 ${idx + 1} · ${p.label}`,
        p.remaining_percent,
        p.reset_time ? `${time(p.reset_time)} 重置 · ${p.models.slice(0, 3).join(' / ')}` : p.models.join(' / '),
      ))
    : [small('暂无模型池配额快照')];
  const credits_info = plan && (plan.prompt_credits || plan.flow_credits)
    ? small(`Prompt Credits: ${plan.prompt_credits?.available ?? '-'} / ${plan.prompt_credits?.monthly ?? '-'} · Flow Credits: ${plan.flow_credits?.available ?? '-'} / ${plan.flow_credits?.monthly ?? '-'}`)
    : null;
  return card(
    split(brand('antigravity'), plan?.name ? el('span', 'pill', plan.name) : small('仅本地记录')),
    el('div', 'usage-quotas', ...pool_nodes, credits_info),
    el('div', 'usage-divider'),
    split(el('strong', '', `${range_label} Token 用量`), small(`历史总计 ${_fmt_num(data.total_usage?.total)}`)),
    _stat_grid([
      ['总 Token', _fmt_num(data.window_usage?.total)],
      ['输入', _fmt_num(data.window_usage?.input)],
      ['缓存命中', _fmt_num(data.window_usage?.cached)],
      ['输出', _fmt_num(data.window_usage?.output)],
    ]),
    small(`参考成本：窗口 $${Number(data.window_usage?.cost_usd || 0).toFixed(2)} · 累计 $${Number(data.total_usage?.cost_usd || 0).toFixed(2)}`),
    _daily_table(data.daily, { label: '参考费用', format: r => '$' + Number(r.cost_usd || 0).toFixed(2) }),
  );
}

function _dsh_card(data, range_label) {
  const balances = data.balances || [];
  const bal_nodes = balances.length
    ? balances.map(b => el('div', 'usage-balance',
        small(b.display_name),
        el('div', 'usage-balance-val',
          el('strong', '', b.currency === 'CNY' ? `¥${b.total_balance}` : `${b.total_balance} ${b.currency}`),
          el('span', 'pill', b.currency)),
        b.updated_at && small('快照时间 ' + time(b.updated_at))))
    : [small('暂无钱包余额快照（可在 DSH 桌面端刷新余额）')];
  return card(
    split(brand('dsh'), small('DeepSeek 钱包与账本')),
    el('div', 'usage-quotas', ...bal_nodes),
    el('div', 'usage-divider'),
    split(el('strong', '', `${range_label} Token 用量`), small(`历史总计 ${_fmt_num(data.total_usage?.total)}`)),
    _stat_grid([
      ['总 Token', _fmt_num(data.window_usage?.total)],
      ['输入', _fmt_num(data.window_usage?.input)],
      ['缓存读写', _fmt_num(data.window_usage?.cached)],
      ['输出', _fmt_num(data.window_usage?.output)],
    ]),
    small(`调用次数：窗口 ${data.window_usage?.calls || 0} 次 · 累计 ${data.total_usage?.calls || 0} 次 · 窗口估算 ¥${Number(data.window_usage?.cost || 0).toFixed(3)}`),
    _daily_table(data.daily, { label: '估算花费', format: r => '¥' + Number(r.cost || 0).toFixed(3) }),
  );
}

/**
 * @brief  渲染「用量管理」视图
 */
export function usage_view(signal) {
  const mount_view = view;
  const mount_actions = actions;
  const now_day = new Date().toISOString().slice(0, 10);
  let cur_window = 'today';
  let custom_from = now_day;
  let custom_to = now_day;

  const seg = el('div', 'usage-seg');
  const from_in = el('input', { type: 'date', value: custom_from, className: 'usage-date' });
  const to_in = el('input', { type: 'date', value: custom_to, className: 'usage-date' });
  const custom_bar = el('div', 'usage-custom', from_in, el('span', '', '至'), to_in,
    button('查询', () => {
      custom_from = from_in.value || now_day;
      custom_to = to_in.value || now_day;
      run(() => load(false));
    }, 'primary'));
  custom_bar.hidden = true;

  const body = stack(small('正在读取三家本地用量与额度记录…'));
  const refresh_btn = button('刷新数据', () => load(true).then(() => note('已刷新用量与额度')), '', 'refresh');
  mount_actions.append(refresh_btn);

  function render_seg() {
    seg.replaceChildren(...[
      ['today', '本日'],
      ['week', '本周'],
      ['month', '本月'],
      ['all', '总用量'],
      ['custom', '自定义'],
    ].map(([k, label]) => button(label, () => {
      cur_window = k;
      custom_bar.hidden = k !== 'custom';
      render_seg();
      if (k !== 'custom') return load(false);
    }, cur_window === k ? 'primary' : 'ghost')));
  }

  async function load(force = false) {
    const params = new URLSearchParams({ window: cur_window });
    if (cur_window === 'custom') {
      params.set('from', from_in.value || custom_from);
      params.set('to', to_in.value || custom_to);
    }
    if (force) params.set('refresh', '1');
    const report = await api('usage?' + params.toString());
    if (signal.aborted) return;
    const label = report.range?.label || '本日';
    body.replaceChildren(
      el('div', 'usage-meta', small(`当前窗口：${label}${report.range?.from ? `（${report.range.from} ~ ${report.range.to}）` : ''} · 三家 Token 独立统计，互不合并`)),
      el('div', 'usage-grid',
        _codex_card(report.codex, label),
        _antigravity_card(report.antigravity, label),
        _dsh_card(report.dsh, label),
      ),
    );
  }

  render_seg();
  mount_view.append(el('div', 'usage-toolbar', seg, custom_bar), body);
  run(() => load(false));
}
