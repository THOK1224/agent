/** 零构建、纯原生防 XSS Markdown 渲染器。所有动态文本仅通过 textContent 写入。 */

const FILE_EXT_RE = /\.(md|markdown|mdx|txt|log|pdf|docx|doc|xlsx|pptx|csv|tsv|json|jsonl|yaml|yml|toml|xml|html|htm|css|scss|js|mjs|cjs|ts|tsx|jsx|vue|svelte|py|c|h|cpp|hpp|cc|cs|java|go|rs|lua|gd|sql|sh|bash|ps1|cmd|bat|ipynb|png|jpg|jpeg|webp|gif|svg)(?:#L\d+(?:-L?\d+)?)?$/i;

function _el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.flat(Infinity).filter(Boolean));
  return node;
}

function _set_data(el, key, value) {
  if (!value) return;
  if (el.dataset) el.dataset[key] = String(value);
  el.setAttribute?.('data-' + key.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase()), String(value));
}

function _classify_href(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^(https?:|mailto:)/i.test(text)) {
    try {
      const parsed = new URL(text);
      if (['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return { kind: 'web', url: parsed.href };
    } catch { return null; }
  }
  if (/^file:/i.test(text) || /^\/[a-z]:[\\/]/i.test(text) || /^[a-z]:[\\/]/i.test(text)) {
    const lm = /#L(\d+(?:-L?\d+)?)$/i.exec(text);
    return { kind: 'file', path: text, lines: lm ? lm[1] : '' };
  }
  if (!text.startsWith('#') && !/^[a-z]+:/i.test(text) && (FILE_EXT_RE.test(text) || text.startsWith('./') || text.startsWith('../'))) {
    const lm = /#L(\d+(?:-L?\d+)?)$/i.exec(text);
    return { kind: 'file', path: text, lines: lm ? lm[1] : '' };
  }
  return null;
}

function _make_link(label, raw_href, base_dir) {
  const info = _classify_href(raw_href);
  if (!info) return null;
  if (info.kind === 'web') {
    const a = _el('a', 'md-link is-web', label);
    a.href = info.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    _set_data(a, 'extUrl', info.url);
    return a;
  }
  const a = _el('a', 'md-link is-file', label);
  a.href = '#';
  a.title = info.path;
  _set_data(a, 'filePath', info.path);
  _set_data(a, 'fileLines', info.lines);
  _set_data(a, 'baseDir', base_dir || '');
  return a;
}

function _inline(text, base_dir = '') {
  const frag = document.createDocumentFragment();
  const str = String(text || '');
  const re = /(<br\s*\/?>|`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+))/gi;
  let last = 0;
  for (const m of str.matchAll(re)) {
    if (m.index > last) frag.append(str.slice(last, m.index));
    const token = m[0];
    if (/^<br\s*\/?>$/i.test(token)) {
      frag.append(_el('br'));
    } else if (token.startsWith('`')) {
      frag.append(_el('code', '', token.slice(1, -1)));
    } else if (token.startsWith('**')) {
      frag.append(_el('strong', '', _inline(token.slice(2, -2), base_dir)));
    } else if (token.startsWith('~~')) {
      frag.append(_el('del', '', _inline(token.slice(2, -2), base_dir)));
    } else if (token.startsWith('*')) {
      frag.append(_el('em', '', _inline(token.slice(1, -1), base_dir)));
    } else if (m[2] && m[3]) {
      const link = _make_link(_inline(m[2], base_dir), m[3], base_dir);
      frag.append(link || token);
    } else if (m[4]) {
      const clean_url = m[4].replace(/[.,;:!?)\]]+$/, '');
      const trail = m[4].slice(clean_url.length);
      const link = _make_link(clean_url, clean_url, base_dir);
      frag.append(link || clean_url);
      if (trail) frag.append(trail);
    }
    last = m.index + token.length;
  }
  if (last < str.length) frag.append(str.slice(last));
  return frag;
}

function _code_block(lang, code) {
  const btn = _el('button', 'md-copy', '复制');
  btn.type = 'button';
  btn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(code);
      btn.textContent = '已复制';
      setTimeout(() => { btn.textContent = '复制'; }, 1600);
    } catch {
      btn.textContent = '失败';
      setTimeout(() => { btn.textContent = '复制'; }, 1600);
    }
  };
  const head = _el('div', 'md-code-head', _el('span', '', lang || 'text'), btn);
  const pre = _el('pre', 'md-pre', _el('code', '', code));
  return _el('div', 'md-code', head, pre);
}

function _split_row(line) {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => c.replace(/\\\|/g, '|').trim());
}

/**
 * @brief  将 Markdown 文本渲染为安全的 DOM 容器
 */
export function render_markdown(source, options = {}) {
  const base_dir = options?.base_dir || '';
  const root = _el('div', 'md');
  const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块（支持最多 3 空格缩进与 ``` / ~~~）
    const fence = /^ {0,3}(`{3,}|~{3,})([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const marker_char = fence[1][0];
      const marker_len = fence[1].length;
      const close_re = new RegExp(`^ {0,3}${marker_char}{${marker_len},}\\s*$`);
      const lang = fence[2];
      const buf = [];
      i += 1;
      while (i < lines.length && !close_re.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      root.append(_code_block(lang, buf.join('\n')));
      continue;
    }

    // 空行
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      root.append(_el('hr'));
      i += 1;
      continue;
    }

    // 标题 H1-H6
    const h = /^(#{1,6})\s+(.+)$/.exec(line);
    if (h) {
      root.append(_el('h' + h[1].length, 'md-h', _inline(h[2].trim(), base_dir)));
      i += 1;
      continue;
    }

    // GFM 表格
    if (line.includes('|') && i + 1 < lines.length && /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())) {
      const heads = _split_row(line);
      const thead = _el('thead', '', _el('tr', '', heads.map(c => _el('th', '', _inline(c, base_dir)))));
      const tbody = _el('tbody');
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        tbody.append(_el('tr', '', _split_row(lines[i]).map(c => _el('td', '', _inline(c, base_dir)))));
        i += 1;
      }
      root.append(_el('div', 'md-table-wrap', _el('table', 'md-table', thead, tbody)));
      continue;
    }

    // 引用块
    if (line.startsWith('>')) {
      const quote = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        quote.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      root.append(_el('blockquote', 'md-quote', render_markdown(quote.join('\n'), options)));
      continue;
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = _el('ul', 'md-list');
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        ul.append(_el('li', '', _inline(lines[i].replace(/^\s*[-*+]\s+/, ''), base_dir)));
        i += 1;
      }
      root.append(ul);
      continue;
    }

    // 有序列表（保留起始序号）
    const ol_first = /^\s*(\d+)\.\s+/.exec(line);
    if (ol_first) {
      const ol = _el('ol', 'md-list');
      const start_num = Number(ol_first[1]);
      if (start_num !== 1) ol.start = start_num;
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        ol.append(_el('li', '', _inline(lines[i].replace(/^\s*\d+\.\s+/, ''), base_dir)));
        i += 1;
      }
      root.append(ol);
      continue;
    }

    // 普通段落
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^( {0,3}(`{3,}|~{3,})|#{1,6}\s|>|\s*[-*+]\s+|\s*\d+\.\s+|(-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i])) {
      para.push(lines[i]);
      i += 1;
    }
    const p = _el('p', 'md-p');
    para.forEach((part, idx) => {
      if (idx) p.append(_el('br'));
      p.append(_inline(part, base_dir));
    });
    root.append(p);
  }
  return root;
}
