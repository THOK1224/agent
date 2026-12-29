/** 子进程代理路由与本机直连传输。 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';

export const NO_PROXY = 'localhost,127.0.0.1,::1,127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,<local>';
const ROUTES = { codex: 'proxy', antigravity: 'proxy', dsh: 'direct' };

export function parse_proxy_server(raw = '') {
  const ports = {};
  for (const part of raw.split(';')) {
    const match = /^(?:(https?|socks)=)?(.+)$/i.exec(part.trim());
    if (!match) continue;
    let url = match[2].trim();
    if (!url.includes('://')) url = 'http://' + url;
    if (URL.canParse(url)) ports[match[1]?.toLowerCase() || 'all'] = url;
  }
  const http = ports.http || ports.all || ports.https;
  return http ? { http, https: ports.https || ports.all || http } : null;
}

export function system_proxy(query = execFileSync) {
  if (process.platform !== 'win32' && query === execFileSync) return null;
  try {
    const output = query('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!Number(/ProxyEnable\s+REG_DWORD\s+(\S+)/i.exec(output)?.[1])) return null;
    return parse_proxy_server(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(output)?.[1]);
  } catch { return null; }
}

function _proxy(config, probe) {
  switch (config.mode || 'follow_system') {
    case 'manual': {
      const proxy = parse_proxy_server(config.proxy_url);
      if (!proxy) throw new Error('无效的 proxy_url');
      return proxy;
    }
    case 'direct': return null;
    case 'follow_system': return probe();
    default: throw new Error('无效的代理模式');
  }
}

export function child_env(harness, settings = {}, base = process.env, probe = system_proxy) {
  const config = settings.network || settings;
  const env = { ...base };
  for (const key of Object.keys(env)) if (/^(http|https|all|no)_proxy$/i.test(key)) delete env[key];
  const route = config.routes?.[harness] ?? config.harnesses?.[harness] ?? ROUTES[harness];
  const proxy = route === 'proxy' && _proxy(config, probe);
  if (proxy) {
    env.http_proxy = env.HTTP_PROXY = proxy.http;
    env.https_proxy = env.HTTPS_PROXY = env.all_proxy = env.ALL_PROXY = proxy.https;
  }
  const extra = String(config.no_proxy || '').split(/[,\s]+/).filter(Boolean);
  env.NO_PROXY = env.no_proxy = [...new Set([...NO_PROXY.split(','), ...extra])].join(',');
  return env;
}

/** 独立 Agent 不继承 Node 全局代理。只允许本机地址，不跟随重定向。 */
export function local_fetch(url, { method = 'GET', headers, body, signal } = {}) {
  const dest = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(dest.hostname)) throw new Error('需要本机地址');
  if (!['http:', 'https:'].includes(dest.protocol)) throw new Error('需要 HTTP 或 HTTPS');
  const transport = dest.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request_headers = body == null ? headers : { ...headers, 'content-length': Buffer.byteLength(body) };
    const req = transport.request(dest, { method, headers: request_headers, signal, agent: new transport.Agent({ keepAlive: false }) }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode,
          headers: res.headers, text: async () => text, json: async () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export function runtime_bins(registry = {}, env = process.env) {
  const { codex = {}, dsh = {}, antigravity = {} } = registry.harnesses || {};
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  function _find(name) {
    for (const dir of dirs) {
      const bin = path.join(dir, name + (process.platform === 'win32' ? '.exe' : ''));
      if (fs.existsSync(bin)) return bin;
    }
  }
  const default_codex = 'O:\\VS Code Community\\agent\\codex\\bin\\codex.exe';
  return {
    codex: env.AGENT_HUB_CODEX_BIN || env.DUET_CODEX_BIN || codex.bin ||
      (fs.existsSync(default_codex) ? default_codex : _find('codex') || default_codex),
    dsh: env.AGENT_HUB_DSH_BIN || dsh.bin || path.join(env.APPDATA || '', 'npm/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    antigravity: env.AGENT_HUB_AGY_BIN || env.DUET_AGY_BIN || antigravity.bin || _find('agy') ||
      path.join(env.LOCALAPPDATA || '', 'agy/bin/agy.exe'),
  };
}

async function _tcp(host, port) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port, timeout: 1200 });
    const finish = ok => { socket.destroy(); resolve(ok); };
    socket.on('connect', () => finish(true)).on('timeout', () => finish(false)).on('error', () => finish(false));
  });
}

export async function diagnose_network(registry = {}, settings = {}) {
  const system = system_proxy();
  const proxy = _proxy(settings.network || registry.network || settings, () => system);
  const ports = [];
  for (const address of new Set(proxy ? Object.values(proxy) : [])) {
    const url = new URL(address);
    ports.push({ address: url.host, reachable: await _tcp(url.hostname, url.port || (url.protocol === 'https:' ? 443 : 80)) });
  }
  const server = net.createServer(socket => socket.end());
  const loopback = await new Promise(resolve => {
    server.once('error', () => resolve(false));
    server.listen(0, '127.0.0.1', async () => {
      const ok = await _tcp('127.0.0.1', server.address().port);
      server.close();
      resolve(ok);
    });
  });
  const runtimes = {};
  for (const [name, bin] of Object.entries(runtime_bins(registry))) {
    runtimes[name] = { bin, exists: fs.statSync(bin, { throwIfNoEntry: false })?.isFile() || false };
  }
  return { system, ports, loopback, runtimes };
}

export { local_fetch as localFetch, diagnose_network as diagnoseNetwork };
