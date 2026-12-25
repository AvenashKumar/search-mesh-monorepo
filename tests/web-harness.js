/* SearchMesh phase 1 web harness (node, jsdom, no Playwright).
 * Loads apps/web/public/index.html and app.js with fetch mocked to return
 * canned contract-shaped responses, then asserts the UI behaves.
 * Run: node tests/web-harness.js   (from ~/workspace/search-mesh)
 * Exit code 0 when every check passes.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'apps/web/public/index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'apps/web/public/app.js'), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('PASS  ' + name); }
  else { fail += 1; failures.push(name + (detail ? ' (' + detail + ')' : '')); console.log('FAIL  ' + name + (detail ? ' - ' + detail : '')); }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---- canned API responses (contract-shaped) ----
let degradedSearch = false;
const budgetsBody = {
  budgets: [
    { name: 'neurons', used: 3120, limit: 10000, remaining: 6880, reset_at: '2026-12-01T00:00:00Z' },
    { name: 'd1_reads', used: 120000, limit: 4500000, remaining: 4380000, reset_at: '2026-12-01T00:00:00Z' },
    { name: 'd1_writes', used: 4500, limit: 90000, remaining: 85500, reset_at: '2026-12-01T00:00:00Z' },
    { name: 'worker_requests', used: 8200, limit: 100000, remaining: 91800, reset_at: '2026-12-01T00:00:00Z' }
  ]
};
const searchBody = {
  query: 'cancer treatment',
  mode: 'keyword',
  degraded: false,
  results: [
    { chunk_id: 'c1', document_id: 'd1', collection_id: 'col1', title: 'Adjuvant therapy in breast cancer', snippet: 'Adjuvant cancer treatment improves survival after surgery.', keyword_rank: 1, semantic_rank: null, rrf_score: null, rerank_score: null, bm25: -1.23 },
    { chunk_id: 'c2', document_id: 'd2', collection_id: 'col1', title: 'Radiation dosing guidelines', snippet: 'Cancer treatment dosing depends on staging and patient factors.', keyword_rank: 2, semantic_rank: null, rrf_score: null, rerank_score: null, bm25: -2.01 }
  ],
  total: 2,
  latency_ms: 12,
  explain: { query_type: 'keywords', strategy: 'keyword', keyword_weight: 1, semantic_weight: 0, neurons_used: 0, reranked: false, latency: { keyword_ms: 12, embed_ms: 0, vector_ms: 0, fuse_ms: 0, acl_ms: 0 } },
  budget: { name: 'd1_reads', remaining: 4999000, limit: 5000000, reset_at: '2026-12-01T00:00:00Z' }
};
// Per-strategy canned responses. Semantic ranks a different pair of chunks
// (c3, c4) so the Compare follow test can show "outside top 5".
function searchBodyFor(strategy, rerank) {
  if (strategy === 'semantic') {
    return Object.assign({}, searchBody, {
      mode: 'semantic',
      results: [
        { chunk_id: 'c3', document_id: 'd3', collection_id: 'col1', title: 'Immunotherapy response markers', snippet: 'Cancer treatment response tracks with immune markers.', keyword_rank: null, semantic_rank: 1, rrf_score: null, rerank_score: null, bm25: null },
        { chunk_id: 'c4', document_id: 'd4', collection_id: 'col1', title: 'Supportive care during chemotherapy', snippet: 'Cancer treatment side effects need supportive care.', keyword_rank: null, semantic_rank: 2, rrf_score: null, rerank_score: null, bm25: null }
      ],
      latency_ms: 45,
      explain: { query_type: 'keywords', strategy: 'semantic', keyword_weight: 0, semantic_weight: 1, neurons_used: 1, reranked: false, latency: { keyword_ms: 0, embed_ms: 20, vector_ms: 25, fuse_ms: 0, acl_ms: 0 } }
    });
  }
  if (strategy === 'hybrid') {
    return Object.assign({}, searchBody, {
      mode: 'hybrid',
      results: [
        { chunk_id: 'c1', document_id: 'd1', collection_id: 'col1', title: 'Adjuvant therapy in breast cancer', snippet: 'Adjuvant cancer treatment improves survival after surgery.', keyword_rank: 1, semantic_rank: 2, rrf_score: 0.01639, rerank_score: rerank ? 0.87 : null, bm25: -1.23 },
        { chunk_id: 'c2', document_id: 'd2', collection_id: 'col1', title: 'Radiation dosing guidelines', snippet: 'Cancer treatment dosing depends on staging and patient factors.', keyword_rank: 2, semantic_rank: 1, rrf_score: 0.01639, rerank_score: rerank ? 0.62 : null, bm25: -2.01 }
      ],
      latency_ms: 60,
      explain: { query_type: 'keywords', strategy: 'hybrid', keyword_weight: 0.5, semantic_weight: 0.5, neurons_used: rerank ? 4 : 1, reranked: !!rerank, latency: { keyword_ms: 12, embed_ms: 20, vector_ms: 25, fuse_ms: 3, acl_ms: 0 } }
    });
  }
  if (strategy === 'adaptive') {
    return Object.assign({}, searchBodyFor('hybrid', rerank), {
      explain: { query_type: 'keywords', strategy: 'adaptive', keyword_weight: 0.5, semantic_weight: 0.5, neurons_used: rerank ? 4 : 1, reranked: !!rerank, latency: { keyword_ms: 12, embed_ms: 20, vector_ms: 25, fuse_ms: 3, acl_ms: 0 } }
    });
  }
  return searchBody;
}
let lastSearchUrl = '';
let mcpTokens = [];
function jsonResponse(status, body) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
}
function mockFetch(url, options) {
  const u = String(url);
  const method = (options && options.method) || 'GET';
  if (u.includes('/api/workspaces/ws-test/tokens')) {
    if (method === 'POST') {
      const record = {
        id: 'token-1', workspace_id: 'ws-test', name: 'Claude Desktop',
        token_hint: 'sm_mcp_...wxyz', scope: 'mcp:read',
        expires_at: Date.now() + 90 * 24 * 60 * 60 * 1000,
        revoked_at: null, last_used_at: null, created_at: Date.now()
      };
      mcpTokens = [record];
      return jsonResponse(201, { token: 'sm_mcp_testtokenwxyz', api_token: record });
    }
    if (method === 'DELETE') {
      mcpTokens = mcpTokens.map((t) => Object.assign({}, t, { revoked_at: Date.now() }));
      return jsonResponse(200, { token: mcpTokens[0] });
    }
    return jsonResponse(200, { tokens: mcpTokens });
  }
  if (u.includes('/api/auth/me')) return jsonResponse(200, { authenticated: false });
  if (u.includes('/api/workspaces/sample/budgets')) return jsonResponse(200, budgetsBody);
  if (u.includes('/api/workspaces/sample/collections')) return jsonResponse(200, { collections: [] });
  if (u.includes('/api/workspaces/sample/jobs')) return jsonResponse(200, { jobs: [] });
  if (u.includes('/api/workspaces/sample/crawl')) {
    if (u.includes('/pause')) return jsonResponse(200, { crawl: { id: 'crawl-1', status: 'paused' } });
    if (u.includes('/resume')) return jsonResponse(200, { crawl: { id: 'crawl-2', status: 'running' } });
    // One canned body serves both the list GET (body.crawls) and the
    // start POST (body.crawl): the mock cannot see the method.
    return jsonResponse(200, {
      crawl: { id: 'crawl-1', seed_url: 'https://example.com/docs/', status: 'running' },
      crawls: [
        { id: 'crawl-1', seed_url: 'https://example.com/docs/', status: 'running', max_depth: 2, max_pages: 100, respect_robots: true, re_crawl_cron: null,
          counts: { discovered: 12, fetched: 8, indexed: 7, skipped: 1, failed: 0 } },
        { id: 'crawl-2', seed_url: 'https://example.com/blog/', status: 'paused', max_depth: 1, max_pages: 50, respect_robots: true, re_crawl_cron: '0 2 * * *',
          counts: { discovered: 5, fetched: 5, indexed: 5, skipped: 0, failed: 0 } },
      ],
    });
  }
  if (u.includes('/api/workspaces/sample/search')) {
    lastSearchUrl = u;
    const parsed = new URL(u, 'http://localhost');
    const strategy = parsed.searchParams.get('strategy') || 'keyword';
    const rerank = parsed.searchParams.get('rerank') === 'true';
    if (degradedSearch) {
      return jsonResponse(200, Object.assign({}, searchBody, {
        degraded: true,
        reason: 'Semantic search paused until 7:00 PM ET, showing keyword results only'
      }));
    }
    return jsonResponse(200, searchBodyFor(strategy, rerank));
  }
  if (u.includes('/api/auth/google')) {
    return jsonResponse(501, { error: { code: 'auth_not_configured', message: 'OAuth is not configured yet.' } });
  }
  return jsonResponse(404, { error: { code: 'not_found', message: 'No mock for ' + u } });
}

async function main() {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'dangerously' });
  const { window } = dom;
  window.fetch = mockFetch;
  const script = window.document.createElement('script');
  script.textContent = appJs;
  window.document.body.appendChild(script);
  await sleep(150); // let loadAuth -> loadBudgets / loadCollections settle

  const doc = window.document;
  const SM = window.SearchMesh;
  const $ = (id) => doc.getElementById(id);
  const text = (el) => (el ? el.textContent : '');

  function go(view) {
    window.location.hash = '#/' + view;
    window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  }
  function click(el) { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); }

  // 1. Search box renders
  go('search');
  check('search box renders', !!$('q') && !!$('search-btn'), 'q or Search button missing');
  check('strategy control renders with all four live', (() => {
    const btns = Array.from(doc.querySelectorAll('#strategy-control .seg-btn'));
    const byStrategy = {};
    btns.forEach((b) => { byStrategy[b.getAttribute('data-strategy')] = b; });
    return btns.length === 4
      && !byStrategy.keyword.disabled
      && !byStrategy.semantic.disabled && !byStrategy.hybrid.disabled
      && !byStrategy.adaptive.disabled;
  })(), 'strategy buttons wrong');
  check('rerank checkbox is enabled and checked', !$('opt-rerank').disabled && $('opt-rerank').checked);
  check('scope chip mentions the sample corpus', text($('scope-chip')).includes('Sample corpus'));

  // 2. Budget pill fed by the budgets endpoint
  check('budget pill shows neurons used / limit', text($('budget-pill')).includes('3,120 / 10,000'), text($('budget-pill')));

  // 3. Search renders result cards with badges
  $('q').value = 'cancer treatment';
  await SM.doSearch('cancer treatment');
  await sleep(20);
  const cards = doc.querySelectorAll('#results .result-card');
  check('search renders 2 result cards', cards.length === 2, 'got ' + cards.length);
  check('result card has Keyword #1 badge', cards.length > 0 && text(cards[0]).includes('Keyword #1'));
  check('keyword result says Semantic not ranked', cards.length > 0 && text(cards[0]).includes('Semantic: not ranked'));
  check('keyword result shows RRF as a dash, not invented data', cards.length > 0 && text(cards[0]).includes('RRF score-'));
  check('snippet highlights query term', cards.length > 0 && !!cards[0].querySelector('mark'));
  check('explain panel shows keyword 100% / semantic 0%', text($('ex-kw')).includes('100%') && text($('ex-sem')).includes('0%'));
  check('explain panel shows latency', text($('ex-latency')).includes('12 ms'), text($('ex-latency')));
  check('keyword search sends strategy=keyword', lastSearchUrl.includes('strategy=keyword'), lastSearchUrl);

  // 3b. Semantic strategy sends strategy=semantic and shows real semantic badges
  const semBtn = doc.querySelector('#strategy-control .seg-btn[data-strategy="semantic"]');
  click(semBtn);
  check('semantic button becomes active', semBtn.classList.contains('active') && SM.state.strategy === 'semantic');
  check('strategy note describes semantic search', text($('strategy-note')).includes('Vectorize'));
  await SM.doSearch('cancer treatment');
  await sleep(20);
  const semCards = doc.querySelectorAll('#results .result-card');
  check('semantic search renders 2 result cards', semCards.length === 2, 'got ' + semCards.length);
  check('semantic result has Semantic #1 badge', semCards.length > 0 && text(semCards[0]).includes('Semantic #1'));
  check('semantic result says Keyword not ranked', semCards.length > 0 && text(semCards[0]).includes('Keyword: not ranked'));
  check('semantic search sends strategy=semantic', lastSearchUrl.includes('strategy=semantic'), lastSearchUrl);
  check('explain panel shows keyword 0% / semantic 100% for semantic', text($('ex-kw')).includes('0%') && text($('ex-sem')).includes('100%'));
  check('explain panel shows neurons used by the search', text($('ex-neurons')).trim() === '1', text($('ex-neurons')));

  // 3c. Hybrid strategy shows both ranks, a real RRF score, and a rerank score
  const hybBtn = doc.querySelector('#strategy-control .seg-btn[data-strategy="hybrid"]');
  click(hybBtn);
  check('hybrid button becomes active', hybBtn.classList.contains('active') && SM.state.strategy === 'hybrid');
  check('rerank stays checked for hybrid', $('opt-rerank').checked);
  await SM.doSearch('cancer treatment');
  await sleep(20);
  const hybCards = doc.querySelectorAll('#results .result-card');
  check('hybrid result has Keyword #1 and Semantic #2 badges', hybCards.length > 0 && text(hybCards[0]).includes('Keyword #1') && text(hybCards[0]).includes('Semantic #2'));
  check('hybrid result shows the real RRF score', hybCards.length > 0 && text(hybCards[0]).includes('0.01639'), text(hybCards[0]));
  check('hybrid result shows the real rerank score', hybCards.length > 0 && text(hybCards[0]).includes('Rerank score') && text(hybCards[0]).includes('0.87'), text(hybCards[0]));
  check('hybrid search sends strategy=hybrid and rerank=true', lastSearchUrl.includes('strategy=hybrid') && lastSearchUrl.includes('rerank=true'), lastSearchUrl);
  check('explain panel says the search was reranked', text($('ex-latency')).includes('reranked'), text($('ex-latency')));
  // Unchecking rerank sends rerank=false and drops the rerank score.
  $('opt-rerank').checked = false;
  $('opt-rerank').dispatchEvent(new window.Event('change', { bubbles: true }));
  await SM.doSearch('cancer treatment');
  await sleep(20);
  check('unchecking rerank sends rerank=false', lastSearchUrl.includes('rerank=false'), lastSearchUrl);
  check('no rerank score when rerank is off', !text(doc.querySelector('#results .result-card')).includes('Rerank score'));
  $('opt-rerank').checked = true;
  $('opt-rerank').dispatchEvent(new window.Event('change', { bubbles: true }));

  // 3d. Sample buttons load the query that returns results from the 8-doc corpus
  click($('sample-try'));
  await sleep(20);
  check('sample try loads the BM25 sample query', $('q').value === 'how does BM25 rank documents', $('q').value);
  check('sample try searches and renders results', doc.querySelectorAll('#results .result-card').length === 2);
  check('sample offer says 8 docs, not a 1,000-doc slice', text($('sample-offer')).includes('8 short documents') && !text($('sample-offer')).includes('1,000'));
  check('scope chip says 8 docs', text($('scope-chip')).includes('8 docs'));

  // 4. Keyboard: / focuses search, arrows move, Enter opens drawer
  doc.body.focus();
  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: '/', bubbles: true }));
  check('/ focuses the search box', doc.activeElement === $('q'));
  doc.body.focus();
  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  check('ArrowDown selects the first result', doc.querySelectorAll('#results .result-card.selected').length === 1);
  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  check('Enter opens the detail drawer', !$('drawer').hidden && text($('drawer-title')).includes('Adjuvant therapy'));

  // 5. Degraded banner shows the API reason verbatim
  degradedSearch = true;
  await SM.doSearch('cancer treatment');
  await sleep(20);
  check('degraded banner shows reason verbatim',
    !$('banner').hidden && text($('banner')) === 'Semantic search paused until 7:00 PM ET, showing keyword results only',
    text($('banner')));
  degradedSearch = false;
  $('banner').hidden = true;

  // 6. Theme toggle switches
  const before = doc.documentElement.getAttribute('data-theme');
  click($('theme-toggle'));
  const after = doc.documentElement.getAttribute('data-theme');
  check('theme toggle switches theme', before !== after && (after === 'dark' || after === 'light'), before + ' -> ' + after);
  check('theme toggle persists to localStorage', window.localStorage.getItem('sm-theme') === after);
  click($('theme-toggle'));
  check('theme toggle switches back', doc.documentElement.getAttribute('data-theme') === before);

  // 7. Wizard advances
  go('sources');
  const uploadCard = doc.querySelector('.type-card[data-type="upload"]');
  click(uploadCard);
  check('wizard type card selects Upload files', uploadCard.classList.contains('selected'));
  check('wizard Next enabled after choosing a live type', !$('wizard-next').disabled);
  click($('wizard-next'));
  check('wizard advances to step 2', !$('wizard-step-2').hidden && $('wizard-step-1').hidden);
  check('drop zone is labelled Parsed on your device', text($('dropzone')).includes('Parsed on your device'));
  check('budget side panel renders', text($('budget-vec-text')).includes('13,020'));

  // 7b. Website crawl: the type card is live, the form shows, the budget
  // estimate follows max pages, and starting a crawl posts and reports.
  go('sources');
  const webCard = doc.querySelector('.type-card[data-type="website"]');
  click(webCard);
  check('website type card selects Website', webCard.classList.contains('selected'));
  check('website card has no Phase tag', !webCard.querySelector('.phase-tag'));
  check('website shows the crawl form', !$('crawl-config').hidden && $('upload-config').hidden);
  click($('wizard-next'));
  check('website wizard advances to step 2', !$('wizard-step-2').hidden);
  check('website Next is disabled until a URL is entered', $('wizard-next').disabled);
  $('crawl-url').value = 'not a url';
  $('crawl-url').dispatchEvent(new window.Event('input', { bubbles: true }));
  check('website Next stays disabled for a bad URL', $('wizard-next').disabled);
  $('crawl-url').value = 'https://example.com/docs/';
  $('crawl-url').dispatchEvent(new window.Event('input', { bubbles: true }));
  check('website Next enables with a valid URL', !$('wizard-next').disabled);
  check('crawl budget estimate shows max pages', text($('crawl-budget')).includes('100 pages'), text($('crawl-budget')));
  check('crawl budget estimate shows queue ops', text($('crawl-budget')).includes('queue ops'));
  $('crawl-max-pages').value = '10';
  $('crawl-max-pages').dispatchEvent(new window.Event('input', { bubbles: true }));
  check('crawl budget estimate follows max pages', text($('crawl-budget')).includes('10 pages'), text($('crawl-budget')));
  click($('wizard-next'));
  check('website wizard advances to step 3 with crawl wording', !$('wizard-step-3').hidden && !$('crawl-access-text').hidden && $('access-text').hidden);
  check('website access checkbox mentions fetching pages', text($('access-confirm-label')).includes('fetch public pages'));
  $('access-confirm').checked = true;
  $('access-confirm').dispatchEvent(new window.Event('change', { bubbles: true }));
  click($('wizard-next'));
  check('website wizard advances to step 4 review', !$('wizard-step-4').hidden);
  check('website review shows the seed URL', text($('review-docs')).includes('https://example.com/docs/'));
  check('website review shows the page cap', text($('review-chunks')).includes('10 pages'));
  // The mock signs in as a visitor, so the button asks to sign in. Flip the
  // exposed state to an authenticated user to test the start-crawl path.
  SM.state.authenticated = true;
  SM.wizardSetStep(4);
  check('website index button says Start crawl', text($('wizard-index')) === 'Start crawl', text($('wizard-index')));
  click($('wizard-index'));
  await sleep(30);
  check('starting a crawl reports it started', text($('index-result')).includes('Crawl started'), text($('index-result')));

  // 7c. Crawls list renders counters and pause / resume buttons.
  await SM.renderCrawls();
  await sleep(20);
  const crawlItems = doc.querySelectorAll('#crawls-list li');
  check('crawls list renders 2 crawls', crawlItems.length === 2, 'got ' + crawlItems.length);
  check('crawl shows discovered / fetched / indexed / skipped / failed', crawlItems.length > 0
    && text(crawlItems[0]).includes('Discovered 12')
    && text(crawlItems[0]).includes('Fetched 8')
    && text(crawlItems[0]).includes('Indexed 7')
    && text(crawlItems[0]).includes('Skipped 1')
    && text(crawlItems[0]).includes('Failed 0'), text(crawlItems[0]));
  check('running crawl offers Pause', crawlItems.length > 0 && !!crawlItems[0].querySelector('[data-pause-crawl]'));
  check('paused crawl offers Resume', crawlItems.length > 1 && !!crawlItems[1].querySelector('[data-resume-crawl]'));
  check('paused crawl notes its daily re-crawl', crawlItems.length > 1 && text(crawlItems[1]).includes('re-crawls daily'));

  // 8. Usage meters render from the budgets endpoint
  go('usage');
  SM.renderMeters();
  const meters = doc.querySelectorAll('#meters .meter');
  check('usage page renders 7 meters', meters.length === 7, 'got ' + meters.length);
  const neuronMeter = doc.querySelector('[data-meter="neurons"]');
  check('neurons meter shows used / limit', neuronMeter && text(neuronMeter).includes('3,120 / 10,000'));
  check('neurons meter status is OK', neuronMeter && text(neuronMeter).includes('OK'));
  const vecMeter = doc.querySelector('[data-meter="vector_storage"]');
  check('vector storage meter shows a dash, not invented data', vecMeter && text(vecMeter).includes('- / -'));
  const queueMeter = doc.querySelector('[data-meter="queue_ops"]');
  check('queue meter shows a dash, not invented data', queueMeter && text(queueMeter).includes('- / -'));
  check('meters show reset times in local form', neuronMeter && text(neuronMeter).includes('Resets'));

  // 9. Chunker: real browser-side chunking
  const longText = Array.from({ length: 12 }, (_, i) => 'Paragraph ' + i + ' about cancer treatment and screening. '.repeat(20)).join('\n\n');
  const chunks = SM.chunkText(longText);
  check('chunker splits long text into bounded chunks', chunks.length >= 3 && chunks.every((c) => c.length <= 2000), chunks.length + ' chunks, max ' + Math.max(...chunks.map((c) => c.length)));
  check('chunker returns no chunks for empty text', SM.chunkText('').length === 0);
  check('chunker keeps short text in one chunk', SM.chunkText('Short paragraph.').length === 1);
  const manyDocs = [{ title: 'big', source: 'big.md', chunks: Array.from({ length: 250 }, (_, i) => ({ text: 'chunk ' + i, ord: i })) }];
  const calls = SM.splitIntoIngestCalls(manyDocs);
  check('ingest splitter caps calls at 200 chunks', calls.length === 2 && calls.every((c) => c.reduce((n, d) => n + d.chunks.length, 0) <= 200), calls.length + ' calls');

  // 10. Compare runs all four strategies live and follows a result
  go('compare');
  check('compare view has a query form and four columns', !!$('compare-q') && !!$('compare-run')
    && ['BM25', 'Vector', 'Hybrid', 'Hybrid + rerank'].every((s) => text($('view-compare')).includes(s)));
  check('compare query is prefilled from the last search', $('compare-q').value === 'cancer treatment', $('compare-q').value);
  await SM.runCompare('cancer treatment');
  await sleep(20);
  const compareCols = doc.querySelectorAll('[data-compare-col]');
  check('compare renders four columns', compareCols.length === 4, 'got ' + compareCols.length);
  const bm25Col = doc.querySelector('[data-compare-col="keyword"]');
  const vecCol = doc.querySelector('[data-compare-col="semantic"]');
  const hybCol = doc.querySelector('[data-compare-col="hybrid"]');
  const rerankCol = doc.querySelector('[data-compare-col="hybrid-rerank"]');
  check('BM25 column shows keyword results with latency', bm25Col.querySelectorAll('.compare-result').length === 2 && text(bm25Col).includes('Latency: 12 ms'));
  check('Vector column shows semantic results', vecCol.querySelectorAll('.compare-result').length === 2 && text(vecCol).includes('Semantic #1'));
  check('Hybrid column shows RRF scores', hybCol.querySelectorAll('.compare-result').length === 2 && text(hybCol).includes('0.01639'));
  check('Hybrid + rerank column shows rerank scores', rerankCol.querySelectorAll('.compare-result').length === 2 && text(rerankCol).includes('Rerank 0.87'));
  check('Hybrid column without rerank shows no rerank score', !text(hybCol).includes('Rerank 0.87'));
  check('compare status says all four strategies ran', text($('compare-status')).includes('4 strategies'));
  // Follow: click the first BM25 result (chunk c1, absent from Vector top 5).
  click(bm25Col.querySelector('.compare-result'));
  check('following strip appears after clicking a result', !$('following-strip').hidden);
  check('following strip names the result', text($('following-title')).includes('Adjuvant therapy'));
  check('following strip shows BM25 #1', text($('following-ranks')).includes('BM25 #1'), text($('following-ranks')));
  check('following strip shows Vector outside top 5', text($('following-ranks')).includes('Vector #outside top 5'), text($('following-ranks')));
  check('following strip shows Hybrid #1', text($('following-ranks')).includes('Hybrid #1'), text($('following-ranks')));
  check('followed result is highlighted in every column that has it', doc.querySelectorAll('.compare-result.followed').length === 3, 'got ' + doc.querySelectorAll('.compare-result.followed').length);
  click($('following-clear'));
  check('following clear hides the strip', $('following-strip').hidden && doc.querySelectorAll('.compare-result.followed').length === 0);
  go('benchmarks');
  const benchCells = Array.from(doc.querySelectorAll('#bench-table tbody td'));
  check('benchmarks table is dashes only', benchCells.filter((td) => td.textContent.trim() === '-').length === 20, benchCells.map((td) => td.textContent.trim()).join(','));
  check('benchmark run button is disabled', $('bench-run').disabled);

  // 11. Sign-in shows the honest not-configured state
  go('signin');
  click($('signin-google'));
  await sleep(50);
  check('sign-in shows not-configured honestly', text($('signin-status')).includes('not configured yet'), text($('signin-status')));

  // 12. MCP token card and connect snippet in Settings
  go('settings');
  check('MCP token card renders', !!$('mcp-token-card') && text($('mcp-token-card')).includes('MCP access tokens'));
  check('MCP snippet uses a placeholder before token creation', text($('mcp-connect-snippet')).includes('YOUR_API_TOKEN') && text($('mcp-connect-snippet')).includes('/mcp'));
  check('MCP token creation is disabled while signed out', $('mcp-token-create').disabled);
  SM.state.authenticated = true;
  SM.state.user = { id: 'u-test', name: 'Test User', provider: 'google' };
  SM.state.workspaceId = 'ws-test';
  SM.state.mcpTokensWorkspace = null;
  SM.renderMcpSettings();
  await sleep(30);
  check('MCP token creation enables for a signed-in workspace', !$('mcp-token-create').disabled);
  $('mcp-token-name').value = 'Claude Desktop';
  $('mcp-token-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(50);
  check('created MCP token is shown once in Settings', !$('mcp-token-created').hidden && $('mcp-token-value').value === 'sm_mcp_testtokenwxyz');
  check('MCP snippet includes the newly created token', text($('mcp-connect-snippet')).includes('Authorization: Bearer sm_mcp_testtokenwxyz'));
  check('MCP token list shows only the hint', text($('mcp-token-list')).includes('sm_mcp_...wxyz') && !text($('mcp-token-list')).includes('sm_mcp_testtokenwxyz'));
  window.confirm = () => true;
  click(doc.querySelector('[data-revoke-token="token-1"]'));
  await sleep(50);
  check('revoking an MCP token clears the one-time display', $('mcp-token-created').hidden && text($('mcp-token-list')).includes('Revoked'));

  // 13. No horizontal page scroll at phone width is a CSS property check
  check('CSS sets overflow-x hidden on body', fs.readFileSync(path.join(ROOT, 'apps/web/public/styles.css'), 'utf8').includes('overflow-x: hidden'));

  // 14. Front door: the code is findable, and a shared link previews well
  const GH = 'https://github.com/AvenashKumar/search-mesh-monorepo';
  const headerGh = doc.querySelector('header a[href="' + GH + '"]');
  check('header links to the GitHub repo', !!headerGh && text(headerGh).includes('GitHub'));
  check('header GitHub link is safe in a new tab', !!headerGh && headerGh.getAttribute('target') === '_blank' && (headerGh.getAttribute('rel') || '').includes('noopener'));
  check('footer links to GitHub, benchmarks, and MCP',
    !!doc.querySelector('footer a[href="' + GH + '"]') &&
    !!doc.querySelector('footer a[href="#/benchmarks"]') &&
    !!doc.querySelector('footer a[href*="#phase-6-mcp"]'));
  const pitch = doc.querySelector('#view-search .pitch');
  check('search view says what this is before the search box',
    !!pitch && text(pitch).includes('Open-source') && text(pitch).includes('MCP') &&
    text(pitch).includes('Free plan') && !!pitch.querySelector('a[href="' + GH + '"]'));
  const meta = (sel) => { const el = doc.querySelector(sel); return el ? (el.getAttribute('content') || '') : ''; };
  check('meta description exists and fits a search result',
    meta('meta[name="description"]').length > 80 && meta('meta[name="description"]').length <= 170);
  check('canonical URL is the live site',
    (doc.querySelector('link[rel="canonical"]') || {}).href === 'https://search.avenash-kumar.com/');
  check('Open Graph card is complete',
    ['og:type', 'og:site_name', 'og:title', 'og:description', 'og:url', 'og:image', 'og:image:alt']
      .every((k) => meta('meta[property="' + k + '"]').length > 0));
  check('Open Graph image is an absolute PNG, because X and LinkedIn skip SVG',
    /^https:\/\/search\.avenash-kumar\.com\/.+\.png$/.test(meta('meta[property="og:image"]')));
  check('Twitter card matches the square preview image',
    meta('meta[name="twitter:card"]') === 'summary' &&
    meta('meta[name="twitter:image"]') === meta('meta[property="og:image"]'));
  check('theme colour covers light and dark',
    doc.querySelectorAll('meta[name="theme-color"]').length === 2);
  check('designed social card is ready to rasterize',
    fs.existsSync(path.join(ROOT, 'apps/web/public/og.svg')) &&
    fs.readFileSync(path.join(ROOT, 'apps/web/public/og.svg'), 'utf8').includes('viewBox="0 0 1200 630"'));
  check('no em dash in the page', !html.includes('\u2014'));

  console.log('\n' + pass + ' passed, ' + fail + ' failed.');
  if (failures.length) console.log('Failures:\n- ' + failures.join('\n- '));
  process.exit(fail ? 1 : 0);
}

main().catch((err) => { console.error('HARNESS ERROR', err); process.exit(2); });
