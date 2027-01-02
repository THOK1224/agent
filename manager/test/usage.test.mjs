/** 用量管理三家独立解析、时间窗口过滤与 Antigravity gitFolder 路径匹配测试。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { get_usage_report, resolve_window } from '../hub/usage.mjs';
import { project_id_for } from '../hub/runners/antigravity.mjs';
import { temp_dir, write } from './helpers.mjs';

test('时间窗口计算：today / week / month / custom / all', () => {
  const now = new Date('2027-01-06T12:00:00'); // 周三
  assert.deepEqual(resolve_window('today', '', '', now), { window: 'today', from: '2027-01-06', to: '2027-01-06', label: '本日' });
  assert.equal(resolve_window('week', '', '', now).from, '2027-01-04');
  assert.equal(resolve_window('month', '', '', now).from, '2027-01-01');
  assert.deepEqual(resolve_window('custom', '2027-01-05', '2027-01-02', now), { window: 'custom', from: '2027-01-02', to: '2027-01-05', label: '2027-01-02 ~ 2027-01-05' });
  assert.equal(resolve_window('all', '', '', now).from, null);
});

test('Codex、Antigravity、DSH 独立解析额度、余额与分窗口 Token', t => {
  const home = temp_dir(t);
  const codex_home = path.join(home, 'codex');
  const agy_home = path.join(home, 'gemini');
  const dsh_home = path.join(home, 'dsh');

  // Codex 两天 token_count 与最新 5h/周额度
  const s1 = [
    JSON.stringify({ timestamp: '2027-01-01T10:00:00Z', type: 'event_msg', payload: { type: 'token_count',
      info: { last_token_usage: { total_tokens: 1000, input_tokens: 800, cached_input_tokens: 200, output_tokens: 200 },
        total_token_usage: { total_tokens: 1000, input_tokens: 800, cached_input_tokens: 200, output_tokens: 200 } },
      rate_limits: { limit_id: 'codex', primary: { used_percent: 25, window_minutes: 300, resets_at: 2000000000 },
        secondary: { used_percent: 40, window_minutes: 10080, resets_at: 2000100000 } } } }),
    JSON.stringify({ timestamp: '2027-01-02T10:00:00Z', type: 'event_msg', payload: { type: 'token_count',
      info: { last_token_usage: { total_tokens: 500, input_tokens: 400, cached_input_tokens: 100, output_tokens: 100 },
        total_token_usage: { total_tokens: 1500, input_tokens: 1200, cached_input_tokens: 300, output_tokens: 300 } } } }),
  ].join('\n') + '\n';
  write(path.join(codex_home, 'sessions/2027/01/01/a.jsonl'), s1);
  write(path.join(codex_home, 'codex-meter/usage.json'), { seg1: 2000 });

  // Antigravity 配额与按日用量
  write(path.join(agy_home, 'antigravity/token_history_snapshot_cache_v1.json'), {
    out: {
      planStatus: { tierName: 'Google AI Pro', promptCredits: { available: 500, monthly: 50000 } },
      cascadeModelConfigs: [{ label: 'Gemini Neon (High)', quotaInfo: { remainingFraction: 0.75, resetTime: '2027-01-03T00:00:00Z' } }],
    },
  });
  write(path.join(agy_home, 'antigravity/token_usage_archive_v2.json'), {
    dailyMapBySource: {
      all: {
        '2027-01-01': { total: 10000, input: 3000, output: 1000, cache: 6000, steps: 5, costUSD: 0.5 },
        '2027-01-02': { total: 5000, input: 2000, output: 500, cache: 2500, steps: 2, costUSD: 0.2 },
      },
    },
  });

  // DSH 钱包余额与分日账本
  write(path.join(dsh_home, 'dsh-usage/provider-snapshots.json'), {
    providers: { 'deepseek-account': { displayName: 'DeepSeek Account', balance: { currency: 'CNY', totalBalance: '49.78', updatedAt: 1798560925314 } } },
  });
  write(path.join(dsh_home, 'dsh-usage/usage-ledger.json'), {
    days: {
      '2027-01-01': { 'deepseek-account': { 'deepseek-flash': { inputTokens: 100, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 0, calls: 2, cost: 0.1 } } },
      '2027-01-02': { 'deepseek-account': { 'deepseek-flash': { inputTokens: 300, outputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 0, reasoningTokens: 0, calls: 3, cost: 0.2 } } },
    },
  });

  const registry = { harnesses: { codex: { home: codex_home }, antigravity: { home: agy_home }, dsh: { home: dsh_home } } };
  const today = get_usage_report(registry, { window: 'today', now: '2027-01-02T12:00:00Z' });
  assert.equal(today.codex.quotas.window_5h.remaining_percent, 75);
  assert.equal(today.codex.quotas.window_weekly.remaining_percent, 60);
  assert.equal(today.codex.window_usage.total, 500);
  assert.equal(today.codex.total_usage.total, 1500);
  assert.equal(today.codex.total_usage.display_total, 2000);

  assert.equal(today.antigravity.quota_pools[0].remaining_percent, 75);
  assert.equal(today.antigravity.window_usage.total, 5000);
  assert.equal(today.antigravity.total_usage.total, 15000);

  assert.equal(today.dsh.balances[0].total_balance, '49.78');
  assert.equal(today.dsh.window_usage.total, 800);
  assert.equal(today.dsh.total_usage.total, 1150);

  const all = get_usage_report(registry, { window: 'all', now: '2027-01-02T12:00:00Z' });
  assert.equal(all.codex.window_usage.total, 1500);
  assert.equal(all.antigravity.window_usage.total, 15000);
  assert.equal(all.dsh.window_usage.total, 1150);
});

test('project_id_for 兼容 gitFolder.folderUri 与 Windows 大小写路径', t => {
  const agy_home = temp_dir(t);
  write(path.join(agy_home, 'config/projects/wyrm.json'), {
    id: 'wyrm-id',
    name: 'Wyrmcrown',
    projectResources: { resources: [{ gitFolder: { folderUri: 'file:///g%3A/Workspace/project/Wyrmcrown', defaultBranch: 'main' } }] },
  });
  assert.equal(project_id_for(agy_home, 'G:\\Workspace\\project\\Wyrmcrown'), 'wyrm-id');
  assert.equal(project_id_for(agy_home, 'g:\\workspace\\project\\wyrmcrown\\sub'), 'wyrm-id');
});
