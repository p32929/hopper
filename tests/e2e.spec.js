// End-to-end tests: a real browser drives the real server.
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readZip } = require('./zip');

let sandbox; // a fresh folder on the server for every test
let sep = '/';

const post = (request, url, data) => request.post(url, { data });
const row = (page, name) => page.locator(`[data-testid=row][data-name="${name}"]`);
const rows = (page) => page.getByTestId('row');
const names = (page) => rows(page).evaluateAll((els) => els.map((e) => e.dataset.name));
const seed = (request, dir, name, body) =>
  request.post(`/api/upload?${new URLSearchParams({ path: dir, name, id: `seed${Math.random().toString(36).slice(2, 10)}`, offset: 0, total: Buffer.byteLength(body) })}`,
    { data: Buffer.from(body), headers: { 'Content-Type': 'application/octet-stream' } });
const readDir = async (request, dir) => (await (await request.get(`/api/list?path=${encodeURIComponent(dir)}`)).json()).entries;
const download = async (request, file) => Buffer.from(await (await request.get(`/api/download?path=${encodeURIComponent(file)}`)).body());
const open = async (page, dir = sandbox) => {
  await page.goto(`/#${encodeURI(dir)}`);
  await expect(page.getByTestId('breadcrumb')).toContainText(path.basename(dir)); // folder is loaded
};

test.beforeEach(async ({ request }) => {
  const info = await (await request.get('/api/info')).json();
  sep = info.sep;
  const res = await post(request, '/api/mkdir', { path: info.home, name: `fm-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` });
  sandbox = (await res.json()).path;
});

test.afterEach(async ({ request }) => {
  await post(request, '/api/delete', { paths: [sandbox] });
});

test('loads and lists folders before files, with sizes', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'Zebra' });
  await seed(request, sandbox, 'b.txt', 'bbbb');
  await seed(request, sandbox, 'a.png', 'aa');
  await open(page);
  await expect(page.getByTestId('breadcrumb')).toContainText(path.basename(sandbox));
  await expect.poll(() => names(page)).toEqual(['Zebra', 'a.png', 'b.txt']);
  await expect(row(page, 'b.txt')).toContainText('4 B');
  await expect(page.getByTestId('status')).toHaveText('1 folder · 2 files · 6 B');
  await expect(page).toHaveTitle(/Hopper/);
});

test('opens folders, goes up, uses breadcrumbs, back button and deep links', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'inner' });
  await seed(request, sandbox + sep + 'inner', 'deep.txt', 'x');
  await open(page);
  await row(page, 'inner').click();
  await expect(row(page, 'deep.txt')).toBeVisible();
  await expect(page).toHaveURL(/inner$/);

  await page.getByRole('button', { name: 'Go to parent folder' }).click();
  await expect(row(page, 'inner')).toBeVisible();

  await page.goBack(); // browser history: back to "inner"
  await expect(row(page, 'deep.txt')).toBeVisible();

  await page.reload(); // the URL is a deep link
  await expect(row(page, 'deep.txt')).toBeVisible();

  await page.locator('.crumb').nth(-2).click();
  await expect(row(page, 'inner')).toBeVisible();
});

test('typing a path jumps to it; a bad path shows a friendly error', async ({ page }) => {
  await open(page);
  const box = await page.getByTestId('breadcrumb').boundingBox();
  await page.getByTestId('breadcrumb').click({ position: { x: box.width - 12, y: box.height / 2 } }); // empty space after the path
  const input = page.getByLabel('Folder path');
  await input.fill(sandbox + sep + 'does-not-exist');
  await input.press('Enter');
  await expect(page.getByTestId('empty-state')).toContainText("Can't open this folder");
  await page.getByRole('button', { name: 'Go to Home' }).click();
  await expect(row(page, path.basename(sandbox))).toBeVisible(); // Home holds this test's folder
});

test('filter, sort, hidden files, grid view and theme are remembered', async ({ page, request }) => {
  await seed(request, sandbox, 'apple.txt', 'a');
  await seed(request, sandbox, 'banana.txt', 'bbbbbbbbbb');
  await seed(request, sandbox, 'cherry.txt', 'cc');
  await seed(request, sandbox, '.secret', 's');
  await open(page);
  await expect.poll(() => names(page)).toEqual(['apple.txt', 'banana.txt', 'cherry.txt']);
  await expect(page.getByTestId('status')).toContainText('1 hidden');

  await page.getByRole('button', { name: 'Show hidden files' }).click();
  await expect(row(page, '.secret')).toBeVisible();
  await expect(row(page, '.secret')).toHaveClass(/is-hidden/);
  await expect(row(page, 'apple.txt')).not.toHaveClass(/is-hidden/);
  expect(await row(page, '.secret').locator('.cell-name').evaluate((el) => Number(getComputedStyle(el).opacity))).toBeLessThan(0.7);
  await page.getByRole('button', { name: 'Show hidden files' }).click();

  await page.getByLabel('Filter this folder').fill('an');
  await expect.poll(() => names(page)).toEqual(['banana.txt']);
  await page.getByLabel('Filter this folder').fill('zzz');
  await expect(page.getByTestId('empty-state')).toContainText('No matches');
  await page.getByLabel('Filter this folder').fill('');

  await page.getByRole('button', { name: 'Sort by size' }).click();
  await expect.poll(() => names(page)).toEqual(['apple.txt', 'cherry.txt', 'banana.txt']);
  await page.getByRole('button', { name: 'Sort by size' }).click();
  await expect.poll(() => names(page)).toEqual(['banana.txt', 'cherry.txt', 'apple.txt']);

  await page.getByRole('button', { name: 'Switch view' }).click();
  await expect(page.getByTestId('listing')).toHaveClass(/grid/);
  await page.getByRole('button', { name: 'Switch theme' }).click();
  await page.reload();
  await expect(page.getByTestId('listing')).toHaveClass(/grid/);
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.getByRole('button', { name: 'Switch theme' }).click();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).not.toBe(theme);
});

test('creates a folder, and refuses a duplicate name', async ({ page, request }) => {
  await open(page);
  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByLabel('Folder name').fill('Holiday photos');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(row(page, 'Holiday photos')).toBeVisible();
  expect((await readDir(request, sandbox)).map((e) => e.name)).toEqual(['Holiday photos']);

  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByLabel('Folder name').fill('Holiday photos');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'already exists' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('dialog')).toHaveCount(0);

  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByLabel('Folder name').fill('a/b');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'cannot contain' })).toBeVisible();
});

test('renames a file from the row button and with F2', async ({ page, request }) => {
  await seed(request, sandbox, 'draft.txt', 'text');
  await open(page);
  await row(page, 'draft.txt').hover();
  await row(page, 'draft.txt').getByRole('button', { name: 'Rename' }).click();
  await page.getByLabel('New name').fill('final.txt');
  await page.locator('#dlg-ok').click();
  await expect(row(page, 'final.txt')).toBeVisible();
  await expect(row(page, 'draft.txt')).toHaveCount(0);
  expect((await download(request, sandbox + sep + 'final.txt')).toString()).toBe('text');

  await row(page, 'final.txt').getByRole('checkbox').check();
  await page.keyboard.press('F2');
  await page.getByLabel('New name').fill('last.txt');
  await page.keyboard.press('Enter');
  await expect(row(page, 'last.txt')).toBeVisible();
});

test('uploads files with the file picker and shows progress and result', async ({ page, request }) => {
  await open(page);
  await page.locator('#file-input').setInputFiles([
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('my notes') },
    { name: 'data.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(200_000, 7) },
  ]);
  const panel = page.getByTestId('uploads');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Uploaded 2 files');
  await expect(page.locator('[data-testid=upload-item][data-state=done]')).toHaveCount(2);
  await expect(row(page, 'notes.txt')).toBeVisible();
  await expect(row(page, 'data.bin')).toContainText('195 KB');
  expect((await download(request, sandbox + sep + 'notes.txt')).toString()).toBe('my notes');
  expect((await download(request, sandbox + sep + 'data.bin')).equals(Buffer.alloc(200_000, 7))).toBe(true);
});

test('big files go up in several chunks and arrive intact', async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem('fm.chunk', '50000'));
  await open(page);
  const data = Buffer.alloc(260_000);
  for (let i = 0; i < data.length; i++) data[i] = (i * 31) % 253;
  await page.locator('#file-input').setInputFiles({ name: 'chunky.dat', mimeType: 'application/octet-stream', buffer: data });
  await expect(page.locator('[data-testid=upload-item][data-state=done]')).toHaveCount(1);
  expect((await download(request, sandbox + sep + 'chunky.dat')).equals(data)).toBe(true);
});

test('uploading a name that already exists asks: keep both, replace or skip', async ({ page, request }) => {
  await seed(request, sandbox, 'same.txt', 'old');
  await open(page);
  const dlg = page.getByTestId('conflict');
  const pick = (name) => page.locator('#file-input').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('new') });

  await pick('same.txt');
  await expect(dlg.getByRole('heading')).toHaveText('“same.txt” already exists');
  await dlg.getByRole('button', { name: 'Keep both' }).click();
  await expect(row(page, 'same (1).txt')).toBeVisible();
  expect((await download(request, sandbox + sep + 'same.txt')).toString()).toBe('old');
  expect((await download(request, sandbox + sep + 'same (1).txt')).toString()).toBe('new');

  await pick('same.txt');
  await dlg.getByRole('button', { name: 'Skip' }).click();
  await expect(dlg).toBeHidden();
  await pick('same.txt');
  await page.keyboard.press('Escape'); // closing the question cancels the upload
  await expect(dlg).toBeHidden();
  await expect(page.getByTestId('uploads')).toContainText('Uploaded 1 file'); // only the first one ran
  expect((await readDir(request, sandbox)).map((e) => e.name).sort()).toEqual(['same (1).txt', 'same.txt']);

  await pick('same.txt');
  await dlg.getByRole('button', { name: 'Replace' }).click();
  await expect.poll(async () => (await download(request, sandbox + sep + 'same.txt')).toString()).toBe('new');
  expect((await readDir(request, sandbox)).map((e) => e.name).sort()).toEqual(['same (1).txt', 'same.txt']);
});

test('several clashes can be answered at once', async ({ page, request }) => {
  for (const n of ['a', 'b', 'c']) await seed(request, sandbox, `${n}.txt`, 'old');
  await open(page);
  await page.locator('#file-input').setInputFiles(['a', 'b', 'c', 'd'].map((n) => ({ name: `${n}.txt`, mimeType: 'text/plain', buffer: Buffer.from('new') })));
  const dlg = page.getByTestId('conflict');
  await expect(dlg.getByRole('heading')).toHaveText('“a.txt” already exists');
  await dlg.getByRole('button', { name: 'Skip' }).click(); // a: skip, just this one
  await expect(dlg.getByRole('heading')).toHaveText('“b.txt” already exists');
  await dlg.getByLabel('Do the same for the other 1 item').check();
  await dlg.getByRole('button', { name: 'Replace' }).click(); // b and c: replace
  await expect(row(page, 'd.txt')).toBeVisible();
  await expect.poll(async () => (await download(request, sandbox + sep + 'c.txt')).toString()).toBe('new');
  const read = async (n) => (await download(request, sandbox + sep + n)).toString();
  expect([await read('a.txt'), await read('b.txt'), await read('c.txt'), await read('d.txt')]).toEqual(['old', 'new', 'new', 'new']);
  expect((await readDir(request, sandbox)).length).toBe(4);
});

test('uploading a folder that already exists can merge it or keep both', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'trip' });
  await seed(request, sandbox + sep + 'trip', 'plan.txt', 'old plan');
  await seed(request, sandbox + sep + 'trip', 'mine.txt', 'mine');
  await open(page);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-up-'));
  fs.mkdirSync(path.join(dir, 'trip', 'day1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'trip', 'plan.txt'), 'new plan');
  fs.writeFileSync(path.join(dir, 'trip', 'day1', 'map.txt'), 'map');
  const dlg = page.getByTestId('conflict');

  await page.locator('#dir-input').setInputFiles(path.join(dir, 'trip'));
  await expect(dlg).toContainText('Merge puts the new files into it');
  await dlg.getByRole('button', { name: 'Keep both' }).click();
  await expect(row(page, 'trip (1)')).toBeVisible();
  await expect.poll(async () => (await readDir(request, sandbox + sep + 'trip (1)')).map((e) => e.name).sort()).toEqual(['day1', 'plan.txt']);
  expect((await readDir(request, sandbox + sep + 'trip')).map((e) => e.name).sort()).toEqual(['mine.txt', 'plan.txt']);

  await page.locator('#dir-input').setInputFiles(path.join(dir, 'trip'));
  await dlg.getByRole('button', { name: 'Merge' }).click();
  await expect.poll(async () => (await readDir(request, sandbox + sep + 'trip')).map((e) => e.name).sort()).toEqual(['day1', 'mine.txt', 'plan.txt']);
  expect((await download(request, [sandbox, 'trip', 'plan.txt'].join(sep))).toString()).toBe('new plan');
  expect((await download(request, [sandbox, 'trip', 'day1', 'map.txt'].join(sep))).toString()).toBe('map');
  expect((await readDir(request, sandbox)).map((e) => e.name).sort()).toEqual(['trip', 'trip (1)']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('uploads a whole folder and keeps its structure', async ({ page, request }) => {
  await open(page);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-up-'));
  fs.mkdirSync(path.join(dir, 'trip', 'day1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'trip', 'plan.txt'), 'plan');
  fs.writeFileSync(path.join(dir, 'trip', 'day1', 'map.txt'), 'map');
  await page.locator('#dir-input').setInputFiles(path.join(dir, 'trip'));
  await expect(row(page, 'trip')).toBeVisible();
  expect((await readDir(request, sandbox + sep + 'trip')).map((e) => e.name).sort()).toEqual(['day1', 'plan.txt']);
  expect((await download(request, [sandbox, 'trip', 'day1', 'map.txt'].join(sep))).toString()).toBe('map');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('drag and drop uploads and shows the drop overlay', async ({ page, request }) => {
  await open(page);
  await expect(rows(page)).toHaveCount(0);
  const dt = await page.evaluateHandle(() => {
    const d = new DataTransfer();
    d.items.add(new File(['dropped!'], 'dropped.txt', { type: 'text/plain' }));
    return d;
  });
  await page.dispatchEvent('body', 'dragenter', { dataTransfer: dt });
  await expect(page.getByText('Drop to upload')).toBeVisible();
  await page.dispatchEvent('body', 'drop', { dataTransfer: dt });
  await expect(page.getByText('Drop to upload')).toBeHidden();
  await expect(row(page, 'dropped.txt')).toBeVisible();
  expect((await download(request, sandbox + sep + 'dropped.txt')).toString()).toBe('dropped!');
});

test('an upload can be cancelled and leaves nothing behind', async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem('fm.chunk', '40000'));
  await page.route('**/api/upload?*', async (route) => { await new Promise((r) => setTimeout(r, 400)); await route.continue().catch(() => {}); });
  await open(page);
  await page.locator('#file-input').setInputFiles({ name: 'slow.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(400_000, 1) });
  const item = page.locator('[data-testid=upload-item]');
  await expect(item).toHaveAttribute('data-state', 'uploading');
  await item.getByRole('button', { name: 'Cancel slow.bin' }).click();
  await expect(item).toHaveAttribute('data-state', 'cancelled');
  await page.unroute('**/api/upload?*');
  await page.waitForTimeout(600);
  expect(await readDir(request, sandbox)).toEqual([]);
  expect(fs.existsSync(sandbox) ? fs.readdirSync(sandbox) : []).toEqual([]);
});

test('an upload recovers from a dropped connection', async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem('fm.chunk', '50000'));
  let failed = false;
  await page.route('**/api/upload?*', async (route) => {
    if (!failed && route.request().url().includes('offset=50000')) { failed = true; return route.abort('connectionreset'); }
    return route.continue();
  });
  await open(page);
  const data = Buffer.alloc(180_000, 9);
  await page.locator('#file-input').setInputFiles({ name: 'flaky.bin', mimeType: 'application/octet-stream', buffer: data });
  await expect(page.locator('[data-testid=upload-item]')).toHaveAttribute('data-state', 'done', { timeout: 15_000 });
  expect(failed).toBe(true);
  expect((await download(request, sandbox + sep + 'flaky.bin')).equals(data)).toBe(true);
});

test('downloads a single file with the right name and content', async ({ page, request }) => {
  await seed(request, sandbox, 'report.csv', 'a,b\n1,2\n');
  await open(page);
  await row(page, 'report.csv').hover();
  const [dl] = await Promise.all([page.waitForEvent('download'), row(page, 'report.csv').getByRole('button', { name: 'Download' }).click()]);
  expect(dl.suggestedFilename()).toBe('report.csv');
  expect(fs.readFileSync(await dl.path(), 'utf8')).toBe('a,b\n1,2\n');
});

test('selects several items and downloads them as one valid ZIP', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'docs' });
  await seed(request, sandbox + sep + 'docs', 'inside.txt', 'inside');
  await seed(request, sandbox, 'one.txt', 'first');
  await seed(request, sandbox, 'two.txt', 'second');
  await open(page);
  await row(page, 'docs').getByRole('checkbox').check();
  await row(page, 'one.txt').getByRole('checkbox').check();
  await expect(page.getByTestId('selection-count')).toHaveText('2 selected');
  await page.locator('#check-all').check();
  await expect(page.getByTestId('selection-count')).toHaveText('3 selected');
  await row(page, 'two.txt').getByRole('checkbox').uncheck();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('#btn-download').click()]);
  expect(dl.suggestedFilename()).toMatch(/^files-\d{4}-\d{2}-\d{2}\.zip$/);
  const zip = readZip(fs.readFileSync(await dl.path()));
  expect(Object.keys(zip).sort()).toEqual(['docs/', 'docs/inside.txt', 'one.txt']);
  expect(zip['docs/inside.txt'].toString()).toBe('inside');
  expect(zip['one.txt'].toString()).toBe('first');
});

test('a folder downloads as a ZIP with its structure; a vanished folder gives a message, not a broken page', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'album' });
  await post(request, '/api/mkdir', { path: sandbox + sep + 'album', name: 'inner' });
  await seed(request, sandbox + sep + 'album', 'a.txt', 'first');
  await seed(request, sandbox + sep + 'album' + sep + 'inner', 'b.txt', 'second');
  await post(request, '/api/mkdir', { path: sandbox, name: 'gone' });
  await open(page);
  await row(page, 'album').hover();
  const [dl] = await Promise.all([page.waitForEvent('download'), row(page, 'album').getByRole('button', { name: 'Download as ZIP' }).click()]);
  expect(dl.suggestedFilename()).toBe('album.zip');
  const zip = readZip(fs.readFileSync(await dl.path()));
  expect(Object.keys(zip).sort()).toEqual(['album/', 'album/a.txt', 'album/inner/', 'album/inner/b.txt']);
  expect(zip['album/inner/b.txt'].toString()).toBe('second');

  await post(request, '/api/delete', { paths: [sandbox + sep + 'gone'] }); // removed behind the page's back
  await row(page, 'gone').hover();
  await row(page, 'gone').getByRole('button', { name: 'Download as ZIP' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Cannot make the ZIP' })).toBeVisible();
  await expect(row(page, 'album')).toBeVisible(); // the page is still the app
});

test('uploading a folder with many files keeps the panel short and uploads everything', async ({ page, request }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-many-'));
  for (let d = 0; d < 4; d++) {
    fs.mkdirSync(path.join(dir, 'lots', `part ${d}`, 'deep'), { recursive: true });
    for (let f = 0; f < 15; f++) fs.writeFileSync(path.join(dir, 'lots', `part ${d}`, 'deep', `f${f}.txt`), `file ${d}/${f}`);
  }
  await open(page);
  await page.locator('#dir-input').setInputFiles(path.join(dir, 'lots'));
  await expect(page.locator('#uploads-title')).toHaveText('Uploaded 60 files', { timeout: 30_000 });
  expect(await page.locator('[data-testid=upload-item]').count(), 'only a few rows are drawn').toBeLessThanOrEqual(8);
  await expect(page.getByTestId('upload-more')).toContainText('files uploaded');
  const walk = async (p) => { let n = 0; for (const e of await readDir(request, p)) n += e.type === 'dir' ? await walk(p + sep + e.name) : 1; return n; };
  expect(await walk(sandbox + sep + 'lots')).toBe(60);
  expect((await download(request, [sandbox, 'lots', 'part 3', 'deep', 'f14.txt'].join(sep))).toString()).toBe('file 3/14');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('failed uploads can be retried', async ({ page, request }) => {
  let fail = true;
  await page.route('**/api/upload?*', (route) => (fail ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk exploded"}' }) : route.continue()));
  await open(page);
  await page.locator('#file-input').setInputFiles({ name: 'retry-me.txt', mimeType: 'text/plain', buffer: Buffer.from('finally') });
  await expect(page.locator('[data-testid=upload-item]')).toHaveAttribute('data-state', 'error', { timeout: 20_000 });
  fail = false;
  await page.getByTestId('retry-failed').click();
  await expect(page.locator('[data-testid=upload-item]')).toHaveAttribute('data-state', 'done');
  expect((await download(request, sandbox + sep + 'retry-me.txt')).toString()).toBe('finally');
});

test('shift-click selects a range; Escape clears', async ({ page, request }) => {
  for (const n of ['a', 'b', 'c', 'd']) await seed(request, sandbox, `${n}.txt`, n);
  await open(page);
  await row(page, 'a.txt').getByRole('checkbox').check();
  await row(page, 'd.txt').getByRole('checkbox').click({ modifiers: ['Shift'] });
  await expect(page.getByTestId('selection-count')).toHaveText('4 selected');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('selection-count')).toBeHidden();
});

test('deleting asks first; cancel keeps the file, confirm removes it', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'old stuff' });
  await seed(request, sandbox + sep + 'old stuff', 'x.txt', 'x');
  await seed(request, sandbox, 'keep.txt', 'k');
  await open(page);

  await row(page, 'keep.txt').hover();
  await row(page, 'keep.txt').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('heading', { name: 'Delete “keep.txt”?' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(row(page, 'keep.txt')).toBeVisible();

  await row(page, 'keep.txt').getByRole('checkbox').check();
  await row(page, 'old stuff').getByRole('checkbox').check();
  await page.keyboard.press('Delete');
  await expect(page.getByRole('heading', { name: 'Delete 2 items?' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).last().click();
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByTestId('empty-state')).toContainText('This folder is empty');
  expect(await readDir(request, sandbox)).toEqual([]);
});

test('right-click menu: copy here and paste into another folder', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'dest' });
  await seed(request, sandbox, 'note.txt', 'hello');
  await open(page);
  await row(page, 'note.txt').click({ button: 'right' });
  const menu = page.getByTestId('context-menu');
  await expect(menu.getByRole('menuitem')).toHaveText(['Open', 'Download', 'Copy⌘C', 'Cut⌘X', 'Duplicate', 'RenameF2', 'Copy path', 'DeleteDel'].map((t) => (process.platform === 'darwin' ? t : t.replace('⌘', 'Ctrl+'))));
  await menu.getByRole('menuitem', { name: 'Copy', exact: false }).first().click();
  await expect(menu).toBeHidden();
  await expect(page.getByTestId('clip-bar')).toContainText('1 item to copy');

  await row(page, 'dest').dblclick();
  await expect(page.getByTestId('breadcrumb')).toContainText('dest');
  await page.getByRole('button', { name: 'Paste here' }).click();
  await expect(row(page, 'note.txt')).toBeVisible();
  expect((await download(request, [sandbox, 'dest', 'note.txt'].join(sep))).toString()).toBe('hello');
  expect((await readDir(request, sandbox)).map((e) => e.name).sort()).toEqual(['dest', 'note.txt']);
  await expect(page.getByTestId('clip-bar')).toBeVisible(); // a copy can be pasted again

  await page.getByRole('button', { name: 'Paste here' }).click(); // same name: asks
  await page.getByTestId('conflict').getByRole('button', { name: 'Keep both' }).click();
  await expect(row(page, 'note (1).txt')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel paste' }).click();
  await expect(page.getByTestId('clip-bar')).toBeHidden();
});

test('cut and paste with the keyboard moves items, and asks before replacing', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'dest' });
  await seed(request, sandbox, 'a.txt', 'new a');
  await seed(request, sandbox, 'b.txt', 'b');
  await seed(request, sandbox + sep + 'dest', 'a.txt', 'old a');
  await open(page);
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  await row(page, 'a.txt').getByRole('checkbox').check();
  await row(page, 'b.txt').getByRole('checkbox').check();
  await page.keyboard.press(`${mod}+x`);
  await expect(page.getByTestId('clip-bar')).toContainText('2 items to move');
  await expect(row(page, 'a.txt')).toHaveClass(/is-cut/);

  await open(page, sandbox + sep + 'dest');
  await page.keyboard.press(`${mod}+v`);
  const dlg = page.getByTestId('conflict');
  await expect(dlg.getByRole('heading')).toHaveText('“a.txt” already exists');
  await dlg.getByRole('button', { name: 'Replace' }).click();
  await expect(row(page, 'b.txt')).toBeVisible();
  await expect(page.getByTestId('clip-bar')).toBeHidden(); // a move is pasted once
  expect((await readDir(request, sandbox)).map((e) => e.name)).toEqual(['dest']);
  expect((await readDir(request, sandbox + sep + 'dest')).map((e) => e.name).sort()).toEqual(['a.txt', 'b.txt']);
  expect((await download(request, [sandbox, 'dest', 'a.txt'].join(sep))).toString()).toBe('new a');
});

test('right-click menu: rename, duplicate, delete, paste into a folder, and the empty-space menu', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'box' });
  await seed(request, sandbox, 'one.txt', '1');
  await open(page);
  const menu = page.getByTestId('context-menu');

  await row(page, 'one.txt').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(row(page, 'one (1).txt')).toBeVisible();

  await row(page, 'one (1).txt').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByLabel('New name').fill('two.txt');
  await page.keyboard.press('Enter');
  await expect(row(page, 'two.txt')).toBeVisible();

  // copy, then paste straight into a folder from its own menu
  await row(page, 'two.txt').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: /^Copy/ }).first().click();
  await row(page, 'box').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Paste into this folder' }).click();
  await expect.poll(async () => (await readDir(request, sandbox + sep + 'box')).map((e) => e.name)).toEqual(['two.txt']);

  // right-click on a selected item acts on the whole selection
  await row(page, 'one.txt').getByRole('checkbox').check();
  await row(page, 'two.txt').getByRole('checkbox').check();
  await row(page, 'two.txt').click({ button: 'right' });
  await expect(menu.getByRole('menuitem', { name: 'Delete 2 items' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Rename' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(page.getByTestId('selection-count')).toHaveText('2 selected'); // Escape only closed the menu
  await row(page, 'two.txt').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Delete 2 items' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).last().click();
  await expect(rows(page)).toHaveCount(1);

  // empty space: folder actions
  await page.locator('#content').click({ button: 'right', position: { x: 300, y: 300 } });
  await expect(menu.getByRole('menuitem')).toHaveText([/^Paste 1 item/, 'New folder', 'Upload files', 'Upload folder', /^Select all/, 'Refresh']);
  await menu.getByRole('menuitem', { name: 'New folder' }).click();
  await page.getByLabel('Folder name').fill('made from menu');
  await page.keyboard.press('Enter');
  await expect(row(page, 'made from menu')).toBeVisible();
  // the menu always fits on screen
  const vp = page.viewportSize();
  const list = await page.locator('#content').boundingBox();
  await page.mouse.click(list.x + list.width - 4, list.y + list.height - 4, { button: 'right' });
  const box = await menu.boundingBox();
  expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
});

test('previews images and text; other files download', async ({ page, request }) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await request.post(`/api/upload?${new URLSearchParams({ path: sandbox, name: 'dot.png', id: 'pngseed01', offset: 0, total: png.length })}`, { data: png, headers: { 'Content-Type': 'application/octet-stream' } });
  await seed(request, sandbox, 'readme.txt', 'hello preview');
  await open(page);
  await row(page, 'dot.png').click();
  const preview = page.getByTestId('preview');
  await expect(preview.locator('img')).toBeVisible();
  await expect.poll(() => preview.locator('img').evaluate((i) => i.naturalWidth)).toBe(1);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);

  await row(page, 'readme.txt').click();
  await expect(page.getByTestId('code')).toContainText('hello preview');
  await page.getByRole('button', { name: 'Close preview' }).click();
  await expect(page.locator('dialog')).toHaveCount(0);
});

test('opens code and text files in a viewer with colours and line numbers', async ({ page, request }) => {
  await seed(request, sandbox, 'app.js', '// hello\nconst answer = 42;\nconsole.log("hi");\n');
  await seed(request, sandbox, 'Dockerfile', 'FROM node:22\n');
  await seed(request, sandbox, 'notes.xyz', 'just some words');
  await seed(request, sandbox, 'style.css', 'body { color: red; }\n');
  await open(page);

  const [maybeDownload] = await Promise.all([
    page.waitForEvent('download', { timeout: 1500 }).catch(() => null),
    row(page, 'app.js').click(),
  ]);
  expect(maybeDownload, 'a .js file must not be downloaded').toBeNull();
  const code = page.getByTestId('code');
  await expect(code).toContainText('const answer = 42;');
  await expect(code.locator('.tk-comment')).toHaveText('// hello');
  await expect(code.locator('.tk-keyword').first()).toHaveText('const');
  await expect(code.locator('.tk-number')).toHaveText('42');
  await expect(code.locator('.tk-string')).toHaveText('"hi"');
  await expect(code.locator('.line')).toHaveCount(3); // the last line end does not start a fourth line

  await page.keyboard.press('ArrowRight'); // next previewable file, in list order
  await expect(page.locator('.preview-title strong')).not.toHaveText('app.js');
  await page.keyboard.press('Escape');

  await row(page, 'notes.xyz').click(); // unknown extension, but it is text
  await expect(page.getByTestId('code')).toContainText('just some words');
  await page.keyboard.press('Escape');
  await row(page, 'Dockerfile').click();
  await expect(page.getByTestId('code')).toContainText('FROM node:22');
});

test('an unknown binary file is downloaded, not shown as garbage', async ({ page, request }) => {
  await request.post(`/api/upload?${new URLSearchParams({ path: sandbox, name: 'thing.xyz', id: 'binseed01', offset: 0, total: 4 })}`, { data: Buffer.from([0, 1, 2, 3]), headers: { 'Content-Type': 'application/octet-stream' } });
  await open(page);
  const [dl] = await Promise.all([page.waitForEvent('download'), row(page, 'thing.xyz').click()]);
  expect(dl.suggestedFilename()).toBe('thing.xyz');
  await expect(page.locator('dialog')).toHaveCount(0);
});

test('long text files are cut with a note and a way to get the rest', async ({ page, request }) => {
  const lines = Array.from({ length: 6200 }, (_, i) => `line ${i + 1}`).join('\n');
  await seed(request, sandbox, 'long.log', lines);
  await open(page);
  await row(page, 'long.log').click();
  await expect(page.getByTestId('code').locator('.line')).toHaveCount(5000);
  await expect(page.locator('.preview-note')).toContainText('first 5,000 lines');
});

test('videos show a frame of themselves as a thumbnail; broken ones keep the icon', async ({ page, request }) => {
  await open(page);
  // a real 1.5 s red video, recorded by the browser itself
  const b64 = await page.evaluate(async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 160, height: 90 });
    const g = c.getContext('2d');
    const rec = new MediaRecorder(c.captureStream(25), { mimeType: 'video/webm' });
    const chunks = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    const paint = setInterval(() => { g.fillStyle = '#e00000'; g.fillRect(0, 0, 160, 90); }, 20);
    rec.start();
    await new Promise((r) => setTimeout(r, 1500));
    rec.stop();
    await new Promise((r) => { rec.onstop = r; });
    clearInterval(paint);
    const buf = new Uint8Array(await new Blob(chunks).arrayBuffer());
    let bin = '';
    for (const x of buf) bin += String.fromCharCode(x);
    return btoa(bin);
  });
  const video = Buffer.from(b64, 'base64');
  await request.post(`/api/upload?${new URLSearchParams({ path: sandbox, name: 'clip.webm', id: 'seedvideo1', offset: 0, total: video.length })}`,
    { data: video, headers: { 'Content-Type': 'application/octet-stream' } });
  await seed(request, sandbox, 'broken.mp4', 'this is not really a video');
  await page.reload();

  const centre = (img) => img.evaluate((el) => {
    const c = Object.assign(document.createElement('canvas'), { width: el.naturalWidth, height: el.naturalHeight });
    const g = c.getContext('2d');
    g.drawImage(el, 0, 0);
    return [...g.getImageData(c.width >> 1, c.height >> 1, 1, 1).data.slice(0, 3)];
  });
  const thumb = row(page, 'clip.webm').locator('.vthumb img');
  await expect(thumb).toBeVisible({ timeout: 15_000 });
  const [r, gr, bl] = await centre(thumb);
  expect(r).toBeGreaterThan(180); // the frame really is the red video
  expect(gr + bl).toBeLessThan(120);
  await expect(row(page, 'broken.mp4').locator('.badge.kind-video')).toBeVisible();
  await expect(row(page, 'broken.mp4').locator('.vthumb')).toHaveCount(0);

  await page.getByRole('button', { name: 'Switch view' }).click(); // grid: the frame fills the tile, made once and reused
  await expect(row(page, 'clip.webm').locator('.tile .vthumb img')).toBeVisible();
  const box = await row(page, 'clip.webm').locator('.tile .vthumb img').boundingBox();
  const tile = await row(page, 'clip.webm').locator('.tile').boundingBox();
  expect(Math.round(box.width)).toBe(Math.round(tile.width));
  await page.getByRole('button', { name: 'Switch view' }).click();
});

test('plays video and audio inline, and says so when a format cannot play', async ({ page, request }) => {
  await seed(request, sandbox, 'broken.mp4', 'this is not really a video');
  await open(page);
  await row(page, 'broken.mp4').click();
  await expect(page.getByTestId('preview-fail')).toContainText("can't play");
  await expect(page.getByTestId('preview-fail').getByRole('link', { name: 'Download' })).toBeVisible();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const noSidewaysScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.body.scrollWidth <= window.innerWidth);

  test('the menu opens and closes, and the page never scrolls sideways', async ({ page, request }) => {
    await seed(request, sandbox, 'a-very-long-file-name-that-should-be-cut-off-nicely-instead-of-breaking-the-layout.txt', 'x');
    await open(page);
    await expect(page.locator('#sidebar')).not.toBeInViewport();
    await page.getByRole('button', { name: 'Open menu' }).click();
    await expect(page.locator('#sidebar')).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Dark mode' })).toBeVisible();
    await page.locator('#scrim').click({ position: { x: 360, y: 400 } });
    await expect(page.locator('#sidebar')).not.toBeInViewport();
    expect(await noSidewaysScroll(page)).toBe(true);
    await expect(rows(page)).toHaveCount(1);
  });

  test('the + button offers upload, upload folder and new folder', async ({ page, request }) => {
    await open(page);
    await expect(page.locator('#actions-default')).toBeHidden(); // desktop buttons are replaced
    await page.getByRole('button', { name: 'Add files or a folder' }).tap();
    await expect(page.getByRole('menuitem')).toHaveText(['Upload files', 'Upload a folder', 'New folder']);
    await page.getByRole('menuitem', { name: 'New folder' }).tap();
    await page.getByLabel('Folder name').fill('From my phone');
    await page.locator('#dlg-ok').tap();
    await expect(row(page, 'From my phone')).toBeVisible();

    await page.locator('#file-input').setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(5000, 1) });
    await expect(row(page, 'photo.jpg')).toBeVisible();
    expect(await noSidewaysScroll(page)).toBe(true);
  });

  test('selecting shows a bottom action bar that fits the screen', async ({ page, request }) => {
    await seed(request, sandbox, 'one.txt', '1');
    await seed(request, sandbox, 'two.txt', '2');
    await open(page);
    const fab = page.getByRole('button', { name: 'Add files or a folder' });
    await expect(fab).toBeVisible();
    await row(page, 'one.txt').getByRole('checkbox').tap();
    await expect(fab).toBeHidden();
    const bar = page.locator('#actions-selected');
    await expect(bar).toBeVisible();
    const box = await bar.boundingBox();
    expect(box.y + box.height).toBeCloseTo(844, 0); // sits at the bottom edge
    expect(box.x).toBe(0);
    expect(box.width).toBe(390);
    for (const name of ['Download', 'Rename', 'More actions', 'Delete', 'Clear selection']) {
      const b = await bar.getByRole('button', { name, exact: true }).boundingBox();
      expect(b.width, `${name} is easy to tap`).toBeGreaterThanOrEqual(40);
      expect(b.height).toBeGreaterThanOrEqual(40);
    }
    await page.getByRole('button', { name: 'Clear selection' }).tap();
    await expect(bar).toBeHidden();
  });

  test('the ⋯ button on a row opens the actions menu, which fits the screen', async ({ page, request }) => {
    await post(request, '/api/mkdir', { path: sandbox, name: 'folder' });
    await seed(request, sandbox, 'one.txt', '1');
    await open(page);
    await row(page, 'one.txt').getByRole('button', { name: 'More actions for one.txt' }).tap();
    const menu = page.getByTestId('context-menu');
    await expect(menu).toBeVisible();
    const box = await menu.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    await menu.getByRole('menuitem', { name: 'Cut' }).tap();
    await row(page, 'folder').tap();
    await expect(page.getByTestId('breadcrumb')).toContainText('folder');
    await page.getByRole('button', { name: 'Paste here' }).tap();
    await expect(row(page, 'one.txt')).toBeVisible();
    expect((await readDir(request, sandbox)).map((e) => e.name)).toEqual(['folder']);
    expect(await noSidewaysScroll(page)).toBe(true);
  });

  test('filtering, grid view, long names and the viewer all fit', async ({ page, request }) => {
    await seed(request, sandbox, 'very-long-name-'.repeat(8) + '.js', 'const x = "' + 'long '.repeat(80) + '";\n');
    await seed(request, sandbox, 'short.txt', 'x');
    await open(page);
    await page.getByRole('button', { name: 'Show filter' }).tap();
    await page.getByLabel('Filter this folder').fill('short');
    await expect(rows(page)).toHaveCount(1);
    await page.getByLabel('Filter this folder').fill('');
    await page.getByRole('button', { name: 'Switch view' }).tap();
    await expect(page.getByTestId('listing')).toHaveClass(/grid/);
    expect(await noSidewaysScroll(page)).toBe(true);
    await page.locator('[data-testid=row][data-name$=".js"]').tap();
    await expect(page.getByTestId('code')).toContainText('long long');
    // long lines wrap instead of scrolling sideways
    expect(await page.getByTestId('code').evaluate((el) => el.parentElement.scrollWidth <= el.parentElement.clientWidth + 1)).toBe(true);
    expect(await noSidewaysScroll(page)).toBe(true);
  });

  test('grid thumbnails stay inside their tile', async ({ page, request }) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await request.post(`/api/upload?${new URLSearchParams({ path: sandbox, name: 'dot.png', id: 'gridseed1', offset: 0, total: png.length })}`, { data: png, headers: { 'Content-Type': 'application/octet-stream' } });
  await page.addInitScript(() => localStorage.setItem('fm.view', '"grid"'));
  await open(page);
  const tile = row(page, 'dot.png').locator('.tile');
  await expect.poll(() => row(page, 'dot.png').locator('img').evaluate((i) => i.complete)).toBe(true);
  const t = await tile.boundingBox();
  const i = await row(page, 'dot.png').locator('img').boundingBox();
  expect(i.height).toBeLessThanOrEqual(t.height + 0.5);
  expect(i.width).toBeLessThanOrEqual(t.width + 0.5);
});

test('theme and hidden files can be changed from the menu', async ({ page, request }) => {
    await seed(request, sandbox, '.hidden-note', 'x');
    await open(page);
    await expect(rows(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Open menu' }).tap();
    await page.getByRole('button', { name: 'Show hidden files' }).tap();
    await page.locator('#scrim').tap({ position: { x: 360, y: 400 } });
    await expect(row(page, '.hidden-note')).toBeVisible();
    await page.getByRole('button', { name: 'Open menu' }).tap();
    await page.getByRole('button', { name: 'Dark mode' }).tap();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByRole('button', { name: 'Light mode' })).toBeVisible();
  });

  test('the sign-in page fits a phone and does not zoom in on the field', async ({ page }) => {
    await page.goto(process.env.AUTH_URL || 'http://127.0.0.1:4178');
    const input = page.getByLabel('Password');
    await expect(input).toBeVisible();
    expect(await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16); // 16px stops iOS zooming
    expect(await noSidewaysScroll(page)).toBe(true);
  });
});

test.describe('on a tablet', () => {
  test.use({ viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });

  test('uses the drawer menu but keeps the date column', async ({ page, request }) => {
    await seed(request, sandbox, 'report.txt', 'x');
    await open(page);
    await expect(page.locator('#sidebar')).not.toBeInViewport();
    await expect(page.getByRole('button', { name: 'Add files or a folder' })).toBeVisible();
    await expect(row(page, 'report.txt').locator('.modified')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test.describe('on a laptop', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test('shows the sidebar and the desktop buttons, not the phone ones', async ({ page }) => {
    await open(page);
    await expect(page.locator('#sidebar')).toBeInViewport();
    await expect(page.locator('#btn-upload')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add files or a folder' })).toBeHidden();
    await expect(page.getByRole('button', { name: 'Open menu' })).toBeHidden();
  });
});

test('has no console errors while browsing', async ({ page, request }) => {
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  await seed(request, sandbox, 'a.txt', 'a');
  await open(page);
  await row(page, 'a.txt').getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Switch view' }).click();
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(rows(page)).toHaveCount(1);
  expect(errors).toEqual([]);
});

// ---------------------------------------------------------------------------
// Faults found in the December 2026 check
// ---------------------------------------------------------------------------

const png = (page, w, h) => page.evaluate(([w, h]) => { // a real picture of this size
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const g = c.getContext('2d');
  g.fillStyle = '#4f46e5';
  g.fillRect(0, 0, w, h);
  return c.toDataURL('image/png').split(',')[1];
}, [w, h]).then((b) => Buffer.from(b, 'base64'));
const file = (name, body) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(body) });
const item = (page) => page.locator('[data-testid=upload-item]');
const localOnly = () => test.skip(Boolean(process.env.BASE_URL) || process.platform === 'win32' || process.getuid?.() === 0, 'needs the files of a local server');

test('files hidden by the filter are never deleted, moved, copied or downloaded', async ({ page, request }) => {
  for (const n of ['fake.jpg', 'tall-one.txt', 'tall-two.txt']) await seed(request, sandbox, n, n);
  await open(page);
  await row(page, 'fake.jpg').getByRole('checkbox').check();
  await page.getByLabel('Filter this folder').fill('tall');
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByTestId('selection-count')).toBeHidden();
  await row(page, 'tall-one.txt').getByRole('checkbox').check();
  await expect(page.getByTestId('selection-count')).toHaveText('1 selected');
  await page.keyboard.press('ControlOrMeta+c');
  await expect(page.locator('#clip-text')).toHaveText('1 item to copy');
  await page.keyboard.press('ControlOrMeta+x');
  await row(page, 'tall-one.txt').getByRole('checkbox').check();
  await page.keyboard.press('Delete');
  await expect(page.getByRole('heading', { name: 'Delete “tall-one.txt”?' })).toBeVisible();
  await page.locator('#dlg-ok').click();
  await expect(rows(page)).toHaveCount(1);
  expect((await readDir(request, sandbox)).map((e) => e.name).sort()).toEqual(['fake.jpg', 'tall-two.txt']);
});

test('after ticking "Select all" with the mouse the keys still work; also the Mac delete key', async ({ page, request }) => {
  await seed(request, sandbox, 'a.txt', 'a');
  await open(page);
  await page.getByLabel('Select all').click();
  await expect(page.getByTestId('selection-count')).toHaveText('1 selected');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('selection-count')).toBeHidden();
  await page.getByLabel('Select all').click();
  const mac = await page.evaluate(() => /Mac/.test(navigator.platform));
  await page.keyboard.press(mac ? 'Backspace' : 'Delete');
  await expect(page.getByRole('heading', { name: 'Delete “a.txt”?' })).toBeVisible();
});

test('a finished upload keeps the filter, the ticked files and a path being typed', async ({ page, request }) => {
  for (const n of ['aa.txt', 'ab.txt', 'zz.txt']) await seed(request, sandbox, n, '1');
  await open(page);
  await page.route('**/api/upload?*', async (r) => { await new Promise((ok) => setTimeout(ok, 700)); await r.continue(); });
  await page.locator('#file-input').setInputFiles(file('a-new.txt', 'n'));
  await page.getByLabel('Filter this folder').fill('a');
  await row(page, 'aa.txt').getByRole('checkbox').check();
  await expect(row(page, 'a-new.txt')).toBeVisible();
  await expect(page.getByLabel('Filter this folder')).toHaveValue('a');
  await expect(row(page, 'aa.txt')).toHaveClass(/selected/);
  await expect.poll(() => names(page)).not.toContain('zz.txt');
  await page.keyboard.press('ControlOrMeta+l');
  await page.getByLabel('Folder path').fill('/half typed');
  await page.evaluate(() => document.getElementById('btn-refresh').onclick());
  await page.waitForTimeout(300);
  await expect(page.getByLabel('Folder path')).toHaveValue('/half typed');
});

test('the page only says "Uploaded" when the server has the file', async ({ page, request }) => {
  await open(page);
  let tries = 0;
  await page.route('**/api/upload?*', (r) => { tries++; return r.abort(); });
  await page.locator('#file-input').setInputFiles(file('empty.txt', ''));
  await expect.poll(() => tries, { timeout: 10_000 }).toBeGreaterThan(1);
  await expect(item(page)).toHaveAttribute('data-state', 'uploading');
  await expect(item(page)).toContainText('No connection');
  await page.unroute('**/api/upload?*');
  await expect(item(page)).toHaveAttribute('data-state', 'done', { timeout: 10_000 });
  expect((await readDir(request, sandbox)).map((e) => e.name)).toEqual(['empty.txt']);

  // the last piece arrives, but its answer never does
  let lost = false;
  await page.route('**/api/upload?*', async (r) => { if (lost) return r.continue(); lost = true; await r.fetch(); return r.abort(); });
  await page.locator('#file-input').setInputFiles(file('photo.txt', 'hello'));
  await expect(page.locator('[data-testid=upload-item][data-name="photo.txt"]')).toHaveAttribute('data-state', 'done', { timeout: 10_000 });
  expect((await readDir(request, sandbox)).map((e) => e.name).sort()).toEqual(['empty.txt', 'photo.txt']);
});

test('a long break in the connection does not start an upload again from zero', async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem('fm.chunk', '100000'));
  await open(page);
  const offsets = [];
  let down = false;
  await page.route('**/api/upload*', async (r) => {
    if (down) return r.abort();
    const o = new URL(r.request().url()).searchParams.get('offset');
    if (o !== null) offsets.push(Number(o));
    if (offsets.length === 4) down = true;
    return r.continue();
  });
  const data = Buffer.alloc(1_000_000, 'q');
  await page.locator('#file-input').setInputFiles(file('big.bin', data));
  await expect.poll(() => down).toBe(true);
  await expect(item(page)).toContainText('No connection');
  // give up at once instead of after five minutes: move the page's clock
  await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 6 * 60_000; });
  await expect(item(page)).toHaveAttribute('data-state', 'error', { timeout: 15_000 });
  down = false;
  offsets.length = 0;
  offsets.push(-1, -1, -1, -1, -1);
  await page.getByTestId('retry-failed').click();
  await expect(item(page)).toHaveAttribute('data-state', 'done');
  expect(offsets[5]).toBeGreaterThanOrEqual(300_000);
  expect((await download(request, sandbox + sep + 'big.bin')).equals(data)).toBe(true);
});

test('the upload panel tells the truth: cancelled, and the name after "Keep both"', async ({ page, request }) => {
  await seed(request, sandbox, 'small.txt', 'old');
  await open(page);
  await page.locator('#file-input').setInputFiles(file('small.txt', 'new'));
  await page.getByRole('button', { name: 'Keep both' }).click();
  await expect(item(page).locator('.up-name')).toHaveText('small (1).txt');
  await page.route('**/api/upload?*', async (r) => { await new Promise((ok) => setTimeout(ok, 1500)); await r.continue().catch(() => {}); });
  await page.locator('#file-input').setInputFiles(file('c.txt', 'c'));
  await item(page).getByRole('button', { name: 'Cancel c.txt' }).click();
  await expect(page.locator('#uploads-title')).toHaveText('Upload cancelled');
});

test('empty text files, unreadable files and vanished files each get their own message', async ({ page, request }) => {
  localOnly();
  await seed(request, sandbox, 'empty.txt', '');
  for (const n of ['locked.txt', 'locked.png', 'gone.bin', 'also.txt']) await seed(request, sandbox, n, 'x');
  fs.chmodSync(path.join(sandbox, 'locked.txt'), 0);
  fs.chmodSync(path.join(sandbox, 'locked.png'), 0);
  await open(page);
  const body = page.locator('.preview-body');
  await row(page, 'empty.txt').click();
  await expect(body).toHaveText('This file is empty.');
  await page.keyboard.press('Escape');
  for (const n of ['locked.txt', 'locked.png']) {
    await row(page, n).click();
    await expect(page.getByTestId('preview-fail')).toContainText('Permission denied');
    await page.keyboard.press('Escape');
  }
  fs.rmSync(path.join(sandbox, 'gone.bin'));
  await row(page, 'gone.bin').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Download' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'This file is not there any more' })).toBeVisible();

  await page.getByLabel('Select all').check();
  await row(page, 'gone.bin').getByRole('checkbox').uncheck();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('#btn-download').click()]);
  await expect(page.getByRole('alert').filter({ hasText: 'Not in the ZIP' })).toContainText('locked.');
  expect(Object.keys(readZip(fs.readFileSync(await dl.path()))).sort()).toEqual(['also.txt', 'empty.txt']);
});

test('UTF-16 text is readable; binary data in a .txt is not shown as text', async ({ page, request }) => {
  await seed(request, sandbox, 'utf16.txt', Buffer.from('\ufeffhello', 'utf16le'));
  await seed(request, sandbox, 'data.txt', Buffer.from([0, 1, 2, 3, 255]));
  await open(page);
  await row(page, 'utf16.txt').click();
  await expect(page.getByTestId('code')).toHaveText('hello');
  await page.keyboard.press('Escape');
  await row(page, 'data.txt').click();
  await expect(page.getByTestId('preview-fail')).toContainText("isn't text");
});

test('tall and small pictures fit the preview at every screen size', async ({ page, request }) => {
  await open(page);
  await seed(request, sandbox, 'tall.png', await png(page, 1080, 2400));
  await seed(request, sandbox, 'tall.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="2000"><rect width="600" height="2000" fill="red"/></svg>');
  for (const [width, height] of [[1440, 900], [820, 1180], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.reload();
    for (const n of ['tall.png', 'tall.svg']) {
      await row(page, n).click();
      const img = page.locator('.preview-body img');
      await expect.poll(() => img.evaluate((i) => i.naturalHeight)).toBeGreaterThan(0);
      const fits = await img.evaluate((i) => {
        const [a, b] = [i.getBoundingClientRect(), i.parentElement.getBoundingClientRect()];
        return { inside: a.top >= b.top - 1 && a.bottom <= b.bottom + 1, scroll: i.parentElement.scrollHeight - i.parentElement.clientHeight, shape: a.width / a.height - i.naturalWidth / i.naturalHeight };
      });
      expect(fits.inside, `${n} at ${width}`).toBe(true);
      expect(fits.scroll).toBeLessThanOrEqual(1);
      await page.keyboard.press('Escape');
      await expect(page.locator('dialog')).toHaveCount(0);
    }
  }
});

test('Back closes a preview, and stays in the folder', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'inner' });
  for (const n of ['a.txt', 'b.txt']) await seed(request, sandbox + sep + 'inner', n, `text ${n}`);
  await open(page);
  await row(page, 'inner').click();
  await row(page, 'a.txt').click();
  await expect(page.getByTestId('code')).toHaveText('text a.txt');
  await page.goBack();
  await expect(page.getByTestId('preview')).toHaveCount(0);
  await expect(row(page, 'a.txt')).toBeVisible();
  await row(page, 'a.txt').click();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('code')).toHaveText('text b.txt');
  await page.keyboard.press('Escape'); // closed another way: the next Back leaves the folder
  await expect(page.getByTestId('preview')).toHaveCount(0);
  await page.waitForFunction(() => !history.state?.preview);
  await page.goBack();
  await expect(row(page, 'inner')).toBeVisible();
});

test('the keys come back after a click inside a PDF', async ({ page, request }) => {
  await seed(request, sandbox, 'd.pdf', '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 99 99]>>endobj trailer<</Root 1 0 R>>');
  await open(page);
  await row(page, 'd.pdf').click();
  await page.locator('.preview-body iframe').evaluate((f) => f.focus());
  expect(await page.evaluate(() => document.activeElement.tagName)).toBe('IFRAME');
  await page.locator('.preview-title').hover();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('preview')).toHaveCount(0);
});

test('the error screen shows the wrong path, makes nothing elsewhere, and Back leaves it', async ({ page, request }) => {
  await seed(request, sandbox, 'x.txt', 'x');
  await open(page);
  await page.keyboard.press('ControlOrMeta+l');
  await page.getByLabel('Folder path').fill(sandbox + sep + 'nope');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('empty-state')).toContainText("Can't open this folder");
  await expect(page.getByTestId('empty-state')).not.toContainText('null');
  await expect(page.locator('.crumb').last()).toHaveText('nope');
  await expect(page.locator('#btn-newfolder')).toBeDisabled();
  await expect(page.locator('#btn-upload')).toBeDisabled();
  await page.goBack();
  await expect(row(page, 'x.txt')).toBeVisible();
  await expect(page.locator('#btn-newfolder')).toBeEnabled();
  await page.getByLabel('Filter this folder').fill('zzz');
  await expect(page.getByTestId('empty-state')).toHaveText('No matchesNothing in this folder matches "zzz".');
});

test('a wrong address or a link to a deleted folder opens Home and says why', async ({ page }) => {
  await page.goto('/#/100%zz');
  await expect(page.getByRole('alert')).toContainText('not valid');
  await expect(row(page, path.basename(sandbox))).toBeVisible();
  await page.goto('about:blank');
  await page.goto(`/#${encodeURI(sandbox + sep + 'deleted')}`);
  await expect(page.getByRole('alert')).toContainText('deleted: Not found');
  await expect(row(page, path.basename(sandbox))).toBeVisible();
});

test('without a connection the list stays, and a folder that cannot load offers "Try again"', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'inner' });
  await seed(request, sandbox + sep + 'inner', 'in.txt', 'x');
  await open(page);
  await page.route('**/api/list?*', (r) => r.abort());
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByRole('alert')).toContainText('Cannot reach the server');
  await expect(row(page, 'inner')).toBeVisible();
  await row(page, 'inner').click();
  await expect(page.getByTestId('empty-state')).toContainText('Cannot reach the server');
  await page.unroute('**/api/list?*');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(row(page, 'in.txt')).toBeVisible();
});

test('a slow folder does not take over from the one opened after it; folders open at the top', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: '00-slow' });
  await post(request, '/api/mkdir', { path: sandbox, name: '01-fast' });
  await Promise.all([...Array(60)].map((_, i) => seed(request, sandbox, `f${i}.txt`, 'x')));
  await Promise.all([...Array(60)].map((_, i) => seed(request, sandbox + sep + '01-fast', `g${i}.txt`, 'x')));
  await open(page);
  await page.route('**/api/list?*slow*', async (r) => { await new Promise((ok) => setTimeout(ok, 800)); await r.continue(); });
  await row(page, '00-slow').click();
  await page.locator('#content').evaluate((el) => { el.scrollTop = 2000; });
  await row(page, '01-fast').evaluate((el) => el.click());
  await expect(page.locator('.crumb').last()).toHaveText('01-fast');
  expect(await page.locator('#content').evaluate((el) => el.scrollTop)).toBe(0);
  await page.waitForTimeout(1000);
  await expect(page.locator('.crumb').last()).toHaveText('01-fast');
});

test('rename: nothing changed means nothing happens, and a refused name can be corrected', async ({ page, request }) => {
  const name = '  spaced  name .txt';
  await seed(request, sandbox, name, 'x');
  await open(page);
  await rows(page).getByRole('checkbox').check();
  await page.keyboard.press('F2');
  await page.locator('#dlg-ok').click();
  await expect(page.locator('dialog')).toHaveCount(0);
  expect((await readDir(request, sandbox)).map((e) => e.name)).toEqual([name]);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByLabel('Folder name').fill('n'.repeat(256));
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.locator('dialog').getByRole('alert')).toHaveText('Name is too long');
  await expect(page.getByLabel('Folder name')).toHaveValue('n'.repeat(256)); // still there
  await page.getByLabel('Folder name').fill('short');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(row(page, 'short')).toBeVisible();
});

test('deleting a link says that only the link goes', async ({ page }) => {
  localOnly();
  fs.mkdirSync(path.join(sandbox, 'real'));
  fs.symlinkSync(path.join(sandbox, 'real'), path.join(sandbox, 'link'));
  await open(page);
  await row(page, 'link').hover();
  await row(page, 'link').getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('dialog')).toContainText('only the link is deleted');
  await expect(page.locator('dialog')).not.toContainText('everything inside');
  await page.locator('#dlg-ok').click();
  await expect(rows(page)).toHaveCount(1);
  expect(fs.existsSync(path.join(sandbox, 'real'))).toBe(true);
});

test('a cut item that vanished is named, and Paste does not keep failing', async ({ page, request }) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'to' });
  for (const n of ['1.txt', '2.txt', '3.txt']) await seed(request, sandbox, n, n);
  await open(page);
  for (const n of ['1.txt', '2.txt', '3.txt']) await row(page, n).getByRole('checkbox').check();
  await page.keyboard.press('ControlOrMeta+x');
  await post(request, '/api/delete', { paths: [sandbox + sep + '2.txt'] });
  await row(page, 'to').click();
  await page.getByRole('button', { name: 'Paste here' }).click();
  await expect(page.getByRole('alert')).toHaveText('Could not move “2.txt”: Not found');
  await expect.poll(() => names(page)).toEqual(['1.txt', '3.txt']);
  await expect(page.getByTestId('clip-bar')).toBeHidden();
});

test('an empty folder that cannot be made gives a message', async ({ page }) => {
  localOnly();
  fs.mkdirSync(path.join(sandbox, 'ro'), { mode: 0o555 });
  await open(page, sandbox + sep + 'ro');
  await page.evaluate(() => {
    const entry = { isFile: false, name: 'newdir', createReader: () => ({ readEntries: (f) => f([]) }) };
    const e = new Event('drop', { bubbles: true, cancelable: true });
    e.dataTransfer = { types: ['Files'], items: [{ kind: 'file', webkitGetAsEntry: () => entry }], files: [] };
    window.dispatchEvent(e);
  });
  await expect(page.getByRole('alert')).toContainText('Could not make the folder “newdir”: Permission denied');
});

test('a folder with many files opens quickly, and ticking one does not draw it again', async ({ page }) => {
  localOnly();
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(sandbox, `f${i}`), '');
  await open(page);
  await expect(rows(page)).toHaveCount(3000);
  await rows(page).first().evaluate((el) => { el.dataset.mark = 'same'; });
  await rows(page).first().getByRole('checkbox').check();
  await expect(page.locator('[data-mark=same]')).toHaveClass(/selected/);
  await page.locator('#content').evaluate((el) => { el.scrollTop = 90_000; });
  await page.evaluate(() => document.getElementById('btn-refresh').onclick());
  await expect(rows(page)).toHaveCount(3000);
  expect(await page.locator('#content').evaluate((el) => el.scrollTop), 'a refresh keeps the place').toBe(90_000);
});

/** A folder "in" and the folder around it, both with an x.txt; the page came from the outer one and shows "in". */
const twoFolders = async (page, request) => {
  await post(request, '/api/mkdir', { path: sandbox, name: 'in' });
  await seed(request, sandbox, 'x.txt', 'outer');
  await seed(request, sandbox + sep + 'in', 'x.txt', 'inner');
  await open(page);
  await row(page, 'in').click();
  await expect(page).toHaveURL(/in$/);
  await expect(row(page, 'x.txt')).toContainText('5 B');
};
const content = async (request, ...at) => (await download(request, [sandbox, ...at].join(sep))).toString();
/** Makes the server answer slowly about one folder. */
const slowly = (page, dir) => page.route((u) => u.pathname === '/api/list' && u.searchParams.get('path') === dir, async (r) => {
  await new Promise((ok) => setTimeout(ok, 1200));
  await r.continue().catch(() => {});
});

test('Back closes the menu of an item at once, also when the other folder is slow', async ({ page, request }) => {
  await twoFolders(page, request);
  for (const where of [row(page, 'x.txt'), page.locator('#content')]) {
    await where.click({ button: 'right', position: { x: 200, y: 20 } });
    await expect(page.getByTestId('context-menu')).toBeVisible();
    await slowly(page, sandbox);
    await page.goBack();
    await expect(page.getByTestId('context-menu')).toHaveCount(0, { timeout: 700 });
    await expect(row(page, 'in')).toBeVisible();
    // opened while the next folder is still loading: gone when that folder appears
    await slowly(page, sandbox + sep + 'in');
    await row(page, 'in').click();
    await row(page, 'x.txt').click({ button: 'right' });
    await expect(page.getByTestId('context-menu')).toBeVisible();
    await expect(page).toHaveURL(/in$/);
    await expect(page.getByTestId('context-menu')).toHaveCount(0);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

// The menu closes on Back, so the test keeps hold of an entry and presses it later: it must still mean the folder it was made for
for (const [label, check] of Object.entries({
  Delete: async (page, request) => {
    await page.locator('#dlg-ok').click();
    await expect.poll(async () => (await readDir(request, sandbox + sep + 'in')).length).toBe(0);
  },
  Rename: async (page, request) => {
    await page.getByLabel('New name').fill('new.txt');
    await page.locator('#dlg-ok').click();
    await expect.poll(async () => (await readDir(request, sandbox + sep + 'in')).map((e) => e.name)).toEqual(['new.txt']);
  },
  Duplicate: async (page, request) => {
    await expect.poll(async () => (await readDir(request, sandbox + sep + 'in')).map((e) => e.name).sort()).toEqual(['x (1).txt', 'x.txt']);
  },
  Copy: async (page, request) => {
    await post(request, '/api/mkdir', { path: sandbox, name: 'to' });
    await page.getByRole('button', { name: 'Refresh' }).click();
    await row(page, 'to').click();
    await page.getByRole('button', { name: 'Paste here' }).click();
    await expect(row(page, 'x.txt')).toBeVisible();
    expect(await content(request, 'to', 'x.txt')).toBe('inner');
    expect(await content(request, 'in', 'x.txt')).toBe('inner');
  },
  Cut: async (page, request) => {
    await post(request, '/api/mkdir', { path: sandbox, name: 'to' });
    await page.getByRole('button', { name: 'Refresh' }).click();
    await row(page, 'to').click();
    await page.getByRole('button', { name: 'Paste here' }).click();
    await expect(row(page, 'x.txt')).toBeVisible();
    expect(await content(request, 'to', 'x.txt')).toBe('inner');
    expect(await readDir(request, sandbox + sep + 'in')).toEqual([]);
  },
  Download: async (page, request, came) => {
    expect(fs.readFileSync(await (await came).path(), 'utf8')).toBe('inner');
  },
  Open: async (page) => {
    await expect(page.getByTestId('code')).toHaveText('inner');
  },
  'Copy path': async (page) => {
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe([sandbox, 'in', 'x.txt'].join(sep));
  },
})) {
  test(`a menu works on the folder it was opened on: ${label}`, async ({ page, request, context, browserName }) => {
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    else test.skip(label === 'Copy path', 'only Chrome lets a test read the clipboard');
    await twoFolders(page, request);
    await row(page, 'x.txt').click({ button: 'right' });
    const entry = await page.getByRole('menuitem', { name: new RegExp(`^${label}(?! path)`) }).elementHandle();
    await page.goBack();
    await expect(row(page, 'in')).toBeVisible();
    const came = label === 'Download' ? page.waitForEvent('download') : null;
    await entry.evaluate((el) => el.click());
    await check(page, request, came);
    expect(await content(request, 'x.txt'), 'the file with the same name in the other folder is untouched').toBe('outer');
  });
}

test('the menu of the empty space works on the folder it was opened on: Paste, New folder, Upload', async ({ page, request }) => {
  await twoFolders(page, request);
  await seed(request, sandbox, 'clip.txt', 'c');
  await page.goBack();
  await expect(row(page, 'clip.txt')).toBeVisible();
  await row(page, 'clip.txt').getByRole('checkbox').check();
  await page.keyboard.press('ControlOrMeta+c');
  await row(page, 'in').click();
  await expect(page).toHaveURL(/in$/);
  await page.locator('#content').click({ button: 'right', position: { x: 300, y: 300 } });
  const [paste, make, upload] = await Promise.all(['Paste', 'New folder', 'Upload files'].map((n) => page.getByTestId('context-menu').getByRole('menuitem', { name: n }).elementHandle()));
  await page.goBack();
  await expect(row(page, 'clip.txt')).toBeVisible();
  await paste.evaluate((el) => el.click());
  await expect.poll(async () => (await readDir(request, sandbox + sep + 'in')).map((e) => e.name).sort()).toEqual(['clip.txt', 'x.txt']);
  await make.evaluate((el) => el.click());
  await page.getByLabel('Folder name').fill('made');
  await page.locator('#dlg-ok').click();
  await expect(page.locator('dialog')).toHaveCount(0);
  const chooser = page.waitForEvent('filechooser');
  await upload.evaluate((el) => el.click());
  await (await chooser).setFiles({ name: 'up.txt', mimeType: 'text/plain', buffer: Buffer.from('u') });
  await expect.poll(async () => (await readDir(request, sandbox + sep + 'in')).map((e) => e.name).sort()).toEqual(['clip.txt', 'made', 'up.txt', 'x.txt']);
  expect((await readDir(request, sandbox)).map((e) => e.name).sort()).toEqual(['clip.txt', 'in', 'x.txt']);
});

test('paste, new folder and upload wait for a folder that is still opening', async ({ page, request }) => {
  for (const n of ['a', 'b', 'c', 'd']) await post(request, '/api/mkdir', { path: sandbox, name: n });
  await seed(request, sandbox, '1.txt', '1');
  const at = (n) => sandbox + sep + n;
  const inside = async (n) => (await readDir(request, at(n))).map((e) => e.name);
  await open(page);
  await row(page, '1.txt').getByRole('checkbox').check();
  await page.keyboard.press('ControlOrMeta+c');

  await slowly(page, at('a'));
  await row(page, 'a').click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.locator('.toast').filter({ hasText: 'Waiting for the folder' })).toBeVisible();
  await expect(row(page, '1.txt')).toBeVisible();
  await expect(page).toHaveURL(/a$/);
  await expect.poll(() => inside('a')).toEqual(['1.txt']);

  await open(page);
  await slowly(page, at('b'));
  await row(page, 'b').click();
  await page.locator('#btn-newfolder').click();
  await page.getByLabel('Folder name').fill('made');
  await page.locator('#dlg-ok').click();
  await expect.poll(() => inside('b')).toEqual(['made']);

  await open(page);
  await slowly(page, at('c'));
  await row(page, 'c').click();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#btn-upload').click();
  await (await chooser).setFiles({ name: 'up.txt', mimeType: 'text/plain', buffer: Buffer.from('u') });
  await expect.poll(() => inside('c')).toEqual(['up.txt']);
  expect((await readDir(request, sandbox)).map((e) => e.name).sort()).toEqual(['1.txt', 'a', 'b', 'c', 'd']);

  // the folder cannot be opened after all: nothing is pasted anywhere
  await open(page);
  await row(page, '1.txt').getByRole('checkbox').check();
  await page.keyboard.press('ControlOrMeta+c');
  await page.route((u) => u.searchParams.get('path') === at('d'), async (r) => {
    await new Promise((ok) => setTimeout(ok, 500));
    await r.fulfill({ status: 403, json: { error: 'Permission denied' } });
  });
  await row(page, 'd').click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.getByRole('alert')).toHaveText('Open a folder first');
  expect((await readDir(request, sandbox)).length).toBe(5);
  expect(await inside('d')).toEqual([]);
});

test('Back and Forward again while a folder is slow: the page stays with its address', async ({ page, request }) => {
  await twoFolders(page, request);
  await slowly(page, sandbox);
  await page.goBack();
  await page.goForward();
  await page.waitForTimeout(1800);
  await expect(page).toHaveURL(/in$/);
  await expect(page.locator('.crumb').last()).toHaveText('in');
});

test('Enter on a row opens that file, not the one before it', async ({ page, request }) => {
  for (const n of ['a.txt', 'b.txt', 'c.txt']) await seed(request, sandbox, n, `this is ${n}`);
  await open(page);
  for (const n of ['b.txt', 'a.txt']) {
    await row(page, n).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('code')).toHaveText(`this is ${n}`);
    await page.waitForTimeout(150);
    await expect(page.locator('.preview-title strong')).toHaveText(n);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('preview')).toHaveCount(0);
  }
});

test('the copy and cut keys work after a Shift-click; marked text elsewhere is copied as text', async ({ page, request }) => {
  for (const n of ['1.txt', '2.txt', '3.txt']) await seed(request, sandbox, n, `text of ${n}`);
  await open(page);
  // Firefox marks the text of the rows on a Shift-click. Other browsers do not, so mark some first.
  const range = async () => {
    await row(page, '1.txt').getByRole('checkbox').click();
    await page.evaluate(() => getSelection().selectAllChildren(document.getElementById('listing')));
    await row(page, '3.txt').getByRole('checkbox').click({ modifiers: ['Shift'] });
    await expect(page.getByTestId('selection-count')).toHaveText('3 selected');
  };
  for (const [key, text] of [['c', '3 items to copy'], ['x', '3 items to move']]) {
    await range();
    await page.keyboard.press(`ControlOrMeta+${key}`);
    await expect(page.locator('#clip-text')).toHaveText(text);
  }
  await page.getByRole('button', { name: 'Cancel paste' }).click();

  const copied = () => page.evaluate(() => new Promise((ok) => { document.addEventListener('copy', () => setTimeout(ok, 0, getSelection().toString()), { once: true }); }));
  await range(); // files are ticked, then a text on the page is marked: the browser copies the text
  await page.evaluate(() => getSelection().selectAllChildren(document.getElementById('status')));
  let text = copied();
  await page.keyboard.press('ControlOrMeta+c');
  expect(await text).toContain('3 files');
  await expect(page.getByTestId('clip-bar')).toBeHidden();

  await page.getByLabel('Filter this folder').fill('txt');
  await page.getByLabel('Filter this folder').selectText();
  text = copied();
  await page.keyboard.press('ControlOrMeta+c');
  await text;
  await expect(page.getByTestId('clip-bar')).toBeHidden();

  await row(page, '2.txt').click();
  await page.getByTestId('code').selectText();
  text = copied();
  await page.keyboard.press('ControlOrMeta+c');
  expect(await text).toContain('text of 2.txt');
  await expect(page.getByTestId('clip-bar')).toBeHidden();
});

test.describe('small screens', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('breadcrumbs are never cut in the middle: the first ones go behind "…"', async ({ page, request }) => {
    const deep = ['holiday pictures', 'summer in the mountains', 'day one'];
    await post(request, '/api/mkdir', { path: sandbox, name: deep.join('/'), parents: true });
    await open(page, [sandbox, ...deep].join(sep));
    const box = await page.locator('#crumbs').boundingBox();
    for (const c of await page.locator('.crumb').all()) expect((await c.boundingBox()).x).toBeGreaterThanOrEqual(box.x);
    await expect(page.locator('.crumb').last()).toHaveText('day one');
    await page.getByRole('button', { name: 'Folders above' }).click();
    await page.getByRole('menuitem', { name: path.basename(sandbox) }).click();
    await expect(row(page, 'holiday pictures')).toBeVisible();
  });

  test('Escape closes the menu and the + sheet; Back closes a preview', async ({ page, request }) => {
    await seed(request, sandbox, 'a.txt', 'a');
    await open(page);
    await page.getByRole('button', { name: 'Open menu' }).click();
    await expect(page.locator('#sidebar')).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(page.locator('#sidebar')).not.toBeInViewport();
    await page.getByRole('button', { name: 'Add files or a folder' }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('#sheet')).toBeHidden();
    await row(page, 'a.txt').click();
    await expect(page.getByTestId('preview')).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId('preview')).toHaveCount(0);
    await expect(row(page, 'a.txt')).toBeVisible();
  });

  test('Back closes the drawer, the + sheet and the ⋯ menu', async ({ page, request }) => {
    for (const [width, height] of [[390, 844], [820, 1180]]) {
      await page.setViewportSize({ width, height });
      if (width === 390) await twoFolders(page, request);
      for (const [button, thing] of [['Open menu', '#scrim'], ['Add files or a folder', '#sheet'], ['More actions for x.txt', '.ctx-menu']]) {
        await open(page, sandbox);
        await row(page, 'in').click();
        await expect(page).toHaveURL(/in$/);
        await page.getByRole('button', { name: button }).click();
        await expect(page.locator(thing)).toBeVisible();
        await page.goBack();
        await expect(page.locator(thing)).toBeHidden();
        await expect(row(page, 'in')).toBeVisible();
      }
    }
  });

  test('the tick is visible in the grid, light and dark', async ({ page, request }) => {
    for (const n of ['a.png', 'b.txt']) await seed(request, sandbox, n, 'x');
    await open(page);
    await page.getByRole('button', { name: 'Switch view' }).click();
    await row(page, 'a.png').getByRole('checkbox').check();
    const colour = (n) => row(page, n).getByRole('checkbox').evaluate((el) => getComputedStyle(el).backgroundColor);
    const accent = () => page.locator('#btn-download').evaluate((el) => getComputedStyle(el).backgroundColor);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await expect.poll(() => colour('a.png')).toBe(await accent());
      expect(await colour('b.txt')).not.toBe(await accent());
    }
  });

  test('in a tablet grid the buttons do not cover the picture', async ({ page, request }) => {
    await page.setViewportSize({ width: 820, height: 1180 });
    await seed(request, sandbox, 'a.png', 'x');
    await open(page);
    await page.getByRole('button', { name: 'Switch view' }).click();
    await expect(row(page, 'a.png').locator('.row-actions button:visible')).toHaveCount(1);
    await row(page, 'a.png').getByRole('button', { name: 'More actions' }).click();
    await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
  });
});
