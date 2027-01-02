/**
 *******************************************************************************
 * @file  usage.mjs
 * @brief 三家 Harness 独立额度、余额与分窗口 Token 用量统计（纯本地只读）
 *******************************************************************************
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { data_dir } from './db.mjs';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CODEX_CACHE = new Map(); // filePath -> parsed state
let CODEX_CACHE_LOADED = false;

function _codex_cache_file(cache_home) {
  return path.join(cache_home || data_dir(), 'cache', 'codex-usage-index.json');
}

function _load_codex_cache(cache_home) {
  if (CODEX_CACHE_LOADED) return;
  CODEX_CACHE_LOADED = true;
  const saved = _read_json(_codex_cache_file(cache_home), null);
  if (saved && typeof saved === 'object') {
    for (const [k, v] of Object.entries(saved)) CODEX_CACHE.set(k, v);
  }
}

function _save_codex_cache(cache_home) {
  try {
    const file = _codex_cache_file(cache_home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const obj = Object.fromEntries(CODEX_CACHE.entries());
    fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
  } catch { /* 持久化缓存失败不影响主查询 */ }
}

function _fmt_local_day(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function _read_json(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

/**
 * @brief  根据 window 参数计算本地日期范围 [from, to]
 */
export function resolve_window(window_name = 'today', from = '', to = '', now = new Date()) {
  const today = _fmt_local_day(now);
  switch (window_name) {
    case 'all':
      return { window: 'all', from: null, to: null, label: '总用量' };
    case 'week': {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dow = (start.getDay() + 6) % 7; // 周一为 0
      start.setDate(start.getDate() - dow);
      return { window: 'week', from: _fmt_local_day(start), to: today, label: '本周' };
    }
    case 'month': {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      return { window: 'month', from: _fmt_local_day(start), to: today, label: '本月' };
    }
    case 'custom': {
      const f = DAY_RE.test(String(from || '')) ? String(from) : today;
      const t = DAY_RE.test(String(to || '')) ? String(to) : today;
      return f <= t
        ? { window: 'custom', from: f, to: t, label: `${f} ~ ${t}` }
        : { window: 'custom', from: t, to: f, label: `${t} ~ ${f}` };
    }
    case 'today':
    default:
      return { window: 'today', from: today, to: today, label: '本日' };
  }
}

function _in_range(day, range) {
  if (!DAY_RE.test(day)) return false;
  if (range.window === 'all') return true;
  if (range.from && day < range.from) return false;
  if (range.to && day > range.to) return false;
  return true;
}

/* ============================================================================
 *
 * 【第 1 层】Codex 流式解析（5h / 周额度 + 按日独立 Token）
 *
 * ==========================================================================*/

function _walk_jsonl(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) _walk_jsonl(full, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(full);
        out.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* 忽略已删除文件 */ }
    }
  }
  return out;
}

function _day_from_path(file, fallback_ms) {
  const m = /[\\/](\d{4})[\\/](\d{2})[\\/](\d{2})[\\/]/.exec(file);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return _fmt_local_day(new Date(fallback_ms || Date.now()));
}

function _apply_codex_line(state, raw) {
  if (!raw.includes('"token_count"') && !raw.includes('"session_meta"')) return;
  if (raw.length > 2 * 1024 * 1024) return;
  let obj;
  try { obj = JSON.parse(raw); }
  catch { return; }
  const data = obj?.payload;
  if (!data) return;

  if (obj.type === 'session_meta') {
    if (data.forked_from_id || data.history_base?.thread_id) state.inherited = true;
    return;
  }
  if (obj.type !== 'event_msg' || data.type !== 'token_count') return;

  const ts_day = obj.timestamp ? _fmt_local_day(new Date(obj.timestamp)) : state.day;
  const info = data.info;
  if (info) {
    const last = info.last_token_usage || {};
    const total = info.total_token_usage || {};
    const cum_total = Number(total.total_tokens);
    const last_total = Number(last.total_tokens);
    const has_cum = Number.isFinite(cum_total) && cum_total > 0;
    const has_last = Number.isFinite(last_total) && last_total >= 0;

    if (has_cum && (!state.inherited || state.has_total || has_last)) {
      if (!state.has_total && state.inherited) state.baseline = Math.max(0, cum_total - (has_last ? last_total : 0));
      const next_tokens = Math.max(state.tokens, cum_total - state.baseline);
      const delta_total = Math.max(0, next_tokens - state.tokens);
      if (delta_total > 0) {
        state.tokens = next_tokens;
        const d_in = Math.max(0, Number(total.input_tokens || 0) - state.cum_in);
        const d_ca = Math.max(0, Number(total.cached_input_tokens || 0) - state.cum_ca);
        const d_out = Math.max(0, Number(total.output_tokens || 0) - state.cum_out);
        if (total.input_tokens != null) state.cum_in = Math.max(state.cum_in, Number(total.input_tokens));
        if (total.cached_input_tokens != null) state.cum_ca = Math.max(state.cum_ca, Number(total.cached_input_tokens));
        if (total.output_tokens != null) state.cum_out = Math.max(state.cum_out, Number(total.output_tokens));
        const bucket = state.days[ts_day] || (state.days[ts_day] = { total: 0, input: 0, cached: 0, output: 0 });
        bucket.total += delta_total;
        bucket.input += state.has_total ? d_in : Math.min(delta_total, Number(last.input_tokens || d_in));
        bucket.cached += state.has_total ? d_ca : Math.min(delta_total, Number(last.cached_input_tokens || d_ca));
        bucket.output += state.has_total ? d_out : Math.min(delta_total, Number(last.output_tokens || d_out));
      }
      state.has_total = true;
    }
  }

  const limits = data.rate_limits;
  if (limits && (!limits.limit_id || limits.limit_id === 'codex')) {
    const slots = [limits.primary, limits.secondary].filter(Boolean);
    const short_q = slots.find(q => q.window_minutes === 300);
    const weekly_q = slots.find(q => q.window_minutes === 10080);
    if (short_q || weekly_q) {
      const ts = obj.timestamp ? Date.parse(obj.timestamp) : 0;
      if (ts >= (state.quota_at || 0)) {
        state.quota_at = ts;
        state.short_quota = short_q || state.short_quota;
        state.weekly = weekly_q || state.weekly;
      }
    }
  }
}

function _scan_codex_file(info, force = false) {
  let state = !force ? CODEX_CACHE.get(info.full) : null;
  if (state && state.size === info.size && state.mtimeMs === info.mtimeMs) return state;
  if (!state || info.size < state.offset) {
    state = {
      size: 0, mtimeMs: 0, offset: 0,
      day: _day_from_path(info.full, info.mtimeMs),
      inherited: false, has_total: false, baseline: 0,
      tokens: 0, cum_in: 0, cum_ca: 0, cum_out: 0,
      days: {}, quota_at: 0, short_quota: null, weekly: null,
    };
  }
  const fd = fs.openSync(info.full, 'r');
  try {
    const chunk_size = 64 * 1024;
    const buf = Buffer.allocUnsafe(chunk_size);
    let pos = state.offset;
    let carry = Buffer.alloc(0);
    while (pos < info.size) {
      const to_read = Math.min(chunk_size, info.size - pos);
      const read = fs.readSync(fd, buf, 0, to_read, pos);
      if (read <= 0) break;
      pos += read;
      const slice = buf.subarray(0, read);
      // 跳过完全不包含 token_count/session_meta 的大数据块以保持毫秒级扫描
      if (carry.length === 0 && !slice.includes('token_count') && !slice.includes('session_meta')) {
        const last_nl = slice.lastIndexOf(10);
        if (last_nl >= 0) carry = Buffer.from(slice.subarray(last_nl + 1));
        continue;
      }
      const data = carry.length ? Buffer.concat([carry, slice]) : slice;
      let start = 0;
      for (let idx = data.indexOf(10, start); idx >= 0; idx = data.indexOf(10, start)) {
        const line = data.subarray(start, idx).toString('utf8');
        start = idx + 1;
        _apply_codex_line(state, line);
      }
      carry = Buffer.from(data.subarray(start));
      if (carry.length > 4 * 1024 * 1024) carry = Buffer.alloc(0);
    }
    state.offset = pos - carry.length;
    state.size = info.size;
    state.mtimeMs = info.mtimeMs;
    CODEX_CACHE.set(info.full, state);
    return state;
  } finally {
    fs.closeSync(fd);
  }
}

function _format_codex_quota(slot, now_ms) {
  if (!slot || typeof slot.used_percent !== 'number') return null;
  const reset_ms = slot.resets_at ? slot.resets_at * 1000 : null;
  const expired = Boolean(reset_ms && reset_ms <= now_ms);
  return {
    remaining_percent: expired ? null : Math.max(0, Math.min(100, Math.round((100 - slot.used_percent) * 10) / 10)),
    used_percent: Math.round(slot.used_percent * 10) / 10,
    resets_at: reset_ms ? new Date(reset_ms).toISOString() : null,
    expired,
    window_minutes: slot.window_minutes,
  };
}

function _read_codex(home, range, { refresh = false, now_ms = Date.now(), cache_home } = {}) {
  const persist = Boolean(cache_home);
  if (persist) _load_codex_cache(cache_home);
  const files = _walk_jsonl(path.join(home, 'sessions')).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const by_day = new Map();
  let total_all = { total: 0, input: 0, cached: 0, output: 0, sessions: 0 };
  let latest_quota = { at: 0, short_quota: null, weekly: null };
  let dirty = false;

  for (const info of files) {
    const prev = CODEX_CACHE.get(info.full);
    let state;
    try { state = _scan_codex_file(info, refresh); }
    catch { continue; }
    if (!prev || prev.size !== state.size || prev.mtimeMs !== state.mtimeMs || refresh) dirty = true;
    if (state.quota_at >= latest_quota.at && (state.short_quota || state.weekly)) {
      latest_quota = { at: state.quota_at, short_quota: state.short_quota, weekly: state.weekly };
    }
    if (state.tokens > 0) total_all.sessions += 1;
    for (const [day, val] of Object.entries(state.days)) {
      total_all.total += val.total;
      total_all.input += val.input;
      total_all.cached += val.cached;
      total_all.output += val.output;
      const acc = by_day.get(day) || { day, total: 0, input: 0, cached: 0, output: 0 };
      acc.total += val.total;
      acc.input += val.input;
      acc.cached += val.cached;
      acc.output += val.output;
      by_day.set(day, acc);
    }
  }

  if (persist && dirty) _save_codex_cache(cache_home);

  const ledger = _read_json(path.join(home, 'codex-meter', 'usage.json'), null);
  let ledger_total = null;
  if (ledger && typeof ledger === 'object') {
    ledger_total = Object.values(ledger).reduce((s, v) => s + (Number.isFinite(Number(v)) ? Number(v) : 0), 0);
  }

  const days = [...by_day.values()].filter(d => _in_range(d.day, range)).sort((a, b) => b.day.localeCompare(a.day));
  const win = days.reduce((s, d) => ({
    total: s.total + d.total,
    input: s.input + d.input,
    cached: s.cached + d.cached,
    output: s.output + d.output,
  }), { total: 0, input: 0, cached: 0, output: 0 });

  return {
    harness: 'codex',
    available: files.length > 0 || ledger_total != null,
    quota_updated_at: latest_quota.at ? new Date(latest_quota.at).toISOString() : null,
    quotas: {
      window_5h: _format_codex_quota(latest_quota.short_quota, now_ms),
      window_weekly: _format_codex_quota(latest_quota.weekly, now_ms),
    },
    window_usage: win,
    total_usage: {
      ...total_all,
      ledger_total,
      display_total: ledger_total && ledger_total > total_all.total ? ledger_total : total_all.total,
    },
    daily: days,
  };
}

/* ============================================================================
 *
 * 【第 2 层】Antigravity 额度与分日 Token 读取区
 *
 * ==========================================================================*/

function _read_antigravity(home, range) {
  const agy_dir = path.join(home, 'antigravity');
  const snap = _read_json(path.join(agy_dir, 'token_history_snapshot_cache_v1.json'), null);
  const archive = _read_json(path.join(agy_dir, 'token_usage_archive_v2.json'), null);
  const out = snap?.out || {};
  const plan = out.planStatus || archive?.planStatus || null;
  const daily_src = archive?.dailyMapBySource?.all || out.dailyMapBySource?.all || out.dailyMap || {};

  // 合并 modelConfigs 中的 quotaInfo（按 remainingFraction + resetTime 去重）
  const pool_map = new Map();
  for (const cfg of out.cascadeModelConfigs || []) {
    const q = cfg?.quotaInfo;
    if (!q || typeof q.remainingFraction !== 'number') continue;
    const key = `${q.remainingFraction.toFixed(6)}|${q.resetTime || ''}`;
    if (!pool_map.has(key)) {
      const label = cfg.label || cfg.modelId || '模型池';
      pool_map.set(key, {
        label: label.replace(/\s*\([^)]*\)\s*$/, ''),
        models: [label],
        remaining_percent: Math.max(0, Math.min(100, Math.round(q.remainingFraction * 1000) / 10)),
        reset_time: q.resetTime || null,
      });
    } else {
      const item = pool_map.get(key);
      if (item.models.length < 4) item.models.push(cfg.label || cfg.modelId);
    }
  }

  const all_days = [];
  const total_all = { total: 0, input: 0, cached: 0, output: 0, steps: 0, cost_usd: 0 };
  for (const [day, val] of Object.entries(daily_src)) {
    if (!DAY_RE.test(day) || !val) continue;
    const row = {
      day,
      total: Number(val.total || 0),
      input: Number(val.input || 0),
      cached: Number(val.cache || val.cacheRead || 0),
      output: Number(val.output || 0),
      steps: Number(val.steps || 0),
      cost_usd: Number(val.costUSD || 0),
    };
    total_all.total += row.total;
    total_all.input += row.input;
    total_all.cached += row.cached;
    total_all.output += row.output;
    total_all.steps += row.steps;
    total_all.cost_usd += row.cost_usd;
    all_days.push(row);
  }
  const days = all_days.filter(d => _in_range(d.day, range)).sort((a, b) => b.day.localeCompare(a.day));
  const win = days.reduce((s, d) => ({
    total: s.total + d.total,
    input: s.input + d.input,
    cached: s.cached + d.cached,
    output: s.output + d.output,
    steps: s.steps + d.steps,
    cost_usd: s.cost_usd + d.cost_usd,
  }), { total: 0, input: 0, cached: 0, output: 0, steps: 0, cost_usd: 0 });

  return {
    harness: 'antigravity',
    available: Boolean(snap || archive),
    plan: plan ? {
      name: plan.tierName || plan.planName || 'Unknown',
      email: plan.email || null,
      window_desc: plan.planSpec?.windowDescZh || null,
      prompt_credits: plan.promptCredits || null,
      flow_credits: plan.flowCredits || null,
      updated_at: plan.updatedAt || null,
    } : null,
    quota_pools: [...pool_map.values()],
    window_usage: win,
    total_usage: total_all,
    daily: days,
  };
}

/* ============================================================================
 *
 * 【第 3 层】DSH 钱包余额与分日 Token 读取区
 *
 * ==========================================================================*/

function _read_dsh(home, range) {
  const dir = path.join(home, 'dsh-usage');
  const snap = _read_json(path.join(dir, 'provider-snapshots.json'), null);
  const ledger = _read_json(path.join(dir, 'usage-ledger.json'), null);

  const balances = [];
  for (const [key, item] of Object.entries(snap?.providers || {})) {
    if (!item?.balance) continue;
    balances.push({
      provider: key,
      display_name: item.displayName || key,
      currency: item.balance.currency || 'CNY',
      total_balance: String(item.balance.totalBalance ?? '0'),
      updated_at: item.balance.updatedAt ? new Date(item.balance.updatedAt).toISOString() : null,
    });
  }

  const all_days = [];
  const total_all = { total: 0, input: 0, cached: 0, output: 0, reasoning: 0, calls: 0, cost: 0 };
  for (const [day, providers] of Object.entries(ledger?.days || {})) {
    if (!DAY_RE.test(day) || !providers) continue;
    const row = { day, total: 0, input: 0, cached: 0, output: 0, reasoning: 0, calls: 0, cost: 0 };
    for (const models of Object.values(providers)) {
      for (const m of Object.values(models || {})) {
        const inp = Number(m.inputTokens || 0);
        const out = Number(m.outputTokens || 0);
        const cr = Number(m.cacheReadTokens || 0);
        const cw = Number(m.cacheWriteTokens || 0);
        const rs = Number(m.reasoningTokens || 0);
        row.input += inp;
        row.output += out;
        row.cached += cr + cw;
        row.reasoning += rs;
        row.total += inp + out + cr + cw + rs;
        row.calls += Number(m.calls || 0);
        row.cost += Number(m.cost || 0);
      }
    }
    total_all.total += row.total;
    total_all.input += row.input;
    total_all.cached += row.cached;
    total_all.output += row.output;
    total_all.reasoning += row.reasoning;
    total_all.calls += row.calls;
    total_all.cost += row.cost;
    all_days.push(row);
  }
  const days = all_days.filter(d => _in_range(d.day, range)).sort((a, b) => b.day.localeCompare(a.day));
  const win = days.reduce((s, d) => ({
    total: s.total + d.total,
    input: s.input + d.input,
    cached: s.cached + d.cached,
    output: s.output + d.output,
    reasoning: s.reasoning + d.reasoning,
    calls: s.calls + d.calls,
    cost: s.cost + d.cost,
  }), { total: 0, input: 0, cached: 0, output: 0, reasoning: 0, calls: 0, cost: 0 });

  return {
    harness: 'dsh',
    available: Boolean(snap || ledger),
    balances,
    window_usage: win,
    total_usage: total_all,
    daily: days,
  };
}

/**
 * @brief  获取三家 Harness 各自独立的额度、余额与指定时间窗口 Token 用量报告
 */
export function get_usage_report(registry = {}, { window = 'today', from, to, refresh = false, now, cache_home } = {}) {
  const range = resolve_window(window, from, to, now ? new Date(now) : new Date());
  const codex_home = registry?.harnesses?.codex?.home || path.join(os.homedir(), '.codex');
  const agy_home = registry?.harnesses?.antigravity?.home || path.join(os.homedir(), '.gemini');
  const dsh_home = registry?.harnesses?.dsh?.home || path.join(os.homedir(), '.dsh');
  return {
    range,
    updated_at: new Date().toISOString(),
    codex: _read_codex(codex_home, range, { refresh, now_ms: now ? Date.parse(now) : Date.now(), cache_home }),
    antigravity: _read_antigravity(agy_home, range),
    dsh: _read_dsh(dsh_home, range),
  };
}
