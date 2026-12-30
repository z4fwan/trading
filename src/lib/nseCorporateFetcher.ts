import * as https from 'https';
import * as zlib from 'zlib';
import { addDynamicTicker } from './dynamicUniverse';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1500;
const MAX_SEEN_IDS = 4000;

/**
 * Incremental dedupe by NSE seq_id. NSE returns the latest 20 filings on every
 * poll; only genuinely new filings are emitted so alerts/feed never repeat old
 * announcements.
 */
const seenFilingIds = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

interface NSEFiling {
  seq_id?: string | number;
  symbol?: string;
  sm_name?: string;
  an_dt?: string;
  sort_date?: string;
  desc?: string;
  attchmntText?: string;
  voiceSummary?: string;
  attchmntFile?: string;
}

export interface CorporateFilingItem {
  headline: string;
  source: string;
  tickers: string[];
  url?: string;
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

function fetchFromHost(hostname: string, referer: string): Promise<NSEFiling[]> {
  return new Promise((resolve) => {
    // NSE's current production site is www.nseindia.in (the old .com domain
    // 301-redirects corporate-announcements to nseindia.in). Browser-like
    // headers are required by their edge WAF; no cookies are needed.
    const options = {
      hostname,
      port: 443,
      path: `/api/corporate-announcements?index=equities&_=${Date.now()}`,
      method: 'GET',
      headers: {
        'User-Agent': UA,
        'Accept': '*/*',
        'Cache-Control': 'no-cache',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Referer': referer,
        'X-Requested-With': 'XMLHttpRequest',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
      },
    };

    const req = https.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(decodeBody(res, chunks));
          resolve(Array.isArray(parsed) ? parsed : []);
        } catch {
          resolve([]);
        }
      });
    });

    req.on('error', () => resolve([]));
    req.setTimeout(10000, () => { req.destroy(); resolve([]); });
    req.end();
  });
}

/**
 * Live NSE corporate announcements from the official exchange API.
 * Polls incrementally; returns only filings not seen in previous polls.
 * Never throws — degrades to [] when WAF/network blocks access.
 */
export async function fetchLiveNSEAnnouncements(): Promise<CorporateFilingItem[]> {
  const hosts: [string, string][] = [
    ['www.nseindia.in', 'https://www.nseindia.in/companies-listing/corporate-filings-announcements'],
    ['www.nseindia.com', 'https://www.nseindia.com/companies-listing/corporate-filings-announcements'],
  ];

  let filings: NSEFiling[] = [];
  for (let attempt = 1; attempt <= MAX_RETRIES && filings.length === 0; attempt++) {
    const [host, referer] = hosts[(attempt - 1) % hosts.length];
    filings = await fetchFromHost(host, referer);
    if (filings.length === 0) await sleep(RETRY_DELAY_MS * attempt);
  }
  if (filings.length === 0) return [];

  const items: CorporateFilingItem[] = [];
  // Oldest first so chronological ordering is preserved in the feed.
  for (const item of filings.slice(0, 25).reverse()) {
    const symbol = (item.symbol || '').toString().trim().toUpperCase();
    const id = item.seq_id != null
      ? String(item.seq_id)
      : `${symbol}-${item.sort_date || item.an_dt || ''}-${item.desc || ''}`;
    if (seenFilingIds.has(id)) continue;
    seenFilingIds.add(id);
    if (seenFilingIds.size > MAX_SEEN_IDS) {
      const first = seenFilingIds.values().next().value;
      if (first) seenFilingIds.delete(first);
    }
    if (/^[A-Z0-9&._-]{1,24}$/.test(symbol)) addDynamicTicker(symbol);
    const time = (item.an_dt || item.sort_date || '').toString().replace(/^\d{2}-[A-Za-z]{3}-\d{4}\s*/, '');
    const subject = (item.attchmntText || item.voiceSummary || 'ExchangeFiling').replace(/\s+/g, ' ').trim();
    const desc = (item.desc || 'Announcement').toString().trim();
    const body = subject.toLowerCase().startsWith(desc.toLowerCase()) ? subject : `${desc}: ${subject}`;
    const headline = `[${symbol || 'NSE'}] NSE Filing${time ? ` ${time} IST` : ''} · ${body}`.slice(0, 420);

    items.push({
      headline,
      source: 'NSE/BSE Corporate',
      tickers: symbol ? [symbol] : [],
      url: item.attchmntFile || 'https://www.nseindia.in/companies-listing/corporate-filings-announcements',
    });
  }
  return items;
}
