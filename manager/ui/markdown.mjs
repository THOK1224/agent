/** 零构建、纯原生防 XSS Markdown 渲染器。所有动态文本仅通过 textContent 写入。 */

function _el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.flat(Infinity).filter(Boolean));
  return node;
}

function _safe_url(raw) {
  try {
    const parsed = new URL(raw, location.origin);
    if (['http:', 'https:', 'file:', 'mailto:'].includes(parsed.protocol)) return raw;
  } catch { /* 非法链接降级纯文本 */ }
  return null;
}

function _inline(text) {
  const frag = document.createDocumentFragment();
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*|\[([^\]]+)\]\(([^)\s]+)\))/g;
  let last = 0;
  for (const m of String(text || '').matchAll(re)) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    const token = m[0];
    if (token.startsWith('`')) {
      frag.append(_el('code', '', token.slice(1, -1)));
    } else if (token.startsWith('**')) {
      frag.append(_el('strong', '', _inline(token.slice(2, -2))));
    } else if (token.startsWith('~~')) {
      frag.append(_el('del', '', _inline(token.slice(2, -2))));
    } else if (token.startsWith('*')) {
      frag.append(_el('em', '', _inline(token.slice(1, -1))));
    } else if (m[2] && m[3]) {
      const href = _safe_url(m[3]);
      if (href) {
        const a = _el('a', 'md-link', m[2]);
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        frag.append(a);
      } else {
        frag.append(token);
      }
    }
    last = m.index + token.length;
  }
  if (last < String(text || '').length) frag.append(String(text).slice(last));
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
  return line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
}

/**
 * @brief  将 Markdown 文本渲染为安全的 DOM 容器
 */
export function render_markdown(source) {
  const root = _el('div', 'md');
  const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块
    const fence = /^```([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1];
      const buf = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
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

    // 标题 H1-H4
    const h = /^(#{1,4})\s+(.+)$/.exec(line);
    if (h) {
      root.append(_el('h' + h[1].length, 'md-h', _inline(h[2].trim())));
      i += 1;
      continue;
    }

    // GFM 表格
    if (line.includes('|') && i + 1 < lines.length && /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())) {
      const heads = _split_row(line);
      const thead = _el('thead', '', _el('tr', '', heads.map(c => _el('th', '', _inline(c)))));
      const tbody = _el('tbody');
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        tbody.append(_el('tr', '', _split_row(lines[i]).map(c => _el('td', '', _inline(c)))));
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
      root.append(_el('blockquote', 'md-quote', render_markdown(quote.join('\n'))));
      continue;
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = _el('ul', 'md-list');
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        ul.append(_el('li', '', _inline(lines[i].replace(/^\s*[-*+]\s+/, ''))));
        i += 1;
      }
      root.append(ul);
      continue;
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = _el('ol', 'md-list');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        ol.append(_el('li', '', _inline(lines[i].replace(/^\s*\d+\.\s+/, ''))));
        i += 1;
      }
      root.append(ol);
      continue;
    }

    // 普通段落
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|>|\s*[-*+]\s+|\s*\d+\.\s+|(-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i])) {
      para.push(lines[i]);
      i += 1;
    }
    const p = _el('p', 'md-p');
    para.forEach((part, idx) => {
      if (idx) p.append(_el('br'));
      p.append(_inline(part));
    });
    root.append(p);
  }
  return root;
}
