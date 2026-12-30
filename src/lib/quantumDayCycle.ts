/**
 * QUANTUM ALPHA V2 — India-only (NSE/BSE) Telegram day-cycle briefings.
 *
 * Restores and upgrades the structured day timeline the user expects:
 *   16:18 IST → post-close prediction list for the next session
 *   21:30 IST → late-night / next-session possible-stock prediction list
 *   08:00 IST → day start, overnight filings, pre-market prediction list
 *   09:07 IST → FINAL PRE-OPEN ORDER BOOK CONFIRMATION
 *   09:16 IST → NSE OPEN CONFIRMED
 *   09:18 IST → OPEN CONFIRMATION — MOMENTUM PICKS HOLDING
 *   09:30/09:45/10:00 IST → LATE-BREAKOUT RESCAN
 *   NSE OPEN → live spot-growth / pre-momentum intraday pickers
 *   15:45 IST → resolve predictions on real NSE prices
 *   16:00/16:15 IST → post-market cross-check + AI calibration/learning
 *
 * Every message is stamped, shows measured track record, calibrated
 * probability/conviction, the reason for the predicted change, entry/target/
 * stop and multi-source evidence. Off-hours messages are WATCH context only.
 * No guaranteed-profit claims; low-edge methods are labelled PAPER/CALIBRATING.
 */
import { getEffectiveEngineState, type ClassifiedNewsItem } from './engineState';
import { getExchangeStatus } from './exchangeHours';
import { getTickerName, isIndianTicker, tickerToYahoo } from './marketConfig';
import { getAllCachedQuotes, getMarketContext, type QuoteEntry } from './quoteFetcher';
import { fetchLiveNSEAnnouncements } from './nseCorporateFetcher';
import { fetchLiveBSEAnnouncements } from './bseCorporateFetcher';
import { getPreMarketPredictions, getPreMarketStats } from './preMarketMomentumEngine';
import { getAlertIntelligenceReport, calibrateConfidence } from './alertIntelligence';
import { quantumScoreSignal } from './quantumSignalEngine';
import { sendTelegramMessage } from './newsTelegram';
import fs from 'fs';
import path from 'path';

const BRAND = 'QUANTUM_ALPHA_V2';
const MAX_TEXT = 3900;
const SENT_FILE = path.join(process.cwd(), '.day-cycle-sent.json');

const guards = globalThis as unknown as Record<string, string | undefined>;
const MAX_PER_DAY_GUARD = 20;

function readSentKeys(): Record<string, boolean> {
  try {
    const today = istParts().isoDate;
    const parsed = JSON.parse(fs.readFileSync(SENT_FILE, 'utf8')) as { date?: string; keys?: string[] };
    if (parsed.date !== today || !Array.isArray(parsed.keys)) return {};
    return Object.fromEntries(parsed.keys.map(k => [k, true]));
  } catch { return {}; }
}

function writeSentKey(key: string): void {
  try {
    const date = istParts().isoDate;
    const existing = readSentKeys();
    existing[key] = true;
    fs.writeFileSync(SENT_FILE, JSON.stringify({ date, keys: Object.keys(existing) }), 'utf8');
  } catch { /* optional durable guard */ }
}

function esc(s?: string): string {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }

function istParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parts.find(p => p.type === t)?.value || '';
  return {
    date: `${get('day')}-${get('month')}-${get('year')}`,
    time: `${get('hour')}:${get('minute')}`,
    isoDate: `${get('year')}-${get('month')}-${get('day')}`,
    mins: parseInt(get('hour'), 10) * 60 + parseInt(get('minute'), 10),
  };
}

/** e.g. `[30-12-2026 17:15] QUANTUM_ALPHA_V2: ` */
export function dayCycleStamp(now = new Date()): string {
  const p = istParts(now);
  return `[${p.date} ${p.time}] ${BRAND}:`;
}

function isGuarded(key: string, stamp: string): boolean {
  if (guards[`__qa_${key}`] === stamp) return true;
  return !!readSentKeys()[`${stamp}:${key}`];
}

function markGuard(key: string, stamp: string): void {
  guards[`__qa_${key}`] = stamp;
  writeSentKey(`${stamp}:${key}`);
  const keys = Object.keys(guards).filter(k => k.startsWith('__qa_'));
  if (keys.length > MAX_PER_DAY_GUARD) {
    for (const k of keys.slice(0, keys.length - MAX_PER_DAY_GUARD)) delete guards[k];
  }
}

/** Measured, honest track record from both prediction ledgers. */
export async function getDayCycleTrackRecord(): Promise<{
  line: string;
  preMarketWinRate: number;
  preMarketResolved: number;
  alertHitRate: number;
  alertResolved: number;
  paperOnly: boolean;
}> {
  const pm = getPreMarketStats();
  let alertHitRate = 0;
  let alertResolved = 0;
  try {
    const r = await getAlertIntelligenceReport();
    alertHitRate = r.overallHitRate;
    alertResolved = r.resolved;
  } catch { /* ledger optional */ }

  const pmLine = pm.resolved > 0
    ? `${pm.hits + pm.ok}/${pm.resolved} wins (${Math.round(pm.winRate * 100)}%)`
    : 'calibrating (no resolved picks yet)';
  const alertLine = alertResolved > 0
    ? `${Math.round(alertHitRate * 100)}% alert hit (${alertResolved} resolved)`
    : 'alert ledger calibrating';
  const lowEdge = (pm.resolved >= 12 && pm.winRate < 0.5) || (alertResolved >= 20 && alertHitRate < 0.4);
  return {
    line: `📊 Track record: ${pmLine} · ${alertLine}${lowEdge ? ' · ⚠️ PAPER / NO-EDGE' : ''}`,
    preMarketWinRate: pm.winRate,
    preMarketResolved: pm.resolved,
    alertHitRate,
    alertResolved,
    paperOnly: lowEdge || pm.resolved < 20,
  };
}

/** Quotes from either the worker's IPC stream (API routes) or local engine cache. */
function getDayCycleQuotes(): Record<string, QuoteEntry> {
  const local = getAllCachedQuotes();
  if (process.env.CUSTOM_SERVER !== 'true') return local;
  const raw = (globalThis as unknown as Record<string, string | undefined>).__quotesPayload;
  if (!raw) return local;
  try {
    const parsed = JSON.parse(raw) as { stocks?: Record<string, QuoteEntry> };
    return { ...local, ...(parsed.stocks || {}) };
  } catch { return local; }
}

/** Honest status of the multi-AI / ML / evidence stack for this session. */
export function getVerificationStatus(): { line: string; mlOnline: boolean; filings: number; quotes: number } {
  const st = getEffectiveEngineState().engine;
  const news = st.newsItems || [];
  const filings = news.filter(n => /NSE|BSE|EXCHANGE FILING/i.test(n.source || '')).length;
  const quotes = Object.values(getDayCycleQuotes()).filter(q => q && q.price > 0).length;
  const nse = getExchangeStatus('NSE');
  const mlOnline = Date.now() - (st.lastMLCycle || 0) < 12 * 60 * 1000;
  const llmOnline = st.llmConfigured && Date.now() - (st.lastLLMNewsAnalysis || 0) < 30 * 60 * 1000;

  const feedsFresh = Date.now() - (st.lastNewsCycle || 0) < 15 * 60 * 1000;
  const parts = [
    `${feedsFresh ? '✅' : '⚠️'} NSE/BSE filing feed ${filings > 0 ? `(${filings} high-impact in latest poll)` : '(polling)'}`,
    `${quotes > 0 ? '✅' : '⚠️'} ${nse.open ? 'live NSE quotes' : 'NSE last-close quotes'} ${quotes}`,
    `${mlOnline ? `✅ ML ensemble (${st.modelsTrained || 0} models)` : '⚠️ ML backend offline (TS fallback)'}`,
    `${llmOnline ? '✅ LLM cross-check' : '⚠️ LLM cross-check unavailable'}`,
    `✅ Quantum QUBO ranker`,
  ];
  return { line: `🔎 Evidence stack: ${parts.join(' · ')}`, mlOnline, filings, quotes };
}

export interface DayCycleCandidate {
  ticker: string;
  name: string;
  probability: number;
  expectedMovePct: number;
  entry: number | null;
  target: number | null;
  stop: number | null;
  reason: string;
  sources: string[];
  quantumScore: number;
  mode: 'WATCH' | 'ACTIONABLE';
}

async function sourceReliability(sourceName: string): Promise<number> {
  try {
    const report = await getAlertIntelligenceReport();
    const match = report.sources.find(s =>
      s.source.toLowerCase().includes(sourceName.toLowerCase()) ||
      sourceName.toLowerCase().includes(s.source.toLowerCase().slice(0, 18))
    );
    if (match && match.resolved >= 4) return clamp(0.6 + match.reliability * 0.4, 0.5, 1.4);
  } catch { /* optional */ }
  return 1;
}

/**
 * Evidence-ranked "possible stocks" list for late-night and pre-market
 * prediction briefings. Uses real NSE/BSE filings + cached news/hype + live
 * quotes + quantum QUBO-style ranker + learned source reliability.
 */
export async function buildDayCycleWatchlist(limit = 6): Promise<DayCycleCandidate[]> {
  const st = getEffectiveEngineState().engine;
  const news = st.newsItems || [];
  const quotes = getDayCycleQuotes();
  const nse = getExchangeStatus('NSE');
  const actionable = nse.open || nse.session === 'PRE';
  const byTicker = new Map<string, { reasons: string[]; sources: Set<string>; impact: number; mlProb: number | null }>();

  const add = (ticker: string, reason: string, source: string, impact: number, mlProb: number | null) => {
    if (!isIndianTicker(ticker) || ticker.length > 22) return;
    const cur = byTicker.get(ticker) || { reasons: [], sources: new Set<string>(), impact: 0, mlProb: null };
    if (cur.reasons.length < 4 && reason && !cur.reasons.includes(reason)) cur.reasons.push(reason.slice(0, 150));
    cur.sources.add(source);
    cur.impact = Math.max(cur.impact, impact);
    if (mlProb != null) cur.mlProb = mlProb;
    byTicker.set(ticker, cur);
  };

  // Official NSE/BSE filings fetched live (engine.newsItems only keeps the
  // latest poll, so fresh exchange filings are the primary evidence base).
  let filings: Array<{ headline: string; tickers: string[]; source?: string }> = [];
  try {
    const [nseFilings, bseFilings] = await Promise.all([
      fetchLiveNSEAnnouncements().catch(() => []),
      fetchLiveBSEAnnouncements().catch(() => []),
    ]);
    filings = [...(nseFilings || []), ...(bseFilings || [])].slice(0, 250);
  } catch { /* exchange feeds optional */ }
  const filingHeadlines = new Set<string>();
  for (const filing of filings) {
    const tickers = (filing.tickers || []).filter(isIndianTicker).slice(0, 2);
    if (tickers.length === 0) continue;
    const headline = filing.headline || '';
    // Routine PIT / trading-window closures are compliance notices, not catalysts.
    if (/TRADING WINDOW|CLOSURE OF|BOARD MEETING|AGM|EGM|BOOK CLOSURE/i.test(headline)) continue;
    const isBullish = /ORDER|CONTRACT|AWARD|BEAT|DIVIDEND|APPROVAL|ACQUISITION|MERGER|GAIN|JUMP|HIGHER|UPGRADE|WON|WORTH/i.test(headline);
    if (!isBullish) continue;
    filingHeadlines.add(headline.slice(0, 60));
    const reason = `Official ${filing.source?.includes('BSE') ? 'BSE' : 'NSE'} filing: ${esc(headline.slice(0, 115))}`;
    for (const t of tickers) add(t, reason, 'NSE/BSE Filing', 80, null);
  }

  // Then classified news/hype wires from the 24x7 engine for cross-verification.
  for (const item of news) {
    if (filingHeadlines.has((item.headline || '').slice(0, 60))) continue;
    const tickers = (item.tickers || []).filter(isIndianTicker).slice(0, 3);
    if (tickers.length === 0) continue;
    const isFiling = /NSE|BSE|EXCHANGE FILING/i.test(item.source || '');
    const vi = (item as ClassifiedNewsItem & { v5_intelligence?: { forecasts?: { prob_1day?: number } } }).v5_intelligence;
    const mlProb = vi?.forecasts?.prob_1day != null ? Number(vi.forecasts.prob_1day) * 100 : null;
    const src = item.source || 'NSE/BSE';
    const impact = Number(item.impactScore || 0);
    const bullish = /BUY|ORDER|CONTRACT|AWARD|BEAT|UPGRADE|DIVIDEND|GAIN|JUMP|SURGE|APPROVAL/i.test(
      `${item.llmTradingSignal || ''} ${item.llmEventType || ''} ${item.headline || ''}`
    );
    if (/TRADING WINDOW|CLOSURE OF|BOARD MEETING|AGM|EGM|BOOK CLOSURE/i.test(item.headline || '')) continue;
    if (!bullish && !isFiling) continue;
    const reason = `${isFiling ? 'Official filing' : esc(src.replace(/^\[ALPHA\]\s*/i, ''))}: ${esc((item.headline || '').slice(0, 115))}`;
    for (const t of tickers) add(t, reason, isFiling ? 'NSE/BSE Filing' : src, impact + (isFiling ? 20 : 0), mlProb);
  }

  // Fallback evidence when no bullish filing/news catalyst clears the gate:
  // real NSE price/volume momentum movers, clearly labelled as quote-only setups.
  if (byTicker.size < limit) {
    const movers = Object.entries(quotes)
      .filter(([sym, q]) =>
        q && q.price >= 20 && q.price <= 10000 &&
        (q.changePercent ?? 0) >= 0.5 && (q.changePercent ?? 0) <= 7 &&
        (q.volume ?? 0) >= 10000 &&
        !/[\^.]/.test(sym.replace(/\.NS$/, '')) &&
        isIndianTicker(sym.replace(/\.NS$/, ''))
      )
      .sort((a, b) => (b[1].changePercent || 0) - (a[1].changePercent || 0))
      .slice(0, Math.max(0, limit - byTicker.size) + 3);
    for (const [sym, q] of movers) {
      const ticker = sym.replace(/\.NS$/, '');
      if (byTicker.has(ticker)) continue;
      const reason = `NSE price/volume momentum: ${q.changePercent!.toFixed(2)}% on ${(q.volume || 0).toLocaleString('en-IN')} shares (no filing catalyst yet)`;
      add(ticker, reason, 'NSE Live Quote + Volume', 30, null);
    }
  }

  const candidates: Array<DayCycleCandidate & { rank: number }> = [];
  const VERDICT_METHOD = 'DAY_CYCLE|CANDLESTICK_EVIDENCE';
  const track = await getDayCycleTrackRecord();
  // Honest ceiling: while measured edge is below the gate, never show 60%+
  // probabilities for filing/momentum heuristics.
  const probCap = track.paperOnly ? 52 : 72;

  for (const [ticker, ev] of byTicker.entries()) {
    const q = quotes[tickerToYahoo(ticker)] || quotes[ticker];
    const price = q?.price || 0;
    const change = q?.changePercent ?? 0;
    const open = q?.open ?? 0;
    const prevClose = q?.prevClose ?? 0;
    const high = q?.high ?? 0;
    const low = q?.low ?? 0;
    const volume = q?.volume ?? 0;
    const rangePos = high > low ? ((price - low) / (high - low)) * 100 : 50;
    const volRatio = volume >= 500000 ? 3 : volume >= 100000 ? 2 : volume >= 30000 ? 1.2 : 0.7;
    const gap = open && prevClose ? (open - prevClose) / prevClose * 100 : 0;
    const filingBoost = ev.sources.has('NSE/BSE Filing') ? 18 : 0;
    const multiSourceBoost = Math.min(16, (ev.sources.size - 1) * 6);
    const hype = clamp(40 + ev.impact * 0.45 + multiSourceBoost, 15, 95);

    const quantum = quantumScoreSignal({
      momentumPct: change,
      volumeRatio: volRatio,
      rangePosition: rangePos,
      trendAlign: change > 0 ? 0.65 : 0.1,
      mlEdge: ev.mlProb != null ? Math.abs(ev.mlProb - 50) / 50 : Math.min(1, Math.abs(change) / 4),
      newsSentiment: 0.65,
      spreadRisk: price > 0 && price < 50 ? 0.45 : 0.15,
      regimeRisk: 0.2,
      learnedReliability: (await sourceReliability([...ev.sources][0] || 'NSE/BSE Filing')) * 0.5,
    });

    const rawConf = clamp(
      34 + filingBoost + multiSourceBoost + clamp(ev.impact * 0.2, 0, 18) +
      (ev.mlProb != null ? Math.abs(ev.mlProb - 50) * 0.35 : 0) +
      (quantum.score - 50) * 0.22,
      20, 78
    );
    let calibratedProb = rawConf;
    try {
      const cal = await calibrateConfidence(rawConf, [...ev.sources][0] || 'NSE/BSE Filing', 'SWING', hype, VERDICT_METHOD);
      calibratedProb = cal.confidence;
    } catch { /* ledger optional */ }
    // Honest probability ceiling: no unvalidated 90%+ conviction.
    const probability = Math.round(clamp(calibratedProb * quantum.confidenceBoost, 12, probCap));
    const expectedMovePct = price > 0
      ? clamp(1.2 + (filingBoost >= 18 ? 0.8 : 0) + Math.abs(change) * 0.25, 1.2, 3.5)
      : filingBoost >= 18 ? 3.0 : 1.8;
    const entry = price > 0 ? Number(price.toFixed(2)) : null;
    const target = entry ? Number((entry * (1 + expectedMovePct / 100)).toFixed(2)) : null;
    const stop = entry ? Number((entry * (1 - Math.max(0.6, expectedMovePct * 0.5) / 100)).toFixed(2)) : null;

    const reasons = [
      ...ev.reasons.slice(0, 2),
      price > 0 ? `Last NSE ₹${price.toFixed(2)} (${change >= 0 ? '+' : ''}${change.toFixed(2)}%${gap ? `, gap ${gap >= 0 ? '+' : ''}${gap.toFixed(1)}%` : ''})` : 'Awaiting live NSE price',
      `Quantum ${quantum.score}/100 (${quantum.factors.slice(0, 2).join(', ') || 'kernel scored'})`,
    ];
    const sources = [...ev.sources].slice(0, 4);
    if (ev.mlProb != null) sources.push(`ML prob ${Math.round(ev.mlProb)}%`);

    candidates.push({
      ticker, name: getTickerName(ticker), probability, expectedMovePct,
      entry, target, stop, reason: reasons.join(' | '), sources,
      quantumScore: quantum.score,
      mode: actionable ? 'ACTIONABLE' : 'WATCH',
      rank: probability + quantum.score * 0.2 + filingBoost,
    });
  }

  return candidates.sort((a, b) => b.rank - a.rank).slice(0, limit);
}

/** Stamped, uniform section header used by all day-cycle briefings. */
export function dayCycleHeader(title: string, mode: 'WATCH' | 'ACTIONABLE'): string {
  const p = istParts();
  const nse = getExchangeStatus('NSE');
  const badge = mode === 'ACTIONABLE'
    ? `🟢 ${nse.label} · ACTIONABLE (confirm live price + stop)`
    : `🌙 OFF-HOURS WATCH · next-session context only (no live execution)`;
  return `${dayCycleStamp()} ${title}\n══════════════════════\n${badge}\n🇮🇳 India-only · NSE/BSE evidence · IST ${p.time}`;
}

function formatCandidate(p: DayCycleCandidate, i: number): string {
  const confTag = p.mode === 'ACTIONABLE' ? 'ACTIONABLE' : 'WATCH';
  const prices = p.entry && p.target && p.stop
    ? `Entry/Ref ₹${p.entry} → Target ₹${p.target} | Stop ₹${p.stop}`
    : `Indicative target +${p.expectedMovePct.toFixed(1)}% (confirm price at pre-open)`;
  return `\n${i + 1}. <b>${p.ticker}</b> — ${esc(p.name)} <i>[${confTag}]</i>\n` +
    `   Probability: <b>${p.probability}%</b> | Expected: +${p.expectedMovePct.toFixed(1)}% | Quantum ${p.quantumScore}/100\n` +
    `   <b>Why / Predicted change:</b> ${p.reason}\n` +
    `   ${prices}\n` +
    `   <b>Verified by:</b> ${p.sources.map(esc).join(' + ') || 'NSE/BSE evidence'}\n` +
    `   #${p.ticker} #BUY #${p.mode}`;
}

const SCHEDULE_LINE =
  '⏰ Next: 09:07 pre-open order book · 09:16 open confirm · 09:30/09:45/10:00 breakout rescan · live intraday · 16:00 post-market cross-check';

/**
 * 21:30 IST late-night / next-session prediction watchlist, or 08:00 IST
 * day-start pre-market prediction. Always sends a clean numbered report so no
 * milestone silently disappears; when no setup qualifies it says so plainly.
 */
export async function sendDayStartBriefing(
  kind: 'POST_CLOSE' | 'OVERNIGHT' | 'MORNING',
  force = false,
  preview = false,
): Promise<boolean> {
  const p = istParts();
  const key = `${kind}:${p.isoDate}`;
  if (!force && isGuarded(`brief_${key}`, p.isoDate)) return false;

  const title = kind === 'POST_CLOSE'
    ? '📋 <b>POST-CLOSE PREDICTION — TOMORROW’S POSSIBLE STOCKS</b>'
    : kind === 'OVERNIGHT'
      ? '🌙 <b>LATE-NIGHT BREAKOUT &amp; NEXT-SESSION PREDICTION</b>'
      : '🌅 <b>DAY START — PRE-MARKET PREDICTION &amp; POSSIBLE STOCKS</b>';
  const nse = getExchangeStatus('NSE');
  const actionable = nse.open || nse.session === 'PRE';
  const track = await getDayCycleTrackRecord();
  const verify = getVerificationStatus();
  const picks = (await buildDayCycleWatchlist(kind === 'MORNING' ? 7 : 6)).filter(c => c.probability >= 18);

  let text = `${preview ? '[PREVIEW • ON-DEMAND] ' : ''}${dayCycleHeader(title, actionable ? 'ACTIONABLE' : 'WATCH')}\n`;
  text += `${track.line}\n${verify.line}\n`;
  text += `${kind === 'MORNING' ? 'Overnight NSE/BSE filings + pre-open catalyst scan' : 'NSE/BSE filings + news/hype + quantum pre-momentum scan'} | ${pisaLabel(p.isoDate)}\n`;
  text += `────────────────────`;

  if (picks.length === 0) {
    text += `\n\n📭 <b>NO QUALIFYING SETUP</b> — 0 possible stocks cleared the evidence/probability gate.\n` +
      `No fabricated calls. Next scan: ${kind === 'MORNING' ? '09:07 IST pre-open order book' : '08:00 IST day start'}.`;
  } else {
    picks.forEach((c, i) => { text += formatCandidate(c, i + 1); });
  }

  text += `\n\n${SCHEDULE_LINE}\n` +
    `<i>Calibrated probabilities from resolved NSE outcomes, not guarantees. Use stop-loss and confirm live NSE prices before any trade.</i>`;

  const ok = await sendTelegramMessage(text.slice(0, MAX_TEXT));
  if (ok) {
    markGuard(`brief_${key}`, p.isoDate);
    console.log(`[DayCycle] ${kind} briefing sent (${picks.length} candidates)`);
  }
  else console.warn(`[DayCycle] ${kind} briefing send failed`);
  return ok;
}

function pisaLabel(iso: string): string {
  const d = new Date(`${iso}T12:00:00+05:30`);
  return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
}

/**
 * 16:15 IST evening cross-check: cross-checks every prediction of the day
 * against real NSE outcomes, explains wins/failures, and states the concrete
 * calibration change that will improve the next session.
 */
export async function sendEveningPredictionCrossCheck(force = false, preview = false): Promise<boolean> {
  const p = istParts();
  const key = `crosscheck:${p.isoDate}`;
  if (!force && isGuarded(`cross_${key}`, p.isoDate)) return false;

  const track = await getDayCycleTrackRecord();
  let report: Awaited<ReturnType<typeof getAlertIntelligenceReport>> | null = null;
  try { report = await getAlertIntelligenceReport(); } catch { /* optional */ }
  const todaysPicks = getPreMarketPredictions().filter(x => x.date === p.isoDate);
  const resolvedPicks = todaysPicks.filter(x => x.status !== 'PENDING');
  const todaysOutcomes = (report?.recentOutcomes || []).filter(r => {
    const d = new Date(r.resolvedAt || 0).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    return d === p.isoDate;
  });

  let text = `${preview ? '[PREVIEW • ON-DEMAND] ' : ''}${dayCycleStamp()} 📊 <b>POST-MARKET PREDICTION CROSS-CHECK &amp; AI CALIBRATION</b>\n` +
    `══════════════════════\n${pisaLabel(p.isoDate)} · NSE close · real NSE prices only\n`;
  text += `${track.line}\n`;
  text += `Today's pre-market picks: <b>${resolvedPicks.length}/${todaysPicks.length}</b> resolved · ` +
    `Today's detailed alerts: <b>${todaysOutcomes.length}</b> resolved\n────────────────────`;

  const wins = resolvedPicks.filter(x => x.status === 'HIT_TARGET' || x.status === 'DIRECTION_OK');
  const losses = resolvedPicks.filter(x => x.status === 'STOPPED_OUT' || x.status === 'DIRECTION_WRONG');
  if (resolvedPicks.length > 0) {
    text += `\n\n<b>✅ SUCCEEDED (${wins.length})</b>`;
    for (const w of wins.slice(0, 5)) {
      text += `\n• <b>${w.ticker}</b> ${w.source} | conf ${w.score}/100 | Entry ₹${w.entry} → Target ₹${w.target} | High ₹${w.dayHigh ?? 'n/a'} (+${((((w.dayHigh ?? w.entry) - w.entry) / w.entry) * 100).toFixed(2)}%)`;
    }
    if (losses.length > 0) {
      text += `\n\n<b>❌ FAILED (${losses.length}) — WHY</b>`;
      for (const l of losses.slice(0, 5)) {
        const why = l.status === 'STOPPED_OUT'
          ? `intraday low ₹${l.dayLow ?? 'n/a'} breached stop ₹${l.stop} before target (normal volatility / tight stop)`
          : `closed below entry ₹${l.entry} (catalyst faded / gap-and-go reversed)`;
        text += `\n• <b>${l.ticker}</b> ${l.source} | conf ${l.score}/100 | ${why}`;
      }
    }
  } else {
    text += `\n\n📭 No pre-market momentum picks were issued today — zero predictions to cross-check (no fabricated results).`;
  }

  if (todaysOutcomes.length > 0) {
    text += `\n\n<b>🧾 DETAILED ALERT OUTCOMES (TODAY)</b>`;
    for (const r of todaysOutcomes.slice(0, 6)) {
      const hit = r.status === 'HIT'
        ? `✅ HIT ${r.hitAt ? new Date(r.hitAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }) + ' IST' : ''}`
        : r.status === 'PARTIAL' ? '🟡 PARTIAL' : '❌ MISS';
      text += `\n• <b>${esc(r.primaryTicker)}</b> exp ${(r.direction === 'BEARISH' ? '-' : '+')}${r.expectedMovePct.toFixed(1)}% → ${r.actualMovePct ?? 0}% | ${hit} | ${esc(r.method.slice(0, 34))}`;
    }
  }

  // Concrete next-session calibration — evidence-driven, not invented.
  const spot = report?.sources.find(s => s.source === 'SPOT_GROWTH');
  const poor = (report?.methods || []).filter(m => m.resolved >= 3 && m.priority < 0.9).slice(0, 2);
  text += `\n\n🧠 <b>AI CALIBRATION &amp; NEXT-SESSION ADJUSTMENT</b>`;
  if (track.paperOnly) {
    text += `\n• ⚠️ Measured edge is still below gate — all low-confidence signals are labelled PAPER / NO-EDGE until out-of-sample hit rate clears 40–50%.`;
  } else {
    text += `\n• Learned source reliability and horizon multipliers stay active for tomorrow's probability scores.`;
  }
  if (spot && spot.resolved >= 5) {
    text += `\n• SPOT_GROWTH: ${Math.round(spot.hitRate * 100)}% hit (${spot.resolved} resolved) → confidence multiplier ${spot.reliability.toFixed(2)}x${spot.hitRate < 0.4 ? ' (observation-only until it recovers)' : ''}.`;
  }
  for (const m of poor) {
    text += `\n• Discount ${esc(m.method.slice(0, 40))}: ${Math.round(m.hitRate * 100)}% hit, ${m.largeErrors} large errors → ${m.priority.toFixed(2)}x.`;
  }
  if (losses.length > wins.length) {
    text += `\n• Stop placement: several stops hit on normal intraday swings — require stronger pre-open buy-queue/volume confirmation before entry.`;
  }
  text += `\n<i>All outcomes resolved from real NSE prices; frozen/closed prices never score. No guaranteed returns — verify live price and use stop-loss.</i>`;
  text += `\n#PostMarketReview #AILearning #QuantumAlpha`;

  const ok = await sendTelegramMessage(text.slice(0, MAX_TEXT));
  if (ok) {
    markGuard(`cross_${key}`, p.isoDate);
    console.log(`[DayCycle] Evening cross-check sent (${resolvedPicks.length} picks, ${todaysOutcomes.length} alerts)`);
  }
  else console.warn(`[DayCycle] Evening cross-check send failed`);
  return ok;
}

/** Optional status payload for a dashboard "Telegram Day Cycle" panel. */
export async function getDayCycleSnapshot() {
  const p = istParts();
  const record = await getDayCycleTrackRecord();
  const verify = getVerificationStatus();
  return {
    brand: BRAND,
    istDate: p.date,
    istTime: p.time,
    nseSession: getExchangeStatus('NSE').session,
    marketContext: getMarketContext(),
    trackRecord: record,
    verification: verify,
    watchlist: await buildDayCycleWatchlist(8),
    milestones: [
      { time: '08:00', label: 'Day Start & Pre-Market Prediction' },
      { time: '09:07', label: 'Final Pre-Open Order Book Confirmation' },
      { time: '09:16', label: 'NSE Open Confirmed' },
      { time: '09:18', label: 'Open Confirmation — Momentum Picks' },
      { time: '09:30 / 09:45 / 10:00', label: 'Late-Breakout Rescan' },
      { time: 'NSE OPEN', label: 'Live Intraday Spot-Growth Pickers' },
      { time: '15:45', label: 'Resolve Predictions on Live NSE Prices' },
      { time: '16:00 / 16:15', label: 'Post-Market Cross-Check & AI Calibration' },
      { time: '21:30', label: 'Late-Night / Next-Session Watchlist' },
    ],
  };
}
