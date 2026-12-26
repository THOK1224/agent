// Offline integration tests. Only the fake Codex process sees prompts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-monitor-'));
process.env.HOME = root;
process.env.HANDOFF_HOME = path.join(root,'data');
process.env.CODEX_HOME = path.join(root,'.codex');
process.env.DUET_CODEX_BIN = fileURLToPath(new URL('fixtures/fake-codex.mjs',import.meta.url));
delete process.env.DUET_DELEGATED;
const { start_monitor } = await import('../src/monitor.js');
const { hub, TERMINAL } = await import('../src/hub.js');
const { delegate, followUp, describe } = await import('../src/tasks.js');
const { server,url } = await start_monitor();
const base = new URL(url).origin;
const headers = { authorization:'Bearer '+new URL(url).hash.slice(1), origin:base, 'content-type':'application/json' };
const options = { from:'antigravity', to:'codex', desktop:true, cwd:root, backend:'app-server',
  model:'gpt-other', effort:'high', prompt:'hello', title:'<b>测试</b>' };

after(async () => {
  server.close();
  hub().close();
  await sleep(350);
  fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:250});
});

async function wait(id, predicate = t => TERMINAL.has(t.status)) {
  for (let n=0; n<160; n++) {
    const task = hub().getTask(id);
    if (predicate(task)) return task;
    if (TERMINAL.has(task.status)) throw new Error(describe(task));
    await sleep(100);
  }
  throw new Error(describe(hub().getTask(id)));
}

async function control(id,action,prompt) {
  const res = await fetch(base+'/control',{method:'POST',headers,body:JSON.stringify({id,action,prompt})});
  const reply = await res.json();
  assert.equal(res.status,200,reply.message);
}

function starts(id) {
  return fs.readFileSync(path.join(root,'data','jobs',id,'events.jsonl'),'utf8').split('"turn/started"').length - 1;
}

test('monitor rejects missing keys and foreign origins',async () => {
  assert.equal((await fetch(base+'/state')).status,403);
  assert.equal((await fetch(base+'/control',{method:'POST',headers:{...headers,origin:'https://invalid.example'}})).status,403);
  assert.equal((await fetch(base+'/state',{headers})).status,200);
});

test('monitor steers, interrupts, and resumes once in the same thread',async () => {
  const {id} = await delegate({...options,prompt:'SLOW'});
  const original = await wait(id,t=>t.meta.turn_id);
  await control(id,'steer','extra');
  await control(id,'pause');
  await wait(id,t=>t.meta.paused);
  const state = await (await fetch(base+'/state?id='+id,{headers})).json();
  assert.equal(state.task.state,'paused');
  assert.equal(state.history[0].prompt,'SLOW');
  await control(id,'resume');
  const done = await wait(id);
  assert.equal(done.status,'done',done.error);
  assert.equal(done.external_id,original.external_id);
  assert.equal(starts(id),2);
});

test('a transient writer releases, one turn gets sent, with original model and ID',async () => {
  const first = await wait((await delegate(options)).id);
  process.env.FAKE_WRITER='transient';
  const {id} = await followUp({from:'antigravity',taskId:first.id,prompt:'continue'});
  const pending = await wait(id,t=>t.meta.writer_until);
  assert.match(describe(pending),/WAITING_WRITER/);
  await assert.rejects(followUp({from:'antigravity',taskId:first.id,prompt:'duplicate'}),/Thread busy/);
  const result = await wait(id);
  assert.equal(result.status,'done',result.error);
  assert.match(result.result,/resume=fake-thread-1 model=gpt-other effort=high/);
  assert.equal(starts(id),1);
  const state = await (await fetch(base+'/state?id='+id,{headers})).json();
  assert.equal(state.history.length,2);
  assert.ok(state.items.some(i=>i.body.includes('FAKE RESULT')));
  assert.equal(state.task.until,false);
});

test('change during the wait and user cancellation both prevent dispatch',async () => {
  const first = await wait((await delegate(options)).id);
  process.env.FAKE_WRITER='changed';
  const change = await followUp({from:'antigravity',taskId:first.id,prompt:'stale'});
  assert.match((await wait(change.id)).error,/THREAD_CHANGED/);
  assert.equal(starts(change.id),0);
  process.env.FAKE_WRITER='held';
  const {id} = await followUp({from:'antigravity',taskId:first.id,prompt:'cancel'});
  await wait(id,t=>t.meta.writer_until);
  await control(id,'stop');
  assert.equal((await wait(id)).status,'cancelled');
  assert.equal(starts(id),0);
});
