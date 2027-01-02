/**
 *******************************************************************************
 * @file  file_viewer.mjs
 * @brief 中央标签页文件阅读器（Markdown 预览/源码、代码行号高亮、PDF、DOCX、图片）
 *******************************************************************************
 */
import { api, el, icon, note, button, flex, small, heading, empty, view } from './common.mjs';
import { render_markdown } from './markdown.mjs';

const KW_RE = /^(?:const|let|var|function|async|await|return|if|else|for|while|do|switch|case|break|continue|class|extends|new|import|export|from|default|try|catch|finally|throw|typeof|instanceof|in|of|def|elif|pass|with|as|lambda|yield|None|True|False|true|false|null|undefined|int|float|double|char|void|bool|struct|union|enum|typedef|static|extern|return|include|define|public|private|protected|interface|type|func|package|struct|fn|pub|impl|match|mut|let|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|JOIN|AND|OR|NOT|param|begin|end|foreach)$/;

function _fmt_bytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function _parse_lines(lines_str) {
  if (!lines_str) return [null, null];
  const m = /^(\d+)(?:-L?(\d+))?$/i.exec(String(lines_str).trim());
  if (!m) return [null, null];
  return [Number(m[1]), m[2] ? Number(m[2]) : Number(m[1])];
}

function _highlight_line(text, lang) {
  const frag = document.createDocumentFragment();
  if (!text) return frag;
  const is_hash_comment = ['py', 'sh', 'ps1', 'yaml', 'toml'].includes(lang);
  const token_re = is_hash_comment
    ? /(#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g
    : /(\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g;

  let last = 0;
  for (const m of text.matchAll(token_re)) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    const tok = m[0];
    let cls = '';
    if ((is_hash_comment && tok.startsWith('#')) || tok.startsWith('//') || tok.startsWith('/*')) cls = 'tok-com';
    else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) cls = 'tok-str';
    else if (/^\d/.test(tok)) cls = 'tok-num';
    else if (KW_RE.test(tok)) cls = 'tok-kw';
    frag.append(cls ? el('span', cls, tok) : tok);
    last = m.index + tok.length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

function _render_code(content, lang, { line_start, line_end, wrap } = {}) {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const box = el('div', 'fv-code' + (wrap ? ' is-wrap' : ''));
  let first_hl = null;

  for (let i = 0; i < lines.length; i += 1) {
    const num = i + 1;
    const is_hl = line_start != null && num >= line_start && num <= (line_end ?? line_start);
    const row = el('div', 'fv-line' + (is_hl ? ' is-hl' : ''),
      el('span', 'fv-ln', String(num)),
      el('span', 'fv-lc', _highlight_line(lines[i], lang)));
    row.setAttribute('data-line', String(num));
    if (is_hl && !first_hl) first_hl = row;
    box.append(row);
  }
  if (first_hl) setTimeout(() => first_hl.scrollIntoView?.({ block: 'center' }), 40);
  return { node: box, line_count: lines.length };
}

/**
 * @brief  在标签页容器中渲染本地文件阅读器（支持刷新与行号跳转）
 */
export async function file_viewer_view(signal, params, { set_title } = {}) {
  const mount = view;
  const shell = el('div', 'fv-shell');
  const toolbar = el('header', 'fv-toolbar');
  const body = el('div', 'fv-body');
  shell.append(toolbar, body);
  mount.replaceChildren(shell);

  let data = null;
  let md_mode = 'preview';
  let wrap = false;
  let zoom_full = false;
  let [line_start, line_end] = _parse_lines(params.lines);

  function _draw_body() {
    if (!data) return;
    body.className = 'fv-body kind-' + data.kind;
    if (data.kind === 'markdown') {
      if (md_mode === 'preview') {
        const doc = el('article', 'fv-md-doc', render_markdown(data.content, { base_dir: data.dir }));
        body.replaceChildren(doc);
      } else {
        const { node } = _render_code(data.content, 'md', { line_start, line_end, wrap });
        body.replaceChildren(node);
      }
      return;
    }
    if (data.kind === 'docx') {
      const tip = el('div', 'fv-banner',
        icon('document'),
        el('span', '', '零依赖 DOCX 文本预览（复杂排版或批注可点右上角「默认程序打开」）。'));
      const doc = el('article', 'fv-md-doc', tip, render_markdown(data.content, { base_dir: data.dir }));
      body.replaceChildren(doc);
      return;
    }
    if (data.kind === 'code') {
      const { node } = _render_code(data.content, data.lang, { line_start, line_end, wrap });
      body.replaceChildren(...[
        data.truncated ? el('div', 'fv-banner warn', small('文件超过 4 MB，当前仅预览前 4 MB 内容。')) : null,
        node,
      ].filter(Boolean));
      return;
    }
    if (data.kind === 'pdf') {
      const iframe = el('iframe', { className: 'fv-pdf', src: data.raw_url, title: data.name });
      body.replaceChildren(iframe);
      return;
    }
    if (data.kind === 'image') {
      const img = el('img', { className: 'fv-img' + (zoom_full ? ' is-full' : ''), src: data.raw_url, alt: data.name });
      img.title = '点击切换适应窗口 / 原始尺寸';
      img.onclick = () => {
        zoom_full = !zoom_full;
        img.classList.toggle('is-full', zoom_full);
      };
      body.replaceChildren(el('div', 'fv-img-wrap', img));
      return;
    }
    body.replaceChildren(el('div', 'fv-binary',
      empty(data.name, data.error || '当前格式不支持内嵌预览，可使用系统默认程序打开。', 'document',
        flex(
          button('默认程序打开', () => api('fs/open-external', 'POST', { path: data.path }), 'primary', 'external'),
          button('在文件夹中显示', () => api('fs/open-external', 'POST', { path: data.path, reveal: true }), '', 'folder'),
        ))));
  }

  function _draw_toolbar() {
    if (!data) return;
    const line_count = data.content ? data.content.split('\n').length : 0;
    const meta = [
      _fmt_bytes(data.size),
      line_count > 0 && ['code', 'markdown'].includes(data.kind) ? `${line_count} 行` : null,
      data.lang ? data.lang.toUpperCase() : (data.ext ? data.ext.slice(1).toUpperCase() : null),
    ].filter(Boolean).join(' · ');

    const left = el('div', 'fv-meta',
      icon(data.kind === 'code' ? 'code' : 'document'),
      el('div', 'fv-title-wrap',
        el('strong', 'fv-title', data.name),
        el('span', 'fv-path', data.path)));
    left.title = data.path;

    const md_toggle = data.kind === 'markdown'
      ? button(md_mode === 'preview' ? '源码' : '预览', () => {
          md_mode = md_mode === 'preview' ? 'source' : 'preview';
          _draw_toolbar();
          _draw_body();
        }, 'ghost', md_mode === 'preview' ? 'code' : 'eye')
      : null;

    const show_code_ops = data.kind === 'code' || (data.kind === 'markdown' && md_mode === 'source');
    const wrap_btn = show_code_ops
      ? button(wrap ? '不换行' : '换行', () => {
          wrap = !wrap;
          _draw_toolbar();
          _draw_body();
        }, 'ghost', 'wrap')
      : null;

    const copy_btn = data.content
      ? button('复制', async () => {
          await navigator.clipboard.writeText(data.content);
          note('已复制文件内容');
        }, 'ghost', 'copy')
      : null;

    const refresh_btn = button('', () => load(), 'ghost icon-only', 'refresh');
    refresh_btn.title = '刷新';
    const reveal_btn = button('', () => api('fs/open-external', 'POST', { path: data.path, reveal: true }), 'ghost icon-only', 'folder');
    reveal_btn.title = '在文件夹中显示';
    const ext_btn = button('打开', () => api('fs/open-external', 'POST', { path: data.path }), 'ghost', 'external');
    ext_btn.title = '用系统默认程序打开';

    toolbar.replaceChildren(
      left,
      flex(
        meta && el('span', 'pill', meta),
        md_toggle,
        wrap_btn,
        copy_btn,
        refresh_btn,
        reveal_btn,
        ext_btn,
      ),
    );
  }

  async function load() {
    body.replaceChildren(el('div', 'fv-loading', small('正在读取文件…')));
    try {
      const q = new URLSearchParams({ path: params.path });
      if (params.base_dir) q.set('base_dir', params.base_dir);
      const next = await api('fs/read?' + q.toString());
      if (signal.aborted) return;
      data = next;
      if (line_start == null && data.line_start != null) {
        line_start = data.line_start;
        line_end = data.line_end;
      }
      if (data.kind === 'markdown' && line_start != null) md_mode = 'source';
      set_title?.(data.name);
      _draw_toolbar();
      _draw_body();
    } catch (err) {
      if (signal.aborted) return;
      toolbar.replaceChildren(el('div', 'fv-meta', icon('document'), heading('打开文件失败')));
      body.replaceChildren(empty('无法读取文件', err.message, 'document'));
    }
  }

  await load();

  return {
    jump(lines_str) {
      [line_start, line_end] = _parse_lines(lines_str);
      if (data?.kind === 'markdown' && line_start != null) md_mode = 'source';
      _draw_toolbar();
      _draw_body();
    },
  };
}
