/** 真实 Git 仓库，全部文件与索引均在测试目录内。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import child_process from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { create_worktree, worktree_diff, apply_worktree, discard_worktree } from '../hub/worktree.mjs';
import { isolate_workers } from '../hub/swarm.mjs';
import { open_db } from '../hub/db.mjs';
import { create_engine } from '../hub/engine.mjs';
import { temp_dir, write } from './helpers.mjs';

// 受限 Windows 环境禁止创建子进程管道。只替换传输介质，命令、输入、退出码仍来自 git。
function _git_stdio(t, home) {
  if (child_process.spawnSync('git', ['--version']).error?.code !== 'EPERM') return;
  const original = child_process.execFileSync;
  child_process.execFileSync = (bin, args, options) => {
    if (bin !== 'git') return original(bin, args, options);
    const input = write(path.join(home, 'stdin'), '');
    if (options.input) fs.writeFileSync(input, options.input);
    const output = path.join(home, 'stdout');
    const stdio = [fs.openSync(input, 'r'), fs.openSync(output, 'w'), fs.openSync(path.join(home, 'stderr'), 'w')];
    try {
      const result = child_process.spawnSync(bin, args, { cwd: options.cwd, env: options.env, stdio });
      if (result.error) throw result.error;
      if (result.status) throw new Error(fs.readFileSync(path.join(home, 'stderr'), 'utf8'));
      return fs.readFileSync(output, options.encoding === 'buffer' ? null : 'utf8');
    } finally { stdio.forEach(fd => fs.closeSync(fd)); }
  };
  syncBuiltinESMExports();
  t.after(() => {
    child_process.execFileSync = original;
    syncBuiltinESMExports();
  });
}

test('独立工作树、未跟踪二进制、冲突保护、应用和丢弃、多写手隔离', async t => {
  const home = temp_dir(t);
  _git_stdio(t, home);
  const cwd = path.join(home, 'repo');
  const file = write(path.join(cwd, 'sub/base.txt'), 'start\n');
  const git = (...args) => child_process.execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  git('init');
  git('config', 'core.autocrlf', 'false');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');
  const plans = isolate_workers([{ allow_edits: true }, { cwd: path.dirname(file), allow_edits: true }, {}], cwd);
  assert.deepEqual(plans.map(w => !!w.isolate), [true, true, false]);
  const task = { cwd, id: 'worker1' };
  Object.assign(task, create_worktree(task, home));
  const second = { cwd: path.dirname(file), id: 'worker2' };
  Object.assign(second, create_worktree(second, home));
  assert.equal(path.basename(second.meta_json.run_cwd), 'sub');
  assert.notEqual(second.worktree_path, task.worktree_path);
  write(path.join(task.worktree_path, 'sub/base.txt'), 'worker\n');
  const binary = Buffer.from([0, 128, 255]);
  fs.writeFileSync(path.join(task.worktree_path, 'new.bin'), binary);
  const { summary, diff } = worktree_diff(task);
  assert.match(summary, /new.bin/);
  assert.match(diff, /GIT binary patch/);
  assert.match(diff, /\+worker/);
  write(file, 'conflict\n');
  assert.throws(() => apply_worktree(task), /patch|apply/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'conflict\n');
  assert.ok(fs.existsSync(task.worktree_path));
  write(file, 'start\n');
  apply_worktree(task);
  assert.deepEqual(fs.readFileSync(path.join(cwd, 'new.bin')), binary);
  assert.equal(fs.readFileSync(file, 'utf8'), 'worker\n');
  discard_worktree(second);
  assert.equal(fs.existsSync(task.worktree_path), false);
  assert.equal(fs.existsSync(second.worktree_path), false);
  assert.doesNotMatch(git('branch'), /agent-hub/);
  const db = open_db(home);
  const engine = create_engine(db, {}, 'http://127.0.0.1', {
    codex: options => ({
      async run(task) {
        fs.appendFileSync(path.join(options.cwd, 'output.txt'), task.prompt);
        return { external_session_id: task.external_session_id || task.id, result: 'ok' };
      },
    }),
  });
  try {
    const worker = { target: 'codex', allow_edits: true, prompt: 'a' };
    const swarm = engine.swarm.launch_swarm({ cwd, workers: [worker, worker] });
    const [a, b] = await Promise.all(swarm.workers.map(w => engine.wait(w.id)));
    assert.equal(a.status, 'done', a.error);
    assert.equal(b.status, 'done', b.error);
    assert.notEqual(a.worktree_path, b.worktree_path);
    const followup = await engine.wait(engine.followup(a.id, { prompt: 'b' }).id);
    assert.equal(followup.worktree_path, a.worktree_path);
    assert.throws(() => engine.patch(a.id, 'discard'));
    engine.patch(followup.id, 'apply');
    engine.patch(b.id, 'discard');
    assert.equal(fs.readFileSync(path.join(cwd, 'output.txt'), 'utf8'), 'ab');
  } finally { await engine.close(); db.close(); }
});
