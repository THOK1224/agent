// Codex Desktop project, conversation and history lookup through the local app server.
import fs from 'node:fs';
import path from 'node:path';
import { AppServer } from './codex-appserver.js';
import { codexBin } from './paths.js';
import { hub, TERMINAL } from './hub.js';
import { refresh } from './tasks.js';

export async function withCodex(action) {
  const server = await AppServer.start(codexBin());
  try { return await action(server); } finally { server.close(); }
}

export function projectFolder(cwd) {
  if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('Expected an absolute project directory.');
  return fs.realpathSync(cwd);
}

function sameFolder(a, b) {
  try { return path.relative(projectFolder(a), b) === ''; } catch { return false; }
}

export async function projects(server) {
  const result = [];
  let cursor;
  do {
    const page = await server.request('project/list', { limit: 100, cursor });
    for (const p of page.data) result.push({ project_id: p.id, name: p.name, roots: p.roots.map(r => r.path) });
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}

export async function exactProject(server, cwd, projectId, create = false) {
  const matches = (await projects(server)).filter(p => p.roots.some(root => sameFolder(root, cwd)));
  if (projectId) {
    const p = matches.find(p => p.project_id === projectId);
    if (!p) throw new Error('The selected project does not have this exact root.');
    return p;
  }
  if (matches.length > 1) throw new Error('Multiple projects have this root. Specify project_id from codex_projects.');
  if (matches.length || !create) return matches[0];
  const { project } = await server.request('project/create', {
    idempotencyKey: 'duet:' + cwd, name: path.basename(cwd) || cwd, roots: [{ path: cwd }],
  });
  if (!project.roots.some(root => sameFolder(root.path, cwd))) throw new Error('Codex returned an unexpected project root.');
  return { project_id: project.id, name: project.name };
}

function summary(t, folder) {
  return {
    thread_id: t.id, title: t.name || t.preview?.slice(0, 100), cwd: folder, project_id: t.projectId,
    model: t.model, effort: t.reasoningEffort, updated_at: t.updatedAt, status: t.status?.type,
    open: 'codex://threads/' + t.id,
  };
}

function matchesProject(thread, folder, worktrees) {
  return sameFolder(thread.cwd, folder) || worktrees.some(w =>
    w.external_id === thread.id && path.relative(w.folder, thread.cwd) === '');
}

export async function threads(server, { cwd, title, cursor, limit, project_id }) {
  const folder = projectFolder(cwd);
  const worktrees = hub().codexWorktrees(folder);
  const roots = [...new Set([folder, ...worktrees.map(w => w.folder)])];
  const page = await server.request('thread/list', { cwd: roots, archived: false, cursor, limit });
  if (project_id) await exactProject(server, folder, project_id);
  // Older Desktop chats may only have a working directory, without an explicit project ID.
  const data = page.data.filter(t => matchesProject(t, folder, worktrees) && (!project_id || !t.projectId || t.projectId === project_id))
    .map(t => summary(t, folder)).filter(t => !title || t.title === title);
  return { data, next_cursor: page.nextCursor };
}

// Another app-server reports notLoaded even while Desktop is executing a turn.
// Read only complete event markers, backwards, without loading long tool outputs.
function activeTurn(file) {
  if (!file) return false;
  const fd = fs.openSync(file, 'r');
  try {
    let end = fs.fstatSync(fd).size;
    let suffix = '';
    const buffer = Buffer.alloc(65536);
    while (end > 0) {
      const size = Math.min(end, buffer.length);
      end -= size;
      if (fs.readSync(fd, buffer, 0, size, end) !== size) throw new Error('Session log changed. Retry.');
      const lines = (buffer.toString('latin1', 0, size) + suffix).split('\n');
      if (end) suffix = lines.shift().slice(0, 2048);
      for (const line of lines.reverse()) {
        if (!line.startsWith('{"timestamp"') || !line.includes('"event_msg"')) continue;
        const event = /"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted|task_aborted)"/.exec(line);
        if (event) return event[1] === 'task_started';
      }
    }
    return false;
  } finally { fs.closeSync(fd); }
}

export async function checkedThread(server, threadId, cwd, forSend = false) {
  const { thread } = await server.request('thread/read', { threadId });
  if (thread.id !== threadId || !matchesProject(thread, cwd, hub().codexWorktrees(cwd))) {
    throw new Error('Thread and requested folder do not match.');
  }
  if (forSend) {
    if (thread.canAcceptDirectInput === false || thread.ephemeral) throw new Error('This thread cannot receive direct input.');
    if (thread.status?.type === 'active' || activeTurn(thread.path)) throw new Error('Codex thread is busy. Wait for the current turn.');
    const page = await server.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    if (page.data[0]?.status === 'inProgress') throw new Error('Codex thread is busy.');
    thread.latestTurnId = page.data[0]?.id ?? null;
  }
  return thread;
}

export async function history(server, { thread_id, cwd, limit, cursor }) {
  const folder = projectFolder(cwd);
  const thread = await checkedThread(server, thread_id, folder);
  const page = await server.request('thread/items/list', { threadId: thread_id, limit, cursor, sortDirection: 'desc' });
  const messages = [];
  const operations = [];
  for (const { turnId, item } of page.data) {
    if (item.type === 'commandExecution') {
      operations.push({ turn_id: turnId, type: item.type, status: item.status, exit_code: item.exitCode });
    } else if (item.type === 'fileChange') {
      operations.push({ turn_id: turnId, type: item.type, status: item.status, paths: item.changes.map(c => c.path) });
    } else if (item.type === 'mcpToolCall') {
      operations.push({ turn_id: turnId, type: item.type, status: item.status, tool: item.tool });
    }
    if (item.type !== 'userMessage' && item.type !== 'agentMessage') continue;
    const body = item.type === 'agentMessage' ? item.text : item.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
    messages.push({ turn_id: turnId, role: item.type, text: body.slice(0, 4000), truncated: body.length > 4000 });
  }
  const task = refresh(hub().listTasks({ to: 'codex', status: 'open' }).find(t => t.external_id === thread_id));
  const running = task && !TERMINAL.has(task.status);
  const active = Boolean(running || thread.status?.type === 'active' || activeTurn(thread.path));
  return {
    ...summary(thread, folder), active, status: active ? 'active' : thread.status?.type,
    operations: operations.reverse(),
    task: running ? task.id : null, activity: running ? task.meta.activity : null,
    messages: messages.reverse(), next_cursor: page.nextCursor,
  };
}
