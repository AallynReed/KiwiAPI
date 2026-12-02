/* /archive-editor: everything runs on this device, nothing is uploaded. */
(function () {
  'use strict';

  const A = window.TroveArchive;
  const { esc, apiUrl, debounce } = window.BTTUtil;
  const t = (s) => (window.BTTi18n && window.BTTi18n.t ? window.BTTi18n.t(s) : s);
  const $ = (id) => document.getElementById(id);
  const PAGE = 300;
  const CACHE_BYTES = 192 * 1024 * 1024;
  const TEXT_EXT = new Set(['cfg', 'txt', 'json', 'xml', 'lua', 'csv', 'ini', 'yaml', 'yml', 'glsl', 'vs', 'fs', 'ps',
    'hlsl', 'shader', 'html', 'htm', 'css', 'js', 'loc', 'po', 'md', 'log', 'fx', 'material', 'list']);
  const IMG_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp' };

  const S = {
    tfiName: '', entries: [], byKey: new Map(),
    archives: new Map(),   // index -> {index, files, length, file, status, bad, got}
    extras: [],
    folder: '', folderHint: '', folderEdited: false,
    cache: new Map(), cacheBytes: 0,
    manual: new Map(),     // key -> {bytes, from}
    mods: [], modSeq: 0,
    picks: new Map(),      // key -> source id
    filter: 'all', query: '', shown: PAGE, view: [], selected: -1,
    busy: false, previewUrl: '',
  };

  const pl = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? t(one) : t(many)}`;
  const fmtBytes = (n) => {
    if (n < 1024) return n + ' B';
    const u = ['KB', 'MB', 'GB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)) + ' ' + u[i];
  };
  const ext = (name) => { const i = name.lastIndexOf('.'); return i < 0 ? '' : name.slice(i + 1).toLowerCase(); };
  const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
  const normPath = (p) => String(p).replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '');
  const normFolder = (f) => normPath(f).replace(/\/+$/, '').toLowerCase();
  const archiveFile = (i) => `archive${i}.tfa`;

  function status(msg, err) {
    const el = $('ae-status');
    el.textContent = msg || '';
    el.classList.toggle('err', !!err);
  }

  function save(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  const readBytes = async (file) => new Uint8Array(await file.arrayBuffer());

  // --- archives ---------------------------------------------------------------

  async function archiveContent(index) {
    if (S.cache.has(index)) {
      const v = S.cache.get(index);
      S.cache.delete(index);
      S.cache.set(index, v);
      return v;
    }
    const a = S.archives.get(index);
    if (!a || !a.file) throw new Error(t('That archive was not added.'));
    const z = await A.inflateTfa(await readBytes(a.file));
    S.cache.set(index, z);
    S.cacheBytes += z.length;
    for (const [k, v] of S.cache) {
      if (S.cacheBytes <= CACHE_BYTES || k === index) break;
      S.cache.delete(k);
      S.cacheBytes -= v.length;
    }
    return z;
  }

  async function originalBytes(e) {
    const z = await archiveContent(e.archive);
    return z.slice(e.offset, e.offset + e.size);
  }

  const archiveUsable = (i) => { const a = S.archives.get(i); return !!a && !!a.file && a.status !== 'unreadable'; };

  function entryProblem(e) {
    const a = S.archives.get(e.archive);
    if (!a || !a.file) return 'missing';
    if (a.status === 'unreadable') return 'unreadable';
    if (a.bad && a.bad.has(e)) return 'damaged';
    return '';
  }

  async function loadSet(files, hint) {
    const tfis = files.filter((f) => /\.tfi$/i.test(f.name));
    const tfas = files.filter((f) => /^archive\d+\.tfa$/i.test(f.name));
    const mods = files.filter((f) => /\.(tmod|tpack)$/i.test(f.name));
    const others = files.filter((f) => !tfis.includes(f) && !tfas.includes(f) && !mods.includes(f));

    if (tfis.length > 1) { status(t('Drop one folder at a time: these files hold more than one index.tfi.'), true); return; }
    if (!tfis.length && !S.entries.length) {
      if (tfas.length) status(t('Add the folder\'s index.tfi too. It is the list that says what is inside each archive.'), true);
      else if (mods.length) status(t('Open a game folder first, then add mods to it.'), true);
      else status(t('No index.tfi here. Pick one of the game\'s folders, like ui or blueprints, not the whole install.'), true);
      return;
    }

    if (tfis.length) {
      let entries;
      try {
        entries = A.parseTfi(await readBytes(tfis[0]));
      } catch (err) {
        status(t('That index.tfi could not be read: ') + err.message, true);
        return;
      }
      resetAll();
      S.tfiName = tfis[0].name;
      S.entries = entries;
      entries.forEach((e) => S.byKey.set(e.key, e));
      for (const a of A.expectedArchives(entries)) {
        S.archives.set(a.index, { ...a, file: null, status: 'missing', bad: new Set(), got: 0 });
      }
      S.folderHint = hint || '';
      setFolder(S.folderHint, false);
      document.body.classList.add('ae-loaded');
      $('ae-workspace').hidden = false;
      if (S.mods.length) { inferFolder(); for (const m of S.mods) classify(m); renderMods(); }
    }

    for (const f of tfas) {
      const i = Number(/(\d+)/.exec(f.name)[1]);
      const a = S.archives.get(i);
      if (!a) { S.extras.push(f.name); continue; }
      a.file = f;
      a.status = 'pending';
      S.cache.delete(i);
    }
    S.extras.push(...others.map((f) => f.name));
    renderArchives();
    renderFiles();
    renderExport();
    await verifyPending();
    if (mods.length) await addModFiles(mods);
  }

  async function verifyPending() {
    const todo = [...S.archives.values()].filter((a) => a.status === 'pending');
    let n = 0;
    for (const a of todo) {
      n++;
      status(t('Checking') + ` ${archiveFile(a.index)} (${n}/${todo.length})…`);
      a.bad = new Set();
      try {
        const z = await archiveContent(a.index);
        a.got = z.length;
        for (const e of S.entries) {
          if (e.archive !== a.index) continue;
          if (e.offset + e.size > z.length || A.fnv(z.subarray(e.offset, e.offset + e.size)) !== e.hash) a.bad.add(e);
        }
        a.status = a.bad.size ? 'damaged' : 'ok';
      } catch (_) {
        a.status = 'unreadable';
      }
      renderArchives();
      await new Promise((r) => setTimeout(r));
    }
    status('');
    renderArchives();
    renderFiles();
    renderExport();
  }

  function resetAll() {
    S.entries = []; S.byKey = new Map(); S.archives = new Map(); S.extras = [];
    S.cache = new Map(); S.cacheBytes = 0;
    S.manual = new Map();
    S.selected = -1; S.shown = PAGE;
    renderMods();
    renderPreview();
  }

  function renderArchives() {
    const list = [...S.archives.values()];
    const missing = list.filter((a) => !a.file);
    const damaged = list.filter((a) => a.status === 'damaged' || a.status === 'unreadable');
    const pending = list.filter((a) => a.status === 'pending');
    const icon = {
      ok: '<i class="fa-solid fa-circle-check ok-c" aria-hidden="true"></i>',
      pending: '<i class="fa-solid fa-spinner fa-spin-pulse" aria-hidden="true"></i>',
      missing: '<i class="fa-regular fa-circle bad-c" aria-hidden="true"></i>',
      damaged: '<i class="fa-solid fa-triangle-exclamation warn-c" aria-hidden="true"></i>',
      unreadable: '<i class="fa-solid fa-circle-xmark bad-c" aria-hidden="true"></i>',
    };
    $('ae-archives').innerHTML = list.map((a) => {
      let meta;
      if (a.status === 'missing') meta = t('Missing') + ` · ${pl(a.files, 'file', 'files')}`;
      else if (a.status === 'pending') meta = t('Checking…');
      else if (a.status === 'unreadable') meta = t('Can\'t be read');
      else if (a.status === 'damaged') meta = `${a.bad.size} ${t('of')} ${a.files} ${t('files damaged')}`;
      else meta = `${pl(a.files, 'file', 'files')} · ${fmtBytes(a.length)}`;
      return `<li class="ae-arch ${a.status}">${icon[a.status]}<span class="ae-arch-name">${archiveFile(a.index)}</span><span class="ae-arch-meta">${esc(meta)}</span></li>`;
    }).join('');

    const v = $('ae-verdict');
    const total = list.length;
    if (pending.length) {
      v.innerHTML = `${icon.pending} ${esc(t('Checking archives…'))}`;
    } else if (!missing.length && !damaged.length) {
      v.innerHTML = `${icon.ok} ${esc(`${t('Complete and intact:')} ${S.entries.length.toLocaleString()} ${t('files in')} ${total} ${total === 1 ? t('archive') : t('archives')}, ${t('every one matches its checksum.')}`)}`;
    } else {
      const parts = [];
      if (missing.length) {
        parts.push(`${t('To open every file, also add:')} ${missing.map((a) => archiveFile(a.index)).join(', ')}.`);
      }
      if (damaged.length) {
        parts.push(`${t('Damaged:')} ${damaged.map((a) => archiveFile(a.index)).join(', ')}. ${t('A repair in the Glyph launcher restores them.')}`);
      }
      v.innerHTML = `${damaged.length ? icon.damaged : icon.missing} ${esc(`${total - missing.length}/${total} ${t('archives added.')} ${parts.join(' ')}`)}`;
    }
    const ex = $('ae-extra');
    ex.hidden = !S.extras.length;
    ex.textContent = S.extras.length ? `${t('Not part of this index, so left out:')} ${S.extras.slice(0, 12).join(', ')}${S.extras.length > 12 ? ` (+${S.extras.length - 12})` : ''}` : '';
  }

  // --- folder + mods ------------------------------------------------------------

  function setFolder(f, edited) {
    S.folder = normFolder(f);
    if (edited !== undefined) S.folderEdited = edited;
    const input = $('ae-folder');
    if (input.value !== S.folder && document.activeElement !== input) input.value = S.folder;
    for (const m of S.mods) classify(m);
    renderMods();
    renderFiles();
    renderExport();
  }

  // The index doesn't record its own folder; mods name files from the game root.
  function inferFolder() {
    if (S.folderEdited) return;
    const votes = new Map();
    for (const m of S.mods) {
      for (const f of m.files) {
        const p = normPath(f.path).toLowerCase();
        const i = p.lastIndexOf('/');
        if (i < 0 || !S.byKey.has(p.slice(i + 1))) continue;
        const d = p.slice(0, i);
        let w = 1;
        const h = S.folderHint.toLowerCase();
        if (h && (d === h || d.endsWith('/' + h))) w = 1000;
        votes.set(d, (votes.get(d) || 0) + w);
      }
    }
    let best = '', top = 0;
    for (const [d, n] of votes) if (n > top) { best = d; top = n; }
    if (best && best !== S.folder) setFolder(best);
  }

  function keyFor(path) {
    const p = normPath(path).toLowerCase();
    if (!S.folder || !p.startsWith(S.folder + '/')) return null;
    const rest = p.slice(S.folder.length + 1);
    return rest && !rest.includes('/') ? rest : null;
  }

  function classify(m) {
    m.replace = new Map(); m.add = new Map(); m.other = [];
    for (const f of m.files) {
      const k = keyFor(f.path);
      if (!k) { if (!f.meta) m.other.push(normPath(f.path)); }
      else if (S.byKey.has(k)) m.replace.set(k, f);
      else if (!f.meta) m.add.set(k, f);
    }
  }

  async function parseMod(name, bytes, depth = 0) {
    const mod = await A.parseTmod(bytes);
    const inner = mod.files.filter((f) => /\.tmod$/i.test(f.path));
    if (inner.length && depth === 0) {
      const out = [];
      for (const f of inner) {
        try { out.push(...await parseMod(baseName(normPath(f.path)), f.bytes, 1)); } catch (_) { /* skip a broken inner mod */ }
      }
      return out;
    }
    const title = mod.props.title || name.replace(/\.(tmod|tpack)$/i, '');
    // The mod's own preview image and settings file are for the mod loader, not the game.
    const meta = new Set([mod.props.previewPath, mod.props.configPath].filter(Boolean).map((p) => normPath(p).toLowerCase()));
    for (const f of mod.files) f.meta = meta.has(normPath(f.path).toLowerCase());
    return [{ title, author: mod.props.author || '', files: mod.files }];
  }

  async function addModBytes(name, bytes) {
    const found = await parseMod(name, bytes);
    for (const m of found) {
      m.id = 'm' + (++S.modSeq);
      m.addNew = true;
      S.mods.push(m);
      classify(m);
    }
    return found.length;
  }

  async function addModFiles(files) {
    if (!S.entries.length) { status(t('Open a game folder first, then add mods to it.'), true); return; }
    let n = 0;
    for (const f of files) {
      status(t('Reading') + ` ${f.name}…`);
      try { n += await addModBytes(f.name, await readBytes(f)); } catch (err) {
        status(`${f.name}: ${err.message}`, true);
        return;
      }
    }
    status(n ? '' : t('No mods found in those files.'));
    inferFolder();
    for (const m of S.mods) classify(m);
    renderMods(); renderFiles(); renderExport();
  }

  // Every source for a file, in priority order: your own replacement first, then mods.
  function sourcesFor(key) {
    const out = [];
    const man = S.manual.get(key);
    if (man) out.push({ id: 'manual', label: t('Your file') + ` (${man.from})`, bytes: man.bytes });
    for (const m of S.mods) {
      const f = m.replace.get(key) || (m.addNew && m.add.get(key));
      if (f) out.push({ id: m.id, label: m.title, bytes: f.bytes, path: f.path });
    }
    return out;
  }

  const sameBytes = (a, b) => a.length === b.length && A.fnv(a) === A.fnv(b);

  function winner(key) {
    const src = sourcesFor(key);
    if (!src.length) return null;
    const pick = S.picks.get(key);
    return src.find((s) => s.id === pick) || src[0];
  }

  function changedKeys() {
    const keys = new Set(S.manual.keys());
    for (const m of S.mods) {
      for (const k of m.replace.keys()) keys.add(k);
      if (m.addNew) for (const k of m.add.keys()) keys.add(k);
    }
    return keys;
  }

  function conflicts() {
    const out = [];
    for (const k of changedKeys()) {
      const src = sourcesFor(k);
      if (src.length < 2) continue;
      const identical = src.every((s) => sameBytes(s.bytes, src[0].bytes));
      out.push({ key: k, src, identical });
    }
    return out.sort((a, b) => a.identical - b.identical || a.key.localeCompare(b.key));
  }

  function renderMods() {
    const ol = $('ae-mods');
    ol.innerHTML = S.mods.map((m, i) => {
      const bits = [];
      if (m.replace.size) bits.push(pl(m.replace.size, 'file replaced', 'files replaced'));
      if (m.add.size) bits.push(pl(m.add.size, 'new file', 'new files'));
      if (m.other.length) {
        const dirs = [...new Set(m.other.map((p) => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '/'))];
        bits.push(`${pl(m.other.length, 'file for another folder', 'files for other folders')} (${dirs.slice(0, 4).join(', ')}${dirs.length > 4 ? ', …' : ''})`);
      }
      if (!bits.length) bits.push(t('Nothing for this folder'));
      const addBox = m.add.size ? `<label class="ae-mod-new"><input type="checkbox" data-addnew="${m.id}" ${m.addNew ? 'checked' : ''}>
        <span>${esc(`${pl(m.add.size, 'file isn\'t', 'files aren\'t')} ${t('in this index, so the game may never load them. Add anyway?')}`)}</span></label>` : '';
      const list = (title, items) => items.length ? `<details><summary>${esc(title)} (${items.length})</summary><ul>${items.slice(0, 400).map((p) => `<li>${esc(p)}</li>`).join('')}</ul></details>` : '';
      return `<li class="ae-mod">
        <span class="ae-mod-rank">${i + 1}</span>
        <div><p class="ae-mod-title">${esc(m.title)}</p><p class="ae-mod-facts">${esc(bits.join(' · '))}${m.author ? ' · ' + esc(t('by') + ' ' + m.author) : ''}</p></div>
        <div class="ae-mod-ctl">
          <button type="button" class="ae-btn ae-btn-sm ae-btn-icon" data-up="${m.id}" ${i === 0 ? 'disabled' : ''} aria-label="${esc(t('Move up') + ': ' + m.title)}"><i class="fa-solid fa-arrow-up" aria-hidden="true"></i></button>
          <button type="button" class="ae-btn ae-btn-sm ae-btn-icon" data-down="${m.id}" ${i === S.mods.length - 1 ? 'disabled' : ''} aria-label="${esc(t('Move down') + ': ' + m.title)}"><i class="fa-solid fa-arrow-down" aria-hidden="true"></i></button>
          <button type="button" class="ae-btn ae-btn-sm ae-btn-icon ae-btn-danger" data-remove="${m.id}" aria-label="${esc(t('Remove') + ': ' + m.title)}"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
        </div>
        ${addBox}
        ${list(t('Replaces'), [...m.replace.keys()])}
        ${list(t('New to this index'), [...m.add.keys()])}
        ${list(t('Belongs to other folders, skipped'), m.other)}
      </li>`;
    }).join('');

    const cs = conflicts();
    $('ae-conflicts-wrap').hidden = !cs.length;
    $('ae-conflicts').innerHTML = cs.map((c, ci) => {
      const win = winner(c.key);
      if (c.identical) {
        return `<li class="ae-conflict"><p class="ae-pv-facts ae-flush"><span class="ae-row-name">${esc(c.key)}</span> · ${esc(t('Identical in'))} ${esc(c.src.map((s) => s.label).join(', '))}</p></li>`;
      }
      return `<li class="ae-conflict"><fieldset><legend>${esc(c.key)}</legend>${c.src.map((s) => `
        <label><input type="radio" name="ae-c${ci}" data-pick="${esc(c.key)}" value="${s.id}" ${s === win ? 'checked' : ''}>
        <span>${esc(s.label)} · ${fmtBytes(s.bytes.length)}</span></label>`).join('')}</fieldset></li>`;
    }).join('');
  }

  $('ae-mods').addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    const id = b.dataset.up || b.dataset.down || b.dataset.remove;
    const i = S.mods.findIndex((m) => m.id === id);
    if (i < 0) return;
    if (b.dataset.remove) S.mods.splice(i, 1);
    else {
      const j = b.dataset.up ? i - 1 : i + 1;
      [S.mods[i], S.mods[j]] = [S.mods[j], S.mods[i]];
    }
    renderMods(); renderFiles(); renderExport();
    const again = document.querySelector(`[data-${b.dataset.up ? 'up' : b.dataset.down ? 'down' : 'none'}="${id}"]:not(:disabled)`);
    if (again) again.focus();
  });
  $('ae-mods').addEventListener('change', (ev) => {
    const id = ev.target.dataset.addnew;
    const m = id && S.mods.find((x) => x.id === id);
    if (!m) return;
    m.addNew = ev.target.checked;
    renderMods(); renderFiles(); renderExport();
  });
  $('ae-conflicts').addEventListener('change', (ev) => {
    const k = ev.target.dataset.pick;
    if (!k) return;
    S.picks.set(k, ev.target.value);
    renderFiles(); renderExport();
  });

  // --- Mods Hub -------------------------------------------------------------------

  const hubSearch = debounce(async () => {
    const q = $('ae-hub-q').value.trim();
    const ul = $('ae-hub-results');
    if (q.length < 2) { ul.hidden = true; ul.innerHTML = ''; return; }
    try {
      const r = await fetch(apiUrl('/site/mods/projects?' + new URLSearchParams({ q, limit: '8', sort: 'recent' })));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const items = ((await r.json()).items || []).filter((p) => !p.taken_down);
      ul.innerHTML = items.length ? items.map((p) => `<li>
          <span><span class="ae-hub-title">${esc(p.title)}</span> <span class="ae-hub-by">${esc(t('by') + ' ' + (p.author || p.owner_username || ''))}</span></span>
          <button type="button" class="ae-btn ae-btn-sm" data-handle="${esc(p.handle)}" data-slug="${esc(p.slug)}" data-title="${esc(p.title)}">${esc(t('Add'))}</button>
        </li>`).join('') : `<li><span class="ae-hub-by">${esc(t('No mods found.'))}</span></li>`;
      ul.hidden = false;
    } catch (_) {
      ul.innerHTML = `<li><span class="ae-hub-by">${esc(t('The Mods Hub could not be reached.'))}</span></li>`;
      ul.hidden = false;
    }
  }, 300);
  $('ae-hub-q').addEventListener('input', hubSearch);

  $('ae-hub-results').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button[data-slug]');
    if (!b || !S.entries.length) return;
    b.disabled = true;
    const title = b.dataset.title;
    status(t('Downloading') + ` ${title}…`);
    try {
      const pr = await fetch(apiUrl(`/site/mods/projects/${encodeURIComponent(b.dataset.handle)}/${encodeURIComponent(b.dataset.slug)}`));
      if (!pr.ok) throw new Error('HTTP ' + pr.status);
      const rel = ((await pr.json()).releases || []).filter((r) => r.status === 'published' && (!r.format || /^(tmod|tpack)$/.test(r.format)))
        .sort((x, y) => String(y.published_at).localeCompare(String(x.published_at)))[0];
      if (!rel) throw new Error(t('this mod has no release yet'));
      const dr = await fetch(apiUrl(`/site/mods/releases/${rel.id}/download`));
      if (!dr.ok) throw new Error('HTTP ' + dr.status);
      const n = await addModBytes(rel.tmod_filename || title, new Uint8Array(await dr.arrayBuffer()));
      status(n ? `${t('Added')} ${title} ${rel.tag || ''}` : t('No mods found in those files.'));
      inferFolder();
      for (const m of S.mods) classify(m);
      renderMods(); renderFiles(); renderExport();
    } catch (err) {
      status(`${title}: ${err.message}`, true);
    } finally {
      b.disabled = false;
    }
  });

  // --- file list --------------------------------------------------------------------

  function changeTag(key) {
    const w = winner(key);
    if (!w) return '';
    if (w.id === 'manual') return `<span class="ae-tag mod">${esc(t('Replaced'))}</span>`;
    const isNew = !S.byKey.has(key);
    return `<span class="ae-tag ${isNew ? 'warn' : 'mod'}">${esc((isNew ? t('New from') : t('From')) + ' ' + w.label)}</span>`;
  }

  function buildView() {
    const q = S.query.trim().toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    const changed = changedKeys();
    const rows = [];
    const push = (key, e) => {
      if (terms.length && !terms.every((x) => key.includes(x))) return;
      if (S.filter === 'changed' && !changed.has(key)) return;
      if (S.filter === 'problem' && (!e || !entryProblem(e))) return;
      rows.push({ key, e });
    };
    for (const e of S.entries) push(e.key, e);
    for (const k of changed) if (!S.byKey.has(k)) push(k, null);
    if (!terms.length) rows.sort((a, b) => a.key.localeCompare(b.key));
    else rows.sort((a, b) => (a.key.startsWith(terms[0]) ? 0 : 1) - (b.key.startsWith(terms[0]) ? 0 : 1) || a.key.localeCompare(b.key));
    return rows;
  }

  function renderFiles() {
    if (!S.entries.length) return;
    const selKey = S.view[S.selected] && S.view[S.selected].key;
    S.view = buildView();
    S.selected = selKey ? S.view.findIndex((r) => r.key === selKey) : -1;
    const rows = S.view.slice(0, S.shown);
    const problemTag = { missing: t('Archive not added'), unreadable: t('Archive unreadable'), damaged: t('Damaged') };
    $('ae-list').innerHTML = rows.map((r, i) => {
      const p = r.e ? entryProblem(r.e) : '';
      const tags = (p ? `<span class="ae-tag ${p === 'missing' ? '' : 'bad'}">${esc(problemTag[p])}</span>` : '') + changeTag(r.key);
      const size = r.e ? r.e.size : winner(r.key).bytes.length;
      return `<li class="ae-row" role="option" id="ae-r${i}" data-i="${i}" aria-selected="${i === S.selected}">
        <span class="ae-row-name">${esc(r.e ? r.e.name : r.key)}</span><span class="ae-row-size">${fmtBytes(size)}</span>
        <span class="ae-row-tags">${tags}</span></li>`;
    }).join('');
    $('ae-list').setAttribute('aria-activedescendant', S.selected >= 0 && S.selected < S.shown ? 'ae-r' + S.selected : '');
    $('ae-more').hidden = S.view.length <= S.shown;
    const total = S.entries.length;
    $('ae-count').textContent = S.view.length === total && S.filter === 'all' && !S.query
      ? `${total.toLocaleString()} ${t('files')}`
      : `${S.view.length.toLocaleString()} ${t('of')} ${total.toLocaleString()} ${t('files')}`;
    $('ae-extract').disabled = !S.view.length;
  }

  function select(i, scroll) {
    if (i < 0 || i >= S.view.length) return;
    if (i >= S.shown) { S.shown = Math.ceil((i + 1) / PAGE) * PAGE; }
    S.selected = i;
    renderFiles();
    const row = $('ae-r' + i);
    if (row && scroll) row.scrollIntoView({ block: 'nearest' });
    renderPreview();
  }

  $('ae-list').addEventListener('click', (ev) => {
    const li = ev.target.closest('.ae-row');
    if (li) select(Number(li.dataset.i));
  });
  $('ae-list').addEventListener('keydown', (ev) => {
    const map = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 };
    if (ev.key in map) {
      ev.preventDefault();
      select(Math.max(0, Math.min(S.view.length - 1, (S.selected < 0 ? -1 : S.selected) + map[ev.key])), true);
    } else if (ev.key === 'Home' || ev.key === 'End') {
      ev.preventDefault();
      select(ev.key === 'Home' ? 0 : S.view.length - 1, true);
    }
  });
  $('ae-more').addEventListener('click', () => { S.shown += PAGE; renderFiles(); });
  $('ae-search').addEventListener('input', debounce(() => {
    S.query = $('ae-search').value; S.shown = PAGE; renderFiles();
  }, 120));
  $('ae-filter').addEventListener('change', (ev) => { S.filter = ev.target.value; S.shown = PAGE; renderFiles(); });

  // --- preview ----------------------------------------------------------------------

  async function currentBytes(key) {
    const w = winner(key);
    if (w) return w.bytes;
    return originalBytes(S.byKey.get(key));
  }

  function hexDump(u8) {
    const lines = [];
    const n = Math.min(u8.length, 4096);
    for (let o = 0; o < n; o += 16) {
      const row = u8.subarray(o, Math.min(o + 16, n));
      const hex = [...row].map((b) => b.toString(16).padStart(2, '0')).join(' ');
      const asc = [...row].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
      lines.push(o.toString(16).padStart(8, '0') + '  ' + hex.padEnd(48) + ' ' + asc);
    }
    return lines.join('\n');
  }

  function looksText(u8) {
    const n = Math.min(u8.length, 8192);
    for (let i = 0; i < n; i++) if (u8[i] === 0) return false;
    try { new TextDecoder('utf-8', { fatal: true }).decode(u8.subarray(0, n)); return true; } catch (_) { return false; }
  }

  let previewToken = 0;
  async function renderPreview() {
    const el = $('ae-preview');
    if (S.previewUrl) { URL.revokeObjectURL(S.previewUrl); S.previewUrl = ''; }
    const row = S.view[S.selected];
    if (!row) { el.innerHTML = `<p class="ae-empty">${esc(t('Pick a file to see it here.'))}</p>`; return; }
    const token = ++previewToken;
    const { key, e } = row;
    const name = e ? e.name : key;
    const w = winner(key);
    const problem = e ? entryProblem(e) : '';
    const facts = [];
    if (e) facts.push(`${archiveFile(e.archive)} @ ${e.offset.toLocaleString()}`, fmtBytes(e.size), 'FNV ' + e.hash.toString(16).padStart(8, '0'));
    if (w) facts.push(`${t('Now')} ${fmtBytes(w.bytes.length)} ${t('from')} ${w.label}`);
    const canRead = !!w || (e && !problem) || (e && problem === 'damaged');
    el.innerHTML = `<div class="ae-pv-head"><p class="ae-pv-name">${esc(name)}</p>${changeTag(key)}</div>
      <p class="ae-pv-facts">${esc(facts.join(' · '))}</p>
      <div class="ae-pv-actions">
        <button type="button" class="ae-btn ae-btn-sm" data-act="save" ${canRead ? '' : 'disabled'}><i class="fa-solid fa-download" aria-hidden="true"></i>${esc(w ? t('Save new version') : t('Save file'))}</button>
        ${w && e && !problem ? `<button type="button" class="ae-btn ae-btn-sm" data-act="orig"><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i>${esc(t('Save original'))}</button>` : ''}
        ${e ? `<button type="button" class="ae-btn ae-btn-sm" data-act="replace"><i class="fa-solid fa-file-import" aria-hidden="true"></i>${esc(t('Replace…'))}</button>` : ''}
        ${S.manual.has(key) ? `<button type="button" class="ae-btn ae-btn-sm" data-act="restore"><i class="fa-solid fa-rotate-left" aria-hidden="true"></i>${esc(t('Undo replacement'))}</button>` : ''}
      </div>
      <div class="ae-pv-body" id="ae-pv-body"></div>`;
    const body = $('ae-pv-body');
    if (!canRead) {
      body.innerHTML = `<p class="ae-pv-note">${esc(problem === 'missing' ? t('Add') + ' ' + archiveFile(e.archive) + ' ' + t('to open this file.') : t('This archive could not be read.'))}</p>`;
      return;
    }
    let bytes;
    try { bytes = await currentBytes(key); } catch (err) { if (token === previewToken) body.textContent = err.message; return; }
    if (token !== previewToken) return;
    const x = ext(name);
    if (problem === 'damaged' && !w) body.insertAdjacentHTML('beforebegin', `<p class="ae-pv-note bad-c">${esc(t('This file doesn\'t match its checksum, so it is probably damaged.'))}</p>`);
    if (IMG_MIME[x]) {
      S.previewUrl = URL.createObjectURL(new Blob([bytes], { type: IMG_MIME[x] }));
      body.innerHTML = `<img alt="${esc(name)}" src="${S.previewUrl}">`;
    } else if (x === 'dds' && window.decodeDDS) {
      try {
        const img = window.decodeDDS(bytes.slice().buffer);
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        c.getContext('2d').putImageData(new ImageData(img.rgba, img.width, img.height), 0, 0);
        c.setAttribute('role', 'img');
        c.setAttribute('aria-label', name);
        body.replaceChildren(c);
        body.insertAdjacentHTML('beforeend', `<p class="ae-pv-note">${img.width} × ${img.height}</p>`);
      } catch (_) {
        body.innerHTML = `<pre>${esc(hexDump(bytes))}</pre>`;
      }
    } else if (TEXT_EXT.has(x) || looksText(bytes)) {
      const max = 256 * 1024;
      const text = new TextDecoder().decode(bytes.subarray(0, max));
      body.innerHTML = `<pre>${esc(text)}</pre>${bytes.length > max ? `<p class="ae-pv-note">${esc(t('Showing the first 256 KB.'))}</p>` : ''}`;
    } else {
      body.innerHTML = `<pre>${esc(hexDump(bytes))}</pre>${bytes.length > 4096 ? `<p class="ae-pv-note">${esc(t('Showing the first 4 KB as hex.'))}</p>` : ''}`;
    }
  }

  let replaceKey = '';
  $('ae-preview').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button[data-act]');
    const row = S.view[S.selected];
    if (!b || !row) return;
    const { key, e } = row;
    const name = e ? e.name : key;
    try {
      if (b.dataset.act === 'save') save(new Blob([await currentBytes(key)]), name);
      else if (b.dataset.act === 'orig') save(new Blob([await originalBytes(e)]), name);
      else if (b.dataset.act === 'replace') { replaceKey = key; $('ae-input-replace').click(); }
      else if (b.dataset.act === 'restore') {
        S.manual.delete(key);
        renderMods(); renderFiles(); renderPreview(); renderExport();
      }
    } catch (err) { status(err.message, true); }
  });
  $('ae-input-replace').addEventListener('change', async (ev) => {
    const f = ev.target.files[0];
    ev.target.value = '';
    if (!f || !replaceKey) return;
    S.manual.set(replaceKey, { bytes: await readBytes(f), from: f.name });
    S.picks.set(replaceKey, 'manual');
    renderMods(); renderFiles(); renderPreview(); renderExport();
    status(`${replaceKey} ${t('will be replaced with')} ${f.name}`);
  });

  $('ae-extract').addEventListener('click', async () => {
    if (S.busy) return;
    const rows = S.view.slice();
    const unreadable = rows.filter((r) => r.e && !winner(r.key) && ['missing', 'unreadable'].includes(entryProblem(r.e)));
    const ok = rows.filter((r) => !unreadable.includes(r));
    if (!ok.length) { status(t('None of these files can be read until their archives are added.'), true); return; }
    S.busy = true;
    try {
      const zip = A.zipWriter();
      const prefix = (S.folder ? S.folder + '/' : '');
      ok.sort((a, b) => (a.e ? a.e.archive : 1e9) - (b.e ? b.e.archive : 1e9));
      let n = 0;
      for (const r of ok) {
        if (++n % 500 === 0) { status(`${t('Extracting')} ${n}/${ok.length}…`); await new Promise((res) => setTimeout(res)); }
        zip.add(prefix + (r.e ? r.e.name : r.key), await currentBytes(r.key));
      }
      save(zip.blob(), (S.folder ? S.folder.replace(/\//g, '_') : 'archive') + '-files.zip');
      status(`${t('Extracted')} ${ok.length.toLocaleString()} ${t('files')}${unreadable.length ? `; ${unreadable.length} ${t('skipped because their archive is missing')}` : ''}.`);
    } catch (err) {
      status(err.message, true);
    } finally {
      S.busy = false;
    }
  });

  // --- export -------------------------------------------------------------------------

  // Final change set: entry -> bytes for replacements, plus brand-new files.
  function plan() {
    const replace = new Map(), add = [];
    for (const k of changedKeys()) {
      const w = winner(k);
      if (!w) continue;
      const e = S.byKey.get(k);
      if (e) {
        if (w.bytes.length === e.size && A.fnv(w.bytes) === e.hash) continue;
        replace.set(e, w.bytes);
      } else {
        add.push({ name: baseName(normPath(w.path || k)).toLowerCase(), key: k, bytes: w.bytes });
      }
    }
    add.sort((a, b) => a.name.localeCompare(b.name));
    return { replace, add };
  }

  function renderExport() {
    if (!S.entries.length) return;
    const { replace, add } = plan();
    const mode = document.querySelector('input[name="ae-mode"]:checked').value;
    const all = [...S.archives.values()];
    const allUsable = all.every((a) => archiveUsable(a.index));
    const fullRadio = document.querySelector('input[name="ae-mode"][value="full"]');
    fullRadio.disabled = !allUsable;
    fullRadio.closest('.ae-mode').classList.toggle('off', !allUsable);
    if (!allUsable && mode === 'full') document.querySelector('input[name="ae-mode"][value="minimal"]').checked = true;
    const need = neededArchives(replace, add);
    const lacking = need.filter((i) => !archiveUsable(i));
    const parts = [];
    if (!replace.size && !add.length) parts.push(t('No changes yet. Replace a file or add a mod, or repack as it is.'));
    else {
      parts.push(`${pl(replace.size, 'file replaced', 'files replaced')}, ${pl(add.length, 'new file', 'new files')}.`);
      if (add.length) parts.push(t('New files are added to the index, but the game only loads names it asks for.'));
    }
    if (lacking.length) parts.push(`${t('Add')} ${lacking.map(archiveFile).join(', ')} ${t('to save these changes.')}`);
    $('ae-summary').textContent = parts.join(' ');
    const effMode = document.querySelector('input[name="ae-mode"]:checked').value;
    $('ae-export').disabled = S.busy || (effMode === 'minimal' ? (lacking.length > 0 || (!replace.size && !add.length)) : !allUsable);
    $('ae-reset').disabled = !S.manual.size && !S.mods.length;
  }
  document.querySelectorAll('input[name="ae-mode"]').forEach((r) => r.addEventListener('change', renderExport));

  function neededArchives(replace, add) {
    const s = new Set([...replace.keys()].map((e) => e.archive));
    if (add.length) {
      const last = Math.max(...S.archives.keys());
      if (archiveUsable(last)) s.add(last);
    }
    return [...s].sort((a, b) => a - b);
  }

  async function exportSet() {
    const mode = document.querySelector('input[name="ae-mode"]:checked').value;
    const { replace, add } = plan();
    const entries = S.entries.map((e) => ({ ...e }));
    const orig = new Map(S.entries.map((e, i) => [entries[i], e]));
    const bytesOf = async (ne) => replace.get(orig.get(ne)) || await originalBytes(orig.get(ne));
    const maxIndex = Math.max(...S.archives.keys());
    const out = [];   // [index, content]
    const unused = [];

    const newEntries = add.map((a) => ({ name: a.name, rawName: null, key: a.key, bytes: a.bytes }));
    if (mode === 'minimal') {
      const touched = neededArchives(replace, add);
      let next = maxIndex + 1;
      const groups = touched.map((k) => ({ k, list: entries.filter((e) => e.archive === k).sort((a, b) => a.offset - b.offset) }));
      let addTarget = groups.find((g) => g.k === maxIndex);
      if (newEntries.length && !addTarget) { addTarget = { k: next++, list: [] }; groups.push(addTarget); }
      if (addTarget) addTarget.list.push(...newEntries);
      for (const g of groups) {
        status(`${t('Packing')} ${archiveFile(g.k)}…`);
        const files = [];
        for (const ne of g.list) files.push(ne.bytes ? ne.bytes : await bytesOf(ne));
        const placed = A.pack(files.map((f) => f.length));
        const remap = new Map();
        const chunks = new Map();
        placed.forEach((p, i) => {
          if (!remap.has(p.archive)) remap.set(p.archive, p.archive === 0 ? g.k : next++);
          const idx = remap.get(p.archive);
          const ne = g.list[i];
          ne.archive = idx; ne.offset = p.offset; ne.size = files[i].length;
          if (ne.bytes || replace.has(orig.get(ne))) ne.hash = A.fnv(files[i]);
          if (!chunks.has(idx)) chunks.set(idx, []);
          chunks.get(idx).push({ offset: p.offset, bytes: files[i] });
        });
        for (const [idx, fs] of chunks) out.push([idx, A.buildContent(fs)]);
      }
    } else {
      const order = entries.slice().sort((a, b) => a.archive - b.archive || a.offset - b.offset).concat(newEntries);
      const sizes = [];
      for (const ne of order) sizes.push(ne.bytes ? ne.bytes.length : (replace.get(orig.get(ne)) || { length: orig.get(ne).size }).length);
      const placed = A.pack(sizes);
      const byArchive = new Map();
      placed.forEach((p, i) => {
        if (!byArchive.has(p.archive)) byArchive.set(p.archive, []);
        byArchive.get(p.archive).push(i);
      });
      for (const [idx, ids] of byArchive) {
        status(`${t('Packing')} ${archiveFile(idx)} (${idx + 1}/${byArchive.size})…`);
        const fs = [];
        for (const i of ids) {
          const ne = order[i];
          const b = ne.bytes ? ne.bytes : await bytesOf(ne);
          fs.push({ offset: placed[i].offset, bytes: b, ne });
        }
        for (const f of fs) {
          f.ne.archive = idx; f.ne.offset = f.offset; f.ne.size = f.bytes.length;
          if (f.ne.bytes || replace.has(orig.get(f.ne))) f.ne.hash = A.fnv(f.bytes);
        }
        const content = A.buildContent(fs);
        let same = false;
        if (S.archives.has(idx)) {
          const old = await archiveContent(idx);
          same = old.length === content.length && A.fnv(old) === A.fnv(content) && fs.every((f) => S.archives.get(idx) && orig.get(f.ne) && orig.get(f.ne).archive === idx);
        }
        if (!same) out.push([idx, content]);
        await new Promise((r) => setTimeout(r));
      }
      for (const i of S.archives.keys()) if (!byArchive.has(i)) unused.push(i);
    }

    const finalEntries = entries.concat(newEntries.map((ne) => ({ name: ne.name, archive: ne.archive, offset: ne.offset, size: ne.size, hash: ne.hash })));
    const zip = A.zipWriter();
    const prefix = (S.folder ? S.folder : 'archive') + '/';
    zip.add(prefix + 'index.tfi', A.writeTfi(finalEntries));
    out.sort((a, b) => a[0] - b[0]);
    for (const [idx, content] of out) {
      status(`${t('Compressing')} ${archiveFile(idx)}…`);
      zip.add(prefix + archiveFile(idx), A.deflateTfa(content));
    }
    save(zip.blob(), (S.folder ? S.folder.replace(/\//g, '_') : 'archive') + '-modified.zip');
    let msg = out.length
      ? `${t('Saved index.tfi and')} ${out.map((o) => archiveFile(o[0])).join(', ')}. ${t('Copy them over the originals in the game folder.')}`
      : t('Saved index.tfi. Every archive came out identical to the one you have, so none were needed.');
    if (unused.length) msg += ` ${t('No longer used, delete from the folder:')} ${unused.map(archiveFile).join(', ')}.`;
    status(msg);
  }

  $('ae-export').addEventListener('click', async () => {
    if (S.busy) return;
    S.busy = true;
    $('ae-export').disabled = true;
    try { await exportSet(); } catch (err) { status(t('Could not build the new set: ') + err.message, true); } finally {
      S.busy = false;
      renderExport();
    }
  });
  $('ae-reset').addEventListener('click', () => {
    S.manual.clear(); S.mods = []; S.picks.clear();
    renderMods(); renderFiles(); renderPreview(); renderExport();
    status(t('All changes undone.'));
  });

  // --- input --------------------------------------------------------------------------

  $('ae-folder').addEventListener('change', (ev) => setFolder(ev.target.value, !!ev.target.value.trim()));

  $('ae-pick-folder').addEventListener('click', () => $('ae-input-folder').click());
  $('ae-pick-files').addEventListener('click', () => $('ae-input-files').click());
  $('ae-add-mod').addEventListener('click', () => $('ae-input-mod').click());

  $('ae-input-folder').addEventListener('change', (ev) => {
    const all = [...ev.target.files];
    ev.target.value = '';
    if (!all.length) return;
    const top = all.filter((f) => (f.webkitRelativePath || f.name).split('/').length === 2);
    const hint = (all[0].webkitRelativePath || '').split('/')[0];
    if (!top.some((f) => /\.tfi$/i.test(f.name)) && all.some((f) => /\.tfi$/i.test(f.name))) {
      status(t('That folder holds several game folders. Pick one of them, like ui or blueprints.'), true);
      return;
    }
    loadSet(top, hint);
  });
  $('ae-input-files').addEventListener('change', (ev) => { const fs = [...ev.target.files]; ev.target.value = ''; if (fs.length) loadSet(fs, ''); });
  $('ae-input-mod').addEventListener('change', (ev) => { const fs = [...ev.target.files]; ev.target.value = ''; if (fs.length) addModFiles(fs); });

  const drop = $('ae-drop');
  ['dragenter', 'dragover'].forEach((n) => drop.addEventListener(n, (ev) => { ev.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((n) => drop.addEventListener(n, () => drop.classList.remove('over')));
  drop.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    const items = [...(ev.dataTransfer.items || [])].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    const files = [];
    let hint = '';
    const fileOf = (entry) => new Promise((res, rej) => entry.file(res, rej));
    const readDir = (dir) => new Promise((res, rej) => {
      const r = dir.createReader(), all = [];
      const next = () => r.readEntries((batch) => { if (!batch.length) res(all); else { all.push(...batch); next(); } }, rej);
      next();
    });
    try {
      for (const it of items) {
        if (it.isFile) files.push(await fileOf(it));
        else if (it.isDirectory) {
          hint = it.name;
          const kids = await readDir(it);
          for (const k of kids) if (k.isFile) files.push(await fileOf(k));
          if (!kids.some((k) => k.isFile && /\.tfi$/i.test(k.name)) && kids.some((k) => k.isDirectory)) {
            status(t('That folder holds several game folders. Pick one of them, like ui or blueprints.'), true);
            return;
          }
        }
      }
    } catch (_) {
      files.push(...ev.dataTransfer.files);
    }
    if (!files.length) return;
    const onlyMods = files.every((f) => /\.(tmod|tpack)$/i.test(f.name));
    if (onlyMods) addModFiles(files);
    else loadSet(files, hint);
  });
  // Dropping onto the rest of the page shouldn't navigate away from the work.
  window.addEventListener('dragover', (ev) => ev.preventDefault());
  window.addEventListener('drop', (ev) => { if (!drop.contains(ev.target)) ev.preventDefault(); });
})();
