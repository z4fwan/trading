// Market session analysis — real-time, no fake data

export type MarketSession = 'PRE_MARKET' | 'OPENING' | 'MIDDAY' | 'CLOSING' | 'POST_MARKET';

export interface SessionFeatures {
  session: MarketSession;
  minutesSinceOpen: number;
  minutesToClose: number;
  dayOfWeek: number;
  overnightGap: number;
  sessionLabel: string;
  isOpeningHalfHour: boolean;
  isClosingHalfHour: boolean;
}

export interface TradingSignal {
  type: 'BUY' | 'SELL' | 'HOLD';
  session: MarketSession;
  reason: string;
  confidence: number;
  direction: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
}

const NSE_OPEN_HOUR = 9;
const NSE_OPEN_MIN = 15;
const NSE_CLOSE_HOUR = 15;
const NSE_CLOSE_MIN = 30;
const NSE_OPEN_TOTAL_MIN = NSE_OPEN_HOUR * 60 + NSE_OPEN_MIN;
const NSE_CLOSE_TOTAL_MIN = NSE_CLOSE_HOUR * 60 + NSE_CLOSE_MIN;
const NSE_SESSION_LENGTH = NSE_CLOSE_TOTAL_MIN - NSE_OPEN_TOTAL_MIN;

export function getMarketSession(now: Date = new Date()): SessionFeatures {
  const dayOfWeek = now.getDay();
  const totalMin = now.getHours() * 60 + now.getMinutes();

  let session: MarketSession;
  let minutesSinceOpen: number;
  let minutesToClose: number;

  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

  if (isWeekend || totalMin < NSE_OPEN_TOTAL_MIN - 60) {
    session = 'PRE_MARKET';
    minutesSinceOpen = 0;
    minutesToClose = NSE_SESSION_LENGTH;
  } else if (totalMin < NSE_OPEN_TOTAL_MIN) {
    session = 'OPENING';
    minutesSinceOpen = 0;
    minutesToClose = NSE_SESSION_LENGTH - Math.max(0, totalMin - NSE_OPEN_TOTAL_MIN);
  } else if (totalMin <= NSE_OPEN_TOTAL_MIN + 30) {
    session = 'OPENING';
    minutesSinceOpen = totalMin - NSE_OPEN_TOTAL_MIN;
    minutesToClose = NSE_CLOSE_TOTAL_MIN - totalMin;
  } else if (totalMin >= NSE_CLOSE_TOTAL_MIN - 30 && totalMin <= NSE_CLOSE_TOTAL_MIN) {
    session = 'CLOSING';
    minutesSinceOpen = totalMin - NSE_OPEN_TOTAL_MIN;
    minutesToClose = NSE_CLOSE_TOTAL_MIN - totalMin;
  } else if (totalMin > NSE_OPEN_TOTAL_MIN + 30 && totalMin < NSE_CLOSE_TOTAL_MIN - 30) {
    session = 'MIDDAY';
    minutesSinceOpen = totalMin - NSE_OPEN_TOTAL_MIN;
    minutesToClose = NSE_CLOSE_TOTAL_MIN - totalMin;
  } else {
    session = 'POST_MARKET';
    minutesSinceOpen = totalMin > NSE_CLOSE_TOTAL_MIN ? NSE_SESSION_LENGTH : totalMin - NSE_OPEN_TOTAL_MIN;
    minutesToClose = 0;
  }

  const isOpeningHalfHour = session === 'OPENING' && totalMin >= NSE_OPEN_TOTAL_MIN && totalMin <= NSE_OPEN_TOTAL_MIN + 30;
  const isClosingHalfHour = session === 'CLOSING' && totalMin >= NSE_CLOSE_TOTAL_MIN - 30 && totalMin <= NSE_CLOSE_TOTAL_MIN;

  return {
    session,
    minutesSinceOpen: Math.max(0, minutesSinceOpen),
    minutesToClose: Math.max(0, minutesToClose),
    dayOfWeek,
    overnightGap: 0,
    sessionLabel: session,
    isOpeningHalfHour,
    isClosingHalfHour,
  };
}

export function getDayOfWeekName(day: number): string {
  return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][day] || 'Unknown';
}

export function getDayOfWeekSignal(day: number): TradingSignal | null {
  const dayName = getDayOfWeekName(day);
  // Monday: often reversal / gap-fill day
  if (day === 1) return { type: 'HOLD', session: 'OPENING', reason: `${dayName} — wait for first 30 min to confirm direction`, confidence: 40, direction: 'NEUTRAL' };
  // Tuesday / Wednesday: trend day
  if (day === 2 || day === 3) return { type: 'BUY', session: 'MIDDAY', reason: `${dayName} — highest probability of trend continuation`, confidence: 55, direction: 'BULLISH' };
  // Thursday: profit booking
  if (day === 4) return { type: 'HOLD', session: 'MIDDAY', reason: `${dayName} — profit-booking pressure, avoid new longs`, confidence: 45, direction: 'NEUTRAL' };
  // Friday: weekly close
  if (day === 5) return { type: 'SELL', session: 'CLOSING', reason: `${dayName} — weekly closing, FIIs square off positions`, confidence: 50, direction: 'BEARISH' };
  return null;
}

export function getSessionTradingSignal(features: SessionFeatures): TradingSignal {
  const daySignal = getDayOfWeekSignal(features.dayOfWeek);

  if (features.isOpeningHalfHour) {
    return {
      type: 'HOLD',
      session: 'OPENING',
      reason: `Opening volatility — wait 30 min for direction confirmation. ${daySignal ? daySignal.reason : ''}`,
      confidence: 35,
      direction: 'NEUTRAL',
    };
  }

  if (features.isClosingHalfHour) {
    return {
      type: features.session === 'CLOSING' ? 'SELL' : 'HOLD',
      session: 'CLOSING',
      reason: 'Closing half-hour — institutional position squaring, avoid new entries',
      confidence: 60,
      direction: 'BEARISH',
    };
  }

  if (features.session === 'POST_MARKET') {
    return {
      type: 'HOLD',
      session: 'POST_MARKET',
      reason: 'Market closed — use closing price as reference for tomorrow',
      confidence: 70,
      direction: 'NEUTRAL',
    };
  }

  if (features.minutesSinceOpen < 60) {
    return {
      type: 'HOLD',
      session: 'OPENING',
      reason: `Early session — let first hour volume confirm the day's trend`,
      confidence: 40,
      direction: 'NEUTRAL',
    };
  }

  // Midday: follow the day-of-week signal
  if (daySignal && features.session === 'MIDDAY') {
    return daySignal;
  }

  return {
    type: 'HOLD',
    session: features.session,
    reason: `No clear session-based setup at this time`,
    confidence: 30,
    direction: 'NEUTRAL',
  };
}

export function computeOvernightGap(openPrice: number, prevClose: number): number {
  if (!prevClose || prevClose <= 0) return 0;
  return ((openPrice - prevClose) / prevClose) * 100;
}

export function interpretOvernightGap(gapPercent: number): { signal: TradingSignal; impact: string } {
  const abs = Math.abs(gapPercent);
  if (abs < 0.5) {
    return {
      signal: { type: 'HOLD', session: 'OPENING', reason: `Flat open (${gapPercent.toFixed(2)}%) ? follow live price action.`, confidence: 0, direction: 'NEUTRAL' },
      impact: 'Flat open ? neutral',
    };
  }
  const dir = gapPercent > 0 ? 'up' : 'down';
  return {
    signal: {
      type: 'HOLD',
      session: 'OPENING',
      reason: `Gap ${dir} ${abs.toFixed(2)}% ? gap is context, not a trade signal; confirm with live NSE volume/price action.`,
      confidence: 0,
      direction: 'NEUTRAL',
    },
    impact: `Gap ${dir} ? needs confirmation`,
  };
}
