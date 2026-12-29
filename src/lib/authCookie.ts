/** Shared admin_auth cookie parsing (proxy, API routes, client sync). */

export interface AuthSession {
  email: string;
  loginTime: number;
  expiresAt: number;
  role?: 'admin' | 'guest';
  name?: string;
}

export function parseAuthCookieValue(raw: string | undefined): AuthSession | null {
  if (!raw) return null;
  // Next's cookies jar returns a decoded value, while raw Cookie headers return the
  // percent-encoded value. Older login responses double-encoded it, so try a few
  // decode passes to stay compatible with existing browser cookies.
  let value = raw;
  for (let i = 0; i < 3; i++) {
    try {
      const s = JSON.parse(value) as AuthSession;
      if (s?.email && typeof s.expiresAt === 'number' && s.expiresAt > Date.now()) {
        return s;
      }
    } catch {
      /* try next decode pass */
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      break;
    }
  }
  return null;
}

export function readAuthFromCookieHeader(cookieHeader: string | null): AuthSession | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)admin_auth=([^;]*)/);
  if (!match) return null;
  return parseAuthCookieValue(match[1]);
}
