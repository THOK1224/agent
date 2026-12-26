// Keep the capability out of requests for static assets, history entries and referrers.
const $ = id => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem('key');
history.replaceState(null, '', '/');
if (token) sessionStorage.setItem('key', token);
const states = { done:'完成', failed:'失败', running:'执行中', waiting:'等待写锁', paused:'已暂停',
  pausing:'暂停中', queued:'排队中', stopping:'停止中', cancelled:'已停止' };
let selected = '', tab = 'items', snapshot, busy = false, loading = false;
let listKey, detailKey, pinned = false;

async function request(route, action) {
  const options = { headers: { Authorization:'Bearer ' + token }, cache:'no-store' };
  if (action) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(action);
  }
  const res = await fetch(route, options);
  const result = await res.json();
  if (!res.ok) throw new Error(result.message || '请重新打开监视器');
  return result;
}

function element(tag, text, cls) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function render_list(tasks) {
  const q = $('search').value.trim().toLowerCase();
  const subset = tasks.filter(t => [t.id,t.title,t.cwd].join(' ').toLowerCase().includes(q));
  const key = JSON.stringify([selected,subset.map(t => [t.id,t.state,t.title])]);
  if (key === listKey) return;
  listKey = key;
  $('count').textContent = subset.length;
  $('tasks').replaceChildren(...subset.map(t => {
    const button = element('button','',t.id === selected ? 'chosen' : '');
    const top = element('small','');
    const badge = element('span',states[t.state]);
    badge.dataset.state = t.state;
    const date = new Date(t.created_at);
    top.append(badge,element('time',date.toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})));
    button.append(top,element('strong',t.title),element('small',(t.cwd?.split(/[\\/]/).at(-1) || '临时目录') + ' · ' + t.id));
    button.onclick = async () => {
      if (busy || loading) return;
      pinned = true;
      if (selected === t.id) return;
      if ($('prompt').value && !confirm('切换任务会清空尚未发送的指令，继续吗？')) return;
      $('prompt').value = $('notice').textContent = '';
      selected = t.id;
      $('detail').replaceChildren();
      document.querySelector('article').hidden = true;
      $('empty').hidden = false;
      $('empty').textContent = '读取任务…';
      await poll();
      document.querySelector('main').scrollTop = 0;
    };
    return button;
  }));
}

function render_detail(data) {
  const key = JSON.stringify([tab,data.task.id,data.task.state,data.task.updated_at,data.items.length,data.items.at(-1),data.diff.length]);
  if (key === detailKey) return;
  detailKey = key;
  const pane = $('detail');
  pane.replaceChildren();
  function entry(label,body) {
    const row = element('div','');
    const code = /命令|文件修改|正在修改/.test(label);
    row.append(element('small',label),element('pre',body,code ? 'code' : ''));
    pane.append(row);
  }
  if (tab === 'items') {
    if (data.error) entry('任务提示',data.error);
    for (const item of [...data.items].reverse()) entry(item.label,item.body);
    if (!pane.childNodes.length) entry('尚无执行记录',data.task.live ? '收到新步骤后自动更新。' : '可在对话与返工中查看任务详情。');
    else pane.append(element('small','最近 60 条公开步骤 · 新记录在上 · 长输出只显示部分内容'));
  } else if (tab === 'history') {
    for (const round of data.history) {
      entry('反重力 · ' + round.id,round.prompt);
      if (round.answer) entry('任务回执',round.answer);
    }
    pane.append(element('small','显示最近 20 轮关联派工和回执，长消息仅显示节选。'));
  } else {
    if (!data.diff) return entry('暂无保存的差异',data.task.live ? '执行中可在执行记录中查看文件修改，任务结束后汇总差异。' : '此任务未生成差异文件。');
    const block = element('pre','','code');
    for (const line of data.diff.split('\n')) block.append(element('span',line+'\n',line.startsWith('+')?'add':line.startsWith('-')?'del':''));
    pane.append(block);
  }
}

function render(data) {
  const t = data.task;
  selected = t?.id || '';
  render_list(data.tasks);
  $('empty').hidden = !!t;
  document.querySelector('article').hidden = !t;
  if (!t) return;
  $('badge').textContent = states[t.state];
  $('badge').dataset.state = t.state;
  $('ident').textContent = t.id;
  const seconds = Math.max(0,Math.floor(((Date.parse(t.finished_at)||Date.now())-Date.parse(t.created_at))/1000));
  $('duration').textContent = Math.floor(seconds/60) + ' 分 ' + seconds%60 + ' 秒';
  $('title').textContent = t.title;
  $('cwd').textContent = [t.cwd, t.folder && ('隔离目录 ' + t.folder + (t.closed ? '（已关闭）' : '')), t.external_id && '会话 ' + t.external_id].filter(Boolean).join('\n');
  $('facts').textContent = [t.model || '默认模型',t.effort,t.writable ? '允许修改' : '只读',t.steps + ' 个步骤'].filter(Boolean).join('  ·  ');
  $('activity').textContent = t.state === 'waiting' ? '尚未下发，等待原会话释放写锁。剩余 ' + Math.max(0,Math.ceil((t.until-Date.now())/1000)) + ' 秒' :
    t.live ? (t.activity || states[t.state]) : states[t.state] + ' · ' + new Date(t.finished_at || t.updated_at).toLocaleString('zh-CN');
  $('stop').hidden = !t.live;
  $('pause').hidden = !t.canPause || (!t.active && t.state !== 'paused');
  $('pause').textContent = t.state === 'paused' ? '继续' : '暂停';
  document.querySelector('footer').hidden = !t.active;
  for (const id of ['pause','stop','steer']) $(id).disabled = busy || t.state === 'stopping';
  render_detail(data);
}

async function poll() {
  if (loading) return;
  loading = true;
  try {
    const followLatest = !pinned && !busy && !$('prompt').value && !snapshot?.task?.live && tab === 'items' && !$('search').value;
    snapshot = await request('/state?id=' + encodeURIComponent(followLatest ? '' : selected));
    if (selected !== snapshot.task?.id) $('notice').textContent = '';
    render(snapshot);
    $('network').textContent = '● 本机在线 · ' + new Date().toLocaleTimeString('zh-CN');
  } catch (err) { $('network').textContent = '连接失败 · ' + err.message; }
  finally { loading = false; }
}

async function control(action) {
  if (busy || selected !== snapshot.task.id) return;
  pinned = true;
  const prompt = $('prompt').value.trim();
  if (action === 'steer' && !prompt) return;
  if (action === 'pause' && !confirm('暂停会中断当前轮，已做的修改会保留。继续时会在原会话发起新一轮。确定暂停吗？')) return;
  if (action === 'stop' && !confirm('确定停止此任务？已执行的修改会保留。')) return;
  busy = true;
  render(snapshot);
  $('notice').textContent = '操作已提交，等待确认…';
  try {
    const response = await request('/control',{id:selected,action,prompt:action === 'steer' ? prompt : undefined});
    $('notice').textContent = response.message;
    if (action === 'steer' && $('prompt').value.trim() === prompt) $('prompt').value = '';
  } catch (err) { $('notice').textContent = err.message; }
  finally { busy = false; await poll(); }
}
$('search').oninput = () => render_list(snapshot?.tasks || []);
$('pause').onclick = () => control(snapshot.task.state === 'paused' ? 'resume' : 'pause');
$('stop').onclick = () => control('stop');
$('steer').onclick = () => control('steer');
for (const button of document.querySelectorAll('[data-tab]')) button.onclick = () => {
  document.querySelector('.selected').classList.remove('selected');
  button.classList.add('selected');
  tab = button.dataset.tab;
  render_detail(snapshot);
};
await poll();
setInterval(poll,2000);
