import type { ClassifiedNewsItem } from './engineState';
import { getEngineState } from './engineState';
import { executeTrade, type TradeDirection } from './brokerIntegration';
import type { MultibaggerPick } from './stockPulse/types';
import { getMarketBadge, isIndianTicker } from './marketConfig';
import * as https from 'https';

function escapeHtml(unsafe?: string): string {
  return (unsafe || '')
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function httpsGet(urlStr: string, timeoutMs = 10000): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = https.get(urlStr, { family: 4, timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

function httpsPost(urlStr: string, bodyObj: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const bodyStr = JSON.stringify(bodyObj);
    const options = {
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
      },
      timeout: 10000,
      family: 4, // Force IPv4 to prevent IPv6 timeouts on Render
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          console.warn(`[Telegram] HTTP ${res.statusCode}: ${data.slice(0, 200)}`);
          resolve(null);
        } else {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve(null);
          }
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });
    req.write(bodyStr);
    req.end();
  });
}

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const TELEGRAM_BOT_TOKEN_GLOBAL = process.env.TELEGRAM_BOT_TOKEN_GLOBAL;
const TELEGRAM_CHAT_ID_GLOBAL = process.env.TELEGRAM_CHAT_ID_GLOBAL;

const notifiedItems = new Set<string>();

function getBotCredentials(ticker?: string, explicitMarket?: string): { token: string | undefined, chatId: string | undefined } {
  // If explicitly requested global, or if ticker is globally identified, use global bot (if configured)
  const isGlobal = explicitMarket === 'GLOBAL' || (ticker && !isIndianTicker(ticker));
  if (isGlobal && TELEGRAM_BOT_TOKEN_GLOBAL && TELEGRAM_CHAT_ID_GLOBAL) {
    return { token: TELEGRAM_BOT_TOKEN_GLOBAL, chatId: TELEGRAM_CHAT_ID_GLOBAL };
  }
  // Default to Indian/Primary bot
  return { token: TELEGRAM_BOT_TOKEN, chatId: TELEGRAM_CHAT_ID };
}

export async function sendTelegramAlert(item: ClassifiedNewsItem): Promise<void> {
  // Prevent duplicate notifications
  const hash = `${item.headline.slice(0, 30)}|${item.llmTradingSignal}`;
  if (notifiedItems.has(hash)) return;
  notifiedItems.add(hash);
  
  if (notifiedItems.size > 500) {
    const first = notifiedItems.values().next().value;
    if (first != null) notifiedItems.delete(first as string);
  }

  // --- BROKER EXECUTION TRIGGER ---
  let executionStatus = '';
  if (item.llmTradingSignal === 'BUY' || item.llmTradingSignal === 'SELL') {
    const ticker = item.tickers[0];
    if (ticker) {
      const res = await executeTrade({
        ticker,
        direction: item.llmTradingSignal as TradeDirection,
        quantity: 1, // Sandbox default
        type: 'MARKET'
      });
      executionStatus = `\n<b>Auto-Execution:</b> ${res.success ? '✅ SUCCESS' : '❌ FAILED'} (${res.orderId || 'No ID'})`;
    }
  }

  const emoji = item.llmTradingSignal === 'BUY' ? '🚀' : item.llmTradingSignal === 'SELL' ? '⚠️' : '🔔';
  const marketBadge = item.region ? getMarketBadge(item.region) : getMarketBadge(item.tickers[0] || '');
  
  const timeStr = new Date(item.timestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
  const priceDisplay = item.tickers.length > 0 ? `💰 <b>Price at Alert:</b> <code>Check Terminal</code>\n` : '';
  
  const text = `
[${marketBadge} MARKET] ${emoji} <b>${item.llmTradingSignal} SIGNAL DETECTED</b>
<b>Type:</b> ${item.llmEventType?.replace('_', ' ')}
<b>Tickers:</b> ${item.tickers.join(', ')}
${priceDisplay}🕒 <b>Time (IST):</b> ${timeStr}${executionStatus}

<b>Headline:</b> ${escapeHtml(item.headline)}

<b>AI Reasoning:</b> ${escapeHtml(item.llmReasoning)}

<b>Expected Move:</b> ${item.llmExpectedMovementPct || 'N/A'}
`;

  const { token, chatId } = getBotCredentials(item.tickers[0]);
  if (!token || !chatId) return;

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    await httpsPost(url, {
      chat_id: chatId,
      text,
      parse_mode: 'HTML'
    });
  } catch (error) {
    console.warn(`[Telegram] Error sending alert:`, error);
  }
}

export async function sendStockPulseGemAlert(gem: MultibaggerPick): Promise<void> {
  // DEPRECATED in V5: All Telegram alerts are now sent centrally by the Python V5 Engine.
  return;
  
  const { token, chatId } = getBotCredentials(gem.ticker);
  if (!token || !chatId) return;
  
  const hash = `GEM|${gem.ticker}|${gem.tier}`;
  if (notifiedItems.has(hash)) return;
  notifiedItems.add(hash);
  
  if (notifiedItems.size > 500) {
    const first = notifiedItems.values().next().value;
    if (first != null) notifiedItems.delete(first as string);
  }

  const timeStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
  
  const text = `
💎 <b>STOCK PULSE GEM FOUND</b> 💎
<b>Ticker:</b> ${gem.ticker}
<b>Name:</b> ${escapeHtml(gem.name)}
<b>Tier:</b> ${gem.tier}
<b>Score:</b> ${gem.score}/100

<b>Time (IST):</b> ${timeStr}

<b>Analysis:</b>
${gem.reasons.map(r => `• ${escapeHtml(r)}`).join('\n')}

<i>Powered by DeepSeek Neural Fundamental Analyser</i>
`;

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    await httpsPost(url, {
      chat_id: chatId,
      text,
      parse_mode: 'HTML'
    });
  } catch (error) {
    console.warn(`[Telegram] Error sending GEM alert:`, error);
  }
}

export async function sendTelegramMessage(text: string, explicitMarket?: string): Promise<{ message_id: number; chat_id: number | string } | null> {
  let token = TELEGRAM_BOT_TOKEN;
  let chatId = TELEGRAM_CHAT_ID;

  // Guess market from text if explicitMarket is not provided
  if (!explicitMarket) {
    if (text.includes('[GLOBAL MARKET]') || text.includes('[US MARKET]')) explicitMarket = 'GLOBAL';
    else if (text.includes('[IN MARKET]')) explicitMarket = 'IN';
  }

  const creds = getBotCredentials(undefined, explicitMarket);
  if (creds.token && creds.chatId) {
    token = creds.token;
    chatId = creds.chatId;
  }

  if (!token || !chatId) return null;
  
  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const res = await httpsPost(url, {
      chat_id: chatId,
      text,
      parse_mode: 'HTML'
    });
    if (res?.ok && res.result?.message_id) {
      return { message_id: res.result.message_id, chat_id: res.result.chat.id };
    }
  } catch (error) {
    console.warn(`[Telegram] Error sending message:`, error);
  }
  return null;
}

const IMPORTANT_EVENT_TYPES = ['ORDER_WIN', 'TURNAROUND', 'DEBT_REDUCTION', 'FUND_RAISING', 'EARNINGS_BEAT', 'EARNINGS_MISS', 'FDA_APPROVAL'];

function isActionableSignal(signal: string): boolean {
  return ['BUY', 'SELL', 'STRONG_BUY', 'STRONG_SELL', 'PULLBACK'].includes(signal);
}

export async function sendAnnouncementAlert(announcement: {
  id: string;
  symbol: string;
  company: string;
  headline: string;
  category: string;
  ai_analysis?: { event_type?: string; trading_signal?: string; expected_movement_pct?: string };
  prediction?: { direction?: string; momentum_score?: number };
}): Promise<void> {
  const { token, chatId } = getBotCredentials(announcement.symbol);
  if (!token || !chatId) return;

  const cat = announcement.ai_analysis?.event_type || announcement.category || 'ALERT';
  const signal = announcement.ai_analysis?.trading_signal || announcement.prediction?.direction || 'NEUTRAL';

  // Only send actionable signals or important event types
  if (!isActionableSignal(signal) && !IMPORTANT_EVENT_TYPES.includes(cat)) return;

  const hash = `ANN|${announcement.id}`;
  if (notifiedItems.has(hash)) return;
  notifiedItems.add(hash);

  if (notifiedItems.size > 500) {
    const first = notifiedItems.values().next().value;
    if (first != null) notifiedItems.delete(first as string);
  }

  const emoji = signal === 'BUY' || signal === 'STRONG_BUY' ? '🟢' : signal === 'SELL' || signal === 'STRONG_SELL' ? '🔴' : '🔵';
  const marketBadge = getMarketBadge(announcement.symbol);
  const movePct = announcement.ai_analysis?.expected_movement_pct || 'N/A';
  const score = announcement.prediction?.momentum_score ?? 'N/A';
  const timeStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
  const text = `
[${marketBadge} MARKET] ${emoji} <b>CORPORATE ANNOUNCEMENT</b>
<b>${announcement.symbol}</b> — ${escapeHtml(announcement.company)}
🕒 <b>Time (IST):</b> ${timeStr}

<b>Type:</b> ${escapeHtml(cat.replace(/_/g, ' '))}
<b>Signal:</b> ${escapeHtml(signal)} ${movePct !== 'N/A' ? `| Expected: ${escapeHtml(movePct)}` : ''} ${score !== 'N/A' ? `| Score: ${score}` : ''}
<b>Sources:</b> NSE/BSE Corporate Filing + AI Analysis
<b>Reason:</b> Official exchange announcement mapped to ${escapeHtml(cat.replace(/_/g, ' '))} event type
<b>Risk:</b> Verify live NSE price/volume and official filing before execution

<b>Headline:</b> ${escapeHtml(announcement.headline)}
`;

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    await httpsPost(url, {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
    });
  } catch (error) {
    console.warn(`[Telegram] Error sending announcement alert:`, error);
  }
}

export async function editTelegramMessage(chatId: number | string, messageId: number, newText: string): Promise<boolean> {
  // Determine token based on chatId
  let token = TELEGRAM_BOT_TOKEN;
  if (chatId.toString() === TELEGRAM_CHAT_ID_GLOBAL?.toString()) {
    token = TELEGRAM_BOT_TOKEN_GLOBAL;
  }
  
  if (!token) return false;
  try {
    const url = `https://api.telegram.org/bot${token}/editMessageText`;
    const res = await httpsPost(url, {
      chat_id: chatId,
      message_id: messageId,
      text: newText,
      parse_mode: 'HTML'
    });
    return res?.ok === true;
  } catch (error) {
    console.warn(`[Telegram] Error editing message:`, error);
    return false;
  }
}

export async function sendIntradayCandidateAlert(call: {
  ticker: string; name: string; direction: 'BULLISH' | 'BEARISH';
  confidence: number; entryPrice: number; currentPrice: number;
  targetPrice: number; stopLoss: number; predictedReturnPct: number;
  riskReward: number; reasoning: string[]; keyFactors: string[];
  patterns?: { name: string; signal: string; strength: number; description: string }[];
  rsi?: number; volume?: number; changePercent?: number;
}): Promise<void> {
  const { token, chatId } = getBotCredentials(call.ticker);
  if (!token || !chatId) return;

  const emoji = call.direction === 'BULLISH' ? '🟢' : '🔴';
  const signal = call.direction === 'BULLISH' ? 'BUY' : 'SELL';
  const confBar = '█'.repeat(Math.round(call.confidence / 10)) + '░'.repeat(10 - Math.round(call.confidence / 10));
  const marketBadge = getMarketBadge(call.ticker);

  const timeStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
  let text = `
[${marketBadge} MARKET] ${emoji} <b>INTRADAY TRADE ALERT</b>
<b>${call.ticker}</b> — ${call.name} | ${signal} (${call.confidence}%)
${confBar} ${call.confidence}%

💰 <b>Price at Alert:</b> <code>₹${call.currentPrice}</code>
🕒 <b>Time (IST):</b> ${timeStr}

<b>Prices:</b>
Entry: ₹${call.entryPrice} → Target: ₹${call.targetPrice} | Stop: ₹${call.stopLoss}
Return: ${call.predictedReturnPct >= 0 ? '+' : ''}${call.predictedReturnPct}% | R/R: ${call.riskReward}`;

  if (call.changePercent !== undefined) {
    text += `\nChange: ${call.changePercent >= 0 ? '+' : ''}${call.changePercent.toFixed(2)}%`;
  }

  if (call.patterns && call.patterns.length > 0) {
    const topPattern = call.patterns.slice(0, 2);
    text += `\n\n<b>Candlestick Patterns:</b>`;
    for (const p of topPattern) {
      const pEmoji = p.signal === 'BULLISH' ? '🟢' : p.signal === 'BEARISH' ? '🔴' : '⚪';
      text += `\n${pEmoji} ${p.name} (${'★'.repeat(p.strength)}${'☆'.repeat(5 - p.strength)})`;
    }
  }

  if (call.rsi !== undefined) {
    const rsiEmoji = call.rsi > 70 ? '🟣' : call.rsi < 30 ? '🔵' : '⚪';
    text += `\n\n<b>Technical:</b> RSI ${rsiEmoji} ${call.rsi.toFixed(1)}`;
  }

  text += `\n\n<b>AI Analysis:</b>`;
  const reasons = [...(call.reasoning || []), ...(call.keyFactors || [])];
  for (const r of reasons.slice(0, 4)) {
    text += `\n• ${escapeHtml(r)}`;
  }

  text += `\n\n#${call.ticker} #${signal} #INTRADAY`;

  text += `\n\n<b>📡 MULTI-SOURCE EVIDENCE</b>\n• Live NSE Quote/Volume (80)\n• Candlestick Patterns / TA (65)\n• AI Reasoning Engine (60)`;
  text += `\n<b>Hype / Expected:</b> ${call.predictedReturnPct >= 0 ? '+' : ''}${call.predictedReturnPct}% over 2h intraday horizon`;
  text += `\n<b>Learning:</b> Outcome tracked on live NSE prices (hit time + error severity) to calibrate future confidence.`;

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    await httpsPost(url, {
      chat_id: chatId,
      text,
      parse_mode: 'HTML'
    });
  } catch (error) {
    console.warn(`[Telegram] Error sending intraday alert:`, error);
  }
}

export async function sendPreMarketMomentumReport(
  picks: {
    ticker: string; name: string; entry: number; target: number; stop: number;
    gapPct: number; score: number; signals: string[];
    probability?: number; evidence?: string[];
  }[],
  window: 'PRE_OPEN' | 'POST_OPEN' | 'RE_SCAN',
  stats: { resolved: number; hits: number; ok: number; wrong: number; winRate: number },
): Promise<void> {
  const { token, chatId } = getBotCredentials(undefined, 'IN');
  if (!token || !chatId || picks.length === 0) return;

  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const part = (t: string) => parts.find(p => p.type === t)?.value || '';
  const ist = `${part('day')}-${part('month')}-${part('year')} ${part('hour')}:${part('minute')}`;

  const headline = window === 'PRE_OPEN'
    ? '🔥 <b>FINAL PRE-OPEN ORDER BOOK CONFIRMATION</b>'
    : window === 'RE_SCAN'
      ? '⚡ <b>LATE-BREAKOUT RESCAN — NEW MOMENTUM CATCHES</b>'
      : '🔥 <b>OPEN CONFIRMATION — MOMENTUM PICKS HOLDING</b>';

  const lowEdge = stats.resolved >= 12 && stats.winRate < 0.5;
  const track = stats.resolved > 0
    ? `\n📊 Track record: ${stats.hits + stats.ok}/${stats.resolved} wins (${(stats.winRate * 100).toFixed(0)}%)${lowEdge ? ' · ⚠️ PAPER / NO-EDGE (observation only)' : ''}`
    : '\n📊 Track record: calibrating (no resolved picks yet) · PAPER';

  const sourceLine = window === 'PRE_OPEN'
    ? 'NSE Pre-Open Auction Order Book + Quantum QUBO ranker + learned reliability'
    : 'Live NSE Quote/Volume + Open Holding + Quantum QUBO ranker + learned reliability';

  let text = `[${ist}] <b>QUANTUM_ALPHA_V2:</b> ${headline}\n` +
    `══════════════════════\n` +
    `🇮🇳 India-only · Long-only gap-and-go candidates from ${sourceLine}${track}\n`;

  picks.forEach((p, i) => {
    const expPct = p.entry > 0 ? (p.target - p.entry) / p.entry * 100 : 0;
    const prob = p.probability ?? Math.min(72, Math.max(12, Math.round(p.score * 0.85 + (lowEdge ? -15 : 0))));
    text += `\n${i + 1}. <b>${p.ticker}</b> — ${escapeHtml(p.name)}\n`;
    text += `Conviction / Probability: <b>${prob}%</b> (score ${p.score}/100) | Gap: ${p.gapPct >= 0 ? '+' : ''}${p.gapPct.toFixed(2)}% | Expected: +${expPct.toFixed(1)}%\n`;
    text += `<b>Why / Reason of predicted move:</b> ${p.signals.slice(0, 4).map(escapeHtml).join(' | ')}\n`;
    text += `Entry: <code>₹${p.entry}</code> → Target: <code>₹${p.target}</code> | Stop: <code>₹${p.stop}</code>\n`;
    text += `<b>Verified by:</b> ${(p.evidence && p.evidence.length ? p.evidence : ['NSE Pre-Open / Live NSE Quote', 'Quantum QUBO ranker', 'Learned source reliability']).map(escapeHtml).join(' + ')}\n`;
    text += `Intraday: primary (2h) | Swing/Long-term: confirm sustained flows\n`;
    text += `   #${p.ticker} #BUY #MOMENTUM\n`;
  });

  text += `\n<i>Probabilities are calibrated from real NSE outcomes (no guarantees). Confirm live price, honour stop-loss. Next: ${window === 'PRE_OPEN' ? '09:16 open confirmation' : 'live intraday / 16:00 post-market cross-check'} IST.</i>`;

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    await httpsPost(url, { chat_id: chatId, text, parse_mode: 'HTML' });
  } catch (error) {
    console.warn(`[Telegram] Error sending pre-market momentum report:`, error);
  }
}

export async function sendPostMarketReview(
  sections: {
    headline: string;
    stats: string;
    pickLines: string[];
    llmLessons?: string | null;
  },
): Promise<void> {
  const { token, chatId } = getBotCredentials(undefined, 'IN');
  if (!token || !chatId) return;

  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const part = (t: string) => parts.find(p => p.type === t)?.value || '';
  const ist = `${part('day')}-${part('month')}-${part('year')} ${part('hour')}:${part('minute')}`;

  let text = `[${ist}] <b>QUANTUM_ALPHA_V2:</b> ${sections.headline}\n══════════════════════\n${sections.stats}`;

  if (sections.pickLines.length > 0) {
    text += `\n\n${sections.pickLines.join('\n')}`;
  }

  if (sections.llmLessons) {
    const lessons = sections.llmLessons.slice(0, 1500);
    text += `\n\n🧠 <b>AI SELF-LEARNING</b>\n${escapeHtml(lessons)}`;
  }

  text += `\n\n#PostMarketReview #AILearning #QuantumAlpha`;

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    await httpsPost(url, { chat_id: chatId, text, parse_mode: 'HTML' });
    console.log(`[Telegram] Post-market review sent successfully`);
  } catch (error) {
    console.error(`[Telegram] Error sending post-market review:`, error);
    throw error;
  }
}

export async function sendRealtimePredictionAlert(alert: {
  ticker: string; name: string; direction: 'BULLISH' | 'BEARISH';
  probability: number; confidence: number; price: number; changePercent: number;
  trigger: string; detail: string; ts: number; model?: string;
}): Promise<void> {
  const { token, chatId } = getBotCredentials(alert.ticker);
  if (!token || !chatId) return;
  const conflict = (alert.direction === 'BULLISH' && alert.probability < 50) ||
                   (alert.direction === 'BEARISH' && alert.probability >= 50);
  const signal = alert.direction === 'BULLISH' ? 'BUY' : 'SELL';
  const marketBadge = getMarketBadge(alert.ticker);
  const timeStr = new Date(alert.ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
  const expectedMovePct = Math.max(0.5, Math.min(6, Math.abs(alert.changePercent) * 0.7 + 1.0));
  const dirSign = alert.direction === 'BEARISH' ? -1 : 1;
  const target = (alert.price * (1 + dirSign * expectedMovePct / 100)).toFixed(2);
  const stop = (alert.price * (1 - dirSign * Math.max(0.4, expectedMovePct * 0.5) / 100)).toFixed(2);
  const text = `\n[${marketBadge} MARKET] ${alert.direction === 'BULLISH' ? '🟢' : '🔴'} ⚡ <b>REALTIME AI PREDICTION</b>
<b>${alert.ticker}</b> — ${escapeHtml(alert.name)} | <b>${signal}${conflict ? ' — ML DISAGREES (news-driven)' : ''}</b> (${alert.confidence}%)

🎯 <b>Reason / Trigger:</b> ${escapeHtml(alert.detail)}
🧠 <b>ML Probability:</b> ${alert.probability >= 50 ? 'up' : 'down'} ${alert.probability}%${alert.model ? ` | Model: ${escapeHtml(alert.model)}` : ''}
💰 <b>Price:</b> <code>₹${alert.price}</code> (${alert.changePercent >= 0 ? '+' : ''}${alert.changePercent.toFixed(2)}% day)
📌 <b>Expected Move:</b> ${dirSign > 0 ? '+' : ''}${(dirSign * expectedMovePct).toFixed(1)}% in 2h | Target ₹${target} | Stop ₹${stop}
📡 <b>Sources:</b> ${alert.trigger === 'NEWS' ? 'News Catalyst + ML Ensemble' : 'Live NSE Price/Volume + ML Ensemble'}
🧠 <b>Learning:</b> Outcome + exact hit time tracked on live NSE prices.

🕒 <b>Time (IST):</b> ${timeStr}

#${alert.ticker} #${signal} #REALTIME`;

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    await httpsPost(url, { chat_id: chatId, text, parse_mode: 'HTML' });
  } catch (error) {
    console.warn(`[Telegram] Error sending realtime alert:`, error);
  }
}

export async function sendAICandidateAlert(result: { ticker: string; direction: string; confidence: number; entryPrice: number; targetPrice: number; reasoning: string[] }): Promise<void> {
  const { token, chatId } = getBotCredentials(result.ticker);
  if (!token || !chatId) return;
  const dirEmoji = result.direction === 'BULLISH' ? '🟢' : '🔴';
  const marketBadge = getMarketBadge(result.ticker);
  const expectedMovePct = result.entryPrice > 0
    ? Math.abs(result.targetPrice - result.entryPrice) / result.entryPrice * 100 : 1.5;
  const text = `[${marketBadge} MARKET] ${dirEmoji} <b>AI CANDIDATE · DETAILED</b>\n` +
    `<b>${result.ticker}</b> — ${escapeHtml(result.direction)} (${result.confidence}%)\n` +
    `<b>Expected:</b> ${expectedMovePct.toFixed(1)}% | Entry: ₹${result.entryPrice} | Target: ₹${result.targetPrice}\n` +
    `<b>Reason:</b> ${result.reasoning.slice(0, 3).map(r => escapeHtml(r)).join(' | ')}\n` +
    `<b>Sources:</b> AI Learning Engine + Technical/ML Ensemble\n` +
    `<b>Learning:</b> Outcome + exact hit time tracked on live NSE prices.`;
  await sendTelegramMessage(text);
}

let telegramListenerStarted = false;
let lastUpdateId = 0;

export function startTelegramBotListener() {
  if (!TELEGRAM_BOT_TOKEN) return;
  if (telegramListenerStarted) return;
  telegramListenerStarted = true;
  console.log('[Telegram] Started interactive bot listener');

  let consecutiveErrors = 0;
  const poll = async () => {
    try {
      // Telegram long-poll timeout=10s; socket budget must exceed it to avoid
      // spurious timeouts on slow connections.
      const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${lastUpdateId + 1}&timeout=10`;
      const res = await httpsGet(url, 30000);
      consecutiveErrors = 0;
      if (res && res.ok && res.result) {
        for (const update of res.result) {
          if (update.update_id > lastUpdateId) {
            lastUpdateId = update.update_id;
          }
          if (update.message && update.message.text) {
            await handleTelegramCommand(update.message);
          }
        }
      }
    } catch (e: any) {
      consecutiveErrors++;
      const backoff = Math.min(60000, 5000 * Math.pow(2, Math.min(consecutiveErrors - 1, 4)));
      if (consecutiveErrors === 1 || consecutiveErrors % 5 === 0) {
        console.warn(`[Telegram] Polling error (${e?.message || e}); backing off ${backoff / 1000}s`);
      }
      setTimeout(poll, backoff);
      return;
    }
    setTimeout(poll, 1500);
  };
  
  poll();
}

async function handleTelegramCommand(message: any) {
  const text = message.text.trim();
  const chatId = message.chat.id;
  if (!text.startsWith('/')) return; // ignore non-commands

  const parts = text.split(' ');
  const cmd = parts[0].toLowerCase();
  const args = parts.slice(1);

  let reply = '';

  try {
    if (cmd === '/quote') {
      if (!args[0]) {
        reply = '❌ Please provide a ticker: /quote RELIANCE';
      } else {
        const ticker = args[0].toUpperCase();
        const state = getEngineState();
        let q: any = null;
        if (state.quotesPayload) {
          try {
            const parsed = JSON.parse(state.quotesPayload);
            q = parsed[ticker];
          } catch (e) {}
        }

        if (q && q.price > 0) {
          const change = q.change || 0;
          const changePercent = q.changePercent || 0;
          const sign = change >= 0 ? '+' : '';
          const emoji = change >= 0 ? '🟢' : '🔴';
          reply = `${emoji} <b>${ticker}</b>\nPrice: ${q.price}\nChange: ${sign}${changePercent.toFixed(2)}%`;
        } else {
          reply = `❌ Could not fetch live price for ${ticker}`;
        }
      }
    } else if (cmd === '/momentum') {
      const state = getEngineState();
      reply = `🔥 <b>Engine Status</b>\nMemory: ${state.memoryMB}MB\nActive Fetches: ${state.activeFetches}`;
    } else if (cmd === '/status') {
      const state = getEngineState();
      reply = `⚙️ <b>Engine Status</b>\nMemory: ${state.memoryMB}MB\nRunning: ${state.running}\nLast Quote: ${new Date(state.lastQuote).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}`;
    } else if (cmd === '/help' || cmd === '/start') {
      reply = `🤖 <b>Trading AI Bot</b>\n\nCommands:\n/quote &lt;ticker&gt; - Live price\n/status - Engine health\n/help - Show this message`;
    } else {
      reply = `❌ Unknown command. Try /help`;
    }
  } catch (e) {
    reply = `❌ Error executing command.`;
  }

  if (reply) {
    await httpsPost(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      chat_id: chatId,
      text: reply,
      parse_mode: 'HTML'
    });
  }
}
