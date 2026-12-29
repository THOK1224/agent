/**
 *******************************************************************************
 * @file  adapters.mjs
 * @brief Antigravity、Codex、dsh 三套 harness 的声明式同步、检查与清理适配器
 *******************************************************************************
 */

import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { managed_env, sync_profile, clean_profile, check_profile } from './hub/dsh_profile.mjs';
import { parse as parse_toml } from 'smol-toml';
import {
  MANAGED_START,
  MANAGED_END,
  archive_existing_entry,
  ensure_dir,
  ensure_junction,
  file_sha256,
  is_reparse_point,
  parse_dsh_yaml,
  paths_equal,
  read_link_resolved,
  read_text_or_empty,
  sync_file_link_or_copy,
  to_posix_path,
  upsert_managed_block,
  write_dsh_yaml_validated,
  write_json_validated,
  write_toml_validated,
} from './fs_utils.mjs';

/* ============================================================================
 *
 * 【第 1 层】公共清单解析工具区
 *
 * ==========================================================================*/

export const ALL_SCOPES = ['rules', 'skills', 'plugins', 'mcp'];
export const ALL_HARNESSES = ['antigravity', 'codex', 'dsh'];

function _resolve_scopes(ctx) {
  if (ctx?.scopes instanceof Set && ctx.scopes.size > 0) return ctx.scopes;
  return new Set(ALL_SCOPES);
}

function _resolve_harnesses(ctx) {
  if (ctx?.harnesses instanceof Set && ctx.harnesses.size > 0) return ctx.harnesses;
  return new Set(ALL_HARNESSES);
}

function _format_rules_action(res, warnings) {
  if (res.mode === 'symlink') {
    return `rules: AGENTS.md (${res.changed ? '已创建符号链接' : '符号链接已是最新'})`;
  }
  if (res.symlink_error) {
    warnings.push(
      'Windows 当前未开启开发者模式且非管理员，AGENTS.md 暂降级为拷贝同步；开启开发者模式或以管理员运行一次即可切换为跨盘符号链接'
    );
  }
  return `rules: AGENTS.md (${res.changed ? '已更新拷贝' : '拷贝已是最新'})`;
}

function _has_target(targets, harness_name) {
  return Array.isArray(targets) && targets.includes(harness_name);
}

/**
 * @brief  展开某个 harness 启用的所有技能列表（含名称、分组、源目录）
 */
export function resolve_skills_for_harness(registry, harness_name) {
  const result = [];
  const seen = new Set();
  for (const group of registry.skills?.groups || []) {
    if (!_has_target(group.targets, harness_name)) continue;
    if (!fs.existsSync(group.path)) {
      throw new Error(`技能分组目录不存在: ${group.path}`);
    }
    const include_set = group.include_only ? new Set(group.include_only) : null;
    const exclude_set = new Set(group.exclude || []);

    const entries = fs.readdirSync(group.path, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const skill_name = ent.name;
      if (include_set && !include_set.has(skill_name)) continue;
      if (exclude_set.has(skill_name)) continue;
      const skill_dir = path.join(group.path, skill_name);
      if (!fs.existsSync(path.join(skill_dir, 'SKILL.md'))) continue;
      if (seen.has(skill_name)) {
        throw new Error(`技能名冲突 (${harness_name}): ${skill_name}`);
      }
      seen.add(skill_name);
      result.push({ name: skill_name, group: group.name, path: skill_dir });
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

export function resolve_mcp_for_harness(registry, harness_name) {
  const out = {};
  for (const [name, cfg] of Object.entries(registry.mcp || {})) {
    if (_has_target(cfg.targets, harness_name)) {
      out[name] = cfg;
    }
  }
  if (registry.hub?.enabled === true) {
    const env = managed_env(registry, harness_name);
    out['agent-hub'] = {
      transport: 'stdio',
      command: registry.hub.node_bin || process.execPath,
      args: [path.join(import.meta.dirname, 'cli.mjs'), 'mcp', '--caller', harness_name],
      ...(Object.keys(env).length ? { env } : {}),
    };
  }
  return out;
}

function _matches_server(got, expected, name) {
  if (!got) return false;
  if (expected.url) return got.url === expected.url;
  if (!paths_equal(got.command, expected.command)) return false;
  return name !== 'agent-hub' || (JSON.stringify(got.args) === JSON.stringify(expected.args) &&
    JSON.stringify(got.env || {}) === JSON.stringify(expected.env || {}));
}

function _resolve_plugins_for_harness(registry, harness_name) {
  return (registry.plugins || []).filter((p) => _has_target(p.targets, harness_name));
}

function _toml_str(value) {
  return JSON.stringify(String(value));
}

function _toml_key(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function _set_toml_plugin_disabled(content, plugin_key) {
  const escaped = plugin_key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const header_re = new RegExp(`^\\[plugins\\."${escaped}"\\]\\r?$`, 'm');
  const match = header_re.exec(content);
  if (!match) return content;

  const start = match.index + match[0].length;
  const rest = content.slice(start);
  const next_section = rest.search(/\r?\n\[/);
  const section_body = next_section === -1 ? rest : rest.slice(0, next_section);
  const updated_body = section_body.replace(/^(\s*enabled\s*=\s*)true\b/m, '$1false');
  if (updated_body === section_body) return content;

  return content.slice(0, start) + updated_body + (next_section === -1 ? '' : rest.slice(next_section));
}

function _build_codex_managed_toml(cfg, plugins, mcp_map) {
  const lines = [];
  const mkt_name = cfg.local_marketplace_name || 'agent-local';
  const codex_plugins = plugins.filter((p) => p.origin === 'codex');

  if (codex_plugins.length > 0) {
    const win_source = `\\\\?\\${path.resolve(cfg.local_marketplace_dir)}`;
    lines.push(`[marketplaces.${_toml_key(mkt_name)}]`);
    lines.push('source_type = "local"');
    lines.push(`source = '${win_source}'`);
    lines.push('');
    for (const plugin of codex_plugins) {
      lines.push(`[plugins."${plugin.name}@${mkt_name}"]`);
      lines.push('enabled = true');
      lines.push('');
    }
  }

  for (const [server_name, server_cfg] of Object.entries(mcp_map)) {
    const sec_key = _toml_key(server_name);
    lines.push(`[mcp_servers.${sec_key}]`);
    if (server_cfg.transport === 'streamable-http' || server_cfg.url) {
      lines.push(`url = ${_toml_str(server_cfg.url)}`);
    } else {
      lines.push(`command = ${_toml_str(server_cfg.command)}`);
      const args_list = (server_cfg.args || []).map(_toml_str).join(', ');
      lines.push(`args = [${args_list}]`);
      if (server_name === 'agent-hub') {
        lines.push('env_vars = ["AGENT_HUB_CALL_CHAIN", "AGENT_HUB_TASK_ID", "AGENT_HUB_HOME"]');
      }
      if (server_cfg.cwd) {
        lines.push(`cwd = ${_toml_str(server_cfg.cwd)}`);
      }
      if (server_cfg.env && Object.keys(server_cfg.env).length > 0) {
        lines.push('');
        lines.push(`[mcp_servers.${sec_key}.env]`);
        for (const [ek, ev] of Object.entries(server_cfg.env)) {
          lines.push(`${_toml_key(ek)} = ${_toml_str(ev)}`);
        }
      }
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

function _build_dsh_managed_yaml(mcp_map) {
  const items = [];
  for (const [server_name, server_cfg] of Object.entries(mcp_map)) {
    const entry = {
      id: `mcp-${server_name}`,
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: server_name,
        transport: server_cfg.transport || 'stdio',
      },
    };
    if (entry.config.transport === 'streamable-http') {
      entry.config.url = server_cfg.url;
      if (server_cfg.headers) entry.config.headers = server_cfg.headers;
    } else {
      entry.config.command = server_cfg.command;
      if (server_cfg.args) entry.config.args = server_cfg.args;
      if (server_cfg.env) entry.config.env = server_cfg.env;
      if (server_cfg.cwd) entry.config.cwd = server_cfg.cwd;
    }
    items.push(entry);
  }
  if (items.length === 0) return '';
  return YAML.stringify(items, { indent: 2 }).trim();
}

/* ============================================================================
 *
 * 【第 2 层】Antigravity 适配器区
 *
 * ==========================================================================*/

/**
 * @brief  同步公共资产到 Antigravity
 */
export function sync_antigravity(registry, state, ctx) {
  const cfg = registry.harnesses.antigravity;
  const scopes = _resolve_scopes(ctx);
  const actions = [];
  const warnings = [];
  const next_state = {
    mcp_servers: [...(state.antigravity?.mcp_servers || [])],
    plugins: [...(state.antigravity?.plugins || [])],
    skill_groups: [...(state.antigravity?.skill_groups || [])],
  };

  // 1. Rules
  if (scopes.has('rules') && _has_target(registry.rules?.targets, 'antigravity')) {
    const res = sync_file_link_or_copy(
      registry.rules.source,
      cfg.agents_md,
      ctx.backup_root,
      'antigravity_AGENTS.md'
    );
    actions.push(_format_rules_action(res, warnings));
  }

  // 2. Skills (原生 skills.json + 归档阻挡生效的旧拷贝)
  if (scopes.has('skills')) {
    next_state.skill_groups = [];
    const agy_skills = resolve_skills_for_harness(registry, 'antigravity');
    const skill_entries = [];
    for (const group of registry.skills?.groups || []) {
      if (!_has_target(group.targets, 'antigravity')) continue;
      const entry = { path: to_posix_path(group.path) };
      if (group.include_only?.length) entry.include_only = group.include_only;
      if (group.exclude?.length) entry.exclude = group.exclude;
      skill_entries.push(entry);
      next_state.skill_groups.push(group.name);
    }
    const skills_changed = write_json_validated(
      cfg.skills_json,
      { entries: skill_entries },
      ctx.backup_root,
      'antigravity_skills.json'
    );
    let archived_skills = 0;
    for (const skill of agy_skills) {
      const legacy_path = path.join(cfg.legacy_skills_dir, skill.name);
      if (fs.existsSync(legacy_path) || is_reparse_point(legacy_path)) {
        archive_existing_entry(
          legacy_path,
          ctx.archive_root,
          path.join('antigravity', 'skills', skill.name)
        );
        archived_skills += 1;
      }
    }
    actions.push(
      `skills: skills.json (${skills_changed ? '已更新' : '已是最新'}, ${agy_skills.length} 个技能` +
        (archived_skills ? `, 已归档旧拷贝 ${archived_skills} 个` : '') +
        ')'
    );
  }

  // 3. Plugins (原生 plugins.json；自动归档已拆分的 ponytail，保留运行中插件等待用户安全归档)
  if (scopes.has('plugins')) {
    next_state.plugins = [];
    const agy_plugins = _resolve_plugins_for_harness(registry, 'antigravity');
    const grouped_dirs = new Map();
    for (const plugin of agy_plugins) {
      const parent_dir = to_posix_path(path.dirname(plugin.path));
      if (!grouped_dirs.has(parent_dir)) grouped_dirs.set(parent_dir, []);
      grouped_dirs.get(parent_dir).push(path.basename(plugin.path));
      next_state.plugins.push(plugin.name);
    }
    const plugin_entries = [...grouped_dirs.entries()].map(([dir_path, names]) => ({
      path: dir_path,
      include_only: names,
    }));
    const plugins_changed = write_json_validated(
      cfg.plugins_json,
      { entries: plugin_entries },
      ctx.backup_root,
      'antigravity_plugins.json'
    );

    // 拆到 skills/ponytail 的旧插件目录直接安全归档
    const legacy_ponytail = path.join(cfg.legacy_plugins_dir, 'ponytail');
    if (fs.existsSync(legacy_ponytail) || is_reparse_point(legacy_ponytail)) {
      archive_existing_entry(
        legacy_ponytail,
        ctx.archive_root,
        path.join('antigravity', 'plugins', 'ponytail')
      );
      actions.push('plugins: 已将旧 ponytail 插件目录归档至备份');
    }

    // 检查仍在旧位置存在的运行中插件，避免当前会话中断
    const remaining_legacy = [];
    for (const plugin of agy_plugins) {
      const legacy_dir = path.join(cfg.legacy_plugins_dir, path.basename(plugin.path));
      if (fs.existsSync(legacy_dir) || is_reparse_point(legacy_dir)) {
        remaining_legacy.push(path.basename(plugin.path));
      }
    }
    if (remaining_legacy.length > 0) {
      warnings.push(
        `Antigravity 旧插件目录暂留防当前会话中断: ${remaining_legacy.join(', ')}；重启前执行 agent-mgr.cmd archive-legacy-agy 即可安全归档并完全切到新目录`
      );
    }
    actions.push(`plugins: plugins.json (${plugins_changed ? '已更新' : '已是最新'}, ${agy_plugins.length} 个插件)`);
  }

  // 4. MCP (增量合并 mcp_config.json)
  if (scopes.has('mcp')) {
    const prev_mcp_names = new Set(state.antigravity?.mcp_servers || []);
    next_state.mcp_servers = [];
    const agy_mcp = resolve_mcp_for_harness(registry, 'antigravity');
    let current_json = { mcpServers: {} };
    if (fs.existsSync(cfg.mcp_config)) {
      const raw = fs.readFileSync(cfg.mcp_config, 'utf8').trim();
      if (raw) {
        current_json = JSON.parse(raw);
      }
      if (!current_json.mcpServers || typeof current_json.mcpServers !== 'object') {
        current_json.mcpServers = {};
      }
    }
    for (const old_name of prev_mcp_names) {
      if (!agy_mcp[old_name]) {
        delete current_json.mcpServers[old_name];
      }
    }
    for (const [name, server_cfg] of Object.entries(agy_mcp)) {
      if (server_cfg.transport === 'streamable-http' || server_cfg.url) {
        current_json.mcpServers[name] = { url: server_cfg.url };
      } else {
        const item = { command: server_cfg.command };
        if (server_cfg.args) item.args = server_cfg.args;
        if (server_cfg.env) item.env = server_cfg.env;
        current_json.mcpServers[name] = item;
      }
      next_state.mcp_servers.push(name);
    }
    const mcp_changed = write_json_validated(
      cfg.mcp_config,
      current_json,
      ctx.backup_root,
      'antigravity_mcp_config.json'
    );
    actions.push(`mcp: mcp_config.json (${mcp_changed ? '已更新' : '已是最新'}, ${next_state.mcp_servers.length} 个服务)`);
  }

  state.antigravity = next_state;
  return { actions, warnings };
}

/**
 * @brief  归档 Antigravity 旧插件目录（用于重启前彻底切换到新插件目录）
 */
export function archive_legacy_antigravity_plugins(registry, ctx) {
  const cfg = registry.harnesses.antigravity;
  const agy_plugins = _resolve_plugins_for_harness(registry, 'antigravity');
  const archived = [];
  for (const plugin of agy_plugins) {
    const dir_name = path.basename(plugin.path);
    const legacy_dir = path.join(cfg.legacy_plugins_dir, dir_name);
    if (fs.existsSync(legacy_dir) || is_reparse_point(legacy_dir)) {
      const dest = archive_existing_entry(
        legacy_dir,
        ctx.archive_root,
        path.join('antigravity', 'plugins', dir_name)
      );
      archived.push({ name: dir_name, backup: dest });
    }
  }
  return archived;
}

/* ============================================================================
 *
 * 【第 3 层】Codex 适配器区
 *
 * ==========================================================================*/

/**
 * @brief  同步公共资产到 Codex
 */
export function sync_codex(registry, state, ctx) {
  const cfg = registry.harnesses.codex;
  const scopes = _resolve_scopes(ctx);
  const actions = [];
  const warnings = [];
  const next_state = {
    skills: [...(state.codex?.skills || [])],
    mcp_servers: [...(state.codex?.mcp_servers || [])],
    plugins: [...(state.codex?.plugins || [])],
  };

  // 1. Rules
  if (scopes.has('rules') && _has_target(registry.rules?.targets, 'codex')) {
    const res = sync_file_link_or_copy(
      registry.rules.source,
      cfg.agents_md,
      ctx.backup_root,
      'codex_AGENTS.md'
    );
    actions.push(_format_rules_action(res, warnings));
  }

  // 2. Skills (Junction 链接，保留 .system 与非托管目录)
  if (scopes.has('skills')) {
    const prev_skills = state.codex?.skills || [];
    next_state.skills = [];
    const codex_skills = resolve_skills_for_harness(registry, 'codex');
    const target_skill_names = new Set(codex_skills.map((s) => s.name));
    for (const old_skill of prev_skills) {
      if (!target_skill_names.has(old_skill)) {
        const old_link = path.join(cfg.skills_dir, old_skill);
        if (is_reparse_point(old_link)) {
          fs.unlinkSync(old_link);
        }
      }
    }
    let created_links = 0;
    let archived_dirs = 0;
    for (const skill of codex_skills) {
      const link_path = path.join(cfg.skills_dir, skill.name);
      const res = ensure_junction(
        link_path,
        skill.path,
        ctx.archive_root,
        path.join('codex', 'skills', skill.name)
      );
      if (res.changed) created_links += 1;
      if (res.archived) archived_dirs += 1;
      next_state.skills.push(skill.name);
    }
    actions.push(
      `skills: ${codex_skills.length} 个 Junction (变更 ${created_links}, 归档旧拷贝 ${archived_dirs})`
    );
  }

  // 3. 本地 marketplace.json 生成
  const codex_plugins = scopes.has('plugins') ? _resolve_plugins_for_harness(registry, 'codex') : [];
  if (scopes.has('plugins')) {
    const local_codex_plugins = codex_plugins.filter((p) => p.origin === 'codex');
    const mkt_name = cfg.local_marketplace_name || 'agent-local';
    const mkt_json_path = path.join(cfg.local_marketplace_dir, '.agents', 'plugins', 'marketplace.json');
    const mkt_payload = {
      name: mkt_name,
      interface: { displayName: 'Local Agent Plugins' },
      plugins: local_codex_plugins.map((p) => ({
        name: p.name,
        source: {
          source: 'local',
          path: `./${path.relative(cfg.local_marketplace_dir, p.path).replace(/\\/g, '/')}`,
        },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: p.codex_category || 'Developer Tools',
      })),
    };
    write_json_validated(mkt_json_path, mkt_payload, ctx.backup_root, 'codex_marketplace.json');
    next_state.plugins = local_codex_plugins.map((p) => p.name);
  }

  // 4. config.toml (关闭冲突旧插件 + 托管块增量更新 + 严格解析校验)
  if (scopes.has('plugins') || scopes.has('mcp')) {
    const codex_mcp = scopes.has('mcp') ? resolve_mcp_for_harness(registry, 'codex') : {};
    if (scopes.has('mcp')) {
      next_state.mcp_servers = Object.keys(codex_mcp);
    }

    let toml_text = read_text_or_empty(cfg.config_toml);
    if (scopes.has('plugins')) {
      for (const dis_plugin of cfg.disable_plugins || []) {
        toml_text = _set_toml_plugin_disabled(toml_text, dis_plugin);
      }
    }
    // 跳过用户已在托管块外手写的同名 mcp_servers，避免 TOML 重复定义报错。
    const unmanaged_toml = upsert_managed_block(toml_text, '');
    let unmanaged_mcp = {};
    try {
      unmanaged_mcp = parse_toml(unmanaged_toml).mcp_servers || {};
    } catch {
      // 托管块外解析失败时交由后续 write_toml_validated 统一报错
    }
    const filtered_codex_mcp = {};
    for (const [name, server_cfg] of Object.entries(codex_mcp)) {
      if (Object.hasOwn(unmanaged_mcp, name)) {
        warnings.push(`Codex config.toml 已在托管块外定义 [mcp_servers.${name}]，跳过托管写入以免重复定义`);
      } else {
        filtered_codex_mcp[name] = server_cfg;
      }
    }
    let managed_toml = _build_codex_managed_toml(cfg, codex_plugins, filtered_codex_mcp);
    // 插件和 MCP 共用托管块。局部同步时原样保留未选择的段落。
    const start = toml_text.indexOf(MANAGED_START);
    const end = toml_text.indexOf(MANAGED_END);
    if (start >= 0 && end > start && !(scopes.has('plugins') && scopes.has('mcp'))) {
      const body = toml_text.slice(start + MANAGED_START.length, end).trim();
      const sections = body.split(/\r?\n(?=\[)/);
      const retained = sections.filter(section => section.startsWith('[mcp_servers.') !== scopes.has('mcp'));
      const parts = scopes.has('mcp') ? [...retained, managed_toml] : [managed_toml, ...retained];
      managed_toml = parts.map(part => part.trim()).filter(Boolean).join('\n\n');
    }
    const final_toml = upsert_managed_block(toml_text, managed_toml);
    const toml_changed = write_toml_validated(
      cfg.config_toml,
      final_toml,
      ctx.backup_root,
      'codex_config.toml'
    );
    actions.push(
      `config.toml: ${toml_changed ? '已更新' : '已是最新'} (插件 ${next_state.plugins.length}, MCP ${next_state.mcp_servers.length})`
    );
  }

  state.codex = next_state;
  return { actions, warnings };
}

/* ============================================================================
 *
 * 【第 4 层】dsh 适配器区
 *
 * ==========================================================================*/

/**
 * @brief  同步公共资产到 dsh
 */
export function sync_dsh(registry, state, ctx) {
  const cfg = registry.harnesses.dsh;
  const scopes = _resolve_scopes(ctx);
  const actions = [];
  const warnings = [];
  const next_state = {
    skills: [...(state.dsh?.skills || [])],
    mcp_servers: [...(state.dsh?.mcp_servers || [])],
    plugins: [...(state.dsh?.plugins || [])],
  };

  // 1. Rules
  if (scopes.has('rules') && _has_target(registry.rules?.targets, 'dsh')) {
    const res = sync_file_link_or_copy(
      registry.rules.source,
      cfg.agents_md,
      ctx.backup_root,
      'dsh_AGENTS.md'
    );
    actions.push(_format_rules_action(res, warnings));
  }

  // 2. Skills (Junction 链接，保留 good-learning 及其他非托管链接)
  if (scopes.has('skills')) {
    const prev_skills = state.dsh?.skills || [];
    next_state.skills = [];
    const dsh_skills = resolve_skills_for_harness(registry, 'dsh');
    const target_skill_names = new Set(dsh_skills.map((s) => s.name));
    for (const old_skill of prev_skills) {
      if (!target_skill_names.has(old_skill)) {
        const old_link = path.join(cfg.skills_dir, old_skill);
        if (is_reparse_point(old_link)) {
          fs.unlinkSync(old_link);
        }
      }
    }
    let created_links = 0;
    let archived_dirs = 0;
    for (const skill of dsh_skills) {
      const link_path = path.join(cfg.skills_dir, skill.name);
      const res = ensure_junction(
        link_path,
        skill.path,
        ctx.archive_root,
        path.join('dsh', 'skills', skill.name)
      );
      if (res.changed) created_links += 1;
      if (res.archived) archived_dirs += 1;
      next_state.skills.push(skill.name);
    }
    actions.push(
      `skills: ${dsh_skills.length} 个 Junction (变更 ${created_links}, 归档旧目录 ${archived_dirs})`
    );
  }

  // 3. Plugins (更新 desktop/package.json 的 link: 依赖与 node_modules Junction)
  if (scopes.has('plugins')) {
    next_state.plugins = [];
    const dsh_plugins = _resolve_plugins_for_harness(registry, 'dsh').filter(
      (p) => p.origin === 'dsh'
    );
    const pkg_json = JSON.parse(fs.readFileSync(cfg.package_json, 'utf8'));
    pkg_json.dependencies = pkg_json.dependencies || {};
    pkg_json.dsh = pkg_json.dsh || {};
    pkg_json.dsh.profile = pkg_json.dsh.profile || {};
    pkg_json.dsh.profile.bundles = pkg_json.dsh.profile.bundles || [];

    const nm_root = path.join(cfg.profile_dir, 'node_modules');
    let linked_plugins = 0;
    for (const plugin of dsh_plugins) {
      const pkg_name = plugin.package_name || plugin.name;
      pkg_json.dependencies[pkg_name] = `link:${to_posix_path(plugin.path)}`;

      const has_bundle = pkg_json.dsh.profile.bundles.includes(pkg_name);
      if (plugin.dsh_bundle === true && !has_bundle) {
        pkg_json.dsh.profile.bundles.push(pkg_name);
      }

      const nm_link = path.join(nm_root, ...pkg_name.split('/'));
      const link_res = ensure_junction(
        nm_link,
        plugin.path,
        ctx.archive_root,
        path.join('dsh', 'node_modules', ...pkg_name.split('/'))
      );
      if (link_res.changed) linked_plugins += 1;
      next_state.plugins.push(pkg_name);
    }

    const pkg_changed = write_json_validated(
      cfg.package_json,
      pkg_json,
      ctx.backup_root,
      'dsh_package.json'
    );
    actions.push(
      `plugins: package.json (${pkg_changed ? '已更新' : '已是最新'}, 托管 ${dsh_plugins.length} 个, 链接变更 ${linked_plugins})`
    );
  }

  // 4. MCP (托管块增量写入 cordis.patch.yml + 支持 !!js 标签解析校验)
  if (scopes.has('mcp')) {
    const dsh_mcp = resolve_mcp_for_harness(registry, 'dsh');
    next_state.mcp_servers = Object.keys(dsh_mcp);
    const patch_text = read_text_or_empty(cfg.cordis_patch);
    const managed_yaml = _build_dsh_managed_yaml(dsh_mcp);
    const final_yaml = upsert_managed_block(patch_text, managed_yaml);
    const yaml_changed = write_dsh_yaml_validated(
      cfg.cordis_patch,
      final_yaml,
      ctx.backup_root,
      'dsh_cordis.patch.yml'
    );
    actions.push(
      `mcp: cordis.patch.yml (${yaml_changed ? '已更新' : '已是最新'}, ${next_state.mcp_servers.length} 个服务)`
    );
  }

  if (state.dsh?.bridge) next_state.bridge = state.dsh.bridge;
  if (scopes.has('mcp') || scopes.has('plugins')) {
    if (registry.hub?.enabled === true) {
      next_state.bridge = sync_profile(cfg, next_state.bridge, ctx);
      actions.push('已同步 bridge-acp');
    } else if (next_state.bridge) {
      clean_profile(next_state.bridge);
      delete next_state.bridge;
    }
  }
  state.dsh = next_state;
  return { actions, warnings };
}

/* ============================================================================
 *
 * 【第 5 层】状态检查与清理区
 *
 * ==========================================================================*/

/**
 * @brief  检查三套 harness 当前配置与清单是否一致
 */
export function check_all_status(registry, ctx = {}) {
  const scopes = _resolve_scopes(ctx);
  const harnesses = _resolve_harnesses(ctx);
  const report = [];
  const rules_src_hash = scopes.has('rules') && registry.rules?.source && fs.existsSync(registry.rules.source)
    ? file_sha256(registry.rules.source)
    : null;

  // --- Antigravity ---
  if (harnesses.has('antigravity')) {
    const cfg = registry.harnesses.antigravity;
    const issues = [];
    if (scopes.has('rules')) {
      if (!fs.existsSync(cfg.agents_md) || file_sha256(cfg.agents_md) !== rules_src_hash) {
        issues.push('AGENTS.md 未同步');
      }
    }
    if (scopes.has('skills')) {
      if (!fs.existsSync(cfg.skills_json)) {
        issues.push('缺少 skills.json');
      } else {
        const sj = JSON.parse(fs.readFileSync(cfg.skills_json, 'utf8'));
        const expected = (registry.skills?.groups || [])
          .filter((g) => _has_target(g.targets, 'antigravity'))
          .map((g) => to_posix_path(g.path));
        const actual = (sj.entries || []).map((e) => e.path);
        for (const p of expected) {
          if (!actual.includes(p)) issues.push(`skills.json 缺少目录 ${p}`);
        }
      }
    }
    if (scopes.has('plugins')) {
      if (!fs.existsSync(cfg.plugins_json)) {
        issues.push('缺少 plugins.json');
      } else {
        const pj = JSON.parse(fs.readFileSync(cfg.plugins_json, 'utf8'));
        const agy_plugins = _resolve_plugins_for_harness(registry, 'antigravity');
        const registered = new Set((pj.entries || []).flatMap((e) => e.include_only || []));
        for (const p of agy_plugins) {
          if (!registered.has(path.basename(p.path))) {
            issues.push(`plugins.json 未注册 ${p.name}`);
          }
        }
        const shadowed = agy_plugins
          .map((p) => path.basename(p.path))
          .filter((n) => fs.existsSync(path.join(cfg.legacy_plugins_dir, n)));
        if (shadowed.length > 0) {
          issues.push(`旧插件目录仍存在(重启前执行 archive-legacy-agy): ${shadowed.join(', ')}`);
        }
      }
    }
    if (scopes.has('mcp')) {
      const agy_mcp = resolve_mcp_for_harness(registry, 'antigravity');
      const raw_mcp = fs.existsSync(cfg.mcp_config) ? fs.readFileSync(cfg.mcp_config, 'utf8').trim() : '';
      const mcp_json = raw_mcp ? JSON.parse(raw_mcp) : { mcpServers: {} };
      for (const [name, sc] of Object.entries(agy_mcp)) {
        const got = mcp_json.mcpServers?.[name];
        if (!_matches_server(got, sc, name)) {
          issues.push(`mcp_config.json 未匹配 ${name}`);
        }
      }
    }
    report.push({ harness: 'antigravity', ok: issues.length === 0, issues });
  }

  // --- Codex ---
  if (harnesses.has('codex')) {
    const cfg = registry.harnesses.codex;
    const issues = [];
    if (scopes.has('rules')) {
      if (!fs.existsSync(cfg.agents_md) || file_sha256(cfg.agents_md) !== rules_src_hash) {
        issues.push('AGENTS.md 未同步');
      }
    }
    if (scopes.has('skills')) {
      for (const skill of resolve_skills_for_harness(registry, 'codex')) {
        const link_path = path.join(cfg.skills_dir, skill.name);
        if (!is_reparse_point(link_path) || !paths_equal(read_link_resolved(link_path), skill.path)) {
          issues.push(`skill 链接异常: ${skill.name}`);
        }
      }
    }
    if (scopes.has('plugins') || scopes.has('mcp')) {
      try {
        const parsed = parse_toml(read_text_or_empty(cfg.config_toml));
        if (scopes.has('plugins')) {
          const mkt = cfg.local_marketplace_name || 'agent-local';
          for (const p of _resolve_plugins_for_harness(registry, 'codex')) {
            if (!parsed.plugins?.[`${p.name}@${mkt}`]?.enabled) {
              issues.push(`config.toml 未启用插件 ${p.name}@${mkt}`);
            }
          }
          for (const dis of cfg.disable_plugins || []) {
            if (parsed.plugins?.[dis]?.enabled === true) {
              issues.push(`冲突旧插件未关闭: ${dis}`);
            }
          }
        }
        if (scopes.has('mcp')) {
          for (const [name, sc] of Object.entries(resolve_mcp_for_harness(registry, 'codex'))) {
            const got = parsed.mcp_servers?.[name];
            if (!_matches_server(got, sc, name)) {
              issues.push(`config.toml 未匹配 MCP ${name}`);
            }
          }
        }
      } catch (err) {
        issues.push(`config.toml 解析失败: ${err.message}`);
      }
    }
    report.push({ harness: 'codex', ok: issues.length === 0, issues });
  }

  // --- dsh ---
  if (harnesses.has('dsh')) {
    const cfg = registry.harnesses.dsh;
    const issues = [];
    if (scopes.has('rules')) {
      if (!fs.existsSync(cfg.agents_md) || file_sha256(cfg.agents_md) !== rules_src_hash) {
        issues.push('AGENTS.md 未同步');
      }
    }
    if (scopes.has('skills')) {
      for (const skill of resolve_skills_for_harness(registry, 'dsh')) {
        const link_path = path.join(cfg.skills_dir, skill.name);
        if (!is_reparse_point(link_path) || !paths_equal(read_link_resolved(link_path), skill.path)) {
          issues.push(`skill 链接异常: ${skill.name}`);
        }
      }
    }
    if (scopes.has('plugins')) {
      const pkg_json = JSON.parse(fs.readFileSync(cfg.package_json, 'utf8'));
      const nm_root = path.join(cfg.profile_dir, 'node_modules');
      for (const p of _resolve_plugins_for_harness(registry, 'dsh')) {
        const pkg_name = p.package_name || p.name;
        const expected_dep = `link:${to_posix_path(p.path)}`;
        if (pkg_json.dependencies?.[pkg_name] !== expected_dep) {
          issues.push(`package.json 依赖未指向新路径: ${pkg_name}`);
        }
        const nm_link = path.join(nm_root, ...pkg_name.split('/'));
        if (!is_reparse_point(nm_link) || !paths_equal(read_link_resolved(nm_link), p.path)) {
          issues.push(`node_modules 链接异常: ${pkg_name}`);
        }
      }
    }
    if (scopes.has('mcp')) {
      try {
        const patch_arr = parse_dsh_yaml(read_text_or_empty(cfg.cordis_patch)) || [];
        if (registry.hub?.enabled) issues.push(...check_profile(cfg));
        for (const [name, sc] of Object.entries(resolve_mcp_for_harness(registry, 'dsh'))) {
          const hit = patch_arr.find(
            (item) => item?.id === `mcp-${name}` && item?.name === '@deepseek-ai/dsh-mcp-client'
          );
          if (!_matches_server(hit?.config, sc, name)) {
            issues.push(`cordis.patch.yml 未匹配 MCP ${name}`);
          }
        }
      } catch (err) {
        issues.push(`cordis.patch.yml 解析失败: ${err.message}`);
      }
    }
    report.push({ harness: 'dsh', ok: issues.length === 0, issues });
  }

  return report;
}

/**
 * @brief  清理本工具托管的链接与配置区块（不触碰非托管配置和 AGENTS.md）
 */
export function clean_managed(registry, state, ctx) {
  const logs = [];

  // Antigravity
  const agy = registry.harnesses.antigravity;
  for (const f of [agy.skills_json, agy.plugins_json]) {
    if (fs.existsSync(f)) {
      fs.unlinkSync(f);
      logs.push(`已移除 ${f}`);
    }
  }
  if (fs.existsSync(agy.mcp_config) && state.antigravity?.mcp_servers?.length) {
    const json = JSON.parse(fs.readFileSync(agy.mcp_config, 'utf8'));
    for (const name of state.antigravity.mcp_servers) {
      delete json.mcpServers?.[name];
    }
    write_json_validated(agy.mcp_config, json, ctx.backup_root, 'clean_antigravity_mcp.json');
    logs.push('已清理 Antigravity 托管 MCP 项');
  }

  // Codex
  const codex = registry.harnesses.codex;
  for (const s of state.codex?.skills || []) {
    const link_path = path.join(codex.skills_dir, s);
    if (is_reparse_point(link_path)) fs.unlinkSync(link_path);
  }
  if (fs.existsSync(codex.config_toml)) {
    const stripped = upsert_managed_block(read_text_or_empty(codex.config_toml), '');
    write_toml_validated(codex.config_toml, stripped, ctx.backup_root, 'clean_codex_config.toml');
    logs.push('已清理 Codex 托管区块与 skill 链接');
  }

  // dsh
  const dsh = registry.harnesses.dsh;
  clean_profile(state.dsh?.bridge);
  for (const s of state.dsh?.skills || []) {
    const link_path = path.join(dsh.skills_dir, s);
    if (is_reparse_point(link_path)) fs.unlinkSync(link_path);
  }
  if (fs.existsSync(dsh.cordis_patch)) {
    const stripped = upsert_managed_block(read_text_or_empty(dsh.cordis_patch), '');
    write_dsh_yaml_validated(dsh.cordis_patch, stripped, ctx.backup_root, 'clean_dsh_cordis.patch.yml');
    logs.push('已清理 dsh 托管 MCP 区块与 skill 链接');
  }

  state.antigravity = {};
  state.codex = {};
  state.dsh = {};
  return logs;
}
