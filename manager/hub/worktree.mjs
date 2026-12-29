/** 独立工作树与包含未跟踪文件的二进制补丁。 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { data_dir } from './db.mjs';

function _git(cwd, args, options = {}) {
  return execFileSync('git', ['-C', cwd, ...args], {
    windowsHide: true, stdio: 'pipe', encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, ...options,
  });
}

export function repo_root(cwd) {
  return fs.realpathSync(_git(cwd, ['rev-parse', '--show-toplevel']).trim());
}

export function repo_key(cwd) {
  return fs.realpathSync(_git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
}

export function create_worktree(task, home = data_dir()) {
  if (!/^[\w-]+$/.test(task.id)) throw new Error('无效的任务 ID');
  const root = repo_root(task.cwd);
  const worktree_path = path.resolve(home, 'worktrees', task.id);
  const worktree_branch = 'agent-hub/' + task.id;
  const base = _git(root, ['rev-parse', 'HEAD']).trim();
  fs.mkdirSync(path.dirname(worktree_path), { recursive: true });
  _git(root, ['worktree', 'add', '-b', worktree_branch, worktree_path, base]);
  return { worktree_path, worktree_branch, meta_json: { ...task.meta_json, base, worktree_id: task.id,
    run_cwd: path.join(worktree_path, path.relative(root, fs.realpathSync(task.cwd))) } };
}

function _verify(task) {
  const dir = task.worktree_path;
  const owner = task.meta_json?.worktree_id || task.id;
  if (!dir || !task.meta_json?.base || task.worktree_branch !== 'agent-hub/' + owner ||
      path.basename(dir) !== owner || path.relative(repo_root(dir), fs.realpathSync(dir)) ||
      path.relative(repo_key(dir), repo_key(task.cwd)) ||
      _git(dir, ['branch', '--show-current']).trim() !== task.worktree_branch) {
    throw new Error('工作树路径、归属或分支不匹配');
  }
  return dir;
}

export function worktree_diff(task) {
  const dir = _verify(task);
  // 临时索引保持真实暂存区不变，并覆盖 worker 已经提交的改动。
  const index = path.join(path.dirname(dir), randomUUID() + '.index');
  const options = { env: { ...process.env, GIT_INDEX_FILE: index } };
  try {
    _git(dir, ['read-tree', 'HEAD'], options);
    _git(dir, ['add', '-A', '--', '.'], options);
    const args = ['diff', '--cached', '--no-ext-diff', '--no-textconv', task.meta_json.base];
    const patch = _git(dir, [...args, '--binary', '--full-index'], { ...options, encoding: 'buffer' });
    const summary = _git(dir, [...args, '--stat'], options).trim();
    return { summary, diff: patch.toString(), patch };
  } finally {
    fs.rmSync(index, { force: true });
  }
}

export function discard_worktree(task) {
  const dir = _verify(task);
  const root = repo_root(task.cwd);
  _git(root, ['worktree', 'remove', '--force', dir]);
  _git(root, ['branch', '-D', task.worktree_branch]);
}

export function apply_worktree(task) {
  const root = repo_root(task.cwd);
  const { patch, summary } = worktree_diff(task);
  if (patch.length) {
    const args = ['apply', '--binary', '--whitespace=nowarn'];
    _git(root, [...args, '--check', '-'], { input: patch });
    _git(root, [...args, '-'], { input: patch });
  }
  discard_worktree(task);
  return summary;
}

export { create_worktree as createWorktree, worktree_diff as worktreeDiff,
  apply_worktree as applyWorktree, discard_worktree as discardWorktree };
