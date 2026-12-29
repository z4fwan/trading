import { NextResponse } from 'next/server';
import { sendLearningDigest } from '@/lib/alertLearningDigest';
import { isAdminRequestAuthenticated } from '@/lib/adminAuthServer';

export const dynamic = 'force-dynamic';

/** Admin/local: send an on-demand source/hype learning digest to Telegram. */
export async function POST(req: Request) {
  const host = (req.headers.get('host') || new URL(req.url).hostname).split(':')[0].replace(/^\[|\]$/g, '');
  const local = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(host);
  if (!local && !isAdminRequestAuthenticated(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const result = await sendLearningDigest(true);
  return NextResponse.json(result);
}
