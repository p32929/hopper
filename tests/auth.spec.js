// Password screen, sign out and the 5-wrong-tries block, in a real browser.
const { test, expect } = require('@playwright/test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const URL = process.env.AUTH_URL || 'http://127.0.0.1:4178';
const PASSWORD = process.env.AUTH_PASSWORD || 'open sesame';
let n = 0;

// Every test is a different visitor (own address), so blocking one never affects another.
test.beforeEach(async ({ context }) => {
  n += 1;
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': `10.9.${Math.floor(n / 250)}.${(n % 250) + 1}` });
});
test.use({ baseURL: URL });

const fill = async (page, pw) => {
  await page.getByLabel('Password').fill(pw);
  await page.getByRole('button', { name: 'Unlock' }).click();
};

test('asks for the password first and shows nothing else', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hopper' })).toBeVisible();
  await expect(page.getByLabel('Password')).toBeFocused();
  await expect(page.getByTestId('listing')).toHaveCount(0);
  await expect(page).toHaveTitle(/Sign in/);
});

test('a wrong password says how many tries are left; the right one opens the app', async ({ page }) => {
  await page.goto('/');
  await fill(page, 'wrong one');
  await expect(page.getByRole('alert')).toHaveText('Wrong password. 4 tries left.');
  await expect(page.getByLabel('Password')).toHaveValue('');
  await fill(page, 'wrong two');
  await expect(page.getByRole('alert')).toHaveText('Wrong password. 3 tries left.');

  await fill(page, PASSWORD);
  await expect(page.getByTestId('breadcrumb')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();

  await page.reload(); // stays signed in
  await expect(page.getByTestId('breadcrumb')).toBeVisible();
});

test('sign out brings the password screen back', async ({ page }) => {
  await page.goto('/');
  await fill(page, PASSWORD);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByLabel('Password')).toBeVisible();
  await page.goBack().catch(() => {});
  await page.reload();
  await expect(page.getByLabel('Password')).toBeVisible();
});

test('a deep link asks for the password, then opens that folder', async ({ page }) => {
  await page.goto('/#/');
  await fill(page, PASSWORD);
  await expect(page.getByTestId('breadcrumb')).toBeVisible();
  await expect(page).toHaveURL(/#\//);
});

test('five wrong passwords block this browser, and it stays blocked', async ({ page, context }) => {
  await page.goto('/');
  for (let i = 4; i >= 1; i--) {
    await fill(page, `bad ${i}`);
    await expect(page.getByRole('alert')).toContainText(`${i} ${i === 1 ? 'try' : 'tries'} left`);
  }
  await fill(page, 'bad 5');
  await expect(page.getByRole('heading', { name: 'Access blocked' })).toBeVisible();

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Access blocked' })).toBeVisible();

  // even a fresh browser window on the same address is blocked
  const second = await context.browser().newContext({ extraHTTPHeaders: { 'X-Forwarded-For': `10.9.${Math.floor(n / 250)}.${(n % 250) + 1}` } });
  const other = await second.newPage();
  await other.goto(URL + '/');
  await expect(other.getByRole('heading', { name: 'Access blocked' })).toBeVisible();
  await second.close();
});

test('signed out while the page is open: it asks again, and what was typed is not lost', async ({ page, context }) => {
  await page.goto('/');
  await fill(page, PASSWORD);
  await expect(page.getByTestId('breadcrumb')).toBeVisible();
  await page.getByRole('button', { name: 'New folder' }).click();
  const name = `typed ${Date.now()}`;
  await page.getByLabel('Folder name').fill(name);
  await context.clearCookies({ name: /^fm_session/ }); // as if signed out in another tab
  await page.getByRole('button', { name: 'Create' }).click();
  const again = page.getByTestId('sign-in-again');
  await expect(again).toContainText('Your sign-in has ended');
  await page.keyboard.press('Escape');
  await expect(again).toBeVisible();
  await again.getByLabel('Password').fill('wrong');
  await again.getByRole('button', { name: 'Unlock' }).click();
  await expect(again.getByRole('alert')).toContainText('4 tries left');
  await again.getByLabel('Password').fill(PASSWORD);
  await again.getByRole('button', { name: 'Unlock' }).click();
  const made = page.locator(`[data-testid=row][data-name="${name}"]`);
  await expect(made).toBeVisible();
  const at = await made.getAttribute('data-path');
  await page.evaluate((p) => fetch('/api/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: [p] }) }), at);
});

test('a server restart in the middle of an upload: sign in again, and it goes on', async ({ page }) => {
  test.skip(Boolean(process.env.AUTH_URL), 'starts its own server');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fm-restart-')));
  const port = 4179;
  const start = async () => {
    const proc = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', FM_ROOT: root, FM_PASSWORD: PASSWORD } });
    await new Promise((resolve, reject) => { proc.stdout.once('data', resolve); proc.once('exit', reject); });
    return proc;
  };
  let server = await start();
  try {
    await page.addInitScript(() => localStorage.setItem('fm.chunk', '100000'));
    await page.goto(`http://127.0.0.1:${port}/`);
    await fill(page, PASSWORD);
    await expect(page.getByTestId('breadcrumb')).toBeVisible();
    await page.route('**/api/upload?*', async (r) => { await new Promise((ok) => setTimeout(ok, 100)); await r.continue().catch(() => {}); });
    const data = Buffer.alloc(2_000_000, 'r');
    await page.locator('#file-input').setInputFiles({ name: 'r.bin', mimeType: 'application/octet-stream', buffer: data });
    await expect.poll(() => fs.readdirSync(root).map((f) => fs.statSync(path.join(root, f)).size)[0] || 0).toBeGreaterThan(200_000);
    server.kill();
    await new Promise((r) => server.once('exit', r));
    server = await start();
    const again = page.getByTestId('sign-in-again');
    await expect(again).toBeVisible({ timeout: 15_000 });
    await again.getByLabel('Password').fill(PASSWORD);
    await again.getByRole('button', { name: 'Unlock' }).click();
    await expect(page.locator('[data-testid=upload-item]')).toHaveAttribute('data-state', 'done', { timeout: 15_000 });
    expect(fs.readdirSync(root)).toEqual(['r.bin']); // no second copy, no leftover
    expect(fs.readFileSync(path.join(root, 'r.bin')).equals(data)).toBe(true);
  } finally {
    server.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('signed out in another tab: after the password the file opens by itself, whatever kind it is', async ({ page, context }) => {
  await page.goto('/');
  await fill(page, PASSWORD);
  await expect(page.getByTestId('breadcrumb')).toBeVisible();
  const later = new Set(['p.png', 'v.webm']); // no thumbnails of these yet, or the browser would show the files from its memory
  await page.route('**/api/download?*', (r) => ([...later].some((n) => r.request().url().includes(n)) ? r.abort() : r.continue()));
  const dir = await page.evaluate(async () => {
    const { home } = await (await fetch('/api/info')).json();
    const made = await (await fetch('/api/mkdir', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: home, name: `fm-again-${Date.now()}` }) })).json();
    const c = Object.assign(document.createElement('canvas'), { width: 40, height: 40 });
    const png = await new Promise((r) => { c.getContext('2d').fillRect(0, 0, 40, 40); c.toBlob(r); });
    const rec = new MediaRecorder(c.captureStream(25)); // a real, short video
    const chunks = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    const paint = setInterval(() => c.getContext('2d').fillRect(0, 0, 40, 40), 20);
    rec.start();
    await new Promise((r) => setTimeout(r, 600));
    await new Promise((r) => { rec.onstop = r; rec.stop(); });
    clearInterval(paint);
    const wav = new DataView(new ArrayBuffer(44 + 8000)); // one second of silence
    const word = (at, w) => [...w].forEach((l, i) => wav.setUint8(at + i, l.charCodeAt(0)));
    word(0, 'RIFF'); wav.setUint32(4, 8036, true); word(8, 'WAVEfmt '); wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
    wav.setUint32(24, 8000, true); wav.setUint32(28, 8000, true); wav.setUint16(32, 1, true); wav.setUint16(34, 8, true); word(36, 'data'); wav.setUint32(40, 8000, true);
    const files = { 'n.txt': 'my notes', 'p.png': png, 'v.webm': new Blob(chunks), 's.wav': wav.buffer, 'd.pdf': '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>' };
    for (const [name, body] of Object.entries(files)) {
      await fetch(`/api/upload?${new URLSearchParams({ path: made.path, name, id: `again-${name.replace('.', '-')}`, offset: 0, total: new Blob([body]).size })}`, { method: 'POST', body });
    }
    location.hash = encodeURI(made.path);
    return made.path;
  });
  const opened = {
    'n.txt': () => expect(page.getByTestId('code')).toHaveText('my notes'),
    'p.png': () => expect.poll(() => page.locator('.preview-body img').evaluate((el) => el.naturalWidth)).toBe(40),
    'v.webm': () => expect.poll(() => page.locator('.preview-body video').evaluate((el) => el.readyState)).toBeGreaterThan(0),
    's.wav': () => expect.poll(() => page.locator('.preview-body audio').evaluate((el) => el.readyState)).toBeGreaterThan(0),
    'd.pdf': async () => {
      await expect(page.locator('.preview-body iframe')).toBeVisible();
      expect(await page.evaluate(async () => (await fetch(document.querySelector('.preview-body iframe').src)).headers.get('content-type'))).toBe('application/pdf');
    },
  };
  for (const [name, check] of Object.entries(opened)) {
    const file = page.locator(`[data-testid=row][data-name="${name}"]`);
    await expect(file).toBeVisible();
    await context.clearCookies({ name: /^fm_session/ });
    if (name === 'p.png') await expect(file.locator('.badge')).toBeVisible();
    later.delete(name);
    await file.click();
    const again = page.getByTestId('sign-in-again');
    await expect(again, name).toBeVisible();
    await again.getByLabel('Password').fill(PASSWORD);
    await again.getByRole('button', { name: 'Unlock' }).click();
    await expect(again).toHaveCount(0);
    await check();
    await expect(page.getByTestId('preview-fail')).toHaveCount(0);
    if (name === 'p.png') await expect(file.locator('img')).toHaveCount(1); // and the thumbnail is there now
    await page.getByRole('button', { name: 'Close preview' }).click();
    await expect(page.getByTestId('preview')).toHaveCount(0);
  }
  await page.evaluate((p) => fetch('/api/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: [p] }) }), dir);
});
