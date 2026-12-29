/**
 *******************************************************************************
 * @file  cli.mjs
 * @brief Agent-Hub 服务与公共资产管理 CLI
 *******************************************************************************
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensure_dir, load_yaml_file } from './fs_utils.mjs';
import {
  ALL_HARNESSES,
  ALL_SCOPES,
  archive_legacy_antigravity_plugins,
  check_all_status,
  clean_managed,
  sync_antigravity,
  sync_codex,
  sync_dsh,
} from './adapters.mjs';

const MANAGER_DIR = path.dirname(fileURLToPath(import.meta.url));
const AGENT_ROOT = path.resolve(MANAGER_DIR, '..');
const REGISTRY_PATH = process.env.AGENT_HUB_REGISTRY || path.join(AGENT_ROOT, 'registry.yaml');
const ASSET_HOME = process.env.AGENT_HUB_REGISTRY ? path.dirname(REGISTRY_PATH) : MANAGER_DIR;
const STATE_PATH = path.join(ASSET_HOME, '.state.json');
const BACKUP_ROOT = path.join(ASSET_HOME, '.backups');
const ARCHIVE_ROOT = path.join(BACKUP_ROOT, 'migrated-originals');

/* === 【第 1 层】参数与状态区 === */
function _load_state(file = STATE_PATH) {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function _save_state(state, file = STATE_PATH) {
  ensure_dir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function _print_usage() {
  console.log('用法: agent-mgr <command> [--only rules,skills,plugins,mcp] [--harness antigravity,codex,dsh]');
  console.log('命令:');
  console.log('  serve [--port N]    启动本机 Hub');
  console.log('  ui                  打开控制台');
  console.log('  shortcut            在桌面与开始菜单创建 Agent-Hub 快捷方式');
  console.log('  mcp --caller <h>    启动 stdio MCP 服务');
  console.log('  doctor              检查网络与运行时');
  console.log('  sync                按 registry.yaml 幂等同步到 Antigravity / Codex / dsh');
  console.log('  status              检查三套 harness 当前注册状态与漂移');
  console.log('  clean               清理本工具托管的链接与配置块（不删非托管项）');
  console.log('  archive-legacy-agy  将 Antigravity 旧插件目录安全归档至备份（重启前执行）');
}

function _parse_csv_option(argv, flag, allowed) {
  let raw = null;
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1]) {
      raw = argv[i + 1];
      break;
    }
    if (argv[i].startsWith(prefix)) {
      raw = argv[i].slice(prefix.length);
      break;
    }
  }
  if (!raw) return new Set(allowed);
  const valid = new Set(allowed);
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of items) {
    if (!valid.has(item)) {
      throw new Error(`无效的 ${flag} 参数: ${item}（可选: ${allowed.join(', ')}）`);
    }
  }
  return new Set(items);
}

/* === 【第 2 层】资产命令区 === */
export function sync_registry(registry, ctx = {}) {
  ctx = { backup_root: BACKUP_ROOT, archive_root: ARCHIVE_ROOT, ...ctx };
  const state = _load_state(ctx.state_path);
  const runners = [
    ['antigravity', sync_antigravity],
    ['codex', sync_codex],
    ['dsh', sync_dsh],
  ];
  const report = [];

  for (const [name, fn] of runners) {
    if (ctx.harnesses && !ctx.harnesses.has(name)) continue;
    report.push({ name, ...fn(registry, state, ctx) });
  }

  _save_state(state, ctx.state_path);
  return report;
}

function _cmd_sync(registry, ctx) {
  const all_warnings = [];
  for (const { name, actions, warnings } of sync_registry(registry, ctx)) {
    console.log('\n[' + name + ']');
    for (const line of actions) console.log('  - ' + line);
    for (const w of warnings) all_warnings.push(w);
  }
  if (all_warnings.length > 0) {
    console.log('\n[注意]');
    for (const w of new Set(all_warnings)) console.log(`  ! ${w}`);
  }
  console.log('\n同步完成。');
}

function _cmd_status(registry, ctx) {
  const report = check_all_status(registry, ctx);
  let has_issue = false;
  for (const item of report) {
    console.log(`\n[${item.harness}] ${item.ok ? 'OK' : 'WARN/DIFF'}`);
    for (const issue of item.issues) {
      has_issue = true;
      console.log(`  ! ${issue}`);
    }
  }
  process.exitCode = has_issue ? 1 : 0;
}

function _cmd_clean(registry, ctx) {
  const state = _load_state();
  const logs = clean_managed(registry, state, ctx);
  _save_state(state);
  for (const line of logs) console.log(`- ${line}`);
  console.log('清理完成。');
}

function _cmd_archive_legacy_agy(registry, ctx) {
  const archived = archive_legacy_antigravity_plugins(registry, ctx);
  if (archived.length === 0) {
    console.log('没有需要归档的 Antigravity 旧插件目录。');
    return;
  }
  for (const item of archived) {
    console.log(`- 已归档 ${item.name} -> ${item.backup}`);
  }
  console.log('完成，请重启 Antigravity 使 plugins.json 生效。');
}

/* === 【第 3 层】命令入口区 === */
async function main() {
  const cmd = process.argv[2];
  if (!cmd || cmd === '-h' || cmd === '--help') {
    _print_usage();
    return;
  }

  if (!fs.existsSync(REGISTRY_PATH)) {
    console.error(`缺少本机配置文件: ${REGISTRY_PATH}`);
    console.error('请先复制 registry.example.yaml 为 registry.yaml 并填写本机路径。');
    process.exitCode = 1;
    return;
  }

  const registry = load_yaml_file(REGISTRY_PATH);
  const args = process.argv.slice(3);
  const scopes = _parse_csv_option(args, '--only', ALL_SCOPES);
  const harnesses = _parse_csv_option(args, '--harness', ALL_HARNESSES);
  const ctx = { backup_root: BACKUP_ROOT, archive_root: ARCHIVE_ROOT, scopes, harnesses };

  switch (cmd) {
    case 'serve': {
      const { serve } = await import('./hub/daemon.mjs');
      const port = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : undefined;
      const daemon = await serve({ registry, registry_path: REGISTRY_PATH, port });
      console.log(daemon.info.url);
      break;
    }
    case 'doctor': {
      const { diagnose_network } = await import('./hub/network.mjs');
      console.log(JSON.stringify(await diagnose_network(registry), null, 2));
      break;
    }
    case 'ui':
    case 'mcp': {
      const { start_mcp, ensure_daemon, open_ui } = await import('./hub/mcp_server.mjs');
      if (cmd === 'ui') open_ui((await ensure_daemon()).url);
      else await start_mcp(args.includes('--caller') && args[args.indexOf('--caller') + 1]);
      break;
    }
    case 'shortcut': {
      if (process.platform !== 'win32') throw new Error('仅 Windows 支持创建快捷方式');
      const { execFileSync } = await import('node:child_process');
      const vbs = path.join(AGENT_ROOT, 'Agent-Hub.vbs');
      const ico = path.join(MANAGER_DIR, 'ui/agent-hub.ico');
      const ps = [
        '$ws = New-Object -ComObject WScript.Shell',
        'foreach ($dir in @([Environment]::GetFolderPath("Desktop"), [Environment]::GetFolderPath("Programs"))) {',
        '  $lnk = $ws.CreateShortcut((Join-Path $dir "Agent-Hub.lnk"))',
        '  $lnk.TargetPath = "wscript.exe"',
        `  $lnk.Arguments = '"${vbs.replace(/"/g, '""')}"'`,
        `  $lnk.WorkingDirectory = '${AGENT_ROOT.replace(/'/g, "''")}'`,
        fs.existsSync(ico) ? `  $lnk.IconLocation = '${ico.replace(/'/g, "''")}'` : '',
        '  $lnk.Description = "Agent-Hub 多 Harness 协作控制台"',
        '  $lnk.Save()',
        '  Write-Output (Join-Path $dir "Agent-Hub.lnk")',
        '}',
      ].filter(Boolean).join('; ');
      console.log(execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim());
      break;
    }
    case 'sync':
      _cmd_sync(registry, ctx);
      break;
    case 'status':
      _cmd_status(registry, ctx);
      break;
    case 'clean':
      _cmd_clean(registry, ctx);
      break;
    case 'archive-legacy-agy':
      _cmd_archive_legacy_agy(registry, ctx);
      break;
    default:
      console.error(`未知命令: ${cmd}`);
      _print_usage();
      process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
