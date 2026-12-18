import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { deflateSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { isMap, parseDocument } from 'yaml';
import { fail, RecipeMetadataSchema, RSIError } from './models.js';

const ENTRYPOINT = 'RECIPE.md';
const MANIFEST = 'manifest.json';
const MAX_ZIP_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 256;
// Longer paths cannot be created on the device, and listing the directories of very deep ones takes much memory.
const MAX_PATH_BYTES = 1024;
const MAX_NAME_BYTES = 255;
const MAX_PATH_DEPTH = 32;
const ZIP_SIGNATURES = [0x04034b50, 0x06054b50, 0x08074b50];
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const cp437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

function invalid(message: string): never {
  return fail('invalid_argument', message);
}

function caseFoldPath(path: string): string {
  // Case-insensitive NFC paths must agree with the service's Unicode case folding.
  return Array.from(path.normalize('NFC'), (char) => {
    if (char === 'ı') return char;
    if (/[\u13a0-\u13fd\uab70-\uabbf]/u.test(char)) return char.toUpperCase();
    return char.toLowerCase().toUpperCase().toLowerCase();
  }).join('');
}

class PackagePaths {
  readonly #entries = new Map<string, boolean>();

  add(name: string, directory: boolean): void {
    if (/[\\:*?"<>|\x00-\x1f\x7f]/u.test(name) ||
        name.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      invalid('Recipe ZIP paths must be relative POSIX paths');
    }
    const parts = name.split('/');
    if (Buffer.byteLength(name) > MAX_PATH_BYTES || parts.length > MAX_PATH_DEPTH ||
        parts.some((part) => Buffer.byteLength(part) > MAX_NAME_BYTES)) {
      invalid(`Recipe ZIP path is too long: at most ${MAX_PATH_DEPTH} levels, ` +
        `${MAX_NAME_BYTES} bytes per name and ${MAX_PATH_BYTES} bytes in total`);
    }
    const key = caseFoldPath(name) + '/';
    if (this.#entries.has(key)) invalid('Recipe ZIP has duplicate or conflicting paths');
    this.#entries.set(key, directory);
  }

  checkConflicts(): void {
    const paths = [...this.#entries.keys()].sort();
    for (let index = 1; index < paths.length; index++) {
      const previous = paths[index - 1];
      if (!this.#entries.get(previous) && paths[index].startsWith(previous)) {
        invalid('Recipe ZIP has duplicate or conflicting paths');
      }
    }
  }
}

function checkSize(size: number, total: number): void {
  if (size > MAX_FILE_BYTES) invalid('Recipe ZIP file exceeds 4 MiB');
  if (total > MAX_UNCOMPRESSED_BYTES) invalid('Recipe ZIP unpacked contents exceed 32 MiB');
}

function entryName(data: Uint8Array, flags: number): string {
  if (flags & 0x800) return utf8.decode(data);
  return Array.from(data, (byte) => byte < 128 ? String.fromCharCode(byte) : cp437[byte - 128]).join('');
}

/** The offset of the end record, or -1 when the bytes hold none. */
function centralDirectoryEnd(data: Buffer): number {
  // The end record is followed by at most 65,535 bytes of ZIP comment.
  for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65_557); offset--) {
    if (data.readUInt32LE(offset) === 0x06054b50 &&
        data.readUInt16LE(offset + 20) === data.length - offset - 22) {
      return offset;
    }
  }
  return -1;
}

/** A ZIP64 number. One that cannot be held exactly lies far outside any archive read here. */
function readUInt64(data: Buffer, offset: number): number {
  const value = data.readBigUInt64LE(offset);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? invalid('Recipe ZIP has an invalid ZIP64 value') : Number(value);
}

type CentralDirectory = { count: number; size: number; offset: number; end: number };

const zip64Record = Buffer.from('PK\x06\x06', 'latin1');

/** Where a ZIP64 end record that ends at the locator starts, found by its signature and stated length. */
function longerZip64Record(data: Buffer, locator: number): number | undefined {
  for (let at = locator - 57; at >= 0; at--) {
    at = data.lastIndexOf(zip64Record, at);
    if (at < 0) break;
    if (data.readBigUInt64LE(at + 4) === BigInt(locator - at - 12)) return at;
  }
  return undefined;
}

/**
 * What the end record at `end` says about the central directory, or the ZIP64 records in front of it when the
 * archive has them. The directory stops where those records start. Returns nothing for records that disagree.
 */
function centralDirectory(data: Buffer, end: number): CentralDirectory | undefined {
  const disks = [data.readUInt16LE(end + 4), data.readUInt16LE(end + 6)];
  const counts = [data.readUInt16LE(end + 8), data.readUInt16LE(end + 10)];
  const size = data.readUInt32LE(end + 12);
  const offset = data.readUInt32LE(end + 16);
  const classic = () => disks[0] || disks[1] || counts[0] !== counts[1] ? undefined : { count: counts[1], size, offset, end };
  const locator = end - 20;
  let record = locator - 56;
  if (record < 0 || data.readUInt32LE(locator) !== 0x07064b50) return classic();
  // The ZIP64 record ends where its locator starts. One with an extensible data sector is longer than usual and
  // starts where the locator says, unless other bytes in front of the archive make that place stale.
  const stated = readUInt64(data, locator + 8);
  const recordAt = (at: number) => data.readUInt32LE(at) === zip64Record.readUInt32LE(0);
  if (stated < record && recordAt(stated)) record = stated;
  else if (!recordAt(record)) record = longerZip64Record(data, locator) ?? record;
  if (!recordAt(record)) return classic();
  const found = {
    count: readUInt64(data, record + 32), size: readUInt64(data, record + 40),
    offset: readUInt64(data, record + 48), end: record,
  };
  // The classic record repeats each value, or leaves all ones to say it is only in the ZIP64 record.
  const agrees = (value: number, full: number, ones: number) => value === ones || value === full;
  if (data.readUInt32LE(locator + 4) !== 0 || data.readUInt32LE(locator + 16) > 1 ||
      stated !== found.offset + found.size || readUInt64(data, record + 4) !== locator - record - 12 ||
      data.readUInt32LE(record + 16) !== 0 || data.readUInt32LE(record + 20) !== 0 ||
      readUInt64(data, record + 24) !== found.count || !disks.every((disk) => agrees(disk, 0, 0xffff)) ||
      !counts.every((count) => agrees(count, found.count, 0xffff)) ||
      !agrees(size, found.size, 0xffffffff) || !agrees(offset, found.offset, 0xffffffff)) {
    return undefined;
  }
  return found;
}

/** An entry's sizes, offset and disk, taking from its ZIP64 extra field those the directory leaves all ones. */
function entryNumbers(data: Buffer, cursor: number, extra: Buffer) {
  const values = [data.readUInt32LE(cursor + 24), data.readUInt32LE(cursor + 20), data.readUInt32LE(cursor + 42)];
  let disk = data.readUInt16LE(cursor + 34);
  if (values.includes(0xffffffff) || disk === 0xffff) {
    let at = 0;
    while (at + 4 <= extra.length && extra.readUInt16LE(at) !== 1) at += 4 + extra.readUInt16LE(at + 2);
    if (at + 4 > extra.length) invalid('Recipe ZIP has an invalid entry');
    const field = extra.subarray(at + 4, at + 4 + extra.readUInt16LE(at + 2));
    let next = 0;
    for (let index = 0; index < values.length; index++) { // The field holds them in this order.
      if (values[index] !== 0xffffffff) continue;
      values[index] = readUInt64(field, next);
      next += 8;
    }
    if (disk === 0xffff) disk = field.readUInt32LE(next);
  }
  const [size, compressedSize, local] = values;
  return { size, compressedSize, local, disk };
}

function readRegularEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = centralDirectoryEnd(data);
  if (found < 0) invalid('Recipe ZIP could not be read');
  const directory = centralDirectory(data, found);
  if (!directory || directory.offset + directory.size !== directory.end) {
    invalid('Recipe ZIP has an invalid central directory');
  }
  const { count, offset: start, end } = directory;
  if (count > MAX_ENTRIES) invalid('Recipe ZIP exceeds 256 entries');

  const paths = new PackagePaths();
  const files = new Map<string, Uint8Array>();
  const localRanges: { start: number; end: number }[] = [];
  let total = 0;
  let cursor = start;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || data.readUInt32LE(cursor) !== 0x02014b50) {
      invalid('Recipe ZIP has an invalid central directory');
    }
    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const checksum = data.readUInt32LE(cursor + 16);
    const nameEnd = cursor + 46 + data.readUInt16LE(cursor + 28);
    const extraEnd = nameEnd + data.readUInt16LE(cursor + 30);
    const next = extraEnd + data.readUInt16LE(cursor + 32);
    const kind = (data.readUInt32LE(cursor + 38) >>> 16) & 0o170000;
    if (next > end) invalid('Recipe ZIP has an invalid entry');
    const { size, compressedSize, local, disk } = entryNumbers(data, cursor, data.subarray(nameEnd, extraEnd));
    if (disk !== 0 || local + 30 > start || data.readUInt32LE(local) !== 0x04034b50) {
      invalid('Recipe ZIP has an invalid entry');
    }
    const name = entryName(data.subarray(cursor + 46, nameEnd), flags);
    const directory = name.endsWith('/');
    paths.add(directory ? name.slice(0, -1) : name, directory);
    if ((kind !== 0 && kind !== (directory ? 0o040000 : 0o100000)) || (directory && size)) {
      invalid('Recipe ZIP entries must be regular files or directories');
    }
    if (flags & 0x41) invalid('Recipe ZIP cannot contain encrypted entries');
    if (method !== 0 && method !== 8) invalid('Recipe ZIP must use stored or deflated compression');
    total += size;
    checkSize(size, total);

    const localFlags = data.readUInt16LE(local + 6);
    const localNameEnd = local + 30 + data.readUInt16LE(local + 26);
    const contentStart = localNameEnd + data.readUInt16LE(local + 28);
    const contentEnd = contentStart + compressedSize;
    if (contentEnd > start || localFlags & 0x41 || data.readUInt16LE(local + 8) !== method ||
        entryName(data.subarray(local + 30, localNameEnd), localFlags) !== name) {
      invalid('Recipe ZIP has an invalid local entry');
    }
    localRanges.push({ start: local, end: contentEnd });
    if (!directory) {
      const compressed = data.subarray(contentStart, contentEnd);
      const content = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, {
        maxOutputLength: Math.max(size, 1),
      });
      if (content.length !== size || crc32(content) !== checksum) {
        invalid('Recipe ZIP entry has an invalid size or checksum');
      }
      files.set(name, content);
    }
    cursor = next;
  }
  paths.checkConflicts();
  localRanges.sort((left, right) => left.start - right.start);
  if (cursor !== end ||
      localRanges.some((range, index) => index > 0 && range.start < localRanges[index - 1].end)) {
    invalid('Recipe ZIP has overlapping or inconsistent entries');
  }
  return files;
}

/** The name and description RECIPE.md declares for itself, by the same frontmatter rules as the service. */
function readHeader(bytes: Uint8Array): { name: string; description: string } {
  let markdown: string;
  try {
    markdown = utf8.decode(bytes);
  } catch {
    return invalid('Recipe requires readable UTF-8 Markdown');
  }
  const header = /^\uFEFF?---[ \t]*\r?\n((?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/u.exec(markdown);
  if (!header) return invalid('Recipe requires YAML frontmatter delimited by ---');
  let metadata: unknown;
  try {
    const document = parseDocument(header[1], { uniqueKeys: true });
    if (document.errors.length || document.warnings.length || !isMap(document.contents)) {
      return invalid('Recipe frontmatter must be a valid YAML mapping');
    }
    metadata = document.toJS();
  } catch {
    return invalid('Recipe frontmatter must be a valid YAML mapping');
  }
  const parsed = RecipeMetadataSchema.safeParse(metadata);
  if (!parsed.success) {
    return invalid('Recipe frontmatter requires nonempty string fields name and description');
  }
  return parsed.data;
}

function validateEntrypoint(bytes: Uint8Array): void {
  const { name, description } = readHeader(bytes);
  if (Array.from(name).length > 160 || Array.from(description).length > 8000) {
    invalid('Recipe name must be at most 160 characters and description at most 8000');
  }
}

/** The name and description a cloud version carries outside its published bytes. */
export type RecipeDisplay = { name?: string; description?: string };

/** RECIPE.md as the cloud reads an older original that has no usable name and description header. */
function withHeader(content: Uint8Array, { name, description }: RecipeDisplay): Uint8Array {
  try {
    readHeader(content);
    return content;
  } catch (error) {
    if (!(error instanceof RSIError)) throw error;
  }
  let body: string;
  try {
    body = new TextDecoder('utf-8', { fatal: true }).decode(content); // Drops a byte order mark, as the cloud does.
  } catch {
    return content; // Refused when the entrypoint is validated.
  }
  const title = JSON.stringify(name || 'Recipe');
  const summary = JSON.stringify(description || name || 'Imported Recipe');
  const headed = Buffer.from(`---\nname: ${title}\ndescription: ${summary}\n---\n\n${body}`);
  checkSize(headed.length, headed.length);
  return headed;
}

function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
  if (bytes.byteLength > MAX_ZIP_BYTES) invalid('Recipe ZIP exceeds 8 MiB');
  try {
    return readRegularEntries(bytes);
  } catch (error) {
    if (error instanceof RSIError) throw error;
    return invalid('Recipe ZIP could not be read');
  }
}

type Manifest = Record<string, unknown>;

function readManifest(bytes: Uint8Array): Manifest {
  let value: unknown;
  try {
    const text = utf8.decode(bytes);
    value = JSON.parse(text);
    // JSON.parse keeps the last of two equal keys, so look for them in the text, in every object.
    const open: Set<string>[] = [];
    let previous = '';
    for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}:]/gu)) {
      if (token === '{') open.push(new Set());
      else if (token === '}') open.pop();
      else if (token === ':') {
        const key: string = JSON.parse(previous);
        const keys = open.at(-1)!;
        if (keys.has(key)) throw new Error('duplicate manifest keys');
        keys.add(key);
      }
      previous = token;
    }
  } catch {
    return invalid('manifest.json must be a valid UTF-8 JSON object');
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Manifest : {};
}

function hasKeys(manifest: Manifest, keys: string[]): boolean {
  return Object.keys(manifest).length === keys.length && keys.every((key) => Object.hasOwn(manifest, key));
}

function listsEveryFile(paths: unknown[], files: Map<string, Uint8Array>): boolean {
  return paths.length === files.size && new Set(paths).size === files.size &&
    paths.every((path) => typeof path === 'string' && files.has(path));
}

function checkFileList(manifest: Manifest, files: Map<string, Uint8Array>): void {
  const { entrypoint, files: listed } = manifest;
  if (!hasKeys(manifest, ['entrypoint', 'files']) || entrypoint !== ENTRYPOINT ||
      !Array.isArray(listed) || !listsEveryFile(listed, files)) {
    invalid('manifest.json must list the entrypoint and every Recipe file exactly once');
  }
}

/** The older bundle manifest, which describes each file instead of only listing it. */
function checkEntryManifest(manifest: Manifest, files: Map<string, Uint8Array>): void {
  const { entrypoint, bundle_schema_version: version, entries } = manifest;
  if (!hasKeys(manifest, ['artifact_format', 'bundle_schema_version', 'entrypoint', 'entries']) ||
      version !== 1 || entrypoint !== ENTRYPOINT || !Array.isArray(entries) ||
      !listsEveryFile(entries.map((entry) => entry?.path), files) ||
      !entries.every((entry) => {
        const content = files.get(entry.path)!;
        return entry.size_bytes === content.length &&
          entry.sha256 === 'sha256:' + createHash('sha256').update(content).digest('hex');
      })) {
    invalid('manifest.json does not describe the Recipe files');
  }
}

export function readRecipePackage(bytes: Uint8Array): Map<string, Uint8Array> {
  const files = unzip(bytes);
  const entrypoint = files.get(ENTRYPOINT);
  const manifest = files.get(MANIFEST);
  if (!entrypoint || !manifest) return invalid('Recipe ZIP requires RECIPE.md and manifest.json at its root');
  files.delete(MANIFEST);
  checkFileList(readManifest(manifest), files);
  validateEntrypoint(entrypoint);
  return files;
}

type Directories = Map<string, [string, Directories]>;

/**
 * The installed version is read again later: every directory is a path of its own, and the next package's
 * manifest.json takes a path, an entry and part of the unpacked size.
 */
function checkVersionFiles(files: Map<string, Uint8Array>): void {
  if (files.size >= MAX_ENTRIES) invalid('Recipe ZIP exceeds 256 entries');
  const paths = new PackagePaths();
  paths.add(MANIFEST, false);
  for (const name of files.keys()) paths.add(name, false);
  paths.checkConflicts();
  const directories: Directories = new Map();
  for (const name of files.keys()) { // A tree, because listing every prefix of a deep path grows with its square.
    let node = directories;
    for (const part of name.split('/').slice(0, -1)) {
      const key = caseFoldPath(part);
      const entry: [string, Directories] = node.get(key) ?? [part, new Map()];
      if (entry[0] !== part) invalid('Recipe ZIP has duplicate or conflicting paths');
      node.set(key, entry);
      node = entry[1];
    }
  }
  nextManifest(files);
}

/** The bytes without anything in front of the ZIP that its own offsets do not count. */
function withoutPrefix(bytes: Uint8Array): Uint8Array {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = centralDirectoryEnd(data);
  const directory = end < 0 ? undefined : centralDirectory(data, end);
  if (!directory) return bytes;
  const prefix = directory.end - directory.size - directory.offset;
  return prefix > 0 ? bytes.subarray(prefix) : bytes;
}

/**
 * The files to install from a downloaded cloud Recipe.
 *
 * The cloud also serves originals older than this package format: a Markdown file, a ZIP without a manifest,
 * possibly inside one directory, and a ZIP whose manifest describes each file. Files are returned byte for byte,
 * with one exception the cloud makes too: when a Markdown or manifest-less original has no name and description
 * header in RECIPE.md, one is added from `display`, the version's name and description. Only the installed copy
 * differs; the published original and its digest stay as they are.
 */
export function readPublishedRecipe(bytes: Uint8Array, display?: RecipeDisplay): Map<string, Uint8Array> {
  const signature = bytes.byteLength < 4 ? 0 : Buffer.from(bytes.buffer, bytes.byteOffset, 4).readUInt32LE(0);
  let files: Map<string, Uint8Array>;
  let older = false;
  const archive = ZIP_SIGNATURES.includes(signature) ||
    centralDirectoryEnd(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) >= 0; // A ZIP may follow other bytes.
  if (!archive) {
    if (bytes.byteLength > MAX_FILE_BYTES) invalid('Recipe file exceeds 4 MiB');
    files = new Map([[ENTRYPOINT, bytes]]);
    older = true;
  } else {
    if (bytes.byteLength > MAX_ZIP_BYTES) invalid('Recipe ZIP exceeds 8 MiB');
    files = unzip(withoutPrefix(bytes));
    const manifest = files.get(MANIFEST);
    if (manifest) {
      files.delete(MANIFEST);
      const parsed = readManifest(manifest);
      if ('entries' in parsed) checkEntryManifest(parsed, files);
      else checkFileList(parsed, files);
    } else {
      older = true;
      if (!files.has(ENTRYPOINT)) {
        const roots = new Set([...files.keys()].map((path) => path.split('/', 1)[0]));
        const prefix = roots.size === 1 ? [...roots][0] + '/' : '';
        files = new Map([...files].map(([path, content]) =>
          [path.startsWith(prefix) ? path.slice(prefix.length) : path, content]));
      }
    }
  }
  let entrypoint = files.get(ENTRYPOINT);
  if (!entrypoint) return invalid('Recipe ZIP requires RECIPE.md');
  if (older && display) files.set(ENTRYPOINT, entrypoint = withHeader(entrypoint, display));
  checkVersionFiles(files);
  validateEntrypoint(entrypoint);
  return files;
}

function readRegularFile(path: string, info: Stats, total = 0): Buffer {
  if (!info.isFile()) invalid('Recipe version files must be regular files');
  checkSize(info.size, total + info.size);
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || info.dev !== opened.dev || info.ino !== opened.ino) {
      invalid('Recipe version file changed while packaging');
    }
    checkSize(opened.size, total + opened.size);
    const content = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < content.length) {
      const read = readSync(descriptor, content, length, content.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length !== opened.size || fstatSync(descriptor).mtimeMs !== opened.mtimeMs) {
      invalid('Recipe version file changed while packaging');
    }
    return content.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}

function readDirectory(directory: string): Map<string, Uint8Array> {
  if (!lstatSync(directory).isDirectory()) invalid('Recipe version path must be a regular directory');
  const paths = new PackagePaths();
  paths.add(MANIFEST, false);
  const pending = [''];
  const files = new Map<string, Uint8Array>();
  let total = 0;
  while (pending.length) {
    const parent = pending.pop()!;
    for (const rawEntry of readdirSync(join(directory, parent), { encoding: 'buffer' })) {
      const entry = utf8.decode(rawEntry);
      const name = parent ? parent + '/' + entry : entry;
      const path = join(directory, name);
      const info = lstatSync(path);
      paths.add(name, info.isDirectory());
      if (info.isDirectory()) {
        pending.push(name);
        continue;
      }
      if (files.size + 2 > MAX_ENTRIES) invalid('Recipe ZIP exceeds 256 entries');
      const content = readRegularFile(path, info, total);
      total += content.length;
      files.set(name, content);
    }
  }
  paths.checkConflicts();
  if (!files.has(ENTRYPOINT)) invalid('Recipe version requires RECIPE.md at its root');
  return files;
}

export function readRecipeVersionResources(directory: string): Map<string, Uint8Array> {
  const files = readDirectory(directory);
  files.delete(ENTRYPOINT);
  return files;
}

type ResourceDescription = { path: string; size: number; text?: string };

export function describeRecipeResources(files: Map<string, Uint8Array>): ResourceDescription[] {
  let remaining = 32 * 1024;
  return [...files].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([path, bytes]) => {
      const entry: ResourceDescription = { path, size: bytes.length };
      if (bytes.length <= Math.min(8 * 1024, remaining) && !bytes.includes(0)) {
        try {
          entry.text = utf8.decode(bytes);
          remaining -= bytes.length;
        } catch {
          // Binary resources remain available to the executor by path.
        }
      }
      return entry;
    });
}

/** Darwin's PATH_MAX includes the absolute destination prefix and the terminating NUL. */
export function checkInstallPaths(directory: string, names: Iterable<string>): void {
  if (process.platform !== 'darwin') return;
  const prefix = resolve(directory);
  // The version directory may not exist yet. Account for aliases such as /tmp.
  const physical = join(realpathSync(dirname(prefix)), basename(prefix));
  const budget = 1024 - Math.max(Buffer.byteLength(prefix), Buffer.byteLength(physical)) - 2; // separator and NUL
  for (const name of names) {
    if (Buffer.byteLength(name) > budget)
      invalid('Recipe installation path is too long. Shorten data_dir or the paths in the Recipe ZIP.');
  }
}

function packageTarget(directory: string, name: string, create: boolean): string {
  if (!lstatSync(directory).isDirectory()) invalid('Recipe package destination must be a regular directory');
  const components = name.split('/');
  let target = directory;
  for (const component of components.slice(0, -1)) {
    target = join(target, component);
    if (create && !lstatSync(target, { throwIfNoEntry: false }))
      mkdirSync(target, { recursive: true, mode: 0o700 });
    if (!lstatSync(target).isDirectory()) invalid('Recipe package destination cannot contain a symlink');
  }
  return join(target, components.at(-1)!);
}

export function stageRecipePackageFiles(directory: string, files: Map<string, Uint8Array>): void {
  if (!files.size) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const paths = new PackagePaths();
  for (const name of files.keys()) paths.add(name, false);
  paths.checkConflicts();
  checkInstallPaths(directory, files.keys());
  for (const [name, bytes] of files) {
    const target = packageTarget(directory, name, true);
    if (!lstatSync(target, { throwIfNoEntry: false })) {
      const temporary = join(dirname(directory), '.recipe-package-' + randomUUID() + '.tmp');
      try {
        writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o400, flush: true });
        try {
          linkSync(temporary, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      } finally {
        rmSync(temporary, { force: true });
      }
    }
    if (Buffer.compare(readRegularFile(target, lstatSync(target)), bytes) !== 0)
      invalid('Recipe package destination already has different contents');
  }
}

export function assertStagedRecipePackageFiles(directory: string, files: Map<string, Uint8Array>): void {
  for (const [name, bytes] of files) {
    const target = packageTarget(directory, name, false);
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (!info || Buffer.compare(readRegularFile(target, info), bytes) !== 0)
      invalid('Test changed a staged Recipe package file');
  }
}

/** The manifest.json that packaging these files adds, checked against the unpacked limits. */
function nextManifest(files: Map<string, Uint8Array>): Uint8Array {
  const manifest = new TextEncoder().encode(JSON.stringify({
    entrypoint: ENTRYPOINT,
    files: [...files.keys()].sort(),
  }));
  checkSize(manifest.length, manifest.length + [...files.values()].reduce((sum, file) => sum + file.length, 0));
  return manifest;
}

export function buildRecipePackage(directory: string): Uint8Array {
  const files = readDirectory(directory);
  validateEntrypoint(files.get(ENTRYPOINT)!);
  files.set(MANIFEST, nextManifest(files));

  let data = writeZip(files);
  if (data.byteLength > MAX_ZIP_BYTES) {
    // Compression makes some bytes larger. An older original holding them can only be packaged by storing those.
    data = writeZip(files, new Set([...files]
      .filter(([, content]) => deflateSync(content, { level: 6 }).length >= content.length)
      .map(([name]) => name)));
  }
  if (data.byteLength > MAX_ZIP_BYTES) invalid('Recipe ZIP exceeds 8 MiB');
  return data;
}

function writeZip(files: Map<string, Uint8Array>, stored = new Set<string>()): Buffer {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
  });
  for (const name of [...files.keys()].sort()) {
    const entry = stored.has(name) ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 6 });
    entry.mtime = new Date(1980, 0, 1);
    entry.os = 3;
    entry.attrs = 0o100644 << 16;
    zip.add(entry);
    entry.push(files.get(name)!, true);
  }
  zip.end();
  return Buffer.concat(chunks);
}

export function assertRecipePackageMatches(
  directory: string, bytes: Uint8Array, read = readRecipePackage,
): void {
  const expected = readDirectory(directory);
  const received = read(bytes);
  if (expected.size !== received.size || [...expected].some(([name, content]) => {
    const entry = received.get(name);
    return !entry || Buffer.compare(entry, content) !== 0;
  })) {
    invalid('Recipe ZIP does not match the selected local Recipe version');
  }
}
