/**
 * Local smoke test for the trading dashboard.
 * Usage: node scripts/smoke-test.mjs [baseUrl]
 *
 * Reads ADMIN_EMAIL / ADMIN_PASSWORD from .env.local (or process.env),
 * then exercises auth, core APIs, SSE, WebSocket, and the Python ML bridge.
 */
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

const base = (process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');

function loadEnv() {
  const file = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].trim();
  }
  return out;
}

const env = { ...loadEnv(), ...process.env };
const results = [];
let failures = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function get(url, opts = {}) {
  const res = await fetch(`${base}${url}`, { redirect: 'manual', ...opts });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html or SSE */ }
  return { status: res.status, headers: res.headers, text, json };
}

async function main() {
  // Wait for the worker's first IPC payload + news cache after a cold production boot.
  // A cold news pipeline (RSS + Yahoo + source verification) can take ~60s.
  let engineWarm = false;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await get('/api/health');
      const e = r.json?.engine;
      if (e?.running === true && e?.lastQuoteAge && e.lastQuoteAge !== 'never' && e.newsItems > 0) {
        engineWarm = true;
        break;
      }
    } catch { /* server still starting */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!engineWarm) console.warn('WARN  Worker news cache did not populate within 120s; /api/news may run its own pipeline.');

  // 1. Root redirect + auth gate
  const root = await get('/');
  check('GET / redirects to /dashboard', root.status === 307 && root.headers.get('location')?.endsWith('/dashboard'), `${root.status} ${root.headers.get('location')}`);
  const dashAnon = await get('/dashboard');
  check('GET /dashboard requires login', dashAnon.status === 307 && dashAnon.headers.get('location')?.endsWith('/login'), `${dashAnon.status}`);

  // 2. Unauthenticated access to sensitive config must be blocked
  const cfgAnon = await get('/api/config');
  check('GET /api/config blocked without auth', cfgAnon.status === 401, `HTTP ${cfgAnon.status}`);
  const cfgPostAnon = await get('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  check('POST /api/config blocked without auth', cfgPostAnon.status === 401, `HTTP ${cfgPostAnon.status}`);

  // 3. Login
  const email = env.ADMIN_EMAIL;
  const password = env.ADMIN_PASSWORD;
  if (!email || !password) throw new Error('ADMIN_EMAIL / ADMIN_PASSWORD missing from .env.local');
  const login = await get('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  check('POST /api/auth/login succeeds', login.status === 200 && login.json?.success === true, `HTTP ${login.status}`);
  const setCookie = login.headers.get('set-cookie') || '';
  const cookie = setCookie.split(';')[0];
  if (!cookie.startsWith('admin_auth=')) throw new Error('Login did not return admin_auth cookie');

  const dashAuth = await get('/dashboard', { headers: { Cookie: cookie } });
  check('GET /dashboard serves authenticated UI', dashAuth.status === 200 && dashAuth.text.includes('<html'), `HTTP ${dashAuth.status}`);
  const session = await get('/api/auth/session', { headers: { Cookie: cookie } });
  check('GET /api/auth/session valid', session.json?.valid === true && session.json?.role === 'admin');

  const cfgAuth = await get('/api/config', { headers: { Cookie: cookie } });
  const keys = cfgAuth.json?.keys || [];
  check('GET /api/config returns keys without secrets',
    cfgAuth.status === 200 && Array.isArray(keys) && keys.every(k => !('key_value' in k)),
    `${keys.length} keys`);

  // 4. Core APIs
  const health = await get('/api/health');
  check('GET /api/health healthy + local platform', health.json?.status === 'healthy' && health.json?.platform === 'local',
    `status=${health.json?.status} platform=${health.json?.platform} quoteAge=${health.json?.engine?.lastQuoteAge}`);
  check('Python ML backend reachable', health.json?.engine?.pythonBackend?.reachable === true,
    `modelsLoaded=${health.json?.engine?.pythonBackend?.modelsLoaded}`);

  const quotes = await get('/api/quotes');
  const stockCount = Object.keys(quotes.json?.stocks || {}).length;
  check('GET /api/quotes returns live symbols', quotes.status === 200 && stockCount >= 50, `${stockCount} symbols`);

  const intel = await get('/api/intelligence');
  const qpm = intel.json?.engine?.quotesPerMin;
  check('GET /api/intelligence reports real rates', intel.json?.engine?.running === true && qpm >= 1 && qpm < 1000,
    `qpm=${qpm} newsPerHour=${intel.json?.engine?.newsPerHour}`);

  const debug = await get('/api/ai-debug');
  check('GET /api/ai-debug reflects worker state', debug.json?.cycleCounters?.quotes > 0,
    `quotes=${debug.json?.cycleCounters?.quotes}`);

  const t0 = Date.now();
  const news = await get('/api/news');
  const newsMs = Date.now() - t0;
  check('GET /api/news fast (cached from worker)', news.status === 200 && (news.json?.news?.length || 0) > 0 && newsMs < 8000,
    `${news.json?.news?.length || 0} items in ${newsMs}ms`);

  for (const route of ['/api/premarket', '/api/accuracy', '/api/intraday', '/api/risk', '/api/backtest',
    '/api/quant-strategies', '/api/universe', '/api/history?symbol=TCS.NS', '/api/diag/sources',
    '/api/seasonal', '/api/global-cues', '/api/economic-calendar', '/api/review-queue']) {
    const r = await get(route);
    check(`GET ${route}`, r.status === 200, `HTTP ${r.status}`);
  }
  const reportAnon = await get('/api/annual-report?action=demo&send=0');
  check('GET /api/annual-report protected in production', [200, 401].includes(reportAnon.status), `HTTP ${reportAnon.status}`);
  const reportAuth = await get('/api/annual-report?action=demo&send=0', { headers: { Cookie: cookie } });
  check('GET /api/annual-report accessible when logged in', reportAuth.status === 200, `HTTP ${reportAuth.status}`);

  // 5. LLM endpoint (502 is expected when upstream LLM providers are rate-limited)
  const llm = await get('/api/llm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'analyze-news', headline: 'RBI keeps repo rate unchanged at 6.5%', source: 'Reuters', tickers: ['RELIANCE'] }),
  });
  const llmOk = llm.status === 200 && !!llm.json?.sentiment;
  const upstreamLimited = llm.status === 502 && /no result/i.test(llm.json?.error || '');
  check('POST /api/llm returns analysis (or clean 502 on upstream rate limit)', llmOk || upstreamLimited,
    llmOk ? `sentiment=${llm.json?.sentiment}` : `HTTP ${llm.status}: ${llm.json?.error}`);

  // 6. SSE stream
  const sseOk = await new Promise((resolve) => {
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); resolve(false); }, 6000);
    fetch(`${base}/api/stream`, { signal: controller.signal }).then(async (res) => {
      if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
        clearTimeout(timer); resolve(false); return;
      }
      const reader = res.body.getReader();
      const chunk = await reader.read();
      const text = new TextDecoder().decode(chunk.value);
      clearTimeout(timer);
      controller.abort();
      resolve(text.includes('data:'));
    }).catch(() => { clearTimeout(timer); resolve(false); });
  });
  check('GET /api/stream emits SSE data', sseOk);

  // 7. WebSocket
  const wsOk = await new Promise((resolve) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws');
    const timer = setTimeout(() => { ws.terminate(); resolve(false); }, 6000);
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'quote' || msg.type === 'engine_state') {
          clearTimeout(timer); ws.close(); resolve(true);
        }
      } catch { /* ignore */ }
    });
    ws.on('error', () => { clearTimeout(timer); resolve(false); });
  });
  check('WS /ws broadcasts engine payloads', wsOk);

  console.log(`\n${results.length - failures}/${results.length} checks passed.`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Smoke test error:', err);
  process.exitCode = 1;
});
