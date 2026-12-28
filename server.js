#!/usr/bin/env node
/**
 * File Manager Server
 *
 * A zero-dependency file manager for any machine that can run Node.js.
 * Browse folders, upload (chunked, resumable), download, ZIP, rename,
 * copy, move, create folders and delete. Everything is plain Node: no npm install.
 *
 *   PORT       port to listen on            (default 3999)
 *   HOST       address to listen on         (default 0.0.0.0)
 *   FM_ROOT    lock the manager to a folder (default: whole machine)
 *   FM_PASSWORD  ask for this password before showing anything (or: --password=...)
 *   Flags --port, --root, --host also work (see: hopper --help)
 *   FM_TRUST_PROXY=1  (or true) behind a reverse proxy: take the visitor's address from X-Forwarded-For
 *
 * Without a password there is NO login. Run it only on a network you trust.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSION = require('./package.json').version;
const FLAGS = new Set(['port', 'root', 'password', 'host']);
const flags = require.main === module ? readFlags(process.argv.slice(2)) : {};
const ROOT_DIR = flags.root ?? process.env.FM_ROOT;
const ROOT = ROOT_DIR ? path.resolve(ROOT_DIR) : null;
const HOME = ROOT || os.homedir();

/** Stop with one clear line instead of starting with settings the owner did not mean. */
function quit(message) {
  console.error(`hopper: ${message}`);
  process.exit(1);
}

// --name=value or --name value
function readFlags(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help' || args[i] === '-h') {
      console.log(`hopper ${VERSION}: a web file manager

Usage: hopper [--port 3999] [--root /folder] [--password secret]

  --port       port to listen on (or PORT, default 3999)
  --root       lock the manager to a folder (or FM_ROOT, default whole machine)
  --password   ask for this password (or FM_PASSWORD, default none)
  --host       address to listen on (or HOST, default 0.0.0.0)`);
      process.exit(0);
    }
    const [, name, , inline] = /^--([^=]+)(=([\s\S]*))?$/.exec(args[i]) || [];
    if (!FLAGS.has(name)) quit(`unknown option "${args[i].split('=')[0]}". See: hopper --help`);
    const value = inline ?? (/^--/.test(args[i + 1] ?? '--') ? '' : args[++i]);
    if (!value) quit(`--${name} needs a value, for example --${name}=${{ port: '3999', root: '/srv/share', host: '127.0.0.1' }[name] || 'secret'}`);
    out[name] = value;
  }
  return out;
}
const PASSWORD = flags.password ?? process.env.FM_PASSWORD ?? '';
const TRUST_PROXY = /^(1|true)$/i.test((process.env.FM_TRUST_PROXY || '').trim());
const MAX_WRONG = 5;
const BLOCK_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function sendJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { // keep reading (without storing) so the answer reaches the sender, but not for ever
        chunks.length = 0;
        reject(new HttpError(413, 'Request body too large'));
        if (size > limit * 16) req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const type = req.headers['content-type'] || '';
  if (!type.startsWith('application/json')) throw new HttpError(415, 'Expected application/json');
  const body = parseJson((await readBody(req)) || '{}');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Expected a JSON object');
  return body;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

/** True when path a is b, or somewhere below it. */
const inside = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
const realpath = fs.realpathSync.native;

/**
 * Turn a user-supplied path into an absolute path, and keep it inside FM_ROOT.
 * asItem: the path is about to be renamed or deleted, so a link counts as itself, not as what it points to.
 */
function resolvePath(input, { asItem = false } = {}) {
  let p = input === undefined || input === null || input === '' ? HOME : String(input);
  if (p.includes('\0')) throw new HttpError(400, 'Invalid path');
  if (!path.isAbsolute(p)) throw new HttpError(400, 'Path must be absolute');
  p = path.resolve(p);
  if (ROOT) {
    if (!inside(p, ROOT)) throw new HttpError(403, 'Outside the allowed folder');
    // A symlink inside the root must not lead out of it
    let real = asItem && p !== ROOT ? path.dirname(p) : p;
    while (real !== path.dirname(real)) {
      try { real = realpath(real); break; } catch { real = path.dirname(real); }
    }
    if (!inside(real, realpath(ROOT))) throw new HttpError(403, 'Outside the allowed folder');
  }
  return p;
}

/** For requests that change something: an empty path is a mistake, not "Home". */
function needPath(input) {
  if (typeof input !== 'string' || !input) throw new HttpError(400, 'Missing path');
  return input;
}

/** Where an item really is, with links in the folders above it followed (but not the item itself, if it is a link). */
function placeOf(p) {
  return fs.lstatSync(p).isSymbolicLink() ? path.join(realpath(path.dirname(p)), path.basename(p)) : realpath(p);
}

/** Home, the locked folder and every folder above them must stay where they are. */
function refuseProtected(p, verb) {
  const refuse = () => { throw new HttpError(403, `This folder cannot be ${verb}`); };
  if (path.dirname(p) === p) refuse();
  const place = placeOf(p);
  for (const keep of [HOME, ROOT]) {
    if (!keep) continue;
    let real = keep;
    try { real = realpath(keep); } catch { /* it does not exist */ }
    if (inside(keep, p) || inside(keep, place) || inside(real, place)) refuse();
  }
}

// Linux allows 255 bytes in a name; macOS and Windows count letters.
const nameLength = (n) => (process.platform === 'win32' || process.platform === 'darwin' ? n.length : Buffer.byteLength(n));
const MAX_NAME = 255;

/** A single file or folder name: no slashes, no dots-only, no NUL. A backslash is a normal letter outside Windows. */
function cleanName(name) {
  const n = String(name ?? '');
  if (!n.trim() || n === '.' || n === '..' || /[/\0]/.test(n) || (path.sep === '\\' && n.includes('\\')) || PART_RE.test(n)) {
    throw new HttpError(400, 'Invalid name');
  }
  if (nameLength(n) > MAX_NAME) throw new HttpError(400, 'Name is too long');
  return n;
}

/** A relative path such as "photos/2024/a.jpg" (folder uploads). Never escapes. */
function cleanRelative(rel) {
  const parts = String(rel ?? '').split(path.sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean);
  if (!parts.length) throw new HttpError(400, 'Missing file name');
  return parts.map(cleanName);
}

const FS_ERRORS = {
  ENOENT: [404, 'Not found'],
  EACCES: [403, 'Permission denied'],
  EPERM: [403, 'Permission denied'],
  EROFS: [403, 'This disk is read-only'],
  EEXIST: [409, 'Already exists'],
  ENOTEMPTY: [409, 'Folder is not empty'],
  EBUSY: [409, 'It is in use right now'],
  ENOSPC: [507, 'No space left on the device'],
  EDQUOT: [507, 'No space left on the device'],
  ENOTDIR: [400, 'Part of this path is a file, not a folder'],
  EISDIR: [400, 'This is a folder, not a file'],
  ENAMETOOLONG: [400, 'Name is too long'],
  EINVAL: [400, 'That is not possible with this item'],
  ELOOP: [400, 'This link goes round in a circle'],
};

function fsError(err) {
  if (err instanceof HttpError) return err;
  if (err.code === 'ENOENT' && String(err.path).includes('\ufffd')) return new HttpError(400, OLD_NAME);
  if (FS_ERRORS[err.code]) return new HttpError(...FS_ERRORS[err.code]);
  if (String(err.code).startsWith('ERR_FS_CP_')) return new HttpError(409, err.message);
  return err;
}
// Node hands names over as text, so a name that is not valid UTF-8 cannot be used to reach the file
const OLD_NAME = 'This name is written in an old text encoding that Hopper cannot use. Rename it on the server first.';

/** True when the name is taken, also by a link that points at nothing. */
function taken(p) {
  try { return Boolean(fs.lstatSync(p)); } catch { return false; }
}

/** The path itself, or "name (1).ext" and so on when it is taken. Only call this inside oneAtATime(). */
function uniquePath(target) {
  const dir = path.dirname(target);
  const full = path.basename(target);
  const ext = path.extname(full).length > 20 ? '' : path.extname(full);
  const base = [...full.slice(0, full.length - ext.length)]; // whole letters, so shortening never cuts an emoji in half
  let candidate = target;
  for (let i = 1; taken(candidate); i++) {
    const tail = ` (${i})${ext}`;
    while (nameLength(base.join('') + tail) > MAX_NAME) base.pop();
    candidate = path.join(dir, base.join('') + tail);
  }
  return candidate;
}

// Choosing a free name and taking it are two steps. They run one request at a time,
// so two files that arrive together can never end up with the same name.
let queue = Promise.resolve();
function oneAtATime(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

/** Gives a finished file or folder its real name: a free one, or (replace) the place of the old file, in one step. */
function settle(from, to, { replace = false, keepMode = false } = {}) {
  return oneAtATime(async () => {
    const target = replace ? to : uniquePath(to);
    if (replace && keepMode && (await fsp.lstat(from)).isFile()) { // a private file stays private
      const old = await fsp.stat(target).catch(() => null);
      if (old?.isFile()) await fsp.chmod(from, old.mode & 0o7777).catch(() => {}); // some disks have no permissions
    }
    await fsp.rename(from, target);
    return target;
  });
}

// Unfinished uploads and copies. They are left out of lists and ZIPs, and removed when they are old.
const PART_RE = /^\.hopper-[\w-]{6,40}\.part$/;
const partPath = (dir, id) => path.join(dir, `.hopper-${id}.part`);

// ---------------------------------------------------------------------------
// File types and MIME
// ---------------------------------------------------------------------------

const KINDS = {
  image: 'jpg jpeg png gif webp svg bmp ico tiff avif heic',
  video: 'mp4 mov mkv webm avi wmv flv m4v',
  audio: 'mp3 wav ogg flac aac m4a opus',
  archive: 'zip rar 7z tar gz bz2 xz tgz',
  document: 'pdf doc docx xls xlsx ppt pptx txt rtf csv tsv md markdown odt ods log tex srt vtt',
  code: 'js mjs cjs ts tsx jsx json jsonc html htm css scss sass less py java kt kts swift c cpp cc h hpp cs rb go rs php sh bash zsh fish bat ps1 yml yaml toml xml sql lua r dart vue svelte astro graphql gql proto tf gradle ini cfg conf env properties diff patch',
};
const KIND_BY_EXT = {};
for (const [kind, list] of Object.entries(KINDS)) for (const e of list.split(' ')) KIND_BY_EXT[e] = kind;

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/ogg',
  pdf: 'application/pdf',
};

function extOf(name) {
  return path.extname(name).slice(1).toLowerCase();
}

// Files the browser can show instead of downloading
const TEXT_EXT = new Set(`${KINDS.code} txt md markdown csv tsv log tex srt vtt lock`.split(' '));
const TEXT_NAMES = new Set(['dockerfile', 'makefile', 'license', 'readme', 'changelog', 'procfile', 'gemfile', 'rakefile', 'cmakelists.txt']);
const SHOW_IMAGE = new Set('png jpg jpeg gif webp svg bmp ico avif'.split(' '));
const SHOW_VIDEO = new Set('mp4 m4v webm mov ogv'.split(' '));
const SHOW_AUDIO = new Set('mp3 wav ogg flac m4a aac opus'.split(' '));
const TEXT_MIME = 'text/plain; charset=utf-8';

/** What the page should do when a file is opened: image, video, audio, pdf, text, maybe (check the content) or null (download). */
function previewKind(name) {
  const ext = extOf(name);
  if (SHOW_IMAGE.has(ext)) return 'image';
  if (SHOW_VIDEO.has(ext)) return 'video';
  if (SHOW_AUDIO.has(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (TEXT_EXT.has(ext) || TEXT_NAMES.has(name.toLowerCase())) return 'text';
  if (!ext || !KIND_BY_EXT[ext]) return 'maybe'; // no or unknown extension: look inside
  return null;
}

/** True when the start of the file is valid UTF-8 text (no NUL bytes). */
async function looksLikeText(abs) {
  const fh = await fsp.open(abs, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    if (head.includes(0)) return false;
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true }); // a cut-off last character is fine
    return true;
  } catch {
    return false;
  } finally {
    await fh.close();
  }
}

// ---------------------------------------------------------------------------
// API: info, list
// ---------------------------------------------------------------------------

async function apiInfo() {
  const places = [{ name: 'Home', path: HOME, icon: 'home' }];
  if (ROOT) {
    places[0].name = 'Root folder';
  } else {
    for (const [name, icon] of [['Desktop', 'monitor'], ['Documents', 'file-text'], ['Downloads', 'download'],
      ['Pictures', 'image'], ['Music', 'music'], ['Videos', 'video']]) {
      const p = path.join(HOME, name);
      if (fs.existsSync(p)) places.push({ name, path: p, icon });
    }
    if (process.platform === 'win32') {
      for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
        const p = `${letter}:\\`;
        if (fs.existsSync(p)) places.push({ name: `Drive ${letter}:`, path: p, icon: 'hard-drive' });
      }
    } else {
      places.push({ name: 'Computer', path: '/', icon: 'hard-drive' });
    }
  }
  return { version: VERSION, hostname: os.hostname(), platform: process.platform, sep: path.sep, home: HOME, root: ROOT, auth: Boolean(PASSWORD), places };
}

async function apiList(query) {
  const abs = resolvePath(query.path);
  const st = await fsp.stat(abs);
  if (!st.isDirectory()) throw new HttpError(400, 'Not a folder');
  const dirents = await fsp.readdir(abs, { withFileTypes: true });
  const entries = await Promise.all(
    dirents.filter((d) => {
      if (!PART_RE.test(d.name)) return true;
      dropOldPart(path.join(abs, d.name)).catch(() => {});
      return false;
    }).map(async (d) => {
      const full = path.join(abs, d.name);
      const link = d.isSymbolicLink() || undefined;
      try {
        const s = await fsp.stat(full);
        const isDir = s.isDirectory();
        const ext = isDir ? '' : extOf(d.name);
        return {
          name: d.name,
          type: isDir ? 'dir' : 'file',
          size: isDir ? null : s.size,
          modified: s.mtimeMs,
          ext,
          kind: isDir ? 'folder' : KIND_BY_EXT[ext] || 'other',
          preview: isDir ? null : previewKind(d.name),
          link,
        };
      } catch (err) {
        const why = err.code === 'ENOENT' && link ? 'This link points to something that is not there.' : fsError(err).message;
        return { name: d.name, type: 'file', size: null, modified: null, ext: extOf(d.name), kind: 'other', preview: null, broken: true, why, link };
      }
    }),
  );
  const atTop = path.dirname(abs) === abs || (ROOT && abs === ROOT);
  return { path: abs, parent: atTop ? null : path.dirname(abs), sep: path.sep, entries };
}

// ---------------------------------------------------------------------------
// API: mkdir, rename, delete
// ---------------------------------------------------------------------------

async function apiMkdir(req) {
  const body = await readJson(req);
  const dir = resolvePath(needPath(body.path));
  if (body.parents) { // "a/b/c": create the whole chain, fine if it already exists (used for empty folders in a folder upload)
    const target = resolvePath(path.join(dir, ...cleanRelative(body.name)));
    await fsp.access(dir);
    await fsp.mkdir(target, { recursive: true });
    return { ok: true, path: target };
  }
  const target = path.join(dir, cleanName(body.name));
  await fsp.mkdir(target);
  return { ok: true, path: target };
}

async function apiRename(req) {
  const body = await readJson(req);
  const from = resolvePath(needPath(body.path), { asItem: true });
  const to = path.join(path.dirname(from), cleanName(body.newName));
  refuseProtected(from, 'renamed');
  if (from === to) return { ok: true, path: to };
  await oneAtATime(async () => {
    if (taken(to) && !onlyCaseDiffers(from, to)) throw new HttpError(409, 'Something with that name already exists');
    await fsp.rename(from, to);
  });
  return { ok: true, path: to };
}

/** "m2" and "M2" are the same file on most Macs and on Windows: renaming one to the other is fine. */
function onlyCaseDiffers(a, b) {
  const plain = (p) => p.normalize().toLowerCase();
  const [x, y] = [fs.lstatSync(a), fs.lstatSync(b)];
  return plain(a) === plain(b) && x.ino === y.ino && x.dev === y.dev;
}

async function apiDelete(req) {
  const body = await readJson(req);
  const list = Array.isArray(body.paths) ? body.paths : [];
  if (!list.length) throw new HttpError(400, 'Nothing to delete');
  const targets = list.map((p) => resolvePath(needPath(p), { asItem: true }));
  for (const t of targets) refuseProtected(t, 'deleted'); // also stops here, before anything is deleted, when one is missing
  for (const t of targets) await fsp.rm(t, { recursive: true, force: true }); // force: it may have gone with its folder
  return { ok: true, deleted: targets.length };
}

const busyParts = new Set(); // copies being made right now

/** Copies next to the target under a temporary name first, so a copy that fails never costs the old file. */
async function copyTo(from, to, op, options) {
  const part = partPath(path.dirname(to), crypto.randomBytes(12).toString('hex'));
  busyParts.add(part);
  try {
    await fsp.cp(from, part, { recursive: true, preserveTimestamps: true, verbatimSymlinks: op === 'move' });
    return await settle(part, to, options);
  } catch (err) {
    await fsp.rm(part, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    busyParts.delete(part);
  }
}

/** Puts everything from one folder into another: same names are replaced, the rest is kept. */
async function mergeInto(from, to, op) {
  resolvePath(to); // a link in there must not lead out of the locked folder
  for (const child of await fsp.readdir(from, { withFileTypes: true })) {
    const a = path.join(from, child.name);
    const b = path.join(to, child.name);
    const there = await fsp.stat(b).catch(() => null);
    if (there && there.isDirectory() !== child.isDirectory()) throw new HttpError(409, `“${child.name}” is a folder in one place and a file in the other`);
    if (there && child.isDirectory()) await mergeInto(a, b, op);
    else await copyTo(a, b, op, { replace: Boolean(there), keepMode: op === 'copy' });
  }
}

async function pasteItem(op, item, dest) {
  const from = resolvePath(needPath(item && item.path));
  const name = path.basename(from);
  if (path.dirname(from) === from) throw new HttpError(403, `This folder cannot be ${op === 'move' ? 'moved' : 'copied'}`);
  const src = await fsp.stat(from);
  if (op === 'move') refuseProtected(from, 'moved');
  const place = placeOf(from);
  const realDest = realpath(dest);
  if (inside(realDest, place)) throw new HttpError(400, `“${name}” cannot go inside itself`);
  const to = path.join(dest, name);
  const sameSpot = place === path.join(realDest, name);
  if (sameSpot && op === 'move') return name; // already here
  const existing = sameSpot ? null : await fsp.stat(to).catch(() => null); // copied into its own folder: a duplicate
  const replace = Boolean(existing) && item.mode === 'replace';
  if (replace) {
    if (existing.isDirectory() !== src.isDirectory()) {
      throw new HttpError(409, `“${name}” is a ${src.isDirectory() ? 'folder' : 'file'} and cannot replace a ${existing.isDirectory() ? 'folder' : 'file'}`);
    }
    if (realpath(from) === realpath(to)) throw new HttpError(400, `“${name}” cannot replace itself`);
    if (inside(place, realpath(to))) throw new HttpError(400, `“${name}” cannot replace a folder it is inside`);
    if (src.isDirectory()) {
      await mergeInto(from, to, op);
      if (op === 'move') await fsp.rm(from, { recursive: true });
      return name;
    }
  }
  if (op === 'move') {
    try {
      return path.basename(await settle(from, to, { replace }));
    } catch (err) {
      if (err.code !== 'EXDEV') throw err; // another disk: copy, then remove
    }
  }
  const target = await copyTo(from, to, op, { replace, keepMode: op === 'copy' });
  if (op === 'move') await fsp.rm(from, { recursive: true });
  return path.basename(target);
}

// Copy or move items into a folder. A name that is already there gets " (1)"
// unless the item says mode: "replace"; a folder is then merged (files with the
// same name are replaced, the rest are kept), never deleted first.
// An item that fails does not stop the others: it is listed in "failed".
async function apiPaste(req) {
  const body = await readJson(req);
  const op = body.op;
  if (op !== 'copy' && op !== 'move') throw new HttpError(400, 'Unknown operation');
  const dest = resolvePath(needPath(body.dest));
  if (!(await fsp.stat(dest)).isDirectory()) throw new HttpError(400, 'Not a folder');
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw new HttpError(400, 'Nothing to paste');
  const names = [];
  const failed = [];
  for (const item of items) {
    try {
      names.push(await pasteItem(op, item, dest));
    } catch (raw) {
      const err = fsError(raw);
      if (!(err instanceof HttpError)) console.error(err);
      failed.push({ path: String(item?.path ?? ''), status: err.status || 500, error: err instanceof HttpError ? err.message : 'Server error' });
    }
  }
  if (!names.length) throw new HttpError(failed[0].status, failed[0].error, { failed });
  return { ok: true, names, failed };
}

// ---------------------------------------------------------------------------
// API: download (with Range support) and ZIP
// ---------------------------------------------------------------------------

function contentDisposition(kind, name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function apiDownload(req, res, query) {
  const abs = resolvePath(query.path);
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw new HttpError(400, 'Not a file');
  const name = path.basename(abs);
  const ext = extOf(name);
  const kind = previewKind(name);
  let mime = MIME[ext] || (kind === 'text' ? TEXT_MIME : null);
  if (!mime && kind === 'maybe' && query.inline === '1' && (await looksLikeText(abs))) mime = TEXT_MIME;
  const inline = query.inline === '1' && Boolean(mime);

  const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`;
  const modified = st.mtime.toUTCString();
  const headers = {
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', name),
    'Accept-Ranges': 'bytes',
    ETag: etag, // with these a browser can carry on a broken download, and only if the file is still the same
    'Last-Modified': modified,
    'Cache-Control': 'private, no-cache',
    'X-Content-Type-Options': 'nosniff',
  };
  if (ext !== 'pdf') headers['Content-Security-Policy'] = 'sandbox'; // keeps SVG and friends from running scripts

  let start = 0;
  let end = st.size - 1;
  let status = 200;
  const ifRange = req.headers['if-range'];
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  const backwards = m && m[1] && m[2] && Number(m[1]) > Number(m[2]); // not a valid range: send the whole file
  if (m && (m[1] || m[2]) && !backwards && st.size > 0 && (!ifRange || ifRange === etag || ifRange === modified)) {
    if (m[1] === '') {
      start = Math.max(0, st.size - Number(m[2]));
    } else {
      start = Number(m[1]);
      if (m[2] !== '') end = Math.min(end, Number(m[2]));
    }
    if (start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }

  const file = await fsp.open(abs, 'r'); // before the headers, so "Permission denied" can still be said
  let source;
  try {
    if (res.destroyed) return; // the visitor left while the file was being opened
    if (status === 200 && req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    headers['Content-Type'] = inline ? mime : 'application/octet-stream';
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    if (st.size === 0 || req.method === 'HEAD') return res.end();
    source = file.createReadStream({ start, end });
    await pipeline(source, res).catch(() => {});
  } finally { // whatever happened: a file left open piles up, and stops newer versions of Node
    source?.destroy();
    await file.close().catch(() => {});
  }
}

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crcSlow(buf, prev = 0) {
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const crc32 = zlib.crc32 || crcSlow; // Node 22+ has a much faster built-in

function dosDateTime(ms) {
  const d = new Date(ms);
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107); // all that fits in a ZIP
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// Files that are already compressed are stored as they are: faster, and no gain from deflating them.
const STORE_EXT = new Set(`zip gz tgz bz2 xz 7z rar zst jpg jpeg png gif webp heic avif mp4 m4v mov mkv webm avi wmv mp3 m4a aac ogg opus flac docx xlsx pptx odt ods apk jar`.split(' '));
// ZIP's classic limits are 4 GB per file / per archive offset and 65,535 entries. Past them, ZIP64 headers are used.
// FM_TEST_ZIP64=1 shrinks the limits so the tests can cover ZIP64 without making multi-GB files.
const TEST_ZIP64 = Boolean(process.env.FM_TEST_ZIP64);
const ZIP64_AT = TEST_ZIP64 ? 1000 : 0xf0000000; // a file this big gets ZIP64 headers
const Z32 = TEST_ZIP64 ? 3000 : 0xffffffff;
const Z16 = TEST_ZIP64 ? 5 : 0xffff;

/**
 * Walk the chosen files and folders into a flat list of ZIP entries. Symlinks are followed, but never into a loop
 * or out of the locked folder. What cannot be read is left out and named in "skipped".
 */
async function collectZipItems(paths) {
  const items = [];
  const skipped = [];
  let bytes = 0;
  async function walk(abs, rel, parents) {
    const st = await fsp.stat(abs);
    if (st.isDirectory()) {
      const real = await fsp.realpath(abs);
      if (parents.includes(real)) return; // a link back up the tree: skip it, or we would never stop
      const children = await fsp.readdir(abs, { withFileTypes: true });
      items.push({ abs, rel, dir: true, mtime: st.mtimeMs, size: 0 });
      for (const child of children) {
        if (PART_RE.test(child.name)) continue;
        const childAbs = path.join(abs, child.name);
        const childRel = `${rel}/${child.name}`;
        try {
          if (child.isSymbolicLink()) resolvePath(childAbs);
          await walk(childAbs, childRel, [...parents, real]);
        } catch {
          skipped.push(childRel);
        }
      }
    } else if (st.isFile()) {
      await fsp.access(abs, fs.constants.R_OK);
      items.push({ abs, rel, dir: false, mtime: st.mtimeMs, size: st.size });
      bytes += st.size;
    } else skipped.push(rel); // a socket, a device...
  }
  for (const p of paths) {
    try {
      await walk(p, path.basename(p) || 'files', []);
    } catch (err) {
      if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err;
      skipped.push(path.basename(p));
    }
  }
  if (!items.length && skipped.length) throw new HttpError(403, 'Permission denied');
  return { items, bytes, skipped };
}

/** Big files that do not get smaller (tested on a piece from the middle) are stored as they are: much faster. */
async function worthDeflating(file, size) {
  if (size < 1024 * 1024) return true;
  const piece = Buffer.alloc(64 * 1024);
  const { bytesRead } = await file.read(piece, 0, piece.length, Math.floor(size / 2));
  return zlib.deflateRawSync(piece.subarray(0, bytesRead), { level: 1 }).length < bytesRead * 0.95;
}

/**
 * Compress a big file on several cores: each piece on its own, ended on a full byte so the pieces can simply be joined,
 * and with the end of the piece before it as dictionary, so the result is as small as in one go.
 */
const PIECE = 1024 * 1024;
async function* deflatePieces(source, seen) {
  const deflate = promisify(zlib.deflateRaw);
  const { Z_SYNC_FLUSH, Z_FINISH } = zlib.constants;
  const busy = []; // at most 4 at a time: that is how many helper threads Node has
  let dictionary;
  try {
    for await (const piece of source) {
      seen(piece);
      const job = deflate(piece, { finishFlush: Z_SYNC_FLUSH, dictionary });
      job.catch(() => {}); // seen when its turn comes
      busy.push(job);
      dictionary = piece.subarray(-32 * 1024);
      if (busy.length === 4) yield await busy.shift();
    }
    while (busy.length) yield await busy.shift();
    yield await deflate(Buffer.alloc(0), { finishFlush: Z_FINISH });
  } finally {
    await Promise.allSettled(busy);
  }
}

function zip64Extra(values) {
  const b = Buffer.alloc(4 + values.length * 8);
  b.writeUInt16LE(0x0001, 0);
  b.writeUInt16LE(values.length * 8, 2);
  values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 4 + i * 8));
  return b;
}

/** "Info-ZIP Unicode Path" extra field: lets unzip tools that ignore the UTF-8 flag still get the right name. */
function unicodePathExtra(name) {
  if (!name.some((c) => c > 0x7e)) return Buffer.alloc(0); // plain ASCII needs no help
  const b = Buffer.alloc(4 + 5 + name.length);
  b.writeUInt16LE(0x7075, 0);
  b.writeUInt16LE(5 + name.length, 2);
  b.writeUInt8(1, 4);
  b.writeUInt32LE(crc32(name), 5);
  name.copy(b, 9);
  return b;
}

class ClientGone extends Error {}

async function streamZip(res, items) {
  let offset = 0;
  const central = [];

  const write = (buf) => {
    offset += buf.length;
    if (res.destroyed || res.writableEnded) throw new ClientGone('client left');
    if (res.write(buf)) return null;
    return new Promise((resolve, reject) => {
      const done = () => { res.off('drain', ok); res.off('close', gone); };
      const ok = () => { done(); resolve(); };
      const gone = () => { done(); reject(new ClientGone('client left')); };
      res.once('drain', ok);
      res.once('close', gone);
    });
  };

  // A file that disappears after the download has started is left out, and a note in the ZIP says so
  const missing = [];
  function* entries() {
    yield* items;
    if (missing.length) {
      const text = Buffer.from(`These files could not be read while the ZIP was being made, so they are not in it:\n\n${missing.join('\n')}\n`);
      yield { rel: 'NOT IN THIS ZIP.txt', dir: false, mtime: Date.now(), size: text.length, text };
    }
  }

  for (const it of entries()) {
    let file = null;
    if (!it.dir && !it.text) {
      file = await fsp.open(it.abs, 'r').catch(() => null);
      if (!file) { missing.push(it.rel); continue; }
    }
    try {
      await writeEntry(it, file);
    } finally {
      await file?.close().catch(() => {});
    }
  }

  async function writeEntry(it, file) {
    const name = Buffer.from(it.rel + (it.dir ? '/' : ''), 'utf8');
    const ext = extOf(it.rel);
    const big = !it.dir && it.size >= ZIP64_AT;
    const method = it.dir || STORE_EXT.has(ext) || (file && !(await worthDeflating(file, it.size))) ? 0 : 8;
    const { time, date } = dosDateTime(it.mtime);
    const flags = it.dir ? 0x0800 : 0x0808; // UTF-8 names; for files the sizes follow the data
    const uni = unicodePathExtra(name);
    const localExtra = Buffer.concat([uni, big ? zip64Extra([0, 0]) : Buffer.alloc(0)]);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(big ? 45 : 20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    if (big) { local.writeUInt32LE(0xffffffff, 18); local.writeUInt32LE(0xffffffff, 22); }
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    const localOffset = offset;
    await write(Buffer.concat([local, name, localExtra]));

    let crc = 0;
    let usize = 0;
    let csize = 0;
    if (!it.dir) {
      const pieces = method === 8 && it.size > PIECE;
      const source = file ? file.createReadStream({ start: 0, ...(pieces && { highWaterMark: PIECE }) }) : Readable.from([it.text]);
      const deflate = method === 8 && !pieces ? zlib.createDeflateRaw() : null;
      const seen = (c) => { crc = crc32(c, crc); usize += c.length; };
      let out = source;
      if (pieces) out = deflatePieces(source, seen);
      else source.on('data', seen);
      if (deflate) { source.on('error', (e) => deflate.destroy(e)); source.pipe(deflate); out = deflate; }
      try {
        for await (const c of out) {
          csize += c.length;
          await write(c);
        }
      } finally {
        source.destroy();
        deflate?.destroy();
      }
      if (!big && (usize >= 0xffffffff || csize >= 0xffffffff)) throw new Error(`"${it.rel}" grew past 4 GB while it was being zipped`);
      const desc = Buffer.alloc(big ? 24 : 16);
      desc.writeUInt32LE(0x08074b50, 0);
      desc.writeUInt32LE(crc, 4);
      if (big) { desc.writeBigUInt64LE(BigInt(csize), 8); desc.writeBigUInt64LE(BigInt(usize), 16); }
      else { desc.writeUInt32LE(csize, 8); desc.writeUInt32LE(usize, 12); }
      await write(desc);
    }
    central.push({ name, uni, flags, method, time, date, crc, csize, usize, localOffset, dir: it.dir, big });
  }

  const cdStart = offset;
  for (const c of central) {
    const bigOffset = c.localOffset >= Z32;
    const z = [];
    if (c.big) z.push(c.usize, c.csize);
    if (bigOffset) z.push(c.localOffset);
    const extra = Buffer.concat([c.uni, z.length ? zip64Extra(z) : Buffer.alloc(0)]);
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(c.big || bigOffset ? 45 : 20, 4);
    h.writeUInt16LE(c.big || bigOffset ? 45 : 20, 6);
    h.writeUInt16LE(c.flags, 8);
    h.writeUInt16LE(c.method, 10);
    h.writeUInt16LE(c.time, 12);
    h.writeUInt16LE(c.date, 14);
    h.writeUInt32LE(c.crc, 16);
    h.writeUInt32LE(c.big ? 0xffffffff : c.csize, 20);
    h.writeUInt32LE(c.big ? 0xffffffff : c.usize, 24);
    h.writeUInt16LE(c.name.length, 28);
    h.writeUInt16LE(extra.length, 30);
    h.writeUInt32LE(c.dir ? 0x10 : 0, 38);
    h.writeUInt32LE(bigOffset ? 0xffffffff : c.localOffset, 42);
    await write(Buffer.concat([h, c.name, extra]));
  }
  const cdSize = offset - cdStart;
  const count = central.length;
  const needZip64 = count >= Z16 || cdStart >= Z32 || cdSize >= Z32;
  if (needZip64) {
    const eocd64 = Buffer.alloc(56);
    eocd64.writeUInt32LE(0x06064b50, 0);
    eocd64.writeBigUInt64LE(44n, 4);
    eocd64.writeUInt16LE(45, 12);
    eocd64.writeUInt16LE(45, 14);
    eocd64.writeBigUInt64LE(BigInt(count), 24);
    eocd64.writeBigUInt64LE(BigInt(count), 32);
    eocd64.writeBigUInt64LE(BigInt(cdSize), 40);
    eocd64.writeBigUInt64LE(BigInt(cdStart), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(offset), 8); // where the ZIP64 end record starts
    loc.writeUInt32LE(1, 16);
    await write(Buffer.concat([eocd64, loc]));
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(needZip64 ? 0xffff : count, 8);
  end.writeUInt16LE(needZip64 ? 0xffff : count, 10);
  end.writeUInt32LE(needZip64 ? 0xffffffff : cdSize, 12);
  end.writeUInt32LE(needZip64 ? 0xffffffff : cdStart, 16);
  await write(end);
  res.end();
}

function zipNameFor(paths) {
  return paths.length === 1 ? `${path.basename(paths[0])}.zip` : `files-${new Date().toISOString().slice(0, 10)}.zip`;
}

async function sendZip(res, plan) {
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': contentDisposition('attachment', plan.name),
    'Cache-Control': 'no-store',
  });
  try {
    await streamZip(res, plan.items);
  } catch (err) {
    if (!(err instanceof ClientGone)) console.error('ZIP failed:', err.message);
    res.destroy(); // a cut-off download is better than a ZIP that looks complete but is not
  }
}

// Step 1: the page asks for a ZIP of some paths. We check them here (so a problem shows as a message, not a broken download)
// and hand back a one-time link.
const zipPlans = new Map(); // token -> { items, name, expires }

async function apiZipPlan(req) {
  const body = await readJson(req);
  const list = Array.isArray(body.paths) ? body.paths : [];
  if (!list.length) throw new HttpError(400, 'Nothing selected');
  const paths = list.map((p) => resolvePath(needPath(p)));
  const { items, bytes, skipped } = await collectZipItems(paths);
  if (!items.length) throw new HttpError(400, 'There are no files to download');
  const token = crypto.randomBytes(16).toString('hex');
  zipPlans.set(token, { items, name: zipNameFor(paths), expires: Date.now() + 2 * 60 * 1000 });
  return { token, files: items.filter((i) => !i.dir).length, folders: items.filter((i) => i.dir).length, bytes, skipped: skipped.length, skippedNames: skipped.slice(0, 20) };
}

async function apiZipGet(req, res, query) {
  const plan = zipPlans.get(String(query.token || ''));
  if (req.method !== 'HEAD') zipPlans.delete(String(query.token || '')); // only looking does not use the link up
  if (!plan || plan.expires < Date.now()) throw new HttpError(410, 'This download link has expired. Please try again.');
  if (req.method === 'HEAD') return res.writeHead(200, { 'Content-Type': 'application/zip' }).end();
  await sendZip(res, plan);
}

// Older style: one POST that streams the ZIP straight back (used by simple clients and the tests)
async function apiZip(req, res) {
  const type = req.headers['content-type'] || '';
  let list;
  if (type.startsWith('application/json')) {
    list = (await readJson(req)).paths;
  } else {
    list = parseJson(new URLSearchParams(await readBody(req)).get('paths') || '[]');
  }
  if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'Nothing selected');
  const paths = list.map((p) => resolvePath(needPath(p)));
  const { items } = await collectZipItems(paths);
  await sendZip(res, { items, name: zipNameFor(paths) });
}

// ---------------------------------------------------------------------------
// API: chunked, resumable upload
//
// Each chunk is POSTed with ?path=<folder>&name=<relative file name>&id=<upload id>
// &offset=<bytes already sent>&total=<file size>. Data goes to ".hopper-<id>.part"
// and is renamed to the real name when the last byte arrives. A name that is
// already taken gets " (1)", unless &mode=replace, which swaps the old file out
// only at that last step (so a failed upload leaves it untouched).
// ---------------------------------------------------------------------------

function uploadTarget(query) {
  const dir = resolvePath(needPath(query.path));
  const final = path.join(dir, ...cleanRelative(query.name));
  resolvePath(path.dirname(final)); // "link/a.txt" must not lead out of the locked folder
  const id = String(query.id || '').replace(/[^\w-]/g, '').slice(0, 40);
  if (id.length < 6) throw new HttpError(400, 'Missing upload id');
  // the partial file's name does not depend on the real name, so very long names still work
  return { dir, final, id, part: partPath(path.dirname(final), id) };
}

// Uploads that were cancelled (so a late chunk cannot bring the file back) and
// unfinished uploads (so abandoned partial files are removed after a while).
const cancelledUploads = new Map(); // id -> time
const openParts = new Map(); // part path -> last activity
const finishedUploads = new Map(); // part path -> { final, name, size, time }: when our last answer got lost, the page asks again
const PART_MAX_IDLE = 6 * 60 * 60 * 1000;

/** After a restart nobody remembers an unfinished upload or copy, so old ones are removed when their folder is listed. */
async function dropOldPart(part) {
  if (openParts.has(part) || busyParts.has(part)) return;
  if (Date.now() - (await fsp.lstat(part)).ctimeMs > PART_MAX_IDLE) await fsp.rm(part, { recursive: true, force: true });
}

setInterval(() => {
  const now = Date.now();
  for (const [id, t] of cancelledUploads) if (now - t > 60 * 60 * 1000) cancelledUploads.delete(id);
  for (const [token, expires] of sessions) if (expires < now) sessions.delete(token);
  for (const [token, plan] of zipPlans) if (plan.expires < now) zipPlans.delete(token);
  for (const [part, done] of finishedUploads) if (now - done.time > PART_MAX_IDLE) finishedUploads.delete(part);
  for (const [part, t] of openParts) {
    if (now - t > PART_MAX_IDLE) {
      openParts.delete(part);
      fsp.rm(part, { force: true }).catch(() => {});
    }
  }
}, 10 * 60 * 1000).unref();

async function apiUpload(req, query) {
  const { dir, final, part, id } = uploadTarget(query);
  if (cancelledUploads.has(id)) throw new HttpError(410, 'Upload was cancelled');
  const offset = Number(query.offset || 0);
  const total = Number(query.total || 0);
  if (!Number.isInteger(offset) || !Number.isInteger(total) || offset < 0 || total < 0) {
    throw new HttpError(400, 'Invalid offset or total');
  }
  const finished = finishedAs(part, final);
  if (finished && offset > 0 && offset === finished.size) return finished;
  finishedUploads.delete(part); // from the start again: a new file
  if (!(await fsp.stat(dir).catch(() => null))) throw new HttpError(404, 'The folder for this upload is not there any more');
  await fsp.mkdir(path.dirname(final), { recursive: true });
  if (offset > 0) {
    const st = await fsp.stat(part).catch(() => null);
    if (!st || st.size !== offset) throw new HttpError(409, 'Upload out of sync', { size: st ? st.size : 0 });
  }
  const replace = query.mode === 'replace';
  const old = replace ? await fsp.stat(final).catch(() => null) : null;
  if (old?.isDirectory()) throw new HttpError(409, 'A folder with this name is already there');
  const out = fs.createWriteStream(part, { flags: offset === 0 ? 'w' : 'r+', start: offset, mode: old ? old.mode & 0o777 : 0o666 });
  let received = 0;
  req.on('data', (c) => (received += c.length));
  openParts.set(part, Date.now());
  await pipeline(req, out);
  if (cancelledUploads.has(id)) {
    await fsp.rm(part, { force: true });
    throw new HttpError(410, 'Upload was cancelled');
  }
  const size = offset + received;
  if (size < total) return { done: false, received: size };
  let target;
  try {
    target = await settle(part, final, { replace, keepMode: true });
  } catch (raw) {
    const err = fsError(raw);
    if (err.status < 500) { // trying again will not help
      openParts.delete(part);
      await fsp.rm(part, { force: true }).catch(() => {});
    }
    throw err;
  }
  openParts.delete(part);
  const name = path.basename(target);
  finishedUploads.set(part, { final, name, size, time: Date.now() });
  return { done: true, name, size };
}

/** The answer for an upload that is already complete, or null. */
function finishedAs(part, final) {
  const f = finishedUploads.get(part);
  return f && f.final === final ? { done: true, name: f.name, size: f.size } : null;
}

async function apiUploadStatus(query) {
  const { part, final } = uploadTarget(query);
  const finished = finishedAs(part, final);
  if (finished) return finished;
  const st = await fsp.stat(part).catch(() => null);
  return { size: st ? st.size : 0 };
}

async function apiUploadCancel(query) {
  const { part, final, id } = uploadTarget(query);
  const finished = finishedAs(part, final);
  if (finished) return { ok: true, done: true, name: finished.name }; // too late: the file is already there
  cancelledUploads.set(id, Date.now());
  openParts.delete(part);
  await fsp.rm(part, { force: true });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};

async function serveStatic(res, pathname) {
  let rel;
  try {
    rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    throw new HttpError(400, 'This address is not valid');
  }
  const abs = path.join(PUBLIC_DIR, rel);
  if (abs !== PUBLIC_DIR && !abs.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Not found');
  let data;
  try {
    data = await fsp.readFile(abs);
  } catch {
    throw new HttpError(404, 'Not found');
  }
  res.writeHead(200, {
    'Content-Type': STATIC_MIME[path.extname(abs)] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self'; frame-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'self'",
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}


// ---------------------------------------------------------------------------
// Password, sessions and blocking
//
// A visitor is recognised by TWO things: their network address (IP) and a
// random "device" cookie. Wrong passwords are counted for both. After
// MAX_WRONG mistakes, BOTH are blocked for 7 days (until the server restarts,
// because the block list lives only in memory). A blocked visitor gets nothing,
// not even with the right password.
// ---------------------------------------------------------------------------

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const PASSWORD_HASH = PASSWORD ? sha(PASSWORD) : null;
const sessions = new Map(); // token -> expires
const wrongCount = new Map(); // "ip:1.2.3.4" or "dev:abc" -> wrong passwords so far
const blockedUntil = new Map(); // same keys -> time the block ends

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function clientIp(req) {
  let ip = req.socket.remoteAddress || 'unknown';
  // The last address is the one our own proxy added; anything before it is written by the visitor and can be made up
  if (TRUST_PROXY && req.headers['x-forwarded-for']) ip = String(req.headers['x-forwarded-for']).split(',').pop().trim();
  return ip.replace(/^::ffff:/, '');
}

const deviceKey = (id) => (id && /^[a-f0-9]{32}$/.test(id) ? `dev:${id}` : null);

function isBlocked(ip, deviceId) {
  const now = Date.now();
  for (const key of [`ip:${ip}`, deviceKey(deviceId)]) {
    if (!key) continue;
    const until = blockedUntil.get(key);
    if (until && until > now) return true;
    if (until) blockedUntil.delete(key);
  }
  return false;
}

function cookieHeader(req, name, value, maxAgeSec) {
  const secure = req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : '';
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

/** Browsers share cookies between all ports of one address, so the port is part of the name: two Hoppers do not sign each other out. */
function sessionCookie(req) {
  const [, port] = /:(\d+)$/.exec(req.headers.host || '') || [];
  return `fm_session_${port || server.address().port}`;
}

/** Another website open in the same browser must not be able to change files here. Programs send neither header. */
function fromOtherSite(req) {
  const site = req.headers['sec-fetch-site'];
  if (site === 'same-origin' || site === 'none') return false;
  if (site === 'cross-site') return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const from = new URL(origin).host;
    const hosts = [req.headers.host, TRUST_PROXY && req.headers['x-forwarded-host']].filter(Boolean);
    return !hosts.some((h) => new URL(`${new URL(origin).protocol}//${h}`).host === from);
  } catch {
    return true; // "null", or not an address at all
  }
}

function isLoggedIn(req) {
  if (!PASSWORD) return true;
  const token = parseCookies(req)[sessionCookie(req)];
  const expires = token && sessions.get(token);
  if (expires && expires > Date.now()) return true;
  if (expires) sessions.delete(token);
  return false;
}

const BLOCKED_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Blocked</title>
<style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f5f6f8;color:#1a1f29}
main{max-width:420px;padding:32px;text-align:center}h1{font-size:22px;margin:0 0 8px}p{color:#667085;margin:0}</style>
<main><h1>Access blocked</h1><p>Too many wrong passwords were entered from this device or network. It stays blocked until the server owner restarts the server.</p></main>`;

function sendBlocked(req, res, pathname) {
  if (pathname.startsWith('/api/')) return sendJson(res, 403, { error: 'Blocked after too many wrong passwords', blocked: true });
  res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(BLOCKED_PAGE);
}

async function apiLogin(req, res, ip, deviceId) {
  const body = await readJson(req);
  if (isBlocked(ip, deviceId)) return sendBlocked(req, res, '/api/login'); // blocked while this guess was on its way
  const supplied = sha(typeof body.password === 'string' ? body.password : '');
  const ok = PASSWORD_HASH && crypto.timingSafeEqual(supplied, PASSWORD_HASH);
  const keys = [`ip:${ip}`];
  let newDevice = null;
  if (!deviceKey(deviceId)) newDevice = crypto.randomBytes(16).toString('hex');
  const devKey = deviceKey(deviceId) || `dev:${newDevice}`;
  keys.push(devKey);
  const cookies = [];
  if (newDevice) cookies.push(cookieHeader(req, 'fm_dev', newDevice, 10 * 365 * 24 * 3600));

  if (ok) {
    for (const k of keys) wrongCount.delete(k);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_MS);
    cookies.push(cookieHeader(req, sessionCookie(req), token, SESSION_MS / 1000));
    res.setHeader('Set-Cookie', cookies);
    return sendJson(res, 200, { ok: true });
  }

  // Count first, wait after: guesses sent at the same time must not slip in before the block
  let worst = 0;
  for (const k of keys) {
    const n = (wrongCount.get(k) || 0) + 1;
    wrongCount.set(k, n);
    worst = Math.max(worst, n);
  }
  const blocked = worst >= MAX_WRONG;
  if (blocked) for (const k of keys) blockedUntil.set(k, Date.now() + BLOCK_MS);
  await new Promise((r) => setTimeout(r, 400)); // slows guessing down
  res.setHeader('Set-Cookie', cookies);
  if (blocked) {
    console.log(`Blocked ${ip} after ${MAX_WRONG} wrong passwords (until the server restarts, or 7 days)`);
    return sendJson(res, 403, { error: 'Too many wrong passwords. This device is now blocked.', blocked: true });
  }
  return sendJson(res, 401, { error: `Wrong password. ${MAX_WRONG - worst} ${MAX_WRONG - worst === 1 ? 'try' : 'tries'} left.`, left: MAX_WRONG - worst });
}

const PUBLIC_ASSETS = new Set(['/login.js', '/style.css', '/theme.js', '/favicon.svg']);

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/**
 * An answer that waits behind another one on the same connection is not told when the visitor leaves.
 * It would wait for ever, with its file open, so tell it.
 */
function tellWhenGone({ socket }, res) {
  const gone = () => {
    if (res.socket || res.writableFinished) return; // Node tells this one itself
    res.destroy();
    res.emit('close');
  };
  socket.once('close', gone);
  res.once('close', () => socket.off('close', gone));
}

const server = http.createServer(async (req, res) => {
  tellWhenGone(req, res);
  try {
    const url = new URL(req.url.startsWith('/') ? `http://localhost${req.url}` : req.url);
    const query = Object.fromEntries(url.searchParams);
    const method = req.method === 'HEAD' ? 'GET' : req.method; // Node leaves the body out of the answer to HEAD
    const route = `${method} ${url.pathname}`;
    if (method === 'POST' && fromOtherSite(req)) {
      throw new HttpError(403, 'Refused: this request comes from another website. Behind a proxy, let it pass on the Host header.');
    }

    if (PASSWORD) {
      const ip = clientIp(req);
      const deviceId = parseCookies(req).fm_dev;
      if (isBlocked(ip, deviceId)) return sendBlocked(req, res, url.pathname);
      if (route === 'POST /api/login') return await apiLogin(req, res, ip, deviceId);
      if (route === 'POST /api/logout') {
        sessions.delete(parseCookies(req)[sessionCookie(req)]);
        res.setHeader('Set-Cookie', cookieHeader(req, sessionCookie(req), '', 0));
        return sendJson(res, 200, { ok: true });
      }
      if (!isLoggedIn(req)) {
        if (method === 'GET' && url.pathname === '/') return await serveStatic(res, '/login.html');
        if (method === 'GET' && PUBLIC_ASSETS.has(url.pathname)) return await serveStatic(res, url.pathname);
        throw new HttpError(401, 'Password required');
      }
    }

    switch (route) {
      case 'GET /api/info': return sendJson(res, 200, await apiInfo());
      case 'GET /api/list': return sendJson(res, 200, await apiList(query));
      case 'POST /api/mkdir': return sendJson(res, 200, await apiMkdir(req));
      case 'POST /api/rename': return sendJson(res, 200, await apiRename(req));
      case 'POST /api/delete': return sendJson(res, 200, await apiDelete(req));
      case 'POST /api/paste': return sendJson(res, 200, await apiPaste(req));
      case 'GET /api/download': return await apiDownload(req, res, query);
      case 'POST /api/zip': return await apiZip(req, res);
      case 'POST /api/zip-plan': return sendJson(res, 200, await apiZipPlan(req));
      case 'GET /api/zip': return await apiZipGet(req, res, query);
      case 'POST /api/upload': return sendJson(res, 200, await apiUpload(req, query));
      case 'GET /api/upload-status': return sendJson(res, 200, await apiUploadStatus(query));
      case 'POST /api/upload-cancel': return sendJson(res, 200, await apiUploadCancel(query));
      default:
    }
    if (url.pathname.startsWith('/api/')) throw new HttpError(404, 'Unknown API');
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    await serveStatic(res, url.pathname);
  } catch (raw) {
    const err = fsError(raw);
    if (!res.socket || res.socket.destroyed) return res.destroy(); // the visitor cancelled or lost the connection: nobody to answer, nothing to log
    if (!(err instanceof HttpError)) console.error(err);
    if (res.headersSent) return res.destroy();
    const status = err instanceof HttpError ? err.status : 500;
    sendJson(res, status, { error: err instanceof HttpError ? err.message : 'Server error', ...(err.extra || {}) });
  }
});

server.on('connection', (socket) => socket.setMaxListeners(0)); // one listener for every waiting answer, see tellWhenGone()
server.requestTimeout = 0; // a big upload chunk on a slow link may take longer than the 5 min default
server.headersTimeout = 60_000;

function start(port = Number(flags.port ?? (process.env.PORT || 3999)), host = flags.host || process.env.HOST || '0.0.0.0') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      console.log(`Server running at http://localhost:${server.address().port}/`);
      console.log(PASSWORD
        ? `Password protection is ON (${MAX_WRONG} wrong tries blocks a visitor for 7 days, or until you restart).`
        : 'WARNING: no password set. Anyone who can reach this port can read, change and delete files. Set one with FM_PASSWORD=... or --password=...');
      resolve(server);
    });
  });
}

if (require.main === module) {
  if (ROOT && !fs.statSync(ROOT, { throwIfNoEntry: false })?.isDirectory()) quit(`the folder to lock to does not exist: ${ROOT}`);
  const wanted = flags.port ?? (process.env.PORT || '3999');
  if (!/^\d+$/.test(wanted) || Number(wanted) > 65535) quit(`"${wanted}" is not a port. Use a number from 1 to 65535.`);
  start().catch((err) => quit({
    EADDRINUSE: `port ${wanted} is already in use. Stop the other program, or choose another port with --port.`,
    EACCES: `not allowed to use port ${wanted}. Choose one above 1023.`,
    ENOTFOUND: `cannot listen on "${err.hostname}": no such address.`,
    EADDRNOTAVAIL: `cannot listen on "${err.address}": this machine does not have that address.`,
  }[err.code] || `cannot start: ${err.message}`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
}

module.exports = { server, start };
