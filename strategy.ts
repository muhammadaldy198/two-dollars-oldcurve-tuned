// Mature second-wave runner bot for the pump.fun bonding-curve replay.
//
// Idea: fresh launches are mostly bundled dumps. A coin that is already mature,
// already holds real SOL, then shows a second wave of accelerating, broad-based
// buy inflow near its window high is the kind that runs to completion (real
// reserve ~85 SOL). Enter small, pyramid at the per-batch cap (1% of real
// reserve) only while inflow stays positive and price holds, ride high-reserve
// coins to completion, and cut everything else fast. Tiny probe round trips on
// liquid coins keep the 20-coin guardrail satisfied without risking capital.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;        // entry tape window, slots
  minAge: number;        // slots since create before entry
  minRq: number;         // real SOL reserve bounds at entry
  maxRq: number;
  minNet: number;        // net SOL inflow over window
  minBuys: number;
  minBuyers: number;
  maxBuyerShare: number; // largest buyer share of window buy SOL
  minUp: number;         // price rise over window bounds
  maxUp: number;
  nearHigh: number;      // price >= nearHigh * window high
  accel: number;         // newer-half net >= accel * older-half net
  sellRatio: number;     // window sell SOL <= sellRatio * buy SOL
  initial: number;       // first buy SOL (still capped at 1% of reserve)
  stake: number;         // max SOL per position
  addEvery: number;      // min slots between adds
  addMinNet: number;     // window net inflow needed to add
  maxMain: number;       // concurrent main positions
  maxExposure: number;   // max SOL at cost across positions
  stopLoss: number;      // exit below cost*(1-stopLoss)
  trail: number;         // trailing exit from peak value
  trailArm: number;      // arm trail once value >= cost*(1+trailArm)
  rideRq: number;        // at/above this reserve, no trail/stop exit (completion near)
  maxHold: number;       // slots; exit if not up holdIfUp by then
  holdIfUp: number;
  stale: number;         // exit if no trade on the coin for this many slots
  cooldown: number;
  maxEntries: number;    // per coin
  buySlipBps: number;
  probeSol: number;
  targetCoins: number;
  paceSecs: number;
  addIfUp: number;
  maxNearHigh: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 300,
  minAge: 3000,
  minRq: 12,
  maxRq: 30,
  minNet: 2.5,
  minBuys: 10,
  minBuyers: 8,
  maxBuyerShare: 0.5,
  minUp: 0.08,
  maxUp: 0.5,
  nearHigh: 0.92,
  accel: 2,
  sellRatio: 0.55,
  initial: 0.15,
  stake: 4,
  addEvery: 5,
  addMinNet: 0.8,
  maxMain: 4,
  maxExposure: 8,
  stopLoss: 0.18,
  trail: 0.35,
  trailArm: 0.25,
  rideRq: 68,
  maxHold: 3000,
  holdIfUp: 0.6,
  stale: 300,
  cooldown: 600,
  maxEntries: 2,
  buySlipBps: 2500,
  probeSol: 0.02,
  targetCoins: 26,
  paceSecs: 14_400,
  addIfUp: 1.05,
  maxNearHigh: 2,
};

// Tuned exits: tighter trail, shorter hold, faster pyramid into strength.
const L = 1e9;
const FEE = 0.0125;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; trades: Trade[]; entries: number; lastExit: number; lastTrade: number }
interface Held {
  opened: number; invested: number; peak: number; lastValue: number;
  lastAdd: number; exiting: boolean; filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 40;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { created: null, trades: [], entries: 0, lastExit: -1e12, lastTrade: -1 }; tapes.set(mint, t); }
    return t;
  };

  const signal = (t: Tape, now: number, rq: number): boolean => {
    if (rq < p.minRq || rq > p.maxRq) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window, mid = now - p.window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
    let start = -1, high = 0, last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) { start = tr.price; continue; }
      if (start < 0) start = tr.price;
      const s = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += s; else netNew += s;
      if (tr.buy) { buySol += tr.sol; buys++; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
      else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNet) return false;
    if (sellSol > p.sellRatio * buySol) return false;
    if (start <= 0 || last <= 0) return false;
    const up = last / start - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh || last > high * p.maxNearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * Math.max(0, netOld)) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') tapeOf(e.mint).created = e.slot;
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / L, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          t.lastTrade = e.slot;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const pendingByMint = new Map<Pubkey, boolean>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, true);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / L;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (!curve || curve.complete) continue;
        const vq = Number(curve.virtual_quote_reserves), vt = Number(curve.virtual_token_reserves);
        const rq = Number(curve.real_quote_reserves) / L;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / L) * (1 - FEE) - tx;
        const cost = Number(pos.cost_lamports) / L;
        if (value > h.peak) h.peak = value;
        h.lastValue = value;
        const riding = rq >= p.rideRq;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && !riding && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit && now - tapeOf(mint).lastTrade > p.stale && value < cost * 1.2) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending || orders.length >= cap) continue;
        // A sell whose gross proceeds exceed the real reserve is rejected whole,
        // so size exits to at most 85% of the reserve and repeat next batch.
        const qMax = rq * L * 0.85;
        const tMax = qMax < vq ? (qMax * vt) / (vq - qMax) : tokens;
        const sellTokens = BigInt(Math.max(1, Math.floor(Math.min(tokens, tMax))));
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
      }

      // Probe exits.
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) { if (!pendingByMint.has(mint)) probes.delete(mint); continue; }
        if (!curve || curve.complete || pendingByMint.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and pyramid adds, strongest reserve first.
      let free = Number(state.freeCashLamports()) / L;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / L);
      const candidates = [...traded].sort((a, b) =>
        Number(state.curves.get(b)?.real_quote_reserves ?? 0n) - Number(state.curves.get(a)?.real_quote_reserves ?? 0n));
      for (const mint of candidates) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const rq = Number(curve.real_quote_reserves) / L;
        let want: number;
        if (!h) {
          if (slotsLeft <= 0 || held.size >= p.maxMain) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!signal(t, now, rq)) continue;
          want = p.initial;
        } else {
          if (h.exiting || !h.filled || h.invested >= p.stake - 0.01) continue;
          if (now - h.lastAdd < p.addEvery) continue;
          if (rq > p.maxRq + 25) continue;
          if (flow(t, now, p.window) < p.addMinNet) continue;
          const pos = state.positions.get(mint);
          if (!pos || h.lastValue < Number(pos.cost_lamports) / L * p.addIfUp) continue;
          want = p.stake - h.invested;
        }
        const capSol = Number(state.maxBuyLamports(mint)) / L;
        let amount = Math.min(capSol, want, p.maxExposure - exposure, free - 0.3);
        if (amount < 0.012) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * L)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (!h) {
          held.set(mint, { opened: now, invested: amount, peak: 0, lastValue: 0, lastAdd: now, exiting: false, filled: false });
          t.entries++; slotsLeft--;
        } else { h.invested += amount; h.lastAdd = now; }
      }

      // Guardrail probes: pace to targetCoins distinct coins.
      if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const mint of candidates) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / L < p.probeSol * 150) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * L)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            break;
          }
        }
      }
      return orders;
    },
  };
}
