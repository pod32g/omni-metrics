/*! Omni UI JS 0.6.0 (omni-ui, ADR 0007). Copy this file in; do not edit it in the product.
 *  Built from tokens/ + packages/css/omni-ui.css by tools/build_tokens.py. */
/* Omni UI behaviour: theme choice and its change event, token lookup, dialogs, toasts, the omni/ palette,
 * tabs, row menus, comboboxes, copy buttons, toggles, the folding sidebar and the chart series helper.
 * Optional: every component works server-rendered without it (docs/components/*.md, no-JS fallbacks).
 * Load as an external file (CSP: no inline script). Chromium 94 floor. No dependencies.
 * Positions are set through the CSSOM (el.style.top), which style-src 'self' allows; never a style attribute. */
(function () {
  'use strict';
  var doc = document, root = doc.documentElement;
  var THEME_KEY = 'omni-theme', OLD_THEME_KEY = 'omni-ui-theme'; /* segmented-control.md; the old key is read once */
  var darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var uidCount = 0;
  function uid(prefix) { uidCount += 1; return prefix + '-' + uidCount; }
  function es(el) { return pageLang(el).indexOf('es') === 0; }
  function pageLang(el) { return (((el && el.closest && el.closest('[lang]')) || root).getAttribute('lang') || 'es').toLowerCase(); }
  function all(sel, scope) { return [].slice.call((scope || doc).querySelectorAll(sel)); }

  /* ---------- Theme (segmented-control.md): light | dark | system ---------- */
  function applyTheme(choice) {
    if (choice === 'light' || choice === 'dark') root.setAttribute('data-theme', choice);
    else root.removeAttribute('data-theme');
  }
  /* The theme the tokens resolve to, worked out as tokens.css does: operator and tv are always dark. */
  function themeState() {
    var t = root.getAttribute('data-theme'), choice = t === 'light' || t === 'dark' ? t : 'system';
    var theme = choice !== 'system' ? choice : (darkQuery && darkQuery.matches ? 'dark' : 'light');
    if (root.getAttribute('data-profile') === 'operator' || root.getAttribute('data-scale') === 'tv') theme = 'dark';
    return { theme: theme, choice: choice };
  }
  /* omni:themechange on document, once per change of { theme, choice } (0.4.0). Third-party widgets
     (Blockly, chart libraries) listen for it and re-read omni.token() instead of polling. */
  var lastTheme = null;
  function notifyTheme() {
    var now = themeState(), before = lastTheme;
    if (before && before.theme === now.theme && before.choice === now.choice) return;
    lastTheme = now;
    if (!before || typeof window.CustomEvent !== 'function') return;  /* the first reading at load is silent */
    doc.dispatchEvent(new CustomEvent('omni:themechange', { detail: { theme: now.theme, choice: now.choice } }));
  }
  /* The resolved value of --omni-<name> on el (default <html>), trimmed: omni.token('color-accent-fill'). */
  function token(name, el) {
    var prop = String(name);
    if (prop.indexOf('--') !== 0) prop = '--omni-' + prop;
    return window.getComputedStyle(el || root).getPropertyValue(prop).trim();
  }
  /* The product's default when nothing is stored (0.5.0): <html data-o-theme-default="dark">. */
  function productDefault() {
    var d = root.getAttribute('data-o-theme-default');
    return d === 'light' || d === 'dark' ? d : 'system';
  }
  function readTheme() {
    try {
      var v = localStorage.getItem(THEME_KEY), old = localStorage.getItem(OLD_THEME_KEY);
      if (!v && old) { v = old; localStorage.setItem(THEME_KEY, old); }
      if (old) localStorage.removeItem(OLD_THEME_KEY);
      return v === 'light' || v === 'dark' || v === 'system' ? v : productDefault();
    } catch (e) { return productDefault(); }
  }
  applyTheme(readTheme());
  notifyTheme();
  doc.addEventListener('change', function (ev) {
    var t = ev.target;
    if (t && t.name === 'o-theme') {
      applyTheme(t.value);
      try { localStorage.setItem(THEME_KEY, t.value); } catch (e) { /* private mode: keep for this page only */ }
      notifyTheme();
    }
  });
  if (darkQuery) {
    if (darkQuery.addEventListener) darkQuery.addEventListener('change', notifyTheme);
    else if (darkQuery.addListener) darkQuery.addListener(notifyTheme);  /* older Chromium and Safari */
  }
  /* Catches products that set the attributes themselves; changes made above were already announced. */
  if (window.MutationObserver) {
    new MutationObserver(notifyTheme).observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-profile', 'data-scale'] });
  }
  function syncThemeControls() {
    var v = readTheme();
    all('input[name="o-theme"]').forEach(function (i) { i.checked = i.value === v; });
  }

  /* ---------- Focus helpers ---------- */
  var FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), ' +
    'textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
  /* Newer Chromium hides a closed <details> with content-visibility, so its content still has client rects. */
  function inClosedDetails(el) {
    for (var d = el.parentElement && el.parentElement.closest('details:not([open])'); d; d = d.parentElement && d.parentElement.closest('details:not([open])')) {
      var s = d.querySelector(':scope > summary');
      if (!s || !s.contains(el)) return true;
    }
    return false;
  }
  function visible(el) { return !!(el && el.isConnected && el.getClientRects().length && !inClosedDetails(el)); }
  function firstFocusable(el) {
    if (!visible(el)) return null;
    if (el.matches(FOCUSABLE)) return el;
    var list = el.querySelectorAll(FOCUSABLE);
    for (var i = 0; i < list.length; i++) if (visible(list[i])) return list[i];
    return null;
  }
  /* A container that has no control of its own still takes focus, so it never falls to <body>. */
  function landing(el) {
    if (!visible(el)) return null;
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
    return el;
  }

  /* ---------- Dialogs (dialog.md) ---------- */
  /* Each open dialog remembers its own trigger (0.5.0), so a confirm opened from inside a sheet returns focus
     inside the sheet, and the sheet then returns it to the page. A dialog a product opens itself has no entry. */
  var returns = [];
  function remember(dlg, trigger) {
    forget(dlg);
    if (!trigger || trigger === doc.body || trigger === root) return;
    var path = [];
    /* Captured now: a trigger removed later (an async delete) has no ancestors or neighbours left to ask. */
    for (var n = trigger; n && n !== doc.body && n.parentElement; n = n.parentElement) {
      path.push({ node: n, prev: n.previousElementSibling, next: n.nextElementSibling });
    }
    returns.push({ dlg: dlg, trigger: trigger, path: path });
  }
  function forget(dlg) {
    for (var i = returns.length - 1; i >= 0; i--) if (returns[i].dlg === dlg) return returns.splice(i, 1)[0];
    return null;
  }
  /* Where focus goes on close: the trigger; a trigger in a closed <details> (a row menu) gives its summary;
     a removed trigger gives the dialog's data-o-return target, else the next, then the previous surviving
     neighbour at the nearest level (the next row after a delete), else the nearest surviving ancestor. */
  function returnTarget(rec) {
    var t = rec.trigger;
    if (visible(t)) return t;
    var det = t.isConnected && t.closest('details');
    if (det && !det.open) { var sum = det.querySelector('summary'); if (visible(sum)) return sum; }
    var named = rec.dlg.getAttribute('data-o-return'), target = named && doc.getElementById(named);
    if (target) return firstFocusable(target) || landing(target);
    for (var i = 0; i < rec.path.length; i++) {
      var step = rec.path[i];
      if (i > 0 && visible(step.node)) return firstFocusable(step.node) || landing(step.node);
      var near = (step.next && visible(step.next) && firstFocusable(step.next)) || (step.prev && visible(step.prev) && firstFocusable(step.prev));
      if (near) return near;
    }
    return null;
  }
  function restore(rec) {
    var t = returnTarget(rec);
    if (t) t.focus();
    if (!rec.trigger.isConnected || !window.MutationObserver) return;
    /* The delete may land after the dialog closed: follow the trigger for 10 s and move focus if it goes. */
    var timer = null, mo = new MutationObserver(function () {
      if (rec.trigger.isConnected) return;
      mo.disconnect(); clearTimeout(timer);
      var a = doc.activeElement;
      if (a && a !== doc.body && a.isConnected) return;   /* focus already moved somewhere real */
      var next = returnTarget(rec);
      if (next) next.focus();
    });
    mo.observe(doc.body, { childList: true, subtree: true });
    timer = setTimeout(function () { mo.disconnect(); }, 10000);
  }
  /* Initial focus (dialog.md): [autofocus] or [data-autofocus] (React's autoFocus writes no attribute; 0.6.0);
     else a form's first field (not in a confirm); else Cancel. */
  function initialFocus(dlg) {
    var f = dlg.querySelector('[autofocus], [data-autofocus]');
    if (!f && dlg.getAttribute('role') !== 'alertdialog') {
      f = all('input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])', dlg).filter(visible)[0] || null;
    }
    f = f || dlg.querySelector('.o-dialog__footer .o-btn--secondary') || dlg.querySelector('.o-btn--secondary:not(.o-dialog__close)') ||
      dlg.querySelector('button:not(.o-dialog__close)') || dlg.querySelector('button');
    if (f) f.focus();
  }
  function openDialog(dlg, trigger, focusTarget) {
    remember(dlg, trigger);
    dlg.returnValue = '';                          /* so Escape after an earlier confirm never reads as a confirm */
    dlg.showModal();
    setExpanded(dlg.id, true);
    if (typeof focusTarget === 'string') focusTarget = dlg.querySelector(focusTarget);
    if (focusTarget && dlg.contains(focusTarget)) focusTarget.focus(); else initialFocus(dlg);
    watchDialogs();
  }
  doc.addEventListener('click', function (ev) {
    var opener = ev.target.closest && ev.target.closest('[data-o-dialog]');
    if (opener) {
      var dlg = doc.getElementById(opener.getAttribute('data-o-dialog'));
      markTrigger(opener);                       /* triggers a SPA adds later get their ARIA here (0.4.0) */
      if (dlg && dlg.showModal && !dlg.open) {
        ev.preventDefault();
        openDialog(dlg, opener);
      }
      closeMenuOf(opener);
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
    var rec = forget(ev.target);
    if (rec) restore(rec);
  }, true);
  /* An open dialog removed from the page (a SPA navigates away after "Eliminar repositorio") fires no close event
     (0.6.0). While a dialog is open, removals are watched: focus that fell with the dialog goes to its trigger, else the
     trigger's nearest surviving ancestor inside <main>, else <main>. */
  var dialogWatch = null;
  function watchDialogs() {
    if (dialogWatch || !window.MutationObserver || !doc.body) return;
    dialogWatch = new MutationObserver(function (records) {
      records.forEach(function (r) {
        [].forEach.call(r.removedNodes, function (n) {
          if (n.nodeType !== 1) return;
          if (n.matches('dialog[open]')) dialogRemoved(n);
          all('dialog[open]', n).forEach(dialogRemoved);
        });
      });
      if (!doc.querySelector('dialog[open]')) { dialogWatch.disconnect(); dialogWatch = null; }
    });
    dialogWatch.observe(doc.body, { childList: true, subtree: true });
  }
  function dialogRemoved(dlg) {
    var rec = forget(dlg), a = doc.activeElement;
    if (a && a !== doc.body && a.isConnected && !dlg.contains(a)) return;   /* focus is already somewhere real */
    var main = doc.querySelector('main, [role="main"]'), target = null;
    if (rec && visible(rec.trigger)) target = rec.trigger;
    for (var i = 1; rec && !target && i < rec.path.length; i++) {
      var n = rec.path[i].node;
      if (!visible(n)) continue;
      if (main && (n === main || n.contains(main))) break;               /* the page changed around the trigger */
      target = landing(n);
    }
    target = target || (main && landing(main));
    if (target) target.focus();
  }
  /* Dialogs a product opens itself (React's showModal) are watched from the first focus inside them. */
  doc.addEventListener('focusin', function (ev) {
    if (!dialogWatch && ev.target && ev.target.closest && ev.target.closest('dialog[open]')) watchDialogs();
  });
  function triggersFor(id) {
    var list = all('[data-o-dialog]').filter(function (t) { return t.getAttribute('data-o-dialog') === id; });
    if (id === 'o-palette') list = list.concat(all('[data-o-palette]'));
    return list;
  }
  function setExpanded(id, open) {
    if (!id) return;
    triggersFor(id).forEach(function (t) { t.setAttribute('aria-expanded', open ? 'true' : 'false'); });
  }
  var TRIGGER = '[data-o-dialog], [data-o-palette]';
  function markTrigger(t) {
    t.setAttribute('aria-haspopup', 'dialog');
    if (!t.hasAttribute('aria-expanded')) t.setAttribute('aria-expanded', 'false');
  }
  /* Triggers rendered after load (SPA rows) are marked when focus reaches them, before a screen reader names them. */
  doc.addEventListener('focusin', function (ev) {
    var t = ev.target && ev.target.closest && ev.target.closest(TRIGGER);
    if (t) markTrigger(t);
  });

  /* ---------- Toasts (notice-toast.md) ---------- */
  var GLYPH = { critical: '■', warning: '▲', ok: '●', info: '◆', neutral: '○' };
  var DWELL = 6000, DWELL_ACTION = 10000; /* time.dwell.notice / time.dwell.action */
  /* The top-most open dialog: the one holding focus (a modal makes the rest inert), else the last open one. */
  function topDialog() {
    var open = all('dialog[open]'), a = doc.activeElement;
    for (var i = open.length - 1; i >= 0; i--) if (a && open[i].contains(a)) return open[i];
    return open[open.length - 1] || null;
  }
  /* While a modal is open the region goes inside it (0.6.0); a region on <body> sits under the top layer. */
  function region() {
    var host = topDialog(), r = null;
    if (host) r = all('.o-toast-region', host).filter(function (x) { return x.parentNode === host; })[0] || null;
    else r = all('.o-toast-region').filter(function (x) { return !x.closest('dialog'); })[0] || null;   /* never one left in a closed dialog */
    if (!r) { r = doc.createElement('div'); r.className = 'o-toast-region'; (host || doc.body).appendChild(r); }
    return r;
  }
  var shownToast = null;
  function toast(opts) {
    var r = region();
    if (shownToast) shownToast.dismiss();       /* one at a time, even when the last one sits in another region */
    r.textContent = '';
    var tone = GLYPH[opts.tone] ? opts.tone : 'ok';
    var el = doc.createElement('div');
    el.className = 'o-toast o-toast--' + tone;
    el.setAttribute('role', tone === 'critical' ? 'alert' : 'status');
    var g = doc.createElement('span'); g.className = 'o-toast__glyph'; g.setAttribute('aria-hidden', 'true'); g.textContent = GLYPH[tone];
    var m = doc.createElement('span'); m.className = 'o-toast__message'; m.textContent = opts.message;
    el.appendChild(g); el.appendChild(m);
    if (opts.action) {
      var b = doc.createElement('button'); b.type = 'button'; b.className = 'o-toast__action'; b.textContent = opts.action.label;
      b.addEventListener('click', function () { if (opts.action.onClick) opts.action.onClick(); dismiss(); });
      el.appendChild(b);
    }
    var timer = null, sticky = tone === 'critical';
    /* A sticky (critical) toast always has a way out: a close button, as OmniToast has on Apple (0.4.0). */
    if (sticky) {
      var c = doc.createElement('button'); c.type = 'button'; c.className = 'o-toast__close';
      c.setAttribute('aria-label', es(r) ? 'Cerrar' : 'Close');
      c.textContent = '×';
      c.addEventListener('click', function () { dismiss(); });
      el.appendChild(c);
    }
    r.appendChild(el);
    function dismiss() { clearTimeout(timer); if (el.parentNode) el.parentNode.removeChild(el); if (shownToast && shownToast.el === el) shownToast = null; }
    el.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') dismiss(); });  /* notice-toast.md: Escape inside the toast */
    function arm() { if (!sticky) timer = setTimeout(dismiss, opts.action ? DWELL_ACTION : DWELL); }
    el.addEventListener('mouseenter', function () { clearTimeout(timer); });
    el.addEventListener('mouseleave', arm);
    el.addEventListener('focusin', function () { clearTimeout(timer); });
    el.addEventListener('focusout', arm);
    arm();
    shownToast = { el: el, dismiss: dismiss };
    return { dismiss: dismiss };
  }

  /* ---------- omni/ palette (app-shell.md) ---------- */
  function palette() {
    var dlg = doc.getElementById('o-palette');
    if (!dlg || dlg.hasAttribute('data-o-ready')) return;
    dlg.setAttribute('data-o-ready', '');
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
      if (es(dlg)) return n === 1 ? '1 resultado' : n + ' resultados';
      return n === 1 ? '1 result' : n + ' results';
    }
    function go(d) { if (d) window.location.href = d.href || ('http://omni/' + d.name); }
    function open(trigger) {
      remember(dlg, trigger);
      input.value = ''; active = 0; render(); dlg.returnValue = ''; dlg.showModal(); setExpanded(dlg.id, true); input.focus(); watchDialogs();
    }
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
        ev.preventDefault(); if (!dlg.open) open(doc.activeElement);  /* ⌘K returns focus to where it was (0.5.0) */
      }
    });
    all('[data-o-palette]').forEach(function (t) {
      t.addEventListener('click', function (ev) { ev.preventDefault(); open(t); });
    });
  }

  /* ---------- Tabs (layout.md, 0.5.0) ---------- */
  /* [data-o-tabs] holding .o-tabs__tab links to #panels becomes a tablist: roving tabindex, ← → Home End,
     automatic activation. A set whose links go to other pages stays a sub-nav of links. */
  function initTabs(list) {
    if (list.getAttribute('role') === 'tablist') return;
    var tabs = all('.o-tabs__tab', list), pairs = [];
    tabs.forEach(function (t) {
      var href = t.getAttribute('href') || '', id = href.charAt(0) === '#' ? href.slice(1) : t.getAttribute('aria-controls');
      var panel = id && doc.getElementById(id);
      if (panel) pairs.push({ tab: t, panel: panel });
    });
    if (!pairs.length || pairs.length !== tabs.length) return;
    list.setAttribute('role', 'tablist');
    pairs.forEach(function (p) {
      if (!p.tab.id) p.tab.id = p.panel.id + '-tab';
      p.tab.setAttribute('role', 'tab');
      p.tab.setAttribute('aria-controls', p.panel.id);
      p.panel.setAttribute('role', 'tabpanel');
      p.panel.setAttribute('aria-labelledby', p.tab.id);
      if (!p.panel.hasAttribute('tabindex')) p.panel.setAttribute('tabindex', '0');
    });
    var hash = window.location.hash.slice(1), start = 0;
    pairs.forEach(function (p, i) {
      var cur = p.tab.getAttribute('aria-current'), sel = p.tab.getAttribute('aria-selected') === 'true';
      if ((cur && cur !== 'false') || sel) start = i;
    });
    pairs.forEach(function (p, i) { if (hash && p.panel.id === hash) start = i; });
    function select(i, focus) {
      pairs.forEach(function (p, j) {
        var on = i === j;
        p.tab.setAttribute('aria-selected', on ? 'true' : 'false');
        p.tab.setAttribute('tabindex', on ? '0' : '-1');
        p.tab.removeAttribute('aria-current');
        p.panel.hidden = !on;
      });
      if (focus) pairs[i].tab.focus();
      if (typeof window.CustomEvent === 'function') {
        list.dispatchEvent(new CustomEvent('omni:tabchange', { bubbles: true, detail: { tab: pairs[i].tab, panel: pairs[i].panel } }));
      }
    }
    function index(el) { for (var i = 0; i < pairs.length; i++) if (pairs[i].tab === el) return i; return -1; }
    list.addEventListener('click', function (ev) {
      var i = index(ev.target.closest && ev.target.closest('.o-tabs__tab'));
      if (i < 0) return;
      ev.preventDefault();
      select(i, true);
    });
    list.addEventListener('keydown', function (ev) {
      var i = index(ev.target), n = pairs.length, to = -1;
      if (i < 0) return;
      if (ev.key === 'ArrowRight') to = (i + 1) % n;
      else if (ev.key === 'ArrowLeft') to = (i - 1 + n) % n;
      else if (ev.key === 'Home') to = 0;
      else if (ev.key === 'End') to = n - 1;
      if (to < 0) return;
      ev.preventDefault();
      select(to, true);
    });
    select(start, false);
  }

  /* ---------- Row menu (data-table.md, 0.5.0) ---------- */
  /* <details class="o-menu"> works alone. Here: one open at a time, Escape and outside clicks close it,
     choosing an item closes it, and the list is placed with position: fixed so a scrolling table never clips it. */
  function openMenus() { return all('details.o-menu[open]'); }
  function closeMenu(menu, focusSummary) {
    if (!menu || !menu.open) return;
    menu.open = false;
    if (focusSummary) { var s = menu.querySelector('summary'); if (s) s.focus(); }
  }
  function closeMenuOf(el) { closeMenu(el && el.closest && el.closest('details.o-menu'), false); }
  function placeMenu(menu) {
    var list = menu.querySelector('.o-menu__list'), sum = menu.querySelector('summary');
    if (!list || !sum) return;
    var r = sum.getBoundingClientRect(), gap = 4, edge = 8;
    list.style.position = 'fixed'; list.style.right = 'auto'; list.style.bottom = 'auto';
    var w = list.offsetWidth, h = list.offsetHeight, vw = root.clientWidth, vh = window.innerHeight;
    var top = r.bottom + gap;
    if (top + h > vh - edge && r.top - gap - h >= edge) top = r.top - gap - h;   /* no room below: open upwards */
    var left = Math.min(Math.max(r.right - w, edge), Math.max(vw - w - edge, edge));
    list.style.top = top + 'px'; list.style.left = left + 'px';
  }
  function unplaceMenu(menu) {
    var list = menu.querySelector('.o-menu__list');
    if (!list) return;
    ['position', 'top', 'left', 'right', 'bottom'].forEach(function (k) { list.style[k] = ''; });
  }
  doc.addEventListener('toggle', function (ev) {
    var menu = ev.target;
    if (!menu.classList || !menu.classList.contains('o-menu')) return;
    if (menu.open) {
      openMenus().forEach(function (m) { if (m !== menu) closeMenu(m, false); });
      placeMenu(menu);
    } else {
      unplaceMenu(menu);
    }
  }, true);
  doc.addEventListener('click', function (ev) {
    var t = ev.target;
    openMenus().forEach(function (m) {
      if (!m.contains(t)) closeMenu(m, false);
      else if (t.closest('.o-menu__item') && !t.closest('[disabled], [aria-disabled="true"]')) closeMenu(m, false);
    });
  });
  doc.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    var a = doc.activeElement, menus = openMenus();
    var menu = (a && a.closest && a.closest('details.o-menu[open]')) || menus[menus.length - 1];
    if (!menu) return;
    ev.preventDefault();                          /* the menu closes, not the dialog it sits in */
    ev.stopPropagation();
    closeMenu(menu, true);
  }, true);
  /* Scrolling or resizing moves an open list with its button. It closes once the button leaves the window,
     unless focus is inside it (closing would drop focus on <body>). */
  function followMenus() {
    openMenus().forEach(function (m) {
      var s = m.querySelector('summary'), r = s && s.getBoundingClientRect();
      var gone = !r || !visible(s) || r.bottom < 0 || r.top > window.innerHeight;
      if (gone && !m.contains(doc.activeElement)) closeMenu(m, false);
      else placeMenu(m);
    });
  }
  window.addEventListener('resize', followMenus);
  doc.addEventListener('scroll', function (ev) {
    var t = ev.target;
    if (t && t.closest && t.closest('.o-menu__list')) return;
    if (openMenus().length) followMenus();
  }, true);

  /* ---------- Combobox (text-field.md, 0.5.0) ---------- */
  /* [data-o-combobox] with an .o-combobox__input and an .o-combobox__list of .o-combobox__option items.
     It filters as you type; ↓ ↑ move the active option (aria-activedescendant), Enter picks, Escape closes.
     Picking sets the input to the option's label, an optional .o-combobox__value to its data-value, and fires
     omni:select on the combobox with { value, label }. */
  function initCombobox(box) {
    if (box.hasAttribute('data-o-ready')) return;
    var input = box.querySelector('.o-combobox__input'), list = box.querySelector('.o-combobox__list');
    if (!input || !list) return;
    box.setAttribute('data-o-ready', '');
    if (!list.id) list.id = uid('o-combobox');
    var options = all('.o-combobox__option', list), empty = list.querySelector('.o-combobox__empty'), hidden = box.querySelector('.o-combobox__value');
    options.forEach(function (o, i) {
      if (!o.id) o.id = list.id + '-opt-' + i;
      o.setAttribute('role', 'option');
      o.setAttribute('aria-selected', 'false');
    });
    list.setAttribute('role', 'listbox');
    list.hidden = true;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-controls', list.id);
    input.setAttribute('autocomplete', 'off');
    var shown = options.slice(), active = -1;
    /* The option's name: data-label, else .o-combobox__name, else its text without the .o-combobox__hint. */
    function label(o) {
      var named = o.getAttribute('data-label') || (o.querySelector('.o-combobox__name') || {}).textContent;
      if (named) return named.trim();
      var text = '';
      [].forEach.call(o.childNodes, function (c) { if (!(c.classList && c.classList.contains('o-combobox__hint'))) text += c.textContent; });
      return text.trim();
    }
    function setActive(i) {
      active = i;
      options.forEach(function (o) { o.setAttribute('aria-selected', 'false'); });
      if (i >= 0 && shown[i]) {
        shown[i].setAttribute('aria-selected', 'true');
        input.setAttribute('aria-activedescendant', shown[i].id);
        var o = shown[i], top = o.offsetTop, bottom = top + o.offsetHeight;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
      } else {
        input.removeAttribute('aria-activedescendant');
      }
    }
    function filter() {
      var q = input.value.trim().toLowerCase();
      shown = options.filter(function (o) {
        var hit = !q || label(o).toLowerCase().indexOf(q) >= 0;
        o.hidden = !hit;
        return hit;
      });
      if (empty) empty.hidden = shown.length > 0;
      setActive(-1);
    }
    function isOpen() { return !list.hidden; }
    function open() {
      if (!shown.length && !empty) { close(); return; }
      list.hidden = false; input.setAttribute('aria-expanded', 'true');
    }
    function close() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); setActive(-1); }
    function pick(o) {
      var v = o.getAttribute('data-value') || label(o);
      input.value = label(o);
      if (hidden) hidden.value = v;
      close();
      input.dispatchEvent(new Event('change', { bubbles: true }));
      if (typeof window.CustomEvent === 'function') box.dispatchEvent(new CustomEvent('omni:select', { bubbles: true, detail: { value: v, label: label(o) } }));
    }
    input.addEventListener('input', function () { if (hidden) hidden.value = ''; filter(); open(); });
    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        if (!isOpen()) { filter(); open(); if (!ev.altKey && shown.length) setActive(0); return; }
        setActive(Math.min(active + 1, shown.length - 1));
      } else if (ev.key === 'ArrowUp') {
        if (!isOpen()) return;
        ev.preventDefault();
        setActive(Math.max(active - 1, 0));
      } else if (ev.key === 'Enter') {
        if (isOpen() && active >= 0) { ev.preventDefault(); pick(shown[active]); }
      } else if (ev.key === 'Escape') {
        if (isOpen()) { ev.preventDefault(); ev.stopPropagation(); close(); }   /* inside a dialog: the list closes first */
      } else if (ev.key === 'Tab') {
        close();
      }
    });
    list.addEventListener('mousedown', function (ev) { ev.preventDefault(); });   /* keep focus in the field */
    list.addEventListener('click', function (ev) {
      var o = ev.target.closest && ev.target.closest('.o-combobox__option');
      if (o && !o.hidden) pick(o);
    });
    input.addEventListener('blur', close);
  }

  /* ---------- Copy buttons (layout.md, o-code; 0.5.0) ---------- */
  /* [data-o-copy] copies its block's <pre>, or the element whose id it names. Hidden until this file runs.
     "", "true" (React renders a bare data-o-copy as "true") and an id that names nothing all copy the button's own
     .o-code block (0.6.0); before, they silently copied nothing.
     Products served over plain http (http://omni/) have no navigator.clipboard, so a selection copy is the fallback. */
  function copyBySelection(text, near) {
    var ta = doc.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.className = 'o-visually-hidden';
    (near.closest('dialog') || doc.body).appendChild(ta);   /* inside an open modal, outside it is inert */
    ta.select();
    var ok = false;
    try { ok = doc.execCommand('copy'); } catch (e) { ok = false; }
    ta.parentNode.removeChild(ta);
    near.focus();
    return ok;
  }
  function copyText(text, near) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return copyBySelection(text, near); });
    }
    return Promise.resolve(copyBySelection(text, near));
  }
  doc.addEventListener('click', function (ev) {
    var b = ev.target.closest && ev.target.closest('[data-o-copy]');
    if (!b) return;
    var id = b.getAttribute('data-o-copy'), block = b.closest('.o-code');
    var src = (id && id !== 'true' && doc.getElementById(id)) || (block && block.querySelector('pre'));
    if (!src) return;
    ev.preventDefault();
    copyText(src.value != null && src.tagName !== 'PRE' ? src.value : src.textContent, b).then(function (ok) {
      var spanish = es(b);
      toast(ok ? { tone: 'ok', message: spanish ? 'Copiado al portapapeles.' : 'Copied to clipboard.' }
        : { tone: 'warning', message: spanish ? 'No se pudo copiar. Selecciona el texto y cópialo.' : "Couldn't copy. Select the text and copy it." });
    });
  });

  /* ---------- Toggles (0.5.0): [data-o-toggle="id"] shows or hides an element, such as a table detail row ---------- */
  doc.addEventListener('click', function (ev) {
    var b = ev.target.closest && ev.target.closest('[data-o-toggle]');
    if (!b) return;
    var target = doc.getElementById(b.getAttribute('data-o-toggle'));
    if (!target) return;
    ev.preventDefault();
    target.hidden = !target.hidden;
    b.setAttribute('aria-expanded', target.hidden ? 'false' : 'true');
  });
  function initToggle(b) {
    var target = doc.getElementById(b.getAttribute('data-o-toggle'));
    if (!target) return;
    b.setAttribute('aria-controls', target.id);
    b.setAttribute('aria-expanded', target.hidden ? 'false' : 'true');
  }

  /* ---------- Folding sidebar (app-shell.md, 0.5.0) ---------- */
  /* An .o-shell__side with an .o-shell__sections button and an .o-shell__fold: under 900 px the fold hides
     behind the button. Without this file nothing folds. */
  function initFold(side) {
    var btn = side.querySelector('.o-shell__sections'), fold = side.querySelector('.o-shell__fold');
    if (!btn || !fold || side.hasAttribute('data-o-folded')) return;
    if (!fold.id) fold.id = uid('o-fold');
    side.setAttribute('data-o-folded', '');
    btn.hidden = false;
    btn.setAttribute('aria-controls', fold.id);
    btn.setAttribute('aria-expanded', 'false');
    btn.addEventListener('click', function () {
      var open = !fold.hasAttribute('data-o-open');
      if (open) fold.setAttribute('data-o-open', ''); else fold.removeAttribute('data-o-open');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    function narrow() { return !!(window.matchMedia && window.matchMedia('(max-width: 899px)').matches); }
    function fold_() { fold.removeAttribute('data-o-open'); btn.setAttribute('aria-expanded', 'false'); }
    fold.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && fold.hasAttribute('data-o-open') && narrow()) { fold_(); btn.focus(); }
    });
    /* A link, nav item or [aria-current] target activated inside the open panel folds it (0.6.0): a SPA changes the
       view without a reload, so the panel used to stay open over the new page. Focus goes to the "Secciones"
       button unless the product moved it somewhere real. Menus, dialog triggers and new-tab clicks are left alone. */
    fold.addEventListener('click', function (ev) {
      if (!fold.hasAttribute('data-o-open') || !narrow()) return;
      if (ev.button || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      var t = ev.target.closest && ev.target.closest('a[href], .o-shell__link, [aria-current]');
      if (!t || !fold.contains(t) || t.closest('[data-o-dialog], [data-o-palette], [aria-haspopup], summary, [aria-disabled="true"], :disabled')) return;
      fold_();
      setTimeout(function () {
        var a = doc.activeElement;
        if (!a || a === doc.body || !a.isConnected || fold.contains(a)) btn.focus();
      }, 0);
    });
  }

  /* ---------- Chart series (chart-theme.md, adapter rule; 0.5.0) ---------- */
  /* The series indexes (1-8) a chart may use. With { statusMarks: true } it skips series 7 and any series equal
     to the resolved status.info.fg (series 1 under indigo, 6 under violet dark, 2 under teal dark), and stops at
     six. Resolved on el (default <html>) in the current theme, or under another tint: omni.seriesFor('teal', …).
     Call it again on omni:themechange. */
  function seriesFor(tint, opts) {
    if (tint && typeof tint === 'object') { opts = tint; tint = null; }
    opts = opts || {};
    var host = opts.el || root, probe = null, list = [1, 2, 3, 4, 5, 6, 7, 8];
    if (!opts.statusMarks) return list;
    if (tint) {
      probe = doc.createElement('span');
      probe.setAttribute('data-tint', String(tint));
      probe.hidden = true;
      (host === root ? doc.body || root : host).appendChild(probe);
      host = probe;
    }
    try {
      var info = token('color-status-info-fg', host).toLowerCase();
      return list.filter(function (n) {
        return n !== 7 && token('color-series-' + n, host).toLowerCase() !== info;
      }).slice(0, 6);
    } finally {
      if (probe) probe.parentNode.removeChild(probe);
    }
  }

  /* ---------- Start ---------- */
  function enhance(scope) {
    scope = scope || doc;
    all(TRIGGER, scope).forEach(markTrigger);
    all('[data-o-tabs]', scope).forEach(initTabs);
    all('[data-o-combobox]', scope).forEach(initCombobox);
    all('[data-o-copy][hidden]', scope).forEach(function (b) { b.hidden = false; });
    all('[data-o-toggle]', scope).forEach(initToggle);
    all('.o-shell__side', scope).forEach(initFold);
  }
  function ready() { syncThemeControls(); enhance(doc); palette(); }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', ready); else ready();
  window.omni = window.omni || {};
  window.omni.toast = toast;
  window.omni.setTheme = function (v) {
    applyTheme(v);
    try { localStorage.setItem(THEME_KEY, v); } catch (e) {}
    syncThemeControls();
    notifyTheme();
  };
  /* { theme: 'light'|'dark', choice: 'light'|'dark'|'system' }: the same shape as omni:themechange's detail (0.5.0). */
  window.omni.getTheme = themeState;
  window.omni.syncThemeControls = syncThemeControls;
  window.omni.token = token;
  window.omni.seriesFor = seriesFor;
  /* Wires components a SPA rendered after load: tabs, comboboxes, copy buttons, toggles, the folding sidebar (0.5.0). */
  window.omni.enhance = enhance;
  /* omni.openDialog(dlg, trigger, { focus }) (0.6.0): focus is an element or a selector inside the dialog to focus first,
     for React, whose autoFocus writes no [autofocus]. */
  window.omni.openDialog = function (dlg, trigger, opts) {
    if (typeof dlg === 'string') dlg = doc.getElementById(dlg);
    if (dlg && dlg.showModal && !dlg.open) openDialog(dlg, trigger || doc.activeElement, opts && opts.focus);
  };
})();
window.omni.version = "0.6.0";
