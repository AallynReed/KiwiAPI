/* /structure-archive: the list of builds, and one build in 3D. */
(function () {
  'use strict';

  const { fetchJSON } = window.BTTUtil;
  const BASE = '/structure-archive';
  const PAGE = 36;
  const $ = (id) => document.getElementById(id);

  function t(s) { return window.BTTi18n && window.BTTi18n.t ? window.BTTi18n.t(s) : s; }
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function entryHref(id) {
    return BASE + '/' + id.split('/').map(encodeURIComponent).join('/');
  }
  function safeHref(href) {
    if (typeof href !== 'string') return null;
    if (href.startsWith(BASE + '/')) return entryHref(href.slice(BASE.length + 1));
    try {
      const u = new URL(href);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch (e) { return null; }
  }
  function spans(list, into) {
    (list || []).forEach(function (s) {
      const href = s.href ? safeHref(s.href) : null;
      let n;
      if (href) { n = el('a', null, s.text); n.href = href; }
      else if (s.code) n = el('code', null, s.text);
      else n = document.createTextNode(s.text);
      into.appendChild(n);
    });
  }

  const path = decodeURIComponent(location.pathname.replace(/\/+$/, ''));
  const entryId = path.startsWith(BASE + '/') ? path.slice(BASE.length + 1) : '';
  if (entryId) showEntry(entryId); else showList();

  /* The list */
  function showList() {
    const state = { data: null, group: '', kind: '', q: '', shown: PAGE };
    const params = new URLSearchParams(location.search);
    state.q = params.get('q') || '';
    $('sa-q').value = state.q;

    fetchJSON('/site/structure-archive').then(function (data) {
      state.data = data;
      const groups = data.groups.filter(function (g) { return data.entries.some(function (e) { return e.group === g; }); });
      state.group = groups.indexOf(params.get('group')) >= 0 ? params.get('group') : (groups[0] || '');
      render();
      renderCredits(data.credits);
      document.addEventListener('btt-lang-changed', render);
    }).catch(function () {
      $('sa-count').textContent = t('The archive could not be loaded. Try again in a moment.');
    });

    $('sa-q').addEventListener('input', function () {
      state.q = this.value.trim();
      state.shown = PAGE;
      render();
    });
    $('sa-more').addEventListener('click', function () {
      state.shown += PAGE;
      render();
    });

    function matches(e) {
      if (!state.q) return true;
      const hay = [e.name, e.credit.join(' '), e.tags.join(' '), e.id, e.type].join(' ').toLowerCase();
      return state.q.toLowerCase().split(/\s+/).every(function (w) { return hay.indexOf(w) >= 0; });
    }

    function render() {
      const data = state.data;
      if (!data) return;
      const found = data.entries.filter(matches);
      const tabs = $('sa-tabs');
      tabs.textContent = '';
      data.groups.forEach(function (g) {
        const n = found.filter(function (e) { return e.group === g; }).length;
        if (!data.entries.some(function (e) { return e.group === g; })) return;
        const b = el('button', 'sa-tab');
        b.type = 'button';
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', String(g === state.group));
        b.tabIndex = g === state.group ? 0 : -1;
        b.dataset.group = g;
        b.appendChild(document.createTextNode(t(g) + ' '));
        b.appendChild(el('span', 'sa-tab-n', String(n)));
        tabs.appendChild(b);
      });
      const inGroup = found.filter(function (e) { return e.group === state.group; });
      const kinds = {};
      inGroup.forEach(function (e) { kinds[e.kind] = (kinds[e.kind] || 0) + 1; });
      const allKinds = {};
      data.entries.filter(function (e) { return e.group === state.group; }).forEach(function (e) { allKinds[e.kind] = true; });
      if (state.kind && !allKinds[state.kind]) state.kind = '';
      const row = $('sa-kinds');
      row.textContent = '';
      const names = Object.keys(allKinds).sort(function (a, b) {
        return (a === 'Other') - (b === 'Other') || a.localeCompare(b);
      });
      if (names.length > 1) {
        [''].concat(names).forEach(function (k) {
          const b = el('button', 'sa-kind');
          b.type = 'button';
          b.dataset.kind = k;
          b.setAttribute('aria-pressed', String(k === state.kind));
          b.appendChild(document.createTextNode((k ? t(k) : t('All')) + ' '));
          b.appendChild(el('span', 'sa-kind-n', String(k ? (kinds[k] || 0) : inGroup.length)));
          row.appendChild(b);
        });
      }
      const list = inGroup.filter(function (e) { return !state.kind || e.kind === state.kind; });
      const rows = $('sa-rows');
      rows.textContent = '';
      list.slice(0, state.shown).forEach(function (e) {
        const li = el('li', 'sa-row');
        const a = el('a');
        a.href = entryHref(e.id);
        a.appendChild(el('span', 'sa-row-name', e.name));
        e.tags.forEach(function (tag) { a.appendChild(el('span', 'sa-tag', t(tag))); });
        if (e.credit.length) a.appendChild(el('span', 'sa-row-by', t('by') + ' ' + e.credit.join(', ')));
        if (e.pieces > 1) a.appendChild(el('span', 'sa-row-n', e.pieces + ' ' + t('pieces')));
        li.appendChild(a);
        rows.appendChild(li);
      });
      if (!list.length) rows.appendChild(el('li', 'sa-empty', t('Nothing matches that search.')));
      $('sa-count').textContent = list.length
        ? t('Showing') + ' ' + Math.min(state.shown, list.length) + ' ' + t('of') + ' ' + list.length
        : '';
      $('sa-more').hidden = list.length <= state.shown;
    }

    $('sa-tabs').addEventListener('click', function (ev) {
      const b = ev.target.closest('.sa-tab');
      if (!b) return;
      pickGroup(b.dataset.group);
    });
    $('sa-tabs').addEventListener('keydown', function (ev) {
      const tabs = Array.prototype.slice.call(this.querySelectorAll('.sa-tab'));
      const at = tabs.findIndex(function (b) { return b.dataset.group === state.group; });
      let next = -1;
      if (ev.key === 'ArrowRight') next = (at + 1) % tabs.length;
      else if (ev.key === 'ArrowLeft') next = (at - 1 + tabs.length) % tabs.length;
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = tabs.length - 1;
      if (next < 0) return;
      ev.preventDefault();
      pickGroup(tabs[next].dataset.group);
      const now = this.querySelector('.sa-tab[aria-selected="true"]');
      if (now) now.focus();
    });
    $('sa-kinds').addEventListener('click', function (ev) {
      const b = ev.target.closest('.sa-kind');
      if (!b) return;
      state.kind = b.dataset.kind;
      state.shown = PAGE;
      render();
      const now = this.querySelector('.sa-kind[data-kind="' + CSS.escape(state.kind) + '"]');
      if (now) now.focus();
    });

    function pickGroup(g) {
      state.group = g;
      state.kind = '';
      state.shown = PAGE;
      render();
    }
  }

  function renderCredits(blocks) {
    if (!blocks || !blocks.length) return;
    const body = $('sa-credits-body');
    blocks.forEach(function (b) {
      if (b.type === 'heading') {
        if (b.level === 1) return;
        const n = el(b.level === 2 ? 'h3' : 'h4');
        spans(b.text, n);
        body.appendChild(n);
      } else if (b.type === 'paragraph') {
        const p = el('p');
        spans(b.text, p);
        body.appendChild(p);
      } else if (b.type === 'table') {
        const box = el('div', 'sa-table-box');
        box.tabIndex = 0;
        const table = el('table', 'sa-table');
        const head = el('tr');
        b.head.forEach(function (c) { const th = el('th'); th.scope = 'col'; spans(c, th); head.appendChild(th); });
        table.appendChild(el('thead')).appendChild(head);
        const tbody = el('tbody');
        b.rows.forEach(function (r) {
          const tr = el('tr');
          r.forEach(function (c) { const td = el('td'); spans(c, td); tr.appendChild(td); });
          tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        box.appendChild(table);
        body.appendChild(box);
      }
    });
    $('sa-credits').hidden = false;
  }

  /* One build */
  function showEntry(id) {
    $('sa-list').hidden = true;
    $('sa-crumbs').hidden = false;
    $('sa-entry').hidden = false;
    const stage = $('sa-stage');
    const choice = $('sa-choice');
    const again = $('sa-again');
    const meta = $('sa-meta');
    let viewer = null;
    let seed = 0;
    let entry = null;

    fetch('/site/structure-archive/entry?id=' + encodeURIComponent(id), { headers: { Accept: 'application/json' } }).then(function (res) {
      if (res.ok) return res.json();
      const err = new Error('HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }).then(function (e) {
      entry = e;
      document.title = e.name + ' - ' + t('Structure Archive') + ' - Better Trove Tools';
      $('sa-title').removeAttribute('data-i18n');
      $('sa-title').textContent = e.name;
      const facts = [];
      facts.push(e.type ? t(e.type) : t(e.group));
      if (e.pieces.length > 1) facts.push(e.pieces.length + ' ' + t('pieces'));
      $('sa-facts').textContent = facts.join(' · ');
      $('sa-facts').hidden = false;
      if (e.credit.length) {
        $('sa-credit').textContent = t('Created by') + ' ' + e.credit.join(', ');
        $('sa-credit').hidden = false;
      }
      $('sa-path').textContent = e.id;
      if (e.missing.length) {
        $('sa-missing').textContent = t('Named in the manifest but not in the archive:') + ' ' + e.missing.join(', ');
        $('sa-missing').hidden = false;
      }
      const options = [];
      if (e.whole) options.push([e.id, !e.rooms ? t('The whole build') : e.partial ? t('The recorded part') : t('A whole recorded one')]);
      if (e.rooms) {
        again.removeAttribute('data-i18n');
        again.textContent = t('Show another one');
        $('sa-whole-note').removeAttribute('data-i18n');
        $('sa-whole-note').textContent = t('Every copy is one the game made, put together from its recorded rooms.');
        $('sa-roof-note').hidden = false;
      }
      e.pieces.forEach(function (p) {
        options.push([p.id, t('Piece:') + ' ' + p.name + (p.section ? ' (' + p.section + ')' : '')]);
      });
      if (!options.length) options.push([e.id, e.name]);
      options.forEach(function (o) {
        const opt = el('option', null, o[1]);
        opt.value = o[0];
        choice.appendChild(opt);
      });
      choice.closest('.sa-pick').hidden = options.length < 2;
      choice.addEventListener('change', function () { seed = 0; show(); });
      again.addEventListener('click', function () {
        let next = seed;
        while (next === seed) next = entry.copies ? Math.floor(Math.random() * entry.copies) : 1 + Math.floor(Math.random() * 100);
        seed = next;
        show();
      });
      show();
    }).catch(function (err) {
      $('sa-entry').hidden = true;
      $('sa-title').textContent = t('Not in the archive');
      $('sa-facts').textContent = err && err.status === 404
        ? t('That structure is not in the archive.')
        : t('The archive could not be loaded. Try again in a moment.');
      $('sa-facts').hidden = false;
    });

    function show() {
      const whole = entry.whole && choice.value === entry.id;
      again.hidden = !whole || entry.copies === 1;
      $('sa-whole-note').hidden = !whole;
      if (viewer) viewer.dispose();
      stage.textContent = '';
      meta.textContent = '';
      let url = '/site/structure-archive/model?id=' + encodeURIComponent(choice.value);
      if (whole && seed) url += '&seed=' + seed;
      viewer = window.BlueprintViewer.mount(stage, {
        url: url,
        title: entry.name,
        onMeta: function (m) { meta.textContent = m; },
      });
    }
  }

})();
