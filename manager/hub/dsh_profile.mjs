/** 生成独立 ACP profile，保留用户自行维护的文件。 */
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { file_sha256, is_reparse_point, paths_equal, read_link_resolved, read_text_or_empty,
  write_json_validated, write_dsh_yaml_validated } from '../fs_utils.mjs';
import { child_env } from './network.mjs';

const GUI = /(?:^|[-/])(desktop|web|gui|client-ui|sidebar|electron|pet)(?:-|$)/i;
const ACP = '@deepseek-ai/dsh-acp-app';
const ROOT = '@deepseek-ai/dsh-base';

/** 只导出显式声明的环境变量及可选的代理字段，避免复制进程凭据。 */
export function managed_env(registry, harness) {
  const env = { ...registry.hub?.env, ...registry.hub?.harness_env?.[harness] };
  if (registry.hub?.sync_proxy) {
    for (const key of Object.keys(env)) if (/^(http|https|all|no)_proxy$/i.test(key)) delete env[key];
    Object.assign(env, child_env(harness, registry.network || {}, {}));
  }
  return env;
}

function _profile(cfg) {
  const dir = path.resolve(cfg.profile_dir, '../bridge-acp');
  const desktop = JSON.parse(read_text_or_empty(cfg.package_json) || '{}');
  const dependencies = Object.fromEntries(Object.entries(desktop.dependencies || {}).filter(([k]) => !GUI.test(k)));
  const bundles = new Set([ROOT, ACP]);
  for (const key of desktop.dsh?.profile?.bundles || []) if (!GUI.test(key)) bundles.add(key);
  const pkg = { name: 'dsh-profile-bridge-acp', private: true, dependencies,
    dsh: { profile: { bundles: [...bundles] } } };
  // 保留 YAML AST 上的 !!js 标签，并同步 desktop 默认模型路由供 ACP 复用登录态。
  const doc = YAML.parseDocument(read_text_or_empty(cfg.cordis_patch) || '[]');
  if (doc.errors.length) throw doc.errors[0];
  if (!YAML.isSeq(doc.contents)) throw new Error('DSH patch 应为列表');
  let acp_model = null;
  doc.contents.items = doc.contents.items.filter(item => {
    const name = item.get('name');
    if (name === '@deepseek-ai/dsh-agent-default-model') {
      const mcfg = item.get('config');
      const provider = mcfg?.get?.('provider');
      const model = mcfg?.get?.('model');
      if (provider || model) acp_model = { provider, model };
      return true;
    }
    return name === '@deepseek-ai/dsh-mcp-client';
  });
  for (const item of doc.contents.items) {
    if (item.commentBefore?.includes('agent-manager managed')) item.commentBefore = null;
  }
  if (acp_model) {
    const acp_cfg = {};
    if (acp_model.provider) acp_cfg.provider = acp_model.provider;
    if (acp_model.model) acp_cfg.model = acp_model.model;
    doc.contents.items.unshift(doc.createNode({ id: 'acp', name: '@deepseek-ai/dsh-acp', config: acp_cfg }));
  }
  doc.comment = null;
  const files = { 'package.json': JSON.stringify(pkg, null, 2) + '\n', 'cordis.yml': '[]\n',
    'cordis.patch.yml': doc.toString() };
  const links = {};
  for (const key of Object.keys(dependencies)) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(key)) throw new Error('无效的依赖名称');
    const source = path.resolve(cfg.profile_dir, 'node_modules', key);
    if (fs.existsSync(source)) links[key] = source;
  }
  return { dir, files, links };
}

export function check_profile(cfg) {
  const { dir, files, links } = _profile(cfg);
  const issues = [];
  for (const [name, text] of Object.entries(files)) {
    const dest = path.join(dir, name);
    if (name === 'cordis.yml') {
      if (!fs.existsSync(dest)) issues.push('bridge-acp 缺少 ' + name);
      continue;
    }
    if (read_text_or_empty(dest) !== text) issues.push('bridge-acp 文件不一致 ' + name);
  }
  for (const [name, source] of Object.entries(links)) {
    if (!paths_equal(read_link_resolved(path.join(dir, 'node_modules', name)), source)) issues.push('bridge-acp 链接异常 ' + name);
  }
  return issues;
}

export function clean_profile(profile, keep = {}) {
  if (!profile) return;
  for (const [dest, hash] of Object.entries(profile.files)) {
    if (!keep.files && fs.existsSync(dest) && !is_reparse_point(dest) && file_sha256(dest) === hash) fs.unlinkSync(dest);
  }
  for (const [dest, source] of Object.entries(profile.links)) {
    if (!keep.links?.[dest] && paths_equal(read_link_resolved(dest), source)) fs.unlinkSync(dest);
  }
}

export function sync_profile(cfg, previous, ctx) {
  const { dir, files, links } = _profile(cfg);
  const state = { files: {}, links: {} };
  if (is_reparse_point(dir) || is_reparse_point(path.join(dir, 'node_modules'))) throw new Error('bridge-acp 不能是目录链接');
  for (const [name, text] of Object.entries(files)) {
    const dest = path.join(dir, name);
    if (name === 'cordis.yml' && fs.existsSync(dest) && !is_reparse_point(dest)) {
      state.files[dest] = file_sha256(dest);
      continue;
    }
    if (is_reparse_point(dest) || (fs.existsSync(dest) && previous?.files[dest] !== file_sha256(dest))) {
      throw new Error('bridge-acp 文件不属于托管范围或已被修改 ' + dest);
    }
    state.files[dest] = text;
  }
  for (const [name, source] of Object.entries(links)) {
    const dest = path.join(dir, 'node_modules', name);
    if (fs.existsSync(dest) && !paths_equal(read_link_resolved(dest), source)) throw new Error('bridge-acp 链接冲突 ' + name);
    state.links[dest] = source;
  }
  for (const [dest, text] of Object.entries(state.files)) {
    const label = 'bridge_' + path.basename(dest);
    if (dest.endsWith('.json')) write_json_validated(dest, JSON.parse(text), ctx.backup_root, label);
    else write_dsh_yaml_validated(dest, text, ctx.backup_root, label);
    state.files[dest] = file_sha256(dest);
  }
  clean_profile(previous, state);
  for (const [dest, source] of Object.entries(state.links)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!is_reparse_point(dest)) fs.symlinkSync(source, dest, 'junction');
  }
  return state;
}
