/**
 * Builds rich, evidence-backed Telegram alerts (catalyst, hype, expected move,
 * target/stop, multi-source confirmation, intraday/swing/long-term context and
 * learned source reliability) and records each alert for outcome-based learning.
 */
import { getExchangeStatus } from './exchangeHours';
import { getMarketBadge, isIndianTicker, tickerToYahoo } from './marketConfig';
import { getAllCachedQuotes, getMarketContext, type QuoteEntry } from './quoteFetcher';
import { calibrateConfidence, getAlertIntelligenceReport, getExpectedMoveCalibration, recordAlert, type AlertDirection, type AlertHorizon, type AlertRecord, type AlertSourceEvidence } from './alertIntelligence';

export interface DetailedAlertInput {
  headline: string;
  summary?: string;
  tickers: string[];
  source: string;
  sources?: AlertSourceEvidence[];
  eventType?: string;
  horizon?: AlertHorizon;
  direction?: AlertDirection;
  expectedMovePct?: number;
  rawConfidence?: number;
  hypeScore?: number;
  verificationScore?: number;
  reasons?: string[];
  risks?: string[];
  llmReasoning?: string;
  llmExpectedMovementPct?: string;
  sentimentHint?: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  alertKind?: 'NEWS' | 'INTRADAY_PICK' | 'AI_CANDIDATE' | 'LONG_TERM';
  model?: string;
  probability?: number;
  method?: string;
  name?: string;
  url?: string;
  horizonMinutes?: number;
}

function esc(s: string): string {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function parsePct(s?: string): number | null {
  if (!s) return null;
  const m = /(-?\d+(?:\.\d+)?)\s*%?/.exec(s);
  return m ? Number(m[1]) : null;
}

/** Evidence-based tape read from real cached NSE OHLC — no fabricated patterns. */
function derivePriceAction(quote: QuoteEntry | undefined, direction: AlertDirection): string[] {
  if (!quote || !(quote.price > 0)) return ['Live NSE OHLC not yet cached — tape read pending next quote tick'];
  const { price, high, low, open, prevClose, changePercent, volume } = quote;
  const out: string[] = [];
  const chg = changePercent ?? (prevClose ? (price - prevClose) / prevClose * 100 : null);
  const gap = open && prevClose ? (open - prevClose) / prevClose * 100 : null;
  const rangePos = high && low && high > low ? (price - low) / (high - low) * 100 : null;
  out.push(`Momentum: ${chg != null ? `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}% day` : 'n/a'}${gap != null ? ` | gap ${gap >= 0 ? '+' : ''}${gap.toFixed(2)}%` : ''} | range position ${rangePos != null ? `${rangePos.toFixed(0)}% of day high-low` : 'n/a'}`);

  let shape = 'Intraday range developing';
  if (high && low && high > low) {
    const body = open ? Math.abs(price - open) / (high - low) : 0;
    const upperWick = (high - Math.max(price, open || price)) / (high - low);
    const lowerWick = (Math.min(price, open || price) - low) / (high - low);
    if (rangePos != null && rangePos >= 85 && body > 0.45) shape = 'Buyer breakout — holding near day high (strong close)';
    else if (rangePos != null && rangePos <= 15 && body > 0.45) shape = 'Seller breakdown — pinned near day low (weak close)';
    else if (lowerWick > 0.35) shape = 'Lower-wick rejection — buyers defending lows';
    else if (upperWick > 0.35) shape = 'Upper-wick rejection — sellers capping rally';
    else shape = body > 0.5 ? (price >= (open || price) ? 'Broad bullish body' : 'Broad bearish body') : 'Tight / indecisive body (range-bound)';
  }
  out.push(`Chart shape: ${shape}`);

  const aligned = direction === 'BULLISH' ? (rangePos ?? 50) >= 55 : direction === 'BEARISH' ? (rangePos ?? 50) <= 45 : null;
  const pressure = rangePos == null ? 'tape unconfirmed'
    : aligned === true ? (direction === 'BULLISH' ? 'buyers in control (aligns with call)' : 'sellers in control (aligns with call)')
      : aligned === false ? 'counter-pressure — wait for confirmation before entry'
        : 'balanced two-way flow';
  out.push(`Buyer/seller pressure: ${pressure}${volume ? ` | volume ${volume.toLocaleString('en-IN')}` : ''}`);
  return out;
}

function classifyHorizon(eventType: string, headline: string): AlertHorizon {
  const t = `${eventType} ${headline}`.toUpperCase();
  if (/LONG.TERM|ACQUISITION|MERGER|PROMOTER|DEBT_REDUCTION|FUND_RAISING|ANNUAL|FY\d\d/.test(t)) return 'LONG_TERM';
  if (/ORDER_WIN|EARNINGS|FDA|CORPORATE_ACTION|TURNAROUND|DIVIDEND|RESULT/.test(t)) return 'SWING';
  return 'INTRADAY';
}

function defaultMethod(sourceKey: string, eventType: string, sourceCount: number): string {
  if (sourceCount >= 2) return `MULTI_SOURCE_NEWS|${eventType}`;
  const first = sourceKey.split(' + ')[0] || 'NEWS_WIRE';
  const family = first.replace(/^\[ALPHA\]\s*/i, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 28);
  return `${family}|${eventType}`;
}

function computeHype(input: DetailedAlertInput): number {
  const h = (input.headline || '').toUpperCase();
  let score = clamp((input.verificationScore ?? 40) * 0.55 + (Number(input.rawConfidence ?? 55)) * 0.35, 10, 100);
  if (/BREAKING|URGENT|JUST IN|SURGE|JUMP|SPIKE|RECORD|MASSIVE|MULTIYEAR|ALL.TIME HIGH|CIRCUIT/.test(h)) score += 14;
  if (/ORDER WIN|WORTH|CRORE|₹\d|RS\s*\d/i.test(h)) score += 8;
  const srcCount = (input.sources?.length || 1);
  score += clamp((srcCount - 1) * 7, 0, 14);
  return Math.round(clamp(score, 0, 100));
}

export async function buildDetailedAlert(input: DetailedAlertInput): Promise<{ text: string; record: AlertRecord } | null> {
  const tickers = Array.from(new Set((input.tickers || []).filter(t => isIndianTicker(t))));
  if (tickers.length === 0) return null;

  const nse = getExchangeStatus('NSE');
  const actionable = nse.open || nse.session === 'PRE';
  const mode: AlertRecord['mode'] = actionable ? 'ACTIONABLE' : 'OFF_HOURS_WATCH';
  const eventType = input.eventType || 'ANNOUNCEMENT';
  const horizon = input.horizon || classifyHorizon(eventType, input.headline);
  const direction: AlertDirection = input.direction
    || (input.sentimentHint === 'BEARISH' ? 'BEARISH'
      : input.sentimentHint === 'BULLISH' ? 'BULLISH' : 'NEUTRAL');
  const primary = tickers[0];
  const ySym = tickerToYahoo(primary);
  const quotes = getAllCachedQuotes();
  const quote = quotes[ySym] || quotes[primary];
  const price = quote?.price && quote.price > 0 ? quote.price : null;
  const mkt = getMarketContext();

  const sources: AlertSourceEvidence[] = input.sources?.length
    ? input.sources
    : [{ name: input.source, verificationScore: input.verificationScore, headline: input.headline }];
  const sourceKey = sources.map(s => s.name).sort().join(' + ');
  const hypeScore = input.hypeScore ?? computeHype(input);
  const verificationScore = input.verificationScore ?? Math.max(...sources.map(s => s.verificationScore ?? 40));

  const atrProxy = quote?.high && quote?.low && price
    ? Number(((quote.high - quote.low) / price * 100).toFixed(2)) : 0;
  const llmPct = parsePct(input.llmExpectedMovementPct);
  const baseExpected = Math.abs(input.expectedMovePct ?? llmPct ?? (1.1 + (verificationScore / 100) * 2.4 + (hypeScore / 100) * 1.2));
  // Bound predictions by measured outcomes and today's real NSE range: a 3-4%
  // intraday target on a large-cap produces repeated large misses.
  const learned = await getExpectedMoveCalibration(horizon);
  let expectedMovePct = baseExpected;
  if (learned.sample >= 5) {
    const evidenceCap = Math.max(0.6, learned.p75FavorablePct * 1.15);
    expectedMovePct = Math.min(expectedMovePct, evidenceCap);
  } else {
    expectedMovePct = Math.min(expectedMovePct, 2.2);
  }
  if (atrProxy > 0 && horizon === 'INTRADAY') {
    expectedMovePct = Math.min(expectedMovePct, Math.max(0.6, atrProxy * 1.1));
  }
  expectedMovePct = clamp(Number(expectedMovePct.toFixed(2)), 0.4, 9);
  const rawConfidence = clamp(input.rawConfidence ?? (42 + verificationScore * 0.35 + hypeScore * 0.15), 20, 90);
  const method = input.method || defaultMethod(sourceKey, eventType, sources.length);
  const cal = await calibrateConfidence(rawConfidence, sourceKey, horizon, hypeScore, method);
  const report = await getAlertIntelligenceReport();

  const record = await recordAlert({
    tickers,
    primaryTicker: primary,
    source: sourceKey,
    sources,
    eventType,
    horizon,
    direction,
    entryPrice: price,
    expectedMovePct,
    confidence: cal.confidence,
    rawConfidence,
    method,
    hypeScore,
    verificationScore,
    reasons: (input.reasons || []).slice(0, 6),
    risks: (input.risks || []).slice(0, 4),
    mode,
    horizonMinutes: input.horizonMinutes,
  });

  // ---- Compose detailed Telegram HTML (< 4096 chars) ----
  const dirSign = direction === 'BEARISH' ? -1 : 1;
  const directional = direction !== 'NEUTRAL';
  const target = directional && price ? (price * (1 + dirSign * expectedMovePct / 100)).toFixed(2) : 'N/A';
  const stop = directional && price ? (price * (1 - dirSign * Math.max(0.4, expectedMovePct * 0.5) / 100)).toFixed(2) : 'N/A';
  const badge = getMarketBadge(primary);
  const countdown = mode === 'ACTIONABLE' ? '🟢 LIVE ACTIONABLE' : `👀 OFF-HOURS WATCH (NSE ${nse.session})`;
  const dirLabel = direction === 'BEARISH' ? '🔴 BEARISH' : direction === 'BULLISH' ? '🟢 BULLISH' : '⚪ NEUTRAL';
  const horizonLabel = horizon === 'INTRADAY' ? 'Intraday (2h)' : horizon === 'SWING' ? 'Swing (2–5 days)' : 'Long-term (1–3 wks)';
  const timeIST = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });

  const lines: string[] = [];
  const kindTitle = input.alertKind === 'INTRADAY_PICK' ? 'INTRADAY PICK'
    : input.alertKind === 'AI_CANDIDATE' ? 'AI CANDIDATE'
      : input.alertKind === 'LONG_TERM' ? 'LONG-TERM THESIS' : 'DETAILED ALERT';
  lines.push(`🧠 <b>QUANTUM ALPHA · ${kindTitle}</b>`);
  lines.push(`[${badge} NSE/BSE] ${dirLabel} | <b>${esc(tickers.join(', '))}${input.name ? ` (${esc(input.name)})` : ''}</b> | ${cal.confidence}% calibrated`);
  lines.push(`<b>Mode:</b> ${countdown} | ${horizonLabel} | ${esc(eventType.replace(/_/g, ' '))}`);
  lines.push(`────────────────────`);
  lines.push(`<b>📌 EXPECTED MOVE</b>`);
  lines.push(`Entry/Last: ${price ? `₹${price.toFixed(2)}` : 'N/A'} | Target: ₹${target} | Stop: ₹${stop}`);
  lines.push(`Expected: ${directional ? `${dirSign > 0 ? '+' : ''}${(dirSign * expectedMovePct).toFixed(1)}%` : 'direction unresolved (watch only)'} | Hype: ${hypeScore}/100 | Source verify: ${verificationScore}/100`);
  if (input.probability != null) lines.push(`ML up-probability: ${input.probability.toFixed(1)}%${input.model ? ` | Model: ${esc(input.model)}` : ''}`);
  lines.push(`────────────────────`);
  lines.push(`<b>🔍 REASON / HYPE / CATALYST</b>`);
  lines.push(`<b>Headline:</b> ${esc((input.headline || '').slice(0, 220))}`);
  if (input.llmReasoning) lines.push(`<b>AI Reason:</b> ${esc(input.llmReasoning.slice(0, 260))}`);
  else if (input.summary && input.summary !== input.headline) lines.push(`<b>Summary:</b> ${esc(input.summary.slice(0, 220))}`);
  if (input.reasons?.length) lines.push(`<b>Drivers:</b> ${input.reasons.slice(0, 3).map(esc).join(' | ').slice(0, 260)}`);
  if (input.risks?.length) lines.push(`<b>Risks:</b> ${input.risks.slice(0, 2).map(esc).join(' | ').slice(0, 180)}`);
  lines.push(`────────────────────`);
  lines.push(`<b>📡 MULTI-SOURCE EVIDENCE (${sources.length})</b>`);
  for (const s of sources.slice(0, 4)) {
    lines.push(`• ${esc(s.name)}${s.verificationScore != null ? ` (verify ${s.verificationScore})` : ''}`);
  }
  lines.push(`<b>Learned:</b> ${esc(cal.note)}`);
  lines.push(`────────────────────`);
  lines.push(`<b>📊 MARKET & HORIZON CONTEXT</b>`);
  lines.push(`NIFTY 50: ${mkt.niftyChangePct >= 0 ? '+' : ''}${mkt.niftyChangePct.toFixed(2)}% | Sensex: ${mkt.sensexChangePct >= 0 ? '+' : ''}${mkt.sensexChangePct.toFixed(2)}% | Intraday range: ${atrProxy}%`);
  for (const pa of derivePriceAction(quote, direction)) lines.push(pa);
  lines.push(`Intraday: ${mode === 'ACTIONABLE' ? 'live price/volume confirmation active' : 'no live execution — queue for next open'}`);
  lines.push(`Swing: ${horizon === 'SWING' ? 'primary horizon for this catalyst' : 'secondary watch (2–5 sessions)'}`);
  lines.push(`Long-term: ${horizon === 'LONG_TERM' ? 'primary horizon (1–3 weeks)' : 'confirm with sustained flows/results'}`);
  lines.push(`────────────────────`);
  lines.push(`<b>🧠 SELF-LEARNING</b>`);
  lines.push(`Overall: ${(report.overallHitRate * 100).toFixed(1)}% hit (${report.resolved} resolved) | Brier: ${report.avgBrier != null ? report.avgBrier.toFixed(3) : 'calibrating'}`);
  const hypeKey = hypeScore >= 80 ? 'HIGH_HYPE' : hypeScore >= 50 ? 'MEDIUM_HYPE' : 'LOW_HYPE';
  const hypeStat = report.hypeStats[hypeKey];
  lines.push(`Hype bucket ${hypeKey.replace('_HYPE', '')}: ${hypeStat && hypeStat.resolved > 0 ? `${Math.round(hypeStat.hits / hypeStat.resolved * 100)}% hit (${hypeStat.resolved} resolved)` : 'calibrating'}`);
  lines.push(`Outcome recorded → resolves on real NSE prices after horizon (never on frozen close).`);
  lines.push(`<i>IST ${timeIST} · ${esc(input.source || 'NSE/BSE')}</i>`);

  let text = lines.join('\n');
  if (text.length > 3900) text = text.slice(0, 3890) + '…';
  return { text, record };
}
