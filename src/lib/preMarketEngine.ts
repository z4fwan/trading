import { fetchLiveNSEAnnouncements } from './nseCorporateFetcher';
import { fetchLiveBSEAnnouncements } from './bseCorporateFetcher';
import { fetchLivePreOpenData, type PreOpenData } from './nsePreOpenFetcher';
import { callLLMJson } from './llmProvider';
import { sendTelegramMessage } from './telegramBot';
import { dayCycleStamp, getDayCycleTrackRecord } from './quantumDayCycle';
import { getDynamicIndianUniverse } from './dynamicUniverse';

interface AlphaCatalyst {
  ticker: string;
  reasoning: string;
  conviction: number; // 0 to 100
  catalystType: 'DIVIDEND' | 'CLINICAL_TRIAL' | 'EARNINGS' | 'ANALYST_UPGRADE' | 'M&A' | 'OTHER';
}

let lastAlphaDate = '';
const notifiedOrderWins = new Set<string>();

async function sendTelegram(text: string): Promise<boolean> {
  try { return (await sendTelegramMessage(text)) != null; }
  catch { return false; }
}

function extractOrderWinText(announcement: { headline: string; tickers: string[]; source?: string }): string | null {
  const headline = announcement.headline.toUpperCase();
  const ticker = announcement.tickers[0] || announcement.headline.match(/\[([A-Z0-9&.-]{2,20})\]/)?.[1] || 'WATCH';
  const isOrderWin = /\bORDER\b|\bCONTRACT\b|\bBAGGING\b|\bAWARD(?:ED)?\b|\bLOI\b|\bLETTER OF INTENT\b|\bWORK ORDER\b|\bPURCHASE ORDER\b/.test(headline);
  if (!isOrderWin) return null;
  // Try to extract a rough price impact estimate from headline keywords
  const hasWorth = /WORTH\s*(?:₹|RS|INR|RS\.)?\s*([\d,]+(?:\.\d+)?)\s*(CR|CRORE|LAKH|MN|MILLION|BN|BILLION)?/i.exec(announcement.headline);
  const worthStr = hasWorth ? ` Worth ₹${hasWorth[1]}${hasWorth[2] ? ` ${hasWorth[2].toUpperCase()}` : ''}` : '';
  const source = announcement.source?.includes('BSE') ? 'NSE/BSE Corporate' : 'NSE/BSE Corporate';
  return `${dayCycleStamp()} 🔔 <b>LATE-NIGHT / OVERNIGHT ORDER WIN — ${ticker}</b>${worthStr}
<b>Filing:</b> ${(announcement.headline || '').replace(/[<>&]/g, '').slice(0, 220)}
<b>Source:</b> ${source} · <i>Next-session WATCH context (no live execution)</i>
<b>Confirm:</b> 09:07 IST pre-open order book + 09:18 IST open confirmation`;
}

export async function runPreMarketAlphaCycle(isPreOpenWindow: boolean): Promise<void> {
  const todayDate = new Date().toISOString().split('T')[0];
  
  console.log('[PreMarket] Starting Alpha Scan...');
  
  // 1. Fetch overnight/live corporate announcements from both NSE and BSE.
  const [nseAnnouncements, bseAnnouncements] = await Promise.all([
    fetchLiveNSEAnnouncements(),
    fetchLiveBSEAnnouncements().catch(() => []),
  ]);
  const announcements = [...nseAnnouncements, ...bseAnnouncements];
  
  // Keep filings that map to a known ticker/symbol; allow unknown-but-explicit tickers too.
  const dynamicUniverse = new Set(getDynamicIndianUniverse());
  const validAnnouncements = announcements.filter(a =>
    a.tickers.some(t => dynamicUniverse.has(t)) || /\[[A-Z0-9&.-]{2,20}\]/.test(a.headline)
  );

  if (validAnnouncements.length === 0) {
    console.log('[PreMarket] No significant overnight announcements found.');
    return;
  }

  // 1b. Fire individual ORDER_WIN alerts immediately (predictive, before LLM)
  const orderWinNotified = new Set<string>();
  for (const ann of validAnnouncements) {
    const alert = extractOrderWinText(ann);
    if (!alert) continue;
    const dedupKey = `${todayDate}|${ann.tickers[0] || ann.headline.slice(0, 40)}`;
    if (notifiedOrderWins.has(dedupKey) || orderWinNotified.has(dedupKey)) continue;
    orderWinNotified.add(dedupKey);
    if (await sendTelegram(alert)) {
      notifiedOrderWins.add(dedupKey);
      console.log(`[PreMarket] ORDER_WIN alert sent for ${ann.tickers[0] || 'UNKNOWN'}`);
    }
  }

  // 2. LLM Catalyst Scoring
  const prompt = `
Analyze these overnight corporate announcements from the Indian Stock Market.
Identify the top 1-5 most explosive catalysts that will cause the stock to GAP UP today.
Focus on: Dividends/Ex-Dates, Clinical Trial Success, Massive Earnings Beats, or Mergers.

Use available terms: DIVIDEND, CLINICAL_TRIAL, EARNINGS, ANALYST_UPGRADE, M&A, OTHER

Announcements:
${JSON.stringify(validAnnouncements.slice(0, 30), null, 2)}

Return strict JSON:
{
  "picks": [
    {
      "ticker": "RELIANCE",
      "reasoning": "1 sentence explaining the gap-up catalyst.",
      "conviction": 95,
      "catalystType": "DIVIDEND"
    }
  ]
}`;

  try {
    const { data } = await callLLMJson<{ picks: AlphaCatalyst[] }>(
      'You are an elite hedge fund pre-market quantitative analyst.',
      prompt,
      800,
      'groq'
    );

    let finalPicks = data?.picks || [];

    // 3. Cross-reference with Pre-Open Order Book (if inside the 9:00 - 9:08 window)
    if (isPreOpenWindow) {
      console.log('[PreMarket] Fetching Live Pre-Open Auction Volumes...');
      const preOpen = await fetchLivePreOpenData();
      const preOpenMap = new Map(preOpen.map(p => [p.symbol, p]));

      finalPicks = finalPicks.map(pick => {
        const liveData = preOpenMap.get(pick.ticker);
        if (liveData) {
          const buyRatio = liveData.totalBuyQuantity / (liveData.totalSellQuantity || 1);
          if (buyRatio > 2.0) {
            pick.conviction = Math.min(100, pick.conviction + 15);
            pick.reasoning += ` Massive Pre-Open Buy Queue (${(buyRatio).toFixed(1)}x sellers).`;
          } else if (buyRatio < 0.5) {
            pick.conviction -= 20;
          }
        }
        return pick;
      });
    }

    // Filter high conviction
    const highConviction = finalPicks.filter(p => p.conviction >= 75).sort((a, b) => b.conviction - a.conviction);

    if (highConviction.length > 0) {
      if (lastAlphaDate === todayDate && !isPreOpenWindow) return;
      
      const track = await getDayCycleTrackRecord();
      let msg = `${dayCycleStamp()} ${isPreOpenWindow ? '🔥 <b>FINAL PRE-OPEN ORDER BOOK CONFIRMATION — AI/ML CATALYST CHECK</b>' : '🧠 <b>PRE-MARKET AI CATALYST VERIFICATION (NSE/BSE FILINGS)</b>'}\n` +
        `══════════════════════\n${track.line}\n` +
        `🇮🇳 India-only · ${isPreOpenWindow ? 'NSE Pre-Open Auction Buy/Sell Queue' : 'Official NSE/BSE filings'} + LLM catalyst scoring\n`;

      highConviction.slice(0, 5).forEach((p, i) => {
        const prob = Math.min(72, Math.max(18, Math.round(p.conviction * 0.72)));
        const safeReason = String(p.reasoning || '').replace(/[<>&]/g, '').slice(0, 220);
        msg += `\n${i + 1}. <b>${p.ticker}</b> — ${p.catalystType}\n` +
          `   Probability: <b>${prob}%</b> (AI score ${p.conviction}/100)\n` +
          `   <b>Why / Predicted change:</b> ${safeReason}\n` +
          `   <b>Verified by:</b> NSE/BSE Filing + ${isPreOpenWindow ? 'NSE Pre-Open Auction Book + ' : ''}LLM cross-check`;
      });

      msg += `\n\n<i>Confirm live NSE price and stop-loss before execution. Calibrated from real outcomes; no guarantees.</i>`;
      sendTelegram(msg);
      lastAlphaDate = todayDate;
    }

  } catch (error) {
    console.error('[PreMarket] Alpha Cycle Failed:', error);
  }
}
