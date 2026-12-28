'use strict';
// API tests. Run against a fresh local server, or against a running one:
//   BASE_URL=http://192.168.1.108:3999 node --test tests/api.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readZip } = require('./zip');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

let base = process.env.BASE_URL;
let child;
let root; // folder the local server is locked to (local mode only)
let sandbox; // folder all tests work in
const remote = Boolean(process.env.BASE_URL);

const json = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const list = async (p) => (await fetch(`${base}/api/list?path=${encodeURIComponent(p)}`)).json();
const names = async (p) => (await list(p)).entries.map((e) => e.name).sort();
const upload = (p, name, id, offset, total, body, mode) =>
  fetch(`${base}/api/upload?${new URLSearchParams({ path: p, name, id, offset, total, ...(mode && { mode }) })}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body });

before(async () => {
  if (!remote) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-api-'));
    child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: '0', FM_ROOT: root } });
    base = await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { const m = /(http:\/\/localhost:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
      child.on('exit', (c) => reject(new Error(`server exited ${c}`)));
      setTimeout(() => reject(new Error('server did not start')), 5000);
    });
  }
  const info = await (await fetch(`${base}/api/info`)).json();
  const res = await json('/api/mkdir', { path: info.home, name: `fm-api-${Date.now()}` });
  assert.equal(res.status, 200);
  sandbox = (await res.json()).path;
});

after(async () => {
  if (sandbox) await json('/api/delete', { paths: [sandbox] });
  if (child) child.kill();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test('serves the page and its assets', async () => {
  for (const [url, type] of [['/', 'text/html'], ['/style.css', 'text/css'], ['/app.js', 'text/javascript']]) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, url);
    assert.match(res.headers.get('content-type'), new RegExp(type));
  }
  assert.equal((await fetch(`${base}/nope.js`)).status, 404);
  assert.equal((await fetch(`${base}/..%2f..%2fserver.js`)).status, 404);
});

test('info describes the machine', async () => {
  const info = await (await fetch(`${base}/api/info`)).json();
  assert.ok(info.hostname && info.home && info.sep && info.places.length);
});

test('mkdir, list, rename, delete', async () => {
  assert.equal((await json('/api/mkdir', { path: sandbox, name: 'alpha' })).status, 200);
  assert.equal((await json('/api/mkdir', { path: sandbox, name: 'alpha' })).status, 409, 'duplicate folder');
  assert.equal((await json('/api/mkdir', { path: sandbox, name: '../evil' })).status, 400, 'bad name');
  assert.deepEqual(await names(sandbox), ['alpha']);

  const alpha = path.join(sandbox, 'alpha');
  assert.equal((await json('/api/rename', { path: alpha, newName: 'beta' })).status, 200);
  assert.deepEqual(await names(sandbox), ['beta']);
  await json('/api/mkdir', { path: sandbox, name: 'gamma' });
  assert.equal((await json('/api/rename', { path: path.join(sandbox, 'beta'), newName: 'gamma' })).status, 409, 'rename onto existing');

  const del = await json('/api/delete', { paths: [path.join(sandbox, 'beta'), path.join(sandbox, 'gamma')] });
  assert.equal((await del.json()).deleted, 2);
  assert.deepEqual(await names(sandbox), []);
  assert.equal((await list(path.join(sandbox, 'missing'))).error, 'Not found');
});

test('relative or odd paths are refused instead of guessed', async () => {
  assert.equal((await fetch(`${base}/api/list?path=null`)).status, 400);
  assert.equal((await fetch(`${base}/api/list?path=${encodeURIComponent('/bad\0path')}`)).status, 400);
});

test('JSON endpoints refuse other content types', async () => {
  const res = await fetch(`${base}/api/mkdir`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(res.status, 415);
});

test('single-request upload, then a clash is renamed, never overwritten', async () => {
  const dir = path.join(sandbox, 'up1');
  await json('/api/mkdir', { path: sandbox, name: 'up1' });
  const a = await (await upload(dir, 'hello.txt', 'idsingle1', 0, 5, 'hello')).json();
  assert.deepEqual([a.done, a.name], [true, 'hello.txt']);
  const b = await (await upload(dir, 'hello.txt', 'idsingle2', 0, 5, 'world')).json();
  assert.equal(b.name, 'hello (1).txt');
  const dl = await fetch(`${base}/api/download?path=${encodeURIComponent(path.join(dir, 'hello.txt'))}`);
  assert.equal(await dl.text(), 'hello');
  assert.deepEqual(await names(dir), ['hello (1).txt', 'hello.txt']);
});

test('mode=replace swaps the old file out, only once the upload is complete', async () => {
  const dir = path.join(sandbox, 'rep');
  await json('/api/mkdir', { path: sandbox, name: 'rep' });
  await upload(dir, 'a.txt', 'idrep0001', 0, 3, 'old');
  const rep = (id, offset, total, body) => upload(dir, 'a.txt', id, offset, total, body, 'replace');
  assert.equal((await (await rep('idrep0002', 0, 6, 'new')).json()).done, false);
  const read = async () => (await fetch(`${base}/api/download?path=${encodeURIComponent(path.join(dir, 'a.txt'))}`)).text();
  assert.equal(await read(), 'old', 'half-way through, the old file is still there');
  const done = await (await rep('idrep0002', 3, 6, 'NEW')).json();
  assert.deepEqual([done.done, done.name], [true, 'a.txt']);
  assert.equal(await read(), 'newNEW');
  assert.deepEqual(await names(dir), ['a.txt']);
  await json('/api/mkdir', { path: dir, name: 'folder' });
  const clash = await upload(dir, 'folder', 'idrep0003', 0, 1, 'x', 'replace');
  assert.equal(clash.status, 409, 'a file never replaces a folder');
  assert.deepEqual(await names(dir), ['a.txt', 'folder']);
});

test('chunked upload keeps every byte, even for an empty file', async () => {
  const dir = path.join(sandbox, 'up2');
  await json('/api/mkdir', { path: sandbox, name: 'up2' });
  const data = Buffer.alloc(250_000);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7) % 251;
  let offset = 0;
  let last;
  while (offset < data.length) {
    const chunk = data.subarray(offset, offset + 64_000);
    last = await (await upload(dir, 'big.bin', 'idchunk01', offset, data.length, chunk)).json();
    offset += chunk.length;
  }
  assert.equal(last.done, true);
  const dl = Buffer.from(await (await fetch(`${base}/api/download?path=${encodeURIComponent(path.join(dir, 'big.bin'))}`)).arrayBuffer());
  assert.ok(dl.equals(data), 'downloaded bytes equal uploaded bytes');

  const empty = await (await upload(dir, 'empty.txt', 'idempty01', 0, 0, '')).json();
  assert.equal(empty.done, true);
  assert.equal((await list(dir)).entries.find((e) => e.name === 'empty.txt').size, 0);
});

test('upload resumes after a break and refuses out-of-order chunks', async () => {
  const dir = path.join(sandbox, 'up3');
  await json('/api/mkdir', { path: sandbox, name: 'up3' });
  const data = Buffer.from('0123456789'.repeat(100));
  await upload(dir, 'r.txt', 'idresume1', 0, data.length, data.subarray(0, 400));
  const status = await (await fetch(`${base}/api/upload-status?${new URLSearchParams({ path: dir, name: 'r.txt', id: 'idresume1' })}`)).json();
  assert.equal(status.size, 400);
  const wrong = await upload(dir, 'r.txt', 'idresume1', 100, data.length, data.subarray(100, 200));
  assert.equal(wrong.status, 409);
  assert.equal((await wrong.json()).size, 400, 'tells the client where to continue');
  const fin = await (await upload(dir, 'r.txt', 'idresume1', 400, data.length, data.subarray(400))).json();
  assert.equal(fin.done, true);
  assert.equal(await (await fetch(`${base}/api/download?path=${encodeURIComponent(path.join(dir, 'r.txt'))}`)).text(), data.toString());
  assert.deepEqual(await names(dir), ['r.txt'], 'no .part left behind');
});

test('cancel removes the partial file; unfinished parts stay hidden', async () => {
  const dir = path.join(sandbox, 'up4');
  await json('/api/mkdir', { path: sandbox, name: 'up4' });
  await upload(dir, 'c.bin', 'idcancel1', 0, 1000, Buffer.alloc(100));
  assert.deepEqual(await names(dir), [], 'part file is hidden from listings');
  const res = await fetch(`${base}/api/upload-cancel?${new URLSearchParams({ path: dir, name: 'c.bin', id: 'idcancel1' })}`, { method: 'POST' });
  assert.equal(res.status, 200);
  if (!remote) assert.deepEqual(fs.readdirSync(dir), []); // (files are only visible from here when the server is local)
});

test('a chunk that arrives after cancel is refused and leaves no file', async () => {
  const dir = path.join(sandbox, 'up4b');
  await json('/api/mkdir', { path: sandbox, name: 'up4b' });
  await fetch(`${base}/api/upload-cancel?${new URLSearchParams({ path: dir, name: 'late.bin', id: 'idlate001' })}`, { method: 'POST' });
  const late = await upload(dir, 'late.bin', 'idlate001', 0, 1000, Buffer.alloc(100));
  assert.equal(late.status, 410);
  if (!remote) assert.deepEqual(fs.readdirSync(dir), []);
});

test('folder uploads keep their structure; ".." cannot escape', async () => {
  const dir = path.join(sandbox, 'up5');
  await json('/api/mkdir', { path: sandbox, name: 'up5' });
  const ok = await upload(dir, 'photos/2024/a.txt', 'idnested1', 0, 1, 'a');
  assert.equal(ok.status, 200);
  assert.deepEqual(await names(path.join(dir, 'photos', '2024')), ['a.txt']);
  const bad = await upload(dir, '../escape.txt', 'idnested2', 0, 1, 'x');
  assert.equal(bad.status, 400);
  assert.ok(!fs.existsSync(path.join(sandbox, 'escape.txt')));
});

test('download supports ranges, inline previews and unicode names', async () => {
  const dir = path.join(sandbox, 'dl');
  await json('/api/mkdir', { path: sandbox, name: 'dl' });
  await upload(dir, 'ünï cödé.png', 'iddl00001', 0, 10, '0123456789');
  const file = path.join(dir, 'ünï cödé.png');
  const url = `${base}/api/download?path=${encodeURIComponent(file)}`;

  const part = await fetch(url, { headers: { Range: 'bytes=2-5' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), '2345');
  assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal((await fetch(url, { headers: { Range: 'bytes=99-' } })).status, 416);

  const whole = await fetch(url);
  assert.match(whole.headers.get('content-disposition'), /^attachment; filename="[^"]*"; filename\*=UTF-8''%C3%BC/);
  const inline = await fetch(`${url}&inline=1`);
  assert.equal(inline.headers.get('content-type'), 'image/png');
  assert.match(inline.headers.get('content-disposition'), /^inline/);
  assert.equal((await fetch(`${base}/api/download?path=${encodeURIComponent(dir)}`)).status, 400, 'folder is not a file');
});

test('very long file names upload fine', async () => {
  const dir = path.join(sandbox, 'long');
  await json('/api/mkdir', { path: sandbox, name: 'long' });
  const name = 'x'.repeat(250) + '.txt';
  const res = await upload(dir, name, 'idlong001', 0, 3, 'abc');
  assert.equal(res.status, 200);
  assert.deepEqual(await names(dir), [name]);
});

test('code and text files open inline; unknown files are checked by content', async () => {
  const dir = path.join(sandbox, 'inl');
  await json('/api/mkdir', { path: sandbox, name: 'inl' });
  const files = { 'app.js': 'const a = 1;\n', 'Dockerfile': 'FROM node\n', 'notes.xyz': 'plain words', 'page.html': '<script>alert(1)</script>' };
  let n = 0;
  for (const [name, body] of Object.entries(files)) await upload(dir, name, `idinl000${n++}`, 0, body.length, body);
  await upload(dir, 'blob.xyz', 'idinl0009', 0, 4, Buffer.from([1, 0, 2, 255]));
  const entries = Object.fromEntries((await list(dir)).entries.map((e) => [e.name, e.preview]));
  assert.deepEqual(entries, { 'app.js': 'text', Dockerfile: 'text', 'notes.xyz': 'maybe', 'page.html': 'text', 'blob.xyz': 'maybe' });
  for (const name of ['app.js', 'Dockerfile', 'notes.xyz', 'page.html']) {
    const res = await fetch(`${base}/api/download?${new URLSearchParams({ path: path.join(dir, name), inline: 1 })}`);
    assert.match(res.headers.get('content-type'), /^text\/plain/, name);
    assert.match(res.headers.get('content-disposition'), /^inline/, name);
  }
  const bin = await fetch(`${base}/api/download?${new URLSearchParams({ path: path.join(dir, 'blob.xyz'), inline: 1 })}`);
  assert.equal(bin.headers.get('content-type'), 'application/octet-stream');
  assert.match(bin.headers.get('content-disposition'), /^attachment/);
  const plain = await fetch(`${base}/api/download?path=${encodeURIComponent(path.join(dir, 'app.js'))}`);
  assert.match(plain.headers.get('content-disposition'), /^attachment/, 'without inline it still downloads');
});

test('ZIP contains files and folders, with correct bytes', async () => {
  const dir = path.join(sandbox, 'zip');
  await json('/api/mkdir', { path: sandbox, name: 'zip' });
  const big = Buffer.from('compress me please. '.repeat(20_000));
  await upload(dir, 'one.txt', 'idzip0001', 0, 3, 'one');
  await upload(dir, 'big.txt', 'idzip0002', 0, big.length, big);
  await upload(dir, 'sub/deep/two.txt', 'idzip0003', 0, 3, 'two');
  await json('/api/mkdir', { path: dir, name: 'empty-folder' });

  const res = await fetch(`${base}/api/zip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ paths: JSON.stringify([path.join(dir, 'one.txt'), path.join(dir, 'big.txt'), path.join(dir, 'sub'), path.join(dir, 'empty-folder')]) }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  const zip = readZip(Buffer.from(await res.arrayBuffer()));
  assert.deepEqual(Object.keys(zip).sort(), ['big.txt', 'empty-folder/', 'one.txt', 'sub/', 'sub/deep/', 'sub/deep/two.txt']);
  assert.equal(zip['one.txt'].toString(), 'one');
  assert.ok(zip['big.txt'].equals(big));
  assert.equal(zip['sub/deep/two.txt'].toString(), 'two');
  assert.equal((await fetch(`${base}/api/zip`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"paths":[]}' })).status, 400);
});

test('ZIP64: big files, big offsets and many entries use the right headers', { skip: remote && 'needs a local server with FM_TEST_ZIP64' }, async () => {
  const r2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-z64-'));
  const proc = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: '0', FM_ROOT: r2, FM_TEST_ZIP64: '1' } });
  try {
    const url = await new Promise((resolve, reject) => {
      proc.stdout.on('data', (d) => { const m = /(http:\/\/localhost:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
      proc.on('exit', (c) => reject(new Error(`server exited ${c}`)));
    });
    // test limits: a file >= 1000 bytes is "big", offsets >= 3000 are "big", 5 entries are "many"
    const big = Buffer.alloc(2500);
    for (let i = 0; i < big.length; i++) big[i] = (i * 13) % 251;
    fs.mkdirSync(path.join(r2, 'z'));
    fs.writeFileSync(path.join(r2, 'z', 'big.bin'), big);
    fs.writeFileSync(path.join(r2, 'z', 'ünï.txt'), 'unicode name');
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(r2, 'z', `small${i}.txt`), `small ${i}`);
    fs.writeFileSync(path.join(r2, 'z', 'later.bin'), crypto.randomBytes(2000)); // starts after offset 3000? stored below
    const res = await fetch(`${url}/api/zip`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: [path.join(r2, 'z')] }) });
    const buf = Buffer.from(await res.arrayBuffer());
    const zip = readZip(buf);
    assert.equal(zip.__info.zip64, true, 'ZIP64 records are present');
    assert.ok(zip.__info.unicodeExtra >= 1, 'the non-ASCII name carries the Unicode path field');
    assert.ok(zip['z/big.bin'].equals(big));
    assert.equal(zip['z/ünï.txt'].toString(), 'unicode name');
    for (let i = 0; i < 6; i++) assert.equal(zip[`z/small${i}.txt`].toString(), `small ${i}`);
    assert.equal(Object.keys(zip).length, 10);
    // an independent reader must agree
    const tmp = path.join(r2, 'out.zip');
    fs.writeFileSync(tmp, buf);
    const py = require('node:child_process').spawnSync('python3', ['-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);print(z.testzip() or "ok", len(z.namelist()))', tmp]);
    assert.match(String(py.stdout), /^ok 10/, String(py.stderr));
  } finally {
    proc.kill();
    fs.rmSync(r2, { recursive: true, force: true });
  }
});

test('two-step ZIP download: errors come back as messages, the link works once', async () => {
  const dir = path.join(sandbox, 'plan');
  await json('/api/mkdir', { path: sandbox, name: 'plan' });
  await upload(dir, 'a.txt', 'idplan001', 0, 1, 'a');
  await json('/api/mkdir', { path: dir, name: 'sub' });
  await upload(path.join(dir, 'sub'), 'b.txt', 'idplan002', 0, 1, 'b');
  const plan = await (await json('/api/zip-plan', { paths: [dir] })).json();
  assert.deepEqual([plan.files, plan.folders, plan.bytes], [2, 2, 2]);
  const got = await fetch(`${base}/api/zip?token=${plan.token}`);
  assert.equal(got.status, 200);
  assert.match(got.headers.get('content-disposition'), /plan\.zip/);
  assert.deepEqual(Object.keys(readZip(Buffer.from(await got.arrayBuffer()))).sort(), ['plan/', 'plan/a.txt', 'plan/sub/', 'plan/sub/b.txt']);
  assert.equal((await fetch(`${base}/api/zip?token=${plan.token}`)).status, 410, 'one use only');
  assert.equal((await json('/api/zip-plan', { paths: [path.join(sandbox, 'nope')] })).status, 404);
  assert.equal((await json('/api/zip-plan', { paths: [] })).status, 400);
});

test('ZIP follows symlinks to folders but never loops, and skips broken links', { skip: remote && 'needs a local server' }, async () => {
  const dir = path.join(sandbox, 'links');
  fs.mkdirSync(path.join(dir, 'real'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'real', 'in.txt'), 'inside');
  fs.mkdirSync(path.join(dir, 'other'));
  fs.writeFileSync(path.join(dir, 'other', 'o.txt'), 'other');
  fs.symlinkSync(path.join(dir, 'other'), path.join(dir, 'real', 'shortcut')); // a link to another folder: included
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'real', 'loop')); // a link back to its own folder: skipped
  fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'real', 'broken')); // points at nothing: skipped
  const res = await fetch(`${base}/api/zip`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: [path.join(dir, 'real')] }) });
  assert.equal(res.status, 200);
  const zip = readZip(Buffer.from(await res.arrayBuffer()));
  assert.deepEqual(Object.keys(zip).sort(), ['real/', 'real/in.txt', 'real/shortcut/', 'real/shortcut/o.txt']);
});

test('creating nested folders in one go (empty folders in a folder upload)', async () => {
  const res = await json('/api/mkdir', { path: sandbox, name: 'x/y/z', parents: true });
  assert.equal(res.status, 200);
  assert.equal((await json('/api/mkdir', { path: sandbox, name: 'x/y/z', parents: true })).status, 200, 'already there is fine');
  assert.equal((await json('/api/mkdir', { path: sandbox, name: '../escape', parents: true })).status, 400);
  assert.deepEqual(await names(path.join(sandbox, 'x', 'y')), ['z']);
});

test('refuses to delete the root or home folder', async () => {
  const info = await (await fetch(`${base}/api/info`)).json();
  assert.equal((await json('/api/delete', { paths: [info.home] })).status, 403);
  assert.equal((await json('/api/delete', { paths: [info.sep] })).status, 403);
});

test('FM_ROOT keeps everything inside the chosen folder', { skip: remote && 'needs a local server' }, async () => {
  assert.equal((await fetch(`${base}/api/list?path=${encodeURIComponent(os.tmpdir())}`)).status, 403);
  assert.equal((await fetch(`${base}/api/list?path=${encodeURIComponent(root + '/../')}`)).status, 403);
  fs.symlinkSync(os.tmpdir(), path.join(root, 'link-out'));
  assert.equal((await fetch(`${base}/api/list?path=${encodeURIComponent(path.join(root, 'link-out'))}`)).status, 403, 'symlink out of the root');
  assert.equal((await fetch(`${base}/api/list?path=${encodeURIComponent(root)}`)).status, 200);
});

test('paste copies and moves files and folders, and never overwrites unless asked', async () => {
  const dir = path.join(sandbox, 'paste');
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  await json('/api/mkdir', { path: sandbox, name: 'paste/a/sub', parents: true });
  await json('/api/mkdir', { path: dir, name: 'b' });
  await upload(a, 'one.txt', 'idpaste01', 0, 3, 'one');
  await upload(path.join(a, 'sub'), 'deep.txt', 'idpaste02', 0, 4, 'deep');
  const paste = async (op, dest, items) => (await json('/api/paste', { op, dest, items })).json();
  const read = async (p) => (await fetch(`${base}/api/download?path=${encodeURIComponent(p)}`)).text();

  assert.deepEqual((await paste('copy', b, [{ path: path.join(a, 'one.txt') }, { path: path.join(a, 'sub') }])).names, ['one.txt', 'sub']);
  assert.equal(await read(path.join(b, 'sub', 'deep.txt')), 'deep');
  assert.deepEqual(await names(a), ['one.txt', 'sub'], 'copy leaves the originals');
  assert.deepEqual((await paste('copy', b, [{ path: path.join(a, 'one.txt') }])).names, ['one (1).txt'], 'a clash gets (1)');
  assert.deepEqual((await paste('copy', a, [{ path: path.join(a, 'one.txt') }])).names, ['one (1).txt'], 'copy into its own folder duplicates');

  await upload(a, 'two.txt', 'idpaste03', 0, 3, 'two');
  await upload(b, 'two.txt', 'idpaste04', 0, 3, 'old');
  assert.deepEqual((await paste('copy', b, [{ path: path.join(a, 'two.txt'), mode: 'replace' }])).names, ['two.txt']);
  assert.equal(await read(path.join(b, 'two.txt')), 'two', 'replace overwrites a file');

  // a folder with mode "replace" is merged: new files go in, same names are replaced, the rest stays
  await upload(path.join(a, 'sub'), 'deep.txt', 'idpaste05', 0, 4, 'DEEP', 'replace');
  await upload(path.join(a, 'sub'), 'new.txt', 'idpaste06', 0, 3, 'new');
  await upload(path.join(b, 'sub'), 'keep.txt', 'idpaste07', 0, 4, 'keep');
  assert.deepEqual((await paste('move', b, [{ path: path.join(a, 'sub'), mode: 'replace' }])).names, ['sub']);
  assert.deepEqual(await names(path.join(b, 'sub')), ['deep.txt', 'keep.txt', 'new.txt']);
  assert.equal(await read(path.join(b, 'sub', 'deep.txt')), 'DEEP');
  assert.ok(!(await names(a)).includes('sub'), 'move removes the source');

  assert.deepEqual((await paste('move', b, [{ path: path.join(a, 'one.txt') }])).names, ['one (2).txt'], 'a moved clash gets a free name');
  assert.ok(!(await names(a)).includes('one.txt'));
  assert.equal(await read(path.join(b, 'one (2).txt')), 'one');
  assert.deepEqual((await paste('move', b, [{ path: path.join(b, 'two.txt') }])).names, ['two.txt'], 'moving into its own folder changes nothing');
  assert.deepEqual(await names(b), ['one (1).txt', 'one (2).txt', 'one.txt', 'sub', 'two.txt']);
});

test('paste refuses impossible or unsafe requests', async () => {
  const dir = path.join(sandbox, 'paste2');
  await json('/api/mkdir', { path: sandbox, name: 'paste2/inner', parents: true });
  await upload(sandbox, 'paste2-file.txt', 'idpaste10', 0, 1, 'x');
  await json('/api/mkdir', { path: sandbox, name: 'paste2-dest/paste2-file.txt', parents: true });
  const info = await (await fetch(`${base}/api/info`)).json();
  const paste = (op, dest, items) => json('/api/paste', { op, dest, items });
  assert.equal((await paste('move', path.join(dir, 'inner'), [{ path: dir }])).status, 400, 'into itself');
  assert.equal((await paste('copy', dir, [{ path: dir }])).status, 400, 'into itself');
  assert.equal((await paste('copy', path.join(sandbox, 'paste2-dest'), [{ path: path.join(sandbox, 'paste2-file.txt'), mode: 'replace' }])).status, 409, 'a file cannot replace a folder');
  assert.equal((await paste('move', dir, [{ path: info.home }])).status, 403, 'home cannot be moved');
  assert.equal((await paste('copy', dir, [{ path: info.sep }])).status, 403, 'the disk cannot be copied');
  assert.equal((await paste('rename', dir, [{ path: dir }])).status, 400);
  assert.equal((await paste('copy', dir, [])).status, 400);
  assert.equal((await paste('copy', path.join(sandbox, 'paste2-file.txt'), [{ path: dir }])).status, 400, 'destination must be a folder');
  if (!remote) {
    assert.equal((await paste('copy', os.tmpdir(), [{ path: dir }])).status, 403, 'outside FM_ROOT');
    assert.equal((await paste('copy', dir, [{ path: os.tmpdir() }])).status, 403, 'outside FM_ROOT');
  }
  // merging where a file meets a folder deeper inside gives a clear message, not a server error
  await json('/api/mkdir', { path: sandbox, name: 'm1/x/inside', parents: true });
  await json('/api/mkdir', { path: sandbox, name: 'm2', parents: true });
  await upload(path.join(sandbox, 'm2'), 'inside', 'idpaste11', 0, 1, 'f');
  await json('/api/mkdir', { path: sandbox, name: 'm3/x', parents: true });
  await upload(path.join(sandbox, 'm3', 'x'), 'inside', 'idpaste12', 0, 1, 'f');
  assert.equal((await paste('copy', path.join(sandbox, 'm3'), [{ path: path.join(sandbox, 'm1', 'x'), mode: 'replace' }])).status, 409);
  // folder replacing the folder it sits in would delete itself
  await json('/api/mkdir', { path: sandbox, name: 'loop/loop', parents: true });
  assert.equal((await paste('move', sandbox, [{ path: path.join(sandbox, 'loop', 'loop'), mode: 'replace' }])).status, 400);
  assert.deepEqual(await names(path.join(sandbox, 'loop')), ['loop']);
});

// ---------------------------------------------------------------------------
// Faults found in the December 2026 check. These need a server on this machine.
// ---------------------------------------------------------------------------

const local = { skip: remote && 'needs a local server' };
const notRoot = { skip: (remote && 'needs a local server') || (process.getuid?.() === 0 && 'root may read everything') || (process.platform === 'win32' && 'no Unix permissions') };
const linux = process.platform === 'linux';

/** Starts one more server; resolves when it runs or stops. `code` is set when it stopped. */
async function startServer({ env = {}, args = [], node = [] } = {}) {
  const e = { ...process.env, PORT: '0', HOST: '127.0.0.1', ...env };
  for (const k of ['FM_ROOT', 'FM_PASSWORD', 'FM_TRUST_PROXY']) if (!(k in env)) delete e[k];
  const proc = spawn(process.execPath, [...node, 'server.js', ...args], { cwd: path.join(__dirname, '..'), env: e });
  const s = { proc, log: '', stop: () => { proc.kill(); } };
  await new Promise((resolve) => {
    const see = (d) => { s.log += d; const m = /http:\/\/localhost:(\d+)/.exec(s.log); if (m) { s.url = `http://127.0.0.1:${m[1]}`; resolve(); } };
    proc.stdout.on('data', see);
    proc.stderr.on('data', see);
    proc.on('close', (code) => { s.code = code; resolve(); });
  });
  s.post = (url, body, headers) => fetch(s.url + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return s;
}
const tempDir = (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fm-more-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const folder = async (name) => { await json('/api/mkdir', { path: sandbox, name }); return path.join(sandbox, name); };
const status = async (p, name, id) => (await fetch(`${base}/api/upload-status?${new URLSearchParams({ path: p, name, id })}`)).json();
const zipOf = async (paths) => {
  const plan = await (await json('/api/zip-plan', { paths })).json();
  const buf = Buffer.from(await (await fetch(`${base}/api/zip?token=${plan.token}`)).arrayBuffer());
  return { plan, buf, zip: readZip(buf) };
};

test('a name that is too long is refused before anything is sent, and leaves nothing behind', local, async () => {
  const dir = await folder('toolong');
  for (const name of [`${'a'.repeat(256)}`, `${'字'.repeat(90)}.txt`, `${'😀'.repeat(70)}.txt`]) {
    const tooLong = (linux ? Buffer.byteLength(name) : name.length) > 255;
    const up = await upload(dir, name, `idtoolong${name.length}`, 0, 1, 'x');
    assert.equal(up.status, tooLong ? 400 : 200, name.slice(0, 5));
    if (tooLong) assert.equal((await up.json()).error, 'Name is too long');
    if (tooLong) assert.equal((await json('/api/mkdir', { path: dir, name })).status, 400);
  }
  assert.ok(!fs.readdirSync(dir).some((n) => n.endsWith('.part')));
});

test('"Keep both" for a name of the greatest length shortens it instead of failing', local, async () => {
  const dir = await folder('longkeep');
  const name = `${'😀'.repeat(linux ? 62 : 125)}${'x'.repeat(linux ? 3 : 1)}.txt`;
  assert.equal((await upload(dir, name, 'idlongk01', 0, 3, 'old')).status, 200);
  const res = await (await upload(dir, name, 'idlongk02', 0, 3, 'new')).json();
  assert.match(res.name, / \(1\)\.txt$/);
  assert.ok(!res.name.includes('\ufffd'));
  assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(dir, res.name), 'utf8'), 'new');
});

test('files with one name that arrive together are all kept', local, async () => {
  const dir = await folder('together');
  for (let k = 0; k < 10; k++) {
    const all = await Promise.all([0, 1, 2, 3].map(async (i) => (await upload(dir, `f${k}.txt`, `idrace${k}x${i}`, 0, 1, String(i))).json()));
    assert.equal(new Set(all.map((r) => r.name)).size, 4);
  }
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 40);
  const move = ['m1', 'm2', 'm3'];
  for (const m of move) { fs.mkdirSync(path.join(dir, m)); fs.writeFileSync(path.join(dir, m, 'q'), m); }
  const dest = await folder('together-to');
  await Promise.all(move.map((m) => json('/api/paste', { op: 'move', dest, items: [{ path: path.join(dir, m, 'q') }] })));
  assert.deepEqual(fs.readdirSync(dest).map((f) => fs.readFileSync(path.join(dest, f), 'utf8')).sort(), move);
  for (const m of move) fs.writeFileSync(path.join(dir, m, m), m);
  const ren = await Promise.all(move.map((m) => json('/api/rename', { path: path.join(dir, m), newName: 'same' })));
  assert.deepEqual(ren.map((r) => r.status).sort(), [200, 409, 409]);
});

test('Replace by copy or move: when it fails, the old file is still there', notRoot, async () => {
  const dir = await folder('keepold');
  for (const d of ['src/in', 'dst/in']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  for (const f of ['a.txt', 'in/b.txt']) {
    fs.writeFileSync(path.join(dir, 'src', f), 'new');
    fs.writeFileSync(path.join(dir, 'dst', f), 'precious');
    fs.chmodSync(path.join(dir, 'src', f), 0); // the copy will fail half-way
  }
  const paste = (item) => json('/api/paste', { op: 'copy', dest: path.join(dir, 'dst'), items: [{ path: path.join(dir, 'src', item), mode: 'replace' }] });
  assert.equal((await paste('a.txt')).status, 403);
  assert.equal((await paste('in')).status, 403);
  for (const f of ['a.txt', 'in/b.txt']) assert.equal(fs.readFileSync(path.join(dir, 'dst', f), 'utf8'), 'precious');
  assert.deepEqual([fs.readdirSync(path.join(dir, 'dst')).sort(), fs.readdirSync(path.join(dir, 'dst', 'in'))], [['a.txt', 'in'], ['b.txt']], 'no temporary copies left');
});

test('merging a folder with itself through a link never deletes it', local, async () => {
  const dir = await folder('selfmerge');
  fs.mkdirSync(path.join(dir, 'A', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'A', 'sub', 'f'), 'x');
  fs.symlinkSync(path.join(dir, 'A'), path.join(dir, 'lnA'));
  for (const op of ['move', 'copy']) await json('/api/paste', { op, dest: path.join(dir, 'lnA'), items: [{ path: path.join(dir, 'A', 'sub'), mode: 'replace' }] });
  assert.equal(fs.readFileSync(path.join(dir, 'A', 'sub', 'f'), 'utf8'), 'x');
  assert.equal((await json('/api/paste', { op: 'move', dest: path.join(dir, 'lnA'), items: [{ path: path.join(dir, 'A') }] })).status, 400, 'into itself through a link');
});

test('nothing is written or read outside FM_ROOT through a link; the link itself can be renamed and deleted', local, async (t) => {
  const out = tempDir(t);
  fs.writeFileSync(path.join(out, 'secret.txt'), 'SECRET');
  const dir = await folder('esc');
  fs.symlinkSync(out, path.join(dir, 'link'));
  fs.symlinkSync(path.join(out, 'secret.txt'), path.join(dir, 'flink.txt'));
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'ok');
  fs.mkdirSync(path.join(dir, 'src', 'link'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'link', 'planted.txt'), 'P');

  assert.equal((await upload(dir, 'link/evil.txt', 'idescape01', 0, 1, 'E')).status, 403);
  assert.equal((await json('/api/mkdir', { path: dir, name: 'link/evildir', parents: true })).status, 403);
  await json('/api/paste', { op: 'copy', dest: dir, items: [{ path: path.join(dir, 'src', 'link'), mode: 'replace' }] });
  fs.mkdirSync(path.join(dir, 'm', 'esc'), { recursive: true });
  fs.cpSync(path.join(dir, 'src', 'link'), path.join(dir, 'm', 'esc', 'link'), { recursive: true }); // the same, one folder deeper
  await json('/api/paste', { op: 'copy', dest: sandbox, items: [{ path: path.join(dir, 'm', 'esc'), mode: 'replace' }] });
  assert.deepEqual(fs.readdirSync(out), ['secret.txt']);

  const { plan, zip } = await zipOf([dir]);
  assert.ok(!Object.keys(zip).some((n) => /secret|flink|^esc\/link/.test(n)));
  assert.ok(zip['esc/ok.txt']);
  assert.deepEqual(plan.skippedNames.sort(), ['esc/flink.txt', 'esc/link']);

  assert.equal((await json('/api/rename', { path: path.join(dir, 'link'), newName: 'link2' })).status, 200);
  assert.equal((await json('/api/delete', { paths: [path.join(dir, 'link2')] })).status, 200);
  assert.equal(fs.readFileSync(path.join(out, 'secret.txt'), 'utf8'), 'SECRET');
});

test('Home, the locked folder and the folders above them cannot be deleted, moved or renamed', local, async (t) => {
  const tmp = tempDir(t); // a made-up Home: the real one is never touched
  const home = path.join(tmp, 'up', 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'dest'));
  fs.symlinkSync(path.join(tmp, 'up'), path.join(tmp, 'link'));
  const s = await startServer({ env: { HOME: home, USERPROFILE: home } });
  const r = await startServer({ env: { FM_ROOT: path.join(tmp, 'up') } });
  t.after(() => { s.stop(); r.stop(); });
  assert.equal((await (await fetch(`${s.url}/api/info`)).json()).home, home);
  const targets = [home, path.join(tmp, 'up'), path.join(tmp, 'link', 'home')];
  if (process.platform === 'darwin') targets.push(path.join(tmp, 'UP', 'Home'));
  for (const p of targets) {
    assert.equal((await s.post('/api/delete', { paths: [p] })).status, 403, `delete ${p}`);
    assert.equal((await s.post('/api/rename', { path: p, newName: 'x' })).status, 403, `rename ${p}`);
    assert.equal((await s.post('/api/paste', { op: 'move', dest: path.join(tmp, 'dest'), items: [{ path: p }] })).status, 403, `move ${p}`);
  }
  assert.equal((await s.post('/api/rename', { newName: 'home2' })).status, 400, 'no path is not Home');
  assert.equal((await s.post('/api/delete', { paths: [''] })).status, 400);
  assert.equal((await r.post('/api/rename', { path: path.join(tmp, 'up'), newName: 'moved' })).status, 403, 'the locked folder');
  assert.ok(fs.existsSync(home));
  assert.equal((await s.post('/api/delete', { paths: [path.join(tmp, 'link')] })).status, 200, 'a link to a folder above Home is only a link');
  assert.ok(fs.existsSync(home));
});

test('another website cannot send files or commands', async () => {
  const dir = await folder('xsite');
  const send = (headers) => fetch(`${base}/api/upload?${new URLSearchParams({ path: dir, name: 'x.txt', id: `idxsite${Math.random().toString(36).slice(2)}`, offset: 0, total: 1 })}`,
    { method: 'POST', headers: { 'Content-Type': 'text/plain', ...headers }, body: 'x' });
  const { host } = new URL(base);
  assert.equal((await send({ Origin: 'http://evil.example' })).status, 403);
  assert.equal((await send({ Origin: 'null' })).status, 403);
  assert.equal((await send({ Origin: `http://${host.split(':')[0]}:1` })).status, 403, 'another port is another app');
  assert.equal((await send({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.deepEqual(await names(dir), []);
  assert.equal((await send({ Origin: `http://${host}` })).status, 200, 'the page itself');
  assert.equal((await send({})).status, 200, 'programs send no origin');
});

test('a ZIP leaves out what cannot be read, and says which', notRoot, async () => {
  const dir = await folder('noread');
  for (const f of ['a.txt', 'locked.txt', 'z.txt']) fs.writeFileSync(path.join(dir, f), f);
  fs.chmodSync(path.join(dir, 'locked.txt'), 0);
  let { plan, zip } = await zipOf([dir]);
  assert.deepEqual([plan.files, plan.skipped, plan.skippedNames], [2, 1, ['noread/locked.txt']]);
  assert.deepEqual(Object.keys(zip).sort(), ['noread/', 'noread/a.txt', 'noread/z.txt']);
  ({ plan, zip } = await zipOf([path.join(dir, 'a.txt'), path.join(dir, 'locked.txt')]));
  assert.deepEqual([plan.skippedNames, Object.keys(zip)], [['locked.txt'], ['a.txt']]);
  assert.equal((await json('/api/zip-plan', { paths: [path.join(dir, 'locked.txt')] })).status, 403);

  // gone after the check: the ZIP is still whole, with a note
  const late = await (await json('/api/zip-plan', { paths: [dir] })).json();
  fs.rmSync(path.join(dir, 'z.txt'));
  zip = readZip(Buffer.from(await (await fetch(`${base}/api/zip?token=${late.token}`)).arrayBuffer()));
  assert.match(zip['NOT IN THIS ZIP.txt'].toString(), /noread\/z\.txt/);

  const dl = await fetch(`${base}/api/download?path=${encodeURIComponent(path.join(dir, 'locked.txt'))}`);
  assert.deepEqual([dl.status, (await dl.json()).error], [403, 'Permission denied'], 'a direct download says why');
});

test('ZIP: dates after 2107, and big files that do not get smaller', local, async () => {
  const dir = await folder('zipodd');
  fs.writeFileSync(path.join(dir, 'future.txt'), 'f');
  fs.utimesSync(path.join(dir, 'future.txt'), 6e9, 6e9); // the year 2160
  const noise = crypto.randomBytes(1_500_000);
  fs.writeFileSync(path.join(dir, 'noise.bin'), noise);
  fs.writeFileSync(path.join(dir, 'zeros.bin'), Buffer.alloc(1_500_000));
  const { buf, zip } = await zipOf([dir]);
  assert.equal(zip['zipodd/future.txt'].toString(), 'f');
  assert.ok(zip['zipodd/noise.bin'].equals(noise));
  assert.equal(zip['zipodd/zeros.bin'].length, 1_500_000);
  assert.ok(buf.includes(noise), 'stored as it is');
  assert.ok(buf.length < 1_600_000, 'the other one is compressed');
});

test('ZIP: a big file is compressed in pieces and comes back the same', local, async () => {
  const dir = await folder('zippieces');
  const MB = 1024 * 1024;
  const line = (i) => `${i} ${crypto.createHash('md5').update(String(i)).digest('hex')}\n`;
  const text = Buffer.from(Array.from({ length: 200_000 }, (_, i) => line(i)).join('')); // 7.7 MB
  const sizes = { 'one.txt': MB, 'over.txt': MB + 1, 'three.txt': 3 * MB, 'all.txt': text.length };
  for (const [name, size] of Object.entries(sizes)) fs.writeFileSync(path.join(dir, name), text.subarray(0, size));
  const { buf, zip } = await zipOf([dir]);
  for (const [name, size] of Object.entries(sizes)) assert.ok(zip[`zippieces/${name}`].equals(text.subarray(0, size)), name);
  const inOneGo = Object.values(sizes).reduce((sum, size) => sum + zlib.deflateRawSync(text.subarray(0, size)).length, 0);
  assert.ok(buf.length < inOneGo * 1.01, 'as small as before');
});

test('downloads: empty files, odd ranges, HEAD, and carrying on only when the file is the same', async () => {
  const dir = await folder('dl2');
  await upload(dir, 'e.txt', 'iddl2e001', 0, 0, '');
  await upload(dir, 'n.txt', 'iddl2n001', 0, 10, '0123456789');
  const get = (f, headers, method) => fetch(`${base}/api/download?path=${encodeURIComponent(path.join(dir, f))}`, { headers, method });
  assert.equal((await get('e.txt', { Range: 'bytes=0-99' })).status, 200);
  const back = await get('n.txt', { Range: 'bytes=5-2' });
  assert.deepEqual([back.status, await back.text()], [200, '0123456789']);
  const head = await get('n.txt', {}, 'HEAD');
  assert.deepEqual([head.status, head.headers.get('content-length'), await head.text()], [200, '10', '']);
  assert.equal((await fetch(`${base}/`, { method: 'HEAD' })).status, 200);
  const etag = head.headers.get('etag');
  assert.ok(etag && head.headers.get('last-modified'));
  assert.equal((await get('n.txt', { Range: 'bytes=5-', 'If-Range': etag })).status, 206);
  assert.equal((await get('n.txt', { Range: 'bytes=5-', 'If-Range': '"other"' })).status, 200, 'the file changed: all of it');
  assert.equal((await get('n.txt', { 'If-None-Match': etag })).status, 304);
  const plan = await (await json('/api/zip-plan', { paths: [dir] })).json();
  assert.equal((await fetch(`${base}/api/zip?token=${plan.token}`, { method: 'HEAD' })).status, 200);
  const zip = await fetch(`${base}/api/zip?token=${plan.token}`);
  assert.equal(zip.status, 200, 'HEAD does not use the link up');
  await zip.arrayBuffer();
});

test('when the last answer of an upload is lost, asking again makes no second file', async () => {
  const dir = await folder('lost');
  await upload(dir, 'photo.txt', 'idlost001', 0, 5, 'hello');
  assert.deepEqual(await status(dir, 'photo.txt', 'idlost001'), { done: true, name: 'photo.txt', size: 5 });
  assert.equal((await (await upload(dir, 'photo.txt', 'idlost001', 5, 5, '')).json()).name, 'photo.txt');
  assert.deepEqual(await names(dir), ['photo.txt']);
  // a program that always uses the same id still gets every file saved
  assert.equal((await status(dir, 'other.txt', 'idlost001')).done, undefined);
  assert.equal((await (await upload(dir, 'other.txt', 'idlost001', 0, 5, 'other')).json()).name, 'other.txt');
  assert.equal((await (await upload(dir, 'photo.txt', 'idlost001', 0, 5, 'again')).json()).name, 'photo (1).txt');
  assert.deepEqual(await names(dir), ['other.txt', 'photo (1).txt', 'photo.txt']);
});

test('uploading into a folder that was deleted says so and does not make it again', async () => {
  const res = await upload(path.join(sandbox, 'gone-folder'), 'a.txt', 'idgone001', 0, 1, 'a');
  assert.equal(res.status, 404);
  assert.ok(!(await names(sandbox)).includes('gone-folder'));
});

test('Replace keeps the permissions of the old file', { skip: notRoot.skip }, async () => {
  const dir = await folder('modes');
  fs.writeFileSync(path.join(dir, 'private.txt'), 'old', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'other'), 'x');
  await upload(dir, 'private.txt', 'idmode001', 0, 6, 'new', 'replace');
  const part = fs.readdirSync(dir).find((n) => n.endsWith('.part'));
  assert.equal(fs.statSync(path.join(dir, part)).mode & 0o777, 0o600, 'also while it is arriving');
  await upload(dir, 'private.txt', 'idmode001', 3, 6, 'NEW', 'replace');
  assert.equal(fs.statSync(path.join(dir, 'private.txt')).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(dir, 'private.txt'), 'utf8'), 'newNEW');
});

test('own files ending in .part are listed and zipped; old leftovers of Hopper are removed', local, async (t) => {
  const dir = tempDir(t);
  const own = ['holiday.backup.part', 'movie.part01.part', '.abcdefgh.part'];
  for (const n of own) fs.writeFileSync(path.join(dir, n), 'mine');
  let s = await startServer({ env: { FM_ROOT: dir } });
  const send = () => fetch(`${s.url}/api/upload?${new URLSearchParams({ path: dir, name: 'big.bin', id: 'idleft001', offset: 0, total: 9 })}`, { method: 'POST', body: 'abc' });
  await send();
  const seen = async () => (await (await fetch(`${s.url}/api/list?path=${encodeURIComponent(dir)}`)).json()).entries.map((e) => e.name).sort();
  assert.deepEqual(await seen(), [...own].sort());
  s.stop();
  s = await startServer({ env: { FM_ROOT: dir } }); // restarted: a fresh leftover is kept, so the upload can go on
  await seen();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readdirSync(dir).length, 4);
  s.stop();
  const clock = path.join(dir, 'clock.js');
  fs.writeFileSync(clock, 'const now = Date.now; Date.now = () => now() + 7 * 3600e3;');
  s = await startServer({ env: { FM_ROOT: dir }, node: ['-r', clock] }); // seven hours later
  t.after(() => s.stop());
  await seen();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(fs.readdirSync(dir).sort(), [...own, 'clock.js'].sort());
});

test('moving several items: one that fails does not stop the others, and is named', async () => {
  const dir = await folder('partial');
  await json('/api/mkdir', { path: dir, name: 'to' });
  for (const n of ['1', '3']) await upload(dir, n, `idpart00${n}`, 0, 1, n);
  const res = await json('/api/paste', { op: 'move', dest: path.join(dir, 'to'), items: ['1', '2', '3'].map((n) => ({ path: path.join(dir, n) })) });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual([body.names, body.failed], [['1', '3'], [{ path: path.join(dir, '2'), status: 404, error: 'Not found' }]]);
  assert.deepEqual(await names(path.join(dir, 'to')), ['1', '3']);
  assert.equal((await json('/api/delete', { paths: [path.join(dir, 'to'), path.join(dir, 'nope')] })).status, 404);
  assert.deepEqual(await names(dir), ['to'], 'nothing is deleted when one of the items is missing');
});

test('names keep their spaces, backslashes and letter case', local, async () => {
  const dir = await folder('oddnames');
  assert.equal((await (await upload(dir, ' lead and trail ', 'idodd0001', 0, 1, 'x')).json()).name, ' lead and trail ');
  await upload(dir, 'm2', 'idodd0002', 0, 1, 'x');
  assert.equal((await json('/api/rename', { path: path.join(dir, 'm2'), newName: 'M2' })).status, 200);
  if (path.sep === '/') {
    assert.equal((await (await upload(dir, 'back\\slash.txt', 'idodd0003', 0, 1, 'x')).json()).name, 'back\\slash.txt');
    assert.equal((await json('/api/rename', { path: path.join(dir, 'back\\slash.txt'), newName: 'a\\b' })).status, 200);
    assert.deepEqual(fs.readdirSync(dir).sort(), [' lead and trail ', 'M2', 'a\\b']);
  }
  assert.equal((await json('/api/mkdir', { path: dir, name: '   ' })).status, 400);
});

test('a name in an old text encoding gets a clear message', { skip: !linux && 'only Linux allows such names' }, async () => {
  const dir = await folder('latin');
  fs.writeFileSync(Buffer.concat([Buffer.from(`${dir}/caf`), Buffer.from([0xe9])]), 'x');
  const [entry] = (await list(dir)).entries;
  assert.match(entry.why, /old text encoding/);
  const del = await json('/api/delete', { paths: [path.join(dir, entry.name)] });
  assert.equal(del.status, 400);
  assert.match((await del.json()).error, /old text encoding/);
  const plan = await (await json('/api/zip-plan', { paths: [dir] })).json();
  assert.equal(plan.skipped, 1);
  fs.rmSync(dir, { recursive: true });
});

test('bad requests get a clear answer, never "Server error"', async () => {
  const dir = await folder('bad');
  await upload(dir, 'f.txt', 'idbad0001', 0, 1, 'f');
  const http = require('node:http');
  const raw = (p) => new Promise((resolve, reject) => http.get({ host: new URL(base).hostname, port: new URL(base).port, path: p }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  assert.equal(await raw('/%zz'), 400);
  assert.equal(await raw('//'), 404);
  const post = (url, body, type = 'application/json') => fetch(base + url, { method: 'POST', headers: { 'Content-Type': type }, body });
  for (const what of ['mkdir', 'rename', 'delete', 'paste', 'zip', 'zip-plan']) {
    for (const body of ['null', '[]', '5']) assert.equal((await post(`/api/${what}`, body)).status, 400, `${what} ${body}`);
  }
  assert.equal((await post('/api/zip', 'paths=[bad', 'application/x-www-form-urlencoded')).status, 400);
  assert.equal((await list(path.join(dir, 'f.txt', 'x'))).error, 'Part of this path is a file, not a folder');
  assert.equal((await list(path.join(dir, 'x'.repeat(300)))).error, 'Name is too long');
  const big = await post('/api/zip-plan', JSON.stringify({ paths: Array(60_000).fill('n'.repeat(80)) }));
  assert.deepEqual([big.status, (await big.json()).error], [413, 'Request body too large']);
});

test('wrong settings stop the start with one clear line', local, async (t) => {
  const HOME = tempDir(t);
  const cases = [
    [{ args: ['--password'] }, /--password needs a value/], [{ args: ['--password='], env: { FM_PASSWORD: 'x' } }, /--password needs a value/],
    [{ args: ['--password', '--port', '0'] }, /--password needs a value/], [{ args: ['--root'] }, /--root needs a value/], [{ args: ['--port'] }, /--port needs a value/],
    [{ args: ['--pasword=x'] }, /unknown option "--pasword"/], [{ args: ['--root', path.join(HOME, 'nope')] }, /does not exist/],
    [{ env: { PORT: 'abc' } }, /not a port/], [{ env: { PORT: '99999' } }, /not a port/], [{ env: { PORT: new URL(base).port, HOST: '0.0.0.0' } }, /already in use/],
  ];
  await Promise.all(cases.map(async ([how, line]) => {
    const s = await startServer({ ...how, env: { HOME, ...how.env } });
    s.stop();
    assert.equal(s.code, 1, `${line} ${s.log}`);
    assert.match(s.log, line);
    assert.equal(s.log.trim().split('\n').length, 1, s.log);
  }));
  const all = await startServer({ args: ['--root', '/', '--port=0'], env: { HOME } });
  t.after(() => all.stop());
  assert.equal((await fetch(`${all.url}/api/list?path=${encodeURIComponent(HOME)}`)).status, 200, '--root / opens every folder');
});

test('a cancelled upload is not an error in the log', local, async (t) => {
  const s = await startServer({ env: { FM_ROOT: tempDir(t) } });
  t.after(() => s.stop());
  const { root: dir } = await (await fetch(`${s.url}/api/info`)).json();
  const req = require('node:http').request(`${s.url}/api/upload?${new URLSearchParams({ path: dir, name: 'c.bin', id: 'idabort01', offset: 0, total: 1000 })}`, { method: 'POST', headers: { 'Content-Length': 1000 } });
  req.on('error', () => {});
  req.write('abc');
  await new Promise((r) => setTimeout(r, 200));
  req.destroy();
  await new Promise((r) => setTimeout(r, 200));
  assert.doesNotMatch(s.log, /Error|ECONNRESET/);
});

test('an upload the disk refuses half-way gets an answer, not a cut connection', local, async () => {
  const dir = await folder('refused');
  fs.mkdirSync(path.join(dir, '.hopper-idrefuse1.part')); // the partial file cannot be written
  const res = await upload(dir, 'big.bin', 'idrefuse1', 0, 6_000_000, Buffer.alloc(6_000_000));
  assert.deepEqual([res.status, (await res.json()).error], [400, 'This is a folder, not a file']);
});

test('visitors who leave early never leave a file open', local, async (t) => {
  const dir = tempDir(t);
  const data = tempDir(t);
  fs.writeFileSync(path.join(data, 'v.mp4'), Buffer.alloc(8_000_000, 1));
  fs.writeFileSync(path.join(data, 'big.log'), 'some text that shrinks\n'.repeat(200_000));
  fs.writeFileSync(path.join(dir, 'gc.cjs'), 'setInterval(() => globalThis.gc(), 200).unref()'); // Node only complains about a lost file when it cleans up
  const s = await startServer({ node: ['--expose-gc', '-r', path.join(dir, 'gc.cjs')], env: { FM_ROOT: data } });
  t.after(() => s.stop());
  const v = `/api/download?${new URLSearchParams({ path: path.join(data, 'v.mp4'), inline: 1 })}`;
  const etag = (await fetch(s.url + v, { method: 'HEAD' })).headers.get('etag');
  const ask = (start, headers = '', body = '') => `${start} HTTP/1.1\r\nHost: x\r\n${headers}\r\n${body}`;
  const zip = JSON.stringify({ paths: [path.join(data, 'big.log')] });
  const askZip = ask('POST /api/zip', `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(zip)}\r\n`, zip);
  const send = (i) => ask(`POST /api/upload?${new URLSearchParams({ path: data, name: `u${i}`, id: `idgone${1000 + i}`, offset: 0, total: 5000 })}`, 'Content-Length: 5000\r\n', 'abc');
  const kinds = [
    () => ask(`GET ${v}`), () => ask(`GET ${v}`, 'Range: bytes=5-7000000\r\n'), () => ask(`GET ${v}`, 'Range: bytes=99999999-\r\n'),
    () => ask(`HEAD ${v}`), () => ask(`GET ${v}`, `If-None-Match: ${etag}\r\n`), () => askZip, send,
    () => ask(`GET ${v}`) + ask(`GET ${v}`), () => ask(`GET ${v}`) + askZip, (i) => ask(`GET ${v}`) + send(i), // the second one waits for the first
  ];
  const leave = (text, after) => new Promise((resolve) => {
    const c = require('node:net').connect(new URL(s.url).port, '127.0.0.1', () => { c.write(text); setTimeout(() => { c.destroy(); resolve(); }, after); });
    c.on('error', resolve);
  });
  for (let i = 0; i < 30; i++) await Promise.all(kinds.map((kind, k) => leave(kind(i * 10 + k), i % 10)));
  const open = () => {
    try {
      const all = linux ? fs.readdirSync(`/proc/${s.proc.pid}/fd`).map((f) => { try { return fs.readlinkSync(`/proc/${s.proc.pid}/fd/${f}`); } catch { return ''; } })
        : require('node:child_process').execFileSync('lsof', ['-p', String(s.proc.pid), '-Fn'], { encoding: 'utf8' }).split('\n').map((l) => l.slice(1));
      return all.filter((f) => f.startsWith(data + path.sep));
    } catch { return []; } // no lsof here: the log below still tells
  };
  for (let i = 0; i < 30 && open().length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(open(), []);
  await new Promise((r) => setTimeout(r, 500));
  assert.doesNotMatch(s.log, /garbage collection|Warning|Error/);
  assert.equal(s.code, undefined, 'the server still runs');
  assert.equal((await fetch(s.url + v)).status, 200);
});
