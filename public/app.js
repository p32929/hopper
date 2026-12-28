(() => {
  'use strict';

  // ------------------------------------------------------------------
  // Tiny helpers
  // ------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);

  /** h('div', {class: 'x', onclick: fn}, 'text', childNode) — builds DOM without innerHTML. */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'data') Object.assign(el.dataset, v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c === undefined || c === null || c === false) continue;
      el.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function icon(name, cls) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', cls ? `ic ${cls}` : 'ic');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }

  function setIcon(button, name) {
    button.querySelector('use').setAttribute('href', `#i-${name}`);
  }

  function formatSize(bytes) {
    if (bytes === null || bytes === undefined) return '—';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let n = bytes / 1024;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n >= 100 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`;
  }

  function formatDate(ms) {
    if (!ms) return '—';
    const d = new Date(ms);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleString(undefined, sameYear
      ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
      : { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function formatDuration(sec) {
    if (!isFinite(sec) || sec < 0) return '';
    if (sec < 60) return `${Math.ceil(sec)}s`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m ${Math.ceil(sec % 60)}s`;
    return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  }

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const store = {
    get: (k, d) => { try { return JSON.parse(localStorage.getItem(`fm.${k}`)) ?? d; } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem(`fm.${k}`, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  function toast(message, type = 'info') {
    const el = h('div', { class: `toast ${type}`, role: type === 'error' ? 'alert' : 'status' }, message);
    $('toasts').append(el);
    setTimeout(() => el.remove(), type === 'error' ? 6000 : 3500);
  }

  async function api(url, options = {}) {
    const init = { ...options };
    if (init.json !== undefined) {
      init.method = init.method || 'POST';
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(init.json);
      delete init.json;
    }
    let res;
    const began = Date.now();
    try {
      res = await fetch(url, init);
    } catch {
      throw Object.assign(new Error('Cannot reach the server'), { network: true });
    }
    const data = await res.json().catch(() => ({}));
    if (data.blocked) { location.reload(); throw Object.assign(new Error(data.error), { status: res.status }); }
    if (res.status === 401) { await signInAgain(began); return api(url, options); }
    if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, data });
    return data;
  }

  // The sign-in can end while the page is open (signed out in another tab, server restarted). Ask for the password
  // on top of the page, so that uploads and whatever was being typed are still there afterwards.
  let signingIn = null;
  let signedInAt = 0;
  function signInAgain(began) {
    if (began < signedInAt) return Promise.resolve(); // that request was sent before the new sign-in: just try it again
    signingIn ??= dialog((close) => {
      const input = h('input', { type: 'password', id: 'again-input', autocomplete: 'current-password', 'aria-label': 'Password' });
      const error = h('div', { class: 'error-text', role: 'alert' });
      return h('form', {
        method: 'dialog', 'data-testid': 'sign-in-again',
        onsubmit: async (e) => {
          e.preventDefault();
          if (!input.value) { error.textContent = 'Please enter the password.'; return; }
          try {
            const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: input.value }) });
            const data = await res.json().catch(() => ({}));
            if (res.ok) { signedInAt = Date.now(); close(true); return; }
            if (data.blocked) { location.reload(); return; }
            error.textContent = data.error || 'Something went wrong.';
            input.value = '';
          } catch { error.textContent = 'Cannot reach the server.'; }
          input.focus();
        },
      },
      h('h2', {}, 'Please sign in again'),
      h('p', {}, 'Your sign-in has ended: you signed out in another tab, or the server was restarted. Enter the password to go on where you were.'),
      input, error,
      h('div', { class: 'dlg-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => close(false) }, 'Leave this page'),
        h('button', { class: 'btn primary', type: 'submit' }, 'Unlock')));
    }, 'sticky').then((ok) => {
      if (ok) { // thumbnails that were refused get another chance
        for (const [key, src] of videoThumbs) if (!src) videoThumbs.delete(key);
        if (S.path) refresh();
        return;
      }
      location.reload();
      throw Object.assign(new Error('You are signed out'), { signedOut: true });
    }).finally(() => { signingIn = null; });
    return signingIn;
  }

  const qs = (obj) => new URLSearchParams(obj).toString();
  const downloadUrl = (p, inline) => `/api/download?${qs(inline ? { path: p, inline: 1 } : { path: p })}`;

  // ------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------
  const S = {
    info: null,
    path: null,
    parent: null,
    sep: '/',
    entries: [],
    selected: new Set(),
    lastChecked: null,
    view: store.get('view', 'list'),
    sort: store.get('sort', { key: 'name', dir: 1 }),
    showHidden: store.get('hidden', false),
    filter: '',
    error: null,
    clip: null, // { op: 'copy' | 'move', dir, entries } waiting to be pasted
  };

  const join = (dir, name) => (dir.endsWith(S.sep) ? dir + name : dir + S.sep + name);
  const isHidden = (e) => e.name.startsWith('.');

  // Made once: creating these rules for every comparison makes big folders slow
  const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const byNameExact = new Intl.Collator();

  function visibleEntries() {
    const f = S.filter.trim().toLowerCase();
    const { key, dir } = S.sort;
    return S.entries
      .filter((e) => (S.showHidden || !isHidden(e)) && (!f || e.name.toLowerCase().includes(f)))
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        let r;
        if (key === 'size') r = (a.size ?? -1) - (b.size ?? -1);
        else if (key === 'modified') r = (a.modified ?? 0) - (b.modified ?? 0);
        else r = byName.compare(a.name, b.name);
        return (r || byNameExact.compare(a.name, b.name)) * dir;
      });
  }

  // Only what is on screen: nothing may happen to a file that the filter is hiding
  const selectedEntries = () => (S.selected.size ? visibleEntries().filter((e) => S.selected.has(e.name)) : []);

  // ------------------------------------------------------------------
  // Navigation
  // ------------------------------------------------------------------
  const hashFor = (p) => `#${encodeURI(p).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
  /** The folder in the page address, or null when there is none or it is not a valid address. */
  const pathFromHash = () => {
    try { return location.hash.length > 1 ? decodeURIComponent(location.hash.slice(1)) : null; } catch { return null; }
  };

  let loads = 0; // the newest request wins: a slow folder must not replace the one opened after it
  let opening = null;
  let leaving = null; // closing a preview steps back in the history: wait for that before going somewhere

  async function load(target, { push = false, keep = false } = {}) {
    const turn = ++loads;
    let data;
    let error;
    try {
      data = await api(`/api/list?${qs({ path: target })}`);
    } catch (err) { error = err; }
    if (leaving) await leaving;
    if (turn !== loads) return;
    if (!keep) closeMenus(); // they were about the folder that was shown until now
    if (error && keep && error.network && !S.error) {
      toast('Cannot reach the server. This list may be out of date.', 'error');
      return;
    }
    S.path = data ? data.path : target;
    S.parent = data ? data.parent : null;
    S.sep = data ? data.sep : S.sep;
    S.entries = data ? data.entries : [];
    S.error = error ? { message: error.message, network: error.network } : null;
    if (keep && data) {
      const names = new Set(S.entries.map((e) => e.name));
      S.selected = new Set([...S.selected].filter((n) => names.has(n)));
    } else {
      S.selected.clear();
      S.lastChecked = null;
      S.filter = '';
      $('search').value = '';
    }
    if (data) store.set('path', S.path);
    if (push && pathFromHash() !== S.path) location.hash = hashFor(S.path);
    document.title = `${S.path.split(S.sep).filter(Boolean).pop() || S.path} · Hopper`;
    render({ keep });
    if (!keep) $('content').scrollTop = 0;
  }

  async function navigate(target, { push = true } = {}) {
    const mine = opening = load(target, { push });
    mine.byAddress = !push;
    try { await mine; } finally { if (opening === mine) opening = null; }
  }

  /**
   * The folder to paste, upload or make a folder in, for buttons and keys. While another folder is still opening,
   * that is the one: wait until it is there. null (and a message): it cannot be opened.
   */
  async function folderToUse() {
    const slow = setTimeout(toast, 400, 'Waiting for the folder to open…');
    while (opening) await opening;
    clearTimeout(slow);
    if (S.path && !S.error) return S.path;
    toast('Open a folder first', 'error');
    return null;
  }

  /** What is in a folder. */
  const entriesOf = async (dir) => (dir === S.path && !S.error ? S.entries : (await api(`/api/list?${qs({ path: dir })}`)).entries);

  /** Reads this folder again; the filter, the ticked files and the scroll position stay. */
  const refresh = () => opening || load(S.path, { keep: true });
  const refreshIf = (dir) => (S.path === dir ? refresh() : undefined);

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------
  function render({ keep = false } = {}) {
    renderPlaces();
    if (!(keep && $('crumbs').classList.contains('editing'))) renderCrumbs(); // someone is typing a path there
    renderHead();
    renderList();
    renderActions();
    renderClip();
    renderStatus();
    $('btn-up').disabled = !S.parent;
    for (const id of ['btn-upload', 'btn-upload-folder', 'btn-newfolder', 'fab']) $(id).disabled = Boolean(S.error);
    $('content').classList.toggle('is-grid', S.view === 'grid');
    setIcon($('btn-view'), S.view === 'grid' ? 'list' : 'grid');
    $('btn-hidden').classList.toggle('on', S.showHidden);
    $('side-hidden').classList.toggle('on', S.showHidden);
    $('side-theme').querySelector('span').textContent = document.documentElement.dataset.theme === 'dark' ? 'Light mode' : 'Dark mode';
    setIcon($('btn-theme'), document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon');
  }

  function renderPlaces() {
    const nav = $('places');
    nav.replaceChildren();
    for (const p of S.info.places) {
      const active = S.path === p.path;
      nav.append(h('button', {
        class: `place${active ? ' active' : ''}`,
        data: { path: p.path },
        'aria-current': active ? 'page' : undefined,
        onclick: () => { closeMenu(); navigate(p.path); },
      }, icon(p.icon), h('span', {}, p.name)));
    }
  }

  function crumbParts() {
    if (!S.path) return [];
    const win = S.sep === '\\';
    const raw = S.path.split(win ? /[\\/]/ : '/').filter(Boolean);
    if (S.error && !win && !S.path.startsWith('/')) return [{ label: S.path, path: S.path }]; // typed, and not a real path
    const parts = [];
    let acc = '';
    if (win) {
      acc = `${raw.shift()}\\`;
      parts.push({ label: acc.slice(0, 2), path: acc });
    } else {
      parts.push({ label: '/', path: '/' });
      acc = '';
    }
    for (const seg of raw) {
      acc = win ? join(acc, seg) : `${acc}/${seg}`;
      parts.push({ label: seg, path: acc });
    }
    const root = S.info.root;
    if (root) {
      const i = parts.findIndex((p) => p.path === root);
      if (i > 0) return parts.slice(i);
    }
    return parts;
  }

  function renderCrumbs() {
    const box = $('crumbs');
    box.classList.remove('editing');
    box.replaceChildren();
    const parts = crumbParts();
    parts.forEach((p, i) => {
      if (i > 0) box.append(h('span', { class: 'crumb-sep' }, icon('chevron-right')));
      box.append(h('button', {
        class: 'crumb',
        data: { path: p.path },
        onclick: (e) => { e.stopPropagation(); navigate(p.path); },
      }, p.label));
    });
    // Too long: the first folders go behind a "…" button, so that no name is cut in the middle
    box.classList.remove('tight');
    const tooLong = () => box.scrollWidth > box.clientWidth;
    if (tooLong() && parts.length > 1) {
      let hidden = 0;
      const more = h('button', {
        class: 'crumb-more', 'aria-label': 'Folders above', title: 'Folders above', 'aria-haspopup': 'menu',
        onclick: (e) => {
          e.stopPropagation();
          const r = more.getBoundingClientRect();
          showContextMenu(parts.slice(0, hidden).reverse().map((p) => ({ icon: 'folder', label: p.label, run: () => navigate(p.path) })), { x: r.left, y: r.bottom + 4 });
        },
      }, '…');
      box.prepend(more);
      while (hidden < parts.length - 1 && tooLong()) {
        box.querySelector('.crumb').remove();
        if (hidden++) box.querySelector('.crumb-sep').remove(); // the first one stays, after the "…"
      }
    }
    box.classList.toggle('tight', tooLong()); // one very long name: it ends in "…"
  }

  function editPath() {
    const box = $('crumbs');
    if (box.classList.contains('editing')) return;
    box.classList.add('editing');
    box.replaceChildren();
    const input = h('input', { type: 'text', 'aria-label': 'Folder path', spellcheck: 'false', value: S.path });
    input.value = S.path;
    box.append(input);
    input.focus();
    input.select();
    const done = (go) => {
      const v = input.value.trim();
      if (go && v && v !== S.path) navigate(v);
      else renderCrumbs();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.dataset.done = '1'; done(true); }
      if (e.key === 'Escape') { input.dataset.done = '1'; done(false); }
    });
    input.addEventListener('blur', () => { if (!input.dataset.done) done(false); });
  }

  function sortButton(key, label, cls) {
    const active = S.sort.key === key;
    return h('button', {
      class: cls,
      data: { sort: key },
      'aria-label': `Sort by ${label.toLowerCase()}`,
      onclick: () => {
        S.sort = { key, dir: active ? -S.sort.dir : 1 };
        store.set('sort', S.sort);
        renderHead();
        renderList();
      },
    }, label, active ? icon(S.sort.dir === 1 ? 'chevron-up' : 'chevron-down') : null);
  }

  function renderHead() {
    const head = $('list-head');
    head.replaceChildren();
    const all = h('input', {
      type: 'checkbox', class: 'check', id: 'check-all', 'aria-label': 'Select all',
      onchange: (e) => {
        const vis = visibleEntries();
        S.selected = e.target.checked ? new Set(vis.map((x) => x.name)) : new Set();
        showSelection();
      },
    });
    head.append(all, sortButton('name', 'Name'), sortButton('modified', 'Modified', 'col-modified'), sortButton('size', 'Size', 'right'), h('span'));
  }

  function kindIcon(entry) {
    const map = { folder: 'folder', image: 'image', video: 'video', audio: 'music', archive: 'archive', document: 'file-text', code: 'code' };
    return map[entry.kind] || 'file';
  }

  function badge(entry) {
    return h('span', { class: `badge kind-${entry.kind}` }, icon(kindIcon(entry)));
  }

  // ---- video thumbnails: the browser loads the video, jumps in a little and draws that frame ----
  const videoThumbs = new Map(); // "path|size|modified" -> image URL, or null when no frame could be made
  const thumbJobs = new Map(); // same key -> promise while a frame is being made
  const thumbWaiting = [];
  let thumbsRunning = 0;

  function grabFrame(url) {
    return new Promise((resolve) => {
      const v = document.createElement('video');
      let timer;
      const finish = (blob) => {
        clearTimeout(timer);
        v.removeAttribute('src'); // lets the browser close the connection
        v.load();
        resolve(blob ? URL.createObjectURL(blob) : null);
      };
      const draw = () => {
        if (v.readyState < 2 || !v.videoWidth) return finish(null);
        const scale = Math.min(1, 320 / v.videoWidth);
        const c = document.createElement('canvas');
        c.width = Math.round(v.videoWidth * scale);
        c.height = Math.round(v.videoHeight * scale);
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        c.toBlob(finish, 'image/jpeg', 0.75);
      };
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.addEventListener('loadedmetadata', () => {
        const d = v.duration;
        if (Number.isFinite(d) && d > 0) {
          v.addEventListener('seeked', draw, { once: true });
          v.currentTime = Math.min(5, d / 4); // past the black opening or fade-in many videos start with
        } else { // no length stored (common for recordings): jumping may never finish, so take the first frame
          v.addEventListener('loadeddata', draw, { once: true });
        }
      }, { once: true });
      v.addEventListener('error', () => finish(null), { once: true });
      timer = setTimeout(draw, 15000); // a slow or odd file: use whatever frame is there, if any
      v.src = url;
    });
  }

  // ponytail: two at a time, so a folder full of videos never blocks browsing; raise it if thumbnails feel slow
  function pumpThumbs() {
    while (thumbsRunning < 2 && thumbWaiting.length) {
      const { key, url, done } = thumbWaiting.shift();
      thumbsRunning++;
      grabFrame(url).then((src) => {
        videoThumbs.set(key, src);
        thumbJobs.delete(key);
        thumbsRunning--;
        done(src);
        pumpThumbs();
      });
    }
  }

  function videoThumb(key, url) {
    if (!thumbJobs.has(key)) {
      thumbJobs.set(key, new Promise((done) => { thumbWaiting.push({ key, url, done }); pumpThumbs(); }));
    }
    return thumbJobs.get(key);
  }

  function videoTile(src) {
    return h('span', { class: 'vthumb' }, h('img', { class: S.view === 'grid' ? '' : 'thumb', src, alt: '' }), h('span', { class: 'vthumb-play' }, icon('play')));
  }

  // Frames are only made for videos scrolled into view
  const onScreen = new Map(); // placeholder element -> start function
  const thumbObserver = 'IntersectionObserver' in window ? new IntersectionObserver((seen) => {
    for (const s of seen) {
      if (!s.isIntersecting) continue;
      thumbObserver.unobserve(s.target);
      onScreen.get(s.target)?.();
      onScreen.delete(s.target);
    }
  }, { rootMargin: '200px' }) : null;

  const BATCH = 300; // rows drawn at once; the rest follows in pieces, so a huge folder opens quickly
  let drawing = 0;

  function renderList() {
    const turn = ++drawing;
    const listing = $('listing');
    const empty = $('empty');
    thumbObserver?.disconnect();
    onScreen.clear();
    listing.style.minHeight = listing.childElementCount > BATCH ? `${listing.offsetHeight}px` : ''; // keeps the scroll position while it is drawn again
    listing.replaceChildren();
    listing.className = `listing${S.view === 'grid' ? ' grid' : ''}`;
    const rows = visibleEntries();

    $('list-head').hidden = Boolean(S.error) || (!rows.length);
    empty.hidden = true;
    if (S.error || !rows.length) listing.style.minHeight = '';
    if (S.error) {
      const again = { label: 'Try again', run: refresh };
      if (S.error.network) showEmpty('alert', 'Cannot reach the server', 'Check your connection, or whether Hopper is still running.', again);
      else showEmpty('alert', "Can't open this folder", S.error.message, S.info.home !== S.path ? { label: 'Go to Home', run: () => navigate(S.info.home) } : again);
      return;
    }
    if (!rows.length) {
      const filtering = S.filter.trim();
      const hiddenCount = S.entries.filter(isHidden).length;
      if (filtering) showEmpty('search', 'No matches', `Nothing in this folder matches "${S.filter.trim()}".`);
      else if (S.entries.length && !S.showHidden && hiddenCount === S.entries.length) showEmpty('eye', 'Only hidden files here', 'Use the eye button in the top bar to show them.');
      else showEmpty('folder', 'This folder is empty', 'Drop files anywhere on this page, or use Upload files.', { label: 'Upload files', run: () => pickFiles('file-input') });
      return;
    }

    const draw = (from) => {
      if (turn !== drawing) return; // the list was drawn again in the meantime
      const frag = document.createDocumentFragment();
      for (const e of rows.slice(from, from + BATCH)) frag.append(renderRow(e));
      listing.append(frag);
      if (from + BATCH < rows.length) setTimeout(draw, 0, from + BATCH);
      else listing.style.minHeight = '';
    };
    draw(0);
    tickSelectAll(rows);
  }

  function tickSelectAll(rows) {
    const all = $('check-all');
    if (all) all.checked = rows.length > 0 && rows.every((e) => S.selected.has(e.name));
  }

  /** Shows which rows are ticked without drawing the list again. */
  function showSelection() {
    for (const row of $('listing').children) {
      const on = S.selected.has(row.dataset.name);
      row.classList.toggle('selected', on);
      row.querySelector('.check').checked = on;
    }
    tickSelectAll(visibleEntries());
    renderActions();
    getSelection().removeAllRanges(); // Firefox marks text on a Shift-click, and the copy key would then copy that text
  }

  function clearSelection() {
    S.selected.clear();
    showSelection();
  }

  function setFilter(text) {
    if ($('search').value !== text) $('search').value = text;
    S.filter = text;
    renderList();
    renderActions(); // ticked files that are now hidden do not count
    renderStatus();
  }

  function showEmpty(iconName, title, text, action) {
    const empty = $('empty');
    empty.hidden = false;
    empty.replaceChildren(
      h('span', { class: 'badge kind-other' }, icon(iconName)),
      h('strong', {}, title),
      h('span', {}, text),
      ...(action ? [h('button', { class: 'btn primary', style: 'margin-top:12px', onclick: action.run }, action.label)] : []),
    );
    empty.dataset.testid = 'empty-state';
  }

  function rowAction(name, label, cls, onclick) {
    return h('button', {
      class: `icon-btn small ${cls}`, 'aria-label': label, title: label,
      onclick: (ev) => { ev.stopPropagation(); onclick(); },
    }, icon(name));
  }

  function renderRow(e) {
    const full = join(S.path, e.name);
    const isDir = e.type === 'dir';
    const selected = S.selected.has(e.name);

    const check = h('input', {
      type: 'checkbox', class: 'check', 'aria-label': `Select ${e.name}`,
      onclick: (ev) => ev.stopPropagation(),
      onchange: (ev) => toggleSelect(e.name, ev.target.checked, ev.shiftKey || ev.target._shift),
    });
    check.checked = selected;
    check.addEventListener('click', (ev) => { check._shift = ev.shiftKey; });

    const isImage = e.kind === 'image' && !e.broken;
    // Image thumbnails fall back to the file icon if the picture cannot be shown
    const thumb = isImage ? h('img', { class: S.view === 'grid' ? '' : 'thumb', src: downloadUrl(full, true), loading: 'lazy', alt: '' }) : null;
    thumb?.addEventListener('error', () => thumb.replaceWith(badge(e)));
    let leadIcon = thumb || badge(e);
    if (e.preview === 'video' && !e.broken && thumbObserver) { // the icon is swapped for a frame of the video once it is made
      const key = `${full}|${e.size}|${e.modified}`;
      const src = videoThumbs.get(key);
      if (src) leadIcon = videoTile(src);
      else if (src === undefined) {
        const placeholder = leadIcon;
        onScreen.set(placeholder, () => videoThumb(key, downloadUrl(full, true)).then((s) => { if (s && placeholder.isConnected) placeholder.replaceWith(videoTile(s)); }));
        queueMicrotask(() => { if (placeholder.isConnected) thumbObserver.observe(placeholder); });
      }
    }
    const lead = S.view === 'grid' ? h('div', { class: 'tile' }, leadIcon) : leadIcon;

    const name = h('span', { class: 'label', title: e.name }, e.name);
    const nameCell = S.view === 'grid'
      ? h('div', { class: 'cell-name' }, lead, h('div', { class: 'meta' }, name, h('span', { class: 'muted' }, isDir ? 'Folder' : formatSize(e.size))))
      : h('div', { class: 'cell-name' }, lead, name);

    const actions = h('div', { class: 'row-actions' },
      rowAction('download', isDir ? 'Download as ZIP' : 'Download', 'act-download', () => downloadEntries([e])),
      rowAction('pencil', 'Rename', 'act-rename', () => renameEntry(e)),
      rowAction('trash', 'Delete', 'act-delete', () => deleteEntries([e])),
      h('button', {
        class: 'icon-btn small act-more', 'aria-label': `More actions for ${e.name}`, title: 'More', 'aria-haspopup': 'menu',
        onclick: (ev) => { ev.stopPropagation(); entryMenu(e.name, { anchor: ev.currentTarget.getBoundingClientRect() }); },
      }, icon('more')));

    const cut = S.clip?.op === 'move' && S.clip.dir === S.path && S.clip.entries.some((x) => x.name === e.name);
    const row = h('div', {
      class: `row${selected ? ' selected' : ''}${isHidden(e) ? ' is-hidden' : ''}${cut ? ' is-cut' : ''}`,
      role: 'row',
      tabindex: '0',
      data: { testid: 'row', name: e.name, type: e.type, path: full },
      onclick: () => openEntry(e),
      onkeydown: (ev) => {
        if (ev.key !== 'Enter' || ev.target !== row) return;
        ev.preventDefault(); // or the same key press also works the button that gets the focus next
        openEntry(e);
      },
    }, check, nameCell, h('span', { class: 'muted modified' }, formatDate(e.modified)), h('span', { class: 'size' }, isDir ? '—' : formatSize(e.size)), actions);
    return row;
  }

  function toggleSelect(name, on, range) {
    const vis = visibleEntries().map((x) => x.name);
    if (range && S.lastChecked && vis.includes(S.lastChecked)) {
      const [a, b] = [vis.indexOf(S.lastChecked), vis.indexOf(name)].sort((x, y) => x - y);
      for (const n of vis.slice(a, b + 1)) on ? S.selected.add(n) : S.selected.delete(n);
    } else if (on) S.selected.add(name);
    else S.selected.delete(name);
    S.lastChecked = name;
    showSelection();
  }

  function renderActions() {
    const sel = selectedEntries();
    document.body.classList.toggle('has-selection', sel.length > 0);
    $('actions-default').hidden = sel.length > 0;
    $('actions-selected').hidden = sel.length === 0;
    if (!sel.length) return;
    $('sel-count').textContent = `${sel.length} selected`;
    const single = sel.length === 1 && sel[0].type === 'file';
    $('btn-download-label').textContent = single ? 'Download' : 'Download as ZIP';
    $('btn-download').setAttribute('aria-label', single ? 'Download' : 'Download as ZIP');
    $('btn-rename').hidden = sel.length !== 1;
  }

  function renderClip() {
    const c = S.clip;
    $('clip-bar').hidden = !c;
    if (!c) return;
    $('clip-text').textContent = `${plural(c.entries.length, 'item')} to ${c.op === 'move' ? 'move' : 'copy'}`;
    $('clip-text').title = c.entries.map((e) => e.name).join('\n');
  }

  function renderStatus() {
    const vis = visibleEntries();
    const dirs = vis.filter((e) => e.type === 'dir').length;
    const files = vis.length - dirs;
    const bytes = vis.reduce((n, e) => n + (e.size || 0), 0);
    const parts = [plural(dirs, 'folder'), plural(files, 'file')];
    if (files) parts.push(formatSize(bytes));
    const hidden = S.entries.filter(isHidden).length;
    if (!S.showHidden && hidden) parts.push(`${hidden} hidden`);
    $('status').replaceChildren(S.error ? '' : parts.join(' · '));
  }

  // ------------------------------------------------------------------
  // Dialogs
  // ------------------------------------------------------------------
  function dialog(build, cls) {
    return new Promise((resolve) => {
      const dlg = h('dialog', { class: cls });
      let result = null;
      const close = (value) => { result = value; dlg.close(); };
      dlg.append(build(close, dlg));
      dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
      if (cls === 'sticky') dlg.addEventListener('cancel', (e) => e.preventDefault()); // Escape or a click beside it must not lose anything
      else dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
      document.body.append(dlg);
      dlg.showModal();
    });
  }

  /** Asks for a name and does `run(name)`. When that fails the dialog stays, with the reason and the typed name. */
  function promptName({ title, label, value = '', confirm, tidy = (v) => v, validate, run }) {
    return dialog((close, dlg) => {
      const input = h('input', { type: 'text', id: 'dlg-input', 'aria-label': label, spellcheck: 'false', autocomplete: 'off' });
      input.value = value;
      const error = h('div', { class: 'error-text', role: 'alert' });
      let busy = false;
      const form = h('form', {
        method: 'dialog',
        onsubmit: async (e) => {
          e.preventDefault();
          if (busy) return;
          const v = tidy(input.value);
          if (v === value && value) { close(null); return; } // nothing changed
          const win = S.sep === '\\';
          if (!v.trim()) { error.textContent = 'Please enter a name.'; return; }
          if (v.includes('/') || (win && v.includes('\\'))) { error.textContent = `A name cannot contain ${win ? '/ or \\' : '/'}.`; return; }
          const problem = validate(v);
          if (problem) { error.textContent = problem; return; }
          busy = true;
          try {
            await run(v);
            close(v);
          } catch (err) { error.textContent = err.message; } finally { busy = false; }
        },
      },
      h('h2', {}, title), h('label', { class: 'muted', for: 'dlg-input' }, label), input, error,
      h('div', { class: 'dlg-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'btn primary', type: 'submit', id: 'dlg-ok' }, confirm)));
      queueMicrotask(() => {
        input.focus();
        const dot = value.lastIndexOf('.');
        input.setSelectionRange(0, dot > 0 ? dot : value.length);
      });
      return form;
    });
  }

  function confirmDialog({ title, text, items = [], confirm, danger }) {
    return dialog((close) => h('form', { method: 'dialog', onsubmit: (e) => { e.preventDefault(); close(true); } },
      h('h2', {}, title),
      h('p', {}, text),
      items.length ? h('ul', {}, items.slice(0, 6).map((n) => h('li', {}, n)), items.length > 6 ? h('li', {}, `and ${items.length - 6} more`) : null) : null,
      h('div', { class: 'dlg-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => close(false) }, 'Cancel'),
        h('button', { class: `btn ${danger ? 'danger solid' : 'primary'}`, type: 'submit', id: 'dlg-ok' }, confirm))))
      .then(Boolean);
  }

  /**
   * Asks what to do with each name that is already in the folder.
   * clashes: [{ name, isDir, canReplace }]. Resolves to Map(name -> 'replace' | 'keep' | 'skip'),
   * or null when the dialog is closed (cancel everything).
   */
  async function askConflicts(clashes) {
    const out = new Map();
    let all = null;
    for (let i = 0; i < clashes.length; i++) {
      const c = clashes[i];
      if (all) { out.set(c.name, all === 'replace' && !c.canReplace ? 'keep' : all); continue; }
      const left = clashes.length - i - 1;
      const res = await dialog((close) => {
        const box = left ? h('input', { type: 'checkbox', class: 'check', id: 'dlg-all' }) : null;
        const pick = (action) => close({ action, all: Boolean(box?.checked) });
        return h('form', { method: 'dialog', 'data-testid': 'conflict', onsubmit: (e) => e.preventDefault() },
          h('h2', {}, `“${c.name}” already exists`),
          h('p', {}, !c.canReplace
            ? `There is already a ${c.isDir ? 'file' : 'folder'} with this name here, so this ${c.isDir ? 'folder' : 'file'} can only be kept as a copy or skipped.`
            : c.isDir ? 'A folder with this name is already here. Merge puts the new files into it and replaces files that have the same name.'
              : 'A file with this name is already here.'),
          box ? h('label', { class: 'dlg-check', for: 'dlg-all' }, box, `Do the same for the other ${plural(left, 'item')}`) : null,
          h('div', { class: 'dlg-actions' },
            h('button', { class: 'btn', type: 'button', onclick: () => pick('skip') }, 'Skip'),
            h('button', { class: 'btn', type: 'button', onclick: () => pick('keep') }, 'Keep both'),
            c.canReplace ? h('button', { class: 'btn primary', type: 'button', id: 'dlg-ok', onclick: () => pick('replace') }, c.isDir ? 'Merge' : 'Replace') : null));
      });
      if (!res) return null;
      out.set(c.name, res.action);
      if (res.all) all = res.action;
    }
    return out;
  }

  /** The names in `wanted` that are already in a folder whose entries are `entries`. */
  function findClashes(wanted, entries) {
    const taken = new Map(entries.map((e) => [e.name, e.type === 'dir']));
    return wanted.filter((w) => taken.has(w.name)).map((w) => ({ ...w, canReplace: taken.get(w.name) === w.isDir }));
  }

  // ------------------------------------------------------------------
  // File operations
  // ------------------------------------------------------------------
  // `dir` is the folder an item is in. A menu passes the folder it was opened on; that is never looked up later.
  function openEntry(e, dir = S.path) {
    if (e.type === 'dir') return navigate(join(dir, e.name));
    if (e.broken) return toast(e.why || 'This item cannot be opened', 'error');
    if (e.preview) return openPreview(e, dir);
    return downloadEntries([e], dir);
  }

  // ---- previews: images, video, audio, PDF and any text or code file ----
  const MAX_TEXT = 2 * 1024 * 1024;
  const MAX_LINES = 5000;
  const MAX_HIGHLIGHT = 400 * 1024;

  const KEYWORDS = new Set(('abstract and as assert async await begin bool boolean break by case catch char class const constructor continue ' +
    'create def default defer del delete do double elif else elsif end enum except export extends extern false final finally float fn for from func ' +
    'function global go goto group if impl implements import in include insert int interface is join lambda let limit long loop match mod module new nil ' +
    'none not null on or order override package pass private protected pub public raise readonly ref require return select self set static string ' +
    'struct super switch table this throw trait true try type typeof undefined union unsafe update use using val values var void volatile where while ' +
    'with yield').split(' '));
  const HASH_COMMENT = new Set('py sh bash zsh fish yml yaml toml rb conf ini env properties r ps1 tf gradle dockerfile makefile'.split(' '));
  const SLASH_COMMENT = new Set('js mjs cjs ts tsx jsx java kt kts swift c cpp cc h hpp cs go rs php dart scss less css jsonc vue svelte astro proto graphql gql'.split(' '));
  const MARKUP = new Set('html htm xml vue svelte astro'.split(' '));
  const PLAIN_CODE = new Set(['json', 'sql', 'lua', 'bat', 'diff', 'patch']);

  /** Splits code into [type, text] pieces. Types: comment, string, number, keyword, tag, plain. */
  function tokenize(text, ext) {
    const hash = HASH_COMMENT.has(ext);
    const slash = SLASH_COMMENT.has(ext);
    const markup = MARKUP.has(ext);
    if (!(hash || slash || markup || PLAIN_CODE.has(ext)) || text.length > MAX_HIGHLIGHT) return [['plain', text]];
    const parts = [];
    if (slash) parts.push('(?<c>\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?(?:\\*\\/|$))');
    else if (hash) parts.push('(?<c>#[^\\n]*)');
    else if (markup) parts.push('(?<c><!--[\\s\\S]*?(?:-->|$))');
    else if (ext === 'sql' || ext === 'lua') parts.push('(?<c>--[^\\n]*)');
    else parts.push('(?<c>(?!))');
    parts.push('(?<s>"""[\\s\\S]*?(?:"""|$)|\'\'\'[\\s\\S]*?(?:\'\'\'|$)|"(?:\\\\.|[^"\\\\\\n])*"?|\'(?:\\\\.|[^\'\\\\\\n])*\'?|`(?:\\\\.|[^`\\\\])*`?)');
    if (markup) parts.push('(?<t></?[A-Za-z][\\w:.-]*)');
    parts.push('(?<n>\\b0x[0-9a-fA-F]+\\b|\\b\\d+(?:\\.\\d+)?\\b)', '(?<w>[A-Za-z_][\\w]*)');
    const re = new RegExp(parts.join('|'), 'g');
    const out = [];
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m[0] === '') { re.lastIndex++; continue; }
      if (m.index > last) out.push(['plain', text.slice(last, m.index)]);
      const g = m.groups;
      if (g.c !== undefined) out.push(['comment', m[0]]);
      else if (g.s !== undefined) out.push(['string', m[0]]);
      else if (g.t !== undefined) out.push(['tag', m[0]]);
      else if (g.n !== undefined) out.push(['number', m[0]]);
      else if (KEYWORDS.has(m[0]) && !markup) out.push(['keyword', m[0]]);
      else out.push(['plain', m[0]]);
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(['plain', text.slice(last)]);
    return out;
  }

  function codeView(text, ext) {
    const code = h('pre', { class: 'code', tabindex: '0', 'data-testid': 'code' });
    let line = h('span', { class: 'line' });
    let lines = 1;
    let cut = false;
    const frag = document.createDocumentFragment();
    outer:
    for (const [type, chunk] of tokenize(text, ext)) {
      const pieces = chunk.split('\n');
      for (let i = 0; i < pieces.length; i++) {
        if (i > 0) {
          frag.append(line);
          if (++lines > MAX_LINES) { cut = true; line = null; break outer; }
          line = h('span', { class: 'line' });
        }
        if (pieces[i]) line.append(type === 'plain' ? document.createTextNode(pieces[i]) : h('span', { class: `tk-${type}` }, pieces[i]));
      }
    }
    if (line) frag.append(line);
    code.append(frag);
    return { node: code, cut };
  }

  const fmtSizeShort = (n) => formatSize(n);

  /** Asks the server why a file cannot be had. Empty text: it can. */
  async function whyNot(url) {
    const began = Date.now();
    let res;
    try { res = await fetch(url, { method: 'HEAD' }); } catch { return 'Cannot reach the server.'; }
    if (res.status === 401) { await signInAgain(began); return whyNot(url); }
    if (res.ok) return '';
    return { 403: 'Permission denied.', 404: 'This file is not there any more.' }[res.status] || `The server refused (${res.status}).`;
  }

  /** Text in UTF-8, or in UTF-16 when the file says so. null: this is not text. */
  function decodeText(buf) {
    const b = new Uint8Array(buf);
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
    return b.subarray(0, 8192).includes(0) ? null : new TextDecoder('utf-8').decode(buf);
  }

  async function renderPreview(entry, body, ctx) {
    const began = Date.now();
    const current = () => ctx.entry === entry && body.isConnected; // false: the user moved on
    ctx.media?.pause();
    ctx.media = null;
    body.replaceChildren();
    const full = join(ctx.dir, entry.name);
    const url = downloadUrl(full, true);
    const fail = (msg) => body.replaceChildren(h('div', { class: 'preview-msg', 'data-testid': 'preview-fail' },
      h('strong', {}, msg), h('a', { class: 'btn primary', href: downloadUrl(full), onclick: (e) => { e.preventDefault(); downloadEntries([entry], ctx.dir); } }, icon('download'), 'Download')));
    const explain = async (msg) => {
      const why = await whyNot(url).catch(() => ''); // asks for the password when the sign-in has ended
      if (!current()) return;
      if (!why && signedInAt >= began) renderPreview(entry, body, ctx); // that was the only problem: open it now
      else fail(why || msg);
    };

    if (entry.preview === 'image') {
      const img = h('img', { src: url, alt: entry.name });
      img.addEventListener('error', () => explain("This image can't be shown in the browser."));
      body.append(img);
    } else if (entry.preview === 'video' || entry.preview === 'audio') {
      const media = h(entry.preview, { src: url, controls: true, autoplay: true });
      media.addEventListener('error', () => explain("Your browser can't play this file."));
      ctx.media = media;
      body.append(media);
    } else if (entry.preview === 'pdf') {
      const why = await whyNot(url).catch(() => 'You are signed out.'); // the frame would only show the server's raw answer
      if (!current()) return;
      if (why) return fail(why);
      body.append(h('iframe', { src: url, title: entry.name }));
    } else {
      body.append(h('div', { class: 'preview-msg' }, h('span', { class: 'muted' }, 'Loading…')));
      let res;
      try {
        res = await fetch(url, { headers: { Range: `bytes=0-${MAX_TEXT - 1}` } });
      } catch { return current() ? fail('Cannot reach the server.') : undefined; }
      if (!current()) return;
      if (!res.ok) return explain("This file can't be opened.");
      if (!(res.headers.get('content-type') || '').startsWith('text/')) {
        // looked like text from its name, but it is binary: just download it
        if (ctx.single) { ctx.close(); downloadEntries([entry], ctx.dir); return; }
        return fail("This file isn't text, so it can't be shown.");
      }
      const buf = await res.arrayBuffer();
      if (!current()) return;
      const text = decodeText(buf);
      if (text === null) return fail("This file isn't text, so it can't be shown.");
      if (!buf.byteLength) return body.replaceChildren(h('div', { class: 'preview-msg' }, h('span', { class: 'muted' }, 'This file is empty.')));
      const total = Number((res.headers.get('content-range') || '').split('/')[1]) || buf.byteLength;
      const { node, cut } = codeView(text.replace(/\r?\n$/, ''), entry.ext || entry.name.toLowerCase());
      body.replaceChildren(node);
      if (total > buf.byteLength || cut) {
        body.append(h('div', { class: 'preview-note' }, cut ? `Showing the first ${MAX_LINES.toLocaleString()} lines.` : `Showing the first ${fmtSizeShort(buf.byteLength)} of ${fmtSizeShort(total)}.`, ' ',
          h('a', { href: downloadUrl(full), download: entry.name }, 'Download the whole file')));
        body.classList.add('has-note');
      }
    }
  }

  let closePreview = null;
  window.addEventListener('popstate', () => { if (!history.state?.preview) closePreview?.(); }); // the Back button closes a preview

  function openPreview(start, dir) {
    const siblings = start.preview === 'maybe' || dir !== S.path ? [start]
      : visibleEntries().filter((x) => x.type === 'file' && x.preview && x.preview !== 'maybe');
    const ctx = { dir, entry: start, media: null, single: start.preview === 'maybe', close: () => {} };
    let index = Math.max(0, siblings.findIndex((x) => x.name === start.name));

    history.pushState({ preview: true }, '');
    dialog((close, dlg) => {
      ctx.close = closePreview = () => close(null);
      const title = h('strong', {}, '');
      const sub = h('span', { class: 'muted preview-sub' }, '');
      const count = h('span', { class: 'muted preview-count' }, '');
      const dl = h('a', { class: 'btn', title: 'Download', onclick: (e) => { e.preventDefault(); downloadEntries([ctx.entry], ctx.dir); } }, icon('download'), h('span', {}, 'Download'));
      const prev = h('button', { class: 'icon-btn', 'aria-label': 'Previous file', title: 'Previous (←)', onclick: () => go(-1) }, icon('chevron-left'));
      const next = h('button', { class: 'icon-btn', 'aria-label': 'Next file', title: 'Next (→)', onclick: () => go(1) }, icon('chevron-right'));
      const body = h('div', { class: 'preview-body' });

      function show() {
        const e = siblings[index];
        ctx.entry = e;
        title.textContent = e.name;
        sub.textContent = formatSize(e.size);
        count.textContent = siblings.length > 1 ? `${index + 1} / ${siblings.length}` : '';
        dl.href = downloadUrl(join(ctx.dir, e.name));
        dl.setAttribute('download', e.name);
        prev.hidden = next.hidden = siblings.length < 2;
        body.classList.remove('has-note');
        body.dataset.kind = e.preview;
        renderPreview(e, body, ctx);
      }
      function go(d) {
        index = (index + d + siblings.length) % siblings.length;
        show();
      }
      dlg.addEventListener('keydown', (ev) => {
        if (siblings.length < 2 || ev.target.matches('input,textarea') || ev.target.closest('video,audio')) return;
        if (ev.key === 'ArrowLeft') { ev.preventDefault(); go(-1); }
        if (ev.key === 'ArrowRight') { ev.preventDefault(); go(1); }
      });
      dlg.addEventListener('close', () => ctx.media?.pause());
      // A click inside a PDF gives the keys to the browser's PDF viewer. Take them back once the mouse leaves the page.
      dlg.addEventListener('pointermove', () => { if (document.activeElement?.tagName === 'IFRAME') body.focus({ preventScroll: true }); });
      body.tabIndex = -1;
      show();
      setTimeout(() => body.focus(), 0); // keeps the arrow keys working without a focus ring on the buttons
      return h('div', { class: 'preview-wrap', 'data-testid': 'preview' },
        h('div', { class: 'preview-head' }, prev, next, h('div', { class: 'preview-title' }, title, sub), count, dl,
          h('button', { class: 'icon-btn', 'aria-label': 'Close preview', onclick: () => close(null) }, icon('x'))),
        body);
    }, 'preview').then(() => {
      closePreview = null;
      if (!history.state?.preview) return; // closed with Back
      leaving = Promise.race([new Promise((done) => { window.addEventListener('popstate', done, { once: true }); }), sleep(1000)]).then(() => { leaving = null; });
      history.back();
    });
  }

  function follow(url, name) {
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
  }

  async function downloadEntries(list, dir = S.path) {
    if (list.length !== 1 || list[0].type !== 'file') return zipDownload(list, dir);
    const [{ name }] = list;
    const url = downloadUrl(join(dir, name));
    const problem = await whyNot(url); // the browser itself would say nothing useful
    if (problem) toast(`Cannot download “${name}”: ${problem}`, 'error');
    else follow(url, name);
  }

  /** "a.txt, b.txt and 3 more" */
  const someOf = (names, total = names.length) => names.slice(0, 3).join(', ') + (total > 3 ? ` and ${total - 3} more` : '');

  // Folders and several files come as one ZIP. We first ask the server to check them (so a problem is shown here
  // as a message, never as a broken download), then follow its one-time link.
  async function zipDownload(list, dir) {
    const paths = list.map((e) => join(dir, e.name));
    toast(list.length === 1 ? `Preparing “${list[0].name}”…` : `Preparing ZIP of ${plural(list.length, 'item')}…`);
    try {
      const plan = await api('/api/zip-plan', { json: { paths } });
      follow(`/api/zip?${qs({ token: plan.token })}`, '');
      toast(`Downloading ZIP: ${plural(plan.files, 'file')}, ${formatSize(plan.bytes)}`);
      if (plan.skipped) toast(`Not in the ZIP, because the server cannot read ${plan.skipped === 1 ? 'it' : 'them'}: ${someOf(plan.skippedNames, plan.skipped)}`, 'error');
    } catch (err) {
      toast(`Cannot make the ZIP: ${err.message}`, 'error');
    }
  }

  // The folder is remembered before asking: the page may show another one by the time the answer comes
  async function newFolder(folder) {
    const dir = folder ?? await folderToUse();
    if (!dir) return;
    const name = await promptName({
      title: 'New folder', label: 'Folder name', confirm: 'Create', tidy: (v) => v.trim(),
      validate: (v) => (S.path === dir && S.entries.some((e) => e.name === v) ? 'Something with that name already exists.' : null),
      run: (v) => api('/api/mkdir', { json: { path: dir, name: v } }),
    });
    if (!name) return;
    toast(`Created folder “${name}”`);
    await refreshIf(dir);
  }

  async function renameEntry(e, dir = S.path) {
    const name = await promptName({
      title: 'Rename', label: 'New name', value: e.name, confirm: 'Rename',
      validate: (v) => (S.path === dir && S.entries.some((x) => x.name === v) ? 'Something with that name already exists.' : null),
      run: (v) => api('/api/rename', { json: { path: join(dir, e.name), newName: v } }),
    });
    if (!name) return;
    toast(`Renamed to “${name}”`);
    await refreshIf(dir);
  }

  async function deleteEntries(list, dir = S.path) {
    if (!list.length) return;
    const ok = await confirmDialog({
      title: list.length === 1 ? `Delete “${list[0].name}”?` : `Delete ${list.length} items?`,
      text: [
        list.some((e) => e.type === 'dir' && !e.link) && 'Folders are deleted with everything inside them.',
        list.some((e) => e.link) && (list.length === 1 ? 'This is a link: only the link is deleted, what it points to stays.' : 'Of links, only the link is deleted; what they point to stays.'),
        'This cannot be undone.',
      ].filter(Boolean).join(' '),
      items: list.length > 1 ? list.map((e) => e.name) : [],
      confirm: 'Delete', danger: true,
    });
    if (!ok) return;
    try {
      await api('/api/delete', { json: { paths: list.map((e) => join(dir, e.name)) } });
      toast(list.length === 1 ? `Deleted “${list[0].name}”` : `Deleted ${list.length} items`);
    } catch (err) { toast(err.message, 'error'); }
    await refreshIf(dir);
  }

  // ---- copy, cut, paste ----
  function clipEntries(list, op, dir = S.path) {
    if (!list.length) return;
    S.clip = { op, dir, entries: list.map((e) => ({ name: e.name, type: e.type })) };
    toast(`${op === 'move' ? 'Cut' : 'Copied'} ${plural(list.length, 'item')}. Open a folder and choose Paste.`);
    S.selected.clear();
    renderList();
    renderActions();
    renderClip();
  }

  function tellFailed(failed, verb) {
    if (!failed.length) return;
    const names = failed.map((f) => f.path.split(S.sep).pop());
    toast(`Could not ${verb} “${someOf(names)}”: ${failed[0].error}`, 'error');
  }

  function clearClip() {
    S.clip = null;
    renderList();
    renderClip();
  }

  /** Pastes what was copied or cut into `folder` (the one that is open by default), asking about names already there. */
  async function paste(folder) {
    const clip = S.clip;
    const dest = clip && (folder ?? await folderToUse());
    if (!dest) return;
    if (clip.op === 'move' && clip.dir === dest) { toast('Those items are already in this folder'); return; }
    let items = clip.entries.map((e) => ({ name: e.name, isDir: e.type === 'dir', path: join(clip.dir, e.name) }));
    if (clip.dir !== dest) { // in their own folder a copy is a duplicate: nothing to ask
      let entries;
      try { entries = await entriesOf(dest); } catch (err) { toast(err.message, 'error'); return; }
      const clashes = findClashes(items, entries);
      const choice = clashes.length ? await askConflicts(clashes) : new Map();
      if (!choice) return;
      items = items.filter((i) => choice.get(i.name) !== 'skip').map((i) => ({ ...i, mode: choice.get(i.name) }));
    }
    if (!items.length) return;
    const n = plural(items.length, 'item');
    toast(`${clip.op === 'move' ? 'Moving' : 'Copying'} ${n}…`);
    let failed;
    try {
      const res = await api('/api/paste', { json: { op: clip.op, dest, items: items.map((i) => ({ path: i.path, mode: i.mode === 'replace' ? 'replace' : undefined })) } });
      failed = res.failed;
      toast(`${clip.op === 'move' ? 'Moved' : 'Copied'} ${plural(res.names.length, 'item')}`);
    } catch (err) {
      failed = err.data?.failed;
      if (!failed) toast(err.message, 'error');
    }
    if (failed) {
      tellFailed(failed, clip.op);
      if (clip.op === 'move' && S.clip === clip) { // what was moved, or is gone, cannot be pasted again
        const left = new Set(failed.filter((f) => f.status !== 404).map((f) => f.path));
        const entries = clip.entries.filter((e) => left.has(join(clip.dir, e.name)));
        S.clip = entries.length ? { ...clip, entries } : null;
      }
    }
    await refresh();
    renderClip();
  }

  async function duplicateEntries(list, dir = S.path) {
    try {
      const res = await api('/api/paste', { json: { op: 'copy', dest: dir, items: list.map((e) => ({ path: join(dir, e.name) })) } });
      toast(res.names.length === 1 ? `Made “${res.names[0]}”` : `Duplicated ${plural(res.names.length, 'item')}`);
      tellFailed(res.failed, 'copy');
    } catch (err) { toast(err.message, 'error'); }
    await refreshIf(dir);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch { // the clipboard API needs HTTPS; this older way also works over plain HTTP
      const ta = h('textarea', { style: 'position:fixed;opacity:0', 'aria-hidden': 'true' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Path copied');
  }

  // ---- context menu (right-click, or the ⋯ buttons) ----
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform); // their delete key is called Backspace
  const MOD = MAC ? '⌘' : 'Ctrl+';
  let menuEl = null;

  function closeContextMenu() {
    menuEl?.remove();
    menuEl = null;
  }

  /** items: [{ icon, label, hint, danger, run }] with '-' for a separator; falsy items are left out. */
  function showContextMenu(items, { x = 0, y = 0, anchor } = {}) {
    closeContextMenu();
    const list = items.filter(Boolean).filter((it, i, a) => it !== '-' || (i > 0 && a[i - 1] !== '-' && i < a.length - 1));
    const menu = h('div', { class: 'ctx-menu', role: 'menu', tabindex: '-1', 'data-testid': 'context-menu' },
      list.map((it) => (it === '-' ? h('div', { class: 'ctx-sep', role: 'separator' }) : h('button', {
        class: `ctx-item${it.danger ? ' danger' : ''}`, role: 'menuitem', type: 'button',
        onclick: () => { closeContextMenu(); it.run(); },
      }, icon(it.icon), h('span', {}, it.label), it.hint ? h('kbd', {}, it.hint) : null))));
    document.body.append(menu);
    const r = menu.getBoundingClientRect();
    const W = window.innerWidth;
    const H = window.innerHeight;
    if (anchor) { // under the button, right edges lined up; above it when there is no room below
      x = anchor.right - r.width;
      y = anchor.bottom + r.height + 4 > H ? anchor.top - r.height - 4 : anchor.bottom + 4;
    }
    menu.style.left = `${Math.max(8, Math.min(x, W - r.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, H - r.height - 8))}px`;
    menu.addEventListener('keydown', (e) => {
      const btns = [...menu.querySelectorAll('.ctx-item')];
      const i = btns.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        btns[(i + (e.key === 'ArrowDown' ? 1 : btns.length - (i < 0 ? 0 : 1))) % btns.length].focus();
      } else if (e.key === 'Tab') e.preventDefault();
    });
    menu.focus({ preventScroll: true });
    menuEl = menu;
  }

  /** Menu for an item: acts on the whole selection when the item is part of it. */
  function entryMenu(name, pos) {
    const dir = S.path; // everything in this menu is about this folder, whatever the page shows by then
    if (!S.selected.has(name)) {
      S.selected = new Set([name]);
      S.lastChecked = name;
      showSelection();
    }
    const list = selectedEntries();
    const one = list.length === 1 ? list[0] : null;
    const many = list.length > 1 ? ` ${list.length} items` : '';
    showContextMenu([
      one && { icon: one.type === 'dir' ? 'folder' : 'eye', label: 'Open', run: () => openEntry(one, dir) },
      { icon: 'download', label: one?.type === 'file' ? 'Download' : `Download${many} as ZIP`, run: () => downloadEntries(list, dir) },
      '-',
      { icon: 'copy', label: `Copy${many}`, hint: `${MOD}C`, run: () => clipEntries(list, 'copy', dir) },
      { icon: 'scissors', label: `Cut${many}`, hint: `${MOD}X`, run: () => clipEntries(list, 'move', dir) },
      one?.type === 'dir' && S.clip && { icon: 'clipboard', label: 'Paste into this folder', run: () => { clearSelection(); paste(join(dir, one.name)); } },
      { icon: 'files', label: `Duplicate${many}`, run: () => duplicateEntries(list, dir) },
      '-',
      one && { icon: 'pencil', label: 'Rename', hint: 'F2', run: () => renameEntry(one, dir) },
      one && { icon: 'link', label: 'Copy path', run: () => copyText(join(dir, one.name)) },
      '-',
      { icon: 'trash', label: `Delete${many}`, hint: 'Del', danger: true, run: () => deleteEntries(list, dir) },
    ], pos);
  }

  function folderMenu(pos) {
    const dir = S.path;
    if (S.selected.size) clearSelection();
    showContextMenu([
      S.clip && { icon: 'clipboard', label: `Paste ${plural(S.clip.entries.length, 'item')}`, hint: `${MOD}V`, run: () => paste(dir) },
      '-',
      { icon: 'folder-plus', label: 'New folder', run: () => newFolder(dir) },
      { icon: 'upload', label: 'Upload files', run: () => pickFiles('file-input', dir) },
      { icon: 'folder', label: 'Upload folder', run: () => pickFiles('dir-input', dir) },
      '-',
      { icon: 'check', label: 'Select all', hint: `${MOD}A`, run: selectAll },
      { icon: 'refresh', label: 'Refresh', run: refresh },
    ], pos);
  }

  function selectAll() {
    S.selected = new Set(visibleEntries().map((x) => x.name));
    showSelection();
  }

  // ------------------------------------------------------------------
  // Uploads (chunked, resumable, 3 at a time)
  // ------------------------------------------------------------------
  const CHUNK = store.get('chunk', 8 * 1024 * 1024); // 'fm.chunk' can be lowered for testing
  const PARALLEL = 3;
  const GIVE_UP = 5 * 60 * 1000; // how long an upload waits for the connection to come back
  const jobs = [];
  let running = 0;
  let speed = 0;
  let sample = { t: Date.now(), bytes: 0 };
  let refreshTimer = null;

  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function addUploads(items, folder) {
    // items: [{ file, rel }] or [{ folder }] for an empty folder; rel and folder use "/"
    if (!items.length) return;
    const base = folder ?? await folderToUse();
    if (!base) return;
    let entries;
    try { entries = await entriesOf(base); } catch (err) { toast(`Cannot upload: ${err.message}`, 'error'); return; }

    // What goes into this folder at the top (a file, or the folder a folder upload starts with)
    const tops = new Map(); // name -> is a folder
    for (const i of items) {
      const [top, ...rest] = (i.folder ?? i.rel).split('/');
      tops.set(top, tops.get(top) || rest.length > 0 || i.folder !== undefined);
    }
    const clashes = findClashes([...tops].map(([name, isDir]) => ({ name, isDir })), entries);
    const choice = clashes.length ? await askConflicts(clashes) : new Map();
    if (!choice) return;
    // "Keep both" for a folder: upload it as "name (1)" (the server only renames single files)
    const taken = new Set(entries.map((e) => e.name));
    const renamed = new Map();
    for (const [name, action] of choice) {
      if (action !== 'keep' || !tops.get(name)) continue;
      let k = 1;
      while (taken.has(`${name} (${k})`)) k++;
      taken.add(`${name} (${k})`);
      renamed.set(name, `${name} (${k})`);
    }
    const plan = [];
    for (const i of items) {
      const rel = i.folder ?? i.rel;
      const top = rel.split('/')[0];
      if (choice.get(top) === 'skip') continue;
      const fixed = renamed.has(top) ? renamed.get(top) + rel.slice(top.length) : rel;
      plan.push(i.folder !== undefined ? { folder: fixed } : { file: i.file, rel: fixed, mode: choice.get(top) === 'replace' ? 'replace' : '' });
    }

    if (!jobs.some((j) => j.state === 'queued' || j.state === 'uploading')) {
      // new batch: drop old finished rows
      jobs.splice(0, jobs.length, ...jobs.filter((j) => j.state === 'error'));
    }
    const folders = plan.filter((i) => i.folder);
    items = plan.filter((i) => !i.folder);
    if (folders.length) {
      Promise.allSettled(folders.map((f) => api('/api/mkdir', { json: { path: base, name: f.folder, parents: true } }))).then((all) => {
        const lost = folders.filter((_, i) => all[i].status === 'rejected');
        if (lost.length) toast(`Could not make the folder “${someOf(lost.map((f) => f.folder))}”: ${all.find((x) => x.reason).reason.message}`, 'error');
        refreshIf(base);
      });
    }
    if (!items.length) return;
    for (const { file, rel, mode } of items) {
      jobs.push({ id: uid(), file, rel, mode, dir: base, state: 'queued', loaded: 0, total: file.size, error: '', note: '', xhr: null, cancelled: false, finalName: rel });
    }
    $('uploads').hidden = false;
    $('uploads').classList.remove('collapsed');
    pump();
    renderUploads();
  }

  function pump() {
    while (running < PARALLEL) {
      const job = jobs.find((j) => j.state === 'queued');
      if (!job) break;
      running++;
      job.state = 'uploading';
      runJob(job).finally(() => {
        running--;
        pump();
        renderUploads();
      });
    }
  }

  function sendChunk(job, offset, blob) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      job.xhr = xhr;
      xhr.open('POST', `/api/upload?${qs({ path: job.dir, name: job.rel, id: job.id, offset, total: job.total, ...(job.mode && { mode: job.mode }) })}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => { job.loaded = offset + e.loaded; };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status === 200) resolve(data);
        else reject(Object.assign(new Error(data.error || `Upload failed (${xhr.status})`), { status: xhr.status, data }));
      };
      xhr.onerror = () => reject(Object.assign(new Error('Network error'), { network: true }));
      xhr.onabort = () => reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
      xhr.send(blob);
    });
  }

  const jobUrl = (what, job) => `/api/upload-${what}?${qs({ path: job.dir, name: job.rel, id: job.id })}`;

  async function runJob(job) {
    let offset = 0;
    let ask = job.resume; // ask the server how much it has before sending more
    let retries = 0;
    let lostAt = 0;
    try {
      for (;;) {
        try {
          let res = null;
          if (ask) {
            const st = await api(jobUrl('status', job));
            if (st.done) res = st;
            else offset = st.size;
            ask = false;
          }
          if (job.cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
          if (!res) {
            const blob = job.file.slice(offset, offset + CHUNK);
            res = await sendChunk(job, offset, blob);
            offset += blob.size;
            job.loaded = offset;
          }
          retries = lostAt = 0;
          job.note = '';
          if (!res.done) continue;
          job.finalName = job.rel.replace(/[^/]*$/, () => res.name); // "Keep both" may have changed the name
          break; // only the server can say that the file is there
        } catch (err) {
          if (err.cancelled || job.cancelled || err.status === 410 || err.signedOut) throw err;
          ask = true;
          if (err.status === 401) continue; // api() asks for the password again
          retries++;
          if (err.network) {
            lostAt ||= Date.now();
            if (Date.now() - lostAt > GIVE_UP) throw err;
            job.note = 'No connection. Trying again…';
          } else {
            const outOfStep = err.status === 409 && err.data?.size !== undefined;
            if (!(outOfStep || err.status >= 500) || err.status === 507 || retries > 5) throw err;
          }
          await sleep(Math.min(500 * retries, 5000));
        }
      }
      job.state = 'done';
      job.loaded = job.total;
      refreshSoon(job.dir);
    } catch (err) {
      if (err.cancelled || job.cancelled || err.status === 410) {
        if (job.state !== 'done') job.state = 'cancelled';
      } else {
        job.state = 'error';
        job.error = err.message;
        job.resume = Boolean(err.network || err.signedOut); // Retry goes on where it stopped
        if (!job.resume) dropPart(job);
      }
    }
  }

  function refreshSoon(dir) {
    if (dir !== S.path) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshIf, 250, dir);
  }

  /** Removes what the server has of an upload that will not go on. */
  const dropPart = (job) => api(jobUrl('cancel', job), { method: 'POST' }).catch(() => ({}));

  function cancelJob(job) {
    const sent = job.state === 'uploading' || job.resume;
    job.cancelled = true;
    job.state = 'cancelled';
    job.xhr?.abort();
    if (sent) {
      dropPart(job).then((res) => {
        if (!res.done) return;
        job.state = 'done'; // too late: it had just arrived
        job.finalName = job.rel.replace(/[^/]*$/, () => res.name);
        refreshSoon(job.dir);
        renderUploads();
      });
    }
    renderUploads();
  }

  function renderUploads() {
    const panel = $('uploads');
    if (!jobs.length) { panel.hidden = true; return; }
    const active = jobs.filter((j) => j.state === 'queued' || j.state === 'uploading');
    const done = jobs.filter((j) => j.state === 'done').length;
    const failed = jobs.filter((j) => j.state === 'error').length;
    const cancelled = jobs.filter((j) => j.state === 'cancelled').length;
    const counted = jobs.filter((j) => j.state !== 'cancelled');
    const total = counted.reduce((n, j) => n + j.total, 0);
    const loaded = counted.reduce((n, j) => n + Math.min(j.loaded, j.total), 0);

    const now = Date.now();
    if (now - sample.t >= 800) {
      const inst = ((loaded - sample.bytes) / (now - sample.t)) * 1000;
      speed = speed ? speed * 0.6 + Math.max(inst, 0) * 0.4 : Math.max(inst, 0);
      sample = { t: now, bytes: loaded };
    }

    panel.classList.toggle('is-done', !active.length);
    $('uploads-title').textContent = active.length
      ? `Uploading ${plural(active.length, 'file')}`
      : failed ? `${done} uploaded, ${failed} failed`
        : !done ? 'Upload cancelled' : `Uploaded ${plural(done, 'file')}${cancelled ? `, ${cancelled} cancelled` : ''}`;
    $('uploads-sub').textContent = active.length
      ? `${formatSize(loaded)} of ${formatSize(total)}${speed > 0 ? ` · ${formatSize(speed)}/s · ${formatDuration((total - loaded) / speed)} left` : ''}`
      : '';
    $('uploads-bar-fill').style.width = `${total ? Math.round((loaded / total) * 100) : done ? 100 : 0}%`;
    $('uploads-close').setAttribute('aria-label', active.length ? 'Cancel all uploads' : 'Clear finished uploads');

    // A folder can hold thousands of files: show what is happening now, not every row
    const SHOW_WAITING = 4;
    const SHOW_DONE = 4;
    const waiting = jobs.filter((j) => j.state === 'queued');
    const finished = jobs.filter((j) => j.state === 'done');
    const keep = new Set([
      ...jobs.filter((j) => j.state === 'uploading' || j.state === 'error'),
      ...waiting.slice(0, SHOW_WAITING),
      ...finished.slice(-SHOW_DONE),
      ...(jobs.length <= 30 ? jobs : []),
    ]);
    const rows = jobs.filter((j) => keep.has(j)).map(uploadRow);
    const hiddenWaiting = waiting.length - waiting.filter((j) => keep.has(j)).length;
    const hiddenDone = finished.length - finished.filter((j) => keep.has(j)).length;
    if (hiddenWaiting || hiddenDone) {
      rows.push(h('li', { class: 'up-more', 'data-testid': 'upload-more' },
        [hiddenDone ? `${plural(hiddenDone, 'file')} uploaded` : '', hiddenWaiting ? `${plural(hiddenWaiting, 'more file')} waiting` : ''].filter(Boolean).join(' · ')));
    }
    if (failed && !active.length) {
      rows.push(h('li', { class: 'up-more' }, h('button', { class: 'btn', 'data-testid': 'retry-failed', onclick: retryFailed }, `Retry ${plural(failed, 'failed file')}`)));
    }
    $('uploads-list').replaceChildren(...rows);
  }

  function uploadRow(j) {
    const pct = j.total ? Math.min(100, Math.round((j.loaded / j.total) * 100)) : 100;
    const meta = {
      queued: 'Waiting…',
      uploading: j.note || `${pct}% · ${formatSize(j.loaded)} of ${formatSize(j.total)}`,
      done: `Uploaded · ${formatSize(j.total)}`,
      error: j.error || 'Failed',
      cancelled: 'Cancelled',
    }[j.state];
    const bar = h('div', { class: 'up-progress' }, h('div', {}));
    bar.firstChild.style.width = `${pct}%`;
    const busy = j.state === 'queued' || j.state === 'uploading';
    return h('li', { class: `up-item ${j.state}`, data: { testid: 'upload-item', state: j.state, name: j.rel } },
      h('span', { class: 'up-name', title: j.state === 'done' ? j.finalName : j.rel }, j.state === 'done' ? j.finalName : j.rel),
      busy ? h('button', { class: 'icon-btn', 'aria-label': `Cancel ${j.rel}`, onclick: () => cancelJob(j) }, icon('x'))
        : j.state === 'done' ? h('span', { class: 'icon-btn', style: 'color:var(--ok)' }, icon('check')) : h('span'),
      h('span', { class: 'up-meta' }, meta), bar);
  }

  function retryFailed() {
    for (const j of jobs) {
      if (j.state !== 'error') continue;
      Object.assign(j, { id: j.resume ? j.id : uid(), state: 'queued', error: '', note: '', cancelled: false, ...(!j.resume && { loaded: 0 }) });
    }
    pump();
    renderUploads();
  }
  setInterval(() => { if (jobs.some((j) => j.state === 'uploading')) renderUploads(); }, 400);

  // ---- picking and dropping files ----
  let pickedFor; // the folder that was open when the file window was; not set: decided when the files are there
  function pickFiles(input, dir = opening || S.error ? undefined : S.path) {
    pickedFor = dir;
    $(input).click();
  }
  function filesPicked(input, useRelative) {
    addUploads(filesToItems(input.files, useRelative), pickedFor);
    pickedFor = undefined;
    input.value = '';
  }

  function filesToItems(fileList, useRelative) {
    return [...fileList].map((file) => ({ file, rel: useRelative && file.webkitRelativePath ? file.webkitRelativePath : file.name }));
  }

  async function readEntry(entry, prefix = '') {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      return [{ file, rel: prefix + entry.name }];
    }
    const reader = entry.createReader();
    const out = [];
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const child of batch) out.push(...await readEntry(child, `${prefix}${entry.name}/`));
    }
    if (!out.length) out.push({ folder: `${prefix}${entry.name}` }); // an empty folder is kept too
    return out;
  }

  async function itemsFromDrop(dt) {
    const entries = [...dt.items].filter((i) => i.kind === 'file').map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.length) return filesToItems(dt.files, false);
    const nested = await Promise.all(entries.map((en) => readEntry(en)));
    return nested.flat();
  }

  let dragDepth = 0;
  let dropDir; // the folder named on the page while files are dragged over it
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    dragDepth++;
    dropDir = S.path;
    $('drop-target').textContent = `into ${dropDir}`;
    $('dropzone').hidden = false;
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('dropzone').hidden = true;
  });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('dropzone').hidden = true;
    const dir = S.error ? undefined : dropDir;
    dropDir = undefined;
    try {
      addUploads(await itemsFromDrop(e.dataTransfer), dir);
    } catch (err) { toast(`Cannot read what was dropped: ${err.message}`, 'error'); }
  });

  // ------------------------------------------------------------------
  // Wiring
  // ------------------------------------------------------------------
  function openMenu() { $('app').classList.add('menu-open'); }
  function closeMenu() { $('app').classList.remove('menu-open'); }
  function sheet(open) { $('sheet').hidden = !open; $('sheet-scrim').hidden = !open; }
  /** Closes the ⋯ or right-click menu, the drawer and the + sheet. */
  function closeMenus() { closeContextMenu(); closeMenu(); sheet(false); }

  function bind() {
    $('btn-menu').onclick = openMenu;
    $('scrim').onclick = closeMenu;
    $('btn-up').onclick = () => S.parent && navigate(S.parent);
    $('btn-refresh').onclick = refresh;
    $('crumbs').onclick = editPath;
    $('btn-hidden').onclick = () => { S.showHidden = !S.showHidden; store.set('hidden', S.showHidden); S.selected.clear(); render(); };
    $('btn-view').onclick = () => { S.view = S.view === 'grid' ? 'list' : 'grid'; store.set('view', S.view); render(); };
    $('btn-search').onclick = () => {
      const open = document.body.classList.toggle('search-open');
      if (open) $('search').focus(); else setFilter('');
    };
    $('side-hidden').onclick = $('btn-hidden').onclick;
    $('side-theme').onclick = () => $('btn-theme').onclick();
    $('side-refresh').onclick = () => { closeMenu(); refresh(); };
    $('side-logout').onclick = () => $('btn-logout').onclick();
    $('fab').onclick = () => sheet(true);
    $('sheet-scrim').onclick = () => sheet(false);
    $('sheet-files').onclick = () => { sheet(false); pickFiles('file-input'); };
    $('sheet-folder').onclick = () => { sheet(false); pickFiles('dir-input'); };
    $('sheet-new').onclick = () => { sheet(false); newFolder(); };
    $('btn-logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.reload(); };
    $('btn-theme').onclick = () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      localStorage.setItem('fm.theme', next);
      render();
    };
    $('search').oninput = (e) => setFilter(e.target.value);

    $('btn-upload').onclick = () => pickFiles('file-input');
    $('btn-upload-folder').onclick = () => pickFiles('dir-input');
    $('file-input').onchange = (e) => filesPicked(e.target, false);
    $('dir-input').onchange = (e) => filesPicked(e.target, true);
    $('btn-newfolder').onclick = () => newFolder();

    $('btn-download').onclick = () => downloadEntries(selectedEntries());
    $('btn-rename').onclick = () => { const [e] = selectedEntries(); if (e) renameEntry(e); };
    $('btn-delete').onclick = () => deleteEntries(selectedEntries());
    $('btn-clear').onclick = clearSelection;
    $('btn-more').onclick = (e) => { const [first] = selectedEntries(); if (first) entryMenu(first.name, { anchor: e.currentTarget.getBoundingClientRect() }); };
    $('btn-paste').onclick = () => paste();
    $('btn-clip-clear').onclick = clearClip;

    $('content').addEventListener('contextmenu', (e) => {
      if (S.error || !S.path || e.target.closest('input')) return;
      e.preventDefault();
      const row = e.target.closest('.row');
      // the keyboard's menu key reports no position: open it at the item instead
      const r = (row || $('content')).getBoundingClientRect();
      const pos = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: r.left + 40, y: r.top + (row ? r.height : 40) };
      if (row) entryMenu(row.dataset.name, pos);
      else folderMenu(pos);
    });
    document.addEventListener('pointerdown', (e) => { if (menuEl && !menuEl.contains(e.target)) closeContextMenu(); }, true);
    $('content').addEventListener('scroll', closeContextMenu);
    window.addEventListener('resize', () => { closeContextMenu(); if (S.path && !$('crumbs').classList.contains('editing')) renderCrumbs(); });
    window.addEventListener('blur', closeContextMenu);

    $('uploads-toggle').onclick = () => $('uploads').classList.toggle('collapsed');
    $('uploads-close').onclick = () => {
      if (jobs.some((j) => j.state === 'queued' || j.state === 'uploading')) {
        jobs.filter((j) => j.state === 'queued' || j.state === 'uploading').forEach(cancelJob);
      }
      jobs.filter((j) => j.state === 'error' && j.resume).forEach(dropPart);
      jobs.length = 0;
      renderUploads();
    };

    window.addEventListener('hashchange', () => {
      const p = pathFromHash();
      if (!p) { if (location.hash.length > 1) badAddress(); return; }
      if (p === S.path) {
        if (opening?.byAddress) { loads++; opening = null; } // Back and Forward again: stay here, do not open the other one after all
        return;
      }
      closeMenus();
      for (const dlg of document.querySelectorAll('dialog[open]:not(.sticky)')) dlg.close(); // it was about the folder we are leaving
      navigate(p, { push: false });
    });

    document.addEventListener('keydown', (e) => {
      const typing = document.activeElement?.matches('input:not([type=checkbox]), textarea, select');
      if (document.querySelector('dialog[open]')) return;
      if (menuEl) { if (e.key === 'Escape' || e.key === 'Tab') closeContextMenu(); return; }
      if (e.key === 'Escape' && !$('sheet').hidden) { sheet(false); return; }
      if (e.key === 'Escape' && $('app').classList.contains('menu-open')) { closeMenu(); return; }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'l') { e.preventDefault(); editPath(); return; }
      if (e.key === 'ArrowUp' && e.altKey && S.parent) { e.preventDefault(); navigate(S.parent); return; }
      if (typing) { if (e.key === 'Escape' && document.activeElement === $('search')) { $('search').blur(); setFilter(''); } return; }
      if (e.key === '/') { e.preventDefault(); $('search').focus(); }
      else if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(); }
      else if (mod && (e.key.toLowerCase() === 'c' || e.key.toLowerCase() === 'x') && selectedEntries().length && !getSelection().toString()) {
        e.preventDefault();
        clipEntries(selectedEntries(), e.key.toLowerCase() === 'x' ? 'move' : 'copy');
      } else if (mod && e.key.toLowerCase() === 'v' && S.clip) { e.preventDefault(); paste(); }
      else if (e.key === 'Escape') clearSelection();
      else if ((e.key === 'Delete' || (MAC && e.key === 'Backspace')) && selectedEntries().length) { e.preventDefault(); deleteEntries(selectedEntries()); }
      else if (e.key === 'F2' && selectedEntries().length === 1) renameEntry(selectedEntries()[0]);
    });

    window.addEventListener('beforeunload', (e) => {
      if (jobs.some((j) => j.state === 'queued' || j.state === 'uploading')) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  function badAddress() {
    toast('The address of this page is not valid. Showing Home instead.', 'error');
    return navigate(S.info.home);
  }

  async function init() {
    bind();
    if (history.state?.preview) history.replaceState(null, ''); // reloaded with a preview open
    try {
      S.info = await api('/api/info');
    } catch (err) {
      document.body.replaceChildren(h('div', { class: 'empty' }, h('strong', {}, 'Cannot reach the server'), h('span', {}, err.message)));
      return;
    }
    $('host').textContent = S.info.hostname;
    $('btn-logout').hidden = !S.info.auth;
    $('side-logout').hidden = !S.info.auth;
    if (S.info.auth) $('security-note').textContent = 'Protected by a password.';
    $('version').textContent = `v${S.info.version}`;
    if (location.hash.length > 1 && pathFromHash() === null) { await badAddress(); return; }
    const start = pathFromHash() || store.get('path', null) || S.info.home;
    await navigate(start);
    if (S.error && !S.error.network && start !== S.info.home) {
      toast(`Cannot open ${start}: ${S.error.message}. Showing Home instead.`, 'error');
      await navigate(S.info.home);
    }
  }

  init();
})();
