/** 验证 SQLite 持久化及事务。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { open_db, data_dir } from '../hub/db.mjs';
import { temp_dir } from './helpers.mjs';

test('WAL、CRUD、事务回滚、重开与关联查询', t => {
  const home = temp_dir(t);
  const previous = process.env.AGENT_HUB_HOME;
  process.env.AGENT_HUB_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_HUB_HOME;
    else process.env.AGENT_HUB_HOME = previous;
  });
  assert.equal(data_dir(), home);
  const db = open_db();
  try {
    assert.equal(db.sql.prepare('pragma journal_mode').get().journal_mode, 'wal');
    assert.equal(db.sql.prepare('pragma busy_timeout').get().timeout, 5000);
    const swarm = db.swarms.create({ title: 'test' });
    const row = db.tasks.create({ swarm_id: swarm.id, call_chain_json: ['codex'], fast_mode: false });
    db.tasks.update(row.id, { status: 'running' });
    assert.equal(db.tasks.list({ swarm_id: swarm.id })[0].status, 'running');
    assert.throws(() => db.tasks.update(row.id, { status: 'invalid' }));
    const event = db.task_events.create({ task_id: row.id, type: 'progress' });
    assert.equal(db.task_events.delete(event.id), 1);
    db.approvals.create({ task_id: row.id, kind: 'file', target: 'a' });
    db.swarm_messages.create({ swarm_id: swarm.id, content: '进度' });
    db.sessions.create({ harness: 'codex', external_id: 'x', last_task_id: row.id });
    db.settings.set('demo', { v: 1 });
    assert.throws(() => db.transaction(() => {
      db.settings.delete('demo');
      db.tasks.create({ 'bad;': 'field' });
    }));
  } finally { db.close(); }
  const reopened = open_db(home);
  try {
    assert.equal(reopened.settings.get('demo').v, 1);
    assert.equal(reopened.swarm_messages.list()[0].content, '进度');
    assert.equal(reopened.approvals.list()[0].status, 'pending');
    assert.equal(reopened.sessions.list()[0].last_task_id, reopened.tasks.list()[0].id);
    assert.deepEqual(reopened.tasks.list()[0].call_chain_json, ['codex']);
    assert.equal(reopened.tasks.list()[0].fast_mode, false);
  } finally { reopened.close(); }
});
