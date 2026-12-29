/**
 * Periodic Telegram source/hype learning digest.
 * Reports which news sources, hype buckets and horizons are actually producing
 * resolved NSE moves, and folds those measurements back into alert calibration.
 */
import { getAlertIntelligenceReport, resolveDueAlerts } from './alertIntelligence';
import { getLivePrice } from './quoteFetcher';
import { getExchangeStatus } from './exchangeHours';
import { sendTelegramMessage } from './newsTelegram';

function esc(s: string): string {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function sendLearningDigest(force = false): Promise<{ sent: boolean; resolved: number; reason?: string }> {
  const g = globalThis as unknown as Record<string, number | undefined>;
  const now = Date.now();
  const KEY = '__lastLearningDigestAt';
  if (!force && g[KEY] && now - g[KEY] < 3.5 * 60 * 60 * 1000) {
    return { sent: false, resolved: 0, reason: 'rate-limited' };
  }

  const resolution = await resolveDueAlerts(t => getLivePrice(t));
  const report = await getAlertIntelligenceReport();
  const nse = getExchangeStatus('NSE');
  const timeIST = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });
  const lines: string[] = [];

  lines.push(`🧪 <b>QUANTUM ALPHA · SOURCE & HYPE LEARNING DIGEST</b>`);
  lines.push(`<i>IST ${timeIST} · NSE ${nse.session} · ${force ? 'on-demand' : '4-hourly'}</i>`);
  lines.push(`────────────────────`);
  lines.push(`<b>📈 MEASURED ACCURACY (REAL NSE OUTCOMES)</b>`);
  lines.push(`Alerts: ${report.totalAlerts} total | ${report.resolved} resolved | ${report.pending} pending`);
  lines.push(`Hit rate: ${(report.overallHitRate * 100).toFixed(1)}% | Brier: ${report.avgBrier != null ? report.avgBrier.toFixed(3) : 'calibrating'} | LogLoss: ${report.avgLogLoss != null ? report.avgLogLoss.toFixed(3) : 'calibrating'}`);
  if (resolution.resolved > 0) lines.push(`Just resolved: ${resolution.resolved} alert(s) from live NSE prices`);
  lines.push(`────────────────────`);

  lines.push(`<b>📡 SOURCE RELIABILITY LEADERBOARD</b>`);
  const ranked = report.sources.filter(s => s.resolved > 0).slice(0, 6);
  if (ranked.length === 0) {
    lines.push(`No resolved source outcomes yet — awaiting live NSE price horizons.`);
  } else {
    for (const s of ranked) {
      lines.push(`• ${esc(s.source.slice(0, 46))}: ${Math.round(s.hitRate * 100)}% hit (${s.resolved} res, ${s.reliability.toFixed(2)}x)`);
    }
    const worst = [...report.sources].filter(s => s.resolved >= 4).sort((a, b) => a.hitRate - b.hitRate).slice(0, 2);
    if (worst.length) lines.push(`⚠️ Discount: ${worst.map(s => `${esc(s.source.slice(0, 34))} ${Math.round(s.hitRate * 100)}%`).join(', ')}`);
  }
  lines.push(`────────────────────`);

  lines.push(`<b>🏆 PREDICTION-WAY PRIORITY (LEARNED)</b>`);
  const bestMethods = report.methods.filter(m => m.resolved >= 3).slice(0, 4);
  if (bestMethods.length === 0) lines.push(`Calibrating — need ≥3 resolved outcomes per method.`);
  else for (const m of bestMethods) {
    lines.push(`• ${esc(m.method.slice(0, 50))}: ${Math.round(m.hitRate * 100)}% hit, ${m.priority.toFixed(2)}x priority (${m.resolved} res)`);
  }
  const poorMethods = [...report.methods].filter(m => m.resolved >= 3 && (m.largeErrors > 0 || m.hitRate < 0.45)).sort((a, b) => a.priority - b.priority).slice(0, 3);
  if (poorMethods.length) {
    lines.push(`⚠️ <b>POOR / HIGH-ERROR WAYS (DISCOUNTED)</b>`);
    for (const m of poorMethods) {
      lines.push(`• ${esc(m.method.slice(0, 48))}: ${Math.round(m.hitRate * 100)}% hit, ${m.largeErrors} large misses, avg err ${m.avgAbsErrorPct.toFixed(1)}% → ${m.priority.toFixed(2)}x`);
    }
  }
  lines.push(`────────────────────`);
  lines.push(`<b>🔥 HYPE / EVENT-TYPE LEARNING</b>`);
  for (const [bucket, st] of Object.entries(report.hypeStats)) {
    lines.push(`• ${bucket.replace('_', ' ')}: ${st.resolved ? `${Math.round(st.hits / st.resolved * 100)}% hit (${st.resolved})` : 'calibrating'} | avg move ${st.resolved ? (st.totalMove / st.resolved).toFixed(2) : '0.00'}%`);
  }
  lines.push(`────────────────────`);

  lines.push(`<b>⏱ HORIZON BREAKDOWN</b>`);
  for (const [h, st] of Object.entries(report.horizonStats)) {
    lines.push(`• ${h}: ${st.resolved ? `${Math.round(st.hits / st.resolved * 100)}% hit (${st.resolved} resolved)` : 'calibrating'}`);
  }
  lines.push(`<b>Trained logic:</b> confidence multiplier = learned source reliability × horizon hit-rate × extreme-hype discount.`);
  lines.push(`────────────────────`);

  lines.push(`<b>📋 RECENT RESOLVED OUTCOMES</b>`);
  if (report.recentOutcomes.length === 0) {
    lines.push(`None yet — every detailed alert is recorded with entry/target/stop and resolves only after its horizon on live prices.`);
  } else {
    for (const r of report.recentOutcomes.slice(0, 5)) {
      const hitTime = r.hitAt
        ? ` | HIT ${new Date(r.hitAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })} IST`
        : '';
      lines.push(`• ${esc(r.primaryTicker)} ${r.status} ${r.actualMovePct != null ? `${r.actualMovePct >= 0 ? '+' : ''}${r.actualMovePct}%` : ''}${hitTime} | ${esc(r.method.slice(0, 30))} | ${r.severity || 'MINOR'}`);
    }
  }
  if (report.largeMisses.length) {
    lines.push(`<b>❌ LARGE-ERROR MISSES (${report.largeMisses.length})</b>`);
    for (const r of report.largeMisses.slice(0, 3)) {
      lines.push(`• ${esc(r.primaryTicker)} predicted ${(r.direction === 'BEARISH' ? '-' : '+')}${r.expectedMovePct.toFixed(1)}% → ${r.actualMovePct ?? 0}% (err ${r.errorPct ?? 0}%) | ${esc(r.method.slice(0, 40))}`);
    }
  }
  lines.push(`<i>Intraday picks: 2h horizon · Swing: 2–5d · Long-term: 1–3w · Frozen/closed prices never resolve outcomes.</i>`);

  const text = lines.join('\n').slice(0, 3900);
  const ok = await sendTelegramMessage(text);
  if (ok) g[KEY] = now;
  return { sent: ok, resolved: resolution.resolved, reason: ok ? undefined : 'telegram-send-failed' };
}

/** 16:15 IST evening cross-check of the day's predictions, hit times and poor methods. */
export async function sendEveningCrossCheck(): Promise<{ sent: boolean; resolved: number }> {
  const g = globalThis as unknown as Record<string, string | undefined>;
  const key = '__eveningCrossCheckDate';
  const istDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  if (g[key] === istDate) return { sent: false, resolved: 0 };

  const res = await resolveDueAlerts(t => getLivePrice(t));
  const report = await getAlertIntelligenceReport();
  const todayStart = new Date(`${istDate}T00:00:00+05:30`).getTime();
  const todays = report.recentOutcomes.filter(r => (r.resolvedAt || 0) >= todayStart);
  const lines: string[] = [
    `🌙 <b>EVENING PREDICTION CROSS-CHECK</b> (${istDate}, 16:15 IST)`,
    `Resolved today: <b>${todays.length}</b> | Overall hit rate: <b>${(report.overallHitRate * 100).toFixed(1)}%</b> | Brier: ${report.avgBrier != null ? report.avgBrier.toFixed(3) : 'calibrating'}`,
    `────────────────────`,
  ];
  if (todays.length === 0) {
    lines.push(`No alerts reached a 2h/2d/1w evaluation horizon today. Intraday alerts resolve 2h after issue; final cross-check runs after close.`);
  } else {
    for (const r of todays.slice(0, 10)) {
      const hit = r.hitAt
        ? `✅ HIT at ${new Date(r.hitAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })} IST`
        : r.status === 'PARTIAL' ? '🟡 PARTIAL' : '❌ MISS';
      lines.push(`• <b>${esc(r.primaryTicker)}</b> ${r.direction} exp ${(r.direction === 'BEARISH' ? '-' : '+')}${r.expectedMovePct.toFixed(1)}% → ${r.actualMovePct ?? 0}% | ${hit} | ${r.severity || 'MINOR'} | ${esc(r.method.slice(0, 38))}`);
    }
  }
  const poor = report.methods.filter(m => m.resolved >= 3 && m.priority < 0.9).slice(0, 3);
  if (poor.length) {
    lines.push(`────────────────────`);
    lines.push(`⚠️ <b>POOR PATTERNS (LOWERED PRIORITY)</b>`);
    for (const m of poor) lines.push(`• ${esc(m.method.slice(0, 50))}: ${Math.round(m.hitRate * 100)}% hit, ${m.largeErrors} large errors → ${m.priority.toFixed(2)}x`);
  }
  lines.push(`<i>Small-margin misses tolerated (MINOR); large adverse errors flagged & down-weighted. All outcomes from real NSE prices only.</i>`);
  const sent = await sendTelegramMessage(lines.join('\n').slice(0, 3900));
  if (sent) g[key] = istDate;
  return { sent, resolved: res.resolved };
}
