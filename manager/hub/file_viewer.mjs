/**
 *******************************************************************************
 * @file  file_viewer.mjs
 * @brief 本地文件解析（Markdown/源码/PDF/图片/零依赖 DOCX）、流式预览与外部浏览器打开
 *******************************************************************************
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';

const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_RAW_BYTES = 50 * 1024 * 1024;

const MIME_MAP = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

const MD_EXTS = new Set(['.md', '.markdown', '.mdx']);
const IMG_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);
const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte',
  '.py', '.pyw', '.c', '.h', '.cpp', '.hpp', '.cc', '.cxx', '.cs', '.java',
  '.go', '.rs', '.lua', '.gd', '.sql', '.sh', '.bash', '.zsh', '.fish',
  '.ps1', '.psm1', '.cmd', '.bat', '.json', '.jsonl', '.yaml', '.yml',
  '.toml', '.xml', '.html', '.htm', '.css', '.scss', '.less', '.ini',
  '.cfg', '.conf', '.env', '.txt', '.log', '.csv', '.tsv', '.ipynb',
  '.gitignore', '.gitattributes', '.dockerfile', '.cmake', '.mak', '.mk',
  '.s', '.asm', '.ld', '.map', '.props', '.targets', '.sln', '.csproj',
]);
const CODE_NAMES = new Set(['makefile', 'dockerfile', 'cmakelists.txt', 'agents.md', 'readme', 'license']);

const LANG_BY_EXT = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js',
  '.ts': 'ts', '.tsx': 'ts',
  '.py': 'py', '.pyw': 'py',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp',
  '.cs': 'cs', '.java': 'java', '.go': 'go', '.rs': 'rs', '.lua': 'lua', '.gd': 'gd',
  '.sql': 'sql', '.sh': 'sh', '.bash': 'sh', '.ps1': 'ps1', '.psm1': 'ps1',
  '.cmd': 'bat', '.bat': 'bat', '.json': 'json', '.jsonl': 'json',
  '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml', '.xml': 'xml',
  '.html': 'html', '.htm': 'html', '.css': 'css', '.scss': 'css',
  '.md': 'md', '.markdown': 'md', '.ipynb': 'json',
};

/* ============================================================================
 *
 * 【第 1 层】路径规范化与行号解析区
 *
 * ==========================================================================*/

/**
 * @brief  解析 file:///、Windows 路径、/G:/... 或相对路径，提取 #L10-L20 行号范围
 */
export function resolve_local_path(raw_path, base_dir = '') {
  let target = String(raw_path || '').trim();
  if (!target) throw new Error('文件路径为空');

  let line_start = null;
  let line_end = null;
  const line_match = /#L(\d+)(?:-L?(\d+))?$/i.exec(target);
  if (line_match) {
    line_start = Number(line_match[1]);
    line_end = line_match[2] ? Number(line_match[2]) : line_start;
    target = target.slice(0, line_match.index);
  } else {
    const hash_idx = target.indexOf('#');
    if (hash_idx >= 0 && !target.startsWith('#')) target = target.slice(0, hash_idx);
  }

  if (/^file:/i.test(target)) {
    const url = new URL(target);
    target = decodeURIComponent(url.pathname).replace(/^\/([a-z]:)/i, '$1');
  } else {
    try { target = decodeURIComponent(target); } catch { /* 保留原样 */ }
    if (/^\/[a-z]:[\\/]/i.test(target)) target = target.slice(1);
  }

  let abs_path;
  if (path.isAbsolute(target) || /^[a-z]:[\\/]/i.test(target)) {
    abs_path = path.resolve(target);
  } else if (base_dir) {
    abs_path = path.resolve(String(base_dir), target);
  } else {
    throw new Error('相对路径缺少基准工作区目录');
  }

  if (!fs.existsSync(abs_path)) throw new Error('文件不存在: ' + abs_path);
  const stat = fs.statSync(abs_path);
  if (!stat.isFile()) throw new Error('目标不是普通文件: ' + abs_path);
  return { abs_path, stat, line_start, line_end };
}

/* ============================================================================
 *
 * 【第 2 层】零依赖 ZIP / DOCX XML 解析区
 *
 * ==========================================================================*/

function _extract_zip_entries(buf, wanted_names) {
  const result = new Map();
  let eocd_offset = -1;
  const min_eocd = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min_eocd; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd_offset = i;
      break;
    }
  }
  if (eocd_offset < 0) throw new Error('无效的 ZIP/DOCX 文件结构');
  const cd_offset = buf.readUInt32LE(eocd_offset + 16);
  const total = buf.readUInt16LE(eocd_offset + 10);
  let pos = cd_offset;

  for (let i = 0; i < total && pos + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const comp_size = buf.readUInt32LE(pos + 20);
    const name_len = buf.readUInt16LE(pos + 28);
    const extra_len = buf.readUInt16LE(pos + 30);
    const comment_len = buf.readUInt16LE(pos + 32);
    const local_offset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + name_len).toString('utf8');
    pos += 46 + name_len + extra_len + comment_len;

    if (!wanted_names.has(name)) continue;
    if (local_offset + 30 > buf.length || buf.readUInt32LE(local_offset) !== 0x04034b50) continue;
    const l_name_len = buf.readUInt16LE(local_offset + 26);
    const l_extra_len = buf.readUInt16LE(local_offset + 28);
    const data_start = local_offset + 30 + l_name_len + l_extra_len;
    const comp_data = buf.subarray(data_start, data_start + comp_size);
    if (method === 0) result.set(name, comp_data);
    else if (method === 8) result.set(name, zlib.inflateRawSync(comp_data));
  }
  return result;
}

function _xml_unescape(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

function _parse_rels_map(rels_xml) {
  const map = new Map();
  if (!rels_xml) return map;
  const re = /<Relationship\b[^>]*>/g;
  for (const m of rels_xml.matchAll(re)) {
    const tag = m[0];
    const id = /\bId="([^"]+)"/.exec(tag)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(tag)?.[1];
    if (id && target) map.set(id, _xml_unescape(target));
  }
  return map;
}

function _render_run(run_xml) {
  const parts = [];
  const token_re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/?>|<w:br\b[^>]*\/?>/g;
  for (const m of run_xml.matchAll(token_re)) {
    if (m[0].startsWith('<w:tab')) parts.push('\t');
    else if (m[0].startsWith('<w:br')) parts.push('<br>');
    else parts.push(_xml_unescape(m[1]));
  }
  let text = parts.join('');
  if (!text) return '';
  const rpr = /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(run_xml)?.[1] || '';
  const is_bold = /<w:b(?:\s[^>]*)?(?:\/>|>)/.test(rpr) && !/<w:b\b[^>]*w:val="(?:0|false|none)"/.test(rpr);
  const is_italic = /<w:i(?:\s[^>]*)?(?:\/>|>)/.test(rpr) && !/<w:i\b[^>]*w:val="(?:0|false|none)"/.test(rpr);
  if (is_bold && is_italic && text.trim()) text = `***${text}***`;
  else if (is_bold && text.trim()) text = `**${text}**`;
  else if (is_italic && text.trim()) text = `*${text}*`;
  return text;
}

function _parse_paragraph(p_xml, rels) {
  const ppr = /<w:pPr>([\s\S]*?)<\/w:pPr>/.exec(p_xml)?.[1] || '';
  const style = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(ppr)?.[1] || '';
  const is_list = /<w:numPr(?:\s|\/|>)/.test(ppr);

  const pieces = [];
  const re = /<w:hyperlink\b([^>]*)>([\s\S]*?)<\/w:hyperlink>|<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g;
  for (const m of p_xml.matchAll(re)) {
    if (m[0].startsWith('<w:hyperlink')) {
      const attrs = m[1] || '';
      const inner = m[2] || '';
      const rid = /\br:id="([^"]+)"/.exec(attrs)?.[1];
      const href = rid ? rels.get(rid) : null;
      const inner_text = [...inner.matchAll(/<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g)].map(r => _render_run(r[1])).join('');
      if (href && inner_text.trim()) pieces.push(`[${inner_text.trim()}](${href})`);
      else pieces.push(inner_text);
    } else {
      pieces.push(_render_run(m[3] || ''));
    }
  }
  const text = pieces.join('').trim();
  if (!text) return '';

  const hm = /^Heading([1-6])$/i.exec(style);
  if (hm) return `${'#'.repeat(Number(hm[1]))} ${text}`;
  if (/^Title$/i.test(style)) return `# ${text}`;
  if (/^Subtitle$/i.test(style)) return `## ${text}`;
  if (is_list) return `- ${text}`;
  return text;
}

function _parse_table(tbl_xml, rels) {
  const rows = [];
  for (const tr of tbl_xml.matchAll(/<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g)) {
    const cells = [];
    for (const tc of tr[1].matchAll(/<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g)) {
      const ps = [...tc[1].matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)]
        .map(p => _parse_paragraph(p[1], rels))
        .filter(Boolean);
      cells.push(ps.join('<br>').replace(/\|/g, '\\|'));
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return '';
  const width = Math.max(...rows.map(r => r.length));
  const pad_row = r => '| ' + Array.from({ length: width }, (_, idx) => r[idx] || '').join(' | ') + ' |';
  const out = [pad_row(rows[0]), '| ' + Array.from({ length: width }, () => '---').join(' | ') + ' |'];
  for (let i = 1; i < rows.length; i += 1) out.push(pad_row(rows[i]));
  return out.join('\n');
}

function _parse_docx_buffer(buf) {
  const entries = _extract_zip_entries(buf, new Set(['word/document.xml', 'word/_rels/document.xml.rels']));
  const doc_buf = entries.get('word/document.xml');
  if (!doc_buf) throw new Error('DOCX 中未找到 word/document.xml');
  const doc_xml = doc_buf.toString('utf8');
  const rels = _parse_rels_map(entries.get('word/_rels/document.xml.rels')?.toString('utf8') || '');
  const body = /<w:body>([\s\S]*?)<\/w:body>/.exec(doc_xml)?.[1] || doc_xml;

  const blocks = [];
  const block_re = /<w:tbl(?:\s[^>]*)?>([\s\S]*?)<\/w:tbl>|<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
  for (const m of body.matchAll(block_re)) {
    if (m[0].startsWith('<w:tbl')) {
      const md = _parse_table(m[1], rels);
      if (md) blocks.push(md);
    } else {
      const md = _parse_paragraph(m[2], rels);
      if (md) blocks.push(md);
    }
  }
  return blocks.join('\n\n') || '(空文档)';
}

/* ============================================================================
 *
 * 【第 3 层】文件读取、流式预览与外部打开接口区
 *
 * ==========================================================================*/

/**
 * @brief  读取本地文件元信息及可展示内容（Markdown / 源码 / DOCX / PDF / 图片 / 二进制）
 */
export function read_local_file(raw_path, { base_dir = '' } = {}) {
  const { abs_path, stat, line_start, line_end } = resolve_local_path(raw_path, base_dir);
  const name = path.basename(abs_path);
  const ext = path.extname(abs_path).toLowerCase();
  const base = {
    path: abs_path,
    dir: path.dirname(abs_path),
    name,
    ext,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    line_start,
    line_end,
    mime: MIME_MAP[ext] || 'application/octet-stream',
  };

  if (ext === '.pdf') return { ...base, kind: 'pdf', content: '', truncated: false };
  if (IMG_EXTS.has(ext)) return { ...base, kind: 'image', content: '', truncated: false };
  if (ext === '.docx') {
    const buf = fs.readFileSync(abs_path);
    try {
      const md = _parse_docx_buffer(buf);
      return { ...base, kind: 'docx', lang: 'md', content: md, truncated: false };
    } catch (err) {
      return { ...base, kind: 'binary', content: '', truncated: false, error: 'DOCX 解析失败: ' + err.message };
    }
  }

  const is_md = MD_EXTS.has(ext);
  const is_code = CODE_EXTS.has(ext) || CODE_NAMES.has(name.toLowerCase());
  if (!is_md && !is_code) {
    // 对未知扩展名尝试探测前 4KB 是否为纯文本
    const fd = fs.openSync(abs_path, 'r');
    try {
      const probe = Buffer.alloc(Math.min(stat.size, 4096));
      const read = fs.readSync(fd, probe, 0, probe.length, 0);
      if (probe.subarray(0, read).includes(0)) return { ...base, kind: 'binary', content: '', truncated: false };
    } finally {
      fs.closeSync(fd);
    }
  }

  const truncated = stat.size > MAX_TEXT_BYTES;
  const read_len = Math.min(stat.size, MAX_TEXT_BYTES);
  const buf = Buffer.alloc(read_len);
  const fd = fs.openSync(abs_path, 'r');
  try {
    fs.readSync(fd, buf, 0, read_len, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
    return { ...base, kind: 'binary', content: '', truncated: false };
  }
  return {
    ...base,
    kind: is_md ? 'markdown' : 'code',
    lang: LANG_BY_EXT[ext] || '',
    content: buf.toString('utf8'),
    truncated,
  };
}

/**
 * @brief  向 HTTP 响应流式输出本地 PDF/图片等原始二进制文件
 */
export function stream_raw_file(res, raw_path, { base_dir = '' } = {}) {
  const { abs_path, stat } = resolve_local_path(raw_path, base_dir);
  if (stat.size > MAX_RAW_BYTES) throw Object.assign(new Error('文件超过 50 MB 预览上限'), { status: 413 });
  const ext = path.extname(abs_path).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME_MAP[ext] || 'application/octet-stream',
    'content-length': stat.size,
    'content-disposition': 'inline',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(abs_path).pipe(res);
}

/**
 * @brief  使用本机默认浏览器打开外部链接（仅允许 http/https/mailto）
 */
export function open_external_url(raw_url) {
  const text = String(raw_url || '').trim();
  let parsed;
  try { parsed = new URL(text); }
  catch { throw new Error('无效的链接地址'); }
  if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
    throw new Error('不支持的链接协议: ' + parsed.protocol);
  }
  const bin = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(bin, [parsed.href], { windowsHide: true, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return { opened: parsed.href };
}

/**
 * @brief  使用系统默认程序打开本地文件或在资源管理器中定位
 */
export function open_external_file(raw_path, { reveal = false, base_dir = '' } = {}) {
  const { abs_path } = resolve_local_path(raw_path, base_dir);
  if (process.platform === 'win32') {
    const args = reveal ? ['/select,' + abs_path] : [abs_path];
    const child = spawn('explorer.exe', args, { windowsHide: false, detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } else {
    const bin = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = reveal && process.platform === 'darwin' ? ['-R', abs_path] : [reveal ? path.dirname(abs_path) : abs_path];
    const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  }
  return { opened: abs_path, reveal: Boolean(reveal) };
}
