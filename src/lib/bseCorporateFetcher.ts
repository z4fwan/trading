/**
 * Live BSE corporate announcements — official exchange API, no key required.
 *
 * BSE's edge (Akamai) requires a browser-like session cookie obtained from
 * https://www.bseindia.com/corporates/ann plus Chrome fetch headers and gzip
 * decoding. The response is the same filing feed shown on BSE's announcements
 * page. `NSURL` is a BSE company URL (not an NSE symbol), so NSE tickers are
 * resolved from the company name and filing subject using TICKER_NAMES and the
 * Indian universe. Degrades to [] when blocked; never throws.
 */

import * as https from 'https';
import * as zlib from 'zlib';
import { addDynamicTicker, getFullUniverse } from './dynamicUniverse';
import { TICKER_NAMES } from './marketConfig';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MAX_SEEN_IDS = 4000;
const seenFilingIds = new Set<string>();

interface BseRow {
  NEWSID?: string;
  SCRIP_CD?: number | string;
  SLONGNAME?: string;
  NEWSSUB?: string;
  HEADLINE?: string;
  SUBCATNAME?: string;
  CATEGORYNAME?: string;
  NEWS_DT?: string;
  DT_TM?: string;
  ATTACHMENTNAME?: string;
  NSURL?: string;
  CRITICALNEWS?: string;
}

export interface CorporateFilingItem {
  headline: string;
  source: string;
  tickers: string[];
  url?: string;
}

function yyyymmdd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function decodeBody(res: any, chunks: Buffer[]): string {
  let buf = Buffer.concat(chunks);
  const encoding = String(res.headers['content-encoding'] || '');
  try {
    if (encoding.includes('gzip')) buf = zlib.gunzipSync(buf);
    else if (encoding.includes('br')) buf = zlib.brotliDecompressSync(buf);
    else if (encoding.includes('deflate')) buf = zlib.inflateSync(buf);
  } catch { /* use raw */ }
  return buf.toString('utf8');
}

function request(url: string, headers: Record<string, string>): Promise<{ status: number; cookie: string[]; body: string }> {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        port: 443,
        path: u.pathname + u.search,
        method: 'GET',
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'gzip, deflate, br',
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode || 0, cookie: res.headers['set-cookie'] || [], body: decodeBody(res, chunks) }));
      },
    );
    req.on('error', () => resolve({ status: 0, cookie: [], body: '' }));
    req.setTimeout(10000, () => { req.destroy(); resolve({ status: 0, cookie: [], body: '' }); });
    req.end();
  });
}

const BROWSER_HEADERS = {
  'Accept': 'application/json, text/plain, */*',
  'Sec-Ch-Ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"Windows"',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-site',
  'Referer': 'https://www.bseindia.com/corporates/ann',
  'Origin': 'https://www.bseindia.com',
};

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(limited|ltd|company|co|india|industries|corporation|corp|the)\b/g, ' ')
    .replace(/[^a-z0-9]/g, '');
}

const NAME_TO_TICKER = new Map<string, string>();
for (const [ticker, name] of Object.entries(TICKER_NAMES)) {
  const key = normalizeName(name);
  if (key.length >= 4) NAME_TO_TICKER.set(key, ticker);
}
const UNIVERSE = getFullUniverse();
const UNIVERSE_SET = new Set(UNIVERSE);

function resolveNSETickers(row: BseRow): string[] {
  const text = `${row.SLONGNAME || ''} ${row.NEWSSUB || ''} ${row.HEADLINE || ''}`.toUpperCase();
  const found = new Set<string>();

  const company = normalizeName(row.SLONGNAME || '');
  if (company.length >= 4) {
    const direct = NAME_TO_TICKER.get(company);
    if (direct) found.add(direct);
    // NSE symbol equals normalized company name (e.g. "SPML Infra Ltd" -> SPMLINFRA)
    const asTicker = company.toUpperCase();
    if (asTicker.length >= 4 && UNIVERSE_SET.has(asTicker)) found.add(asTicker);
    // Prefix fallback: "Reliance Industries Ltd" vs "Reliance Industries Ltd-$"
    for (const [key, ticker] of NAME_TO_TICKER) {
      if (key.length >= 6 && (company.startsWith(key) || key.startsWith(company))) {
        found.add(ticker);
        break;
      }
    }
  }

  // Exact ticker token in filing subject/headline (word-boundary, uppercase)
  const ambiguous = new Set(['BSE', 'NSE', 'STAR', 'RAIN']);
  for (const ticker of UNIVERSE) {
    if (ticker.length < 3 || ambiguous.has(ticker)) continue;
    if (new RegExp(`(?:^|[^A-Z0-9])${ticker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[^A-Z0-9]|$)`).test(text)) {
      found.add(ticker);
    }
  }
  return [...found].slice(0, 3);
}

async function fetchOnce(): Promise<CorporateFilingItem[]> {
  // Step 1: obtain BSE edge session cookie
  const home = await request('https://www.bseindia.com/corporates/ann', { Accept: 'text/html,application/xhtml+xml' });
  const cookie = home.cookie.map(c => c.split(';')[0]).join('; ');
  if (!cookie) return [];

  // Step 2: query today's corporate announcements (BSE returns {} for multi-day
  // ranges; same-day yyyymmdd is the reliable live window).
  const today = yyyymmdd(new Date());
  const path = `/BseIndiaAPI/api/AnnSubCategoryGetData/w?pageno=1&strCat=-1` +
    `&strPrevDate=${today}&strScrip=&strSearch=P&strToDate=${today}&strType=C`;
  const res = await request(`https://api.bseindia.com${path}`, { ...BROWSER_HEADERS, Cookie: cookie });
  if (res.status !== 200 || res.body.length < 10) return [];

  let rows: BseRow[];
  try {
    const parsed = JSON.parse(res.body);
    rows = Array.isArray(parsed?.Table) ? parsed.Table : [];
  } catch {
    return [];
  }

  const items: CorporateFilingItem[] = [];
  for (const row of rows.slice(0, 30).reverse()) {
    const id = row.NEWSID || `${row.SCRIP_CD}-${row.NEWS_DT}-${row.NEWSSUB}`;
    if (seenFilingIds.has(id)) continue;
    seenFilingIds.add(id);
    if (seenFilingIds.size > MAX_SEEN_IDS) {
      const first = seenFilingIds.values().next().value;
      if (first) seenFilingIds.delete(first);
    }

    const tickers = resolveNSETickers(row);
    for (const t of tickers) addDynamicTicker(t);
    const subject = (row.NEWSSUB || '').replace(/\s+/g, ' ').trim();
    const headlineText = (row.HEADLINE || '').replace(/\s+/g, ' ').trim();
    const category = (row.SUBCATNAME || row.CATEGORYNAME || '').trim();
    const time = (row.DT_TM || row.NEWS_DT || '').toString().slice(11, 16);
    const label = tickers[0] || (row.SLONGNAME || '').replace(/-.*$/, '').trim() || String(row.SCRIP_CD || 'BSE');
    const details = [category, headlineText && headlineText !== subject ? headlineText : subject]
      .filter(Boolean)
      .join(': ');
    const headline = `[${label}] BSE Filing${time ? ` ${time} IST` : ''} · ${details || subject}`.slice(0, 420);
    if (headline.length < 24) continue;

    items.push({
      headline,
      source: 'NSE/BSE Corporate',
      tickers,
      url: row.ATTACHMENTNAME
        ? `https://www.bseindia.com/xml-data/corpfiling/AttachLive/${row.ATTACHMENTNAME}`
        : 'https://www.bseindia.com/corporates/ann',
    });
  }
  return items;
}

/** Best-effort live BSE corporate announcements. Never throws. */
export async function fetchLiveBSEAnnouncements(): Promise<CorporateFilingItem[]> {
  try {
    return await fetchOnce();
  } catch {
    return [];
  }
}
