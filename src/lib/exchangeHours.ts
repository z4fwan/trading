export type ExchangeId = 'NSE' | 'US' | 'CRYPTO' | 'FOREX' | 'LSE' | 'TSE' | 'HKEX' | 'FWB';
export type ExchangeSession = 'PRE' | 'OPEN' | 'POST' | 'CLOSED';

export interface ExchangeStatus {
  id: ExchangeId;
  open: boolean;
  session: ExchangeSession;
  label: string;
  localTime: string;
  /** Pre/post-market or regular — prices can still move */
  extendedActive: boolean;
}

function partsInTimeZone(tz: string, now = new Date()): { day: number; hour: number; minute: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const weekday = parts.find(p => p.type === 'weekday')?.value || 'Sun';
  const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
  const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { day: dayMap[weekday] ?? 0, hour, minute };
}

function formatLocal(tz: string, now = new Date()): string {
  return now.toLocaleString('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: true });
}

function getExchangeTimezone(id: ExchangeId): string {
  switch (id) {
    case 'NSE': return 'Asia/Kolkata';
    case 'US': return 'America/New_York';
    case 'CRYPTO': return 'UTC';
    case 'FOREX': return 'UTC';
    case 'LSE': return 'Europe/London';
    case 'TSE': return 'Asia/Tokyo';
    case 'HKEX': return 'Asia/Hong_Kong';
    case 'FWB': return 'Europe/Berlin';
    default: return 'UTC';
  }
}

function nseStatus(now = new Date()): ExchangeStatus {
  const { day, hour, minute } = partsInTimeZone('Asia/Kolkata', now);
  const mins = hour * 60 + minute;
  const openStart = 9 * 60 + 15;
  const openEnd = 15 * 60 + 30;
  const preStart = 9 * 60;
  const localTime = formatLocal('Asia/Kolkata', now);

  if (day === 0 || day === 6) {
    return { id: 'NSE', open: false, session: 'CLOSED', label: 'NSE weekend (closed)', localTime, extendedActive: false };
  }
  if (mins >= openStart && mins <= openEnd) {
    return { id: 'NSE', open: true, session: 'OPEN', label: 'NSE regular session', localTime, extendedActive: true };
  }
  if (mins >= preStart && mins < openStart) {
    return { id: 'NSE', open: false, session: 'PRE', label: 'NSE pre-open', localTime, extendedActive: true };
  }
  if (mins > openEnd && mins < 17 * 60) {
    return { id: 'NSE', open: false, session: 'POST', label: 'NSE post-close', localTime, extendedActive: true };
  }
  return { id: 'NSE', open: false, session: 'CLOSED', label: 'NSE closed', localTime, extendedActive: false };
}

export function getExchangeStatus(id: ExchangeId, now = new Date()): ExchangeStatus {
  // India-only product: only NSE drives live/frozen state. Other exchanges are
  // reported as closed so they never make the system look "live" after NSE close.
  if (id === 'NSE') return nseStatus(now);
  const localTime = formatLocal(getExchangeTimezone(id), now);
  return { id, open: false, session: 'CLOSED', label: `${id} not tracked (India-only mode)`, localTime, extendedActive: false };
}

export type MarketPhase = 'REGULAR' | 'EXTENDED' | 'OFF_HOURS' | 'WEEKEND';

export interface MarketSummary {
  nse: ExchangeStatus;
  us: ExchangeStatus;
  crypto: ExchangeStatus;
  forex: ExchangeStatus;
  anyOpen: boolean;
  /** Regular or extended-hours ? Yahoo often still publishes trades */
  priceTicksExpected: boolean;
  /** Feed always polls; UI shows LIVE when connected */
  feedLive: boolean;
  phase: MarketPhase;
  statusMessage: string;
  /** @deprecated use priceTicksExpected */
  liveExpected: boolean;
}

/** Stable SSR/hydration placeholder ? no live clock strings. */
export const STATIC_MARKET_PLACEHOLDER: MarketSummary = {
  nse: { id: 'NSE', open: false, session: 'CLOSED', label: 'NSE', localTime: '--:--', extendedActive: false },
  us: { id: 'US', open: false, session: 'CLOSED', label: 'US (not tracked)', localTime: '--:--', extendedActive: false },
  crypto: { id: 'CRYPTO', open: false, session: 'CLOSED', label: 'Crypto (not tracked)', localTime: '--:--', extendedActive: false },
  forex: { id: 'FOREX', open: false, session: 'CLOSED', label: 'Forex (not tracked)', localTime: '--:--', extendedActive: false },
  anyOpen: false,
  priceTicksExpected: false,
  feedLive: true,
  phase: 'OFF_HOURS',
  statusMessage: 'Loading NSE market status?',
  liveExpected: false,
};

export function classifyExchange(symbol: string): ExchangeId {
  // Crypto: BTC-USD, ETH-USD, etc.
  if (/-USD$/i.test(symbol) || /^BTC|^ETH|^BNB|^XRP|^ADA|^SOL|^DOGE|^DOT|^AVAX|^SHIB|^TRX|^LINK|^BCH|^LTC|^MATIC|^UNI|^ATOM|^XLM|^ALGO|^FIL|^APT|^ARB|^OP|^NEAR|^ICP|^PEPE|^WIF|^FET|^RNDR|^INJ|^TIA|^SEI|^SUI|^JUP|^ORDI|^STX|^AAVE|^MKR|^CRV|^LDO|^RPL|^GRT|^SAND|^MANA|^AXS|^IMX|^FLOW|^HBAR|^VET|^XMR|^DASH/i.test(symbol)) return 'CRYPTO';
  // Forex: EURUSD=X, GBPUSD=X, etc.
  if (/=X$/i.test(symbol)) return 'FOREX';
  // NSE India
  if (symbol.endsWith('.NS') || symbol === '^NSEI' || symbol === '^NSEBANK' || symbol === '^BSESN') return 'NSE';
  // UK LSE
  if (symbol.endsWith('.L')) return 'LSE';
  // Japan TSE
  if (symbol.endsWith('.T') && /^\d+\.T$/.test(symbol)) return 'TSE';
  // Hong Kong HKEX
  if (symbol.endsWith('.HK')) return 'HKEX';
  // Germany FWB
  if (symbol.endsWith('.DE')) return 'FWB';
  // Default to US
  return 'US';
}

/** Returns the primary exchange for a symbol — used for frozen/live logic. */
function exchangeForYahooSymbol(sym: string): ExchangeId {
  return classifyExchange(sym);
}

export function exchangeStatusForSymbol(sym: string, market: MarketSummary): ExchangeStatus {
  const id = exchangeForYahooSymbol(sym);
  if (id === 'NSE') return market.nse;
  if (id === 'US') return market.us;
  if (id === 'CRYPTO') return market.crypto;
  if (id === 'FOREX') return market.forex;
  // For LSE, TSE, HKEX, FWB — derive from current time since we don't track them in summary
  return getExchangeStatus(id);
}

/** No new trades expected — keep one stable last-close price (no intraday overlay). */
export function isSymbolFrozen(sym: string, market: MarketSummary): boolean {
  const status = exchangeStatusForSymbol(sym, market);
  if (status.open) return false;
  if (status.session === 'PRE' || status.session === 'POST') return false;
  return true;
}

export function getMarketSummary(now = new Date()): MarketSummary {
  const nse = getExchangeStatus('NSE', now);
  // India-only: never report US/crypto/forex as live.
  const us = getExchangeStatus('US', now);
  const crypto = getExchangeStatus('CRYPTO', now);
  const forex = getExchangeStatus('FOREX', now);

  const inPrePost = nse.session === 'PRE' || nse.session === 'POST';
  const isWeekend = nse.session === 'CLOSED' && nse.label.includes('weekend');

  let phase: MarketPhase;
  if (nse.open) phase = 'REGULAR';
  else if (inPrePost) phase = 'EXTENDED';
  else if (isWeekend) phase = 'WEEKEND';
  else phase = 'OFF_HOURS';

  const priceTicksExpected = nse.open || inPrePost;
  let statusMessage: string;
  if (nse.open) statusMessage = 'LIVE ? NSE regular session (Yahoo Finance feed)';
  else if (nse.session === 'PRE') statusMessage = 'PRE-OPEN ? NSE pre-open (prices may move)';
  else if (nse.session === 'POST') statusMessage = 'POST-CLOSE ? NSE closed for trading (prices frozen at close)';
  else if (isWeekend) statusMessage = 'MARKET CLOSED (weekend) ? NSE prices frozen until next session';
  else statusMessage = 'MARKET CLOSED ? NSE prices frozen until next session';

  return {
    nse,
    us,
    crypto,
    forex,
    anyOpen: nse.open,
    priceTicksExpected,
    feedLive: true,
    phase,
    statusMessage,
    liveExpected: priceTicksExpected,
  };
}
