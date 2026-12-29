/** 使用独立 registry 和三套临时配置验证新旧命令。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { parse as parse_toml } from 'smol-toml';
import { temp_dir, write } from './helpers.mjs';
import { serve } from '../hub/daemon.mjs';
import { local_fetch } from '../hub/network.mjs';

function _fixture(home) {
  const agy = path.join(home, 'gemini');
  const codex = path.join(home, 'codex');
  const dsh = path.join(home, 'dsh');
  const profile_dir = path.join(dsh, 'profiles/desktop');
  const targets = ['codex', 'dsh', 'antigravity'];
  const entry = { command: process.execPath, args: ['fake'], targets };
  const registry = { harnesses: {
    antigravity: { home: agy, mcp_config: write(path.join(agy, 'mcp_config.json'), { mcpServers: { keep: { command: 'keep' } } }),
      plugins_json: path.join(agy, 'plugins.json'), skills_json: path.join(agy, 'skills.json'),
      legacy_plugins_dir: path.join(agy, 'plugins') },
    codex: { home: codex, local_marketplace_dir: path.join(codex, 'local'),
      config_toml: write(path.join(codex, 'config.toml'), 'model = "mine"\n') },
    dsh: { home: dsh, profile_dir,
      package_json: write(path.join(profile_dir, 'package.json'), { dependencies: { 'dsh-web-app': '1', plugin: '1' },
        dsh: { profile: { bundles: ['plugin', '@deepseek-ai/dsh-desktop-host'] } } }),
      cordis_patch: write(path.join(profile_dir, 'cordis.patch.yml'),
        '- id: keep\n  name: "@deepseek-ai/dsh-mcp-client"\n  config:\n    serverName: keep\n    command: keep\n') },
  }, mcp: { blender: { ...entry }, 'vofa-serial': { ...entry } }, plugins: [] };
  const file = path.join(home, 'registry.yaml');
  const save = () => write(file, YAML.stringify(registry));
  function cli(...args) {
    const fd = fs.openSync(path.join(home, 'cli.log'), 'w');
    try {
      const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../cli.mjs'), ...args],
        { stdio: ['ignore', fd, fd], env: { ...process.env, AGENT_HUB_REGISTRY: file, AGENT_HUB_HOME: home } });
      assert.equal(result.status, 0, fs.readFileSync(path.join(home, 'cli.log'), 'utf8'));
    } finally { fs.closeSync(fd); }
  }
  return { registry, save, cli, bridge: path.join(dsh, 'profiles/bridge-acp') };
}

test('原 sync/status/clean/归档与启用 Hub 后的幂等同步', t => {
  const home = temp_dir(t);
  const { registry, save, cli, bridge } = _fixture(home);
  const { antigravity, codex, dsh } = registry.harnesses;
  const read = file => fs.readFileSync(file, 'utf8');
  const servers = () => ({
    antigravity: JSON.parse(read(antigravity.mcp_config)).mcpServers,
    codex: parse_toml(read(codex.config_toml)).mcp_servers,
    dsh: Object.fromEntries(YAML.parse(read(dsh.cordis_patch)).map(i => [i.config.serverName, i.config])),
  });
  save();
  cli('sync', '--only', 'mcp');
  cli('status', '--only=mcp');
  cli('archive-legacy-agy');
  assert.equal(fs.existsSync(bridge), false);
  for (const map of Object.values(servers())) {
    assert.ok(map.blender && map['vofa-serial']);
    assert.equal(map['agent-hub'], undefined);
  }
  registry.hub = { enabled: true, env: { CUSTOM: 'OK' }, sync_proxy: true };
  registry.network = { mode: 'manual', proxy_url: 'http://127.0.0.1:7777' };
  save();
  cli('sync', '--only=mcp');
  cli('sync', '--only=mcp');
  cli('sync', '--only=plugins', '--harness=codex');
  cli('status', '--only=mcp');
  for (const [name, map] of Object.entries(servers())) {
    const hub = map['agent-hub'];
    assert.deepEqual(hub.args.slice(-3), ['mcp', '--caller', name]);
    assert.equal(hub.env.CUSTOM, 'OK');
    assert.equal(hub.env.HTTP_PROXY, name === 'dsh' ? undefined : registry.network.proxy_url);
    assert.ok(map.blender && map['vofa-serial']);
  }
  const pkg = JSON.parse(read(path.join(bridge, 'package.json')));
  assert.deepEqual(pkg.dependencies, { plugin: '1' });
  assert.deepEqual(pkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app', 'plugin']);
  const patch = YAML.parse(read(path.join(bridge, 'cordis.patch.yml')));
  assert.deepEqual(patch.map(i => i.config.serverName), ['keep', 'blender', 'vofa-serial', 'agent-hub']);
  const user = write(path.join(bridge, 'user.txt'), 'keep');
  cli('clean');
  assert.equal(read(user), 'keep');
  assert.ok(!fs.existsSync(path.join(bridge, 'package.json')));
  assert.deepEqual(Object.keys(servers().antigravity), ['keep']);
  assert.deepEqual(Object.keys(servers().dsh), ['keep']);
  assert.equal(parse_toml(read(codex.config_toml)).model, 'mine');
  assert.equal(servers().codex, undefined);
});

test('REST 资产同步和状态复用独立 registry 的 CLI 状态文件', async t => {
  const home = temp_dir(t);
  const { registry, save, cli } = _fixture(home);
  registry.hub = { enabled: true };
  save();
  const daemon = await serve({ home, registry_path: path.join(home, 'registry.yaml'), port: 0 });
  try {
    const { url, token } = daemon.info;
    const response = await local_fetch(url + '/api/registry/sync', { method: 'POST',
      headers: { 'x-hub-token': token }, body: JSON.stringify({ scopes: ['mcp'] }) });
    assert.equal((await response.json()).length, 3);
    const status = await local_fetch(url + '/api/registry/status?only=mcp');
    assert.ok((await status.json()).every(item => item.ok));
    assert.equal(fs.existsSync(path.join(home, '.state.json')), true);
    cli('clean');
  } finally { await daemon.close(); }
});
