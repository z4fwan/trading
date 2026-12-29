import { NextResponse } from 'next/server';
import { buildDetailedAlert } from '@/lib/detailedAlertBuilder';
import { sendTelegramMessage } from '@/lib/newsTelegram';
import { isAdminRequestAuthenticated } from '@/lib/adminAuthServer';

export const dynamic = 'force-dynamic';

/** Local/admin-only detailed alert format verification (sends a clearly labelled TEST). */
export async function POST(req: Request) {
  const host = (req.headers.get('host') || new URL(req.url).hostname).split(':')[0].replace(/^\[|\]$/g, '');
  const local = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(host);
  if (!local && !isAdminRequestAuthenticated(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const built = await buildDetailedAlert({
    headline: '[FORMAT TEST] NSE/BSE detailed multi-source alert verification — sample corporate catalyst',
    summary: 'Test alert verifying expected move, hype reasoning, multi-source evidence and self-learning block',
    tickers: ['RELIANCE'],
    source: 'LOCAL FORMAT TEST',
    sources: [
      { name: 'NSE Corporate Announcements', verificationScore: 80 },
      { name: 'BullScore Verified Calls', verificationScore: 65 },
      { name: 'Google News India', verificationScore: 40 },
    ],
    eventType: 'ORDER_WIN',
    horizon: 'INTRADAY',
    direction: 'BULLISH',
    expectedMovePct: 2.0,
    rawConfidence: 68,
    verificationScore: 75,
    reasons: ['Sample order-win catalyst across multiple Indian sources', 'Live NSE price/volume confirmation required'],
    risks: ['Frozen or low-volume off-hours prices are not executable signals'],
  });
  if (!built) return NextResponse.json({ error: 'No Indian ticker resolved' }, { status: 400 });
  const ok = await sendTelegramMessage(`🧪 [TEST — NOT A TRADE SIGNAL]\n${built.text}`);
  return NextResponse.json({ sent: !!ok, recordId: built.record.id, confidence: built.record.confidence, chars: built.text.length });
}
