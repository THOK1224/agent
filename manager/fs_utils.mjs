/**
 *******************************************************************************
 * @file  fs_utils.mjs
 * @brief 文件系统、哈希校验、安全备份、Junction 链接与托管配置块工具
 *******************************************************************************
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';
import { parse as parse_toml } from 'smol-toml';

export const MANAGED_START = '# >>> agent-manager managed start >>>';
export const MANAGED_END = '# <<< agent-manager managed end <<<';

const JS_YAML_TAG = {
  tag: 'tag:yaml.org,2002:js',
  resolve(value) {
    return value;
  },
  stringify(item) {
    return String(item.value);
  },
};

/* ============================================================================
 *
 * 【第 1 层】路径与哈希工具区
 *
 * ==========================================================================*/

/**
 * @brief  确保目录存在
 */
export function ensure_dir(dir_path) {
  fs.mkdirSync(dir_path, { recursive: true });
}

/**
 * @brief  计算文件 SHA-256 哈希
 */
export function file_sha256(file_path) {
  const buf = fs.readFileSync(file_path);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * @brief  判断路径是否为符号链接或 Junction（不跟随目标）
 */
export function is_reparse_point(target_path) {
  try {
    return fs.lstatSync(target_path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * @brief  获取链接真实指向路径（归一化小写，便于 Windows 比较）
 */
export function read_link_resolved(link_path) {
  try {
    const raw = fs.readlinkSync(link_path);
    const cleaned = raw.replace(/^\\\\\?\\/, '');
    return path.resolve(path.dirname(link_path), cleaned);
  } catch {
    return null;
  }
}

/**
 * @brief  比较两个 Windows 路径是否等价
 */
export function paths_equal(path_a, path_b) {
  if (!path_a || !path_b) return false;
  const norm_a = path.resolve(path_a).replace(/[\\/]+$/, '').toLowerCase();
  const norm_b = path.resolve(path_b).replace(/[\\/]+$/, '').toLowerCase();
  return norm_a === norm_b;
}

/**
 * @brief  转为正斜杠路径（供 JSON/pnpm link 使用）
 */
export function to_posix_path(win_path) {
  return path.resolve(win_path).replace(/\\/g, '/');
}

/* ============================================================================
 *
 * 【第 2 层】备份、归档与 Junction 管理区
 *
 * ==========================================================================*/

function _timestamp_tag() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

/**
 * @brief  修改配置文件前先复制一份带时间戳的备份
 */
export function backup_file(file_path, backup_root, label) {
  if (!fs.existsSync(file_path)) return null;
  const dir = path.join(backup_root, 'configs');
  ensure_dir(dir);
  const safe_label = label.replace(/[^a-zA-Z0-9._-]/g, '_');
  const dest = path.join(dir, `${_timestamp_tag()}_${safe_label}`);
  fs.copyFileSync(file_path, dest);
  return dest;
}

/**
 * @brief  将冲突的原有实体目录安全移动到归档备份目录（跨盘使用复制+删除）
 */
export function archive_existing_entry(src_path, archive_root, rel_dest) {
  if (!fs.existsSync(src_path) && !is_reparse_point(src_path)) return null;

  if (is_reparse_point(src_path)) {
    fs.unlinkSync(src_path);
    return null;
  }

  let dest = path.join(archive_root, rel_dest);
  if (fs.existsSync(dest)) {
    dest = `${dest}_${_timestamp_tag()}`;
  }
  ensure_dir(path.dirname(dest));

  const same_drive =
    path.parse(path.resolve(src_path)).root.toLowerCase() ===
    path.parse(path.resolve(dest)).root.toLowerCase();

  if (same_drive) {
    try {
      fs.renameSync(src_path, dest);
      return dest;
    } catch (err) {
      if (err.code !== 'EXDEV' && err.code !== 'EBUSY' && err.code !== 'EPERM') throw err;
    }
  }

  fs.cpSync(src_path, dest, { recursive: true, force: true });
  fs.rmSync(src_path, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  return dest;
}

/**
 * @brief  确保目录 Junction 指向指定目标；如原处存在冲突实体目录则先归档
 */
export function ensure_junction(link_path, target_dir, archive_root, archive_rel) {
  ensure_dir(path.dirname(link_path));
  const resolved_target = path.resolve(target_dir);

  if (is_reparse_point(link_path)) {
    const cur = read_link_resolved(link_path);
    if (paths_equal(cur, resolved_target)) {
      return { changed: false, archived: null };
    }
    fs.unlinkSync(link_path);
  } else if (fs.existsSync(link_path)) {
    const archived = archive_existing_entry(link_path, archive_root, archive_rel);
    fs.symlinkSync(resolved_target, link_path, 'junction');
    return { changed: true, archived };
  }

  fs.symlinkSync(resolved_target, link_path, 'junction');
  return { changed: true, archived: null };
}

/**
 * @brief  按 SHA-256 校验同步单个文件（内容一致时跳过，自动解除只读属性）
 */
export function sync_file_copy(src_file, dst_file, backup_root, label) {
  ensure_dir(path.dirname(dst_file));
  if (fs.existsSync(dst_file) && file_sha256(src_file) === file_sha256(dst_file)) {
    return { changed: false, mode: 'copy' };
  }
  if (fs.existsSync(dst_file)) {
    backup_file(dst_file, backup_root, label);
    try {
      fs.chmodSync(dst_file, 0o666);
    } catch {
      // 忽略权限调整失败
    }
  }
  fs.copyFileSync(src_file, dst_file);
  return { changed: true, mode: 'copy' };
}

/**
 * @brief  优先以文件符号链接同步单个文件；无提权/未开开发者模式时降级为安全拷贝
 */
export function sync_file_link_or_copy(src_file, dst_file, backup_root, label) {
  ensure_dir(path.dirname(dst_file));
  const resolved_src = path.resolve(src_file);

  if (is_reparse_point(dst_file)) {
    const cur = read_link_resolved(dst_file);
    if (paths_equal(cur, resolved_src)) {
      return { changed: false, mode: 'symlink' };
    }
  }

  // 先用同目录临时符号链接探测权限，避免删掉目标文件后建链失败
  const probe_path = `${dst_file}.agent_mgr_link_probe`;
  if (fs.existsSync(probe_path) || is_reparse_point(probe_path)) {
    fs.unlinkSync(probe_path);
  }
  try {
    fs.symlinkSync(resolved_src, probe_path, 'file');
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      const copy_res = sync_file_copy(src_file, dst_file, backup_root, label);
      return { ...copy_res, symlink_error: err.code };
    }
    throw err;
  }

  if (is_reparse_point(dst_file)) {
    fs.unlinkSync(dst_file);
  } else if (fs.existsSync(dst_file)) {
    backup_file(dst_file, backup_root, label);
    try {
      fs.chmodSync(dst_file, 0o666);
    } catch {
      // 忽略权限调整失败
    }
    fs.unlinkSync(dst_file);
  }
  fs.renameSync(probe_path, dst_file);
  return { changed: true, mode: 'symlink' };
}

/* ============================================================================
 *
 * 【第 3 层】托管配置区块与语法校验区
 *
 * ==========================================================================*/

/**
 * @brief  读取文本文件（不存在返回空字符串）
 */
export function read_text_or_empty(file_path) {
  return fs.existsSync(file_path) ? fs.readFileSync(file_path, 'utf8') : '';
}

/**
 * @brief  替换或追加文件中的托管区块；block_body 为空时移除区块
 */
export function upsert_managed_block(content, block_body) {
  const start_idx = content.indexOf(MANAGED_START);
  const end_idx = content.indexOf(MANAGED_END);

  let base = content;
  if (start_idx !== -1 && end_idx !== -1 && end_idx > start_idx) {
    const before = content.slice(0, start_idx).replace(/\s+$/, '');
    const after = content.slice(end_idx + MANAGED_END.length).replace(/^\s+/, '');
    base = after ? `${before}\n\n${after}` : before;
  } else {
    base = content.replace(/\s+$/, '');
  }

  const trimmed_body = (block_body || '').trim();
  if (!trimmed_body) {
    return base ? `${base}\n` : '';
  }

  const block = `${MANAGED_START}\n${trimmed_body}\n${MANAGED_END}`;
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

/**
 * @brief  校验并原子写回 JSON 文件
 */
export function write_json_validated(file_path, data, backup_root, label) {
  const next_text = `${JSON.stringify(data, null, 2)}\n`;
  if (fs.existsSync(file_path) && fs.readFileSync(file_path, 'utf8') === next_text) {
    return false;
  }
  JSON.parse(next_text);
  if (fs.existsSync(file_path)) {
    backup_file(file_path, backup_root, label);
  }
  ensure_dir(path.dirname(file_path));
  fs.writeFileSync(file_path, next_text, 'utf8');
  return true;
}

/**
 * @brief  校验并写回 TOML 文件（解析失败则拒绝写入）
 */
export function write_toml_validated(file_path, next_text, backup_root, label) {
  if (fs.existsSync(file_path) && fs.readFileSync(file_path, 'utf8') === next_text) {
    return false;
  }
  parse_toml(next_text);
  if (fs.existsSync(file_path)) {
    backup_file(file_path, backup_root, label);
  }
  ensure_dir(path.dirname(file_path));
  fs.writeFileSync(file_path, next_text, 'utf8');
  return true;
}

/**
 * @brief  使用支持 !!js 标签的解析器校验并写回 dsh YAML 文件
 */
export function write_dsh_yaml_validated(file_path, next_text, backup_root, label) {
  if (fs.existsSync(file_path) && fs.readFileSync(file_path, 'utf8') === next_text) {
    return false;
  }
  YAML.parse(next_text, { customTags: [JS_YAML_TAG] });
  if (fs.existsSync(file_path)) {
    backup_file(file_path, backup_root, label);
  }
  ensure_dir(path.dirname(file_path));
  fs.writeFileSync(file_path, next_text, 'utf8');
  return true;
}

/**
 * @brief  解析常规 YAML 清单文件
 */
export function load_yaml_file(file_path) {
  return YAML.parse(fs.readFileSync(file_path, 'utf8'));
}

/**
 * @brief  解析含 !!js 标签的 dsh YAML 文件
 */
export function parse_dsh_yaml(text) {
  return YAML.parse(text, { customTags: [JS_YAML_TAG] });
}
