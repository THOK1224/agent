/** 本机代理与直连测试，无外网请求。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { child_env, system_proxy, parse_proxy_server, NO_PROXY, localFetch, diagnoseNetwork } from '../hub/network.mjs';

test('系统代理单地址、分类地址、禁用、手动代理和直连', () => {
  const mock = () => system_proxy(() => 'ProxyEnable    REG_DWORD  0x1\n ProxyServer REG_SZ http=a:1;https=b:2\r\n');
  assert.equal(system_proxy(() => 'ProxyEnable REG_DWORD 0x0\nProxyServer REG_SZ a:2'), null);
  assert.deepEqual(parse_proxy_server('127.0.0.1:7877'), { http: 'http://127.0.0.1:7877', https: 'http://127.0.0.1:7877' });
  const base = { http_proxy: 'bad', All_Proxy: 'bad', HTTPS_PROXY: 'bad' };
  const env = child_env('codex', {}, base, mock);
  assert.equal(env.http_proxy, 'http://a:1');
  assert.equal(env.HTTPS_PROXY, 'http://b:2');
  assert.equal(env.NO_PROXY, NO_PROXY);
  assert.equal(env.no_proxy, NO_PROXY);
  for (const [h, config] of [['dsh', {}], ['codex', { mode: 'direct' }], ['antigravity', { routes: { antigravity: 'direct' } }]]) {
    assert.deepEqual(child_env(h, config, base, mock), { no_proxy: NO_PROXY, NO_PROXY });
  }
  const manual = child_env('dsh', { mode: 'manual', proxy_url: 'http://a:3', routes: { dsh: 'proxy' } }, {});
  assert.equal(manual.ALL_PROXY, 'http://a:3');
});

test('localFetch 绕过启动时启用的 NODE_USE_ENV_PROXY，诊断 TCP 和回环', async t => {
  const server = http.createServer((req, res) => res.end('local'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  assert.equal(await (await localFetch(url)).text(), 'local');
  const code = "import {localFetch} from '" + new URL('../hub/network.mjs', import.meta.url) +
    "';if (await (await localFetch('" + url + "')).text() !== 'local') process.exitCode = 1";
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '' };
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env, stdio: 'inherit', timeout: 5000 });
  assert.equal((await once(child, 'close'))[0], 0);
  const report = await diagnoseNetwork({}, { mode: 'manual', proxy_url: url });
  assert.equal(report.loopback, true);
  assert.equal(report.ports[0].reachable, true);
  assert.equal(Object.keys(report.runtimes).length, 3);
});
