'use client';

import React, { useEffect, useState, useCallback } from 'react';

interface Candidate {
  ticker: string;
  name: string;
  probability: number;
  expectedMovePct: number;
  entry: number | null;
  target: number | null;
  stop: number | null;
  reason: string;
  sources: string[];
  quantumScore: number;
  mode: 'WATCH' | 'ACTIONABLE';
}

interface Snapshot {
  brand: string;
  istDate: string;
  istTime: string;
  nseSession: string;
  trackRecord: {
    line: string;
    preMarketWinRate: number;
    preMarketResolved: number;
    alertHitRate: number;
    alertResolved: number;
    paperOnly: boolean;
  };
  verification: { line: string; mlOnline: boolean; filings: number; quotes: number };
  watchlist: Candidate[];
  milestones: Array<{ time: string; label: string }>;
}

/** Clean, user-facing view of the India-only QUANTUM_ALPHA_V2 Telegram day cycle. */
export default function DayCyclePanel() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/day-cycle', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData(await res.json());
      setError('');
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 120000);
    return () => clearInterval(id);
  }, [load]);

  const sendPreview = async (kind: string) => {
    setSending(kind);
    try {
      const res = await fetch(`/api/day-cycle/trigger?kind=${encodeURIComponent(kind)}`);
      if (res.status === 404) {
        await fetch('/api/day-cycle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind }),
        });
      }
    } catch { /* handled by next refresh */ }
    finally { setSending(''); }
  };

  if (error) {
    return (
      <div className="terminal-card p-4 text-[10px] font-mono text-red-400">
        Day cycle unavailable: {error}
      </div>
    );
  }
  if (!data) {
    return <div className="terminal-card p-4 text-[10px] font-mono text-slate-500 animate-pulse">Loading QUANTUM_ALPHA_V2 day cycle…</div>;
  }

  return (
    <div className="terminal-card p-4 sm:p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-[8px] font-bold text-emerald-400 uppercase tracking-widest font-mono">
            🇮🇳 Telegram Day Cycle · {data.brand}
          </div>
          <div className="text-sm font-bold text-white mt-1">
            NSE / BSE Prediction Timeline
          </div>
        </div>
        <div className="text-right text-[10px] font-mono text-slate-400">
          <div>{data.istDate} · {data.istTime} IST</div>
          <div className="text-emerald-400 uppercase">{data.nseSession}</div>
        </div>
      </div>

      <div className="rounded-lg bg-slate-950/60 border border-slate-800/70 p-3 space-y-1.5">
        <div className="text-[10px] font-mono text-slate-200">{data.trackRecord.line}</div>
        <div className="text-[10px] font-mono text-slate-400">{data.verification.line}</div>
        {data.trackRecord.paperOnly && (
          <div className="text-[10px] font-mono text-amber-400">
            ⚠️ PAPER / NO-EDGE — probabilities are calibrated observations, not profit guarantees.
          </div>
        )}
      </div>

      <div>
        <div className="text-[8px] font-bold text-slate-500 uppercase tracking-widest font-mono mb-2">
          Possible Stocks · Evidence-Ranked Watchlist
        </div>
        {data.watchlist.length === 0 ? (
          <div className="text-[10px] font-mono text-slate-500">
            No setups cleared the evidence/probability gate — no fabricated calls.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {data.watchlist.slice(0, 6).map((c) => (
              <div key={c.ticker} className="rounded-lg bg-slate-950/40 border border-slate-800/50 p-3 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-bold font-mono text-white">
                    {c.ticker} <span className="text-[10px] font-normal text-slate-400">{c.name}</span>
                  </div>
                  <span className="text-[10px] font-bold font-mono text-emerald-400">
                    {c.probability}%
                  </span>
                </div>
                <div className="text-[10px] font-mono text-slate-300">
                  {c.entry ? `₹${c.entry} → ₹${c.target} | Stop ₹${c.stop}` : `Expected +${c.expectedMovePct.toFixed(1)}% (awaiting live price)`}
                </div>
                <div className="text-[10px] text-slate-400 line-clamp-2" title={c.reason}>
                  {c.reason}
                </div>
                <div className="text-[9px] font-mono text-slate-500">
                  Quantum {c.quantumScore}/100 · {c.sources.slice(0, 3).join(' + ')}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div>
        <div className="text-[8px] font-bold text-slate-500 uppercase tracking-widest font-mono mb-2">
          IST Day Schedule (auto-delivered to Telegram)
        </div>
        <div className="flex flex-wrap gap-1.5">
          {data.milestones.map((m) => (
            <span key={m.time} className="text-[9px] font-mono rounded border border-slate-800 bg-slate-950/40 px-2 py-1 text-slate-300">
              <span className="text-emerald-400 font-bold">{m.time}</span> · {m.label}
            </span>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-800/60">
        <span className="text-[9px] font-mono text-slate-500 mr-1">Send format preview:</span>
        {[
          { kind: 'MORNING', label: 'Pre-Market List' },
          { kind: 'POST_CLOSE', label: 'Tomorrow’s Picks' },
          { kind: 'CROSS_CHECK', label: 'Post-Market AI Review' },
        ].map((b) => (
          <button
            key={b.kind}
            type="button"
            disabled={!!sending}
            onClick={() => void sendPreview(b.kind)}
            className="text-[10px] font-mono rounded border border-emerald-800/60 bg-emerald-950/30 hover:bg-emerald-900/40 text-emerald-300 px-2.5 py-1 disabled:opacity-50"
          >
            {sending === b.kind ? 'Sending…' : b.label}
          </button>
        ))}
      </div>
    </div>
  );
}
