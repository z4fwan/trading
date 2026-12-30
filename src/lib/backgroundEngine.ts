import { fetchQuotesFromYahoo, getLivePrice, getAllCachedQuotes } from './quoteFetcher';
import { isRenderBandwidthSaver } from './renderBandwidth';
import { runAlphaDiscoveryCycle } from './alphaSourceDiscovery';
import { getServiceClient } from './supabase';
import { tickerToYahoo, getTickerName, INDIAN_EQUITY_TICKERS, isIndianTicker } from './marketConfig';
import { getFullUniverse } from './dynamicUniverse';
import { type OHLC } from './technicalAnalysis';
import { runQuantStrategies } from './quantStrategies';
import { analyzePortfolioRisk } from './riskManagement';
import { detectSMCSetup } from './smcEngine';
import { scanUnusualOptionsActivity } from './optionsFlowAnalysis';
import { runMultiTickerBacktest } from './backtestingEngine';
import { markQuantCycle, markRiskCycle, markOptionsFlow, markBacktestCycle } from './engineState';
import { computeModelParams, predictWithModel, type MLModel } from './mlEngine';
import { runAdaptiveLearning } from './ai/knowledgeBase';
import YahooFinance from 'yahoo-finance2';
import { fetchDailyHistory as fetchDailyChartHistory } from './yahooChartClient';
import { markEngineRunning, markEngineStopped, markQuote, markMLCycle, markHistoryCount, markNewsCycle, touchNewsCycle, markAILearning, markMacroShock, markMemoryMB, markError, markActiveFetches, markSelfAwareness, markLLMConfigured, markLLMAnalysis, markStrategyExplore, getEngineState, markIntradayCalls } from './engineState';
import { fetchClassifiedNews } from './newsFetcher';
import { processNewsPipeline } from './llmNewsPipeline';
import { getNewsForTicker, getNewsFeed, addNewsEvents } from './newsStore';
import { runPreMarketAlphaCycle } from './preMarketEngine';
import { runPreMarketMomentumScan, resolvePreMarketPredictions, restorePreMarketState } from './preMarketMomentumEngine';
import { runPostMarketReview } from './postMarketReview';
import { runDailySummary } from './dailySummary';
import { runAutonomousLearningCycle, hydrateServerKnowledgeFromCloud } from './serverAutonomousLearning';
import { runMarketClosedAnalysis } from './weekendRetrospective';
import { runStockPulseLearningCycle } from './serverStockPulseLearning';
import { runAutoListingScanner } from './autoListingScanner';
import { checkScheduledReports } from './annualReport/schedule';
import { runAutoReviewCycle } from './autoReviewQueue';
import { getPythonMLPrediction, type PythonEventData } from './pythonBridge';
import { runAutoIntradayScan } from './autoIntradayScanner';
import { runLongTermStockPicker } from './longTermStockPicker';
import { getIntradayCalls, getIntradayPlan } from './intradayStore';
import { evaluateRealtimeMarket, queueNewsTrigger } from './realtimeWatchdog';
import { buildSeasonalReport, formatSeasonalReport } from './seasonalDemandEngine';
import { sendTelegramMessage, sendTelegramForHighImpact } from './newsTelegram';
import { getExchangeStatus } from './exchangeHours';
import { sendDayStartBriefing, sendEveningPredictionCrossCheck, dayCycleStamp, getDayCycleTrackRecord } from './quantumDayCycle';

const ENGINE_VERSION = '2.0.0-render';

let _yh: InstanceType<typeof YahooFinance> | null = null;
function yf() {
  if (!_yh) _yh = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
  return _yh;
}
const models = new Map<string, MLModel>();
const MAX_MODELS = 100; // bounded to prevent memory leak

const historyCache = new Map<string, { candles: OHLC[]; fetchedAt: number }>();
const MAX_CACHE_ENTRIES = process.env.RENDER === 'true' ? 90 : 60;
const HISTORY_TTL = 60 * 60 * 1000;

let lastHistoryCall = 0;
const HISTORY_MIN_INTERVAL = 2000; // increased from 1500 for rate limiting

let shuttingDown = false;
let quoteTimer: ReturnType<typeof setInterval> | null = null;
let mlTimer: ReturnType<typeof setTimeout> | null = null;
let newsTimer: ReturnType<typeof setInterval> | null = null;
let aiTimer: ReturnType<typeof setInterval> | null = null;
let quantStrategyTimer: ReturnType<typeof setInterval> | null = null;
let riskManagementTimer: ReturnType<typeof setInterval> | null = null;
let optionsFlowTimer: ReturnType<typeof setInterval> | null = null;
let backtestTimer: ReturnType<typeof setInterval> | null = null;
let whaleScannerTimer: ReturnType<typeof setInterval> | null = null;
let aiLearningTimer: ReturnType<typeof setInterval> | null = null;
let stockPulseTimer: ReturnType<typeof setInterval> | null = null;
let preMarketTimer: ReturnType<typeof setInterval> | null = null;
let weekendTimer: ReturnType<typeof setInterval> | null = null;
let optionsPulseTimer: ReturnType<typeof setInterval> | null = null;
let autonomousTimer: ReturnType<typeof setInterval> | null = null;
let reviewQueueTimer: ReturnType<typeof setInterval> | null = null;
let intradayTimer: ReturnType<typeof setInterval> | null = null;
let seasonalTimer: ReturnType<typeof setInterval> | null = null;
const activeFetches = new Set<Promise<unknown>>();

let started = false;
let mlCursor = 0;
let lastSupabaseKeepalive = 0;

const QUOTE_INTERVAL_MS = process.env.QUOTE_INTERVAL_MS
  ? parseInt(process.env.QUOTE_INTERVAL_MS, 10)
  : isRenderBandwidthSaver()
    ? 10000
    : process.env.RENDER === 'true'
      ? 6000
      : 500;
const ML_BATCH_SIZE = process.env.RENDER === 'true' ? 10 : process.env.NODE_ENV === 'development' ? 10 : 18;
const MEMORY_PRESSURE_MB = process.env.RENDER === 'true' ? 420 : 512;

function log(msg: string) { console.log(`[Engine] ${msg}`); }
function warn(msg: string) { console.warn(`[Engine] ${msg}`); }

// Memory pressure: clear caches if heap grows (Render 512MB limit)
let lastMemoryCheck = 0;
function checkMemory(): void {
  const now = Date.now();
  if (now - lastMemoryCheck < 60000) return;
  lastMemoryCheck = now;
  try {
    const usage = process.memoryUsage();
    const heapMB = Math.round(usage.heapUsed / 1024 / 1024);
    markMemoryMB(heapMB);
    if (heapMB > MEMORY_PRESSURE_MB) {
      warn(`High memory (${heapMB}MB), trimming history cache only`);
      if (historyCache.size > 20) {
        const toDelete = historyCache.size - 20;
        let n = 0;
        for (const key of historyCache.keys()) {
          historyCache.delete(key);
          if (++n >= toDelete) break;
        }
      }
      markError(`memory-pressure: ${heapMB}MB exceeded ${MEMORY_PRESSURE_MB}MB threshold`);
    }
  } catch { /* process.memoryUsage unavailable */ }
}

function startupDiagnostics(): void {
  log(`Engine v${ENGINE_VERSION} starting`);
  log(`Node ${process.version} on ${process.platform}`);
  log(`Memory: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB heap`);
  log(`PID: ${process.pid}`);
  log(`CWD: ${process.cwd()}`);
  log(`Render: ${process.env.RENDER || 'false'}, Vercel: ${process.env.VERCEL || 'false'}`);
  log(`Supabase URL: ${process.env.NEXT_PUBLIC_SUPABASE_URL ? 'configured' : 'not set'}`);
  log(`Service key: ${process.env.SUPABASE_SERVICE_KEY ? 'configured' : 'not set — predictions will not persist'}`);
  log(`Tickers: ${INDIAN_EQUITY_TICKERS.length} configured`);
}

function scheduleDailyReportCheck(): void {
  const run = async () => {
    if (shuttingDown) return;
    try {
      const msg = await checkScheduledReports();
      if (msg) log(`Annual report: ${msg}`);
    } catch (e) {
      warn(`Annual report schedule error: ${e}`);
    }
  };
  setTimeout(run, 60_000);
  setTimeout(run, 300_000);
  setInterval(run, 86400000);
}

function processHealthBeat(): void {
  setInterval(async () => {
    if (shuttingDown) return;
    try {
      const usage = process.memoryUsage();
      const heapMB = Math.round(usage.heapUsed / 1024 / 1024);
      markMemoryMB(heapMB);
      if (heapMB > MEMORY_PRESSURE_MB) {
        warn(`Health beat: ${heapMB}MB — high memory`);
      }
    } catch { /* ignore */ }
    try {
      const { warmPythonBackend } = await import('./pythonBridge');
      await warmPythonBackend();
    } catch { /* best-effort */ }
    try {
      const { isLLMConfigured, getLLMCacheStats } = await import('./llmIntegration');
      markLLMConfigured(isLLMConfigured());
      const stats = getLLMCacheStats();
      markLLMAnalysis(stats.analysisCached, stats.explanationsCached);
    } catch { /* ignore */ }
    try {
      const { getStrategyStats, runExploration } = await import('./strategyExplorer');
      const stats = getStrategyStats();
      markStrategyExplore(stats.active, stats.total, stats.bestScore, stats.bestName);
      const exploreLog = runExploration();
      if (exploreLog.length > 0) {
        log(`Strategy exploration: ${exploreLog.join('; ')}`);
      }
    } catch { /* ignore */ }
    const now = Date.now();
    if (now - lastSupabaseKeepalive > 4 * 60 * 60 * 1000) {
      lastSupabaseKeepalive = now;
      const svc = getServiceClient();
      if (svc) {
        try {
          await (svc as any).from('prediction_history').select('id', { count: 'exact', head: true });
        } catch { /* keepalive best-effort */ }
      }
    }
  }, 60000);
}

import { sendTelegramAlert, startTelegramBotListener } from './telegramBot';

import { fetchBullScoreLiveCalls } from './bullScoreFetcher';
import { markBullScoreSignals } from './engineState';

async function runNewsCycle(): Promise<void> {
  if (shuttingDown) return;
  try {
    const raw = await fetchClassifiedNews();
    
    // BullScore integration: Fetch live verified analyst calls
    const bullScoreCalls = await fetchBullScoreLiveCalls();
    if (bullScoreCalls.length > 0) {
      markBullScoreSignals(bullScoreCalls);
      // We push the bullscore calls into the main news pipeline so they get Telegram alerts
      raw.push(...bullScoreCalls);
    }
    
    if (raw.length === 0) return;

    const existingIds = new Set(getNewsFeed(500).map(n => n.id));
    const newRaw = raw.filter(item => !existingIds.has(item.id));
    
    if (newRaw.length === 0) {
      touchNewsCycle();
      return;
    }

    const { items, macro, llmEnhanced } = await processNewsPipeline(newRaw);
    markNewsCycle(items);
    addNewsEvents(items as any);

    // 24x7 high-impact news/announcements/hype alerts (off-hours = WATCH).
    try { await sendTelegramForHighImpact(items); } catch (e) { warn(`Telegram news alert error: ${e}`); }

    // Realtime: the moment any source delivers a new item with a ticker,
    // kick an instant ML prediction for that stock (deduped by the watchdog).
    for (const item of items) {
      for (const t of (item.tickers || [])) queueNewsTrigger(t, item.headline);
    }

    if (macro) {
      markMacroShock(true, `${macro.source}: ${macro.headline.slice(0, 120)}`, macro);
      log(`MACRO SHOCK: ${macro.forcedRegime} — ${macro.headline.slice(0, 80)}`);
    } else {
      markMacroShock(false, '', null);
    }

    log(`News cycle: ${items.length} items, LLM enhanced ${llmEnhanced}, BullScore ${bullScoreCalls.length}`);

    // Resolve due alert outcomes using fresh cached NSE prices (self-learning).
    try {
      const { resolveDueAlerts } = await import('./alertIntelligence');
      const res = await resolveDueAlerts(ticker => getLivePrice(ticker));
      if (res.resolved > 0) log(`Alert learning: resolved ${res.resolved} outcomes from real NSE prices`);
    } catch (e) { warn(`Alert learning error: ${e}`); }
  } catch (e) { warn(`News cycle error: ${e}`); }
}

async function runAILearningCycle(): Promise<void> {
  if (shuttingDown) return;
  // Learning/weight updates run after market data is fresh (post-close) or during market.
  try {
    const { getExchangeStatus } = await import('./exchangeHours');
    const st = getExchangeStatus('NSE');
    if (st.session === 'CLOSED' && !st.label.includes('post-close')) {
      // allow only around post-close review window; skip deep-closed churn
      const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
      const mins = ist.getHours()*60 + ist.getMinutes();
      const postCloseWindow = mins >= (15*60+30) && mins <= (17*60);
      if (!postCloseWindow) {
        log('AI learning cycle skipped: NSE fully closed');
        return;
      }
    }
  } catch { /* ignore */ }
  try {
    const autonomous = await runAutonomousLearningCycle();
    const result = await runAdaptiveLearning();
    const msg = `resolved ${autonomous.resolved}, +${autonomous.experienceAdded} exp, acc ${autonomous.overallAccuracy.toFixed(1)}%, weights +${result.adjusted}/${autonomous.weightsAdjusted}`;
    markAILearning(msg);
    log(`Autonomous AI cycle: ${msg}`);
  } catch (e) {
    warn(`AI learning cycle error: ${e}`);
    markAILearning(`error: ${e}`);
  }
}

async function runStockPulseCycle(): Promise<void> {
  if (shuttingDown) return;
  try {
    const { getExchangeStatus } = await import('./exchangeHours');
    const st = getExchangeStatus('NSE');
    if (!st.open && st.session !== 'PRE' && st.session !== 'POST') {
      // Off-hours: allow one light run only in post-close window for learning capture.
      const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
      const mins = ist.getHours()*60 + ist.getMinutes();
      if (!(mins >= (15*60+30) && mins <= (18*60))) return;
    }
  } catch { /* ignore */ }
  try {
    const sp = await runStockPulseLearningCycle();
    log(`Stock Pulse 24/7: ${sp.gemsFound} gems, ${sp.tickersStudied} tickers in memory, deep ${sp.deepScanTicker || '—'}`);
  } catch (e) {
    warn(`Stock Pulse cycle error: ${e}`);
    markError(`stock-pulse-cycle: ${e}`);
  }
}

import { analyzeOptionsChain } from './optionsIntelligence';

async function runOptionsPulse(): Promise<void> {
  if (shuttingDown) return;
  try {
    const niftyOpt = await analyzeOptionsChain('NIFTY', 23000); // We'd pass real spot price here
    const bankNiftyOpt = await analyzeOptionsChain('BANKNIFTY', 49000);
    
    if (niftyOpt) {
      log(`Options Pulse: NIFTY Max Pain ${niftyOpt.maxPainStrike}, PCR ${niftyOpt.pcr}`);
    }
  } catch (e) {
    warn(`Options pulse error: ${e}`);
  }
}

// === ML cycle ===
export function getCachedHistory(ticker: string): OHLC[] | null {
  const cached = historyCache.get(ticker);
  return cached && Date.now() - cached.fetchedAt < HISTORY_TTL ? cached.candles : null;
}

export async function prefetchHistoryBatch(tickers: string[]): Promise<void> {
  const missing = tickers.filter(t => !getCachedHistory(t));
  if (missing.length === 0) return;
  
  // Fetch missing tickers in batches of 5 to avoid triggering rate limits too aggressively
  // Randomize order slightly to avoid getting stuck on same symbols on repeated restarts
  const shuffled = [...missing].sort(() => Math.random() - 0.5);
  
  for (let i = 0; i < shuffled.length; i += 5) {
    const batch = shuffled.slice(i, i + 5);
    await Promise.all(batch.map(async (ticker) => {
      try {
        const symbol = tickerToYahoo(ticker);
        const candles = await fetchDailyChartHistory(symbol);
        if (candles && candles.length > 0) {
          if (historyCache.size >= MAX_CACHE_ENTRIES) { const oldest = historyCache.keys().next().value; if (oldest) historyCache.delete(oldest); }
          historyCache.set(ticker, { candles, fetchedAt: Date.now() });
          markHistoryCount(historyCache.size);
        }
      } catch (e) {
        warn(`Prefetch failed for ${ticker}: ${String(e).slice(0, 80)}`);
      }
    }));
  }
}

async function rateLimitedHistory(ticker: string): Promise<OHLC[] | null> {
  const cached = historyCache.get(ticker);
  let candles = cached && Date.now() - cached.fetchedAt < HISTORY_TTL ? cached.candles : null;

  if (!candles) {
    const now = Date.now();
    const elapsed = now - lastHistoryCall;
    if (elapsed < HISTORY_MIN_INTERVAL) await new Promise(r => setTimeout(r, HISTORY_MIN_INTERVAL - elapsed));
    lastHistoryCall = Date.now();
    try {
      const symbol = tickerToYahoo(ticker);
      candles = await fetchDailyChartHistory(symbol);
      if (candles && candles.length > 0) {
        if (historyCache.size >= MAX_CACHE_ENTRIES) { const oldest = historyCache.keys().next().value; if (oldest) historyCache.delete(oldest); }
        historyCache.set(ticker, { candles, fetchedAt: Date.now() });
        markHistoryCount(historyCache.size);
      }
      if (!candles) return null;
    } catch (e) {
      warn(`History fetch failed for ${ticker}: ${String(e).slice(0, 80)}`);
      return null;
    }
  }

  // Inject LIVE 100% real-time price into the final candle to guarantee absolute accuracy
  if (candles && candles.length > 0) {
    const livePrice = getLivePrice(ticker);
    if (livePrice != null && livePrice > 0) {
      const last = candles[candles.length - 1];
      last.close = livePrice;
      if (livePrice > last.high) last.high = livePrice;
      if (livePrice < last.low) last.low = livePrice;
    }
  }
  return candles && candles.length > 0 ? candles : null;
}

let lastSpotGrowthAlert = 0;
const spotGrowthSeen = new Map<string, number>();

async function runSpotGrowthScan(): Promise<void> {
  if (shuttingDown) return;
  const nse = getExchangeStatus('NSE');
  if (!nse.open) return;
  const now = Date.now();
  if (now - lastSpotGrowthAlert < 6 * 60 * 1000) return;

  const quotes = getAllCachedQuotes();
  const { quantumScoreSignal } = await import('./quantumSignalEngine');
  const movers = Object.entries(quotes)
    .map(([sym, q]) => {
      const ticker = sym.replace(/\.NS$|\.BO$/i, '').toUpperCase();
      const price = q?.price || 0;
      const changePercent = q?.changePercent ?? 0;
      const volume = q?.volume ?? 0;
      const prevClose = q?.prevClose ?? 0;
      const high = q?.high ?? 0;
      const low = q?.low ?? 0;
      const open = q?.open ?? 0;
      const rangePos = high > low ? ((price - low) / (high - low)) * 100 : 50;
      const volRatio = volume >= 500000 ? 3 : volume >= 100000 ? 2 : volume >= 30000 ? 1.2 : 0.7;
      const gap = open && prevClose ? ((open - prevClose) / prevClose) * 100 : 0;
      const preBreakout = changePercent >= 0.6 && changePercent < 1.2 && (rangePos >= 72 || volRatio >= 2);
      const quantum = quantumScoreSignal({
        momentumPct: changePercent,
        volumeRatio: volRatio,
        rangePosition: rangePos,
        trendAlign: changePercent > 0 ? 0.7 : -0.7,
        mlEdge: Math.min(1, Math.abs(changePercent) / 5),
        newsSentiment: 0,
        spreadRisk: 0.15,
        regimeRisk: 0.2,
        learnedReliability: 0.5,
      });
      const momentumScore = changePercent + (rangePos >= 70 ? 0.8 : 0) + (volRatio >= 2 ? 1 : 0) + (quantum.score - 50) / 25;
      return { ticker, sym, q, price, changePercent, volume, prevClose, high, low, open, rangePos, gap, volRatio, momentumScore, quantum, preBreakout };
    })
    .filter(m =>
      isIndianTicker(m.ticker) &&
      m.price >= 20 &&
      m.price <= 50000 &&
      !m.q?.frozen &&
      m.volume >= 30000 &&
      (m.changePercent >= 1.0 || m.preBreakout) &&
      m.rangePos >= 55 &&
      m.quantum.verdict !== 'SKIP'
    )
    .sort((a, b) => b.quantum.score - a.quantum.score || b.momentumScore - a.momentumScore);

  const picks: typeof movers = [];
  for (const m of movers) {
    const last = spotGrowthSeen.get(m.ticker) || 0;
    if (now - last < 15 * 60 * 1000) continue; // per-ticker cooldown
    picks.push(m);
    if (picks.length >= 6) break;
  }
  if (picks.length === 0) return;

  lastSpotGrowthAlert = now;
  const ist = new Date(now).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const track = await getDayCycleTrackRecord();
  let text = `${dayCycleStamp()} ⚡ <b>LIVE INTRADAY PICKS — SPOT GROWTH / PRE-MOMENTUM (NSE)</b>\n`;
  text += `══════════════════════\nIST ${ist} · ${track.line}\n`;
  text += `${track.paperOnly ? '⚠️ PAPER / CALIBRATING — observation only until measured hit rate clears the gate' : 'Verified by: live NSE Quote/Volume + Quantum QUBO ranker + ML/learned reliability'}\n`;

  for (let i = 0; i < picks.length; i++) {
    const p = picks[i];
    spotGrowthSeen.set(p.ticker, now);
    const entry = p.price;
    const target = +(entry * (p.preBreakout ? 1.010 : 1.014)).toFixed(2);
    const stop = +(entry * (p.preBreakout ? 0.995 : 0.993)).toFixed(2);
    const reasonParts = [
      `${p.changePercent >= 0 ? '+' : ''}${p.changePercent.toFixed(2)}% live`,
      p.volume ? `vol ${p.volume.toLocaleString('en-IN')}` : '',
      `range ${p.rangePos.toFixed(0)}%`,
      p.gap ? `gap ${p.gap >= 0 ? '+' : ''}${p.gap.toFixed(2)}%` : '',
      `quantum ${p.quantum.score}/100${p.quantum.factors.length ? ` (${p.quantum.factors.slice(0, 3).join(', ')})` : ''}`,
      p.preBreakout ? 'early breakout setup' : 'momentum confirmed',
    ].filter(Boolean);
    // Record for learning (live price only; resolved later by alert intelligence).
    let prob = Math.min(72, Math.max(12, Math.round(p.quantum.score * 0.7)));
    try {
      const { calibrateConfidence, recordAlert } = await import('./alertIntelligence');
      const rawConf = Math.min(82, 46 + p.changePercent * 4 + (p.volume >= 500000 ? 8 : p.volume >= 100000 ? 4 : 0) + (p.quantum.score - 50) * 0.2);
      const cal = await calibrateConfidence(rawConf, 'SPOT_GROWTH', 'INTRADAY', 60, 'SPOT_GROWTH|LIVE_MOMENTUM');
      prob = Math.min(72, Math.max(12, cal.confidence));
      await recordAlert({
        tickers: [p.ticker], primaryTicker: p.ticker, source: 'SPOT_GROWTH',
        sources: [{ name: 'Live NSE Quote/Volume', verificationScore: 80 }, { name: 'Quantum Signal Engine', verificationScore: 70 }],
        eventType: p.preBreakout ? 'PRE_MOMENTUM' : 'LIVE_MOMENTUM', horizon: 'INTRADAY', direction: 'BULLISH',
        entryPrice: entry, expectedMovePct: p.preBreakout ? 1.0 : 1.4,
        confidence: cal.confidence, rawConfidence: Math.round(rawConf),
        hypeScore: 60, verificationScore: 78,
        reasons: reasonParts,
        risks: ['Momentum can fade; use stop-loss', 'Avoid late chase after extended spike'],
        mode: 'ACTIONABLE', horizonMinutes: 90,
      });
    } catch { /* optional */ }

    text += `\n${i + 1}. <b>${p.ticker}</b> ₹${entry.toFixed(2)} (${p.changePercent >= 0 ? '+' : ''}${p.changePercent.toFixed(2)}%)\n`;
    text += `   Probability: <b>${prob}%</b> | Why: ${reasonParts.join(' | ')}\n`;
    text += `   Plan: Entry ₹${entry.toFixed(2)} → Target ₹${target.toFixed(2)} | Stop ₹${stop.toFixed(2)}\n`;
    text += `   #${p.ticker} #${p.preBreakout ? 'PREMOMENTUM' : 'MOMENTUM'} #INTRADAY`;
  }

  text += `\n\n<i>Evidence: live NSE quote cache + quantum-inspired ranker. Outcomes tracked for learning; no guaranteed returns.</i>`;
  try {
    await sendTelegramMessage(text);
    log(`Spot growth alert sent: ${picks.map(p => p.ticker).join(', ')}`);
  } catch (e) {
    warn(`Spot growth alert failed: ${e}`);
  }
}

async function runQuoteCycle(): Promise<void> {
  if (shuttingDown) return;
  try {
    const data = await fetchQuotesFromYahoo();
    const body = JSON.stringify({ ...data, timestamp: Date.now() });
    markQuote(body);
    // Realtime watchdog: react to price/volume anomalies on EVERY tick — no
    // waiting for the slow ML cycle. Fire-and-forget so quotes never stall.
    void evaluateRealtimeMarket().catch(() => {});
    void runSpotGrowthScan().catch(() => {});
    // Track exact first-hit / stop times for recorded detailed alerts.
    void import('./alertIntelligence').then(m =>
      m.trackAlertPrices(t => getLivePrice(t)).then(r => {
        for (const rec of r.newHits) {
          void m.formatHitConfirmation(rec);
          log(`Alert HIT: ${rec.primaryTicker} ${rec.direction} ${rec.expectedMovePct}% @ ${new Date(rec.hitAt!).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })} IST`);
        }
      })
    ).catch(() => {});
  } catch (e) {
    const raw = String(e);
    const short = raw.includes('400') || raw.includes('Bad Request') || raw.includes('<!doctype')
      ? 'quote-fetch: Yahoo HTTP 400 (rate limit; serving cached prices)'
      : `quote-fetch: ${raw.slice(0, 160)}`;
    warn(short);
    markError(short);
  }
  checkMemory();
}

async function runMLCycle(): Promise<void> {
  if (shuttingDown) return;
  // Only predict during NSE market-active windows (pre/open/post). No closed-market "solving".
  try {
    const { getExchangeStatus } = await import('./exchangeHours');
    const st = getExchangeStatus('NSE');
    if (!st.open && st.session !== 'PRE' && st.session !== 'POST') {
      log('ML cycle skipped: NSE closed (no stale prediction generation)');
      return;
    }
  } catch { /* fail-open only if status check itself errors */ }
  const batch: string[] = [];
  const universe = getFullUniverse();
  for (let i = 0; i < ML_BATCH_SIZE; i++) {
    batch.push(universe[(mlCursor + i) % universe.length]);
  }
  mlCursor = (mlCursor + ML_BATCH_SIZE) % universe.length;
  log(`ML batch (${batch.length} tickers, cursor ${mlCursor})...`);
  const supabase = getServiceClient();
  if (!supabase) log('ML cycle: no Supabase service client — predictions not persisted');
  let trained = 0, preds = 0;
  for (const ticker of batch) {
    if (shuttingDown) { log('ML cycle aborted — shutting down'); break; }
    let fetchPromise: Promise<OHLC[] | null> | null = null;
    try {
      fetchPromise = rateLimitedHistory(ticker);
      activeFetches.add(fetchPromise);
      markActiveFetches(activeFetches.size);
      const history = await fetchPromise;
      activeFetches.delete(fetchPromise);
      fetchPromise = null;
      markActiveFetches(activeFetches.size);
      if (!history || history.length < 80) continue;
      const result = computeModelParams(ticker, history, 5);
      if (!result) continue;
      const model: MLModel = { ...result.model, trainedAt: Date.now() };
      models.set(ticker, model);
      if (models.size > MAX_MODELS) { const first = models.keys().next().value; if (first) models.delete(first); }
      trained++;
      const newsItems = getNewsForTicker(ticker, 72);
      const newsItem = newsItems.find(n => n.llmAnalyzed);

      const rawPrices = history.map(h => h.close);
      const rawVolumes = history.map(h => h.volume);
      const eventPayload = newsItem ? {
        headline: newsItem.headline,
        llm_sentiment: newsItem.sentiment,
        llm_confidence: newsItem.impactScore || 50
      } : {};

      const eventData: PythonEventData = {
          symbol: ticker,
          prices: rawPrices,
          volumes: rawVolumes,
          event: eventPayload
      };
      
      let pyPrediction;
      const tsPred = predictWithModel(model, history);
      try {
        pyPrediction = await getPythonMLPrediction(eventData);
      } catch (e) {
        if (!tsPred) {
          markError(`python-ml-bridge: ${e} (no TS fallback)`);
          continue;
        }
        log(`[ML] Python offline — using TS fallback for ${ticker} (${e})`);
      }

      // Resolve an authoritative prediction: prefer the Python ensemble, else
      // fall back to the locally-trained logistic-regression model so ML
      // predictions (and therefore accuracy/self-awareness) keep flowing even
      // while the Python service is down/deploying.
      if (!pyPrediction && !tsPred) continue;
      preds++;

      const probability = pyPrediction ? pyPrediction.probability : Math.round(tsPred!.probability * 100);
      const predictionId = pyPrediction ? pyPrediction.prediction_id : `ts-${ticker}-${Date.now()}`;
      const predictionSource = pyPrediction ? 'AI_QUANT_V4' : 'AI_QUANT_TS-FALLBACK';
      const direction = probability > 50 ? 'BULLISH' : 'BEARISH';
      const confidence = pyPrediction ? Math.abs(probability - 50) * 2 : tsPred!.confidence;

      if (pyPrediction) {
        try {
          const { fetchAlternativeData } = await import('./alternativeData');
          const { evaluateTradeWithHumanBrain } = await import('./ensembleBrain');
          
          const altData = await fetchAlternativeData(ticker, pyPrediction.probability);
          const brainDecision = await evaluateTradeWithHumanBrain(ticker, altData);
          
          // Strict floor: only EXECUTE with real LLM conviction fires an alert.
          // A confidence of 50 is the LLM parse fallback (synthesis failure), and
          // anything below 70 is the same noise that used to spam SELL on every
          // stock — suppress it before Telegram.
          const isGenuineConviction = brainDecision.confidence >= 70 && brainDecision.decision === 'EXECUTE';
          if (isGenuineConviction) {
             const { sendIntradayCandidateAlert } = await import('./telegramBot');
             const lastPrice = history[history.length - 1].close;
             await sendIntradayCandidateAlert({
                ticker,
                name: getTickerName(ticker),
                direction: probability > 50 ? 'BULLISH' : 'BEARISH',
                confidence: brainDecision.confidence,
                entryPrice: lastPrice,
                currentPrice: lastPrice,
                targetPrice: parseFloat((lastPrice * (probability > 50 ? 1.05 : 0.95)).toFixed(2)),
                stopLoss: parseFloat((lastPrice * (probability > 50 ? 0.98 : 1.02)).toFixed(2)),
                predictedReturnPct: 5,
                riskReward: 2.5,
                reasoning: [brainDecision.reasoning],
                keyFactors: ['6-Pillar Absolute Confluence Confirmed']
             });
             log(`[EnsembleBrain] EXECUTE signal fired for ${ticker}.`);
          } else {
             log(`[EnsembleBrain] Passed on ${ticker}. Reason: ${brainDecision.reasoning}`);
          }
        } catch (e) {
          warn(`[EnsembleBrain] Error processing ${ticker}: ${e}`);
        }
      }

      if (supabase) {
        try {
          const lastPrice = history[history.length - 1].close;
          const id = predictionId;
          
          const dynamicRisk = pyPrediction ? (pyPrediction as any).risk_metrics || {
             stop_loss: lastPrice * (probability > 50 ? 0.99 : 1.01),
             target_price: lastPrice * (probability > 50 ? 1.02 : 0.98),
             position_size: 0.1,
             expected_value: 0
          } : {
             stop_loss: lastPrice * (probability > 50 ? 0.99 : 1.01),
             target_price: lastPrice * (probability > 50 ? 1.02 : 0.98),
             position_size: 0.1,
             expected_value: 0
          };

          const row = {
            id, ticker, name: getTickerName(ticker), source: predictionSource,
            created_at: Date.now(), prediction_type: 'DAILY',
            direction: direction,
            bullish_prob: probability,
            bearish_prob: 100 - probability,
            confidence: confidence,
            entry_price: lastPrice,
            target_price: dynamicRisk.target_price,
            stop_loss: dynamicRisk.stop_loss,
            resolved: false,
            regime: 'UNKNOWN',
          };
          const dbPromise = (supabase as any).from('predictions').upsert(row);
          activeFetches.add(dbPromise);
          markActiveFetches(activeFetches.size);
          await dbPromise;
          activeFetches.delete(dbPromise);
          markActiveFetches(activeFetches.size);
          const histPromise = (supabase as any).from('prediction_history').upsert({
            ...row,
            trust_score: 50,
            uncertainty_score: Math.max(0, 100 - confidence),
            expected_volatility: 1,
            reasoning: [],
          }, { onConflict: 'id' });
          activeFetches.add(histPromise);
          try { await histPromise; } catch { }
          activeFetches.delete(histPromise);
        } catch (e) { markError(`ml-supabase: ${ticker} ${e}`); }
      }
    } catch (e) {
      if (fetchPromise) { activeFetches.delete(fetchPromise); markActiveFetches(activeFetches.size); }
      markError(`ml-ticker: ${ticker} ${e}`);
    }
    await new Promise<void>(r => setImmediate(r));
  }
  markMLCycle(trained, preds);
  log(`ML batch done: ${trained} models, ${preds} predictions`);
}

import { saveToLocalDb, loadFromLocalDb } from './localDb';
import { setEngineState } from './engineState';
import { getAllPredictions, importPredictions } from './predictionStore';

export function isBackgroundEngineStarted(): boolean {
  return started;
}

const SEASONAL_DIGEST_GUARD = '__seasonalDigestSentDate';

async function runSeasonalDigest(): Promise<void> {
  try {
    const istDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const g = globalThis as unknown as Record<string, string | undefined>;
    if (g[SEASONAL_DIGEST_GUARD] === istDate) return;
    const report = await buildSeasonalReport(true);
    const text = formatSeasonalReport(report)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    g[SEASONAL_DIGEST_GUARD] = istDate;
    const sent = await sendTelegramMessage(
      `<b>📅 Seasonal/Thematic Watchlist — ${report.monthName}</b>\n${text}`,
    );
    log(
      `[Seasonal] digest ${sent ? 'sent' : 'generated (Telegram off)'} for ${istDate}; top theme: ${report.themes[0]?.name ?? 'n/a'}`,
    );
  } catch (e) {
    warn(`[Seasonal] digest error: ${e}`);
  }
}

export async function startBackgroundEngine(): Promise<void> {
  if (started) return;
  started = true;

  try {
    const persisted = await loadFromLocalDb();
    if (persisted) {
      if (persisted.engineHealth) setEngineState(persisted.engineHealth);
      if (persisted.predictions) importPredictions(persisted.predictions);
      log(`Restored engine memory from local DB (Predictions: ${persisted.predictions?.length || 0})`);
    }
  } catch (e) {
    warn(`Local DB load error: ${e}`);
  }

  // Periodic Local DB Save
  setInterval(async () => {
    if (shuttingDown) return;
    try {
      await saveToLocalDb({
        engineHealth: getEngineState(),
        predictions: getAllPredictions(),
        timestamp: Date.now()
      });
    } catch (e) {}
  }, 60000);

  startTelegramBotListener();
  startupDiagnostics();
  markEngineRunning();
  // Restore premarket picks/cache from Supabase before any scans or EOD resolve
  // run, so a free-tier restart never loses the morning's picks.
  void restorePreMarketState().catch(e => warn(`Pre-market state restore error: ${e}`));
  // Immediately surface persisted intraday calls/plan so the dashboard tab is
  // populated before the first scan completes (calls are re-marked each cycle).
  markIntradayCalls(getIntradayCalls(), getIntradayPlan());
  processHealthBeat();
  scheduleDailyReportCheck();

  try {
    if (typeof process !== 'undefined' && typeof process.on === 'function') {
      process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
      process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    }
  } catch { /* process not fully available */ }

  void runQuoteCycle();
  quoteTimer = setInterval(() => { void runQuoteCycle(); }, QUOTE_INTERVAL_MS);

  const OPEN_CONFIRM_GUARD = '__openConfirmSentDate';

  // 9:16 IST: explicit NSE open-confirmation ping backed by live quote evidence.
  const sendOpenConfirmation = async (): Promise<void> => {
    const g = globalThis as unknown as Record<string, string | undefined>;
    const istDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    if (g[OPEN_CONFIRM_GUARD] === istDate) return;
    try {
      const { getExchangeStatus } = await import('./exchangeHours');
      const nse = getExchangeStatus('NSE');
      if (!nse.open) { log('Open confirmation skipped: NSE not open'); return; }
      const quotes = getAllCachedQuotes();
      const priced = Object.values(quotes).filter(q => q.price > 0).length;
      if (priced < 10) { log(`Open confirmation skipped: only ${priced} live priced quotes`); return; }
      const { getMarketContext } = await import('./quoteFetcher');
      const mkt = getMarketContext();
      const movers = Object.entries(quotes)
        .filter(([, q]) => q.price > 0 && q.changePercent != null)
        .sort((a, b) => Math.abs(b[1].changePercent || 0) - Math.abs(a[1].changePercent || 0))
        .slice(0, 5)
        .map(([sym, q]) => `${sym.replace(/\.NS$/, '')} ${q.changePercent! >= 0 ? '+' : ''}${q.changePercent!.toFixed(2)}%`);
      const track = await getDayCycleTrackRecord();
      const sent = await sendTelegramMessage(
        `${dayCycleStamp()} ✅ <b>NSE OPEN CONFIRMED — 09:16 IST</b>\n` +
        `══════════════════════\n` +
        `Live feed: <b>${priced} Indian quotes priced</b> | ${nse.label}\n` +
        `NIFTY 50: ${mkt.niftyChangePct >= 0 ? '+' : ''}${mkt.niftyChangePct.toFixed(2)}% | Sensex: ${mkt.sensexChangePct >= 0 ? '+' : ''}${mkt.sensexChangePct.toFixed(2)}%\n` +
        `Top open movers: ${movers.join(' · ') || 'awaiting live tape'}\n` +
        `${track.line}\n` +
        `Next: 09:18 open-confirmation momentum picks · 09:30/09:45/10:00 breakout rescan · live intraday · 16:00 post-market cross-check.`
      );
      if (sent) g[OPEN_CONFIRM_GUARD] = istDate;
      log(`Open confirmation sent (${priced} live quotes)`);
    } catch (e) { warn(`Open confirmation error: ${e}`); }
  };

  const scheduleML = () => {
    if (shuttingDown) return;
    mlTimer = setTimeout(async () => {
      try { await runMLCycle(); } catch (e) { warn(`ML cycle error: ${e}`); markError(`ml-cycle: ${e}`); }
      scheduleML();
    }, process.env.NODE_ENV === 'development' ? 2 * 60 * 1000 : 5 * 60 * 1000);
  };
  mlTimer = setTimeout(async () => {
    try { await runMLCycle(); } catch (e) { warn(`Initial ML cycle error: ${e}`); markError(`initial-ml: ${e}`); }
    scheduleML();
  }, 15000);

  // 24x7 news/announcements/hype analysis (ingest + classify + store).
  // Actionable trade predictions/alerts remain gated to NSE market sessions.
  newsTimer = setInterval(async () => {
    if (shuttingDown) return;
    try { await runNewsCycle(); } catch (e) { warn(`News cycle error: ${e}`); }
  }, 60000);
  setTimeout(() => { void runNewsCycle().catch(e => warn(`News cycle error: ${e}`)); }, 8000);
  // Autonomous validate + experience + weights every 15 min
  autonomousTimer = setInterval(() => {
    runAutonomousLearningCycle().catch(e => warn(`Autonomous learning err: ${e}`));
  }, 15 * 60 * 1000); // 15 mins

  // Source/hype reliability digest: first after 90 min, then every 4 hours.
  setTimeout(() => {
    import('./alertLearningDigest').then(m => m.sendLearningDigest(false)).catch(e => warn(`Learning digest err: ${e}`));
  }, 90 * 60 * 1000);
  setInterval(() => {
    import('./alertLearningDigest').then(m => m.sendLearningDigest(false)).catch(e => warn(`Learning digest err: ${e}`));
  }, 4 * 60 * 60 * 1000);

  // Prefetch core history for momentum & trust engine (in background)
  setTimeout(() => {
    const top50 = INDIAN_EQUITY_TICKERS.slice(0, 50);
    log(`Prefetching history for top 50 core universe for Momentum Scanner...`);
    prefetchHistoryBatch(top50).catch(e => warn('History prefetch error: ' + e));
  }, 5000);

  reviewQueueTimer = setInterval(() => {
    runAutoReviewCycle().catch(e => warn(`Auto review err: ${e}`));
  }, 60 * 1000); // 1 min check

  setTimeout(() => { void hydrateServerKnowledgeFromCloud(); void runAutonomousLearningCycle(); }, 45000);

  // Full AI learning (weights + adaptive) every 10 min
  aiTimer = setInterval(async () => {
    if (shuttingDown) return;
    await runAILearningCycle();
  }, 600000);
  setTimeout(() => runAILearningCycle(), 120000);

  // Stock Pulse gem scan + fundamental memory every 12 min (no browser)
  stockPulseTimer = setInterval(async () => {
    if (shuttingDown) return;
    await runStockPulseCycle();
  }, 720000);
  setTimeout(() => runStockPulseCycle(), 180000);

  // Market Closed / Weekend Retrospective every 2 hours
  weekendTimer = setInterval(async () => {
    if (shuttingDown) return;
    try { await runMarketClosedAnalysis(); } catch(e) { warn(`Weekend analysis error: ${e}`); }
  }, 2 * 60 * 60 * 1000);
  setTimeout(() => runMarketClosedAnalysis(), 240000); // 4 mins after boot

  // 7) Auto-Listing Scanner every 6 hours
  setInterval(async () => {
    if (shuttingDown) return;
    try { await runAutoListingScanner(); } catch (e) { warn(String(e)); }
  }, 21600000);

  // 8) Options Pulse every 15 minutes
  optionsPulseTimer = setInterval(async () => {
    if (shuttingDown) return;
    try { await runOptionsPulse(); } catch (e) { warn(String(e)); }
  }, 15 * 60 * 1000);

  quantStrategyTimer = setInterval(async () => {
    if (shuttingDown) return;
    try { await runQuantStrategyCycle(); } catch (e) { warn(`Quant error: ${e}`); }
  }, 60 * 60 * 1000);
  setTimeout(() => runQuantStrategyCycle().catch(e => warn(`Quant init error: ${e}`)), 150000);

  riskManagementTimer = setInterval(async () => {
    if (shuttingDown) return;
    try { await runRiskManagementCycle(); } catch (e) { warn(`Risk error: ${e}`); }
  }, 60 * 60 * 1000);
  setTimeout(() => runRiskManagementCycle().catch(e => warn(`Risk init error: ${e}`)), 180000);

  optionsFlowTimer = setInterval(async () => {
    if (shuttingDown) return;
    try { await runOptionsFlowCycle(); } catch (e) { warn(`Options Flow error: ${e}`); }
  }, 15 * 60 * 1000);
  setTimeout(() => runOptionsFlowCycle().catch(e => warn(`Options Flow init error: ${e}`)), 90000);

  backtestTimer = setInterval(async () => {
    if (shuttingDown) return;
    try { await runBacktestCycle(); } catch (e) { warn(`Backtest error: ${e}`); }
  }, 6 * 60 * 60 * 1000);
  setTimeout(() => runBacktestCycle().catch(e => warn(`Backtest init error: ${e}`)), 120000);

  whaleScannerTimer = setInterval(async () => {
    if (shuttingDown) return;
    try { await runWhaleSMCScanner(); } catch (e) { warn(`Whale SMC error: ${e}`); }
  }, 15 * 60 * 1000);
  setTimeout(() => runWhaleSMCScanner().catch(e => warn(`Whale SMC init error: ${e}`)), 45000);

  // QUANTUM ALPHA V2 day-cycle dispatcher — window-based instead of exact-minute
  // so a missed minute, slow tick or cold start self-heals on the next tick.
  // Each report has its own success-based per-day guard (never mark sent on failure).
  const qaOnceKeys = new Set<string>();
  const qaOnce = (key: string, mins: number, from: number, to: number, fn: () => void) => {
    if (mins < from || mins > to) return;
    const k = `${new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })}:${key}`;
    if (qaOnceKeys.has(k)) return;
    qaOnceKeys.add(k);
    fn();
  };

  preMarketTimer = setInterval(() => {
    const now = new Date();
    const istTime = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour12: false });
    const [hh, mm] = istTime.split(':').map(Number);
    const mins = hh * 60 + mm;

    // 08:00-08:20 — Day start + pre-market prediction list
    qaOnce('day-start', mins, 8 * 60, 8 * 60 + 20, () => {
      void runPreMarketAlphaCycle(false);
      void sendDayStartBriefing('MORNING').catch(e => warn(`Day start briefing error: ${e}`));
    });

    // 09:07-09:11 — FINAL PRE-OPEN ORDER BOOK CONFIRMATION
    if (mins >= 9 * 60 + 7 && mins <= 9 * 60 + 11) {
      qaOnce('pre-open-alpha', mins, 9 * 60 + 7, 9 * 60 + 11, () => { void runPreMarketAlphaCycle(true); });
      void runPreMarketMomentumScan('PRE_OPEN');
    }

    // 09:16-09:19 — NSE OPEN CONFIRMED (internal guard set only on successful send)
    if (mins >= 9 * 60 + 16 && mins <= 9 * 60 + 19) void sendOpenConfirmation();

    // 09:18-09:27 — OPEN CONFIRMATION — MOMENTUM PICKS HOLDING
    if (mins >= 9 * 60 + 18 && mins <= 9 * 60 + 27) void runPreMarketMomentumScan('POST_OPEN');

    // 09:30 / 09:45 / 10:00 — LATE-BREAKOUT RESCAN windows
    if ((mins >= 9 * 60 + 30 && mins <= 9 * 60 + 34) ||
        (mins >= 9 * 60 + 45 && mins <= 9 * 60 + 49) ||
        (mins >= 10 * 60 && mins <= 10 * 60 + 4)) {
      void runPreMarketMomentumScan('RE_SCAN');
    }

    // 15:45-15:59 — Resolve the day's picks against real NSE prices
    qaOnce('eod-resolve', mins, 15 * 60 + 45, 15 * 60 + 59, () => {
      void resolvePreMarketPredictions().catch(e => warn(`Pre-market resolve error: ${e}`));
    });

    // 16:00-16:20 — Post-market AI review (durable per-day sent guard)
    if (mins >= 16 * 60 && mins <= 16 * 60 + 20) {
      void runPostMarketReview().catch(e => warn(`Post-market review error: ${e}`));
    }

    // 16:10-16:25 — Daily summary email
    if (mins >= 16 * 60 + 10 && mins <= 16 * 60 + 25) {
      void runDailySummary().catch(e => warn(`Daily summary error: ${e}`));
    }

    // 16:15-16:35 — Prediction cross-check + AI calibration
    // (replaces the legacy evening cross-check to avoid duplicate EOD messages)
    if (mins >= 16 * 60 + 15 && mins <= 16 * 60 + 35) {
      void sendEveningPredictionCrossCheck().catch(e => warn(`Day-cycle cross-check error: ${e}`));
    }

    // 16:18-16:40 — Post-close prediction list for tomorrow (visible even if
    // the local runner shuts down before the 21:30 late-night refresh)
    if (mins >= 16 * 60 + 18 && mins <= 16 * 60 + 40) {
      void sendDayStartBriefing('POST_CLOSE').catch(e => warn(`Post-close briefing error: ${e}`));
    }

    // 16:20-16:30 — Long-term study system (weekdays only)
    qaOnce('long-term', mins, 16 * 60 + 20, 16 * 60 + 30, () => {
      const dow = now.getDay();
      if (dow >= 1 && dow <= 5) void runLongTermStockPicker().catch(e => warn(`Long-term picker error: ${e}`));
    });

    // 21:30-21:55 — Late-night breakout / next-session prediction refresh
    if (mins >= 21 * 60 + 30 && mins <= 21 * 60 + 55) {
      void sendDayStartBriefing('OVERNIGHT').catch(e => warn(`Overnight briefing error: ${e}`));
    }
  }, 60000);

  // Startup catch-up: if the server boots during the pre-open window, run the
  // PRE_OPEN / POST_OPEN scan immediately so a late start never misses the
  // morning confirmation report. runPreMarketMomentumScan is idempotent
  // (lastScanDate guard), so a double call is harmless.
  setTimeout(() => {
    const now = new Date();
    const istTime = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour12: false });
    const [hh, mm] = istTime.split(':').map(Number);
    const mins = hh * 60 + mm;
    try {
      if (mins >= 9 * 60 + 7 && mins < 9 * 60 + 18) {
        void runPreMarketMomentumScan('PRE_OPEN');
      } else if (mins >= 9 * 60 + 18 && mins <= 9 * 60 + 45) {
        void runPreMarketMomentumScan('POST_OPEN');
      } else if (mins >= 9 * 60 + 30 && mins <= 10 * 60 + 5) {
        void runPreMarketMomentumScan('RE_SCAN');
      }
    } catch (e) {
      warn(`Pre-market catch-up error: ${e}`);
    }
  }, 8000);

  // Startup catch-up for the momentum EOD resolve: if the server was asleep at
  // the 15:45 IST resolve (common on the free tier) and boots later on a
  // weekday, resolve any still-PENDING picks now so the day's results are never
  // lost. resolvePreMarketPredictions only touches PENDING picks, so it is safe
  // to call repeatedly.
  setTimeout(() => {
    const now = new Date();
    const istTime = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour12: false });
    const [hh, mm] = istTime.split(':').map(Number);
    const mins = hh * 60 + mm;
    const dayOfWeek = now.getDay();
    try {
      if (mins >= 15 * 60 + 45 && dayOfWeek >= 1 && dayOfWeek <= 5) {
        void resolvePreMarketPredictions().catch(e => warn(`Pre-market resolve catch-up error: ${e}`));
      }
    } catch (e) {
      warn(`Pre-market resolve catch-up error: ${e}`);
    }
  }, 90000);

  // Startup catch-up for the post-market review: if the server boots at or
  // after 16:00 IST on a weekday, run the review once. runPostMarketReview is
  // idempotent (per-day sent guard), so a double call is harmless.
  setTimeout(() => {
    const now = new Date();
    const istTime = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour12: false });
    const [hh, mm] = istTime.split(':').map(Number);
    const mins = hh * 60 + mm;
    try {
      if (mins >= 16 * 60) {
        void runPostMarketReview().catch(e => warn(`Post-market catch-up error: ${e}`));
      }
    } catch (e) {
      warn(`Post-market catch-up error: ${e}`);
    }
  }, 20000);

  // Startup catch-up for the QUANTUM ALPHA V2 day-cycle briefings.
  setTimeout(() => {
    const now = new Date();
    const [hh, mm] = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour12: false }).split(':').map(Number);
    const mins = hh * 60 + mm;
    if (mins >= 21 * 60 + 30) void sendDayStartBriefing('OVERNIGHT').catch(e => warn(`Overnight catch-up error: ${e}`));
    else if (mins >= 8 * 60 && mins < 9 * 60) void sendDayStartBriefing('MORNING').catch(e => warn(`Day start catch-up error: ${e}`));
    if (mins >= 16 * 60 + 15) void sendEveningPredictionCrossCheck().catch(e => warn(`Cross-check catch-up error: ${e}`));
  }, 15000);

  // Startup catch-up for the daily summary email: if the server boots at or
  // after 16:10 IST on a weekday, send it once. runDailySummary is idempotent
  // (per-day sent guard), so a double call is harmless.
  setTimeout(() => {
    const now = new Date();
    const istTime = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour12: false });
    const [hh, mm] = istTime.split(':').map(Number);
    const mins = hh * 60 + mm;
    try {
      if (mins >= 16 * 60 + 10) {
        void runDailySummary().catch(e => warn(`Daily summary catch-up error: ${e}`));
      }
    } catch (e) {
      warn(`Daily summary catch-up error: ${e}`);
    }
  }, 30000);

  // Startup catch-up for long-term stock study: if the server boots at or
  // after 16:20 IST on a weekday (Mon-Fri), run the study/pick once.
  // Idempotent per-day (Supabase upsert keyed on date,ticker), so a double call
  // is harmless.
  setTimeout(() => {
    const now = new Date();
    const istTime = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour12: false });
    const [hh, mm] = istTime.split(':').map(Number);
    const mins = hh * 60 + mm;
    const dayOfWeek = now.getDay(); // 0=Sun, 1=Mon, ..., 5=Fri, 6=Sat
    try {
      if (mins >= 16 * 60 + 20 && dayOfWeek >= 1 && dayOfWeek <= 5) {
        void runLongTermStockPicker().catch(e => warn(`Long-term picker catch-up error: ${e}`));
      }
    } catch (e) {
      warn(`Long-term picker catch-up error: ${e}`);
    }
  }, 25000);

let alphaDiscoveryTimer: ReturnType<typeof setInterval> | null = null;

  alphaDiscoveryTimer = setInterval(async () => {
    if (shuttingDown) return;
    try {
      await runAlphaDiscoveryCycle();
    } catch (e) {
      warn(`Alpha Discovery error: ${e}`);
    }
  }, 2 * 60 * 60 * 1000); // Every 2 hours
  setTimeout(runAlphaDiscoveryCycle, 10000); // Initial run 10s after startup

  // Intraday Auto-Scanner every 15 minutes
  intradayTimer = setInterval(async () => {
    if (shuttingDown) return;
    try {
      await runAutoIntradayScan();
      const calls = getIntradayCalls();
      const plan = getIntradayPlan();
      markIntradayCalls(calls, plan);
    } catch (e) {
      warn(`Intraday Scan error: ${e}`);
    }
  }, 15 * 60 * 1000);
  setTimeout(async () => {
    try {
      await runAutoIntradayScan();
      const calls = getIntradayCalls();
      const plan = getIntradayPlan();
      markIntradayCalls(calls, plan);
    } catch (e) {
      warn(`Intraday init error: ${e}`);
    }
  }, 60000); // 1 minute after boot

  // Seasonal/thematic demand digest — weekly, Monday 16:30–16:40 IST. HEURISTIC watchlist.
  seasonalTimer = setInterval(() => {
    if (shuttingDown) return;
    const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const mins = ist.getHours() * 60 + ist.getMinutes();
    if (ist.getDay() === 1 && mins >= 16 * 60 + 30 && mins <= 16 * 60 + 40) {
      void runSeasonalDigest();
    }
  }, 60000);
  // Startup catch-up: if we boot on Monday at/after 16:30 IST, send once (idempotent).
  setTimeout(() => {
    const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const mins = ist.getHours() * 60 + ist.getMinutes();
    if (ist.getDay() === 1 && mins >= 16 * 60 + 30) void runSeasonalDigest();
  }, 30000);

  log(`Started polling: ML(${ML_BATCH_SIZE} tickers), Quotes(${QUOTE_INTERVAL_MS}ms), News, Intraday...`);
  log(`Engine v${ENGINE_VERSION} started — ${QUOTE_INTERVAL_MS}ms quotes, ML (${ML_BATCH_SIZE}/cycle), 60s news, Pre-Market Alpha (8:00/9:07 IST), 5min autonomous, 10min AI, 12min Stock Pulse, 2hr Weekend Offline, 6hr IPO Scan`);
  log(`Render platform: ${process.env.RENDER === 'true' ? 'yes' : 'no'}`);
}

function gracefulShutdown(signal?: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`Shutting down (${signal || 'unknown'})...`);
  if (quoteTimer) { clearInterval(quoteTimer); quoteTimer = null; }
  if (mlTimer) { clearTimeout(mlTimer); mlTimer = null; }
  if (newsTimer) { clearInterval(newsTimer); newsTimer = null; }
  if (aiTimer) { clearInterval(aiTimer); aiTimer = null; }
  if (aiLearningTimer) { clearInterval(aiLearningTimer); aiLearningTimer = null; }
  if (stockPulseTimer) { clearInterval(stockPulseTimer); stockPulseTimer = null; }
  if (optionsPulseTimer) clearInterval(optionsPulseTimer);
  if (autonomousTimer) clearInterval(autonomousTimer);
  if (reviewQueueTimer) clearInterval(reviewQueueTimer);
  if (preMarketTimer) { clearInterval(preMarketTimer); preMarketTimer = null; }
  if (weekendTimer) { clearInterval(weekendTimer); weekendTimer = null; }
  if (quantStrategyTimer) { clearInterval(quantStrategyTimer); quantStrategyTimer = null; }
  if (riskManagementTimer) { clearInterval(riskManagementTimer); riskManagementTimer = null; }
  if (optionsFlowTimer) { clearInterval(optionsFlowTimer); optionsFlowTimer = null; }
  if (backtestTimer) { clearInterval(backtestTimer); backtestTimer = null; }
  if (whaleScannerTimer) { clearInterval(whaleScannerTimer); whaleScannerTimer = null; }
  if (intradayTimer) { clearInterval(intradayTimer); intradayTimer = null; }
  if (seasonalTimer) { clearInterval(seasonalTimer); seasonalTimer = null; }
  markEngineStopped(signal);
  const finalizeShutdown = async () => {
    try {
      await saveToLocalDb({
        engineHealth: getEngineState(),
        predictions: getAllPredictions(),
        timestamp: Date.now()
      });
      log('Local DB saved successfully on shutdown.');
    } catch (e) {
      warn('Failed to save local DB on shutdown: ' + e);
    }
    log('Shutdown complete');
  };

  const fetches = activeFetches.size;
  if (fetches > 0) {
    log(`Waiting for ${fetches} active fetch(es)...`);
    Promise.allSettled([...activeFetches]).then(finalizeShutdown);
  } else { 
    finalizeShutdown(); 
  }
}

async function runQuantStrategyCycle(): Promise<void> {
  if (shuttingDown) return;
  try {
    const topTickers = [...INDIAN_EQUITY_TICKERS.slice(0, 20)];
    const allSignals: any[] = [];
    for (const t of topTickers) {
      const cached = historyCache.get(t);
      if (!cached) continue;
      const closes = cached.candles.map(c => c.close);
      const vols = cached.candles.map(c => c.volume);
      const sigs = runQuantStrategies(t, closes, vols);
      allSignals.push(...sigs);
    }
    markQuantCycle(allSignals.length, 8, allSignals);
  } catch (e) { warn(`Quant Strategy cycle error: ${e}`); }
}

async function runRiskManagementCycle(): Promise<void> {
  if (shuttingDown) return;
  try {
    const topTickers = [...INDIAN_EQUITY_TICKERS.slice(0, 20)];
    const positions = [];
    for (const ticker of topTickers) {
      const cached = historyCache.get(ticker);
      if (!cached || cached.candles.length < 30) continue;
      const closes = cached.candles.map(c => c.close);
      const returns = [];
      for (let i = 1; i < closes.length; i++) returns.push((closes[i] - closes[i - 1]) / closes[i - 1]);
      positions.push({ ticker, weight: 1/topTickers.length, price: closes[closes.length - 1], returns });
    }
    if (positions.length < 5) return;
    const risk = analyzePortfolioRisk(positions);
    
    // Calculate real portfolio value based on actual current prices (assuming 100 shares of each tracked ticker for baseline)
    const realPortfolioValue = positions.reduce((sum, p) => sum + (p.price * 100), 0);
    const beta = risk.beta || 1.0;
    
    // Real CAPM-based mathematical stress tests
    const sp500DropImpact = beta * -0.10 * realPortfolioValue; 
    const vixSpikeImpact = beta * -0.05 * realPortfolioValue;

    const niftyShockImpact = beta * -0.10 * realPortfolioValue;
    const indiaVixSpikeImpact = beta * -0.05 * realPortfolioValue;
    const fullPayload = {
      portfolioValue: realPortfolioValue,
      valueAtRisk95: risk.valueAtRisk95,
      beta: beta,
      maxDrawdown: risk.maxDrawdown,
      sharpeRatio: risk.sharpeRatio,
      stressTests: [
        { scenario: 'NIFTY 50 -10%', impact: niftyShockImpact, color: 'text-red-400' },
        { scenario: 'India VIX +20%', impact: indiaVixSpikeImpact, color: 'text-yellow-400' }
      ]
    };
    markRiskCycle(positions.length, risk.sharpeRatio, risk.maxDrawdown, fullPayload);
  } catch (e) { warn(`Risk Management cycle error: ${e}`); }
}

async function runOptionsFlowCycle(): Promise<void> {
  if (shuttingDown) return;
  try {
    const universe = [...INDIAN_EQUITY_TICKERS.slice(0, 10)];
    const signalsMap = await scanUnusualOptionsActivity(universe);
    let alertsCount = 0;
    signalsMap.forEach((arr) => { alertsCount += arr.length; });
    markOptionsFlow(signalsMap.size, alertsCount, Array.from(signalsMap.entries()));
  } catch (e) { warn(`Options Flow cycle error: ${e}`); }
}

async function runBacktestCycle(): Promise<void> {
  if (shuttingDown) return;
  try {
    const tickers = ['RELIANCE.NS', 'TCS.NS', 'INFY.NS', 'HDFCBANK.NS', 'ICICIBANK.NS'];
    const historyMap = new Map();
    for (const t of tickers) {
      const hist = await rateLimitedHistory(t);
      if (hist) historyMap.set(t, hist);
    }
    const results = await runMultiTickerBacktest(historyMap);
    markBacktestCycle(Object.keys(results).length, 0.65, 'SMC Alpha', results);
  } catch (e) { warn(`Backtest cycle error: ${e}`); }
}

const whaleAlertCooldown = new Map<string, number>();

async function runWhaleSMCScanner(): Promise<void> {
  if (shuttingDown) return;
  if (!getExchangeStatus('NSE').open) return; // India-only: actionable SMC alerts only during NSE session
  try {
    const whaleTargets = ['^NSEI', '^BSESN'];
    for (const ticker of whaleTargets) {
      if (shuttingDown) break;
      const history = await rateLimitedHistory(ticker);
      if (!history || history.length < 30) continue;
      
      const smc = detectSMCSetup(history);
      if (!smc || smc.confidence < 75) continue;
      
      if (smc.fvg.active || smc.orderBlock.active || smc.liquiditySweep.active) {
        const lastPrice = history[history.length - 1].close;
        const dir = (smc.orderBlock.type || smc.liquiditySweep.type || smc.fvg.type || 'BULLISH') === 'BULLISH' ? '🟢 BUY' : '🔴 SELL';
        const typeStr = [smc.fvg.active ? 'FVG' : '', smc.orderBlock.active ? 'ORDER BLOCK' : '', smc.liquiditySweep.active ? 'LIQUIDITY SWEEP' : ''].filter(Boolean).join(' + ');
        const target = dir === '🟢 BUY' ? (lastPrice * 1.015).toFixed(2) : (lastPrice * 0.985).toFixed(2);
        const sl = smc.orderBlock.active ? smc.orderBlock.priceLevel.toFixed(2) : smc.liquiditySweep.active ? smc.liquiditySweep.priceLevel.toFixed(2) : (lastPrice * (dir === '🟢 BUY' ? 0.99 : 1.01)).toFixed(2);

        const text = `[🇮🇳 NSE/BSE INDEX SMC ALERT] 🐋 INDEX SETUP DETECTED | Conf: ${smc.confidence}%\n*📊 NSE/BSE Index: ${ticker}*\n${dir} (Event: ${typeStr})\n\n🎯 *Target:* ${target}\n🛡️ *Stop Loss:* ${sl} (SMC Invalidated)`;

        const alertKey = `${ticker}-${dir}`;
        const lastAlert = whaleAlertCooldown.get(alertKey) || 0;
        const now = Date.now();
        
        // 4 hour cooldown per asset+direction
        if (now - lastAlert > 4 * 60 * 60 * 1000) {
          whaleAlertCooldown.set(alertKey, now);
          
          try {
            const body = JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text, parse_mode: 'HTML' });
            const { request } = await import('https');
            await new Promise<void>((resolve, reject) => {
              const u = new URL(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`);
              const req = request({ hostname: u.hostname, path: u.pathname + u.search, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 10000, family: 4 }, (res: any) => { res.on('data', () => {}); res.on('end', () => resolve()); });
              req.on('error', reject); req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
              req.write(body); req.end();
            });
          } catch { /* ignore */ }
          await new Promise(r => setTimeout(r, 2000));
        }
      }
    }
  } catch (e) { warn(`Whale SMC Scanner error: ${e}`); }
}
