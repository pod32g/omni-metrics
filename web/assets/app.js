/* omni-metrics console — dependency-free SPA on Omni UI 0.6.0 (tint cobalt,
   operator profile). Talks to the Prometheus-compatible API and renders a
   hand-rolled SVG chart.

   Colours never come from JavaScript. The chart carries Omni UI class names
   only (o-chart__grid, o-chart__axis, o-chart__series--1…8), so it follows
   the tokens with no computed-style bridge in JavaScript (chart-theme.md). Statuses are
   o-dot: a glyph and a word (ADR 0004).

   Note: all label/metric strings from the API are inserted via textContent (DOM
   text nodes), never as markup. The only string->DOM conversion is the chart
   SVG and its legend swatches, which are built solely from numbers, class
   names, ids and time labels we compute — no untrusted content — and are
   parsed with DOMParser rather than innerHTML. */
(function () {
  "use strict";

  // The series a chart may use, from Omni UI's adapter rule (chart-theme.md, 0.5.0).
  // The chart draws no status marks, so this is series 1-8 in order; series past
  // the list reuse its colours with a dashed line. The console is operator-only
  // (locked dark), so the list never changes with the theme.
  var SERIES = window.omni && window.omni.seriesFor ? window.omni.seriesFor() : [1, 2, 3, 4, 5, 6, 7, 8];
  function seriesNo(idx) { return SERIES[idx % SERIES.length]; }
  function seriesDashed(idx) { return idx >= SERIES.length; }
  var DEFAULT_QUERY = "rate(omni_http_requests_total[1m])";
  var RANGES = [
    { label: "Last 15 min", seconds: 900 },
    { label: "Last 1 hour", seconds: 3600 },
    { label: "Last 6 hours", seconds: 21600 },
    { label: "Last 24 hours", seconds: 86400 },
  ];

  // view: "graph" draws the chart; "table" shows the same range data as a table
  // (chart-theme.md: the keyboard and screen-reader path for exact values).
  var state = { query: DEFAULT_QUERY, rangeSeconds: 3600, view: "graph" };
  var lastResult = null;
  // Series colour index keyed by the series' labels, so the chart, the legend,
  // the range table and the instant table agree on a series' colour.
  var colourIndex = {};

  // Autocomplete vocabulary: the supported PromQL functions/aggregations/keywords
  // (the engine is a documented subset) plus metric and label names fetched live.
  var PROMQL_FUNCS = [
    { text: "rate", kind: "func" }, { text: "irate", kind: "func" }, { text: "increase", kind: "func" },
    { text: "sum_over_time", kind: "func" }, { text: "avg_over_time", kind: "func" },
    { text: "min_over_time", kind: "func" }, { text: "max_over_time", kind: "func" },
    { text: "count_over_time", kind: "func" },
    { text: "sum", kind: "agg" }, { text: "avg", kind: "agg" }, { text: "min", kind: "agg" },
    { text: "max", kind: "agg" }, { text: "count", kind: "agg" },
  ];
  // by/without are only valid as a grouping clause on an aggregation, so they are
  // suggested separately (see computeSuggestions), not in the default pool.
  var PROMQL_KEYWORDS = [{ text: "by", kind: "kw" }, { text: "without", kind: "kw" }];
  var AGG_BEFORE = /\b(sum|avg|min|max|count)\b\s*(\([^)]*\)\s*)?$/;
  var acData = { metrics: [], labels: [] };

  /* ---------- dom helpers ---------- */
  function el(tag, attrs, children) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (attrs[k] == null) return;
      if (k === "class") e.className = attrs[k];
      else e.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) {
      if (c == null) return;
      e.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return e;
  }

  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }

  function svgFromString(str) {
    var doc = new DOMParser().parseFromString(str, "image/svg+xml");
    return document.importNode(doc.documentElement, true);
  }

  function icon(markup, cls) {
    var span = el("span", { class: cls || "mx-icon", "aria-hidden": "true" });
    span.appendChild(svgFromString(markup));
    return span;
  }

  var uid = 0;
  function nextId(prefix) { uid++; return prefix + "-" + uid; }

  function errText(err) { return String((err && err.message) || err); }

  /* ---------- Omni UI pieces ---------- */
  var GLYPHS = { critical: "■", warning: "▲", ok: "●", info: "◆", neutral: "○" };

  // tag renders a status as glyph + word with the dot variant (status-tag.md):
  // the glyph carries the colour and the word stays in the text colour, as
  // operator rows use it.
  function tag(status, word) {
    var cls = "o-dot" + (status !== "neutral" ? " o-dot--" + status : "");
    return el("span", { class: cls }, [el("span", { class: "o-dot__glyph", "aria-hidden": "true" }, [GLYPHS[status]]), word]);
  }

  function notice(message) {
    return el("div", { class: "o-notice o-notice--critical", role: "alert" }, [
      el("span", { class: "o-notice__glyph", "aria-hidden": "true" }, ["■"]),
      el("div", { class: "o-notice__content" }, [el("p", { class: "o-notice__message" }, [message])]),
    ]);
  }

  function toast(tone, message) {
    if (window.omni && window.omni.toast) {
      window.omni.toast({ tone: tone, message: message }); // a critical toast stays, with its own close button
    } else {
      window.alert(message);
    }
  }

  function alertWindow(err) { toast("critical", errText(err)); }

  // table builds an o-table in a named, keyboard-scrollable region (data-table.md).
  // cols: "Header" or { text, num, actions, content: [nodes] }.
  function table(caption, cols, rows, wrapClass) {
    var head = el("tr", {}, cols.map(function (c) {
      if (typeof c === "string") c = { text: c };
      var cls = c.num ? "o-table__num" : c.actions ? "o-table__actions" : null;
      return el("th", { scope: "col", class: cls }, c.content || [c.text]);
    }));
    var t = el("table", { class: "o-table" }, [
      el("caption", { class: "o-visually-hidden" }, [caption]),
      el("thead", {}, [head]),
      el("tbody", {}, rows),
    ]);
    return el("div", { class: "o-table-wrap" + (wrapClass ? " " + wrapClass : ""), role: "region", "aria-label": caption, tabindex: "0" }, [t]);
  }

  function emptyRow(span, text) {
    return el("tr", {}, [el("td", { class: "mx-empty", colspan: String(span) }, [text])]);
  }

  function pageHead(eyebrow, title, summary, aside) {
    var h = el("h1", { class: "o-h2" }, [title]);
    var left = el("div", {}, [
      el("div", { class: "o-caption" }, [eyebrow]),
      summary ? el("div", { class: "mx-summary" }, [h].concat(summary)) : h,
    ]);
    return el("div", { class: "mx-head" }, [left, aside]);
  }

  // segmented builds an o-segmented radio group (segmented-control.md).
  function segmented(legend, items, current, onChange) {
    var name = nextId("mx-seg");
    var fs = el("fieldset", { class: "o-segmented" }, [el("legend", {}, [legend])]);
    items.forEach(function (it) {
      var input = el("input", { type: "radio", name: name, value: it[0] });
      input.checked = it[0] === current;
      input.addEventListener("change", function () { if (input.checked) onChange(it[0]); });
      fs.appendChild(el("label", { class: "o-segmented__item" }, [input, el("span", {}, [it[1]])]));
    });
    return fs;
  }

  // swatch keys a series with the o-legend swatch of its colour; series 9 and
  // on reuse colours 1-8, so their swatch is a dashed line like their chart line.
  function swatch(idx) {
    var cls = "o-legend__swatch o-legend__swatch--" + seriesNo(idx) + (seriesDashed(idx) ? " o-legend__swatch--dashed" : "");
    return el("span", { class: cls, "aria-hidden": "true" }, []);
  }

  /* ---------- confirm dialog (dialog.md) ---------- */
  // One <dialog id="mx-confirm"> in index.html. omni-ui.js (0.5.0) opens it
  // from the trigger's data-o-dialog, gives late-added triggers aria-haspopup
  // and aria-expanded, resets returnValue on open, focuses Cancel, closes it
  // from data-o-close and returns focus, also after the trigger's row is
  // deleted (see dropRow); this file fills in the words and runs the action
  // on confirm.
  var pendingConfirm = null;

  function confirmButton(label, ariaLabel, title, body, okLabel, run) {
    var b = el("button", { type: "button", class: "o-btn o-btn--secondary o-btn--compact", "data-o-dialog": "mx-confirm",
      "aria-label": ariaLabel }, [label]);
    b.addEventListener("click", function (e) {
      var dlg = document.getElementById("mx-confirm");
      if (!dlg || !dlg.showModal || !window.omni) {
        // No Omni UI behaviour loaded: fall back to the browser's confirm.
        e.stopPropagation();
        if (window.confirm(body)) run(b);
        return;
      }
      document.getElementById("mx-confirm-title").textContent = title;
      document.getElementById("mx-confirm-body").textContent = body;
      document.getElementById("mx-confirm-ok").textContent = okLabel;
      dlg.removeAttribute("data-o-return"); // set again by dropRow only for this delete
      pendingConfirm = function () { run(b); };
    });
    return b;
  }

  // dropRow takes a deleted item's row out in place instead of re-rendering the
  // view, so the rows around it survive and omni-ui.js (0.5.0) can move focus to
  // the next row's first control, or the previous row's after the last one
  // (dialog.md, focus after a delete). When the table empties, focus goes to
  // lastReturnId through the dialog's data-o-return.
  function dropRow(btn, span, emptyText, lastReturnId) {
    var tr = btn.closest("tr"), tbody = tr && tr.parentNode;
    if (!tbody) { route(); return; }
    var dlg = document.getElementById("mx-confirm");
    if (dlg && lastReturnId && tbody.querySelectorAll("tr").length === 1) dlg.setAttribute("data-o-return", lastReturnId);
    tbody.removeChild(tr);
    if (!tbody.querySelector("tr")) tbody.appendChild(emptyRow(span, emptyText));
  }

  function initConfirm() {
    var dlg = document.getElementById("mx-confirm");
    if (!dlg) return;
    dlg.addEventListener("close", function () {
      var run = pendingConfirm;
      pendingConfirm = null;
      if (dlg.returnValue === "confirm" && run) run();
    });
  }

  /* ---------- api ---------- */
  function api(path) {
    return fetch(path, { headers: { Accept: "application/json" } }).then(function (r) {
      return r.json().then(function (body) {
        if (body.status !== "success") throw new Error(body.error || ("HTTP " + r.status));
        return body.data;
      });
    });
  }

  function fmt(v) {
    var n = parseFloat(v);
    if (!isFinite(n)) return String(v);
    if (Math.abs(n) >= 100000 || (n !== 0 && Math.abs(n) < 0.001)) return n.toExponential(2);
    return (Math.round(n * 1000) / 1000).toString();
  }

  function labelText(metric) {
    var name = metric.__name__ || "";
    var parts = [];
    Object.keys(metric).sort().forEach(function (k) {
      if (k === "__name__") return;
      parts.push(k + '="' + metric[k] + '"');
    });
    return name + (parts.length ? "{" + parts.join(", ") + "}" : "");
  }

  function shortLabels(metric) {
    var parts = [];
    Object.keys(metric).sort().forEach(function (k) {
      if (k !== "__name__") parts.push(k + '="' + metric[k] + '"');
    });
    return "{" + parts.join(",") + "}";
  }

  /* ---------- router ---------- */
  function route() {
    var parts = (location.hash.replace(/^#\/?/, "") || "graph").split("/");
    var name = parts[0];
    document.querySelectorAll("#nav a").forEach(function (a) {
      if (a.getAttribute("data-route") === name) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    var view = document.getElementById("view");
    clear(view);
    if (name === "targets") renderTargets(view);
    else if (name === "pushers") renderPushers(view);
    else if (name === "status") renderStatus(view);
    else if (name === "alerts") renderAlerts(view, parts);
    else renderGraph(view);
  }

  /* ---------- api write helper ---------- */
  function apiSend(method, path, body) {
    return fetch(path, {
      method: method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      // Errors keep the HTTP status and errorType, so a form can tell a duplicate
      // name (409) from a validation error (400) or a server failure.
      function fail(msg, errorType) {
        var e = new Error(msg);
        e.status = r.status;
        e.errorType = errorType || "";
        throw e;
      }
      return r.json().then(function (b) {
        if (b.status !== "success") fail(b.error || ("HTTP " + r.status), b.errorType);
        return b.data;
      }, function () { fail("HTTP " + r.status); });
    });
  }

  /* ---------- graph view ---------- */
  function renderGraph(view) {
    view.appendChild(pageHead("Explore", "Query & graph", null, buildRangeControl()));

    var listId = nextId("mx-ac");
    var input = el("input", {
      type: "text", class: "o-input mx-query__input", value: state.query, spellcheck: "false", autocomplete: "off",
      "aria-label": "PromQL query", role: "combobox", "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": listId,
    });

    var runBtn = el("button", { type: "button", class: "o-btn o-btn--primary" }, [
      icon('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5v14l11-7z"/></svg>'),
      "Run",
    ]);
    runBtn.addEventListener("click", function () { state.query = input.value; runQuery(); });

    // o-combobox's look (text-field.md, 0.5.0) with the console's own behaviour: it
    // completes the token at the caret, so no data-o-combobox (that one filters
    // and replaces the whole field).
    var dropdown = el("ul", { class: "o-combobox__list", role: "listbox", id: listId, "aria-label": "Suggestions" }, []);
    dropdown.hidden = true;
    var field = el("div", { class: "o-combobox mx-query__field" }, [
      icon('<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3 8 4-16 3 8h4"/></svg>', "mx-query__icon"),
      input,
      el("kbd", { class: "o-kbd mx-query__kbd", "aria-hidden": "true" }, ["⏎"]),
      dropdown,
    ]);

    view.appendChild(el("div", { class: "mx-query" }, [field, runBtn]));

    renderAutocomplete(input, dropdown, function () { state.query = input.value; runQuery(); });
    loadAutocompleteData();

    var viewSwitch = segmented("Show the range as", [["graph", "Graph"], ["table", "Table"]], state.view, function (v) {
      state.view = v;
      renderChartInto(lastResult);
    });
    view.appendChild(el("section", { class: "mx-panel", "aria-label": "Range query" }, [
      el("div", { class: "mx-panel__head" }, [viewSwitch, el("div", { class: "mx-meta", id: "chart-meta" }, [])]),
      el("div", { id: "chart-area" }, []),
      el("ul", { class: "o-legend mx-legend", id: "legend", "aria-label": "Series" }, []),
    ]));

    view.appendChild(el("section", { class: "mx-panel", "aria-labelledby": "instant-title" }, [
      el("div", { class: "mx-panel__head" }, [
        el("h2", { class: "mx-panel__title", id: "instant-title" }, ["Instant vector"]),
        el("span", { class: "mx-meta", id: "instant-ts" }, []),
      ]),
      el("div", { id: "instant-table" }, []),
    ]));

    runQuery();
  }

  function buildRangeControl() {
    var sel = el("select", { class: "o-input mx-range", "aria-label": "Time range" }, RANGES.map(function (r) {
      var o = el("option", { value: String(r.seconds) }, [r.label]);
      if (r.seconds === state.rangeSeconds) o.setAttribute("selected", "selected");
      return o;
    }));
    sel.addEventListener("change", function () { state.rangeSeconds = parseInt(sel.value, 10); runQuery(); });
    return el("div", { class: "mx-controls" }, [sel]);
  }

  function rangeLabel(seconds) {
    for (var i = 0; i < RANGES.length; i++) if (RANGES[i].seconds === seconds) return RANGES[i].label.toLowerCase();
    return seconds + " s";
  }

  function runQuery() {
    if (!state.query || !state.query.trim()) { renderEmptyQuery(); return; }
    var end = Math.floor(Date.now() / 1000);
    var start = end - state.rangeSeconds;
    var step = Math.max(1, Math.floor(state.rangeSeconds / 120));
    var q = encodeURIComponent(state.query);
    var meta = document.getElementById("chart-meta");
    if (meta) { clear(meta); meta.appendChild(el("span", {}, ["evaluating…"])); }

    var t0 = performance.now();
    Promise.all([
      api("/api/v1/query_range?query=" + q + "&start=" + start + "&end=" + end + "&step=" + step),
      api("/api/v1/query?query=" + q + "&time=" + end),
    ]).then(function (res) {
      var elapsed = Math.round(performance.now() - t0);
      lastResult = { matrix: res[0].result || [], start: start, end: end, rangeSeconds: state.rangeSeconds };
      colourIndex = {};
      lastResult.matrix.forEach(function (s, i) { colourIndex[labelText(s.metric)] = i; });
      renderChartInto(lastResult);
      renderMeta(lastResult.matrix, elapsed);
      renderInstant(res[1].result || [], end);
    }).catch(showError);
  }

  function showError(err) {
    lastResult = null;
    var area = document.getElementById("chart-area");
    if (area) { clear(area); area.appendChild(el("div", { class: "mx-chart" }, [notice(errText(err))])); }
    ["legend", "chart-meta", "instant-table", "instant-ts"].forEach(function (id) { var n = document.getElementById(id); if (n) clear(n); });
  }

  /* ---------- empty query state ---------- */
  function renderEmptyQuery() {
    lastResult = null;
    ["legend", "chart-meta", "instant-table", "instant-ts"].forEach(function (id) {
      var n = document.getElementById(id); if (n) clear(n);
    });
    var area = document.getElementById("chart-area");
    if (!area) return;
    clear(area);
    var chips = ["up", DEFAULT_QUERY, "omni_head_series"].map(function (q) {
      var chip = el("button", { class: "o-btn o-btn--secondary mx-chip", type: "button" }, [q]);
      chip.addEventListener("click", function () {
        var inp = document.querySelector(".mx-query__input");
        if (inp) inp.value = q;
        state.query = q;
        runQuery();
      });
      return chip;
    });
    area.appendChild(el("div", { class: "mx-empty" }, [
      el("div", {}, ["Enter a PromQL query to graph it — or pick an example:"]),
      el("div", { class: "mx-examples" }, chips),
    ]));
  }

  /* ---------- query autocomplete ---------- */
  function loadAutocompleteData() {
    api("/api/v1/label/__name__/values").then(function (v) { acData.metrics = v || []; }).catch(function () {});
    api("/api/v1/labels").then(function (v) {
      acData.labels = (v || []).filter(function (n) { return n !== "__name__"; });
    }).catch(function () {});
  }

  // tokenAt returns the identifier being typed (the run of name characters ending
  // at the caret) and where it starts.
  function tokenAt(value, caret) {
    var start = caret;
    while (start > 0 && /[A-Za-z0-9_:]/.test(value.charAt(start - 1))) start--;
    return { start: start, prefix: value.slice(start, caret) };
  }

  // tokenEnd returns the index just past the identifier the caret sits in, scanning
  // right over name characters — so accepting a completion replaces the whole token,
  // not just the part left of the caret.
  function tokenEnd(value, caret) {
    var end = caret;
    while (end < value.length && /[A-Za-z0-9_:]/.test(value.charAt(end))) end++;
    return end;
  }

  // labelContext scans value[0..caret) to classify the caret: inside a {…} label
  // set, inside a quoted value, or just after '=' (a label-value position).
  function labelContext(value, caret) {
    var depth = 0, inQuote = false, afterEq = false;
    for (var i = 0; i < caret; i++) {
      var ch = value.charAt(i);
      if (inQuote) {
        if (ch === '"') {
          // A quote terminates the string only if preceded by an even number of
          // backslashes (an odd count means the quote itself is escaped).
          var bs = 0, j = i - 1;
          while (j >= 0 && value.charAt(j) === "\\") { bs++; j--; }
          if (bs % 2 === 0) inQuote = false;
        }
        continue;
      }
      if (ch === '"') { inQuote = true; afterEq = false; }
      else if (ch === "{") { depth++; afterEq = false; }
      else if (ch === "}") { if (depth > 0) depth--; afterEq = false; }
      else if (ch === "=") { afterEq = true; }
      else if (ch === ",") { afterEq = false; }
    }
    return { inBraces: depth > 0, inQuote: inQuote, afterEq: afterEq };
  }

  // computeSuggestions picks the candidate list for the caret: label names inside
  // {…}, otherwise metric names + PromQL funcs/keywords. Returns null when nothing
  // should be shown (typing a value, or no prefix outside a fresh label set).
  function computeSuggestions(value, caret) {
    var ctx = labelContext(value, caret);
    if (ctx.inQuote || ctx.afterEq) return null;
    var tok = tokenAt(value, caret);
    var pool;
    if (ctx.inBraces) {
      pool = acData.labels.map(function (n) { return { text: n, kind: "label" }; });
    } else {
      pool = acData.metrics.map(function (n) { return { text: n, kind: "metric" }; }).concat(PROMQL_FUNCS);
      if (AGG_BEFORE.test(value.slice(0, tok.start))) pool = pool.concat(PROMQL_KEYWORDS);
    }
    if (!tok.prefix) {
      // Skip whitespace so the label list still opens after "comma + space".
      var pi = tok.start - 1;
      while (pi >= 0 && (value.charAt(pi) === " " || value.charAt(pi) === "\t")) pi--;
      var prev = pi >= 0 ? value.charAt(pi) : "";
      if (!(ctx.inBraces && (prev === "{" || prev === ","))) return null;
    }
    var pl = tok.prefix.toLowerCase();
    var matches = pool.filter(function (s) { return s.text.toLowerCase().indexOf(pl) === 0; });
    matches.sort(function (a, b) { return a.text.length - b.text.length || (a.text < b.text ? -1 : 1); });
    if (!matches.length) return null;
    return { items: matches.slice(0, 12), prefix: tok.prefix };
  }

  function renderAutocomplete(input, dropdown, onRun) {
    var items = [], active = -1, prefixLower = "";
    var optPrefix = dropdown.id + "-opt-";

    function close() {
      items = []; active = -1; clear(dropdown); dropdown.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }

    function paintActive() {
      var rows = dropdown.childNodes;
      for (var i = 0; i < rows.length; i++) rows[i].setAttribute("aria-selected", i === active ? "true" : "false");
      if (active >= 0 && rows[active]) {
        input.setAttribute("aria-activedescendant", rows[active].id);
        if (rows[active].scrollIntoView) rows[active].scrollIntoView({ block: "nearest" });
      }
    }

    // nameNode bolds the matched prefix using text nodes only (never innerHTML),
    // so metric/label names from the API can never inject markup.
    function nameNode(text) {
      var name = el("span", { class: "mx-query__name" }, []);
      if (prefixLower && text.toLowerCase().indexOf(prefixLower) === 0) {
        name.appendChild(el("b", {}, [text.slice(0, prefixLower.length)]));
        name.appendChild(document.createTextNode(text.slice(prefixLower.length)));
      } else {
        name.appendChild(document.createTextNode(text));
      }
      return name;
    }

    function render(matches) {
      clear(dropdown);
      items = matches;
      active = matches.length ? 0 : -1;
      matches.forEach(function (s, i) {
        var row = el("li", { class: "o-combobox__option", role: "option", id: optPrefix + i, "aria-selected": i === 0 ? "true" : "false" }, [
          nameNode(s.text),
          el("span", { class: "o-combobox__hint" }, [s.kind]),
        ]);
        // mousedown (not click) so it fires before the input's blur closes us.
        row.addEventListener("mousedown", function (e) { e.preventDefault(); accept(s); });
        row.addEventListener("mouseenter", function () { active = i; paintActive(); });
        dropdown.appendChild(row);
      });
      dropdown.hidden = false;
      input.setAttribute("aria-expanded", "true");
      paintActive();
    }

    function update() {
      var res = computeSuggestions(input.value, input.selectionStart);
      if (!res) { close(); return; }
      prefixLower = res.prefix.toLowerCase();
      render(res.items);
    }

    // wouldChange reports whether accepting choice would actually edit the query —
    // used so Enter runs (rather than re-accepting) when the highlighted item is
    // already fully typed.
    function wouldChange(choice) {
      var value = input.value, caret = input.selectionStart;
      var tok = tokenAt(value, caret), end = tokenEnd(value, caret);
      var insert = choice.text;
      if ((choice.kind === "func" || choice.kind === "agg") && value.charAt(end) !== "(") insert += "(";
      return value.slice(tok.start, end) !== insert;
    }

    function accept(choice) {
      var value = input.value, caret = input.selectionStart;
      var tok = tokenAt(value, caret), end = tokenEnd(value, caret);
      var before = value.slice(0, tok.start);
      var after = value.slice(end); // suffix after the whole token, not just the caret
      var insert = choice.text;
      if ((choice.kind === "func" || choice.kind === "agg") && after.charAt(0) !== "(") insert += "(";
      input.value = before + insert + after;
      state.query = input.value;
      var pos = before.length + insert.length;
      close();
      input.focus();
      input.setSelectionRange(pos, pos);
    }

    input.addEventListener("input", update);
    input.addEventListener("focus", update);
    input.addEventListener("blur", function () { setTimeout(close, 150); });
    input.addEventListener("keydown", function (e) {
      if (items.length) {
        if (e.key === "ArrowDown") { active = (active + 1) % items.length; paintActive(); e.preventDefault(); return; }
        if (e.key === "ArrowUp") { active = (active - 1 + items.length) % items.length; paintActive(); e.preventDefault(); return; }
        if (e.key === "Escape") { close(); e.preventDefault(); return; }
        if (e.key === "Tab" && active >= 0) { accept(items[active]); e.preventDefault(); return; }
        // Enter accepts a suggestion only when it would change the query; if the
        // highlighted item is already fully typed, fall through and run instead.
        if (e.key === "Enter" && active >= 0 && wouldChange(items[active])) { accept(items[active]); e.preventDefault(); return; }
      }
      if (e.key === "Enter") { close(); onRun(); }
    });
  }

  function renderMeta(matrix, elapsed) {
    var meta = document.getElementById("chart-meta");
    if (!meta) return;
    var pts = matrix.reduce(function (a, s) { return a + (s.values ? s.values.length : 0); }, 0);
    clear(meta);
    meta.appendChild(el("span", {}, [matrix.length + " series"]));
    meta.appendChild(el("span", { class: "mx-meta__sep", "aria-hidden": "true" }, ["·"]));
    meta.appendChild(el("span", {}, [pts + " pts"]));
    meta.appendChild(el("span", { class: "mx-meta__sep", "aria-hidden": "true" }, ["·"]));
    meta.appendChild(el("span", {}, [elapsed + " ms"]));
  }

  function renderInstant(vector, endSec) {
    var tbl = document.getElementById("instant-table");
    var ts = document.getElementById("instant-ts");
    if (ts) ts.textContent = "@ " + new Date(endSec * 1000).toISOString().replace("T", " ").slice(0, 19);
    if (!tbl) return;
    clear(tbl);
    var rows = vector.map(function (s) {
      var key = labelText(s.metric);
      var idx = Object.prototype.hasOwnProperty.call(colourIndex, key) ? colourIndex[key] : -1;
      return el("tr", {}, [
        el("td", {}, [el("span", { class: "mx-series" }, [idx >= 0 ? swatch(idx) : null, el("span", {}, [key])])]),
        el("td", { class: "o-table__num" }, [fmt(s.value[1])]),
      ]);
    });
    if (!rows.length) rows = [emptyRow(2, "No data for this query.")];
    tbl.appendChild(table("Instant vector", ["Series", { text: "Value", num: true }], rows));
  }

  /* ---------- hand-rolled SVG chart (chart-theme.md) ---------- */
  function renderChartInto(data) {
    var area = document.getElementById("chart-area");
    var legend = document.getElementById("legend");
    if (!area || !data) return;
    clear(area);
    if (legend) clear(legend);

    var matrix = data.matrix;
    if (!matrix.length) {
      area.appendChild(el("div", { class: "mx-empty" }, ["No data in this period — try rate(omni_http_requests_total[1m])"]));
      return;
    }

    if (state.view === "table") {
      area.appendChild(el("div", { class: "mx-chart" }, [rangeTable(data)]));
      return;
    }
    area.appendChild(chartFigure(data, area));

    if (legend) {
      matrix.forEach(function (s, idx) {
        var vals = s.values || [];
        legend.appendChild(el("li", { class: "o-legend__item" }, [
          swatch(idx),
          el("span", { class: "mx-legend__name" }, [shortLabels(s.metric)]),
          el("span", { class: "mx-legend__val" }, [vals.length ? fmt(vals[vals.length - 1][1]) : "–"]),
        ]));
      });
    }
  }

  function chartFigure(data, area) {
    var matrix = data.matrix;
    // Drawn at the plot's real pixel size, so axis text stays legible at any width.
    var W = Math.max(280, (area.clientWidth || 1024) - 24), H = W < 600 ? 220 : 320;
    var padL = 56, padR = 12, padT = 12, padB = 26;
    var x0 = padL, x1 = W - padR, y0 = padT, y1 = H - padB;
    var tMin = data.start, tMax = data.end;
    var vMax = 0, vMin = 0, peak = null;
    matrix.forEach(function (s) {
      (s.values || []).forEach(function (p) {
        var v = parseFloat(p[1]);
        if (isFinite(v)) {
          if (v > vMax) vMax = v;
          if (v < vMin) vMin = v;
          if (!peak || v > peak.v) peak = { v: v, t: p[0] };
        }
      });
    });
    if (vMax === vMin) vMax = vMin + 1;
    vMax = vMax + (vMax - vMin) * 0.1;

    function sx(t) { return x0 + (t - tMin) / (tMax - tMin) * (x1 - x0); }
    function sy(v) { return y1 - (v - vMin) / (vMax - vMin) * (y1 - y0); }

    var capId = nextId("mx-chart-cap");
    var p = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-labelledby="' + capId + '">'];

    var yTicks = 4;
    for (var i = 0; i <= yTicks; i++) {
      var v = vMin + (vMax - vMin) * (i / yTicks), y = sy(v);
      p.push('<line class="' + (i === 0 ? 'o-chart__baseline' : 'o-chart__grid') + '" x1="' + x0 + '" y1="' + y.toFixed(1) + '" x2="' + x1 + '" y2="' + y.toFixed(1) + '" stroke-width="1"/>');
      p.push('<text class="o-chart__axis" x="' + (x0 - 10) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end">' + esc(fmt(v)) + '</text>');
    }
    var xTicks = W < 600 ? 3 : 6;
    for (var j = 0; j <= xTicks; j++) {
      var t = tMin + (tMax - tMin) * (j / xTicks), x = sx(t);
      var anchor = j === 0 ? "start" : j === xTicks ? "end" : "middle";
      p.push('<text class="o-chart__axis" x="' + x.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="' + anchor + '">' + esc(hhmm(t)) + '</text>');
    }
    matrix.forEach(function (s, idx) {
      var cls = "o-chart__series--" + seriesNo(idx);
      var coords = (s.values || []).map(function (pt) { return sx(pt[0]).toFixed(1) + "," + sy(parseFloat(pt[1])).toFixed(1); });
      var line = coords.join(" ");
      if (idx === 0 && coords.length > 1) {
        var areaPoly = line + " " + sx(s.values[s.values.length - 1][0]).toFixed(1) + "," + y1 + " " + sx(s.values[0][0]).toFixed(1) + "," + y1;
        p.push('<polygon class="' + cls + ' o-chart__area" points="' + areaPoly + '"/>');
      }
      if (coords.length === 1) {
        // A single sample draws no line; mark it so the series is not invisible.
        var xy = coords[0].split(",");
        p.push('<circle class="' + cls + '" cx="' + xy[0] + '" cy="' + xy[1] + '" r="2.5"/>');
      } else if (coords.length) {
        p.push('<polyline class="' + cls + ' o-chart__line' + (seriesDashed(idx) ? ' o-chart__line--dashed' : '') + '" points="' + line + '" stroke-linecap="round"/>');
      }
    });
    p.push("</svg>");

    var summary = matrix.length + (matrix.length === 1 ? " series" : " series") + " over the " + rangeLabel(data.rangeSeconds) + "." +
      (peak ? " Peak " + fmt(peak.v) + " at " + hhmm(peak.t) + "." : "");
    var svg = svgFromString(p.join(""));
    var plot = el("div", { class: "mx-chart__plot" }, [svg]);
    attachTooltip(plot, svg, matrix, { W: W, x0: x0, x1: x1, y0: y0, y1: y1, tMin: tMin, tMax: tMax, sx: sx, sy: sy });
    return el("figure", { class: "o-chart mx-chart" }, [
      el("figcaption", { class: "o-visually-hidden", id: capId }, [summary]),
      plot,
    ]);
  }

  /* ---------- chart tooltip (chart-theme.md, o-chart__tooltip, 0.5.0) ---------- */
  // A cursor line, a dot on each series and a tooltip with the values at the
  // nearest step. Pointer only: the plot is not focusable, so the tooltip is
  // aria-hidden, and the Table view is the keyboard and screen-reader path to
  // exact values. Touch: a tap shows it, a second tap hides it. Escape hides it.
  var TOOLTIP_ROWS = 10;
  var activeTip = null;
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && activeTip) activeTip.hide();
  });

  function attachTooltip(plot, svg, matrix, g) {
    var seen = {};
    var byStep = matrix.map(function (s) {
      var m = {};
      (s.values || []).forEach(function (pt) { m[pt[0]] = parseFloat(pt[1]); seen[pt[0]] = true; });
      return m;
    });
    var times = Object.keys(seen).map(Number).sort(function (a, b) { return a - b; });
    if (!times.length || g.tMax <= g.tMin) return;

    // A tooltip row is narrow, so it names a series by the labels that tell the
    // series apart (route="/admin"), or by all of them when nothing differs.
    var varying = {};
    matrix.forEach(function (s) {
      Object.keys(s.metric).forEach(function (k) {
        if (k !== "__name__" && s.metric[k] !== matrix[0].metric[k]) varying[k] = true;
      });
      Object.keys(matrix[0].metric).forEach(function (k) {
        if (k !== "__name__" && s.metric[k] !== matrix[0].metric[k]) varying[k] = true;
      });
    });
    var keys = Object.keys(varying).sort();
    function rowName(metric) {
      if (!keys.length) return shortLabels(metric);
      return keys.map(function (k) { return k + '="' + (metric[k] === undefined ? "" : metric[k]) + '"'; }).join(", ");
    }

    var NS = "http://www.w3.org/2000/svg";
    function svgEl(tag, cls) {
      var n = document.createElementNS(NS, tag);
      n.setAttribute("class", cls);
      n.setAttribute("visibility", "hidden");
      svg.appendChild(n);
      return n;
    }
    var cursor = svgEl("line", "o-chart__cursor"); // 0.6.0: the 1 px cursor line
    cursor.setAttribute("y1", g.y0);
    cursor.setAttribute("y2", g.y1);
    var dots = matrix.map(function (s, idx) {
      var c = svgEl("circle", "o-chart__series--" + seriesNo(idx));
      c.setAttribute("r", "3");
      return c;
    });

    var tip = el("div", { class: "o-chart__tooltip", "aria-hidden": "true" }, []);
    tip.hidden = true;
    plot.appendChild(tip);
    var shown = false;
    var handle = { hide: hide };

    function nearest(t) {
      var lo = 0, hi = times.length - 1;
      while (hi - lo > 1) {
        var mid = (lo + hi) >> 1;
        if (times[mid] < t) lo = mid; else hi = mid;
      }
      return Math.abs(times[lo] - t) <= Math.abs(times[hi] - t) ? times[lo] : times[hi];
    }

    function show(clientX, clientY) {
      var r = svg.getBoundingClientRect();
      if (!r.width) return;
      var x = (clientX - r.left) * (g.W / r.width);
      if (x < g.x0 - 8 || x > g.x1 + 8) { hide(); return; }
      var t = nearest(g.tMin + (Math.min(Math.max(x, g.x0), g.x1) - g.x0) / (g.x1 - g.x0) * (g.tMax - g.tMin));
      var cx = g.sx(t).toFixed(1);
      cursor.setAttribute("x1", cx);
      cursor.setAttribute("x2", cx);
      cursor.setAttribute("visibility", "visible");

      clear(tip);
      tip.appendChild(el("p", { class: "o-chart__tooltip-title" }, [
        el("time", { datetime: new Date(t * 1000).toISOString() }, [hhmmss(t)]),
      ]));
      matrix.forEach(function (s, idx) {
        var v = byStep[idx][t], has = Object.prototype.hasOwnProperty.call(byStep[idx], t) && isFinite(v);
        if (has) {
          dots[idx].setAttribute("cx", cx);
          dots[idx].setAttribute("cy", g.sy(v).toFixed(1));
        }
        dots[idx].setAttribute("visibility", has ? "visible" : "hidden");
        if (idx < TOOLTIP_ROWS) {
          tip.appendChild(el("p", { class: "o-chart__tooltip-row" }, [
            swatch(idx),
            el("span", { class: "mx-chart__tooltip-name" }, [rowName(s.metric)]),
            el("span", { class: "o-chart__tooltip-value" }, [has ? fmt(v) : "–"]),
          ]));
        }
      });
      var more = el("p", { class: "o-chart__tooltip-row o-muted" }, []);
      tip.appendChild(more);
      tip.hidden = false;
      shown = true;
      activeTip = handle;

      // Fit the plot's height (a phone's plot is 220 px): drop rows from the end
      // and say how many series are left out.
      var pr = plot.getBoundingClientRect();
      var rows = tip.querySelectorAll(".o-chart__tooltip-row:not(.o-muted)");
      var kept = rows.length;
      function sayMore() {
        var left = matrix.length - kept;
        more.textContent = left > 0 ? "+" + left + " more series in the legend" : "";
        more.hidden = left <= 0;
      }
      sayMore();
      while (kept > 3 && tip.offsetHeight > pr.height) {
        tip.removeChild(rows[--kept]);
        sayMore();
      }

      // Next to the pointer, flipped to its left near the right edge, and kept
      // inside the plot so the page never scrolls sideways.
      var px = clientX - pr.left, py = clientY - pr.top;
      var tw = tip.offsetWidth, th = tip.offsetHeight;
      var left = px + 14;
      if (left + tw > pr.width) left = px - 14 - tw;
      left = Math.max(0, Math.min(left, pr.width - tw));
      var top = Math.max(0, Math.min(py - th / 2, pr.height - th));
      tip.style.left = Math.round(left) + "px";
      tip.style.top = Math.round(top) + "px";
    }

    function hide() {
      tip.hidden = true;
      cursor.setAttribute("visibility", "hidden");
      dots.forEach(function (d) { d.setAttribute("visibility", "hidden"); });
      shown = false;
      if (activeTip === handle) activeTip = null;
    }

    svg.addEventListener("pointermove", function (e) { if (e.pointerType !== "touch") show(e.clientX, e.clientY); });
    svg.addEventListener("pointerleave", function (e) { if (e.pointerType !== "touch") hide(); });
    svg.addEventListener("pointerdown", function (e) {
      if (e.pointerType !== "touch") return;
      if (shown) hide(); else show(e.clientX, e.clientY);
    });
  }

  // rangeTable shows the range result as a table: one row per step (newest
  // first), one column per series — the exact values behind the chart.
  function rangeTable(data) {
    var matrix = data.matrix;
    var seen = {};
    var byStep = matrix.map(function (s) {
      var m = {};
      (s.values || []).forEach(function (pt) { m[pt[0]] = pt[1]; seen[pt[0]] = true; });
      return m;
    });
    var steps = Object.keys(seen).map(Number).sort(function (a, b) { return b - a; });
    var cols = [{ text: "Time" }].concat(matrix.map(function (s, i) {
      return { num: true, content: [el("span", { class: "mx-series" }, [swatch(i), el("span", {}, [shortLabels(s.metric)])])] };
    }));
    var rows = steps.map(function (t) {
      return el("tr", {}, [el("td", { class: "o-table__secondary" }, [el("time", { datetime: new Date(t * 1000).toISOString() }, [hhmmss(t)])])].concat(
        byStep.map(function (m) { return el("td", { class: "o-table__num" }, [Object.prototype.hasOwnProperty.call(m, t) ? fmt(m[t]) : "–"]); })
      ));
    });
    return table("Range data, " + matrix.length + " series, newest first", cols, rows, "mx-chart__table");
  }

  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function hhmm(epochSec) {
    var d = new Date(epochSec * 1000);
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function hhmmss(epochSec) {
    var d = new Date(epochSec * 1000);
    return hhmm(epochSec) + ":" + pad2(d.getSeconds());
  }

  // Redraw the chart at the new width when the window is resized.
  var resizeTimer = null, lastWidth = window.innerWidth;
  function onResize() {
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      if (state.view === "graph" && lastResult && document.getElementById("chart-area")) renderChartInto(lastResult);
    }, 150);
  }

  /* ---------- targets view ---------- */
  function renderTargets(view) {
    api("/api/v1/targets").then(function (targets) {
      targets = targets || [];
      var up = targets.filter(function (t) { return t.up; }).length;
      var down = targets.length - up;
      view.appendChild(pageHead("Scrape", "Targets", [
        tag(up ? "ok" : "neutral", up + " up"),
        tag(down ? "critical" : "neutral", down + " down"),
      ]));
      var rows = targets.map(function (t) {
        return el("tr", {}, [
          el("td", {}, [stripScheme(t.scrapeUrl)]),
          el("td", {}, [statePill(t.up)]),
          el("td", { class: "o-table__secondary" }, ['job="' + t.job + '" instance="' + t.instance + '"']),
          el("td", { class: "o-table__secondary" }, [t.lastScrape && new Date(t.lastScrape).getTime() ? ago(t.lastScrape) : "–"]),
          el("td", { class: "o-table__num" }, [t.up ? (t.lastScrapeDuration * 1000).toFixed(1) + " ms" : "–"]),
          el("td", { class: "mx-wrap" }, [t.lastError || ""]),
        ]);
      });
      if (!rows.length) rows = [emptyRow(6, "No scrape targets configured.")];
      view.appendChild(table("Scrape targets", ["Endpoint", "State", "Labels", "Last scrape", { text: "Duration", num: true }, "Error"], rows));
    }).catch(function (err) { view.appendChild(notice(errText(err))); });
  }

  // Target state: up is ● ok, down is ■ critical (the scrape failed).
  function statePill(up) { return up ? tag("ok", "Up") : tag("critical", "Down"); }

  function stripScheme(u) { return (u || "").replace(/^https?:\/\//, ""); }

  function ago(iso) {
    var secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (secs < 60) return secs + "s ago";
    if (secs < 3600) return Math.floor(secs / 60) + "m ago";
    return Math.floor(secs / 3600) + "h ago";
  }

  /* ---------- pushers view ---------- */
  function renderPushers(view) {
    api("/api/v1/push/sources").then(function (sources) {
      sources = sources || [];
      var ok = sources.filter(function (s) { return !s.lastError; }).length;
      var bad = sources.length - ok;
      view.appendChild(pageHead("Push", "Pushers", [
        tag(ok ? "ok" : "neutral", ok + " ok"),
        tag(bad ? "critical" : "neutral", bad + " err"),
      ]));
      var rows = sources.map(function (s) {
        return el("tr", {}, [
          el("td", {}, ['job="' + s.job + '" instance="' + s.instance + '"']),
          el("td", {}, [okPill(!s.lastError)]),
          el("td", { class: "o-table__secondary" }, [s.lastPush && new Date(s.lastPush).getTime() ? ago(s.lastPush) : "–"]),
          el("td", { class: "o-table__num" }, [String(s.pushesTotal || 0)]),
          el("td", { class: "o-table__num" }, [String(s.samplesTotal || 0)]),
          el("td", { class: "mx-wrap" }, [s.lastError || ""]),
        ]);
      });
      if (!rows.length) rows = [emptyRow(6, "No pushers have reported yet.")];
      view.appendChild(table("Push sources", ["Source", "State", "Last push", { text: "Pushes", num: true }, { text: "Samples", num: true }, "Error"], rows));
    }).catch(function (err) { view.appendChild(notice(errText(err))); });
  }

  // Push source state: ● ok, or ■ critical when its last push failed.
  function okPill(ok) { return ok ? tag("ok", "OK") : tag("critical", "Error"); }

  /* ---------- status view ---------- */
  function renderStatus(view) {
    view.appendChild(pageHead("Runtime", "Status"));
    var stats = el("dl", { class: "o-stats" }, []);
    view.appendChild(stats);
    // The tiles keep a fixed order and fill in as their queries return (stat-tile.md).
    function tile(label) {
      var value = el("dd", { class: "o-stat__value" }, ["…"]);
      stats.appendChild(el("div", { class: "o-stat" }, [el("dt", { class: "o-stat__label" }, [label]), value]));
      return function (text) { value.textContent = text; };
    }
    var version = tile("Version"), head = tile("Head series"), queries = tile("Queries served"), uptime = tile("Uptime");

    api("/api/v1/query?query=omni_build_info").then(function (d) {
      version(d.result && d.result[0] ? (d.result[0].metric.version || "?") : "?");
    }).catch(function () { version("?"); });
    api("/api/v1/query?query=omni_head_series").then(function (d) {
      head(d.result && d.result[0] ? fmt(d.result[0].value[1]) : "0");
    }).catch(function () { head("–"); });
    api("/api/v1/query?query=omni_queries_total").then(function (d) {
      queries(d.result && d.result[0] ? fmt(d.result[0].value[1]) : "0");
    }).catch(function () { queries("–"); });
    api("/api/v1/query?query=omni_start_time_seconds").then(function (d) {
      if (d.result && d.result[0]) {
        var up = Math.max(0, Math.round(Date.now() / 1000 - parseFloat(d.result[0].value[1])));
        uptime(up < 3600 ? Math.floor(up / 60) + "m" : (up / 3600).toFixed(1) + "h");
      } else uptime("–");
    }).catch(function () { uptime("–"); });
  }

  /* ---------- alerting ---------- */
  var SEVERITIES = ["critical", "warning", "info"];

  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  // Severity: critical ■, warning ▲, info ◆; any other word (e.g. "page") is ○ neutral.
  function severityChip(sev) {
    var s = (sev || "").toLowerCase();
    if (SEVERITIES.indexOf(s) >= 0) return tag(s, cap(s));
    return tag("neutral", sev || "—");
  }

  // Alert state (On-Call precedent: red stays with critical severity):
  // firing ▲ warning, pending ◆ info, ok and resolved ● ok, anything else ○ neutral.
  var STATE_STATUS = { firing: "warning", pending: "info", ok: "ok", resolved: "ok" };

  function stateChip(st) {
    var s = (st || "ok").toLowerCase();
    var word = s === "ok" ? "OK" : cap(s);
    return tag(STATE_STATUS[s] || "neutral", word);
  }

  function durationSince(iso) {
    var ms = Date.now() - new Date(iso).getTime();
    if (!isFinite(ms) || ms < 0) ms = 0;
    var secs = Math.round(ms / 1000);
    if (secs < 60) return secs + "s";
    if (secs < 3600) return Math.floor(secs / 60) + "m " + (secs % 60) + "s";
    if (secs < 86400) return Math.floor(secs / 3600) + "h " + Math.floor((secs % 3600) / 60) + "m";
    return Math.floor(secs / 86400) + "d " + Math.floor((secs % 86400) / 3600) + "h";
  }

  function tsText(iso) {
    var t = new Date(iso).getTime();
    if (!t) return "—";
    return new Date(t).toISOString().replace("T", " ").slice(0, 19);
  }

  function timeNode(iso) {
    var t = new Date(iso).getTime();
    return t ? el("time", { datetime: new Date(t).toISOString() }, [tsText(iso)]) : "—";
  }

  function alertsHead(view, sub) {
    var tabs = [
      { key: "rules", label: "Rules", hash: "#/alerts" },
      { key: "active", label: "Active", hash: "#/alerts/active" },
      { key: "history", label: "History", hash: "#/alerts/history" },
      { key: "datasources", label: "Datasources", hash: "#/alerts/datasources" },
    ];
    // o-tabs as a sub-nav (layout.md, 0.5.0): each tab is its own route, so these stay
    // links with aria-current. No data-o-tabs: in-page tabs link to #panels, and that
    // hash would replace the route.
    var nav = el("nav", { class: "o-tabs", "aria-label": "Alerting" }, tabs.map(function (t) {
      var a = el("a", { class: "o-tabs__tab", href: t.hash }, [t.label]);
      if (t.key === sub) a.setAttribute("aria-current", "page");
      return a;
    }));
    var action = sub === "rules" ? el("a", { class: "o-btn o-btn--primary", href: "#/alerts/new", id: "mx-new-rule" }, ["New rule"]) : null;
    view.appendChild(pageHead("Alerting", "Alerts", null, action));
    view.appendChild(nav);
  }

  function alertsError(view, err) {
    view.appendChild(notice(errText(err)));
  }

  function renderAlerts(view, parts) {
    var sub = parts[1] || "rules";
    if (sub === "new") return renderRuleEditor(view, null);
    if (sub === "edit") return renderRuleEditor(view, parts[2]);
    alertsHead(view, sub === "edit" ? "rules" : sub);
    var content = el("div", { class: "mx-view" }, []);
    view.appendChild(content);
    if (sub === "active") renderActiveAlerts(content);
    else if (sub === "history") renderAlertHistory(content);
    else if (sub === "datasources") renderDatasources(content);
    else renderRulesList(content);
  }

  function ruleStateIndex(active) {
    // Map rule_id -> worst current state + max value.
    var idx = {};
    (active || []).forEach(function (in_) {
      var cur = idx[in_.rule_id] || { state: "ok", value: null };
      var rank = { ok: 0, pending: 1, firing: 2 };
      if ((rank[in_.status] || 0) >= (rank[cur.state] || 0)) {
        cur.state = in_.status;
        cur.value = in_.current_value;
      }
      idx[in_.rule_id] = cur;
    });
    return idx;
  }

  // renderRulesList draws the rules table into view. Called again with focusAfter
  // ({ id, action }) after Eval or Enable/Disable, it refreshes the table in place:
  // the old table stays until the new one is built, and the same task swaps it in
  // and focuses the acted-on button by rule id, so focus never falls to <body>.
  function renderRulesList(view, focusAfter) {
    Promise.all([api("/api/v1/alerts"), api("/api/v1/alerts/active")]).then(function (res) {
      var rules = res[0] || [], idx = ruleStateIndex(res[1] || []);
      var rows = rules.map(function (r) {
        var st = idx[r.id] || { state: "ok", value: null };
        // The query sits under the name as an o-table__sub line; --code (0.6.0) lets it break anywhere.
        var nameCell = el("td", {}, [
          el("span", { class: "mx-rule__name" }, [
            el("a", { href: "#/alerts/edit/" + r.id }, [r.name]),
            r.enabled ? null : tag("neutral", "Disabled"),
          ]),
          el("span", { class: "o-table__sub o-table__sub--code" }, [r.promql]),
        ]);
        return el("tr", { class: r.enabled ? null : "mx-row--disabled" }, [
          nameCell,
          el("td", {}, [severityChip(r.severity)]),
          el("td", {}, [stateChip(st.state)]),
          el("td", { class: "o-table__num" }, [st.value == null ? "—" : fmt(st.value)]),
          el("td", { class: "o-table__num" }, [r.evaluation_interval_seconds + "s"]),
          el("td", { class: "o-table__actions" }, [ruleActions(r, view)]),
        ]);
      });
      if (!rows.length) rows = [emptyRow(6, "No alert rules yet — create one.")];
      var wrap = table("Alert rules", ["Rule", "Severity", "State", { text: "Value", num: true }, { text: "Every", num: true }, { text: "Actions", actions: true }], rows);
      var old = view.querySelector(":scope > .o-table-wrap");
      if (old) view.replaceChild(wrap, old); else view.appendChild(wrap);
      if (focusAfter) {
        var again = wrap.querySelector('[data-rule-id="' + CSS.escape(focusAfter.id) + '"][data-action="' + focusAfter.action + '"]');
        if (again) again.focus();
      }
    }).catch(function (e) { alertsError(view, e); });
  }

  // ruleActions builds a rule's row buttons. Eval and Enable/Disable refresh the
  // table in place and keep focus on the same button (found by rule id and action;
  // Disable becomes Enable), instead of re-rendering the whole view.
  function ruleActions(r, view) {
    var wrap = el("span", { class: "mx-actions" }, []);
    function refresh(action) {
      return function () { renderRulesList(view, { id: r.id, action: action }); };
    }
    var evalBtn = el("button", { type: "button", class: "o-btn o-btn--secondary o-btn--compact", title: "Evaluate now", "aria-label": "Evaluate " + r.name + " now",
      "data-rule-id": r.id, "data-action": "eval" }, ["Eval"]);
    evalBtn.addEventListener("click", function () {
      apiSend("POST", "/api/v1/alerts/" + r.id + "/evaluate").then(refresh("eval")).catch(alertWindow);
    });
    var verb = r.enabled ? "Disable" : "Enable";
    var toggle = el("button", { type: "button", class: "o-btn o-btn--secondary o-btn--compact", title: verb, "aria-label": verb + " " + r.name,
      "data-rule-id": r.id, "data-action": "toggle" }, [verb]);
    toggle.addEventListener("click", function () {
      apiSend("POST", "/api/v1/alerts/" + r.id + "/" + (r.enabled ? "disable" : "enable")).then(refresh("toggle")).catch(alertWindow);
    });
    var del = confirmButton("Delete", "Delete " + r.name, "Delete rule?",
      "Delete rule \"" + r.name + "\"? History is retained.", "Delete rule", function (btn) {
        apiSend("DELETE", "/api/v1/alerts/" + r.id).then(function () {
          dropRow(btn, 6, "No alert rules yet — create one.", "mx-new-rule");
        }).catch(alertWindow);
      });
    wrap.appendChild(evalBtn);
    wrap.appendChild(toggle);
    wrap.appendChild(del);
    return wrap;
  }

  function renderActiveAlerts(view) {
    Promise.all([api("/api/v1/alerts/active"), api("/api/v1/alerts")]).then(function (res) {
      var active = res[0] || [], rules = res[1] || [];
      var byId = {};
      rules.forEach(function (r) { byId[r.id] = r; });
      var firing = active.filter(function (a) { return a.status === "firing"; }).length;
      var pending = active.length - firing;
      view.appendChild(el("div", { class: "mx-summary" }, [
        tag(firing ? "warning" : "neutral", firing + " firing"),
        tag(pending ? "info" : "neutral", pending + " pending"),
      ]));
      var rows = active.map(function (a) {
        var rule = byId[a.rule_id] || {};
        return el("tr", {}, [
          el("td", {}, [stateChip(a.status)]),
          el("td", {}, [severityChip(rule.severity)]),
          el("td", {}, [
            el("span", { class: "mx-rule__name" }, [rule.name || a.rule_id]),
            el("span", { class: "o-table__sub o-table__sub--code" }, [shortLabels(a.labels || {})]),
          ]),
          el("td", { class: "o-table__num" }, [fmt(a.current_value)]),
          el("td", { class: "o-table__secondary" }, [timeNode(a.started_at)]),
          el("td", { class: "o-table__num" }, [durationSince(a.started_at)]),
        ]);
      });
      if (!rows.length) rows = [emptyRow(6, "No active alerts.")];
      view.appendChild(table("Active alerts", ["Status", "Severity", "Rule", { text: "Value", num: true }, "Started", { text: "Duration", num: true }], rows));
    }).catch(function (e) { alertsError(view, e); });
  }

  function renderAlertHistory(view) {
    Promise.all([api("/api/v1/alerts/history?limit=200"), api("/api/v1/alerts")]).then(function (res) {
      var hist = res[0] || [], rules = res[1] || [];
      var byId = {};
      rules.forEach(function (r) { byId[r.id] = r; });
      // Newest first.
      var rows = hist.slice().reverse().map(function (h) {
        var rule = byId[h.rule_id] || {};
        return el("tr", {}, [
          el("td", { class: "o-table__secondary" }, [timeNode(h.timestamp)]),
          el("td", {}, [rule.name || h.rule_id]),
          el("td", {}, [el("span", { class: "mx-transition" }, [
            stateChip(h.previous_state),
            el("span", { class: "o-muted", "aria-label": "to" }, ["→"]),
            stateChip(h.new_state),
          ])]),
          el("td", { class: "o-table__num" }, [fmt(h.value)]),
          el("td", { class: "mx-wrap" }, [h.reason || ""]),
        ]);
      });
      if (!rows.length) rows = [emptyRow(5, "No transitions recorded yet.")];
      view.appendChild(table("Alert history", ["Time", "Rule", "Transition", { text: "Value", num: true }, "Reason"], rows));
    }).catch(function (e) { alertsError(view, e); });
  }

  /* ---------- rule editor ---------- */
  function renderRuleEditor(view, id) {
    alertsHead(view, "rules");
    var form = el("section", { class: "mx-panel mx-form", "aria-label": id ? "Edit rule" : "New rule" }, []);
    view.appendChild(form);

    Promise.all([
      api("/api/v1/datasources").catch(function () { return []; }),
      id ? api("/api/v1/alerts/" + id) : Promise.resolve(null),
    ]).then(function (res) {
      var datasources = res[0] || [];
      var rule = res[1] ? res[1].rule : { name: "", description: "", promql: "", evaluation_interval_seconds: 30, for_duration_seconds: 0, severity: "warning", datasource_id: "", labels: {}, annotations: {}, enabled: true };
      buildRuleForm(form, rule, datasources, id);
    }).catch(function (e) { alertsError(form, e); });
  }

  // field pairs a visible label with its control (text-field.md).
  function field(labelText, control) {
    if (!control.id) control.id = nextId("mx-f");
    return el("div", { class: "o-field" }, [el("label", { class: "o-field__label", for: control.id }, [labelText]), control]);
  }

  function input(attrs) {
    attrs.class = "o-input" + (attrs.class ? " " + attrs.class : "");
    return el("input", attrs);
  }

  // withError adds a field's error line (o-field__error) under its control.
  function withError(fieldNode, errNode) { fieldNode.appendChild(errNode); return fieldNode; }

  // formNotice is a form's slot for a critical o-notice (role=alert), empty and
  // hidden until a failure needs saying.
  function formNotice() {
    var slot = el("div", {}, []);
    slot.hidden = true;
    return {
      node: slot,
      clear: function () { clear(slot); slot.hidden = true; },
      show: function (message) { clear(slot); slot.appendChild(notice(message)); slot.hidden = false; },
    };
  }

  // addFailure says why adding a datasource failed, in words: the server's own
  // sentence for a validation error (400), a summary otherwise, never its raw
  // storage text.
  function addFailure(e) {
    if (e.status === 400 && e.message) return "Couldn't add the datasource: " + e.message + ".";
    if (e.status) return "Couldn't add the datasource: the server failed (HTTP " + e.status + "). Try again.";
    return "Couldn't add the datasource: the server didn't answer. Check that it is running, then try again.";
  }

  function formError() {
    var err = el("p", { class: "o-field__error", role: "alert" }, []);
    err.hidden = true;
    return {
      node: err,
      clear: function () { err.textContent = ""; err.hidden = true; },
      show: function (e) { err.textContent = errText(e); err.hidden = false; },
    };
  }

  function buildRuleForm(form, rule, datasources, id) {
    clear(form);
    var name = input({ type: "text", value: rule.name || "", placeholder: "High error rate" });
    var desc = input({ type: "text", value: rule.description || "", placeholder: "Optional description" });
    var promql = el("textarea", { class: "o-input o-input--multiline mx-mono", rows: "3", spellcheck: "false", placeholder: "sum(rate(http_requests_total{status=~\"5..\"}[5m])) > 5" });
    promql.value = rule.promql || "";

    var dsSel = el("select", { class: "o-input" }, datasources.map(function (d) {
      var o = el("option", { value: d.id }, [d.name + (d.source !== "api" ? " (" + d.source + ")" : "")]);
      if (d.id === rule.datasource_id) o.setAttribute("selected", "selected");
      return o;
    }));
    if (!datasources.length) dsSel.appendChild(el("option", { value: "" }, ["(default)"]));

    var sevSel = el("select", { class: "o-input" }, SEVERITIES.map(function (s) {
      var o = el("option", { value: s }, [s]);
      if (s === rule.severity) o.setAttribute("selected", "selected");
      return o;
    }));
    if (SEVERITIES.indexOf(rule.severity) < 0 && rule.severity) {
      var o = el("option", { value: rule.severity }, [rule.severity]);
      o.setAttribute("selected", "selected");
      sevSel.appendChild(o);
    }

    var interval = input({ type: "number", min: "1", value: String(rule.evaluation_interval_seconds || 30) });
    var forD = input({ type: "number", min: "0", value: String(rule.for_duration_seconds || 0) });
    var enabled = el("input", { type: "checkbox" });
    if (rule.enabled !== false) enabled.setAttribute("checked", "checked");

    var labelsEd = kvEditor("Labels", "label", rule.labels || {});
    var annEd = kvEditor("Annotations", "annotation", rule.annotations || {});

    form.appendChild(field("Name", name));
    form.appendChild(field("Description", desc));
    form.appendChild(field("PromQL expression", promql));
    form.appendChild(el("div", { class: "mx-form__row" }, [
      field("Datasource", dsSel),
      field("Severity", sevSel),
      field("Evaluation interval (s)", interval),
      field("For duration (s)", forD),
    ]));
    form.appendChild(labelsEd.node);
    form.appendChild(annEd.node);
    form.appendChild(el("label", { class: "mx-check" }, [enabled, el("span", {}, ["Enabled"])]));

    var err = formError();
    var save = el("button", { type: "button", class: "o-btn o-btn--primary" }, [id ? "Save changes" : "Create rule"]);
    save.addEventListener("click", function () {
      err.clear();
      var body = {
        name: name.value.trim(),
        description: desc.value,
        promql: promql.value.trim(),
        datasource_id: dsSel.value,
        severity: sevSel.value,
        evaluation_interval_seconds: parseInt(interval.value, 10) || 0,
        for_duration_seconds: parseInt(forD.value, 10) || 0,
        labels: labelsEd.value(),
        annotations: annEd.value(),
        enabled: enabled.checked,
      };
      var p = id ? apiSend("PUT", "/api/v1/alerts/" + id, body) : apiSend("POST", "/api/v1/alerts", body);
      p.then(function () { location.hash = "#/alerts"; }).catch(err.show);
    });
    var cancel = el("a", { class: "o-btn o-btn--secondary", href: "#/alerts" }, ["Cancel"]);
    form.appendChild(el("div", { class: "mx-form__actions" }, [save, cancel]));
    form.appendChild(err.node);
  }

  // kvEditor builds a dynamic key/value editor seeded from obj, as a named group.
  function kvEditor(legend, noun, obj) {
    var rows = el("div", { class: "mx-kv__rows" }, []);
    var n = 0;
    function addRow(k, v) {
      n++;
      var key = input({ type: "text", value: k || "", placeholder: "key", class: "mx-kv__key", "aria-label": cap(noun) + " " + n + " key" });
      var val = input({ type: "text", value: v || "", placeholder: "value", class: "mx-kv__val", "aria-label": cap(noun) + " " + n + " value" });
      var rm = el("button", { type: "button", class: "o-btn o-btn--quiet o-btn--icon", title: "Remove", "aria-label": "Remove " + noun + " " + n }, ["×"]);
      var row = el("div", { class: "mx-kv__row" }, [key, val, rm]);
      rm.addEventListener("click", function () { rows.removeChild(row); });
      rows.appendChild(row);
    }
    Object.keys(obj || {}).forEach(function (k) { addRow(k, obj[k]); });
    var add = el("button", { class: "o-btn o-btn--secondary", type: "button" }, ["Add " + noun]);
    add.addEventListener("click", function () { addRow("", ""); });
    var node = el("fieldset", { class: "o-field mx-kv" }, [el("legend", { class: "o-field__label" }, [legend]), rows, add]);
    return {
      node: node,
      value: function () {
        var out = {};
        rows.querySelectorAll(".mx-kv__row").forEach(function (r) {
          var k = r.querySelector(".mx-kv__key").value.trim();
          var v = r.querySelector(".mx-kv__val").value;
          if (k) out[k] = v;
        });
        return out;
      },
    };
  }

  /* ---------- datasources ---------- */
  // renderDatasources draws the datasources table and the add form into view.
  // Called again with focusId after an add, it refreshes both in place and the
  // same task focuses the new row's first control (its Test button), found by id,
  // so focus never falls to <body>.
  function renderDatasources(view, focusId) {
    api("/api/v1/datasources").then(function (list) {
      list = list || [];
      var rows = list.map(function (d) {
        var acts = el("span", { class: "mx-actions" }, []);
        var test = el("button", { type: "button", class: "o-btn o-btn--secondary o-btn--compact", "aria-label": "Test " + d.name }, ["Test"]);
        test.addEventListener("click", function () {
          apiSend("POST", "/api/v1/datasources/" + d.id + "/test")
            .then(function () { toast("ok", "Datasource OK"); })
            .catch(alertWindow);
        });
        acts.appendChild(test);
        if (d.source === "api") {
          acts.appendChild(confirmButton("Delete", "Delete " + d.name, "Delete datasource?",
            "Delete datasource \"" + d.name + "\"?", "Delete datasource", function (btn) {
              apiSend("DELETE", "/api/v1/datasources/" + d.id).then(function () {
                dropRow(btn, 5, "No datasources.", "mx-ds-add");
              }).catch(alertWindow);
            }));
        } else {
          acts.appendChild(el("span", { class: "mx-attr" }, ["read-only"]));
        }
        return el("tr", { "data-ds-id": d.id }, [
          el("td", {}, [d.name]),
          el("td", { class: "o-table__code" }, [d.base_url]),
          el("td", {}, [d.auth_type]),
          el("td", {}, [d.source]),
          el("td", { class: "o-table__actions" }, [acts]),
        ]);
      });
      if (!rows.length) rows = [emptyRow(5, "No datasources.")];
      var wrap = table("Datasources", ["Name", "URL", "Auth", "Source", { text: "Actions", actions: true }], rows);
      var form = datasourceCreator(view, list.map(function (d) { return d.name; }));
      var oldWrap = view.querySelector(":scope > .o-table-wrap"), oldForm = view.querySelector(":scope > .mx-form");
      if (oldWrap) view.replaceChild(wrap, oldWrap); else view.appendChild(wrap);
      if (focusId) {
        var row = wrap.querySelector('tr[data-ds-id="' + CSS.escape(focusId) + '"]');
        var first = row && row.querySelector("button, a[href]");
        (first || wrap).focus(); // before the form (holding the focused Add button) is replaced
      }
      if (oldForm) view.replaceChild(form, oldForm); else view.appendChild(form);
    }).catch(function (e) { alertsError(view, e); });
  }

  // datasourceCreator builds the add form. names are the datasources already
  // listed: a name in use is a field error on Name (text-field.md: ■ and the
  // words, aria-invalid, aria-describedby), before any request, and again if the
  // server answers 409. Any other failure is a critical notice under the form,
  // in words, never the server's raw storage text.
  function datasourceCreator(view, names) {
    var name = input({ type: "text", placeholder: "remote-prometheus" });
    var nameErrId = nextId("mx-f-err");
    var nameErr = el("p", { class: "o-field__error", id: nameErrId }, []);
    nameErr.hidden = true;
    function nameTaken(n) {
      nameErr.textContent = "A datasource named \"" + n + "\" already exists. Choose another name.";
      nameErr.hidden = false;
      name.setAttribute("aria-invalid", "true");
      name.setAttribute("aria-describedby", nameErrId);
      name.focus();
    }
    function clearNameErr() {
      nameErr.textContent = "";
      nameErr.hidden = true;
      name.removeAttribute("aria-invalid");
      name.removeAttribute("aria-describedby");
    }
    name.addEventListener("input", clearNameErr);
    var url = input({ type: "text", placeholder: "https://prom.example" });
    var authSel = el("select", { class: "o-input" }, ["none", "bearer", "basic"].map(function (a) { return el("option", { value: a }, [a]); }));
    var cred = input({ type: "password", placeholder: "bearer token / password", autocomplete: "off" });
    var user = input({ type: "text", placeholder: "basic user (basic only)" });
    var timeout = input({ type: "number", min: "1", value: "30000" });
    var err = formNotice();
    var add = el("button", { type: "button", class: "o-btn o-btn--primary" }, ["Add datasource"]);
    add.addEventListener("click", function () {
      err.clear();
      clearNameErr();
      var body = {
        name: name.value.trim(),
        type: "prometheus",
        base_url: url.value.trim(),
        auth_type: authSel.value,
        timeout_ms: parseInt(timeout.value, 10) || 30000,
        enabled: true,
      };
      if (authSel.value === "bearer") body.credentials = cred.value;
      if (authSel.value === "basic") { body.basic_user = user.value; body.basic_pass = cred.value; }
      if (body.name && (names || []).indexOf(body.name) >= 0) { nameTaken(body.name); return; }
      // Refresh in place (a fresh form) and focus the new datasource's row.
      apiSend("POST", "/api/v1/datasources", body).then(function (ds) {
        renderDatasources(view, ds && ds.id);
      }).catch(function (e) {
        if (e.status === 409) nameTaken(body.name); // the API's conflict on create is a name in use
        else err.show(addFailure(e));
      });
    });
    var titleId = "mx-ds-add"; // also the focus target after the last datasource is deleted
    return el("section", { class: "mx-panel mx-form", "aria-labelledby": titleId }, [
      el("h2", { class: "mx-panel__title", id: titleId }, ["Add a datasource"]),
      el("div", { class: "mx-form__row" }, [withError(field("Name", name), nameErr), field("URL", url)]),
      el("div", { class: "mx-form__row" }, [field("Auth", authSel), field("Credential", cred), field("Basic user", user), field("Timeout (ms)", timeout)]),
      el("div", { class: "mx-form__actions" }, [add]),
      err.node,
    ]);
  }

  // The skip link must not change the hash: the router reads it, and "#view"
  // would render the Graph page. Move focus into <main> instead.
  function initSkipLink() {
    var skip = document.querySelector(".o-skip");
    if (!skip) return;
    skip.addEventListener("click", function (e) {
      e.preventDefault();
      var view = document.getElementById("view");
      if (view) view.focus();
    });
  }

  /* ---------- boot ---------- */
  initSkipLink();
  initConfirm();
  window.addEventListener("hashchange", route);
  window.addEventListener("resize", onResize);
  if (!location.hash) location.hash = "#/graph";
  route();
})();
