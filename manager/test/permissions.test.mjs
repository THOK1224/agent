/** 策略优先级、挂起与持久化。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { open_db } from '../hub/db.mjs';
import { create_permissions, evaluate_permission } from '../hub/permissions.mjs';
import { temp_dir } from './helpers.mjs';

test('档位、范围、glob、前缀、正则、deny 优先', () => {
  const config = { default: 'fast', harnesses: { codex: 'default' }, workspaces: { [process.cwd()]: 'strict' }, rules: [] };
  const file = { kind: 'file', operation: 'read', target: 'src/a.js', harness: 'codex' };
  assert.equal(evaluate_permission(config, file), 'allow');
  assert.equal(evaluate_permission(config, { ...file, operation: 'write' }), 'ask');
  assert.equal(evaluate_permission(config, { ...file, cwd: process.cwd() }), 'ask');
  assert.equal(evaluate_permission(config, { kind: 'command', target: 'x' }), 'allow');
  config.rules.push({ category: 'file', pattern: 'src/a.js', action: 'allow' },
    { category: 'file', pattern: 'src/**', action: 'ask' });
  assert.equal(evaluate_permission(config, file), 'allow');
  config.rules.push({ category: 'file', pattern: '/\\.js$/', action: 'deny' });
  assert.equal(evaluate_permission(config, file), 'deny');
  config.rules.push({ category: 'command', pattern: 'git', action: 'deny' });
  assert.equal(evaluate_permission(config, { kind: 'command', target: 'git push' }), 'deny');
  assert.equal(evaluate_permission({}, { kind: 'mcp', target: 'external/x' }), 'ask');
});

test('无超时、多审批唤醒、allow_always 精确授权及取消', async t => {
  const home = temp_dir(t);
  const db = open_db(home);
  const events = [];
  const queue = create_permissions(db, type => events.push(type));
  const task_id = db.tasks.create({ status: 'running', cwd: home }).id;
  const req = { task_id, cwd: home, harness: 'codex', kind: 'command', target: 'git status' };
  const first = queue.authorize(req);
  const second = queue.authorize({ ...req, target: 'another' });
  assert.equal(await Promise.race([first, sleep(60, 'pending')]), 'pending');
  const [a, b] = db.approvals.list();
  queue.resolveApproval(a.id, 'allow_always');
  assert.equal(await first, 'allow_always');
  assert.equal(db.tasks.get(task_id).status, 'waiting_approval');
  queue.resolveApproval(b.id, 'deny');
  assert.equal(await second, 'deny');
  assert.equal(db.tasks.get(task_id).status, 'running');
  assert.throws(() => queue.resolveApproval(a.id, 'deny'));
  db.close();
  const next = open_db(home);
  try {
    const reopened = create_permissions(next);
    assert.equal(await reopened.authorize(req), 'allow_once');
    const wait = reopened.authorize({ ...req, target: 'git status --short' });
    reopened.cancelTaskApprovals(task_id);
    assert.equal(await wait, 'cancelled');
    assert.equal(next.approvals.list().at(-1).status, 'cancelled');
    assert.ok(events.includes('approval.created') && events.includes('approval.resolved'));
  } finally { next.close(); }
});
