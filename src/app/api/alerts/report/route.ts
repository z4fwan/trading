import { NextResponse } from 'next/server';
import { getAlertIntelligenceReport, resolveDueAlerts } from '@/lib/alertIntelligence';
import { getLivePrice } from '@/lib/quoteFetcher';

export const dynamic = 'force-dynamic';

/** Source/hype learning report + due-outcome resolution (real NSE prices only). */
export async function GET() {
  const resolution = await resolveDueAlerts(ticker => getLivePrice(ticker));
  const report = await getAlertIntelligenceReport();
  return NextResponse.json({ ...report, justResolved: resolution });
}
