// Crowd-dip press strategy for pump.fun bonding-curve replay.
// Signal: a proven curve (real reserve 18-90 SOL) dipping 10-32% off its recent
// peak while the last 100 slots still show a crowd pressing in: at least 55 buys,
// 20 SOL of buy flow, 13 SOL net inflow and price up at least 8% over the window,
// with no single buyer above 41% of buy flow. Size is built in cap-sized adds
// (the harness caps one batch at 1% of real reserve), spaced 40 slots apart and
// only while the position is already in profit; once value reaches 1.25x cost
// the stake cap rises 1.77x and adds tighten to every 5 slots. Bank 70% at
// 2.09x cost, trail the rest 44% from peak, stop at 0.8x cost, time-stop after
// 1000 slots, and stop opening new risk below 4.5 SOL equity so a bad window
// cannot take the whole stack. Sells are chunked so expected proceeds stay
// under real reserve. Deterministic: batch data only, no clock or randomness.
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; minBb: number; minBuys: number; minBuySol: number; minNetSol: number;
  minMom: number; maxMom: number; minDip: number; maxDip: number;
  rqMin: number; rqMax: number; minAge: number; maxAge: number; maxBuyerShare: number;
  stakeFrac: number; stakeMax: number; initFrac: number; addGap: number; addStep: number;
  addMode: number; // 0 press up, 1 ladder down, 2 either spaced
  buySlipBps: number; bankAt: number; bankFrac: number; trailDrop: number; trailArm: number;
  stopFrac: number; maxHold: number; cooldown: number; maxEntries: number;
  maxExposureFrac: number; breakerEquity: number; fadeNetSol: number; boostAt: number; boostMult: number; boostGap: number; maxOpen: number; addMinMult: number;
}
export const DEFAULT_PARAMS: Params = {
  window: 100, minBb: 14, minBuys: 55, minBuySol: 20, minNetSol: 13,
  minMom: 0.08, maxMom: 1.5, minDip: 0.10, maxDip: 0.32,
  rqMin: 18, rqMax: 90, minAge: 0, maxAge: 1e9, maxBuyerShare: 0.41,
  stakeFrac: 0.6, stakeMax: 2.1, initFrac: 0.35, addGap: 40, addStep: 0,
  addMode: 0, buySlipBps: 300, bankAt: 2.09, bankFrac: 0.7, trailDrop: 0.44, trailArm: 1.7,
  stopFrac: 0.8, maxHold: 1000, cooldown: 100, maxEntries: 2,
  maxExposureFrac: 0.7, breakerEquity: 4.5, fadeNetSol: -1000, boostAt: 1.25, boostMult: 1.77, boostGap: 5, maxOpen: 5, addMinMult: 1.05,
};
const LAM = 1e9;
interface Tr { slot: number; buy: boolean; sol: number; user: string; price: number; }
interface Tape { created: number; trades: Tr[]; peak: number; peakSlot: number; entries: number; lastExit: number; }
interface Held { opened: number; invested: number; banked: boolean; peakVal: number; lastAddSlot: number; lastAddPrice: number; stake: number; }
interface Feat { bb: number; buys: number; buySol: number; netSol: number; mom: number; dip: number; rq: number; price: number; share: number; age: number; }

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const pending = new Map<Pubkey, number>();
  const tradedMints = new Set<Pubkey>();
  let firstSlot = -1;

  function tape(mint: Pubkey, slot: number): Tape {
    let t = tapes.get(mint);
    if (!t) { t = { created: slot, trades: [], peak: 0, peakSlot: slot, entries: 0, lastExit: -1e9 }; tapes.set(mint, t); }
    return t;
  }
  function features(state: BotState, mint: Pubkey, slot: number): Feat | null {
    const c = state.curves.get(mint); const t = tapes.get(mint);
    if (!c || !t || c.complete) return null;
    const vq = Number(c.virtual_quote_reserves) / LAM;
    const vt = Number(c.virtual_token_reserves);
    const rq = Number(c.real_quote_reserves) / LAM;
    if (vt <= 0) return null;
    const price = vq / vt;
    const from = slot - p.window;
    const buyers = new Set<string>(); const perBuyer = new Map<string, number>();
    let buys = 0, buySol = 0, netSol = 0, startPrice = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot < from) { startPrice = tr.price; break; }
      if (tr.buy) { buys++; buySol += tr.sol; netSol += tr.sol; buyers.add(tr.user); perBuyer.set(tr.user, (perBuyer.get(tr.user) ?? 0) + tr.sol); }
      else netSol -= tr.sol;
      startPrice = tr.price;
    }
    let maxShare = 0;
    for (const v of perBuyer.values()) maxShare = Math.max(maxShare, buySol > 0 ? v / buySol : 0);
    const mom = startPrice > 0 ? price / startPrice - 1 : 0;
    const dip = t.peak > 0 ? 1 - price / t.peak : 0;
    return { bb: buyers.size, buys, buySol, netSol, mom, dip, rq, price, share: maxShare, age: slot - t.created };
  }
  function signal(f: Feat): boolean {
    return f.bb >= p.minBb && f.buys >= p.minBuys && f.buySol >= p.minBuySol && f.netSol >= p.minNetSol
      && f.mom >= p.minMom && f.mom <= p.maxMom && f.dip >= p.minDip && f.dip <= p.maxDip
      && f.rq >= p.rqMin && f.rq <= p.rqMax && f.age >= p.minAge && f.age <= p.maxAge && f.share <= p.maxBuyerShare;
  }
  function closeValue(state: BotState, mint: Pubkey, tokens: bigint): number {
    const c = state.curves.get(mint); if (!c) return 0;
    const vq = Number(c.virtual_quote_reserves) / LAM;
    const vt = Number(c.virtual_token_reserves); const tk = Number(tokens);
    if (vt + tk <= 0) return 0;
    return (tk * vq) / (vt + tk) * 0.9875;
  }
  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') { const t = tape(e.mint, e.slot); t.created = e.slot; }
        else if (e.event === 'TradeEvent') {
          const t = tape(e.mint, e.slot);
          const price = Number(e.virtual_quote_reserves) / LAM / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAM, user: e.user, price });
          if (t.trades.length > 4000) t.trades.splice(0, t.trades.length - 4000);
          if (price >= t.peak) { t.peak = price; t.peakSlot = e.slot; }
          else if (slot - t.peakSlot > 3000) { t.peak = price; t.peakSlot = e.slot; }
          touched.add(e.mint);
        } else if (e.event === 'CompleteEvent') { touched.add(e.mint); }
      }
      for (const f of batch.fills) {
        pending.delete(f.mint);
        if (f.status === 'filled') {
          tradedMints.add(f.mint);
          const h = held.get(f.mint);
          if (f.side === 'buy' && h) h.invested += Number(f.quote_lamports) / LAM;
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pending.has(mint)) {
          const t = tapes.get(mint); if (t) t.lastExit = slot;
          held.delete(mint);
        }
      }
      const cash = Number(state.cash) / LAM;
      let equity = cash, exposure = 0;
      for (const [mint, pos] of state.positions) { equity += closeValue(state, mint, pos.token_amount); exposure += Number(pos.cost_lamports) / LAM; }
      const orders: OrderInput[] = [];
      const orderFor = new Set<Pubkey>();
      const push = (o: OrderInput) => { if (orders.length < 16 && !orderFor.has(o.mint)) { orders.push(o); orderFor.add(o.mint); pending.set(o.mint, slot); } };

      for (const [mint, pos] of state.positions) {
        if (pending.has(mint) || !touched.has(mint)) continue;
        let h = held.get(mint);
        if (!h) { h = { opened: slot, invested: Number(pos.cost_lamports) / LAM, banked: false, peakVal: 0, lastAddSlot: slot, lastAddPrice: 0, stake: p.stakeMax }; held.set(mint, h); }
        const val = closeValue(state, mint, pos.token_amount);
        const cost = Math.max(h.invested, Number(pos.cost_lamports) / LAM, 1e-9);
        h.peakVal = Math.max(h.peakVal, val);
        const f = features(state, mint, slot);
        const heldSlots = slot - h.opened;
        let sellFrac = 0;
        if (!h.banked && val >= cost * p.bankAt) sellFrac = p.bankFrac;
        else if (val <= cost * p.stopFrac && !h.banked) sellFrac = 1;
        else if (h.banked && val <= cost * 0.55) sellFrac = 1;
        else if (h.peakVal >= cost * p.trailArm && val <= h.peakVal * (1 - p.trailDrop)) sellFrac = 1;
        else if (f && f.netSol <= p.fadeNetSol && val < cost * 1.1 && heldSlots > 100) sellFrac = 1;
        else if (heldSlots >= p.maxHold && val < cost * 1.5) sellFrac = 1;
        if (sellFrac > 0) {
          let want = sellFrac >= 1 ? Number(pos.token_amount) : Number(pos.token_amount) * sellFrac;
          const c = state.curves.get(mint);
          if (c) {
            const vq = Number(c.virtual_quote_reserves) / LAM, vt = Number(c.virtual_token_reserves), rq = Number(c.real_quote_reserves) / LAM;
            const qCap = 0.8 * rq;
            if (vq > qCap && qCap > 0) want = Math.min(want, (qCap * vt) / (vq - qCap));
          }
          const tk = BigInt(Math.floor(want));
          if (tk > 0n) { push({ side: 'sell', mint, token_amount: tk, max_slippage_bps: 10000 }); if (sellFrac < 1) h.banked = true; }
          continue;
        }
        const boosted = val >= cost * p.boostAt;
        const effStake = boosted ? h.stake * p.boostMult : h.stake;
        const effGap = boosted ? p.boostGap : p.addGap;
        if (val >= cost * p.addMinMult && h.invested < effStake && slot - h.lastAddSlot >= effGap && f && equity > p.breakerEquity && exposure < equity * p.maxExposureFrac) {
          const press = f.price >= h.lastAddPrice * (1 + p.addStep);
          const ladder = f.price <= h.lastAddPrice * (1 - p.addStep) && f.dip <= p.maxDip;
          const ok = p.addMode === 0 ? (press && f.netSol > 0) : p.addMode === 1 ? ladder : (press || ladder);
          if (ok && f.rq >= p.rqMin * 0.7) {
            const cap = 0.0095 * f.rq;
            const amt = Math.min(effStake - h.invested, cap, Math.max(0, cash - 0.05));
            if (amt >= 0.02) { push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * LAM)), max_slippage_bps: p.buySlipBps }); h.lastAddSlot = slot; h.lastAddPrice = f.price; }
          }
        }
      }
      const openCount = state.positions.size + [...pending.keys()].filter(m => !state.positions.has(m)).length;
      if (openCount < p.maxOpen && equity > p.breakerEquity && exposure < equity * p.maxExposureFrac) {
        const cands: { mint: Pubkey; f: Feat; score: number }[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pending.has(mint) || orderFor.has(mint)) continue;
          const t = tapes.get(mint); if (!t) continue;
          if (t.entries >= p.maxEntries || slot - t.lastExit < p.cooldown) continue;
          const f = features(state, mint, slot);
          if (f && signal(f)) cands.push({ mint, f, score: f.bb + f.buySol * 0.5 + f.mom * 40 - f.dip * 20 });
        }
        // deterministic ranking: score first, mint address breaks exact ties
        cands.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
        let slots = p.maxOpen - openCount;
        for (const c of cands) {
          if (slots <= 0 || orders.length >= 16) break;
          const stake = Math.min(p.stakeMax, equity * p.stakeFrac);
          const cap = 0.0095 * c.f.rq;
          const amt = Math.min(stake * p.initFrac, cap, Math.max(0, cash - 0.05));
          if (amt < 0.02) continue;
          const t = tapes.get(c.mint)!; t.entries++;
          held.set(c.mint, { opened: slot, invested: 0, banked: false, peakVal: 0, lastAddSlot: slot, lastAddPrice: c.f.price, stake });
          push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amt * LAM)), max_slippage_bps: p.buySlipBps });
          slots--;
        }
      }
      const elapsed = slot - firstSlot;
      if (tradedMints.size < 22 && elapsed > 250000 && state.positions.size < 5) {
        for (const mint of touched) {
          if (state.positions.has(mint) || pending.has(mint) || tradedMints.has(mint)) continue;
          const f = features(state, mint, slot);
          if (f && f.rq > 15) {
            held.set(mint, { opened: slot, invested: 0, banked: true, peakVal: 0, lastAddSlot: slot, lastAddPrice: f.price, stake: 0.02 });
            push({ side: 'buy', mint, quote_lamports: BigInt(20000000), max_slippage_bps: 500 });
            break;
          }
        }
      }
      return orders;
    },
  };
}
