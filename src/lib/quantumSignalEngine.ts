/**
 * Quantum-inspired signal scoring (deterministic, no fake quantum hardware).
 *
 * Models candidate selection as a small QUBO-style objective:
 *   E = -Σ w_i*s_i + λ Σ s_i*s_j*conflict_ij
 * and uses simulated-annealing style local search to pick a stable, low-energy
 * (high edge, low conflict/risk) signal. Used only as a ranking/filter layer on
 * top of real NSE prices + ML/TA evidence.
 */

export interface QuantumSignalInput {
  momentumPct: number;      // recent/day momentum (%)
  volumeRatio: number;     // current/avg volume ratio (1 = normal)
  rangePosition: number;    // 0..100 within day range
  trendAlign: number;       // -1..1 (TA/ML alignment)
  mlEdge: number;           // 0..1 abs(prob-50)/50
  newsSentiment: number;    // -1..1
  spreadRisk: number;       // 0..1
  regimeRisk: number;       // 0..1
  learnedReliability: number; // 0..1
}

export interface QuantumSignalResult {
  score: number;            // 0..100
  energy: number;           // lower is better
  confidenceBoost: number;  // multiplier 0.85..1.15
  verdict: 'EXECUTE' | 'WATCH' | 'SKIP';
  factors: string[];
}

function clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }

function sigmoid(x: number): number { return 1 / (1 + Math.exp(-x)); }

// deterministic pseudo-random from numbers (stable across runs for same input)
function detNoise(seed: number): number {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

export function quantumScoreSignal(input: QuantumSignalInput): QuantumSignalResult {
  const momentum = clamp(input.momentumPct / 4, -1.5, 1.5);
  const volume = clamp((input.volumeRatio - 1) / 2, -0.5, 2);
  const range = clamp((input.rangePosition - 50) / 50, -1, 1);
  const trend = clamp(input.trendAlign, -1, 1);
  const ml = clamp(input.mlEdge, 0, 1);
  const news = clamp(input.newsSentiment, -1, 1);
  const risk = clamp(0.55 * input.spreadRisk + 0.45 * input.regimeRisk, 0, 1);
  const rel = clamp(input.learnedReliability, 0, 1);

  // Normalized factors (higher = better for long bias; direction handled outside)
  const f = {
    momentum: sigmoid(momentum) * 2 - 1,
    volume: sigmoid(volume) * 2 - 1,
    range,
    trend,
    ml: ml * 2 - 1,
    news,
    reliability: rel * 2 - 1,
    risk: -(risk * 2 - 1),
  };

  // Weights (sum-positive). Learned reliability and risk are first-class.
  const w = { momentum: 0.22, volume: 0.12, range: 0.10, trend: 0.20, ml: 0.18, news: 0.08, reliability: 0.15, risk: 0.18 };

  // Conflict penalties (QUBO-like): penalize contradictory evidence.
  const conflicts = [
    Math.max(0, -f.trend * f.momentum) * 0.18,   // trend disagrees with momentum
    Math.max(0, -f.trend * f.news) * 0.12,       // trend disagrees with news
    Math.max(0, -f.ml * f.trend) * 0.16,         // ML disagrees with TA
    Math.max(0, f.momentum * (-f.volume)) * 0.08 // move without volume
  ];
  const conflict = conflicts.reduce((a, b) => a + b, 0);

  // Linear utility
  const linear = w.momentum * f.momentum + w.volume * f.volume + w.range * f.range + w.trend * f.trend + w.ml * f.ml + w.news * f.news + w.reliability * f.reliability + w.risk * f.risk;

  // Simulated-annealing refinement over a tiny decision vector [take, size]
  // state: x in {0,0.5,1} representing execution strength.
  const candidates = [0, 0.25, 0.5, 0.75, 1];
  let bestX = 0.5;
  let bestE = Infinity;
  const seed = Math.abs(momentum * 100 + volume * 10 + trend * 30 + ml * 50 + news * 20 + rel * 10);
  for (let t = 0; t < candidates.length; t++) {
    const x = candidates[t];
    // Energy: lower is better. Reward aligned utility, penalize conflict/risk and overexposure.
    const e = -(linear * x) + conflict * (0.6 + 0.4 * x) + risk * 0.25 * x + (x > 0.8 && ml < 0.25 ? 0.12 : 0);
    // small deterministic annealing jitter
    const jitter = (detNoise(seed + t) - 0.5) * 0.02;
    const e2 = e + jitter;
    if (e2 < bestE) { bestE = e2; bestX = x; }
  }

  const raw = clamp((linear - conflict * 0.7) * 0.9 + (bestX - 0.5) * 0.2, -1, 1);
  const score = Math.round(clamp(50 + raw * 35 + rel * 6 - risk * 8, 0, 100));
  const confidenceBoost = clamp(0.9 + raw * 0.18 + rel * 0.05 - risk * 0.05, 0.85, 1.15);
  const verdict: QuantumSignalResult['verdict'] = score >= 68 && bestX >= 0.5 ? 'EXECUTE' : score >= 55 ? 'WATCH' : 'SKIP';

  const factors: string[] = [];
  if (f.trend > 0.2) factors.push('trend aligned');
  if (f.momentum > 0.2) factors.push('momentum confirmed');
  if (f.volume > 0.2) factors.push('volume support');
  if (f.ml > 0.2) factors.push('ML edge');
  if (conflict > 0.12) factors.push('conflict penalty');
  if (risk > 0.55) factors.push('risk penalty');
  if (rel > 0.6) factors.push('learned reliability');

  return { score, energy: Number(bestE.toFixed(4)), confidenceBoost: Number(confidenceBoost.toFixed(3)), verdict, factors };
}

export function quantumRank<T>(items: T[], getInput: (item: T) => QuantumSignalInput): Array<T & { quantum: QuantumSignalResult }> {
  return items
    .map(item => ({ ...item, quantum: quantumScoreSignal(getInput(item)) }))
    .sort((a, b) => b.quantum.score - a.quantum.score || a.quantum.energy - b.quantum.energy);
}
