import type { ClassifiedNewsItem } from './engineState';
import { isIndianTicker } from './marketConfig';
import { getExchangeStatus } from './exchangeHours';
import { buildDetailedAlert } from './detailedAlertBuilder';
import { hasRecentAlert, type AlertSourceEvidence } from './alertIntelligence';

const notifiedTelegramHashes = new Set<string>();
// Prevent burst duplicates: same Indian ticker + same event/direction within 2h.
const recentTickerEvents = new Map<string, number>();
const BURST_DEDUPE_MS = 2 * 60 * 60 * 1000;

function sourceFamily(name: string): string {
  const clean = String(name || '').replace(/^\[ALPHA\]\s*/i, '').trim().toUpperCase();
  if (clean.includes('BULLSCORE')) return 'BULLSCORE';
  if (/LIVEMINT|MINT/.test(clean)) return 'LIVEMINT';
  if (/BUSINESS STANDARD/.test(clean)) return 'BUSINESS_STANDARD';
  if (/CNBC TV18/.test(clean)) return 'CNBC_TV18';
  if (/HYPE RADAR/.test(clean)) return 'INDIA_HYPE_RADAR';
  if (/INSTITUTIONAL FLOWS/.test(clean)) return 'INSTITUTIONAL_FLOWS';
  if (/EXCHANGE FILING|NSE\/BSE/.test(clean)) return 'EXCHANGE_FILINGS';
  return clean.replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || 'NEWS_WIRE';
}

function parsePct(s?: string): number | null {
  if (!s) return null;
  const m = /(-?\d+(?:\.\d+)?)\s*%?/.exec(s);
  return m ? Number(m[1]) : null;
}

/**
 * 24x7 high-impact news / announcement / hype Telegram alerts.
 * Off-hours alerts are explicitly labelled WATCH (next-session context, not an
 * executable live trade). Strict impact gate keeps routine headlines out.
 */
export async function sendTelegramForHighImpact(items: ClassifiedNewsItem[]): Promise<void> {
  const nse = getExchangeStatus('NSE');
  const marketActionable = nse.session === 'OPEN' || nse.session === 'PRE';

  // Strict quality gate + bounded burst size: news feeds can dump 200+ items at
  // once; only genuinely high-impact, India-mapped events reach Telegram.
  // Off-hours: at most 1 WATCH alert per news cycle so the day-cycle
  // prediction / learning briefings are never buried in headline noise.
  const MAX_PER_CYCLE = marketActionable ? 4 : 1;
  const candidates = items
    .map(item => {
      const vi = (item as any).v5_intelligence;
      const prob = vi?.forecasts?.prob_1day != null ? Math.round(vi.forecasts.prob_1day * 100) : 0;
      const impact = Number(item.impactScore || 0);
      const tickers = (item.tickers || []).filter(t => isIndianTicker(t));
      const isVerifiedHigh = prob >= 70 && tickers.length > 0;
      const isHighImpact = tickers.length > 0 && (
        impact >= 90 ||
        (item.llmImpactLevel === 'HIGH' && item.llmTradingSignal !== 'IGNORE' && (item.llmUrgency || 0) >= 70)
      );
      return { item, prob, impact, tickers, score: Math.max(prob, impact), qualifies: isVerifiedHigh || isHighImpact };
    })
    .filter(c => c.qualifies)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_PER_CYCLE);

  for (const { item, prob, impact, tickers } of candidates) {
    const hash = `${item.id || ''}|${tickers[0]}-${(item.headline || '').slice(0, 32)}`;
    if (notifiedTelegramHashes.has(hash)) continue;
    notifiedTelegramHashes.add(hash);
    if (notifiedTelegramHashes.size > 500) {
      const first = notifiedTelegramHashes.values().next().value;
      if (first != null) notifiedTelegramHashes.delete(first as string);
    }

    const tickerLabel = tickers.join(', ');
    // Multi-source confirmation: gather other independent items in this batch
    // that reference the same Indian ticker (or the same headline story).
    const seenSources = new Set<string>();
    const sources: AlertSourceEvidence[] = [];
    const pushSource = (ev: AlertSourceEvidence) => {
      const key = ev.name.trim();
      if (!key || seenSources.has(key)) return;
      seenSources.add(key);
      sources.push(ev);
    };
    pushSource({ name: item.source || 'NSE/BSE', verificationScore: Number((item as any).verificationScore ?? 40), headline: item.headline });
    for (const other of items) {
      if (other.id === item.id) continue;
      const shared = (other.tickers || []).some(t => tickers.includes(t));
      const sameStory = (other.headline || '').slice(0, 25) === (item.headline || '').slice(0, 25);
      if (!shared && !sameStory) continue;
      pushSource({ name: other.source || 'NSE/BSE', verificationScore: Number((other as any).verificationScore ?? 40), headline: other.headline });
      if (sources.length >= 5) break;
    }

    const eventType = item.llmEventType || (item.source?.includes('BullScore') ? 'ANALYST CALL' : 'ANNOUNCEMENT');
    const direction = item.sentiment === 'BEARISH' || item.llmTradingSignal === 'SELL'
      ? 'BEARISH'
      : item.sentiment === 'BULLISH' || item.llmTradingSignal === 'BUY'
        ? 'BULLISH' : 'NEUTRAL';
    // Reject structurally broken calls (e.g. SELL with targets above entry, or
    // an "UPGRADE" tagged BEARISH) before they reach Telegram.
    const prices = [...(item.headline || '').matchAll(/₹([\d,]+(?:\.\d+)?)/g)].map(m => Number(m[1].replace(/,/g, ''))).filter(n => n > 0);
    const entryMatch = /Entry\s*₹([\d,]+(?:\.\d+)?)/i.exec(item.headline || '');
    if (entryMatch && prices.length >= 3 && (eventType.includes('ANALYST'))) {
      const entry = Number(entryMatch[1].replace(/,/g, ''));
      const targetMatch = /T1\s*₹([\d,]+(?:\.\d+)?)/i.exec(item.headline || '');
      const t1 = targetMatch ? Number(targetMatch[1].replace(/,/g, '')) : prices[2];
      if ((direction === 'BEARISH' && t1 >= entry) || (direction === 'BULLISH' && t1 <= entry)) {
        console.warn(`[Telegram] Rejected contradictory analyst call: ${item.headline.slice(0, 100)}`);
        continue;
      }
    }
    if (/UPGRADE/i.test(eventType) && direction === 'BEARISH') continue;
    // No directional target for NEUTRAL news — do not send unactionable guesses.
    if (direction === 'NEUTRAL') continue;
    const storyKey = `${tickers[0]}|${eventType}|${direction}`;
    const lastStory = recentTickerEvents.get(storyKey) || 0;
    const cooldown = marketActionable ? BURST_DEDUPE_MS : BURST_DEDUPE_MS * 2;
    if (Date.now() - lastStory < cooldown) continue;
    if (await hasRecentAlert(tickers[0], eventType, direction, item.headline)) continue;
    const isPaper = /Paper Call|Paper Analyst/i.test(item.source || '');
    const method = sources.length >= 2
      ? `MULTI_SOURCE_NEWS|${eventType}`
      : `${sourceFamily(item.source || 'NEWS_WIRE')}|${eventType}`;
    const built = await buildDetailedAlert({
      headline: item.headline,
      summary: item.summary,
      tickers,
      source: sources.map(s => s.name).join(' + '),
      sources,
      eventType,
      direction,
      expectedMovePct: parsePct(item.llmExpectedMovementPct) ?? undefined,
      rawConfidence: (45 + Number(item.impactScore || 0) * 0.3 + Number(item.llmUrgency || 0) * 0.15) * (isPaper ? 0.75 : 1),
      verificationScore: Number((item as any).verificationScore ?? 40),
      method,
      reasons: item.llmReasoning ? [item.llmReasoning.slice(0, 240)] : undefined,
      risks: ['Verify live NSE price/volume before entry', 'News catalysts can reverse on profit booking'],
      llmReasoning: item.llmReasoning,
      llmExpectedMovementPct: item.llmExpectedMovementPct,
      sentimentHint: direction,
    });
    if (!built) continue;

    const ok = await sendTelegramMessage(built.text);
    if (ok) {
      recentTickerEvents.set(storyKey, Date.now());
      console.log(`[Telegram] Detailed alert sent for ${tickerLabel} (${sources.length} sources, ${built.record.confidence}% conf, ${method})${marketActionable ? '' : ' [off-hours watch]'}`);
    }
  }
}

export function resetNotifiedHashes(): void {
  notifiedTelegramHashes.clear();
}

/** Generic HTML Telegram send (used by reports/digests). Returns true only on Telegram `ok: true`. */
export async function sendTelegramMessage(text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;
  const body = JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' });
  const { request } = await import('https');

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await new Promise<{ status: number; ok: boolean }>((resolve, reject) => {
        const u = new URL(`https://api.telegram.org/bot${token}/sendMessage`);
        const req = request({
          hostname: u.hostname, path: u.pathname + u.search,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          timeout: 15000, family: 4,
        }, (res: any) => {
          let data = '';
          res.on('data', (chunk: any) => { data += chunk; });
          res.on('end', () => {
            let ok = false;
            try { ok = JSON.parse(data)?.ok === true; } catch { /* ignore */ }
            resolve({ status: res.statusCode || 0, ok });
          });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        req.write(body);
        req.end();
      });
      if (result.ok) return true;
      console.warn(`[Telegram] message send rejected (HTTP ${result.status})`);
      if (result.status >= 400 && result.status < 500 && result.status !== 429) return false;
    } catch (e) {
      console.warn('[Telegram] message send failed:', e);
    }
    if (attempt < 2) await new Promise(r => setTimeout(r, 1200));
  }
  return false;
}
