/*! Omni UI JS 0.2.3 (omni-ui, ADR 0007). Copy this file in; do not edit it in the product.
 *  Built from tokens/ + packages/css/omni-ui.css by tools/build_tokens.py. */
/* Omni UI behaviour: theme choice, dialogs, toasts and the omni/ palette.
 * Optional: every component works server-rendered without it (docs/components/*.md, no-JS fallbacks).
 * Load as an external file (CSP: no inline script). Chromium 94 floor. No dependencies. */
(function () {
  'use strict';
  var doc = document, root = doc.documentElement;
  var THEME_KEY = 'omni-theme', OLD_THEME_KEY = 'omni-ui-theme'; /* segmented-control.md; the old key is read once */

  /* ---------- Theme (segmented-control.md): light | dark | system ---------- */
  function applyTheme(choice) {
    if (choice === 'light' || choice === 'dark') root.setAttribute('data-theme', choice);
    else root.removeAttribute('data-theme');
  }
  function readTheme() {
    try {
      var v = localStorage.getItem(THEME_KEY), old = localStorage.getItem(OLD_THEME_KEY);
      if (!v && old) { v = old; localStorage.setItem(THEME_KEY, old); }
      if (old) localStorage.removeItem(OLD_THEME_KEY);
      return v || 'system';
    } catch (e) { return 'system'; }
  }
  applyTheme(readTheme());
  doc.addEventListener('change', function (ev) {
    var t = ev.target;
    if (t && t.name === 'o-theme') {
      applyTheme(t.value);
      try { localStorage.setItem(THEME_KEY, t.value); } catch (e) { /* private mode: keep for this page only */ }
    }
  });
  function syncThemeControls() {
    var v = readTheme();
    doc.querySelectorAll('input[name="o-theme"]').forEach(function (i) { i.checked = i.value === v; });
  }

  /* ---------- Dialogs (dialog.md) ---------- */
  var lastTrigger = null;
  doc.addEventListener('click', function (ev) {
    var opener = ev.target.closest && ev.target.closest('[data-o-dialog]');
    if (opener) {
      var dlg = doc.getElementById(opener.getAttribute('data-o-dialog'));
      if (dlg && dlg.showModal) {
        ev.preventDefault();
        lastTrigger = opener;
        dlg.showModal();
        setExpanded(dlg.id, true);
        var first = dlg.querySelector('[autofocus]') || dlg.querySelector('.o-btn--secondary') || dlg.querySelector('button');
        if (first) first.focus();
      }
      return;
    }
    var closer = ev.target.closest && ev.target.closest('[data-o-close]');
    if (closer) {
      var d = closer.closest('dialog');
      if (d) d.close(closer.getAttribute('data-o-close') || '');
    }
  });
  doc.addEventListener('close', function (ev) {
    if (ev.target.tagName !== 'DIALOG') return;
    setExpanded(ev.target.id, false);
    if (lastTrigger) { lastTrigger.focus(); lastTrigger = null; }
  }, true);
  function triggersFor(id) {
    var all = [].slice.call(doc.querySelectorAll('[data-o-dialog]')).filter(function (t) { return t.getAttribute('data-o-dialog') === id; });
    if (id === 'o-palette') all = all.concat([].slice.call(doc.querySelectorAll('[data-o-palette]')));
    return all;
  }
  function setExpanded(id, open) {
    if (!id) return;
    triggersFor(id).forEach(function (t) { t.setAttribute('aria-expanded', open ? 'true' : 'false'); });
  }
  function markTriggers() {
    doc.querySelectorAll('[data-o-dialog], [data-o-palette]').forEach(function (t) {
      t.setAttribute('aria-haspopup', 'dialog');
      if (!t.hasAttribute('aria-expanded')) t.setAttribute('aria-expanded', 'false');
    });
  }

  /* ---------- Toasts (notice-toast.md) ---------- */
  var GLYPH = { critical: '■', warning: '▲', ok: '●', info: '◆', neutral: '○' };
  var DWELL = 6000, DWELL_ACTION = 10000; /* time.dwell.notice / time.dwell.action */
  function region() {
    var r = doc.querySelector('.o-toast-region');
    if (!r) { r = doc.createElement('div'); r.className = 'o-toast-region'; doc.body.appendChild(r); }
    return r;
  }
  function toast(opts) {
    var r = region();
    r.textContent = '';                          /* one at a time */
    var tone = opts.tone || 'ok';
    var el = doc.createElement('div');
    el.className = 'o-toast o-toast--' + tone;
    el.setAttribute('role', tone === 'critical' ? 'alert' : 'status');
    var g = doc.createElement('span'); g.className = 'o-toast__glyph'; g.setAttribute('aria-hidden', 'true'); g.textContent = GLYPH[tone] || GLYPH.ok;
    var m = doc.createElement('span'); m.className = 'o-toast__message'; m.textContent = opts.message;
    el.appendChild(g); el.appendChild(m);
    if (opts.action) {
      var b = doc.createElement('button'); b.type = 'button'; b.className = 'o-toast__action'; b.textContent = opts.action.label;
      b.addEventListener('click', function () { if (opts.action.onClick) opts.action.onClick(); dismiss(); });
      el.appendChild(b);
    }
    r.appendChild(el);
    var timer = null, sticky = tone === 'critical';
    function dismiss() { clearTimeout(timer); if (el.parentNode) el.parentNode.removeChild(el); }
    function arm() { if (!sticky) timer = setTimeout(dismiss, opts.action ? DWELL_ACTION : DWELL); }
    el.addEventListener('mouseenter', function () { clearTimeout(timer); });
    el.addEventListener('mouseleave', arm);
    el.addEventListener('focusin', function () { clearTimeout(timer); });
    el.addEventListener('focusout', arm);
    arm();
    return { dismiss: dismiss };
  }

  /* ---------- omni/ palette (app-shell.md) ---------- */
  function palette() {
    var dlg = doc.getElementById('o-palette');
    if (!dlg) return;
    var input = dlg.querySelector('.o-palette__input');
    var list = dlg.querySelector('.o-palette__list');
    var count = dlg.querySelector('.o-palette__count');
    var data = [];
    try { data = JSON.parse((doc.getElementById('o-links') || {}).textContent || '[]'); } catch (e) { data = []; }
    var active = 0, shown = [];

    function mark(name, q) {
      var frag = doc.createDocumentFragment(), i = q ? name.indexOf(q) : -1;
      if (i < 0) { frag.appendChild(doc.createTextNode(name)); return frag; }
      frag.appendChild(doc.createTextNode(name.slice(0, i)));
      var b = doc.createElement('b'); b.textContent = name.slice(i, i + q.length); frag.appendChild(b);
      frag.appendChild(doc.createTextNode(name.slice(i + q.length)));
      return frag;
    }
    function render() {
      var q = input.value.trim().toLowerCase();
      shown = data.filter(function (d) { return !q || d.name.indexOf(q) >= 0 || (d.desc || '').toLowerCase().indexOf(q) >= 0; });
      active = Math.min(active, Math.max(shown.length - 1, 0));
      list.textContent = '';
      shown.forEach(function (d, i) {
        var li = doc.createElement('li');
        li.className = 'o-palette__option'; li.id = 'o-opt-' + i; li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', i === active ? 'true' : 'false');
        var n = doc.createElement('span'); n.className = 'o-palette__name'; n.appendChild(doc.createTextNode('omni/')); n.appendChild(mark(d.name, q));
        var s = doc.createElement('span'); s.className = 'o-palette__desc'; s.textContent = d.desc || '';
        li.appendChild(n); li.appendChild(s);
        li.addEventListener('click', function () { go(d); });
        list.appendChild(li);
      });
      input.setAttribute('aria-activedescendant', shown.length ? 'o-opt-' + active : '');
      if (count) count.textContent = countLabel(shown.length);
    }
    function countLabel(n) {
      var lang = ((dlg.closest('[lang]') || root).getAttribute('lang') || 'es').toLowerCase();
      if (lang.indexOf('es') === 0) return n === 1 ? '1 resultado' : n + ' resultados';
      return n === 1 ? '1 result' : n + ' results';
    }
    function go(d) { if (d) window.location.href = d.href || ('http://omni/' + d.name); }
    function open() { input.value = ''; active = 0; render(); dlg.showModal(); setExpanded(dlg.id, true); input.focus(); }
    input.addEventListener('input', function () { active = 0; render(); });
    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowDown') { active = Math.min(active + 1, shown.length - 1); render(); ev.preventDefault(); }
      else if (ev.key === 'ArrowUp') { active = Math.max(active - 1, 0); render(); ev.preventDefault(); }
      else if (ev.key === 'Enter') { go(shown[active]); ev.preventDefault(); }
    });
    doc.addEventListener('keydown', function (ev) {
      var typing = /^(INPUT|TEXTAREA|SELECT)$/.test((ev.target || {}).tagName || '') || ev.target.isContentEditable;
      var slash = ev.key === '/' && dlg.hasAttribute('data-o-slash') && !typing && !dlg.open; /* opt-in: WCAG 2.1.4 */
      if ((ev.key === 'k' && (ev.metaKey || ev.ctrlKey)) || slash) {
        ev.preventDefault(); if (!dlg.open) open();
      }
    });
    doc.querySelectorAll('[data-o-palette]').forEach(function (t) {
      t.addEventListener('click', function (ev) { ev.preventDefault(); lastTrigger = t; open(); });
    });
  }

  function ready() { syncThemeControls(); markTriggers(); palette(); }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', ready); else ready();
  window.omni = window.omni || {};
  window.omni.toast = toast;
  window.omni.setTheme = function (v) { applyTheme(v); try { localStorage.setItem(THEME_KEY, v); } catch (e) {} syncThemeControls(); };
})();
window.omni.version = "0.2.3";
