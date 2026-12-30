/**
 * Alert Intelligence + Source/Hype/Method Learning.
 *
 * Every detailed Telegram alert is recorded with its source(s), prediction
 * method, catalyst, expected direction/move, horizon, hype level and calibrated
 * confidence. During live NSE trading, 500ms price ticks track the FIRST time
 * the predicted move is hit (and first stop breach) with exact IST timestamps.
 * At the horizon, outcomes are graded by hit/miss severity (small-margin vs
 * large error) and used to learn which sources, hype patterns and prediction
 * methods deserve priority — and which should be discounted.
 *
 * No synthetic outcomes: unresolved or frozen/closed-market prices stay PENDING.
 */
import fs from 'fs/promises';
import path from 'path';
import { getExchangeStatus } from './exchangeHours';
import { clampConfidence } from './confidenceConfig';

export type AlertHorizon = 'INTRADAY' | 'SWING' | 'LONG_TERM';
export type AlertDirection = 'BULLISH' | 'BEARISH' | 'NEUTRAL';
export type AlertOutcome = 'HIT' | 'PARTIAL' | 'MISS';
export type ErrorSeverity = 'MINOR' | 'MODERATE' | 'LARGE';

export interface AlertSourceEvidence {
  name: string;
  url?: string;
  verificationScore?: number;
  headline?: string;
}

export interface AlertRecord {
  id: string;
  createdAt: number;
  resolveAt: number;
  tickers: string[];
  primaryTicker: string;
  source: string;
  sources: AlertSourceEvidence[];
  eventType: string;
  method: string;             // learned prediction way (source + eventType)
  horizon: AlertHorizon;
  direction: AlertDirection;
  entryPrice: number | null;
  expectedMovePct: number;
  targetPrice: number | null;
  stopPrice: number | null;
  confidence: number;
  rawConfidence: number;
  hypeScore: number;
  verificationScore: number;
  reasons: string[];
  risks: string[];
  mode: 'ACTIONABLE' | 'OFF_HOURS_WATCH';
  status: 'PENDING' | AlertOutcome;
  resolvedAt?: number;
  actualMovePct?: number;
  brier?: number;
  // Live intrabar tracking (exact hit time)
  hitAt?: number;
  hitPrice?: number;
  stopAt?: number;
  stopPriceHit?: number;
  maxFavorablePct?: number;
  maxAdversePct?: number;
  errorPct?: number;          // signed deviation from predicted target at resolution
  severity?: ErrorSeverity;
}

export interface SourceStats {
  source: string;
  total: number;
  resolved: number;
  hits: number;
  partials: number;
  misses: number;
  hitRate: number;
  avgMovePct: number;
  brier: number;
  reliability: number; // 0.35 .. 1.25 multiplier learned from outcomes
  updatedAt: number;
}

export interface MethodStats {
  method: string;
  resolved: number;
  hits: number;
  partials: number;
  misses: number;
  largeErrors: number;
  hitRate: number;
  avgAbsErrorPct: number;
  priority: number;      // 0.4 .. 1.3 — higher for reliable prediction ways
  updatedAt: number;
}

export interface AlertIntelligenceState {
  alerts: AlertRecord[];
  sourceStats: Record<string, SourceStats>;
  methodStats: Record<string, MethodStats>;
  horizonStats: Record<AlertHorizon, { resolved: number; hits: number; brierSum: number }>;
  hypeStats: Record<string, { resolved: number; hits: number; totalMove: number }>;
  calibration: { total: number; brierSum: number; logLossSum: number };
  updatedAt: number;
}

const STATE_FILE = path.join(process.cwd(), '.alert_intelligence.json');
const MAX_ALERTS = 1500;
let state: AlertIntelligenceState | null = null;
let loading: Promise<AlertIntelligenceState> | null = null;
let saving: Promise<void> | null = null;
let dirty = false;

function emptyState(): AlertIntelligenceState {
  return {
    alerts: [],
    sourceStats: {},
    methodStats: {},
    horizonStats: {
      INTRADAY: { resolved: 0, hits: 0, brierSum: 0 },
      SWING: { resolved: 0, hits: 0, brierSum: 0 },
      LONG_TERM: { resolved: 0, hits: 0, brierSum: 0 },
    },
    hypeStats: {},
    calibration: { total: 0, brierSum: 0, logLossSum: 0 },
    updatedAt: Date.now(),
  };
}

async function load(): Promise<AlertIntelligenceState> {
  if (state) return state;
  if (loading) return loading;
  loading = (async () => {
    try {
      const raw = await fs.readFile(STATE_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<AlertIntelligenceState>;
      const base = emptyState();
      state = {
        ...base,
        ...parsed,
        horizonStats: { ...base.horizonStats, ...(parsed.horizonStats || {}) },
        sourceStats: parsed.sourceStats || {},
        methodStats: parsed.methodStats || {},
        hypeStats: parsed.hypeStats || {},
        calibration: { ...base.calibration, ...(parsed.calibration || {}) },
        alerts: Array.isArray(parsed.alerts) ? parsed.alerts : [],
      };
    } catch {
      state = emptyState();
    }
    loading = null;
    return state!;
  })();
  return loading;
}

async function persist(): Promise<void> {
  dirty = true;
  if (saving) return saving;
  saving = (async () => {
    // Re-write until no mutations landed during the in-flight write (500ms hit
    // tracking and alert resolution can overlap).
    while (dirty) {
      dirty = false;
      const s = await load();
      const tmp = STATE_FILE + '.tmp';
      await fs.writeFile(tmp, JSON.stringify(s), 'utf-8');
      await fs.rename(tmp, STATE_FILE);
    }
  })().finally(() => { saving = null; });
  return saving;
}

export async function getSourceReliability(source: string): Promise<SourceStats | null> {
  const s = await load();
  const st = s.sourceStats[source];
  return st ? { ...st } : null;
}

const DEDUPE_WINDOW_MS = 2 * 60 * 60 * 1000;

function storyHeadlineKey(alert: Pick<AlertRecord, 'sources' | 'source'>): string {
  return (alert.sources?.[0]?.headline || alert.source || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 64);
}

/**
 * Persisted dedupe: same Indian ticker + direction + event + story within 2h.
 * Prevents duplicate Telegram alerts and duplicate outcome rows across restarts.
 */
export async function hasRecentAlert(
  ticker: string,
  eventType: string,
  direction: AlertDirection,
  _headline?: string,
): Promise<boolean> {
  const s = await load();
  const now = Date.now();
  // Same ticker + direction + event burst within 2h, regardless of outlet phrasing
  // (different papers headline the same catalyst differently).
  return s.alerts.some(a =>
    a.primaryTicker === ticker &&
    a.direction === direction &&
    a.eventType === eventType &&
    now - a.createdAt < DEDUPE_WINDOW_MS &&
    (a.status === 'PENDING' || (a.resolvedAt || 0) > now - DEDUPE_WINDOW_MS),
  );
}

/** Calibrate confidence using measured source reliability, method priority and hype. */
export async function calibrateConfidence(
  rawConfidence: number,
  source: string,
  horizon: AlertHorizon,
  hypeScore = 0,
  method?: string,
): Promise<{ confidence: number; reliability: number; priority: number; note: string }> {
  const s = await load();
  const src = s.sourceStats[source];
  const prior = 8;
  const reliability = src && src.resolved > 0
    ? Math.max(0.35, Math.min(1.25, (src.hitRate * src.resolved + 0.55 * prior) / (src.resolved + prior) * 1.4))
    : 1.0;
  const m = method ? s.methodStats[method] : undefined;
  const priority = m && m.resolved >= 5
    ? Math.max(0.4, Math.min(1.3, (m.hitRate * m.resolved + 0.55 * 10) / (m.resolved + 10) * 1.4 - m.largeErrors / m.resolved * 0.15))
    : 1.0;
  const h = s.horizonStats[horizon];
  const horizonMult = h && h.resolved >= 10 ? Math.max(0.6, Math.min(1.15, h.hits / h.resolved / 0.5)) : 1.0;
  const hypeMult = hypeScore >= 85 ? 0.85 : 1.0;
  const confidence = clampConfidence(rawConfidence * reliability * priority * horizonMult * hypeMult);
  const note = src && src.resolved >= 5
    ? `${source}: ${src.resolved} resolved, ${Math.round(src.hitRate * 100)}% hit, reliability ${reliability.toFixed(2)}x${m && m.resolved >= 5 ? `, method priority ${priority.toFixed(2)}x` : ''}`
    : `${source}: calibrating (${src?.resolved || 0} resolved)`;
  return { confidence, reliability, priority, note };
}

export async function recordAlert(
  input: Omit<AlertRecord, 'id' | 'createdAt' | 'resolveAt' | 'status' | 'targetPrice' | 'stopPrice' | 'method'> & {
    horizonMinutes?: number;
    method?: string;
  },
): Promise<AlertRecord> {
  const s = await load();
  const now = Date.now();
  const duplicate = s.alerts.find(a =>
    a.primaryTicker === input.primaryTicker &&
    a.direction === input.direction &&
    a.eventType === input.eventType &&
    a.mode === input.mode &&
    now - a.createdAt < DEDUPE_WINDOW_MS &&
    (a.status === 'PENDING' || (a.resolvedAt || 0) > now - DEDUPE_WINDOW_MS),
  );
  if (duplicate) return duplicate;
  const horizonMinutes = input.horizonMinutes ?? (input.horizon === 'INTRADAY' ? 120 : input.horizon === 'SWING' ? 2880 : 10080);
  const expected = Math.abs(input.expectedMovePct);
  const dirSign = input.direction === 'BEARISH' ? -1 : 1;
  const entry = input.entryPrice;
  const rec: AlertRecord = {
    ...input,
    method: input.method || `${input.source}|${input.eventType}`,
    id: `al-${now}-${input.primaryTicker}-${Math.random().toString(36).slice(2, 6)}`,
    createdAt: now,
    resolveAt: now + horizonMinutes * 60 * 1000,
    targetPrice: input.direction !== 'NEUTRAL' && entry && entry > 0 ? Number((entry * (1 + dirSign * expected / 100)).toFixed(2)) : null,
    stopPrice: input.direction !== 'NEUTRAL' && entry && entry > 0 ? Number((entry * (1 - dirSign * Math.max(0.4, expected * 0.5) / 100)).toFixed(2)) : null,
    maxFavorablePct: 0,
    maxAdversePct: 0,
    status: 'PENDING',
  };
  s.alerts.unshift(rec);
  if (s.alerts.length > MAX_ALERTS) s.alerts.length = MAX_ALERTS;
  await persist();
  return rec;
}

function brier(predictedProb: number, outcome: number): number {
  const p = Math.max(0, Math.min(1, predictedProb / 100));
  return (p - outcome) ** 2;
}

function istTime(ts?: number): string {
  if (!ts) return 'N/A';
  return new Date(ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });
}

/**
 * Called on each live NSE quote tick to record exact first-hit / stop times.
 * Only live prices while NSE is open qualify — frozen closes never count.
 */
export async function trackAlertPrices(
  getPrice: (ticker: string) => number | null,
  now = Date.now(),
): Promise<{ tracked: number; newHits: AlertRecord[] }> {
  const nse = getExchangeStatus('NSE');
  if (!nse.open) return { tracked: 0, newHits: [] };
  const s = await load();
  const pending = s.alerts.filter(a => a.status === 'PENDING' && a.direction !== 'NEUTRAL' && a.entryPrice && a.entryPrice > 0);
  if (pending.length === 0) return { tracked: 0, newHits: [] };
  const newHits: AlertRecord[] = [];
  let tracked = 0;
  for (const rec of pending) {
    const price = getPrice(rec.primaryTicker);
    if (!price || price <= 0) continue;
    const dirSign = rec.direction === 'BEARISH' ? -1 : 1;
    const signed = (price - rec.entryPrice!) / rec.entryPrice! * 100;
    const favorable = signed * dirSign;
    rec.maxFavorablePct = Math.max(rec.maxFavorablePct ?? 0, favorable);
    rec.maxAdversePct = Math.min(rec.maxAdversePct ?? 0, -Math.max(0, -favorable));
    let isNewHit = false;
    if (rec.hitAt == null && favorable >= Math.abs(rec.expectedMovePct)) {
      rec.hitAt = now;
      rec.hitPrice = price;
      isNewHit = true;
    }
    const stopPct = Math.max(0.4, Math.abs(rec.expectedMovePct) * 0.5);
    if (rec.stopAt == null && favorable <= -stopPct) {
      rec.stopAt = now;
      rec.stopPriceHit = price;
    }
    tracked++;
    if (isNewHit) newHits.push(rec);
  }
  if (tracked > 0) await persist();
  return { tracked, newHits };
}

/** Detailed Telegram confirmation when a predicted move is hit (exact IST time). */
export async function formatHitConfirmation(rec: AlertRecord): Promise<string> {
  const mins = rec.hitAt ? Math.max(0, (rec.hitAt - rec.createdAt) / 60000) : 0;
  const { sendTelegramMessage } = await import('./newsTelegram');
  const text = [
    `🎯 <b>PREDICTION HIT · ${rec.primaryTicker}</b>`,
    `<b>Method:</b> ${rec.method.replace(/&/g, '&amp;').replace(/</g, '&lt;')}`,
    `<b>Direction:</b> ${rec.direction} | Predicted: ${(rec.direction === 'BEARISH' ? '-' : '+')}${rec.expectedMovePct.toFixed(1)}% | Confirmed: ${(rec.direction === 'BEARISH' ? '-' : '+')}${Math.abs(rec.maxFavorablePct ?? rec.expectedMovePct).toFixed(2)}%`,
    `<b>Entry ₹${rec.entryPrice} → Hit ₹${rec.hitPrice}</b> at <b>${istTime(rec.hitAt)} IST</b> (${mins.toFixed(1)} min after alert)`,
    `Horizon: ${rec.horizon} | Hype: ${rec.hypeScore}/100 | Priority raised for this method as outcomes resolve.`,
  ].join('\n');
  await sendTelegramMessage(text).catch(() => {});
  return text;
}

function severityOf(favorable: number, expected: number, adverse: number): ErrorSeverity {
  if (favorable >= expected * 0.75) return 'MINOR';
  const shortfall = expected - favorable;
  if (shortfall <= 0.8 && adverse >= -0.6) return 'MINOR';
  if (shortfall >= 2.0 || adverse <= -2.0) return 'LARGE';
  return 'MODERATE';
}

function updateStats(s: AlertIntelligenceState, rec: AlertRecord, outcome: AlertOutcome, actualMovePct: number, score: number): void {
  const src = s.sourceStats[rec.source] || {
    source: rec.source, total: 0, resolved: 0, hits: 0, partials: 0, misses: 0,
    hitRate: 0, avgMovePct: 0, brier: 0, reliability: 1, updatedAt: 0,
  };
  src.total++;
  src.resolved++;
  if (outcome === 'HIT') src.hits++;
  else if (outcome === 'PARTIAL') src.partials++;
  else src.misses++;
  src.hitRate = (src.hits + src.partials * 0.5) / src.resolved;
  src.avgMovePct = (src.avgMovePct * (src.resolved - 1) + actualMovePct) / src.resolved;
  src.brier = (src.brier * (src.resolved - 1) + score) / src.resolved;
  src.reliability = Math.max(0.35, Math.min(1.25, (src.hitRate * src.resolved + 0.55 * 8) / (src.resolved + 8) * 1.4));
  src.updatedAt = Date.now();
  s.sourceStats[rec.source] = src;

  const m = s.methodStats[rec.method] || {
    method: rec.method, resolved: 0, hits: 0, partials: 0, misses: 0,
    largeErrors: 0, hitRate: 0, avgAbsErrorPct: 0, priority: 1, updatedAt: 0,
  };
  m.resolved++;
  if (outcome === 'HIT') m.hits++;
  else if (outcome === 'PARTIAL') m.partials++;
  else m.misses++;
  if (rec.severity === 'LARGE') m.largeErrors++;
  m.hitRate = (m.hits + m.partials * 0.5) / m.resolved;
  m.avgAbsErrorPct = (m.avgAbsErrorPct * (m.resolved - 1) + Math.abs(rec.errorPct ?? 0)) / m.resolved;
  m.priority = Math.max(0.4, Math.min(1.3, (m.hitRate * m.resolved + 0.55 * 10) / (m.resolved + 10) * 1.4 - m.largeErrors / m.resolved * 0.15));
  m.updatedAt = Date.now();
  s.methodStats[rec.method] = m;

  const h = s.horizonStats[rec.horizon];
  h.resolved++;
  if (outcome === 'HIT') h.hits++;
  h.brierSum += score;

  const bucket = rec.hypeScore >= 80 ? 'HIGH_HYPE' : rec.hypeScore >= 50 ? 'MEDIUM_HYPE' : 'LOW_HYPE';
  const hs = s.hypeStats[bucket] || { resolved: 0, hits: 0, totalMove: 0 };
  hs.resolved++;
  if (outcome === 'HIT') hs.hits++;
  hs.totalMove += actualMovePct;
  s.hypeStats[bucket] = hs;

  s.calibration.total++;
  s.calibration.brierSum += score;
  s.calibration.logLossSum += -(outcome === 'HIT' ? Math.log(Math.max(1e-6, rec.confidence / 100)) : Math.log(1 - Math.max(1e-6, rec.confidence / 100)));
}

/** Resolve PENDING alerts ONLY with real NSE price evidence after their horizon. */
export async function resolveDueAlerts(getPrice: (ticker: string) => number | null): Promise<{
  resolved: number;
  bySource: Record<string, { hit: number; miss: number }>;
  resolvedRecords: AlertRecord[];
}> {
  const nse = getExchangeStatus('NSE');
  if (!nse.open && nse.session !== 'POST') return { resolved: 0, bySource: {}, resolvedRecords: [] };
  const s = await load();
  const now = Date.now();
  let resolved = 0;
  const bySource: Record<string, { hit: number; miss: number }> = {};
  const resolvedRecords: AlertRecord[] = [];

  for (const rec of s.alerts) {
    if (rec.status !== 'PENDING' || rec.direction === 'NEUTRAL' || now < rec.resolveAt) continue;
    const price = getPrice(rec.primaryTicker);
    if (!price || price <= 0) continue;
    if (!rec.entryPrice || rec.entryPrice <= 0) continue;
    const signed = (price - rec.entryPrice) / rec.entryPrice * 100;
    const dirSign = rec.direction === 'BEARISH' ? -1 : 1;
    const favorable = signed * dirSign;
    const expected = Math.max(0.5, Math.abs(rec.expectedMovePct));
    const worstAdverse = Math.min(rec.maxAdversePct ?? 0, -Math.max(0, -favorable));
    const outcome: AlertOutcome = rec.hitAt != null || favorable >= expected * 0.75 ? 'HIT'
      : favorable >= expected * 0.25 ? 'PARTIAL' : 'MISS';
    rec.errorPct = Number((favorable - expected).toFixed(2));
    rec.severity = severityOf(favorable, expected, worstAdverse);
    const score = brier(rec.confidence, outcome === 'HIT' ? 1 : outcome === 'PARTIAL' ? 0.5 : 0);
    rec.status = outcome;
    rec.resolvedAt = now;
    rec.actualMovePct = Number(signed.toFixed(2));
    rec.brier = Number(score.toFixed(4));
    rec.maxAdversePct = Number(worstAdverse.toFixed(2));
    updateStats(s, rec, outcome, signed, score);
    resolved++;
    resolvedRecords.push(rec);
    if (!bySource[rec.source]) bySource[rec.source] = { hit: 0, miss: 0 };
    if (outcome === 'HIT') bySource[rec.source].hit++;
    else bySource[rec.source].miss++;
  }
  if (resolved > 0) {
    s.updatedAt = now;
    await persist();
  }
  return { resolved, bySource, resolvedRecords };
}

export async function getAlertIntelligenceReport() {
  const s = await load();
  const pending = s.alerts.filter(a => a.status === 'PENDING');
  const resolved = s.alerts.filter(a => a.status !== 'PENDING');
  const sources = Object.values(s.sourceStats).sort((a, b) =>
    (b.hitRate * Math.min(1, b.resolved / 10)) - (a.hitRate * Math.min(1, a.resolved / 10))
  );
  const methods = Object.values(s.methodStats).sort((a, b) =>
    (b.priority * Math.min(1, b.resolved / 8)) - (a.priority * Math.min(1, a.resolved / 8))
  );
  return {
    updatedAt: s.updatedAt,
    totalAlerts: s.alerts.length,
    pending: pending.length,
    resolved: resolved.length,
    overallHitRate: resolved.length ? resolved.filter(a => a.status === 'HIT').length / resolved.length : 0,
    avgBrier: s.calibration.total ? s.calibration.brierSum / s.calibration.total : null,
    avgLogLoss: s.calibration.total ? s.calibration.logLossSum / s.calibration.total : null,
    sources,
    methods,
    horizonStats: s.horizonStats,
    hypeStats: s.hypeStats,
    recentAlerts: s.alerts.slice(0, 30),
    recentOutcomes: resolved.slice(0, 30),
    largeMisses: resolved.filter(a => a.severity === 'LARGE').slice(0, 20),
  };
}

export interface ExpectedMoveCalibration {
  sample: number;
  medianFavorablePct: number;
  p75FavorablePct: number;
}

/**
 * Measured target distribution from resolved directional alerts at this horizon.
 * Only real live NSE outcomes contribute — never synthetic or frozen prices.
 */
export async function getExpectedMoveCalibration(horizon: AlertHorizon): Promise<ExpectedMoveCalibration> {
  const s = await load();
  const favorableValues = (list: AlertRecord[]): number[] => list
    .filter(a => a.status !== 'PENDING' && a.direction !== 'NEUTRAL' && a.entryPrice && a.entryPrice > 0)
    .map(a => {
      const dirSign = a.direction === 'BEARISH' ? -1 : 1;
      const finalFav = a.actualMovePct != null ? a.actualMovePct * dirSign : 0;
      return Math.max(0, a.maxFavorablePct ?? 0, finalFav);
    })
    .filter(v => v > 0 && v < 20)
    .sort((a, b) => a - b);

  let vals = favorableValues(s.alerts.filter(a => a.horizon === horizon));
  if (vals.length < 3) vals = favorableValues(s.alerts);
  if (vals.length === 0) return { sample: 0, medianFavorablePct: 0, p75FavorablePct: 0 };
  const at = (q: number) => vals[Math.min(vals.length - 1, Math.floor(q * vals.length))];
  return {
    sample: vals.length,
    medianFavorablePct: Number(at(0.5).toFixed(2)),
    p75FavorablePct: Number(at(0.75).toFixed(2)),
  };
}

/** Remove repeated rows for the same ticker/event/direction in a 2h burst and rebuild stats. */
export async function pruneDuplicateAlerts(): Promise<{ before: number; after: number }> {
  const s = await load();
  const before = s.alerts.length;
  const groups = new Map<string, AlertRecord[]>();
  for (const a of s.alerts) {
    // Same catalyst burst, regardless of outlet headline phrasing.
    const key = `${a.primaryTicker}|${a.direction}|${a.eventType}|${a.mode}`;
    const list = groups.get(key) || [];
    list.push(a);
    groups.set(key, list);
  }
  const kept: AlertRecord[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => {
      // Prefer resolved records (they carry evidence) then earliest.
      const ar = a.status === 'PENDING' ? 0 : 1;
      const br = b.status === 'PENDING' ? 0 : 1;
      return br - ar || a.createdAt - b.createdAt;
    });
    const window: AlertRecord[] = [];
    for (const rec of list) {
      const first = window[0];
      if (first && rec.createdAt - first.createdAt >= DEDUPE_WINDOW_MS) {
        // keep best record from the completed burst window
        kept.push(pickBestBurstRecord(window));
        window.length = 0;
      }
      window.push(rec);
    }
    if (window.length) kept.push(pickBestBurstRecord(window));
  }
  kept.sort((a, b) => b.createdAt - a.createdAt);
  s.alerts = kept;
  rebuildStatsFromAlertsSync(s);
  await persist();
  return { before, after: kept.length };
}

function pickBestBurstRecord(records: AlertRecord[]): AlertRecord {
  const resolved = records.find(r => r.status !== 'PENDING');
  if (resolved) {
    // Merge hit evidence from any duplicate that observed a hit.
    const hit = records.find(r => r.hitAt != null);
    if (hit && resolved.hitAt == null) {
      resolved.hitAt = hit.hitAt; resolved.hitPrice = hit.hitPrice;
    }
    resolved.maxFavorablePct = Math.max(...records.map(r => r.maxFavorablePct ?? 0));
    resolved.maxAdversePct = Math.min(...records.map(r => r.maxAdversePct ?? 0));
    return resolved;
  }
  return records[0];
}

function rebuildStatsFromAlertsSync(s: AlertIntelligenceState): void {
  const base = emptyState();
  s.sourceStats = {};
  s.methodStats = {};
  s.horizonStats = base.horizonStats;
  s.hypeStats = {};
  s.calibration = base.calibration;
  for (const rec of [...s.alerts].reverse()) {
    if (rec.status === 'PENDING') continue;
    const outcome = rec.status as AlertOutcome;
    const score = rec.brier ?? brier(rec.confidence, outcome === 'HIT' ? 1 : outcome === 'PARTIAL' ? 0.5 : 0);
    updateStats(s, rec, outcome, rec.actualMovePct ?? 0, score);
  }
  s.updatedAt = Date.now();
}

export async function resetAlertIntelligence(): Promise<void> {
  state = emptyState();
  await persist();
}
