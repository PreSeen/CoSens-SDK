import { isUtf8 } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import {
  type Stats,
  fstatSync,
  writeSync,
  openSync,
  closeSync,
  readSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  renameSync,
  readdirSync,
  lstatSync,
} from 'node:fs';
import { join, extname, basename, resolve, sep, isAbsolute } from 'node:path';
import { unzipSync } from 'fflate';
import {
  ManifestSchema,
  EpisodeUUIDsSchema,
  RSIError,
  TaskInputTextSchema,
  type MaterialIssue,
  TASK_INPUT_FILENAME,
  fail,
  type MaterialManifest,
  type LocalConfig,
  type EvidenceFile,
  type ExecutionPolicy,
} from './models.js';
import { uid, encode } from './store.js';

const HOST_FILE_LIMIT = 20 * 1024 * 1024;

export const digest = (data: Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

export type PreflightEvidence = MaterialManifest & { input_text?: string; episode_uuids?: string[] };

function reject(message: string, issues: MaterialIssue[]): never {
  throw new RSIError('invalid_argument', message, undefined, issues);
}

export function checkCount(count: number) {
  if (count > 1000) reject('material bundle may contain at most 1000 attachments',
    [{ reason: 'too_many_files', actual: count, limit: 1000 }]);
}

function inspect(input: MaterialManifest, config: LocalConfig, textSize?: number) {
  checkCount((input.files?.length ?? 0) + Number(textSize !== undefined));
  const manifest = ManifestSchema.parse(input);
  const targets = manifest.files.flatMap((f) => f.verify_json_as ? [f.verify_json_as] : []);
  if (new Set(targets).size !== targets.length) fail('invalid_argument', 'duplicate verify_json_as output path');
  const issues: MaterialIssue[] = [];
  let total = 0;
  const count = (size: number, limit: number, name: string, role: string, index: number) => {
    total += size;
    if (size > limit) issues.push({ reason: 'file_too_large', name, role, index, actual: size, limit });
  };
  const refs = [
    ...(manifest.context_path == null ? [] : [{
      path: manifest.context_path, role: 'context' as const, description: 'Complete host context',
    }]),
    ...manifest.files,
  ];
  if (!refs.length && textSize === undefined) fail('invalid_argument', 'material needs a context or files');
  const files = refs.map((ref, index) => {
    let path: string;
    let info: Stats;
    try {
      path = realpathSync(ref.path);
      info = statSync(path);
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
      return reject('material is unavailable',
        [{ reason: 'file_unavailable', name: basename(ref.path), role: ref.role, index }]);
    }
    if (!info.isFile()) reject('material must be a regular file',
      [{ reason: 'not_regular_file', name: basename(path), role: ref.role, index }]);
    if (ref.role !== 'context') {
      const hostInput = ref.role === 'input' || ref.role === 'artifact';
      count(info.size, hostInput ? HOST_FILE_LIMIT : config.max_file_bytes,
        basename(path), ref.role, index);
    }
    return { ref, path, info };
  });
  if (textSize !== undefined)
    count(textSize, config.max_file_bytes, TASK_INPUT_FILENAME, 'input', refs.length);
  if (total > config.max_bundle_bytes)
    issues.push({ reason: 'bundle_too_large', actual: total, limit: config.max_bundle_bytes });
  const summary = {
    attachment_count: manifest.files.length + Number(textSize !== undefined),
    attachment_bytes: total,
    context_bytes: manifest.context_path == null ? 0 : files[0].info.size,
    issues,
  };
  return { manifest, files, summary };
}

export function preflightMaterials({ input_text, episode_uuids, ...manifest }: PreflightEvidence, config: LocalConfig) {
  EpisodeUUIDsSchema.optional().parse(episode_uuids);
  const text = TaskInputTextSchema.optional().parse(input_text);
  return inspect(manifest, config, text === undefined ? undefined : Buffer.byteLength(text)).summary;
}

// Bind the bytes to the file checked at preflight. Never copy more than the checked size.
function copySnapshot(path: string, target: string, info: Stats) {
  const changed = () => reject('material changed while taking snapshot',
    [{ reason: 'file_changed', name: basename(path) }]);
  const check = (actual: Stats) => {
    if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size !== info.size ||
        actual.mtimeMs !== info.mtimeMs || actual.ctimeMs !== info.ctimeMs) changed();
  };
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(path, 'r');
  try {
    check(fstatSync(fd));
    const out = openSync(target, 'wx', 0o400);
    try {
      let size = 0;
      for (let n; (n = readSync(fd, buffer)) > 0;) {
        size += n;
        if (size > info.size) changed();
        hash.update(buffer.subarray(0, n));
        for (let offset = 0; offset < n;) {
          const written = writeSync(out, buffer, offset, n - offset);
          if (!written) throw new Error('incomplete material snapshot');
          offset += written;
        }
      }
      if (size !== info.size) changed();
      check(fstatSync(fd));
      check(statSync(path));
      return { sha256: hash.digest('hex'), size };
    } finally { closeSync(out); }
  } finally { closeSync(fd); }
}

export function authorizedTestFiles(
  files: EvidenceFile[],
  task: ExecutionPolicy['test_task'],
): EvidenceFile[] {
  if (!task) return [];
  const byLocator = new Map(files.map((file) => [file.locator, file]));
  const selected: EvidenceFile[] = [];
  for (const [field, role] of [
    ['input_locators', 'input'],
    ['shared_reference_locators', 'reference'],
  ] as const) {
    for (const locator of new Set(task[field])) {
      const file = byLocator.get(locator);
      if (!file || file.role !== role) {
        return fail(
          'invalid_argument',
          `${field} must name attached Material files with role ${role}`,
        );
      }
      selected.push(file);
    }
  }
  return selected;
}

// JSON.parse keeps the last repeated key. Count member separators outside
// strings so a duplicate in either document cannot silently pass.
function verifiedJson(data: Uint8Array): unknown {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  let keys = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') keys++;
  }
  const value = JSON.parse(text, (_key: string, v: unknown, ctx?: { source: string }) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) keys -= Object.keys(v).length;
    // Node 22+ provides the original number token. Keep large integers exact
    // and distinguish integer fields from decimal or exponential notation.
    if (typeof v === 'number') {
      const raw = ctx!.source;
      if (!/[.eE]/.test(raw)) return BigInt(raw);
      return new DecimalToken(raw);
    }
    return v;
  });
  if (keys !== 0) throw new SyntaxError('Duplicate JSON key');
  return value;
}

class DecimalToken {
  readonly digits: string;
  readonly exponent: bigint;
  constructor(raw: string) {
    const [mantissa, power = '0'] = raw.split(/[eE]/);
    const [whole, fraction = ''] = mantissa.split('.');
    const digits = (whole.replace('-', '') + fraction).replace(/^0+/, '');
    if (power.length > 22) throw new SyntaxError('Invalid decimal exponent');
    let end = digits.length;
    while (end && digits[end - 1] === '0') end--;
    const significant = digits.slice(0, end);
    this.digits = (digits && whole.startsWith('-') ? '-' : '') + significant;
    this.exponent = digits ? BigInt(power) + BigInt(digits.length - significant.length - fraction.length) : 0n;
  }
}

function checkedBytes(file: EvidenceFile) {
  const bytes = readFileSync(file.snapshot);
  if (digest(bytes) !== file.sha256) fail('invalid_argument', 'evidence snapshot integrity check failed');
  return bytes;
}

const CASE_OUTCOME_FILES: Record<string, string> = {
  artifact: 'Delivery recorded for this case',
  feedback: 'User feedback on this case',
};

/** The recorded delivery and user feedback of the case being replayed, in recorded order, labelled for the evaluator only. */
export function caseOutcomeFiles(files: EvidenceFile[]): EvidenceFile[] {
  return files
    .filter((file) => file.role in CASE_OUTCOME_FILES)
    .map((file) => ({
      ...file,
      description: [CASE_OUTCOME_FILES[file.role], file.description].filter(Boolean).join('. '),
    }));
}

export function jsonChecks(files: EvidenceFile[], artifacts: EvidenceFile[]) {
  const refs = new Map<string, EvidenceFile>();
  for (const f of files) if (f.verify_json_as) refs.set(f.verify_json_as, f);
  return [...refs].map(([path, ref]) => {
    const expected = verifiedJson(checkedBytes(ref));
    const output = artifacts.find((f) => f.locator === 'test/' + path);
    let passed = false;
    if (output) {
      const bytes = checkedBytes(output);
      try {
        passed = isDeepStrictEqual(expected, verifiedJson(bytes));
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError)) throw error;
      }
    }
    return { kind: 'json_equals' as const, path, passed };
  });
}

export function snapshot(
  root: string,
  input: MaterialManifest,
  config: LocalConfig,
  inputText?: Uint8Array,
) {
  const { manifest, files: refs, summary } = inspect(input, config, inputText?.length);
  if (summary.issues.length) reject(summary.issues[0].reason === 'file_too_large'
    ? `material file exceeds ${summary.issues[0].limit} bytes: ${summary.issues[0].name}` : 'material bundle exceeds size limit',
    summary.issues);
  const id = uid('material');
  const directory = join(root, 'materials', id);
  const files: EvidenceFile[] = [];
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const [index, { ref, path, info }] of refs.entries()) {
      const target = join(directory, String(index) + extname(path).toLowerCase());
      files.push({ ...ref, path, snapshot: target, locator: `${id}/${index}`,
        ...copySnapshot(path, target, info) });
      if (ref.role === 'artifact' && ref.verify_json_as) {
        const bytes = readFileSync(target);
        try {
          verifiedJson(bytes);
        } catch {
          fail('invalid_argument', 'Expected valid UTF-8 JSON with unique keys');
        }
      }
    }
    if (inputText) {
      const path = join(directory, TASK_INPUT_FILENAME);
      writeFileSync(path, inputText, { mode: 0o400, flag: 'wx' });
      files.push({ path, snapshot: path, locator: `${id}/${refs.length}`, role: 'input',
        description: 'Current user request', size: inputText.length, sha256: digest(inputText) });
    }
    return {
      id,
      manifest,
      files,
      status: 'ready' as const,
      name: refs.length ? basename(refs[0].ref.path) : TASK_INPUT_FILENAME,
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC')
      throw new RSIError('storage_full', 'insufficient space for material snapshot', undefined, [{ reason: 'storage_full' }]);
    throw error;
  }
}
/** The most recent context file; a later context replaces earlier ones. */
export function latestContext(files: EvidenceFile[]) {
  return [...files].reverse().find((file) => file.role === 'context');
}

/** Leave out the context files that a later context replaced. */
export function currentFiles(files: EvidenceFile[]) {
  const latest = latestContext(files);
  return files.filter((file) => file.role !== 'context' || file === latest);
}

/** Leave the context out of a new material when it repeats the latest stored context. */
export function dropUnchangedContext<T extends { manifest: { context_path?: string | null }; files: EvidenceFile[]; name: string }>(
  data: T,
  files: EvidenceFile[],
): T {
  const stored = latestContext(files);
  const context = latestContext(data.files);
  if (!stored || !context || context.sha256 !== stored.sha256) return data;
  rmSync(context.snapshot);
  const remaining = data.files.filter((file) => file !== context);
  return {
    ...data,
    manifest: { ...data.manifest, context_path: null },
    files: remaining,
    name: remaining.length ? basename(remaining[0].path) : data.name,
  };
}

export function read_snapshot_text(file: EvidenceFile): string {
  const data = checkedBytes(file);
  const suffix = extname(file.path).toLowerCase();
  let text: string;
  if (['.docx', '.xlsx'].includes(suffix)) {
    let expanded = 0;
    const entries = unzipSync(data, {
      filter: (f) => {
        const selected =
          suffix === '.docx'
            ? f.name === 'word/document.xml'
            : f.name === 'xl/sharedStrings.xml' ||
              /^xl\/worksheets\/sheet[^/]*\.xml$/.test(f.name);
        if (selected) {
          expanded += f.originalSize;
          if (expanded > 16 * 1024 * 1024)
            fail(
              'invalid_argument',
              'expanded document exceeds extraction limit',
            );
        }
        return selected;
      },
    });
    text = Object.entries(entries)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, bytes]) =>
        new TextDecoder('utf-8', { fatal: true })
          .decode(bytes)
          .replace(/<[^>]*>/g, ' ')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, '&'),
      )
      .join('\n');
  } else {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    if (text.includes('\0'))
      fail('invalid_argument', 'binary evidence requires a text extraction');
  }
  return text;
}

export function read_snapshot(file: EvidenceFile) {
  const text = read_snapshot_text(file);
  return {
    text: text.slice(0, 100000),
    truncated: text.length > 100000,
    sha256: file.sha256,
    locator: file.locator,
  };
}

export const EVIDENCE_PAGE_CHARS = 8192;

// Share a single page budget across complete, authorized UTF-8 snapshots.
export function inlineReplayText(files: EvidenceFile[], catalog: { locator: string; text?: string }[], evaluating: boolean) {
  let remaining = EVIDENCE_PAGE_CHARS;
  for (const [index, file] of files.entries()) {
    if (file.role !== 'input' && !(evaluating && file.role === 'artifact')) continue;
    if (file.verify_json_as || file.size <= 0 || file.size > remaining) continue;
    const data = checkedBytes(file);
    if (data.includes(0) || !isUtf8(data)) continue;
    const text = data.toString('utf8');
    const size = Buffer.byteLength(JSON.stringify(text));
    if (size <= remaining) {
      catalog[index].text = text;
      remaining -= size;
    }
  }
}

export function evidencePage(text: string, offset: number, limit: number, query?: string) {
  const total_chars = text.length;
  offset = Math.min(offset, total_chars);
  const match = query === undefined ? null : text.indexOf(query, offset);
  if (match === -1) {
    return { text: '', offset, end_offset: offset, next_offset: null, total_chars, match_offset: null, truncated: offset < total_chars };
  }
  if (match !== null) offset = Math.max(offset, match - Math.min(512, Math.floor(limit / 4)));
  if (/[\uDC00-\uDFFF]/u.test(text[offset] ?? '')) offset--;
  let end = Math.min(offset + limit, total_chars);
  if (/[\uDC00-\uDFFF]/u.test(text[end] ?? '')) end++;
  const next = match === null ? end : match + query!.length;
  return {
    text: text.slice(offset, end),
    offset,
    end_offset: end,
    next_offset: next < total_chars ? next : null,
    total_chars,
    match_offset: match,
    truncated: offset > 0 || end < total_chars,
  };
}
export function atomic_json(path: string, value: unknown) {
  mkdirSync(resolve(path, '..'), { recursive: true, mode: 0o700 });
  const temp = path + '.' + uid('tmp');
  writeFileSync(temp, encode(value), { mode: 0o600 });
  renameSync(temp, path);
}
export function inside(root: string, path: string): string {
  const target = resolve(root, path),
    base = resolve(root);
  if (
    isAbsolute(path) ||
    target === base ||
    !target.startsWith(base + sep) ||
    path.includes('\\')
  )
    fail('invalid_argument', 'path must stay inside the test workspace');
  // Reject all symlink components, including links introduced by another local process.
  let current = base;
  for (const part of target.slice(base.length + 1).split(sep)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink())
        fail('invalid_argument', 'workspace symlinks are not allowed');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return target;
}
export function workspace_files(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((e) =>
    e.isFile()
      ? [join(root, e.name)]
      : e.isDirectory()
        ? workspace_files(join(root, e.name))
        : [],
  );
}
