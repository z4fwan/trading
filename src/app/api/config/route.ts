import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { parseAuthCookieValue } from '@/lib/authCookie';
import { getServiceClient } from '@/lib/supabase';

async function isAuthorized(): Promise<boolean> {
  if (process.env.NEXT_PUBLIC_DEMO_MODE === 'true') return true;
  const jar = await cookies();
  const session = parseAuthCookieValue(jar.get('admin_auth')?.value);
  return !!session && session.role !== 'guest';
}

export async function GET() {
  if (!(await isAuthorized())) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const svc = getServiceClient();
  if (!svc) return NextResponse.json({ error: 'DB not configured' }, { status: 500 });

  const { data, error } = await svc.from('system_config').select('key_name');
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  // Never expose stored API key values to the client.
  return NextResponse.json({ keys: data ?? [] });
}

export async function POST(req: Request) {
  if (!(await isAuthorized())) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { key_name, key_value } = await req.json();
    if (!key_name || !key_value) {
      return NextResponse.json({ error: 'Missing key_name or key_value' }, { status: 400 });
    }

    const svc = getServiceClient();
    if (!svc) {
      return NextResponse.json({ error: 'Database service client not configured' }, { status: 500 });
    }

    // The live `system_config` table has no `updated_at` column (schema drift),
    // so write only the two columns it actually has.
    const { error } = await svc.from('system_config').upsert({
      key_name,
      key_value,
    } as any);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
