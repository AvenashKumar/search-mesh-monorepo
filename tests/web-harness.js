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
    { chunk_id: 'c1', document_id: 'd1', collection_id: 'col1', title: 'Adjuvant therapy in breast cancer', snippet: 'Adjuvant cancer treatment improves survival after surgery.', keyword_rank: 1, semantic_rank: null, rrf_score: null, bm25: -1.23 },
    { chunk_id: 'c2', document_id: 'd2', collection_id: 'col1', title: 'Radiation dosing guidelines', snippet: 'Cancer treatment dosing depends on staging and patient factors.', keyword_rank: 2, semantic_rank: null, rrf_score: null, bm25: -2.01 }
  ],
  total: 2,
  latency_ms: 12,
  budget: { name: 'd1_reads', remaining: 4999000, limit: 5000000, reset_at: '2026-12-01T00:00:00Z' }
};
function jsonResponse(status, body) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
}
function mockFetch(url) {
  const u = String(url);
  if (u.includes('/api/auth/me')) return jsonResponse(200, { authenticated: false });
  if (u.includes('/api/workspaces/sample/budgets')) return jsonResponse(200, budgetsBody);
  if (u.includes('/api/workspaces/sample/collections')) return jsonResponse(200, { collections: [] });
  if (u.includes('/api/workspaces/sample/jobs')) return jsonResponse(200, { jobs: [] });
  if (u.includes('/api/workspaces/sample/search')) {
    if (degradedSearch) {
      return jsonResponse(200, Object.assign({}, searchBody, {
        degraded: true,
        reason: 'Semantic search paused until 7:00 PM ET, showing keyword results only'
      }));
    }
    return jsonResponse(200, searchBody);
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
  check('strategy control renders with Keyword live only', (() => {
    const btns = Array.from(doc.querySelectorAll('#strategy-control .seg-btn'));
    const byStrategy = {};
    btns.forEach((b) => { byStrategy[b.getAttribute('data-strategy')] = b; });
    return btns.length === 4
      && !byStrategy.keyword.disabled
      && byStrategy.semantic.disabled && byStrategy.hybrid.disabled
      && !byStrategy.adaptive.disabled;
  })(), 'strategy buttons wrong');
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
  check('result card says Semantic not yet available', cards.length > 0 && text(cards[0]).includes('Semantic: not yet available'));
  check('result card says RRF not yet available', cards.length > 0 && text(cards[0]).includes('Not yet available (phase 2)'));
  check('snippet highlights query term', cards.length > 0 && !!cards[0].querySelector('mark'));
  check('explain panel shows keyword 100% / semantic 0%', text($('ex-kw')).includes('100%') && text($('ex-sem')).includes('0%'));
  check('explain panel shows latency', text($('ex-latency')).includes('12 ms'), text($('ex-latency')));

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

  // 10. Compare and Benchmarks are honest stubs
  go('compare');
  check('compare stub names all four columns', ['BM25', 'Vector', 'Hybrid', 'Hybrid + rerank'].every((s) => text($('view-compare')).includes(s)));
  check('compare stub says phase 2', text($('view-compare')).includes('phase 2'));
  go('benchmarks');
  const benchCells = Array.from(doc.querySelectorAll('#bench-table tbody td'));
  check('benchmarks table is dashes only', benchCells.filter((td) => td.textContent.trim() === '-').length === 20, benchCells.map((td) => td.textContent.trim()).join(','));
  check('benchmark run button is disabled', $('bench-run').disabled);

  // 11. Sign-in shows the honest not-configured state
  go('signin');
  click($('signin-google'));
  await sleep(50);
  check('sign-in shows not-configured honestly', text($('signin-status')).includes('not configured yet'), text($('signin-status')));

  // 12. No horizontal page scroll at phone width is a CSS property check
  check('CSS sets overflow-x hidden on body', fs.readFileSync(path.join(ROOT, 'apps/web/public/styles.css'), 'utf8').includes('overflow-x: hidden'));

  console.log('\n' + pass + ' passed, ' + fail + ' failed.');
  if (failures.length) console.log('Failures:\n- ' + failures.join('\n- '));
  process.exit(fail ? 1 : 0);
}

main().catch((err) => { console.error('HARNESS ERROR', err); process.exit(2); });
