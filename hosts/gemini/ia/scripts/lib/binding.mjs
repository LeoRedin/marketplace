// Bindings: which kit and capability answer an entry point's activity in a
// repository. An interim sidecar, <repo>/.ia/bindings.json, until it is
// lowered to records:
//   { "format": 1,
//     "bindings": { "delivery.probe": { "kit": "inventarch/ia-authoring-kit", "capability": "authoring-probing-the-ia-toolchain" },
//                   "work.*": [ { "kit": "a", "capability": "x" }, { "kit": "b", "capability": "y" } ] },
//     "precedence": ["inventarch/ia-authoring-kit", "inventarch/ia-method-kit"],
//     "defaults": { "knowledge": { "kit": "inventarch/ia-kb-kit", "capability": "kb-knowledge" } } }
// A key is <entry>.<activity>; <entry>.* answers every activity of the entry
// that has no exact key; defaults.<entry> answers when neither does. A key may
// hold one binding or a list of candidates. Several candidates for one key
// are a conflict unless `precedence` (kit ids, first wins) orders them.
// The entry points are Work, Delivery and Knowledge:
// Delivery took Development's place, so a development key or default is
// refused with the name to write instead, never read as another entry.
// The sidecar is read only as a file of the workspace, as the IA runtime
// reads it: never through a link or junction (.ia included), never a second
// name of another file or anything but a regular file, at most BINDINGS_LIMIT
// bytes, and exact UTF-8.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const ENTRIES = ['work', 'delivery', 'knowledge'];
// A retired entry point and the one that took its place.
export const RENAMED = { development: 'delivery' };
export const renamedMessage = entry => `the ${entry} entry point is now ${RENAMED[entry]}: write ${RENAMED[entry]} where ${entry} was written`;

export class BindingError extends Error {
  constructor(message, code, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

export const bindingsPath = root => join(root, '.ia', 'bindings.json');
// The most bytes the sidecar may hold: the workspace metadata bound the IA runtime reads it within.
export const BINDINGS_LIMIT = 4 * 1024 * 1024;
// Read-only, never through a final link where the platform can refuse one, never waiting on a FIFO, never making a
// terminal the process's own.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
// A new file of its own, never one already there and never through a link.
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0) | (constants.O_NOCTTY ?? 0);

const unsafeError = (path, why) => new BindingError(`${path} is not a file of this workspace (${why}): replace it, or the link or junction on its way, with a regular file or folder inside the workspace; the file holds at most ${BINDINGS_LIMIT} bytes`, 'IA-CORE-BINDINGS-UNSAFE');
const reasonOf = error => error?.code ?? error?.message;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;

// What a name is now, or null when nothing is there (a path through a file included).
function lstatOrNull(path) {
  try { return lstatSync(path, { bigint: true }); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

// The workspace root and its .ia folder as they are now. The root must be a folder (reached through any links above
// it, as discovery canonicalized it); .ia must not be a link or junction, and is null when there is none.
function folders(root, path) {
  let rootStat, parent;
  try { rootStat = statSync(root, { bigint: true }); } catch (error) { throw unsafeError(path, `the workspace root cannot be read: ${reasonOf(error)}`); }
  if (!rootStat.isDirectory()) throw unsafeError(path, 'the workspace root is not a folder');
  const folder = join(root, '.ia');
  try { parent = lstatOrNull(folder); } catch (error) { throw unsafeError(path, `.ia cannot be read: ${reasonOf(error)}`); }
  if (parent !== null && parent.isSymbolicLink()) throw unsafeError(path, '.ia is a link or junction');
  return { rootStat, folder, parent };
}

// The sidecar's bytes, or null when the repository has none. .ia and the file are reached through no link or
// junction, so a link there refuses even with nothing behind it; the file is a regular file with one name and at most
// BINDINGS_LIMIT bytes. It is opened before its bytes are trusted, judged through that descriptor, and the file, .ia
// and the root are stated again after it is read, so a file put in its place meanwhile is refused, never read. Every
// failure on the way is IA-CORE-BINDINGS-UNSAFE, naming its cause.
function sidecarBytes(root) {
  const path = bindingsPath(root);
  const unsafe = why => unsafeError(path, why);
  const { rootStat, folder, parent } = folders(root, path);
  if (parent === null || !parent.isDirectory()) return null;
  let named;
  try { named = lstatOrNull(path); } catch (error) { throw unsafe(`it cannot be read: ${reasonOf(error)}`); }
  if (named === null) return null;
  if (named.isSymbolicLink()) throw unsafe('it is a link');
  if (!named.isFile()) throw unsafe('it is not a regular file');
  if (named.nlink !== 1n) throw unsafe('it is a second name for another file');
  if (named.size > BigInt(BINDINGS_LIMIT)) throw unsafe(`it holds more than ${BINDINGS_LIMIT} bytes`);
  let fd;
  try { fd = openSync(path, READ_FLAGS); } catch (error) {
    // Gone between the look and the open: no sidecar, as the IA runtime reads it.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw unsafe(`it cannot be opened: ${reasonOf(error)}`);
  }
  try {
    let opened, after, again, folderAgain, rootAgain, length = 0;
    let bytes;
    try {
      opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || !same(opened, named)) throw unsafe('it changed while it was opened');
      if (opened.size > BigInt(BINDINGS_LIMIT)) throw unsafe(`it holds more than ${BINDINGS_LIMIT} bytes`);
      // At most one byte past the opened size, which only a writer could add.
      bytes = Buffer.alloc(Number(opened.size) + 1);
      for (;;) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
        if (length === bytes.length) break;
      }
      after = fstatSync(fd, { bigint: true });
      again = lstatOrNull(path);
      folderAgain = lstatOrNull(folder);
      rootAgain = statSync(root, { bigint: true });
    } catch (error) {
      if (error instanceof BindingError) throw error;
      throw unsafe(`it cannot be read: ${reasonOf(error)}`);
    }
    if (BigInt(length) !== opened.size || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || after.nlink !== 1n
      || again === null || again.isSymbolicLink() || !again.isFile() || again.nlink !== 1n || !same(again, opened)
      || folderAgain === null || folderAgain.isSymbolicLink() || !same(folderAgain, parent) || !same(rootAgain, rootStat)) throw unsafe('it changed while it was read');
    return bytes.subarray(0, length);
  } finally {
    // A read-only descriptor's close has nothing to report that the read did not.
    try { closeSync(fd); } catch { /* the bytes, or the refusal, stand */ }
  }
}
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

function checkBinding(value, where) {
  if (typeof value !== 'object' || value === null || typeof value.kit !== 'string' || typeof value.capability !== 'string') throw new BindingError(`${where} needs { kit, capability }`, 'IA-CORE-BINDINGS-MALFORMED');
  return { kit: value.kit, capability: value.capability, ...(value.profile ? { profile: value.profile } : {}) };
}

// The parsed sidecar, or null when the repository has none.
export function readBindings(root) {
  return readBindingsSource(root)?.data ?? null;
}

// The sidecar as it was read, its exact bytes and what they hold, or null when the repository has none: what a copy of
// the workspace writes in its place, so the copy holds only what the reader admitted.
export function readBindingsSource(root) {
  const bytes = sidecarBytes(root);
  return bytes === null ? null : { bytes, data: parseBindings(bindingsPath(root), bytes) };
}

function parseBindings(path, bytes) {
  let parsed;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch (error) { throw new BindingError(`${path} is not JSON in exact UTF-8: ${error.message}`, 'IA-CORE-BINDINGS-MALFORMED'); }
  if (!isObject(parsed) || parsed.format !== 1 || !isObject(parsed.bindings)) throw new BindingError(`${path} needs format 1 and a bindings object`, 'IA-CORE-BINDINGS-MALFORMED');
  if (parsed.defaults !== undefined && !isObject(parsed.defaults)) throw new BindingError(`${path}: defaults must be an object of bindings`, 'IA-CORE-BINDINGS-MALFORMED');
  const bindings = {};
  for (const [key, value] of Object.entries(parsed.bindings)) {
    if (!/^[a-z]+\.(?:[a-z][a-z0-9-]*|\*)$/.test(key)) throw new BindingError(`${path}: key ${key} is not <entry>.<activity>`, 'IA-CORE-BINDINGS-MALFORMED');
    const entry = key.slice(0, key.indexOf('.'));
    if (RENAMED[entry]) throw new BindingError(`${path}: key ${key}: ${renamedMessage(entry)}, so ${RENAMED[entry]}${key.slice(entry.length)}`, 'IA-CORE-BINDINGS-MALFORMED', { key });
    bindings[key] = (Array.isArray(value) ? value : [value]).map((v, i) => checkBinding(v, `${path}: ${key}[${i}]`));
  }
  const precedence = parsed.precedence ?? [];
  if (!Array.isArray(precedence) || !precedence.every(p => typeof p === 'string')) throw new BindingError(`${path}: precedence must be a list of kit ids`, 'IA-CORE-BINDINGS-MALFORMED');
  const defaults = {};
  for (const [entry, value] of Object.entries(parsed.defaults ?? {})) {
    if (RENAMED[entry]) throw new BindingError(`${path}: defaults.${entry}: ${renamedMessage(entry)}, so defaults.${RENAMED[entry]}`, 'IA-CORE-BINDINGS-MALFORMED');
    defaults[entry] = checkBinding(value, `${path}: defaults.${entry}`);
  }
  return { format: 1, path, bindings, precedence, defaults };
}

// The bytes writeBindings writes for `data`, refused when the reader would not hold them.
export function bindingsBytes(root, data) {
  const out = { format: 1, bindings: {}, precedence: data.precedence ?? [], defaults: data.defaults ?? {} };
  for (const [key, list] of Object.entries(data.bindings)) out.bindings[key] = list.length === 1 ? list[0] : list;
  const bytes = Buffer.from(JSON.stringify(out, null, 2) + '\n', 'utf8');
  if (bytes.length > BINDINGS_LIMIT) throw unsafeError(bindingsPath(root), `it would hold more than ${BINDINGS_LIMIT} bytes`);
  return bytes;
}

// Writes the sidecar as one whole file the reader admits: it is refused before anything is touched when it would hold
// more than BINDINGS_LIMIT bytes, or when the root or .ia is not a folder of the workspace. It is written to a new
// file of its own in .ia, with the access the sidecar has (owner-only while it is written), checked to be the file
// written, and renamed over the sidecar: a link at the name is replaced, never written through, and a reader sees the
// old file or the new one. On any refusal the new file is removed and the sidecar is left as it was. A link put at
// the name before a command reads it is refused by that read; commands read before they write.
export function writeBindings(root, data) {
  const path = bindingsPath(root);
  const unsafe = why => unsafeError(path, why);
  const bytes = bindingsBytes(root, data);
  const { folder, parent } = folders(root, path);
  if (parent === null)
    try { mkdirSync(folder); } catch (error) { if (error.code !== 'EEXIST') throw unsafe(`.ia cannot be made: ${reasonOf(error)}`); }
  let made, existing;
  try { made = lstatOrNull(folder); existing = made?.isDirectory() ? lstatOrNull(path) : null; } catch (error) { throw unsafe(`.ia cannot be read: ${reasonOf(error)}`); }
  if (made === null || made.isSymbolicLink() || !made.isDirectory()) throw unsafe(made?.isSymbolicLink() ? '.ia is a link or junction' : '.ia is not a folder');
  const temp = join(folder, `.bindings.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd, written, closed = false;
  // Removes the new file if its name still names it, and closes it if still open; the refusal is what the caller is told.
  const abandon = why => {
    if (!closed) try { closeSync(fd); } catch { /* refused already */ }
    try { const at = lstatOrNull(temp); if (at !== null && written !== undefined && same(at, written)) unlinkSync(temp); } catch { /* refused already */ }
    return unsafe(why);
  };
  // A sidecar there keeps its access; a new one is written as the process creates files.
  const keep = existing !== null && existing.isFile() ? Number(existing.mode & 0o7777n) : null;
  try { fd = openSync(temp, CREATE_FLAGS, keep === null ? 0o666 : 0o600); } catch (error) { throw unsafe(`it cannot be written: ${reasonOf(error)}`); }
  try {
    written = fstatSync(fd, { bigint: true });
    if (keep !== null) fchmodSync(fd, keep);
    let count = 0;
    while (count < bytes.length) count += writeSync(fd, bytes, count, bytes.length - count);
    closed = true;
    closeSync(fd);
  } catch (error) { throw abandon(`it cannot be written: ${reasonOf(error)}`); }
  let at, still;
  try { at = lstatOrNull(temp); still = lstatOrNull(folder); } catch (error) { throw abandon(`it cannot be checked: ${reasonOf(error)}`); }
  if (at === null || at.isSymbolicLink() || !at.isFile() || !same(at, written) || at.size !== BigInt(bytes.length)
    || still === null || still.isSymbolicLink() || !same(still, made)) throw abandon('it changed while it was written');
  try { renameSync(temp, path); } catch (error) { throw abandon(`it cannot be replaced: ${reasonOf(error)}`); }
  return path;
}

// The one binding for <entry>.<activity>, with how it was chosen:
// { kit, capability, profile?, key, via: "exact"|"wildcard"|"default" }.
export function selectBinding(data, entry, activity) {
  if (RENAMED[entry]) throw new BindingError(renamedMessage(entry), 'IA-CORE-USAGE');
  if (!ENTRIES.includes(entry)) throw new BindingError(`unknown entry point ${entry}; the entry points are ${ENTRIES.join(', ')}`, 'IA-CORE-USAGE');
  const key = `${entry}.${activity}`;
  const none = () => new BindingError(`no method is bound for ${key} in this repository: .ia/bindings.json names no ${key}, no ${entry}.*, and no defaults.${entry}. List the kits with kit.mjs list and bind one with bind.mjs set ${key} <kit> <capability>`, 'IA-CORE-NO-METHOD', { key });
  if (!data) throw none();
  let candidates, via;
  if (data.bindings[key]?.length) { candidates = data.bindings[key]; via = 'exact'; } else if (data.bindings[`${entry}.*`]?.length) { candidates = data.bindings[`${entry}.*`]; via = 'wildcard'; } else if (data.defaults[entry]) { candidates = [data.defaults[entry]]; via = 'default'; } else throw none();
  if (candidates.length === 1) return { ...candidates[0], key, via };
  const ranked = candidates.map(c => ({ c, rank: data.precedence.indexOf(c.kit) })).filter(r => r.rank >= 0).sort((a, b) => a.rank - b.rank);
  if (ranked.length === 0 || (ranked.length > 1 && ranked[0].rank === ranked[1].rank)) {
    throw new BindingError(`${key} is bound to ${candidates.length} methods and precedence does not order them: ${candidates.map(c => `${c.kit}#${c.capability}`).join(', ')}. Run bind.mjs precedence <kit...> to rank the kits, or bind.mjs set ${key} <kit> <capability> to keep one`, 'IA-CORE-CONFLICT', { key, candidates: candidates.map(c => ({ kit: c.kit, capability: c.capability })) });
  }
  return { ...ranked[0].c, key, via: `${via}+precedence` };
}
