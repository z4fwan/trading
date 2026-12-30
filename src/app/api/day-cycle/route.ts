import { NextResponse } from 'next/server';
import {
  getDayCycleSnapshot,
  sendDayStartBriefing,
  sendEveningPredictionCrossCheck,
} from '@/lib/quantumDayCycle';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Read-only snapshot of the India-only Telegram day cycle + evidence-ranked watchlist. */
export async function GET() {
  try {
    return NextResponse.json(await getDayCycleSnapshot());
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

/**
 * On-demand delivery preview of a day-cycle briefing (explicitly labelled
 * PREVIEW in the message). Useful for verifying Telegram formatting without
 * waiting for the scheduled IST window.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const kind = String(body.kind || 'MORNING');
    let sent = false;
    if (kind === 'CROSS_CHECK') sent = await sendEveningPredictionCrossCheck(true, true);
    else if (kind === 'OVERNIGHT' || kind === 'MORNING' || kind === 'POST_CLOSE') {
      sent = await sendDayStartBriefing(kind, true, true);
    } else {
      return NextResponse.json({ error: 'Invalid kind' }, { status: 400 });
    }
    return NextResponse.json({ ok: sent, kind });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
