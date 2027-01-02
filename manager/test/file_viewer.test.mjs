/** 本地文件阅读器、零依赖 DOCX 解析与 Daemon 文件接口测试。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { resolve_local_path, read_local_file, open_external_url } from '../hub/file_viewer.mjs';
import { serve } from '../hub/daemon.mjs';
import { local_fetch } from '../hub/network.mjs';
import { temp_dir, write } from './helpers.mjs';

function _build_zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const name_buf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(content, 'utf8');
    const comp = zlib.deflateRawSync(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name_buf.length, 26);
    locals.push(lh, name_buf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name_buf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name_buf);
    offset += lh.length + name_buf.length + comp.length;
  }
  const cd_buf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd_buf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd_buf, eocd]);
}

test('resolve_local_path 兼容 file:///、行号锚点与相对路径', t => {
  const dir = temp_dir(t);
  const md_file = path.join(dir, 'HANDOFF.md');
  fs.writeFileSync(md_file, '# Title\nline2\nline3\n', 'utf8');

  const url_form = new URL('file:///' + md_file.replaceAll('\\', '/')).href + '#L2-L3';
  const r1 = resolve_local_path(url_form);
  assert.equal(r1.abs_path.toLowerCase(), md_file.toLowerCase());
  assert.equal(r1.line_start, 2);
  assert.equal(r1.line_end, 3);

  const r2 = resolve_local_path('./HANDOFF.md#L1', dir);
  assert.equal(r2.abs_path.toLowerCase(), md_file.toLowerCase());
  assert.equal(r2.line_start, 1);
  assert.equal(r2.line_end, 1);
});

test('read_local_file 支持 Markdown、源码、PDF、图片、二进制与零依赖 DOCX 解析', t => {
  const dir = temp_dir(t);
  const md = path.join(dir, 'doc.md');
  const js = path.join(dir, 'sample.mjs');
  const pdf = path.join(dir, 'spec.pdf');
  const bin = path.join(dir, 'data.bin');
  const docx = path.join(dir, 'note.docx');

  fs.writeFileSync(md, '# Hello\n**world**', 'utf8');
  fs.writeFileSync(js, 'const x = 1;\nexport default x;\n', 'utf8');
  fs.writeFileSync(pdf, '%PDF-1.4\n', 'utf8');
  fs.writeFileSync(bin, Buffer.from([0, 1, 2, 3, 4]));
  fs.writeFileSync(docx, _build_zip({
    'word/document.xml': [
      '<w:document><w:body>',
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>架构说明</w:t></w:r></w:p>',
      '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>重点</w:t></w:r><w:r><w:t>内容与</w:t></w:r><w:hyperlink r:id="r1"><w:r><w:t>官网</w:t></w:r></w:hyperlink></w:p>',
      '<w:p><w:pPr><w:numPr/></w:pPr><w:r><w:t>条目一</w:t></w:r></w:p>',
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>列A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>列B</w:t></w:r></w:p></w:tc></w:tr>',
      '<w:tr><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
      '</w:body></w:document>',
    ].join(''),
    'word/_rels/document.xml.rels': '<Relationships><Relationship Id="r1" Target="https://example.com"/></Relationships>',
  }));

  assert.equal(read_local_file(md).kind, 'markdown');
  const js_res = read_local_file(js);
  assert.equal(js_res.kind, 'code');
  assert.equal(js_res.lang, 'js');
  assert.equal(read_local_file(pdf).kind, 'pdf');
  assert.equal(read_local_file(bin).kind, 'binary');

  const docx_res = read_local_file(docx);
  assert.equal(docx_res.kind, 'docx');
  assert.match(docx_res.content, /^# 架构说明/m);
  assert.match(docx_res.content, /\*\*重点\*\*内容与\[官网\]\(https:\/\/example\.com\)/);
  assert.match(docx_res.content, /^- 条目一/m);
  assert.match(docx_res.content, /\| 列A \| 列B \|/);
});

test('Daemon 文件读取、raw 令牌鉴权与 open-url 协议限制', async t => {
  let daemon;
  t.after(() => daemon?.close());
  const home = temp_dir(t);
  const registry_path = write(path.join(home, 'registry.yaml'), 'harnesses: {}\nnetwork: {mode: direct}\n');
  const pdf = path.join(home, 'demo.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4\ntest', 'utf8');
  daemon = await serve({ registry_path, home, port: 0, factories: {} });
  const { url, token } = daemon.info;

  const read_res = await (await local_fetch(url + '/api/fs/read?path=' + encodeURIComponent(pdf))).json();
  assert.equal(read_res.kind, 'pdf');
  assert.ok(read_res.raw_url?.startsWith('/api/fs/raw?'));

  const denied = await local_fetch(url + '/api/fs/raw?path=' + encodeURIComponent(pdf));
  assert.equal(denied.status, 403);

  const ok_raw = await local_fetch(url + read_res.raw_url);
  assert.equal(ok_raw.status, 200);
  assert.equal(ok_raw.headers['content-type'], 'application/pdf');
  assert.equal(await ok_raw.text(), '%PDF-1.4\ntest');

  assert.throws(() => open_external_url('javascript:alert(1)'), /不支持的链接协议/);
  assert.throws(() => open_external_url('file:///C:/Windows/win.ini'), /不支持的链接协议/);
  const bad_url = await local_fetch(url + '/api/fs/open-url', {
    method: 'POST',
    headers: { 'x-hub-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'javascript:alert(1)' }),
  });
  assert.equal(bad_url.status, 400);
});
