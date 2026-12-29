import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { open_db } from '../hub/db.mjs';
import { create_project, list_projects, delete_project, create_room, list_rooms, get_room,
  append_message, build_room_context, mark_room_seen, delete_room } from '../hub/rooms.mjs';
import { create_engine } from '../hub/engine.mjs';

function _tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('项目管理、brain 目录读写与 transcript.md 同步', () => {
  const home = _tmp('hub-rooms-');
  const project_dir = _tmp('hub-proj-');
  try {
    const proj = create_project(home, { name: 'DemoProj', cwd: project_dir });
    assert.equal(proj.name, 'DemoProj');
    assert.equal(list_projects(home).some(p => p.id === proj.id), true);

    const room = create_room(home, { cwd: project_dir, project_id: proj.id });
    const room_dir = path.join(home, 'brain', room.id);
    assert.equal(fs.existsSync(path.join(room_dir, 'meta.json')), true);
    assert.equal(fs.existsSync(path.join(room_dir, 'messages.jsonl')), true);
    assert.equal(fs.existsSync(path.join(room_dir, 'transcript.md')), true);
    assert.equal(fs.existsSync(path.join(room_dir, 'artifacts')), true);

    const u = append_message(home, room.id, { role: 'user', target: 'codex', content: '帮我分析项目结构' });
    assert.equal(u.meta.title, '帮我分析项目结构');
    append_message(home, room.id, { role: 'assistant', harness: 'codex', model: 'gpt-6.3-astra', content: '```js\nconsole.log(1)\n```' });
    const loaded = get_room(home, room.id);
    assert.equal(loaded.messages.length, 2);
    const md = fs.readFileSync(loaded.transcript_path, 'utf8');
    assert.match(md, /帮我分析项目结构/);
    assert.match(md, /console\.log\(1\)/);

    assert.equal(list_rooms(home, { cwd: project_dir }).length, 1);
    delete_room(home, room.id);
    assert.equal(list_rooms(home).length, 0);

    // 验证删除项目仅移除 Agent-Hub 登记与 brain 群聊室，不删磁盘项目目录，且重新添加可恢复
    const r2 = create_room(home, { cwd: project_dir, project_id: proj.id, title: '待随项目清理' });
    assert.equal(list_rooms(home, { cwd: project_dir }).length, 1);
    const del_res = delete_project(home, proj.id, { cwd: project_dir });
    assert.deepEqual(del_res.removed_rooms, [r2.id]);
    assert.equal(list_rooms(home, { cwd: project_dir }).length, 0);
    assert.equal(list_projects(home).some(p => p.id === proj.id), false);
    assert.equal(fs.existsSync(project_dir), true);

    const readded = create_project(home, { name: 'DemoProj2', cwd: project_dir });
    assert.equal(readded.name, 'DemoProj2');
    assert.equal(list_projects(home).some(p => p.id === readded.id), true);

    // 验证自动发现的项目也可移除并隐藏
    const auto_dir = _tmp('hub-auto-');
    const db_tmp = open_db(home);
    try {
      db_tmp.sessions.create({ harness: 'codex', cwd: auto_dir, external_id: 'ext-1', title: 's1' });
      const auto_item = list_projects(home, {}, db_tmp).find(p => p.cwd.toLowerCase() === auto_dir.toLowerCase());
      assert.ok(auto_item);
      delete_project(home, auto_item.id, { cwd: auto_dir, db: db_tmp });
      assert.equal(list_projects(home, {}, db_tmp).some(p => p.cwd.toLowerCase() === auto_dir.toLowerCase()), false);
      assert.equal(fs.existsSync(auto_dir), true);
    } finally {
      db_tmp.close();
      fs.rmSync(auto_dir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project_dir, { recursive: true, force: true });
  }
});

test('三层智能增量上下文游标与群内跨 Harness 互调写入同一 room', async () => {
  const home = _tmp('hub-ctx-');
  const project_dir = _tmp('hub-ctx-proj-');
  const db = open_db(home);
  const seen_prompts = [];
  const make_factory = harness => opts => ({
    async run(task) {
      seen_prompts.push({ harness, prompt: task.prompt, room_id: task.room_id });
      return { result: harness + '_reply_' + seen_prompts.length, external_session_id: harness + '-sess-1', backend: 'fake' };
    },
    close() {},
  });
  const engine = create_engine(db, { hub: { max_depth: 2 } }, 'http://127.0.0.1:1', {
    codex: make_factory('codex'),
    dsh: make_factory('dsh'),
    antigravity: make_factory('antigravity'),
  });
  try {
    const room = create_room(home, { cwd: project_dir, title: '协作测试' });
    const t1 = engine.dispatch({ target: 'codex', cwd: project_dir, room_id: room.id, prompt: '第一问' });
    await engine.wait(t1.id, 5);
    assert.match(seen_prompts[0].prompt, /transcript\.md/);

    // 同一家有会话且无他人插话：smart 模式不重复喂历史
    const c_same = build_room_context(home, room.id, 'codex', { mode: 'smart', has_session: true });
    assert.doesNotMatch(c_same.prefix, /<shared_room_context>/);

    // 切换到 DSH：smart 模式自动注入 Codex 的未读回复
    const t2 = engine.dispatch({ target: 'dsh', cwd: project_dir, room_id: room.id, from_harness: 'codex', prompt: '第二问' });
    await engine.wait(t2.id, 5);
    assert.match(seen_prompts[1].prompt, /<shared_room_context>/);
    assert.match(seen_prompts[1].prompt, /codex_reply_1/);

    // 群内记录应包含 user、assistant(codex)、handoff(codex->dsh)、assistant(dsh)
    const full = get_room(home, room.id);
    assert.equal(full.messages.length, 4);
    assert.deepEqual(full.messages.map(m => m.role), ['user', 'assistant', 'handoff', 'assistant']);

    // 手动 none 模式只附指针
    const c_none = build_room_context(home, room.id, 'antigravity', { mode: 'none' });
    assert.doesNotMatch(c_none.prefix, /<shared_room_context>/);
    assert.match(c_none.prefix, /room_read_history/);

    // mark_room_seen 更新游标
    mark_room_seen(home, room.id, 'antigravity', 99, 'ag-1');
    assert.equal(get_room(home, room.id).harness_sessions.antigravity, 'ag-1');
  } finally {
    await engine.close();
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project_dir, { recursive: true, force: true });
  }
});
