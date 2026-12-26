/**
 *******************************************************************************
 * @file  pack_folder.mjs
 * @brief 本地文件夹筛选、Markdown 汇总打包与增量变更检测工具（零外部依赖）
 * @note  仅使用 Node 内置模块；二进制文件不写入 Markdown，而是通过 stdout JSON
 *        的 binaryFiles 数组返回，便于调用方单独调用 upload_file 上传。
 *******************************************************************************
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

/* ============================================================================
 *
 * 【第 1 层】配置区：默认忽略规则、二进制识别与参数默认值
 *
 * ==========================================================================*/

const DEFAULT_MAX_FILE_KB = 256;
const DEFAULT_MAX_TOTAL_KB = 2048;
const BINARY_PROBE_BYTES = 4096;

const DEFAULT_IGNORED_NAMES = new Set([
    '.git',
    'node_modules',
    'dist',
    'build',
    'out',
    'target',
    '__pycache__',
    '.venv',
    'venv',
    '.idea',
    '.vs',
    '.vscode',
    '.next',
    '.nuxt',
    '.cache',
    'coverage',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock'
]);

const BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.heic',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp',
    '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
    '.exe', '.dll', '.so', '.dylib', '.bin', '.obj', '.o', '.a', '.lib', '.elf', '.hex', '.pdb', '.pyc', '.class', '.wasm',
    '.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a', '.mp4', '.mkv', '.avi', '.mov', '.webm',
    '.ttf', '.otf', '.woff', '.woff2', '.eot',
    '.sqlite', '.sqlite3', '.db'
]);

const EXT_LANG_MAP = {
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.ts': 'typescript',
    '.mts': 'typescript',
    '.tsx': 'tsx',
    '.jsx': 'jsx',
    '.py': 'python',
    '.c': 'c',
    '.h': 'c',
    '.cpp': 'cpp',
    '.cc': 'cpp',
    '.hpp': 'cpp',
    '.cs': 'csharp',
    '.go': 'go',
    '.rs': 'rust',
    '.java': 'java',
    '.json': 'json',
    '.yaml': 'yaml',
    '.yml': 'yaml',
    '.toml': 'toml',
    '.xml': 'xml',
    '.html': 'html',
    '.css': 'css',
    '.scss': 'scss',
    '.md': 'markdown',
    '.ps1': 'powershell',
    '.sh': 'bash',
    '.sql': 'sql',
    '.ini': 'ini',
    '.txt': 'text'
};

/* ============================================================================
 *
 * 【第 2 层】内部工具函数区：参数解析、规则匹配、哈希与 Markdown 格式化
 *
 * ==========================================================================*/

function _parse_args(argv) {
    const opts = {
        dir: '',
        out: '',
        include: [],
        exclude: [],
        max_file_kb: DEFAULT_MAX_FILE_KB,
        max_total_kb: DEFAULT_MAX_TOTAL_KB,
        since: '',
        manifest_only: false
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--manifest-only') {
            opts.manifest_only = true;
        } else if (arg === '--dir' && i + 1 < argv.length) {
            opts.dir = argv[++i];
        } else if (arg === '--out' && i + 1 < argv.length) {
            opts.out = argv[++i];
        } else if (arg === '--include' && i + 1 < argv.length) {
            opts.include = argv[++i]
                .split(',')
                .map((s) => s.trim().toLowerCase())
                .filter(Boolean)
                .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
        } else if (arg === '--exclude' && i + 1 < argv.length) {
            opts.exclude = argv[++i]
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
        } else if (arg === '--max-file-kb' && i + 1 < argv.length) {
            opts.max_file_kb = Number(argv[++i]);
        } else if (arg === '--max-total-kb' && i + 1 < argv.length) {
            opts.max_total_kb = Number(argv[++i]);
        } else if (arg === '--since' && i + 1 < argv.length) {
            opts.since = argv[++i];
        } else {
            throw new Error(`Unknown or incomplete argument: ${arg}`);
        }
    }

    if (!opts.dir) {
        throw new Error('Missing required argument: --dir <path>');
    }
    if (!Number.isFinite(opts.max_file_kb) || opts.max_file_kb <= 0) {
        throw new Error('--max-file-kb must be a positive number');
    }
    if (!Number.isFinite(opts.max_total_kb) || opts.max_total_kb <= 0) {
        throw new Error('--max-total-kb must be a positive number');
    }
    return opts;
}

function _glob_to_regex(pattern) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    const regex_body = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${regex_body}$`, 'i');
}

function _compile_ignore_rules(raw_patterns) {
    const rules = [];
    for (const raw of raw_patterns) {
        let line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith('!')) {
            continue;
        }
        const dir_only = line.endsWith('/');
        if (dir_only) {
            line = line.slice(0, -1);
        }
        const anchored = line.startsWith('/');
        if (anchored) {
            line = line.slice(1);
        }
        line = line.replace(/\\/g, '/');
        if (!line) {
            continue;
        }
        rules.push({
            dir_only,
            anchored,
            has_slash: line.includes('/'),
            regex: _glob_to_regex(line)
        });
    }
    return rules;
}

function _load_gitignore_rules(root_dir) {
    const gitignore_path = path.join(root_dir, '.gitignore');
    if (!fs.existsSync(gitignore_path)) {
        return [];
    }
    const content = fs.readFileSync(gitignore_path, 'utf8');
    return _compile_ignore_rules(content.split(/\r?\n/));
}

function _is_ignored(rel_posix, base_name, is_dir, rules) {
    if (DEFAULT_IGNORED_NAMES.has(base_name)) {
        return true;
    }
    for (const rule of rules) {
        if (rule.dir_only && !is_dir) {
            continue;
        }
        if (rule.anchored || rule.has_slash) {
            if (rule.regex.test(rel_posix)) {
                return true;
            }
        } else if (rule.regex.test(base_name)) {
            return true;
        }
    }
    return false;
}

function _is_binary_file(file_path, ext) {
    if (BINARY_EXTENSIONS.has(ext)) {
        return true;
    }
    const fd = fs.openSync(file_path, 'r');
    try {
        const buffer = Buffer.alloc(BINARY_PROBE_BYTES);
        const bytes_read = fs.readSync(fd, buffer, 0, BINARY_PROBE_BYTES, 0);
        for (let i = 0; i < bytes_read; i++) {
            if (buffer[i] === 0) {
                return true;
            }
        }
        return false;
    } finally {
        fs.closeSync(fd);
    }
}

function _sha256_buffer(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function _choose_fence(content) {
    let max_run = 0;
    const matches = content.match(/`+/g);
    if (matches) {
        for (const m of matches) {
            if (m.length > max_run) {
                max_run = m.length;
            }
        }
    }
    return '`'.repeat(Math.max(3, max_run + 1));
}

function _build_tree_text(rel_paths) {
    const root = new Map();
    for (const rel of rel_paths) {
        const parts = rel.split('/');
        let node = root;
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (!node.has(part)) {
                node.set(part, i === parts.length - 1 ? null : new Map());
            }
            node = node.get(part) || node;
        }
    }

    const lines = [];
    const walk = (node, prefix) => {
        const entries = Array.from(node.entries()).sort((a, b) => a[0].localeCompare(b[0]));
        entries.forEach(([name, child], idx) => {
            const is_last = idx === entries.length - 1;
            lines.push(`${prefix}${is_last ? '└── ' : '├── '}${name}`);
            if (child instanceof Map) {
                walk(child, `${prefix}${is_last ? '    ' : '│   '}`);
            }
        });
    };
    walk(root, '');
    return lines.join('\n');
}

function _default_out_path(source_dir) {
    const safe_name = path.basename(source_dir).replace(/[^a-zA-Z0-9_-]/g, '_') || 'bundle';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return path.join(os.tmpdir(), 'edge-gemini-bundles', `${safe_name}-${stamp}.md`);
}

function _read_state_file(state_path) {
    if (!state_path || !fs.existsSync(state_path)) {
        return { files: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(state_path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.files !== 'object' || !parsed.files) {
        return { files: {} };
    }
    return { files: { ...parsed.files } };
}

function _scan_entries(root_dir, rules, exclude_paths) {
    const results = [];
    const visit = (abs_dir, rel_dir) => {
        const entries = fs.readdirSync(abs_dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const abs_path = path.join(abs_dir, entry.name);
            const rel_posix = rel_dir ? `${rel_dir}/${entry.name}` : entry.name;
            if (exclude_paths.has(path.resolve(abs_path).toLowerCase())) {
                continue;
            }
            if (entry.isSymbolicLink()) {
                continue;
            }
            if (entry.isDirectory()) {
                if (!_is_ignored(rel_posix, entry.name, true, rules)) {
                    visit(abs_path, rel_posix);
                }
            } else if (entry.isFile()) {
                if (!_is_ignored(rel_posix, entry.name, false, rules)) {
                    results.push({ abs_path, rel_posix });
                }
            }
        }
    };
    visit(root_dir, '');
    return results;
}

function _render_markdown(meta, included_items) {
    const lines = [
        '# Context Bundle',
        '',
        `- Source: \`${meta.source_dir}\``,
        `- Mode: \`${meta.mode}\``,
        `- Generated: \`${meta.generated_at}\``,
        `- Included Files: ${included_items.length}`,
        `- Total Content Bytes: ${meta.total_bytes}`,
        ''
    ];

    if (meta.mode === 'incremental') {
        lines.push('## Incremental Summary', '');
        lines.push(`- Changed / Added: ${meta.changed_files.length}`);
        for (const rel of meta.changed_files) {
            lines.push(`  - \`${rel}\``);
        }
        lines.push(`- Deleted: ${meta.deleted_files.length}`);
        for (const rel of meta.deleted_files) {
            lines.push(`  - \`${rel}\``);
        }
        lines.push('');
    }

    if (included_items.length > 0) {
        lines.push('## File Tree', '', '```text', _build_tree_text(included_items.map((item) => item.rel_posix)), '```', '');
        for (const item of included_items) {
            const fence = _choose_fence(item.content);
            const lang = EXT_LANG_MAP[item.ext] || '';
            lines.push(`## ${item.rel_posix}`, '', `${fence}${lang}`, item.content, fence, '');
        }
    }

    return lines.join('\n');
}

/* ============================================================================
 *
 * 【第 3 层】对外接口与执行入口区
 *
 * ==========================================================================*/

/**
 * @brief  扫描目标目录或单文件，按规则筛选并生成 Markdown 上下文包与 JSON 摘要
 * @param  [in] opts 已解析的参数对象
 * @return 汇总结果对象
 */
export function pack_folder(opts) {
    const resolved_input = path.resolve(opts.dir);
    if (!fs.existsSync(resolved_input)) {
        throw new Error(`Path does not exist: ${resolved_input}`);
    }

    const input_stat = fs.statSync(resolved_input);
    const is_single_file = input_stat.isFile();
    const root_dir = is_single_file ? path.dirname(resolved_input) : resolved_input;
    const include_set = new Set(opts.include);
    const max_file_bytes = Math.floor(opts.max_file_kb * 1024);
    const max_total_bytes = Math.floor(opts.max_total_kb * 1024);
    const mode = opts.since ? 'incremental' : 'full';
    const state_path = opts.since ? path.resolve(opts.since) : '';
    const prev_state = mode === 'incremental' ? _read_state_file(state_path) : { files: {} };
    const out_path = opts.out ? path.resolve(opts.out) : _default_out_path(resolved_input);

    const exclude_paths = new Set([path.resolve(out_path).toLowerCase()]);
    if (state_path) {
        exclude_paths.add(state_path.toLowerCase());
    }

    const rules = [
        ...(is_single_file ? [] : _load_gitignore_rules(root_dir)),
        ..._compile_ignore_rules(opts.exclude)
    ];

    const candidates = is_single_file
        ? [{ abs_path: resolved_input, rel_posix: path.basename(resolved_input) }]
        : _scan_entries(root_dir, rules, exclude_paths);

    const binary_files = [];
    const skipped_files = [];
    const current_hashes = {};
    const changed_items = [];

    for (const entry of candidates) {
        const stat = fs.statSync(entry.abs_path);
        const ext = path.extname(entry.rel_posix).toLowerCase();

        if (_is_binary_file(entry.abs_path, ext)) {
            binary_files.push({
                path: entry.abs_path,
                relativePath: entry.rel_posix,
                size: stat.size
            });
            continue;
        }
        if (include_set.size > 0 && !include_set.has(ext)) {
            skipped_files.push({ relativePath: entry.rel_posix, reason: 'excluded_ext' });
            continue;
        }
        if (stat.size > max_file_bytes) {
            skipped_files.push({ relativePath: entry.rel_posix, reason: 'max_file_kb', size: stat.size });
            continue;
        }

        const buffer = fs.readFileSync(entry.abs_path);
        const hash = _sha256_buffer(buffer);
        current_hashes[entry.rel_posix] = hash;

        if (mode === 'incremental' && prev_state.files[entry.rel_posix] === hash) {
            continue;
        }

        changed_items.push({
            rel_posix: entry.rel_posix,
            ext,
            size: buffer.length,
            hash,
            content: buffer.toString('utf8')
        });
    }

    const deleted_files = mode === 'incremental'
        ? Object.keys(prev_state.files).filter((rel) => !(rel in current_hashes)).sort()
        : [];

    const included_items = [];
    let total_bytes = 0;
    for (const item of changed_items) {
        if (total_bytes + item.size > max_total_bytes) {
            skipped_files.push({ relativePath: item.rel_posix, reason: 'max_total_kb', size: item.size });
            continue;
        }
        included_items.push(item);
        total_bytes += item.size;
    }

    const changed_files = included_items.map((item) => item.rel_posix);
    let written_bundle = null;

    if (!opts.manifest_only && (included_items.length > 0 || deleted_files.length > 0)) {
        const markdown = _render_markdown(
            {
                source_dir: resolved_input,
                mode,
                generated_at: new Date().toISOString(),
                total_bytes,
                changed_files,
                deleted_files
            },
            included_items
        );
        fs.mkdirSync(path.dirname(out_path), { recursive: true });
        fs.writeFileSync(out_path, markdown, 'utf8');
        written_bundle = out_path;
    }

    if (!opts.manifest_only && mode === 'incremental' && state_path) {
        const next_files = {};
        for (const [rel, hash] of Object.entries(current_hashes)) {
            const was_included = changed_files.includes(rel);
            const was_unchanged = prev_state.files[rel] === hash;
            if (was_included || was_unchanged) {
                next_files[rel] = hash;
            }
        }
        fs.mkdirSync(path.dirname(state_path), { recursive: true });
        fs.writeFileSync(state_path, JSON.stringify({ files: next_files }, null, 2), 'utf8');
    }

    return {
        ok: true,
        mode,
        sourceDir: resolved_input,
        bundlePath: written_bundle,
        includedCount: included_items.length,
        totalBytes: total_bytes,
        changedFiles: changed_files,
        deletedFiles: deleted_files,
        binaryFiles: binary_files,
        skippedFiles: skipped_files,
        stateFile: mode === 'incremental' ? state_path : null
    };
}

function _main() {
    try {
        const opts = _parse_args(process.argv.slice(2));
        const result = pack_folder(opts);
        process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (err) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: err.message })}\n`);
        process.exit(1);
    }
}

_main();
