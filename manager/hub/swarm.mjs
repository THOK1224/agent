/** Swarm 调度、仓库隔离与共享留言板。 */
import path from 'node:path';
import { repo_key } from './worktree.mjs';

export function validate_call_chain(call_chain, target, max_depth = 2) {
  if (!Array.isArray(call_chain) || !target || call_chain.some(h => typeof h !== 'string')) {
    throw new Error('无效调用链');
  }
  const next = [...call_chain, target];
  if (new Set(next).size !== next.length) throw new Error('调用链回环: ' + next.join(' -> '));
  if (call_chain.length > max_depth) throw new Error('超出调用链深度限制 ' + max_depth);
  return next;
}

export function isolate_workers(workers, cwd) {
  const grouped = new Map();
  const result = workers.map(worker => ({ ...worker, cwd: worker.cwd || cwd }));
  for (const worker of result) {
    if (!worker.allow_edits) continue;
    let key;
    try { key = repo_key(worker.cwd); }
    catch { key = path.resolve(worker.cwd); }
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(worker);
  }
  for (const group of grouped.values()) {
    if (group.length > 1) for (const worker of group) worker.isolate = true;
  }
  return result;
}

export function create_swarm(db, { dispatch, stop, validate, emit = () => {} }) {
  function get_swarm(id) {
    const swarm = db.swarms.get(id);
    if (!swarm) throw new Error('Swarm 不存在');
    return { ...swarm, workers: db.tasks.list({ swarm_id: id }) };
  }

  function refresh(id) {
    const { workers } = get_swarm(id);
    const states = workers.map(w => w.status);
    let status = 'running';
    if (states.includes('waiting_approval')) status = 'waiting_approval';
    else if (states.includes('paused')) status = 'paused';
    else if (states.every(s => ['done', 'failed', 'cancelled'].includes(s))) {
      status = states.includes('failed') ? 'failed' : states.includes('cancelled') ? 'cancelled' : 'done';
    }
    emit('swarm.updated', db.swarms.update(id, { status }));
    return get_swarm(id);
  }

  function launch_swarm(input) {
    const { cwd, title, workers, from_harness, call_chain, parent_task_id } = input;
    if (!Array.isArray(workers) || !workers.length) throw new Error('缺少 workers');
    const plans = isolate_workers(workers, cwd).map(worker => ({
      ...worker, from_harness, call_chain, parent_task_id,
    }));
    for (const plan of plans) validate?.(plan);
    const swarm = db.swarms.create({ cwd, title, created_by: from_harness, status: 'running' });
    try {
      for (const plan of plans) dispatch({ ...plan, swarm_id: swarm.id });
    } catch (err) {
      stop_swarm(swarm.id);
      throw err;
    }
    return refresh(swarm.id);
  }

  function stop_swarm(id) {
    for (const worker of get_swarm(id).workers) stop(worker.id);
    return refresh(id);
  }

  function post_board(swarm_id, { sender, role, content, task_id }) {
    get_swarm(swarm_id);
    if (!content?.trim()) throw new Error('留言不能为空');
    const row = db.swarm_messages.create({ swarm_id, sender, role, content, task_id });
    emit('swarm.message', row);
    return row;
  }

  function read_board(swarm_id) {
    get_swarm(swarm_id);
    return db.swarm_messages.list({ swarm_id });
  }

  const list_swarms = () => db.swarms.list();
  return { refresh, launch_swarm, get_swarm, list_swarms, post_board, read_board, stop_swarm,
    launchSwarm: launch_swarm, getSwarm: get_swarm, listSwarms: list_swarms,
    postBoard: post_board, readBoard: read_board, stopSwarm: stop_swarm };
}

export { validate_call_chain as validateCallChain };
