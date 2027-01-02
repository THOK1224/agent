import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { open_db } from '../hub/db.mjs';
import { create_project, list_projects, delete_project, create_room, list_rooms, get_room,
  append_message, build_room_context, mark_room_seen, delete_room,
  capture_git_checkpoint, diff_git_checkpoint, preview_undo_room, undo_room_to_message,
  save_room_attachment, unbind_session_from_rooms } from '../hub/rooms.mjs';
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

test('Git 非破坏性撤销快照、附件保存与会话解绑', () => {
  const home = _tmp('hub-undo-');
  const repo = _tmp('hub-repo-');
  const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  try {
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'keep.txt'), 'v1\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'del.txt'), 'gone later\n', 'utf8');
    git(['add', 'keep.txt', 'del.txt', '.gitignore']);
    git(['commit', '-m', 'init']);

    // 在真实暂存区放一个已暂存改动，验证快照不会污染它
    fs.writeFileSync(path.join(repo, 'keep.txt'), 'v2-staged\n', 'utf8');
    git(['add', 'keep.txt']);
    fs.writeFileSync(path.join(repo, 'ignored.log'), 'stay\n', 'utf8');

    const index_before = git(['diff', '--cached', '--name-only']).trim();
    const cp = capture_git_checkpoint(repo);
    assert.ok(cp?.tree);
    assert.equal(git(['diff', '--cached', '--name-only']).trim(), index_before);

    // 模拟模型修改、新增与删除文件
    fs.writeFileSync(path.join(repo, 'keep.txt'), 'v3-modified\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'added.txt'), 'new file\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'sub', 'nested.txt'), 'nested\n', 'utf8');
    fs.unlinkSync(path.join(repo, 'del.txt'));

    const diff = diff_git_checkpoint(repo, cp);
    assert.equal(diff.git_available, true);
    assert.equal(diff.changed_count, 4);

    const room = create_room(home, { cwd: repo, title: '撤销测试' });
    const att = save_room_attachment(home, room.id, {
      name: 'pixel.png',
      mime: 'image/png',
      data_base64: Buffer.from('fake-png-bytes').toString('base64'),
    });
    assert.equal(att.is_image, true);
    assert.equal(fs.existsSync(att.path), true);

    const u1 = append_message(home, room.id, { role: 'user', target: 'codex', content: '第一轮', external_session_id: 's-keep' });
    append_message(home, room.id, { role: 'assistant', harness: 'codex', content: '好', external_session_id: 's-keep' });
    mark_room_seen(home, room.id, 'codex', 2, 's-keep');
    const u2 = append_message(home, room.id, { role: 'user', target: 'antigravity', content: '第二轮', attachments: [att], checkpoint: cp });
    append_message(home, room.id, { role: 'assistant', harness: 'antigravity', content: '已改代码', external_session_id: 's-drop' });
    mark_room_seen(home, room.id, 'antigravity', 4, 's-drop');

    const prev = preview_undo_room(home, room.id, u2.message.seq);
    assert.equal(prev.removed_messages, 2);
    assert.equal(prev.changed_count, 4);

    const undone = undo_room_to_message(home, room.id, u2.message.seq, { restore_files: true });
    assert.equal(undone.room.messages.length, 2);
    assert.equal(undone.restored_prompt, '第二轮');
    assert.equal(undone.restored_attachments.length, 1);
    assert.equal(undone.files_restored.restored, true);
    assert.equal(undone.room.harness_sessions.codex, 's-keep');
    assert.equal(undone.room.harness_sessions.antigravity, undefined);
    assert.equal(u1.message.seq, 1);

    // 验证工作区精准还原且 gitignored 文件保留
    assert.equal(fs.readFileSync(path.join(repo, 'keep.txt'), 'utf8'), 'v2-staged\n');
    assert.equal(fs.existsSync(path.join(repo, 'added.txt')), false);
    assert.equal(fs.existsSync(path.join(repo, 'sub')), false);
    assert.equal(fs.readFileSync(path.join(repo, 'del.txt'), 'utf8'), 'gone later\n');
    assert.equal(fs.readFileSync(path.join(repo, 'ignored.log'), 'utf8'), 'stay\n');

    // 验证 unbind_session_from_rooms 解绑
    const unbound = unbind_session_from_rooms(home, 'codex', 's-keep');
    assert.equal(unbound.length, 1);
    assert.equal(get_room(home, room.id).harness_sessions.codex, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
