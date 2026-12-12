/* SearchMesh phase 6 web app. Vanilla JS, no framework.
 * Calls the API contract in docs/api-contract.md. All values shown come
 * from the API or from committed benchmark runs; where nothing is reported
 * yet, the UI shows a dash.
 * No secrets, tokens, account IDs, or emails are written anywhere here.
 */
(function () {
  'use strict';

  var API = '/api';
  var SAMPLE_WORKSPACE = 'sample';
  var MAX_CHUNK_CHARS = 2000;
  var MAX_CHUNKS_PER_REQUEST = 200;
  var MAX_REQUEST_BYTES = 1024 * 1024;
  var VECTOR_LIMIT = 13020;
  var NEURON_LIMIT = 10000;

  var state = {
    workspaceId: SAMPLE_WORKSPACE,
    authenticated: false,
    user: null,
    workspaces: [],
    collections: [],
    budgets: [],
    strategy: 'keyword',
    rerank: true,
    results: [],
    selectedIndex: -1,
    lastQuery: '',
    compare: { query: '', columns: {}, followedChunkId: null },
    benchmarks: {},
    mcpTokens: [],
    mcpTokensWorkspace: null,
    mcpTokensLoading: false,
    mcpCreatedToken: null,
    mcpCreatedTokenId: null,
    wizard: { step: 1, type: null, files: [], pasteChunks: [] }
  };

  /* ---------- small helpers ---------- */

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function escRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function fmt(n) {
    if (n == null || isNaN(n)) return '-';
    return Number(n).toLocaleString('en-US');
  }
  function formatReset(iso) {
    if (!iso) return 'Reset time not reported by the API.';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return 'Reset time not reported by the API.';
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
  function nextUtcMidnightIso() {
    var d = new Date();
    d.setUTCHours(24, 0, 0, 0);
    return d.toISOString();
  }
  function meterStatus(used, limit) {
    if (used == null || limit == null || limit <= 0) return { label: 'Unknown', cls: 'unknown' };
    var ratio = used / limit;
    if (ratio >= 0.9) return { label: 'Near limit', cls: 'near' };
    if (ratio >= 0.7) return { label: 'Watch', cls: 'watch' };
    return { label: 'OK', cls: 'ok' };
  }
  function showBanner(text, critical) {
    var b = $('banner');
    if (!text) { b.hidden = true; b.textContent = ''; return; }
    b.textContent = text;
    b.className = 'banner' + (critical ? ' crit' : '');
    b.hidden = false;
  }
  function showDegraded(reason) {
    if (reason) showBanner(reason, false);
  }

  /* ---------- browser chunking (phase 1: plain text and markdown) ---------- */

  function splitSentences(text) {
    // Split on sentence-ending punctuation followed by whitespace.
    var parts = text.split(/(?<=[.!?])\s+/);
    return parts.filter(function (p) { return p.trim().length > 0; });
  }
  function hardSplit(text, max) {
    var out = [];
    for (var i = 0; i < text.length; i += max) out.push(text.slice(i, i + max));
    return out;
  }
  function chunkText(text, maxChars) {
    maxChars = maxChars || MAX_CHUNK_CHARS;
    if (!text || !text.trim()) return [];
    var chunks = [];
    // Paragraphs first (blank-line separated), so markdown headings and
    // paragraphs stay intact where they fit.
    var paragraphs = String(text).split(/\n\s*\n/).map(function (p) { return p.trim(); })
      .filter(function (p) { return p.length > 0; });
    var current = '';
    function flush() {
      if (current) { chunks.push(current); current = ''; }
    }
    function addPiece(piece) {
      if (!piece) return;
      if (!current) { current = piece; return; }
      if ((current + '\n' + piece).length <= maxChars) { current += '\n' + piece; return; }
      flush();
      current = piece;
    }
    paragraphs.forEach(function (para) {
      if (para.length <= maxChars) { addPiece(para); return; }
      // Long paragraph: split into sentences, then hard-split long sentences.
      splitSentences(para).forEach(function (sentence) {
        if (sentence.length <= maxChars) { addPiece(sentence); return; }
        flush();
        hardSplit(sentence, maxChars).forEach(function (part) { chunks.push(part); });
      });
    });
    flush();
    return chunks;
  }
  function chunkByteLength(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length;
    return String(s).length;
  }
  function splitIntoIngestCalls(documents) {
    // Split documents into ingest requests of at most 200 chunks and 1 MB
    // of chunk text, per the API contract.
    var calls = [];
    var current = { documents: [], chunks: 0, bytes: 0 };
    function flushCall() {
      if (current.documents.length) calls.push(current.documents);
      current = { documents: [], chunks: 0, bytes: 0 };
    }
    documents.forEach(function (doc) {
      var docChunks = doc.chunks || [];
      var docBytes = docChunks.reduce(function (n, c) { return n + chunkByteLength(c.text || ''); }, 0);
      if (docChunks.length > MAX_CHUNKS_PER_REQUEST || docBytes > MAX_REQUEST_BYTES) {
        // One document alone is too big: split its chunks across calls.
        var slice = [];
        var sliceChunks = 0, sliceBytes = 0;
        docChunks.forEach(function (chunk) {
          var b = chunkByteLength(chunk.text || '');
          if (sliceChunks + 1 > MAX_CHUNKS_PER_REQUEST || sliceBytes + b > MAX_REQUEST_BYTES) {
            if (slice.length) { flushCall(); current.documents.push({ title: doc.title, source: doc.source, chunks: slice }); flushCall(); }
            slice = []; sliceChunks = 0; sliceBytes = 0;
          }
          slice.push(chunk); sliceChunks += 1; sliceBytes += b;
        });
        if (slice.length) {
          if (current.chunks + sliceChunks > MAX_CHUNKS_PER_REQUEST || current.bytes + sliceBytes > MAX_REQUEST_BYTES) flushCall();
          current.documents.push({ title: doc.title, source: doc.source, chunks: slice });
          current.chunks += sliceChunks; current.bytes += sliceBytes;
        }
        return;
      }
      if (current.chunks + docChunks.length > MAX_CHUNKS_PER_REQUEST || current.bytes + docBytes > MAX_REQUEST_BYTES) flushCall();
      current.documents.push(doc);
      current.chunks += docChunks.length;
      current.bytes += docBytes;
    });
    flushCall();
    return calls;
  }

  /* ---------- API ---------- */

  function apiFetch(path, options) {
    return fetch(API + path, options).then(function (res) {
      return res.json().then(function (body) {
        if (!res.ok) {
          var err = new Error((body && body.error && body.error.message) || ('Request failed: ' + res.status));
          err.code = body && body.error && body.error.code;
          err.status = res.status;
          throw err;
        }
        return body;
      });
    });
  }
  function apiGet(path) { return apiFetch(path, { headers: { 'Accept': 'application/json' } }); }

  function loadAuth() {
    return apiGet('/auth/me').then(function (body) {
      state.authenticated = !!body.authenticated;
      state.user = body.user || null;
      state.workspaces = body.workspaces || [];
      if (state.authenticated) signinNotice = null;
      if (state.authenticated && state.workspaces.length) {
        state.workspaceId = state.workspaces[0].id;
      }
      renderAuth();
      return body;
    }).catch(function () {
      state.authenticated = false;
      renderAuth();
    });
  }
  function loadBudgets() {
    return apiGet('/workspaces/' + encodeURIComponent(state.workspaceId) + '/budgets')
      .then(function (body) {
        state.budgets = body.budgets || [];
        renderBudgetPill();
        if ($('view-usage').offsetParent !== null || document.querySelector('.nav-link.active[data-nav="usage"]')) renderMeters();
        return body;
      }).catch(function () {
        state.budgets = [];
        renderBudgetPill();
      });
  }
  function loadCollections() {
    return apiGet('/workspaces/' + encodeURIComponent(state.workspaceId) + '/collections')
      .then(function (body) {
        state.collections = body.collections || [];
        renderCollections();
        renderScopeChip();
        renderWizardCollections();
        return body;
      }).catch(function () {
        state.collections = [];
        renderCollections();
        renderScopeChip();
        renderWizardCollections();
      });
  }

  /* ---------- benchmarks (phase 5: committed runs, fetched as JSON) ---------- */

  var BENCH_STRATEGY_ORDER = ['keyword', 'semantic', 'hybrid', 'hybrid-rerank', 'adaptive'];
  var BENCH_STRATEGY_LABELS = {
    keyword: 'BM25',
    semantic: 'Vector search',
    hybrid: 'Hybrid RRF',
    'hybrid-rerank': 'Hybrid + rerank',
    adaptive: 'Adaptive hybrid + rerank'
  };
  function benchDataset() {
    var sel = $('bench-dataset');
    return sel ? sel.value : 'scifact';
  }
  // Loads /benchmarks/<dataset>.json, the committed output of
  // `npm run benchmark` in apps/api. A missing file is not an error: it
  // means no run exists for that dataset yet, and the table stays dashes.
  function loadBenchmarks() {
    var name = benchDataset();
    if (state.benchmarks[name] !== undefined) { renderBenchmarks(); return; }
    fetch('/benchmarks/' + encodeURIComponent(name) + '.json').then(function (res) {
      if (!res.ok) throw new Error('no run yet');
      return res.json();
    }).then(function (body) {
      state.benchmarks[name] = body;
      renderBenchmarks();
    }).catch(function () {
      state.benchmarks[name] = null;
      renderBenchmarks();
    });
  }
  function renderBenchmarks() {
    var name = benchDataset();
    var run = state.benchmarks[name];
    var intro = $('bench-intro');
    var tbody = document.querySelector('#bench-table tbody');
    if (!tbody) return;
    if (!run) {
      if (intro) intro.textContent = 'Measured numbers only. No run exists for this dataset yet, so every result is a dash until a run is measured.';
      tbody.innerHTML = BENCH_STRATEGY_ORDER.map(function (key) {
        return '<tr><td>' + BENCH_STRATEGY_LABELS[key] + '</td><td>-</td><td>-</td><td>-</td><td>-</td></tr>';
      }).join('');
      return;
    }
    if (intro) {
      var runDate = new Date(run.run_at);
      var dateText = isNaN(runDate.getTime()) ? run.run_at : runDate.toLocaleDateString(undefined, { dateStyle: 'medium' });
      intro.textContent = 'BEIR ' + (run.dataset === 'scifact' ? 'SciFact' : 'NFCorpus') + ': ' + fmt(run.documents) + ' documents, ' + fmt(run.chunks) + ' chunks, ' + fmt(run.queries) + ' test queries. Run ' + dateText + ', engine ' + run.engine_version + '. Quality measured offline with the same embedding and reranker models; latency is offline wall-clock, not live Worker latency. Full method: docs/benchmarks.md.';
    }
    tbody.innerHTML = BENCH_STRATEGY_ORDER.map(function (key) {
      var s = run.strategies[key];
      if (!s) return '<tr><td>' + BENCH_STRATEGY_LABELS[key] + '</td><td>-</td><td>-</td><td>-</td><td>-</td></tr>';
      return '<tr><td>' + esc(s.label) + '</td><td>' + Number(s.ndcg_at_10).toFixed(3) + '</td><td>' + Number(s.recall_at_10).toFixed(3) + '</td><td>' + Number(s.mrr).toFixed(3) + '</td><td>' + fmt(s.latency_ms.p95) + ' ms</td></tr>';
    }).join('');
  }

  /* ---------- theme ---------- */

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('sm-theme', theme); } catch (e) { /* storage unavailable */ }
    var btn = $('theme-toggle');
    btn.textContent = theme === 'dark' ? 'Light' : 'Dark';
    btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  }
  function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem('sm-theme'); } catch (e) { /* ignore */ }
    if (saved === 'light' || saved === 'dark') { applyTheme(saved); return; }
    var prefersDark = false;
    try { prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) { /* ignore */ }
    applyTheme(prefersDark ? 'dark' : 'light');
  }

  /* ---------- routing / views ---------- */

  var VIEWS = ['search', 'compare', 'collections', 'sources', 'jobs', 'benchmarks', 'usage', 'settings', 'signin'];
  function showView(name) {
    if (VIEWS.indexOf(name) === -1) name = 'search';
    VIEWS.forEach(function (v) {
      var el = $('view-' + v);
      if (el) el.hidden = (v !== name);
    });
    document.querySelectorAll('.nav-link').forEach(function (a) {
      a.classList.toggle('active', a.getAttribute('data-nav') === name);
    });
    document.title = 'SearchMesh - ' + name.charAt(0).toUpperCase() + name.slice(1);
    if (name === 'usage') renderMeters();
    if (name === 'jobs') renderJobs();
    if (name === 'benchmarks') loadBenchmarks();
    if (name === 'collections') renderCollections();
    if (name === 'settings') renderSettings();
    if (name === 'signin') renderSignin();
    if (name === 'compare') {
      var cq = $('compare-q');
      if (cq && !cq.value && state.lastQuery) cq.value = state.lastQuery;
    }
    if (name === 'search') { var q = $('q'); if (q && !q.value) { /* keep focus where it was */ } }
  }
  function routeFromHash() {
    var hash = (window.location.hash || '#/search').replace(/^#\/?/, '');
    showView(hash.split('/')[0] || 'search');
  }

  /* ---------- top bar, auth, budget pill ---------- */

  function renderAuth() {
    var avatar = $('avatar-btn');
    if (state.authenticated && state.user) {
      var name = state.user.name || state.user.email || '?';
      avatar.textContent = name.charAt(0).toUpperCase();
      avatar.title = name + ' (' + (state.user.provider || 'signed in') + ')';
    } else {
      avatar.textContent = '?';
      avatar.title = 'Not signed in. Visitors can search the sample corpus.';
    }
    renderSettings();
    renderSignin();
  }
  function neuronBudget() {
    var found = null;
    state.budgets.forEach(function (b) { if (b.name === 'neurons') found = b; });
    return found;
  }
  function renderBudgetPill() {
    var pill = $('budget-pill');
    var n = neuronBudget();
    if (!n) { pill.textContent = 'Neurons: - / ' + fmt(NEURON_LIMIT); pill.className = 'pill budget-pill'; return; }
    var used = n.used == null ? 0 : n.used;
    var limit = n.limit || NEURON_LIMIT;
    pill.textContent = 'Neurons: ' + fmt(used) + ' / ' + fmt(limit);
    var status = meterStatus(used, limit);
    pill.className = 'pill budget-pill' + (status.cls === 'near' ? ' crit' : status.cls === 'watch' ? ' warn' : '');
    if (used >= limit) {
      showBanner('AI neurons are exhausted for today. Semantic search, reranking, and AI answers are paused; searches fall back to keyword-only. Resets ' + formatReset(n.reset_at || nextUtcMidnightIso()) + '.', true);
    }
  }
  function renderScopeChip() {
    var chip = $('scope-chip');
    if (state.workspaceId === SAMPLE_WORKSPACE) {
      chip.textContent = 'Searching: Sample corpus (8 docs about search)';
      return;
    }
    if (!state.collections.length) { chip.textContent = 'Searching: this workspace (no collections yet)'; return; }
    chip.textContent = 'Searching: ' + state.collections.map(function (c) { return c.name; }).join(', ');
  }

  /* ---------- search ---------- */

  function highlightTerms(snippet, query) {
    var safe = esc(snippet);
    var terms = String(query || '').split(/\s+/).filter(function (t) { return t.length > 1; });
    if (!terms.length) return safe;
    var pattern = new RegExp('(' + terms.map(escRegExp).join('|') + ')', 'gi');
    return safe.replace(pattern, '<mark>$1</mark>');
  }
  function detectQueryType(query) {
    var q = String(query || '').trim();
    if (/\?$/.test(q) || /^(who|what|when|where|why|how|is|are|can|does|do)\b/i.test(q)) return 'Natural-language question';
    if (q.split(/\s+/).length <= 3) return 'Keyword query';
    return 'Keyword query';
  }
  function renderExplain(data, query) {
    var explain = (data && data.explain) || {};
    var type = explain.query_type || detectQueryType(query);
    var mode = (data && data.mode) || state.strategy;
    var typeLabel = type === 'question' ? 'Natural-language question' : type === 'keywords' ? 'Keyword query' : type;
    $('ex-query-type').textContent = typeLabel + ' (ran as ' + mode + (data && data.degraded ? ', degraded to keyword-only' : '') + ')';
    var kw = explain.keyword_weight != null ? Math.round(explain.keyword_weight * 100) : (state.strategy === 'semantic' ? 0 : 100);
    var sem = explain.semantic_weight != null ? Math.round(explain.semantic_weight * 100) : (state.strategy === 'semantic' ? 100 : 0);
    $('ex-kw-bar').style.width = kw + '%';
    $('ex-sem-bar').style.width = sem + '%';
    $('ex-kw').textContent = kw + '%';
    $('ex-sem').textContent = sem + '%';
    var lat = explain.latency || {};
    var parts = [];
    if (lat.keyword_ms != null) parts.push('keyword ' + lat.keyword_ms + ' ms');
    if (lat.embed_ms != null) parts.push('embed ' + lat.embed_ms + ' ms');
    if (lat.vector_ms != null) parts.push('vector ' + lat.vector_ms + ' ms');
    if (lat.fuse_ms != null) parts.push('fuse ' + lat.fuse_ms + ' ms');
    if (lat.acl_ms != null) parts.push('ACL ' + lat.acl_ms + ' ms');
    if (!parts.length && data && data.latency_ms != null) parts.push('total ' + data.latency_ms + ' ms');
    if (explain.reranked) parts.push('reranked top 20');
    $('ex-latency').textContent = parts.length ? parts.join(', ') : 'No search yet';
    $('ex-neurons').textContent = String(explain.neurons_used != null ? explain.neurons_used : 0);
    $('ex-access').textContent = state.workspaceId === SAMPLE_WORKSPACE
      ? 'Sample corpus is public. Signed-in workspaces only return documents you can read.'
      : 'Workspace-scoped. Documents you cannot read are never counted or listed.';
  }
  function renderResults(data, query) {
    var list = $('results');
    list.innerHTML = '';
    state.results = (data && data.results) || [];
    state.selectedIndex = -1;
    var total = (data && data.total != null) ? data.total : state.results.length;
    $('results-meta').textContent = state.results.length
      ? total + ' result' + (total === 1 ? '' : 's') + ' for "' + query + '"'
      : 'No results for "' + query + '". The API never reveals whether hidden results exist.';
    $('results-latency').textContent = (data && data.latency_ms != null) ? data.latency_ms + ' ms' : '';
    if (!state.results.length) return;
    state.results.forEach(function (r, i) {
      var li = document.createElement('li');
      li.className = 'result-card';
      li.tabIndex = 0;
      li.setAttribute('data-index', String(i));
      li.setAttribute('data-chunk-id', r.chunk_id || '');
      var kwBadge = r.keyword_rank != null
        ? '<span class="badge">Keyword #' + esc(r.keyword_rank) + '</span>'
        : '<span class="badge na">Keyword: not ranked</span>';
      var semBadge = r.semantic_rank != null
        ? '<span class="badge semantic">Semantic #' + esc(r.semantic_rank) + '</span>'
        : '<span class="badge na">Semantic: not ranked</span>';
      var rrf = r.rrf_score != null
        ? '<div class="rrf"><span>RRF score</span><span class="bar"><span class="bar-fill" style="width:' + Math.max(0, Math.min(100, r.rrf_score * 6100)) + '%"></span></span><span class="mono">' + esc(r.rrf_score) + '</span></div>'
        : '<div class="rrf"><span>RRF score</span><span class="mono muted">-</span></div>';
      var rerank = r.rerank_score != null
        ? '<div class="rrf"><span>Rerank score</span><span class="mono">' + esc(r.rerank_score) + '</span></div>'
        : '';
      li.innerHTML =
        '<span class="result-rank">#' + (i + 1) + '</span>' +
        '<h3>' + esc(r.title || '(untitled)') + '</h3>' +
        '<div class="result-path">' + esc(r.source || r.document_id || '') + '</div>' +
        '<p class="result-snippet">' + highlightTerms(r.snippet || '', query) + '</p>' +
        '<div class="badges">' + kwBadge + semBadge + '</div>' +
        rrf + rerank;
      li.addEventListener('click', function () { openDrawer(i); });
      li.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); openDrawer(i); }
      });
      list.appendChild(li);
    });
  }
  function searchOnce(query, strategy, rerank, limit) {
    var url = '/workspaces/' + encodeURIComponent(state.workspaceId) +
      '/search?q=' + encodeURIComponent(query) +
      '&limit=' + (limit || 10) +
      '&strategy=' + encodeURIComponent(strategy) +
      '&rerank=' + (rerank ? 'true' : 'false');
    return apiGet(url);
  }
  function rerankEnabled() {
    // The Usage guard turns reranking off at 90% of daily neurons.
    var guard = $('guard-rerank');
    if (guard && guard.checked) {
      var n = neuronBudget();
      if (n && n.used != null && n.limit && n.used / n.limit >= 0.9) return false;
    }
    return !!state.rerank;
  }
  function doSearch(query) {
    var q = (query != null ? query : $('q').value).trim();
    if (!q) { $('q').focus(); return Promise.resolve(null); }
    state.lastQuery = q;
    $('results-meta').textContent = 'Searching...';
    return searchOnce(q, state.strategy, rerankEnabled(), 10).then(function (data) {
      if (data.degraded) showDegraded(data.reason || 'Search degraded: showing keyword results only.');
      else if (data.reason) showDegraded(data.reason);
      else showBanner(null);
      renderResults(data, q);
      renderExplain(data, q);
      return data;
    }).catch(function (err) {
      $('results-meta').textContent = 'Search failed: ' + err.message + ' The API Worker may not be deployed yet; the interface is ready and will show results once it is.';
      renderExplain(null, q);
      return null;
    });
  }

  /* ---------- compare ---------- */

  var COMPARE_COLS = [
    { key: 'keyword', label: 'BM25', strategy: 'keyword', rerank: false },
    { key: 'semantic', label: 'Vector', strategy: 'semantic', rerank: false },
    { key: 'hybrid', label: 'Hybrid', strategy: 'hybrid', rerank: false },
    { key: 'hybrid-rerank', label: 'Hybrid + rerank', strategy: 'hybrid', rerank: true }
  ];
  function compareColEl(key) {
    return document.querySelector('[data-compare-col="' + key + '"]');
  }
  function renderCompareColumn(col, data, query) {
    var el = compareColEl(col.key);
    if (!el) return;
    var latEl = el.querySelector('[data-latency]');
    var noteEl = el.querySelector('[data-note]');
    var listEl = el.querySelector('[data-results]');
    var results = (data && data.results) || [];
    state.compare.columns[col.key] = { results: results, latency_ms: data ? data.latency_ms : null, mode: data ? data.mode : null, degraded: !!(data && data.degraded) };
    if (latEl) latEl.textContent = 'Latency: ' + (data && data.latency_ms != null ? data.latency_ms + ' ms' : '-');
    if (noteEl) {
      noteEl.textContent = data
        ? (data.degraded ? (data.reason || 'Degraded to keyword-only.') : 'Mode: ' + data.mode + (data.total != null ? ', ' + data.total + ' total' : ''))
        : '';
    }
    listEl.innerHTML = '';
    results.slice(0, 5).forEach(function (r, i) {
      var li = document.createElement('li');
      li.className = 'result-card compare-result';
      li.tabIndex = 0;
      li.setAttribute('data-chunk-id', r.chunk_id || '');
      var badges = '';
      if (r.keyword_rank != null) badges += '<span class="badge">Keyword #' + esc(r.keyword_rank) + '</span>';
      if (r.semantic_rank != null) badges += '<span class="badge semantic">Semantic #' + esc(r.semantic_rank) + '</span>';
      if (r.rrf_score != null) badges += '<span class="badge">RRF ' + esc(r.rrf_score) + '</span>';
      if (r.rerank_score != null) badges += '<span class="badge">Rerank ' + esc(r.rerank_score) + '</span>';
      li.innerHTML =
        '<span class="result-rank">#' + (i + 1) + '</span>' +
        '<h3>' + esc(r.title || '(untitled)') + '</h3>' +
        '<p class="result-snippet">' + highlightTerms(r.snippet || '', query) + '</p>' +
        (badges ? '<div class="badges">' + badges + '</div>' : '');
      li.addEventListener('click', function () { followCompare(r.chunk_id); });
      li.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); followCompare(r.chunk_id); }
      });
      listEl.appendChild(li);
    });
    if (!results.length) {
      var empty = document.createElement('li');
      empty.className = 'muted';
      empty.textContent = 'No results in this column.';
      listEl.appendChild(empty);
    }
  }
  function followCompare(chunkId) {
    state.compare.followedChunkId = chunkId || null;
    var strip = $('following-strip');
    document.querySelectorAll('.compare-result.followed').forEach(function (el) {
      el.classList.remove('followed');
    });
    if (!chunkId) { strip.hidden = true; return; }
    var title = '-';
    var ranks = COMPARE_COLS.map(function (col) {
      var colData = state.compare.columns[col.key];
      var results = (colData && colData.results) || [];
      var idx = -1;
      results.slice(0, 5).forEach(function (r, i) { if (r.chunk_id === chunkId) idx = i; });
      if (idx === 0) title = results[0].title || '-';
      return col.label + ' #' + (idx >= 0 ? (idx + 1) : 'outside top 5');
    });
    // Title from any column that has it.
    if (title === '-') {
      COMPARE_COLS.forEach(function (col) {
        var results = ((state.compare.columns[col.key] || {}).results) || [];
        results.forEach(function (r) { if (r.chunk_id === chunkId && r.title) title = r.title; });
      });
    }
    $('following-title').textContent = title;
    $('following-ranks').textContent = ranks.join(' | ');
    strip.hidden = false;
    document.querySelectorAll('.compare-result').forEach(function (el) {
      el.classList.toggle('followed', el.getAttribute('data-chunk-id') === chunkId);
    });
  }
  function runCompare(query) {
    var q = (query != null ? query : $('compare-q').value).trim();
    if (!q) { $('compare-q').focus(); return Promise.resolve(null); }
    state.compare.query = q;
    state.compare.columns = {};
    state.compare.followedChunkId = null;
    $('following-strip').hidden = true;
    $('compare-status').textContent = 'Running four strategies for "' + q + '"...';
    var jobs = COMPARE_COLS.map(function (col) {
      return searchOnce(q, col.strategy, col.rerank, 5).then(function (data) {
        renderCompareColumn(col, data, q);
        return data;
      }).catch(function (err) {
        renderCompareColumn(col, null, q);
        var el = compareColEl(col.key);
        var noteEl = el && el.querySelector('[data-note]');
        if (noteEl) noteEl.textContent = 'Failed: ' + err.message;
        return null;
      });
    });
    return Promise.all(jobs).then(function (results) {
      var ok = results.filter(function (r) { return !!r; }).length;
      var degraded = results.filter(function (r) { return r && r.degraded; }).length;
      $('compare-status').textContent = ok === 4
        ? 'Compared "' + q + '" across 4 strategies.' + (degraded ? ' ' + degraded + ' column(s) fell back to keyword-only; see the column note.' : '')
        : 'Compare finished with ' + ok + ' of 4 columns. The API Worker may not be deployed yet.';
      return results;
    });
  }
  function selectResult(index) {
    var cards = document.querySelectorAll('#results .result-card');
    if (!cards.length) return;
    if (index < 0) index = 0;
    if (index >= cards.length) index = cards.length - 1;
    cards.forEach(function (c) { c.classList.remove('selected'); });
    cards[index].classList.add('selected');
    cards[index].focus();
    state.selectedIndex = index;
  }
  function openDrawer(index) {
    var r = state.results[index];
    if (!r) return;
    $('drawer-title').textContent = r.title || '(untitled)';
    $('drawer-path').textContent = r.source || r.document_id || '-';
    $('drawer-kw').textContent = r.keyword_rank != null ? '#' + r.keyword_rank : '-';
    $('drawer-sem').textContent = r.semantic_rank != null ? '#' + r.semantic_rank : '-';
    $('drawer-rrf').textContent = r.rrf_score != null ? String(r.rrf_score) : '-';
    $('drawer-rerank').textContent = r.rerank_score != null ? String(r.rerank_score) : '-';
    $('drawer-bm25').textContent = r.bm25 != null ? String(r.bm25) : '-';
    $('drawer-chunk').textContent = r.chunk_id || '-';
    $('drawer-snippet').textContent = r.snippet || '';
    $('drawer').hidden = false;
  }

  /* ---------- collections ---------- */

  function renderCollections() {
    var list = $('collections-list');
    var empty = $('collections-empty');
    list.innerHTML = '';
    if (!state.collections.length) {
      empty.hidden = false;
      empty.textContent = state.workspaceId === SAMPLE_WORKSPACE
        ? 'The sample workspace has one read-only corpus (8 short docs about search itself). Sign in to create your own collections.'
        : 'No collections yet. Create one, then add a source.';
      return;
    }
    empty.hidden = true;
    state.collections.forEach(function (c) {
      var li = document.createElement('li');
      li.innerHTML = '<strong>' + esc(c.name) + '</strong> <span class="mono muted">' + esc(c.id) + '</span>';
      list.appendChild(li);
    });
  }

  /* ---------- wizard ---------- */

  var STUB_TYPES = {
    github: 'GitHub repo indexing is planned for a later phase: pick a repository and branch, and files are parsed in the browser the same way uploads are.',
    rest: 'REST API sources are planned for a later phase: point SearchMesh at an API that returns documents, and it pulls them on a schedule.'
  };
  function wizardSetStep(step) {
    state.wizard.step = step;
    [1, 2, 3, 4].forEach(function (n) {
      var panel = $('wizard-step-' + n);
      if (panel) panel.hidden = (n !== step);
      var li = document.querySelector('#wizard-steps .step[data-step="' + n + '"]');
      if (li) {
        li.classList.toggle('active', n === step);
        li.classList.toggle('done', n < step);
      }
    });
    $('wizard-back').disabled = (step === 1);
    var isStub = state.wizard.type && STUB_TYPES[state.wizard.type];
    $('wizard-next').hidden = (step === 4);
    $('wizard-index').hidden = (step !== 4) || !!isStub;
    if (step === 1) $('wizard-next').disabled = !state.wizard.type || !!isStub;
    if (step === 2) $('wizard-next').disabled = !wizardHasContent();
    if (step === 3) $('wizard-next').disabled = !$('access-confirm').checked;
    if (step === 4) renderReview();
    // Step 3 wording differs for crawls: the Worker fetches pages, not
    // the visitor's browser.
    var isCrawl = state.wizard.type === 'website';
    $('access-text').hidden = isCrawl;
    $('crawl-access-text').hidden = !isCrawl;
    $('access-confirm-label').textContent = isCrawl
      ? 'I understand the crawler will fetch public pages from this site.'
      : 'I understand only chunk text leaves my device.';
  }
  function wizardHasContent() {
    if (state.wizard.type === 'upload') return state.wizard.files.length > 0;
    if (state.wizard.type === 'paste') return $('paste-text').value.trim().length > 0;
    if (state.wizard.type === 'website') return crawlSeedUrl() !== null;
    if (STUB_TYPES[state.wizard.type]) return true;
    return false;
  }
  /* The starting URL, normalized, or null when it is not a valid http(s) URL. */
  function crawlSeedUrl() {
    var raw = $('crawl-url').value.trim();
    if (!raw) return null;
    try {
      var u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u.toString();
    } catch (e) { return null; }
  }
  /* Split a textarea of one pattern per line into a trimmed, non-empty list. */
  function crawlPatterns(id) {
    return $(id).value.split(/\n/).map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; });
  }
  /* Live budget estimate for the crawl form: about 3 chunks per page, so
   * about 3 neurons per page, 2 D1 rows per chunk plus 1 row per page for
   * the document and 1 for the frontier, and 3 queue ops per page. */
  function crawlBudgetEstimate() {
    var maxPages = Math.max(1, Math.min(1000, parseInt($('crawl-max-pages').value, 10) || 100));
    var chunks = maxPages * 3;
    var rows = chunks * 2 + maxPages * 2;
    var ops = maxPages * 3;
    $('crawl-budget').textContent = 'Up to ' + fmt(maxPages) + ' pages: about ' + fmt(chunks) + ' chunks (' + fmt(chunks) + ' neurons, ' + fmt(chunks) + ' of 13,020 vectors), about ' + fmt(rows) + ' D1 rows of 100,000/day, and about ' + fmt(ops) + ' queue ops of 10,000/day. Unchanged pages are skipped, so a re-crawl costs far less.';
    return { maxPages: maxPages, chunks: chunks, rows: rows, ops: ops };
  }
  function renderWizardCollections() {
    var sel = $('wizard-collection');
    sel.innerHTML = '';
    if (!state.collections.length) {
      var opt = document.createElement('option');
      opt.value = '';
      opt.textContent = state.workspaceId === SAMPLE_WORKSPACE ? 'Sample corpus (read-only, sign in to create collections)' : 'Default collection';
      sel.appendChild(opt);
      return;
    }
    state.collections.forEach(function (c) {
      var o = document.createElement('option');
      o.value = c.id; o.textContent = c.name;
      sel.appendChild(o);
    });
  }
  function wizardDocuments() {
    var docs = [];
    if (state.wizard.type === 'upload') {
      state.wizard.files.forEach(function (f) {
        docs.push({ title: f.name, source: f.name, chunks: f.chunks.map(function (t, i) { return { text: t, ord: i }; }) });
      });
    } else if (state.wizard.type === 'paste') {
      var chunks = chunkText($('paste-text').value);
      docs.push({ title: $('paste-title').value.trim() || 'Pasted document', source: 'paste', chunks: chunks.map(function (t, i) { return { text: t, ord: i }; }) });
    }
    return docs;
  }
  function updateBudgetSide() {
    if (state.wizard.type === 'website') {
      var est = crawlBudgetEstimate();
      var pct = Math.min(100, Math.round((est.chunks / VECTOR_LIMIT) * 100));
      $('budget-vec-bar').style.width = pct + '%';
      $('budget-vec-text').textContent = 'New: up to ' + fmt(est.chunks) + ' of ' + fmt(VECTOR_LIMIT) + ' vectors. Used: not reported by the API yet.';
      $('budget-neurons').textContent = 'About 1 neuron per chunk to embed (bge-small-en-v1.5). New: up to ' + fmt(est.chunks) + ' chunk(s), about ' + fmt(est.chunks) + ' neurons.';
      $('budget-writes').textContent = 'About ' + fmt(est.rows) + ' rows estimated for up to ' + fmt(est.maxPages) + ' pages (2 rows per chunk, plus 1 document row and 1 frontier row per page). Unchanged pages are skipped on re-crawl.';
      return { docs: [], totalChunks: est.chunks };
    }
    var docs = wizardDocuments();
    var totalChunks = docs.reduce(function (n, d) { return n + d.chunks.length; }, 0);
    var pct = Math.min(100, Math.round((totalChunks / VECTOR_LIMIT) * 100));
    $('budget-vec-bar').style.width = pct + '%';
    $('budget-vec-text').textContent = 'New: ' + fmt(totalChunks) + ' of ' + fmt(VECTOR_LIMIT) + ' vectors. Used: not reported by the API yet.';
    $('budget-neurons').textContent = 'About 1 neuron per chunk to embed (bge-small-en-v1.5). New: ' + fmt(totalChunks) + ' chunk(s), about ' + fmt(totalChunks) + ' neurons.';
    var writes = totalChunks ? (totalChunks * 2 + 1) + ' rows estimated (' + fmt(totalChunks) + ' chunks x 2 rows, plus 1 job row).' : 'Shown after the first batch: 2 rows per chunk, plus 1 job row.';
    $('budget-writes').textContent = writes;
    return { docs: docs, totalChunks: totalChunks };
  }
  function renderFileList() {
    var list = $('file-list');
    list.innerHTML = '';
    var totalChunks = 0, totalChars = 0;
    state.wizard.files.forEach(function (f) {
      totalChunks += f.chunks.length;
      totalChars += f.text.length;
      var li = document.createElement('li');
      li.innerHTML = '<strong>' + esc(f.name) + '</strong> <span class="mono muted">' + fmt(f.text.length) + ' chars, ' + fmt(f.chunks.length) + ' chunks</span> <span class="muted">Parsed on your device</span>';
      list.appendChild(li);
    });
    $('file-totals').textContent = state.wizard.files.length + ' files, ' + fmt(totalChunks) + ' chunks, ' + fmt(totalChars) + ' characters';
    updateBudgetSide();
    if (state.wizard.step === 2) $('wizard-next').disabled = !wizardHasContent();
  }
  function handleFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    var accepted = files.filter(function (f) { return /\.txt$/i.test(f.name) || /\.md$/i.test(f.name); });
    var rejected = files.length - accepted.length;
    if (rejected) {
      showBanner('Only .txt and .md files are accepted in phase 1. ' + rejected + ' file(s) were skipped.', false);
    }
    if (!accepted.length) return;
    var pending = accepted.length;
    accepted.forEach(function (file) {
      var reader = new FileReader();
      reader.onload = function () {
        var text = String(reader.result || '');
        state.wizard.files.push({ name: file.name, text: text, chunks: chunkText(text) });
        pending -= 1;
        if (pending === 0) renderFileList();
      };
      reader.onerror = function () {
        pending -= 1;
        showBanner('Could not read ' + file.name + '. Try again.', true);
        if (pending === 0) renderFileList();
      };
      reader.readAsText(file);
    });
  }
  function renderReview() {
    var sel = $('wizard-collection');
    $('review-type').textContent = state.wizard.type || '-';
    $('review-collection').textContent = sel.options.length && sel.value ? sel.options[sel.selectedIndex].textContent : 'Default collection';
    if (state.wizard.type === 'website') {
      var est = crawlBudgetEstimate();
      var depth = Math.max(0, Math.min(3, parseInt($('crawl-max-depth').value, 10) || 2));
      $('review-docs').textContent = crawlSeedUrl() || '(no URL)';
      $('review-chunks').textContent = 'Up to ' + fmt(est.maxPages) + ' pages, depth ' + depth + ', about ' + fmt(est.chunks) + ' chunks';
      $('review-requests').textContent = '1 crawl, about ' + fmt(est.ops) + ' queue ops, about ' + fmt(est.rows) + ' D1 rows';
      $('signin-needed').hidden = state.authenticated;
      $('wizard-index').disabled = !state.authenticated || !crawlSeedUrl();
      $('wizard-index').textContent = state.authenticated ? 'Start crawl' : 'Sign in to crawl';
      return;
    }
    var info = updateBudgetSide();
    var calls = splitIntoIngestCalls(info.docs);
    $('review-docs').textContent = String(info.docs.length);
    $('review-chunks').textContent = fmt(info.totalChunks);
    $('review-requests').textContent = String(calls.length) + ' (at most 200 chunks or 1 MB each)';
    $('signin-needed').hidden = state.authenticated;
    $('wizard-index').disabled = !state.authenticated || !info.totalChunks;
    $('wizard-index').textContent = state.authenticated ? 'Index now' : 'Sign in to index';
  }
  function runIndex() {
    if (state.wizard.type === 'website') { startCrawl(); return; }
    var docs = wizardDocuments();
    var calls = splitIntoIngestCalls(docs);
    var collectionId = $('wizard-collection').value || '';
    var resultBox = $('index-result');
    resultBox.hidden = false;
    resultBox.innerHTML = '<p>Indexing ' + calls.length + ' batch(es)...</p>';
    var jobIds = [];
    var chain = Promise.resolve();
    calls.forEach(function (batch) {
      chain = chain.then(function () {
        return apiFetch('/workspaces/' + encodeURIComponent(state.workspaceId) + '/ingest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection_id: collectionId, documents: batch })
        }).then(function (body) {
          if (body.job && body.job.id) jobIds.push(body.job.id);
        });
      });
    });
    chain.then(function () {
      resultBox.innerHTML = '<p><strong>Ingest accepted.</strong> ' + jobIds.length + ' job(s) created.</p>' +
        '<p class="mono small">' + jobIds.map(esc).join('<br>') + '</p>' +
        '<p><a href="#/jobs">View ingestion jobs</a></p>';
    }).catch(function (err) {
      resultBox.innerHTML = '<p><strong>Ingest failed:</strong> ' + esc(err.message) + '</p>' +
        '<p class="muted">Nothing was partially indexed by this page; check Jobs, or try again.</p>';
    });
  }

  /* ---------- website crawls ---------- */

  function startCrawl() {
    var collectionId = $('wizard-collection').value || '';
    var resultBox = $('index-result');
    var seedUrl = crawlSeedUrl();
    var depth = Math.max(0, Math.min(3, parseInt($('crawl-max-depth').value, 10) || 2));
    var maxPages = Math.max(1, Math.min(1000, parseInt($('crawl-max-pages').value, 10) || 100));
    var recrawl = $('crawl-recrawl').value;
    resultBox.hidden = false;
    resultBox.innerHTML = '<p>Starting crawl of ' + esc(seedUrl) + '...</p>';
    apiFetch('/workspaces/' + encodeURIComponent(state.workspaceId) + '/crawl', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection_id: collectionId,
        seed_url: seedUrl,
        max_depth: depth,
        max_pages: maxPages,
        include_patterns: crawlPatterns('crawl-include'),
        exclude_patterns: crawlPatterns('crawl-exclude'),
        respect_robots: $('crawl-robots').checked,
        re_crawl_cron: recrawl === 'daily' ? '0 2 * * *' : null
      })
    }).then(function (body) {
      resultBox.innerHTML = '<p><strong>Crawl started.</strong> Pages are fetched a few at a time and indexed as they arrive.</p>' +
        '<p class="mono small">Crawl ' + esc(body.crawl ? body.crawl.id : '') + ' - ' + esc(seedUrl) + '</p>' +
        '<p><a href="#/jobs">View crawls</a></p>';
    }).catch(function (err) {
      resultBox.innerHTML = '<p><strong>Crawl failed to start:</strong> ' + esc(err.message) + '</p>' +
        '<p class="muted">Nothing was indexed. Check the starting URL and try again.</p>';
    });
  }

  function renderCrawls() {
    var list = $('crawls-list');
    var empty = $('crawls-empty');
    list.innerHTML = '';
    return apiGet('/workspaces/' + encodeURIComponent(state.workspaceId) + '/crawl')
      .then(function (body) {
        var crawls = body.crawls || [];
        empty.hidden = crawls.length > 0;
        if (!crawls.length) { empty.textContent = 'No crawls yet. Add a Website source to crawl a site.'; return; }
        crawls.forEach(function (c) {
          var counts = c.counts || {};
          var li = document.createElement('li');
          var statusCls = c.status === 'done' ? 'ok' : c.status === 'failed' ? 'near' : 'watch';
          var canPause = c.status === 'running';
          var canResume = c.status === 'paused';
          li.innerHTML =
            '<div class="row"><strong class="mono">' + esc(c.seed_url) + '</strong>' +
            '<span class="status-chip ' + statusCls + '">' + esc(c.status) + '</span></div>' +
            '<p class="mono small">Discovered ' + fmt(counts.discovered || 0) + ' - Fetched ' + fmt(counts.fetched || 0) + ' - Indexed ' + fmt(counts.indexed || 0) + ' - Skipped ' + fmt(counts.skipped || 0) + ' - Failed ' + fmt(counts.failed || 0) + '</p>' +
            '<p class="muted small">Depth ' + (c.max_depth != null ? c.max_depth : '-') + ', up to ' + fmt(c.max_pages || 0) + ' pages, robots ' + (c.respect_robots ? 'respected' : 'ignored') + (c.re_crawl_cron ? ', re-crawls daily' : '') + '</p>' +
            (canPause ? '<p><button class="btn" type="button" data-pause-crawl="' + esc(c.id) + '">Pause</button></p>' : '') +
            (canResume ? '<p><button class="btn" type="button" data-resume-crawl="' + esc(c.id) + '">Resume</button></p>' : '');
          list.appendChild(li);
        });
        list.querySelectorAll('[data-pause-crawl]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-pause-crawl');
            apiFetch('/workspaces/' + encodeURIComponent(state.workspaceId) + '/crawl/' + encodeURIComponent(id) + '/pause', { method: 'POST' })
              .then(function () { renderCrawls(); })
              .catch(function (err) { showBanner('Pause failed: ' + err.message, true); });
          });
        });
        list.querySelectorAll('[data-resume-crawl]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-resume-crawl');
            apiFetch('/workspaces/' + encodeURIComponent(state.workspaceId) + '/crawl/' + encodeURIComponent(id) + '/resume', { method: 'POST' })
              .then(function () { renderCrawls(); })
              .catch(function (err) { showBanner('Resume failed: ' + err.message, true); });
          });
        });
      }).catch(function () {
        empty.hidden = false;
        empty.textContent = 'Crawls could not be loaded. The API Worker may not be deployed yet.';
      });
  }

  /* ---------- jobs ---------- */

  var JOB_STEPS = ['Parsed in browser', 'Chunked', 'Embedded', 'Indexed'];
  function jobStepStates(job) {
    // Contract statuses: queued | running | done | failed. Phase 2 embeds
    // chunks at ingest, so a running job has parsed, chunked, and embedded.
    if (job.status === 'done') return ['done', 'done', 'done', 'done'];
    if (job.status === 'running') return ['done', 'done', 'done', 'running'];
    if (job.status === 'failed') return ['done', 'done', 'done', 'failed'];
    return ['done', 'done', 'pending', 'pending'];
  }
  function renderJobs() {
    renderCrawls();
    var list = $('jobs-list');
    var empty = $('jobs-empty');
    var n = neuronBudget();
    var pausedBanner = $('jobs-paused-banner');
    if (n && n.used != null && n.limit && n.used >= n.limit) {
      pausedBanner.hidden = false;
      pausedBanner.textContent = 'Indexing paused: the daily AI neuron budget is exhausted. It resumes ' + formatReset(n.reset_at || nextUtcMidnightIso()) + '. Search still works.';
    } else {
      pausedBanner.hidden = true;
    }
    list.innerHTML = '';
    return apiGet('/workspaces/' + encodeURIComponent(state.workspaceId) + '/jobs')
      .then(function (body) {
        var jobs = body.jobs || [];
        empty.hidden = jobs.length > 0;
        if (!jobs.length) { empty.textContent = 'No jobs yet. Index a source to see its timeline here.'; return; }
        jobs.forEach(function (job) {
          var li = document.createElement('li');
          var steps = jobStepStates(job);
          var stepsHtml = JOB_STEPS.map(function (name, i) {
            var s = steps[i];
            var label = s === 'done' ? 'done' : s === 'running' ? 'in progress' : s === 'failed' ? 'failed' : 'pending';
            return '<span class="chip">' + esc(name) + ': ' + label + '</span>';
          }).join(' ');
          var paused = job.status === 'paused'
            ? '<p><strong>Paused.</strong> Resumes ' + formatReset(job.resume_at || nextUtcMidnightIso()) + '.</p>' : '';
          li.innerHTML =
            '<div class="row"><strong class="mono">' + esc(job.id) + '</strong>' +
            '<span class="status-chip ' + (job.status === 'done' ? 'ok' : job.status === 'failed' ? 'near' : 'watch') + '">' + esc(job.status) + '</span></div>' +
            '<p class="mono small">' + fmt(job.done_chunks) + ' / ' + fmt(job.total_chunks) + ' chunks</p>' +
            '<div class="row wrap">' + stepsHtml + '</div>' + paused +
            (job.error ? '<p class="muted">Error: ' + esc(job.error) + '</p>' : '') +
            (job.status === 'failed' ? '<p><button class="btn" type="button" data-retry-job="' + esc(job.id) + '">Retry (re-check status)</button> <span class="muted">If it still fails, re-upload from Add source.</span></p>' : '');
          list.appendChild(li);
        });
        list.querySelectorAll('[data-retry-job]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-retry-job');
            apiGet('/workspaces/' + encodeURIComponent(state.workspaceId) + '/jobs/' + encodeURIComponent(id))
              .then(function () { renderJobs(); })
              .catch(function (err) { showBanner('Retry check failed: ' + err.message, true); });
          });
        });
      }).catch(function () {
        empty.hidden = false;
        empty.textContent = 'Jobs could not be loaded. The API Worker may not be deployed yet.';
      });
  }

  /* ---------- usage meters ---------- */

  var METER_DEFS = [
    { key: 'neurons', label: 'AI neurons today', limitText: '10,000 neurons per day', resetNote: 'Resets at 00:00 UTC (7:00 PM ET).' },
    { key: 'vector_storage', label: 'Vector storage', limitText: '5M stored dimensions: 13,020 vectors at 384-d', resetNote: 'No daily reset. Delete a collection to free space.' },
    { key: 'vector_queries', label: 'Vector queries this month', limitText: '30M queried dimensions per month', resetNote: 'Resets monthly.' },
    { key: 'd1_writes', label: 'D1 rows written today', limitText: 'SearchMesh stops at 90,000 of the 100,000 daily rows', resetNote: 'Resets at 00:00 UTC (7:00 PM ET).' },
    { key: 'd1_reads', label: 'D1 rows read today', limitText: 'SearchMesh stops at 4,500,000 of the 5,000,000 daily rows', resetNote: 'Resets at 00:00 UTC (7:00 PM ET).' },
    { key: 'queue_ops', label: 'Queue operations today', limitText: '10,000 operations per day', resetNote: 'Resets at 00:00 UTC (7:00 PM ET).' },
    { key: 'worker_requests', label: 'Worker requests today', limitText: '100,000 requests per day (advisory: the Worker cannot stop Cloudflare from counting)', resetNote: 'Resets at 00:00 UTC (7:00 PM ET).' }
  ];
  function renderMeters() {
    var wrap = $('meters');
    wrap.innerHTML = '';
    METER_DEFS.forEach(function (def) {
      var b = null;
      state.budgets.forEach(function (x) { if (x.name === def.key) b = x; });
      var used = b ? b.used : null;
      var limit = b ? b.limit : null;
      var resetAt = b ? b.reset_at : null;
      var status = meterStatus(used, limit);
      var pct = (used != null && limit) ? Math.min(100, Math.round((used / limit) * 100)) : 0;
      var barCls = status.cls === 'ok' ? 'bar-fill ok' : status.cls === 'watch' ? 'bar-fill warn' : status.cls === 'near' ? 'bar-fill crit' : 'bar-fill';
      var div = document.createElement('div');
      div.className = 'meter';
      div.setAttribute('data-meter', def.key);
      div.innerHTML =
        '<div class="meter-head"><h2>' + esc(def.label) + '</h2>' +
        '<span class="status-chip ' + status.cls + '">' + status.label + (status.label !== 'Unknown' ? ' at ' + pct + '%' : '') + '</span></div>' +
        '<p class="mono">' + fmt(used) + ' / ' + fmt(limit) + ' used</p>' +
        '<span class="bar"><span class="' + barCls + '" style="width:' + pct + '%"></span></span>' +
        '<p class="muted small">' + esc(def.limitText) + '. ' + (b ? 'Resets ' + formatReset(resetAt) + '.' : 'Reset: ' + def.resetNote + ' (usage not reported by the API yet)') + '</p>';
      wrap.appendChild(div);
    });
  }

  /* ---------- settings / sign-in ---------- */

  // A transient notice (e.g. "OAuth is not configured yet") set by the
  // sign-in flow. renderSignin must not clobber it on a later re-render.
  var signinNotice = null;

  function renderSettings() {
    $('settings-workspace').textContent = 'Workspace: ' + state.workspaceId +
      (state.workspaceId === SAMPLE_WORKSPACE ? ' (public sample corpus)' : '');
    $('settings-auth').textContent = state.authenticated && state.user
      ? 'Signed in as ' + (state.user.name || state.user.email || state.user.id) + ' via ' + (state.user.provider || 'OAuth') + '.'
      : 'Not signed in.';
    renderMcpSettings();
  }

  function formatDateTime(ms) {
    if (!ms) return 'never';
    var d = new Date(ms);
    if (isNaN(d.getTime())) return 'unknown';
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
  function mcpEndpoint() {
    return window.location.origin + '/mcp';
  }
  function mcpSnippet(token) {
    return JSON.stringify({
      mcpServers: {
        searchmesh: {
          command: 'npx',
          args: [
            '-y',
            'mcp-remote',
            mcpEndpoint(),
            '--header',
            'Authorization: Bearer ' + (token || 'YOUR_API_TOKEN')
          ]
        }
      }
    }, null, 2);
  }
  function mcpTokensPath() {
    return '/workspaces/' + encodeURIComponent(state.workspaceId) + '/tokens';
  }
  function canManageMcpTokens() {
    return state.authenticated && state.workspaceId !== SAMPLE_WORKSPACE;
  }
  function renderMcpSettings() {
    var status = $('mcp-token-status');
    var createBtn = $('mcp-token-create');
    var list = $('mcp-token-list');
    var created = $('mcp-token-created');
    var snippet = $('mcp-connect-snippet');
    if (!status || !createBtn || !list || !created || !snippet) return;

    snippet.textContent = mcpSnippet(state.mcpCreatedToken);
    created.hidden = !state.mcpCreatedToken;
    if (state.mcpCreatedToken) $('mcp-token-value').value = state.mcpCreatedToken;

    if (!state.authenticated) {
      status.textContent = 'Sign in with Google to create an MCP token for your workspace.';
      createBtn.disabled = true;
      list.innerHTML = '';
      return;
    }
    if (state.workspaceId === SAMPLE_WORKSPACE) {
      status.textContent = 'The sample workspace is public and read-only, so it has no MCP tokens. Sign in to use your own workspace.';
      createBtn.disabled = true;
      list.innerHTML = '';
      return;
    }

    createBtn.disabled = state.mcpTokensLoading;
    if (state.mcpTokensWorkspace !== state.workspaceId && !state.mcpTokensLoading) {
      loadMcpTokens();
    }
    if (state.mcpTokensLoading) {
      status.textContent = 'Loading your MCP tokens...';
    } else if (!state.mcpTokens.length) {
      status.textContent = 'No MCP tokens yet for this workspace.';
    } else {
      status.textContent = 'Your MCP tokens for this workspace. Revoked and expired tokens stop working immediately.';
    }

    list.innerHTML = state.mcpTokens.map(function (token) {
      var stateText = token.revoked_at
        ? 'Revoked ' + formatDateTime(token.revoked_at)
        : token.expires_at && token.expires_at <= Date.now()
          ? 'Expired ' + formatDateTime(token.expires_at)
          : 'Active';
      var expiryText = token.expires_at
        ? 'Expires ' + formatDateTime(token.expires_at)
        : 'No expiry';
      var lastUsedText = token.last_used_at
        ? 'Last used ' + formatDateTime(token.last_used_at)
        : 'Never used';
      return '<li><div><strong>' + esc(token.name) + '</strong> ' +
        '<span class="mono">' + esc(token.token_hint) + '</span>' +
        '<div class="token-meta">' + esc(stateText) + ' · ' + esc(expiryText) +
        ' · ' + esc(lastUsedText) + ' · Read-only</div></div>' +
        (token.revoked_at
          ? ''
          : '<button class="btn" type="button" data-revoke-token="' + esc(token.id) + '">Revoke</button>') +
        '</li>';
    }).join('');
  }
  function loadMcpTokens() {
    if (!canManageMcpTokens() || state.mcpTokensLoading) return Promise.resolve();
    state.mcpTokensLoading = true;
    renderMcpSettings();
    return apiGet(mcpTokensPath()).then(function (body) {
      state.mcpTokens = body.tokens || [];
      state.mcpTokensWorkspace = state.workspaceId;
    }).catch(function (err) {
      state.mcpTokens = [];
      state.mcpTokensWorkspace = state.workspaceId;
      showBanner('Could not load MCP tokens: ' + err.message, true);
    }).then(function () {
      state.mcpTokensLoading = false;
      renderMcpSettings();
    });
  }
  function createMcpToken(ev) {
    ev.preventDefault();
    if (!canManageMcpTokens()) return;
    var name = $('mcp-token-name').value.trim() || 'MCP token';
    var expiry = $('mcp-token-expiry').value;
    var body = {
      name: name,
      expires_in_days: expiry === 'never' ? null : Number(expiry)
    };
    $('mcp-token-create').disabled = true;
    apiFetch(mcpTokensPath(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (result) {
      // Plaintext lives only in memory and in the one-time display field.
      // It is never written to localStorage.
      state.mcpCreatedToken = result.token;
      state.mcpCreatedTokenId = result.api_token && result.api_token.id;
      state.mcpTokensWorkspace = null;
      $('mcp-token-name').value = '';
      showBanner('MCP token created. Copy it now, it will not be shown again.', false);
      return loadMcpTokens();
    }).catch(function (err) {
      showBanner('Could not create MCP token: ' + err.message, true);
    }).then(function () {
      renderMcpSettings();
    });
  }
  function revokeMcpToken(tokenId) {
    if (!canManageMcpTokens() || !tokenId) return;
    if (window.confirm && !window.confirm('Revoke this MCP token? Clients using it will stop working immediately.')) return;
    apiFetch(mcpTokensPath() + '/' + encodeURIComponent(tokenId), {
      method: 'DELETE'
    }).then(function () {
      if (state.mcpCreatedTokenId === tokenId) {
        state.mcpCreatedToken = null;
        state.mcpCreatedTokenId = null;
      }
      state.mcpTokensWorkspace = null;
      showBanner('MCP token revoked.', false);
      return loadMcpTokens();
    }).catch(function (err) {
      showBanner('Could not revoke MCP token: ' + err.message, true);
    });
  }
  function copyText(text, message) {
    function done() { showBanner(message, false); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () {
        showBanner('Copy failed. Select the text and copy it manually.', true);
      });
      return;
    }
    showBanner('Copy is not available here. Select the text and copy it manually.', true);
  }
  function renderSignin() {
    var status = $('signin-status');
    if (signinNotice) { status.textContent = signinNotice; }
    else {
      status.textContent = state.authenticated && state.user
        ? 'Signed in as ' + (state.user.name || state.user.email || state.user.id) + ' via ' + (state.user.provider || 'OAuth') + '.'
        : 'Not signed in. Visitors can search the sample corpus without an account.';
    }
    $('signout-btn').hidden = !state.authenticated;
  }
  function startOAuth(provider) {
    var status = $('signin-status');
    signinNotice = 'Starting ' + provider + ' sign-in...';
    status.textContent = signinNotice;
    apiFetch('/auth/' + provider, { redirect: 'manual' }).then(function () {
      window.location.href = API + '/auth/' + provider;
    }).catch(function (err) {
      if (err.status === 501 || err.code === 'auth_not_configured') {
        signinNotice = 'Sign in with ' + provider + ' is not configured yet: OAuth client credentials have not been supplied. Search still works without an account.';
      } else {
        signinNotice = 'Sign-in could not start (' + err.message + '). The API Worker may not be deployed yet.';
      }
      status.textContent = signinNotice;
    });
  }

  /* ---------- guards ---------- */

  function initGuards() {
    ['guard-rerank', 'guard-ai', 'guard-semantic'].forEach(function (id) {
      var el = $(id);
      try {
        var saved = localStorage.getItem('sm-guard-' + id);
        if (saved !== null) el.checked = saved === 'true';
      } catch (e) { /* ignore */ }
      el.addEventListener('change', function () {
        try { localStorage.setItem('sm-guard-' + id, String(el.checked)); } catch (e) { /* ignore */ }
      });
    });
  }

  /* ---------- wiring ---------- */

  function bindEvents() {
    $('search-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      doSearch();
    });
    $('sample-try').addEventListener('click', function () {
      window.location.hash = '#/search';
      $('q').value = 'how does BM25 rank documents';
      doSearch('how does BM25 rank documents');
    });
    $('sample-load').addEventListener('click', function () {
      $('q').value = 'how does BM25 rank documents';
      $('q').focus();
    });
    document.querySelectorAll('#strategy-control .seg-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        document.querySelectorAll('#strategy-control .seg-btn').forEach(function (b) {
          b.classList.remove('active'); b.setAttribute('aria-pressed', 'false');
        });
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');
        state.strategy = btn.getAttribute('data-strategy');
        var notes = {
          keyword: 'Keyword search (BM25 over D1 FTS5).',
          semantic: 'Semantic search (Vectorize, bge-small-en-v1.5, 384-d). Falls back to keyword-only when neurons run out.',
          hybrid: 'Hybrid: RRF fusion (k = 60) of BM25 and Vectorize, 50/50 weights. Reranks the top 20 unless the rerank box is unchecked.',
          adaptive: 'Adaptive routing: questions go hybrid (20% keyword / 80% semantic), short queries stay keyword-only, longer queries go hybrid 50/50.'
        };
        $('strategy-note').textContent = notes[state.strategy] || '';
        var rerankBox = $('opt-rerank');
        if (rerankBox) {
          rerankBox.checked = state.strategy === 'hybrid' || state.strategy === 'adaptive' ? true : state.rerank;
          state.rerank = rerankBox.checked;
        }
      });
    });
    $('opt-rerank').addEventListener('change', function () {
      state.rerank = $('opt-rerank').checked;
    });
    $('compare-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      runCompare();
    });
    $('following-clear').addEventListener('click', function () { followCompare(null); });
    $('theme-toggle').addEventListener('click', function () {
      var cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });
    $('avatar-btn').addEventListener('click', function () {
      window.location.hash = '#/signin';
      routeFromHash();
    });
    $('drawer-close').addEventListener('click', function () { $('drawer').hidden = true; });

    // Keyboard: / focuses search, arrows move, Enter opens, Esc closes drawer.
    document.addEventListener('keydown', function (ev) {
      var tag = (ev.target && ev.target.tagName) || '';
      var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (ev.key === '/' && !typing) { ev.preventDefault(); window.location.hash = '#/search'; routeFromHash(); $('q').focus(); return; }
      if (ev.key === 'Escape') { $('drawer').hidden = true; return; }
      if (typing) return;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        if (!state.results.length) return;
        ev.preventDefault();
        var next = state.selectedIndex + (ev.key === 'ArrowDown' ? 1 : -1);
        selectResult(next);
      } else if (ev.key === 'Enter' && state.selectedIndex >= 0) {
        ev.preventDefault();
        openDrawer(state.selectedIndex);
      }
    });
    window.addEventListener('hashchange', routeFromHash);

    // Wizard type cards
    document.querySelectorAll('.type-card[data-type]').forEach(function (card) {
      card.addEventListener('click', function () {
        document.querySelectorAll('.type-card[data-type]').forEach(function (c) { c.classList.remove('selected'); });
        card.classList.add('selected');
        state.wizard.type = card.getAttribute('data-type');
        var stub = STUB_TYPES[state.wizard.type];
        $('type-note').textContent = stub || (state.wizard.type === 'upload'
          ? 'Upload .txt or .md files. They are parsed and chunked in your browser.'
          : state.wizard.type === 'website'
            ? 'Crawl a website. The Worker fetches its pages and indexes them into your workspace.'
            : 'Paste text and index it as one document.');
        $('upload-config').hidden = state.wizard.type !== 'upload';
        $('paste-config').hidden = state.wizard.type !== 'paste';
        $('crawl-config').hidden = state.wizard.type !== 'website';
        $('stub-config').hidden = !stub;
        if (stub) $('stub-config-text').textContent = stub;
        if (state.wizard.type === 'website') crawlBudgetEstimate();
        wizardSetStep(1);
        $('wizard-next').disabled = !!stub;
      });
    });
    $('wizard-next').addEventListener('click', function () {
      if (state.wizard.step === 2 && state.wizard.type === 'paste') {
        state.wizard.pasteChunks = chunkText($('paste-text').value);
        $('paste-chunks').textContent = fmt(state.wizard.pasteChunks.length) + ' chunks';
      }
      if (state.wizard.step < 4) wizardSetStep(state.wizard.step + 1);
    });
    $('wizard-back').addEventListener('click', function () {
      if (state.wizard.step > 1) wizardSetStep(state.wizard.step - 1);
    });
    $('wizard-index').addEventListener('click', function () {
      if (!state.authenticated) { window.location.hash = '#/signin'; routeFromHash(); return; }
      runIndex();
    });
    $('access-confirm').addEventListener('change', function () {
      if (state.wizard.step === 3) $('wizard-next').disabled = !$('access-confirm').checked;
    });
    $('paste-text').addEventListener('input', function () {
      var n = chunkText($('paste-text').value).length;
      $('paste-chunks').textContent = fmt(n) + ' chunks';
      updateBudgetSide();
      if (state.wizard.step === 2) $('wizard-next').disabled = !wizardHasContent();
    });
    $('crawl-url').addEventListener('input', function () {
      crawlBudgetEstimate();
      if (state.wizard.step === 2) $('wizard-next').disabled = !wizardHasContent();
    });
    $('crawl-max-pages').addEventListener('input', function () {
      crawlBudgetEstimate();
      updateBudgetSide();
    });

    // Drop zone
    var dz = $('dropzone');
    var fi = $('file-input');
    fi.addEventListener('change', function () { handleFiles(fi.files); fi.value = ''; });
    dz.addEventListener('click', function (ev) { if (ev.target === dz) fi.click(); });
    dz.addEventListener('dragover', function (ev) { ev.preventDefault(); dz.classList.add('over'); });
    dz.addEventListener('dragleave', function () { dz.classList.remove('over'); });
    dz.addEventListener('drop', function (ev) {
      ev.preventDefault(); dz.classList.remove('over');
      handleFiles(ev.dataTransfer ? ev.dataTransfer.files : []);
    });
    dz.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); fi.click(); }
    });

    $('jobs-refresh').addEventListener('click', function () { renderJobs(); });
    $('bench-dataset').addEventListener('change', function () { loadBenchmarks(); });
    $('new-collection-btn').addEventListener('click', function () {
      if (!state.authenticated) { window.location.hash = '#/signin'; routeFromHash(); return; }
      var name = window.prompt ? window.prompt('Collection name:') : null;
      if (!name) return;
      apiFetch('/workspaces/' + encodeURIComponent(state.workspaceId) + '/collections', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name })
      }).then(function () { loadCollections(); })
        .catch(function (err) { showBanner('Could not create collection: ' + err.message, true); });
    });
    $('signin-google').addEventListener('click', function () { startOAuth('google'); });
    // GitHub SSO is on hold (decided 2026-11-30). When it is built, add a
    // "Sign in with GitHub" button and wire it here with startOAuth('github'),
    // with the /api/auth/github and /api/auth/github/callback routes.
    $('signout-btn').addEventListener('click', function () {
      state.mcpTokens = [];
      state.mcpTokensWorkspace = null;
      state.mcpCreatedToken = null;
      state.mcpCreatedTokenId = null;
      apiFetch('/auth/signout', { method: 'POST' }).then(function () { return loadAuth(); })
        .catch(function () { return loadAuth(); });
    });
    $('mcp-token-form').addEventListener('submit', createMcpToken);
    $('mcp-token-list').addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-revoke-token]') : null;
      if (btn) revokeMcpToken(btn.getAttribute('data-revoke-token'));
    });
    $('mcp-token-copy').addEventListener('click', function () {
      if (state.mcpCreatedToken) copyText(state.mcpCreatedToken, 'MCP token copied.');
    });
    $('mcp-snippet-copy').addEventListener('click', function () {
      copyText(mcpSnippet(state.mcpCreatedToken), 'MCP config copied.');
    });
  }

  function init() {
    initTheme();
    initGuards();
    bindEvents();
    routeFromHash();
    renderBudgetPill();
    renderScopeChip();
    renderWizardCollections();
    updateBudgetSide();
    loadAuth().then(function () { loadBudgets(); loadCollections(); });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Exposed for the jsdom harness and for debugging in the console.
  window.SearchMesh = {
    state: state,
    chunkText: chunkText,
    splitIntoIngestCalls: splitIntoIngestCalls,
    meterStatus: meterStatus,
    formatReset: formatReset,
    highlightTerms: highlightTerms,
    doSearch: doSearch,
    searchOnce: searchOnce,
    runCompare: runCompare,
    followCompare: followCompare,
    wizardSetStep: wizardSetStep,
    renderMeters: renderMeters,
    renderJobs: renderJobs,
    renderBenchmarks: renderBenchmarks,
    loadBenchmarks: loadBenchmarks,
    renderCrawls: renderCrawls,
    renderMcpSettings: renderMcpSettings,
    loadMcpTokens: loadMcpTokens,
    mcpSnippet: mcpSnippet,
    crawlSeedUrl: crawlSeedUrl,
    crawlBudgetEstimate: crawlBudgetEstimate,
    MAX_CHUNK_CHARS: MAX_CHUNK_CHARS,
    MAX_CHUNKS_PER_REQUEST: MAX_CHUNKS_PER_REQUEST
  };
})();
