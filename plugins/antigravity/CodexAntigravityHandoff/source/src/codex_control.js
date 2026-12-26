// Forward a live instruction to the detached process that owns the active Codex turn.
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';
import { hub, TERMINAL } from './hub.js';
import { refresh } from './tasks.js';

const pauseFile = id => path.join(paths.jobsDir, id, 'pause.requested');
export const pauseRequested = id => fs.existsSync(pauseFile(id));

export function setPaused(id, paused) {
  const task = controlledTask(id);
  if (task.status !== 'running' || !task.meta.pause_supported ||
      (paused ? !task.meta.turn_id || pauseRequested(id) : !task.meta.paused)) {
    throw new Error('当前状态不支持此操作，请刷新。');
  }
  if (paused) fs.writeFileSync(pauseFile(id), '', { flag: 'wx' });
  else fs.unlinkSync(pauseFile(id));
}

export function controlledTask(taskId) {
  const task = refresh(hub().getTask(taskId));
  if (task?.from_agent !== 'antigravity' || task.to_agent !== 'codex') throw new Error('Unknown Antigravity → Codex task.');
  return task;
}

export async function steer(taskId, prompt) {
  const task = controlledTask(taskId);
  if (task.status !== 'running' || !task.meta.turn_id || pauseRequested(taskId)) throw new Error('No active turn. Check task_wait first.');
  const { db } = hub();
  const expires = Date.now() + 5000;
  const { lastInsertRowid: id } = db.prepare('INSERT INTO steering(task_id,prompt,expires) VALUES(?,?,?)')
    .run(taskId, prompt, expires);
  const read = db.prepare('SELECT status,error FROM steering WHERE id=?');
  while (Date.now() < expires + 12000) {
    const row = read.get(id);
    if (row.status === 'sent') return 'Codex accepted the instruction for turn ' + task.meta.turn_id;
    if (row.error) throw new Error(row.error);
    if (row.status === 'pending' && (Date.now() > expires || TERMINAL.has(hub().getTask(taskId).status))) break;
    await sleep(150);
  }
  throw new Error('Delivery unconfirmed. Check codex_read before retrying.');
}

export function watchSteering(server, taskId, threadId, turnId) {
  const { db } = hub();
  const claim = db.prepare(`UPDATE steering SET status='sending'
    WHERE id=(SELECT id FROM steering WHERE task_id=? AND status='pending' AND expires>=? ORDER BY id LIMIT 1)
    RETURNING id,prompt`);
  const finish = db.prepare("UPDATE steering SET status=?, error=?, prompt='' WHERE id=?");
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const request = claim.get(taskId, Date.now());
      if (!request) return;
      try {
        await server.request('turn/steer', {
          threadId, expectedTurnId: turnId, input: [{ type: 'text', text: request.prompt }],
        }, 10000);
        finish.run('sent', null, request.id);
      } catch (error) {
        finish.run('failed', error.message, request.id);
      }
    } catch (error) {
      console.error('Steering queue:', error.message);
    } finally {
      busy = false;
    }
  }, 250);
  timer.unref();
  return () => clearInterval(timer);
}
