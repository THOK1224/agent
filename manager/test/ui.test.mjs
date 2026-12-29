/** 本机 UI 静态资源、同源 API 与实时事件联调。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '../hub/daemon.mjs';
import { local_fetch, child_env, NO_PROXY } from '../hub/network.mjs';
import { temp_dir, write } from './helpers.mjs';

const UI = path.resolve(import.meta.dirname, '../ui');

/* === 【第 1 层】守护进程与同源接口验证区 === */

async function _start(t) {
  let daemon;
  // node:test 按注册顺序清理，须先释放 Windows 上的 SQLite 文件句柄。
  t.after(() => daemon?.close());
  const home = temp_dir(t);
  const registry_path = write(path.join(home, 'registry.yaml'), '# 本机清单\nharnesses: {}\nnetwork: {mode: direct}\n');
  const fake = ({ on_event, authorize, on_session }) => ({
    async run(task) {
      on_session(task.id);
      on_event('item/agentMessage/delta', { delta: '<script>literal</script>' });
      const result = await authorize({ kind: 'command', target: task.prompt, payload: { args: ['中文', 'a&b'] } });
      return { result, external_session_id: task.id };
    },
  });
  daemon = await serve({ registry_path, home, port: 0, factories: { codex: fake, dsh: fake, antigravity: fake } });
  const { url } = daemon.info;
  const { token } = await (await local_fetch(url + '/api/bootstrap')).json();
  assert.equal(typeof token, 'string');
  async function api(route, method = 'GET', body) {
    const response = await local_fetch(url + '/api/' + route, { method,
      headers: { origin: url, 'content-type': 'application/json', 'x-hub-token': token }, body: JSON.stringify(body) });
    const value = await response.json();
    assert.equal(response.status, 200, value.error);
    return value;
  }
  return { url, home, api };
}

test('UI 静态资源、MIME、模块引用、无外部依赖与 JS 语法', async t => {
  const { url } = await _start(t);
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ico': 'image/x-icon' };
  for (const file of fs.readdirSync(UI)) {
    const ext = path.extname(file);
    const response = await local_fetch(url + '/' + (file === 'index.html' ? '' : file));
    assert.equal(response.status, 200);
    if (ext === '.ico') {
      assert.equal(response.headers['content-type'], 'image/x-icon');
      continue;
    }
    assert.equal(response.headers['content-type'], types[ext] + '; charset=utf-8');
    const body = await response.text();
    assert.equal(body, fs.readFileSync(path.join(UI, file), 'utf8'));
    assert.doesNotMatch(body, /(?:src|href)=["'](?:https?:)?\/\/|@import|node_modules|unpkg\.com|jsdelivr\.net|vite\/client|webpack/i);
    if (ext === '.html') {
      assert.match(body, /type="module" src="\/app.js"/);
      assert.match(body, /href="\/styles.css"/);
      for (const page of ['projects', 'workspaces', 'approvals', 'swarms', 'permissions', 'assets', 'network']) {
        assert.ok(body.includes('href="#' + page + '"'));
      }
    }
    if (ext.endsWith('js')) {
      for (const [, spec] of body.matchAll(/from ['"]([^'"]+)['"]/g)) {
        assert.match(spec, /^\.\/[\w-]+\.m?js$/);
        assert.ok(fs.existsSync(path.join(UI, spec)));
      }
      const check = spawnSync(process.execPath, ['--check', path.join(UI, file)], { stdio: 'inherit' });
      assert.equal(check.status, 0, file);
    }
  }
  for (const endpoint of ['/api/../hub/daemon.mjs', '/%2e%2e%2fhub%2fdaemon.mjs', '/registry.yaml']) {
    assert.equal((await local_fetch(url + endpoint)).status, 404);
  }
});

test('UI 令牌、网络默认值、规则 CRUD 与 YAML 原文和冲突保护', async t => {
  const { api, url } = await _start(t);
  const refused = await local_fetch(url + '/api/settings', { method: 'PUT', body: '{}' });
  assert.equal(refused.status, 403);
  const network = { mode: 'manual', proxy_url: 'http://127.0.0.1:7880', routes: { dsh: 'direct' },
    no_proxy: 'localhost,example.internal\n*.test' };
  const defaults = { codex: { model: 'fake', effort: 'high', fast_mode: true } };
  await api('settings', 'PUT', { network, defaults });
  const settings = await api('settings');
  assert.deepEqual(settings.defaults, defaults);
  const env = child_env('codex', settings, {});
  assert.equal(env.NO_PROXY, NO_PROXY + ',example.internal,*.test');
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.HTTP_PROXY, network.proxy_url);
  const [rule] = await api('permissions/rules', 'POST', { category: 'command', pattern: 'demo', action: 'ask' });
  await api('permissions/rules', 'PUT', { id: rule.id, action: 'deny' });
  assert.equal((await api('permissions/rules'))[0].action, 'deny');
  assert.deepEqual(await api('permissions/rules', 'DELETE', { id: rule.id }), []);
  const endpoint = 'registry?format=yaml';
  const { yaml: original } = await api(endpoint);
  const yaml = original + 'hub: {enabled: true}\n';
  await api(endpoint, 'PUT', { original, yaml });
  assert.equal((await api(endpoint)).yaml, yaml);
  await assert.rejects(api(endpoint, 'PUT', { original, yaml: original }), /重新载入/);
  await assert.rejects(api(endpoint, 'PUT', { yaml: 'malformed: [' }));
  assert.equal((await api('registry')).hub.enabled, true);
});

test('UI 真实 SSE 订阅、任务挂起和恢复、Swarm 留言和取消', { timeout: 10000 }, async t => {
  const { api, home, url } = await _start(t);
  const stream = http.get(url + '/api/events', { headers: { origin: url }, agent: false });
  try {
    const [res] = await once(stream, 'response');
    assert.equal(res.headers['content-type'], 'text/event-stream');
    res.setEncoding('utf8');
    const events = [];
    let buffer = '';
    res.on('data', chunk => {
      buffer += chunk;
      const frames = buffer.split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        const match = /^event: (.+)\ndata: (.+)$/.exec(frame);
        if (match) events.push({ kind: match[1], value: JSON.parse(match[2]) });
      }
    });
    await api('settings', 'PUT', { permissions: { default: 'default' } });
    const task = await api('tasks', 'POST', { target: 'codex', cwd: home, prompt: '检查', fast_mode: true });
    const [approval] = await api('approvals');
    assert.equal(approval.task_id, task.id);
    assert.equal(approval.payload_json.args[0], '中文');
    assert.equal((await api('tasks/' + task.id)).status, 'waiting_approval');
    await api('approvals/' + approval.id + '/resolve', 'POST', { decision: 'allow_always' });
    const done = await api('tasks/' + task.id + '/wait', 'POST', { wait_seconds: 1 });
    assert.equal(done.result, 'allow_always');
    const swarm = await api('swarms', 'POST', { title: '组', cwd: home,
      workers: [{ target: 'codex', prompt: 'x' }, { target: 'dsh', prompt: 'y' }] });
    const base = 'swarms/' + swarm.id;
    await api(base + '/board', 'POST', { content: '新留言', sender: '用户' });
    assert.equal((await api(base + '/board'))[0].content, '新留言');
    await api(base + '/stop', 'POST', {});
    assert.deepEqual(await api('approvals'), []);
    for (let i = 0; i < 100 && !events.some(e => e.value.status === 'cancelled'); i++) await sleep(10);
    for (const kind of ['settings.updated', 'task.updated', 'task.event', 'approval.created', 'approval.resolved',
      'swarm.updated', 'swarm.message']) assert.ok(events.some(e => e.kind === kind), kind);
    assert.ok(events.some(e => e.kind === 'approval.resolved' && e.value.id === approval.id));
    assert.ok(events.some(e => e.kind === 'swarm.message' && e.value.content === '新留言'));
  } finally { stream.destroy(); }
});

/* === 【第 2 层】无浏览器环境的视图与表单验证区 === */
// 仅模拟当前组件使用的 DOM 接口。应用模块、事件处理、鉴权和 HTTP 均运行实际代码。
class Element extends EventTarget {
  constructor(tag) {
    super();
    this.tag = tag;
    this.childNodes = [];
    this.style = { setProperty() {} };
    this.classList = { toggle() {}, add() {}, remove() {}, contains() { return false; } };
  }
  append(...items) {
    for (const item of items) {
      if (item instanceof Element) {
        item.remove();
        item.parent = this;
        if (this.tag === 'select' && !this.childNodes.length) this.value = item.value;
      }
      this.childNodes.push(item);
    }
  }
  remove() {
    if (this.parent) this.parent.childNodes = this.parent.childNodes.filter(n => n !== this);
    this.parent = null;
  }
  replaceChildren(...items) { this.childNodes = []; this.append(...items); }
  get firstChild() { return this.childNodes[0]; }
  get childElementCount() { return this.childNodes.length; }
  get isConnected() { return !!this.parent; }
  get textContent() { return this.childNodes.map(n => n.textContent ?? n).join(''); }
  set textContent(value) { this.replaceChildren(String(value)); }
  find(test) {
    if (test(this)) return this;
    for (const n of this.childNodes) {
      const match = n instanceof Element && n.find(test);
      if (match) return match;
    }
  }
  setAttribute(key, value) { this[key] = value; }
  querySelector(selector) { return this.find(n => n.className === selector.slice(1)); }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

test('实际 ESM 六视图渲染、抽屉派发、审批计数与配置提交', async t => {
  const { home, url, api } = await _start(t);
  const doc = new EventTarget();
  const nodes = new Map();
  doc.body = new Element('body');
  doc.documentElement = new Element('html');
  doc.createDocumentFragment = () => new Element('fragment');
  doc.createElement = tag => new Element(tag);
  doc.createElementNS = (_, tag) => new Element(tag);
  doc.querySelectorAll = () => [];
  doc.querySelector = key => {
    if (!nodes.has(key)) nodes.set(key, new Element(key));
    return nodes.get(key);
  };
  let stream;
  const mocks = {
    document: doc, window: Object.assign(new EventTarget(), { scrollTo() {}, setInterval() {} }), location: { hash: '' },
    Option: class extends Element {
      constructor(text, value) { super('option'); this.textContent = text; this.value = value; }
    },
    EventSource: class extends EventTarget {
      constructor(endpoint) { super(); assert.equal(endpoint, '/api/events'); stream = this; }
    },
    fetch: (path, options) => local_fetch(url + path, options),
  };
  for (const [key, value] of Object.entries(mocks)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  const view = doc.querySelector('#view');
  const drawer = doc.querySelector('#drawer');
  const actions = doc.querySelector('#actions');
  const click = (node, text) => node.find(n => n.tag === 'button' && n.textContent === text).onclick();
  async function until(check) {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await sleep(10);
    }
    assert.fail(doc.querySelector('#notice').textContent || view.textContent);
  }
  async function go(page, text) {
    location.hash = '#' + page;
    window.dispatchEvent(new Event('hashchange'));
    await until(() => view.textContent.includes(text));
  }
  await import('../ui/app.js');
  await until(() => stream && view.textContent.includes('项目'));
  await go('workspaces', '任务调用树');
  await click(actions, '新建任务');
  await until(() => drawer.open && drawer.find(n => n.placeholder === '选择或浏览本机项目目录'));
  drawer.find(n => n.placeholder === '选择或浏览本机项目目录').value = home;
  drawer.find(n => n.tag === 'textarea').value = 'ui test';
  drawer.firstChild.onsubmit({ preventDefault() {} });
  await until(() => drawer.textContent.includes('处理审批'));
  const [pending] = await api('approvals');
  stream.dispatchEvent(new MessageEvent('approval.created', { data: JSON.stringify(pending) }));
  assert.equal(doc.title, '(1) Agent-Hub');
  await go('approvals', '永不自动超时');
  await click(view, '本次允许');
  stream.dispatchEvent(new MessageEvent('approval.resolved', { data: JSON.stringify(pending) }));
  assert.equal(doc.title, 'Agent-Hub');
  assert.equal((await api('tasks'))[0].result, 'allow_once');
  await go('swarms', '新建 Swarm');
  await click(actions, '新建 Swarm');
  await until(() => drawer.open && drawer.textContent.includes('Worker 2'));
  await click(drawer, '添加 Worker');
  assert.ok(drawer.textContent.includes('Worker 3'));
  await go('permissions', '工作区覆写');
  await go('permissions/file', '暂无规则');
  await go('assets', '能力目录');
  await click(view, '编辑 registry.yaml');
  assert.match(drawer.find(n => n.tag === 'textarea').value, /harnesses/);
  await go('network', '健康诊断');
  view.find(n => n.tag === 'textarea').value = 'test.internal';
  await click(actions, '保存设置');
  assert.equal((await api('settings')).network.no_proxy, 'test.internal');
});
