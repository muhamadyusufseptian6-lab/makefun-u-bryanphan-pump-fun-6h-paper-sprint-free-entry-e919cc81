// Probe-and-pyramid paper-trading bot for the Pump.fun 6h sprint (pumpfun-replay/v2).
//
// Design, derived from the kit's own dev-window data (24h, 1222 coins, 35 completions):
//  - 28 of the 35 completions are instant one-slot graduations (a 1-7 trade ladder to 85 SOL
//    inside the create slot). They are untradable at 2-slot latency and are ignored.
//  - The 7 organic completers all reach 85 SOL real reserves (price ~14.7x creation) but take
//    345-2205 slots, with 20-65% pullbacks on the way. The 12 coins that peak at 60-85 SOL
//    without completing then crash to 0.5-1.6x. So: ride winners, but bank and trail.
//  - Funnel (dev window): P(reach 5 | reach 2)=0.79, P(10|5)=0.66, P(20|10)=0.46,
//    P(40|20)=0.47, P(60|40)=0.62, P(85|60)=0.74. Winners prove themselves in stages;
//    losers die early. Probes stay tiny, adds only follow proof.
//  - At first reaching rq 10: coins with NO sells yet reach 40 SOL 26% of the time vs 12%
//    with sells; creator selling predicts P(complete)=0; many distinct buyers and many small
//    trades predict WORSE (a few big buyers driving the coin up is the good sign). So entry
//    requires: (near-)zero sells, creator has not sold, fast rise; it does NOT require many
//    buyers and does NOT cap the top buyer share.
//
// Rules:
//  - Probe: first time a coin's real SOL sits in [probeMin, probeMax], with sell SOL under
//    sellRatio of buy SOL, creator not sold, >= minTrades trades, >= minBuyers distinct
//    buyers. Probe = probeSol (capped by the 1%-of-reserve size cap). At most maxEntries
//    probes per coin, with a cooldown after an exit.
//  - Pyramid: while a position is open, on each real-SOL milestone (addMilestones) crossed
//    with the price above the last add and the position up, add addSol, up to stakeSol total.
//    Adds need recent net flow >= addMinFlow and no creator sell / no big sell since.
//  - Exits (whole position unless noted): a single big sell (>= max(2 SOL, 15% of real
//    SOL) in this batch) ends an UNPROVEN position only (value < proveMult * cost) —
//    cheap cut while the probe is small; once proven, big sells are noise the trail
//    must survive. Value < cost * (1 - stopLoss); trailing stop from peak once value >=
//    trailArm * cost (trail widens once real SOL passes rideRq); net-flow fade while
//    under fadePeak of peak; time stop when old and flat; dead coin (no trades for
//    deadSlots) while under cost. Creator sells do NOT exit a position (entry filter
//    only). Partial profit: once value >= tpAt * cost, sell tpPart of the tokens and let
//    the rest ride under the trailing stop.
//  - Guardrail pacing: if fills/coins lag the pace, tiny probe round trips (buy probeSol,
//    sell on landing) on liquid coins, only as a fallback.
//  - Deterministic: no clock, no randomness, no environment; iteration only over
//    insertion-ordered maps fed by the batch stream. Money amounts go out as floored
//    integer lamports; SOL floats are decision inputs only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Probe when real SOL first sits in this band. */
  probeMinRq: number;
  probeMaxRq: number;
  /** Probe only while the coin is this young (slots since CreateEvent); 0 = no limit.
   * Fast coins reach the band young; slow ones almost never complete. */
  maxAgeSlots: number;
  /** First probe size (SOL). */
  probeSol: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Sells so far must stay under this share of buys so far. */
  maxSellRatio: number;
  /** Trades seen before a probe. */
  minTrades: number;
  /** Distinct buyers seen before a probe. */
  minBuyers: number;
  /** Total SOL staked in one coin at most. */
  stakeSol: number;
  /** Real-SOL milestones that arm an add. */
  addMilestones: number[];
  /** SOL per pyramid add. */
  addSol: number;
  /** Add only while the position is up at least this (fraction of cost). */
  addIfUp: number;
  /** Add when the price is at least this far above the last add (negative allows a dip). */
  addStep: number;
  /** Add only while net SOL over addFlowWindow is at least this. */
  addMinFlow: number;
  /** Net-flow lookback for adds (slots). */
  addFlowWindow: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when value falls under cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: exit under peak * (1 - trail), once armed. */
  trail: number;
  /** Trail once real SOL passes this (completion is near, survive the grind). */
  rideRq: number;
  trailRide: number;
  /** Arm the trail once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Partial take-profit: sell tpPart of the tokens once value >= cost * tpAt. */
  tpAt: number;
  tpPart: number;
  /** Big-sell exit (single sell in this batch >= max(bigSellSol, rq*bigSellBps/1e4))
   * only while the position is unproven (value < cost * proveMult). Once proven, big
   * sells are noise the trail has to survive. */
  bigSellSol: number;
  bigSellBps: number;
  proveMult: number;
  /** Exit when net SOL over fadeWindow falls below -fadeSol while under fadePeak of peak. */
  fadeWindow: number;
  fadeSol: number;
  fadePeak: number;
  /** Exit after this many slots held while under (1 + holdIfUp) of cost. */
  maxHold: number;
  holdIfUp: number;
  /** Exit a dead coin (no trades for this long) while under cost. */
  deadSlots: number;
  /** Slots to wait after an exit before the same coin may be probed again. */
  cooldown: number;
  /** Most probes per coin over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing targets (fallback probes only). */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Curve fee (protocol + creator, 95 + 30 bps) used when valuing a position. */
  curveFee: number;
}

export const DEFAULT_PARAMS: Params = {
  probeMinRq: 20,
  probeMaxRq: 40,
  maxAgeSlots: 300,
  probeSol: 0.4,
  minBuySol: 0.01,
  maxSellRatio: 0.05,
  minTrades: 3,
  minBuyers: 2,
  stakeSol: 1.0,
  addMilestones: [30, 45],
  addSol: 0.25,
  addIfUp: 0,
  addStep: -0.03,
  addMinFlow: -0.5,
  addFlowWindow: 60,
  buySlipBps: 3000,
  stopLoss: 0.4,
  trail: 0.6,
  rideRq: 50,
  trailRide: 0.65,
  trailArm: 0.5,
  tpAt: 2.5,
  tpPart: 0.5,
  bigSellSol: 2,
  bigSellBps: 1500,
  proveMult: 1.3,
  fadeWindow: 120,
  fadeSol: 5,
  fadePeak: 0.8,
  maxHold: 6000,
  holdIfUp: 0.5,
  deadSlots: 600,
  cooldown: 300,
  maxEntries: 2,
  maxExposureSol: 8,
  targetCoins: 25,
  targetFills: 100,
  paceSecs: 14_400,
  curveFee: 0.0125,
};

const LAMPORTS = 1e9;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  devSold: boolean;
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  peakPrice: number;
}

interface Held {
  opened: number;
  invested: number;
  peakValue: number;
  lastAddPrice: number;
  lastAddRq: number;
  nextMilestone: number;
  tpTaken: boolean;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
  lastTradeSlot: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.addFlowWindow, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null, creator: null, trades: [], buySol: 0, sellSol: 0,
        buyers: new Set(), devSold: false, entries: 0,
        lastExit: -1e12, lastTradeSlot: -1e12, peakPrice: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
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
      /** Largest single sell on each mint in THIS batch only. */
      const batchMaxSell = new Map<Pubkey, number>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          t.lastTradeSlot = e.slot;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (price > t.peakPrice) t.peakPrice = price;
          if (e.is_buy) {
            t.buySol += sol;
            t.buyers.add(e.user);
          } else {
            t.sellSol += sol;
            if (sol > (batchMaxSell.get(e.mint) ?? 0)) batchMaxSell.set(e.mint, sol);
            if (t.creator !== null && e.user === t.creator) t.devSold = true;
          }
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Value of a held position now (SOL, curve + tx fees deducted).
      const valueOf = (mint: Pubkey): { value: number; rq: number; price: number } => {
        const pos = state.positions.get(mint)!;
        const curve = state.curves.get(mint)!;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - p.curveFee) - tx;
        const price = vq / vt;
        return { value, rq, price };
      };

      // Exits first: whole-position sells, plus one partial take-profit per position.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const { value, rq } = valueOf(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        // Exit triggers. A big sell ends an UNPROVEN position fast (cheap cut while the
        // probe is small); once the position is up proveMult, big sells are noise the
        // trail has to survive — runners take multi-SOL sells all the way up.
        let exit = h.exiting;
        const bigSellNow = (batchMaxSell.get(mint) ?? 0) >= Math.max(p.bigSellSol, rq * p.bigSellBps / 10_000);
        if (!exit && bigSellNow && value < cost * p.proveMult) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        const trail = rq >= p.rideRq ? p.trailRide : p.trail;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeSol && value < h.peakValue * p.fadePeak) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit && now - t.lastTradeSlot > p.deadSlots && value < cost) exit = true;
        if (exit) {
          h.exiting = true;
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending || pendingByMint.has(mint)) continue;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        // Partial take-profit: bank tpPart once, then let the rest ride.
        if (!h.tpTaken && value >= cost * p.tpAt) {
          if (pendingByMint.has(mint)) continue;
          if (orders.length >= cap) break;
          const tokens = BigInt(pos.token_amount);
          const part = (tokens * BigInt(Math.round(p.tpPart * 1000))) / 1000n;
          if (part <= 0n || part >= tokens) continue;
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          h.tpTaken = true;
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        let want = 0;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (rq < p.probeMinRq || rq > p.probeMaxRq) continue;
          if (p.maxAgeSlots > 0 && t.created !== null && now - t.created > p.maxAgeSlots) continue;
          if (t.trades.length < p.minTrades || t.buyers.size < p.minBuyers) continue;
          if (t.devSold) continue;
          if (t.sellSol > p.maxSellRatio * t.buySol) continue;
          want = p.probeSol;
        } else {
          // Pyramid into proof only: next milestone crossed, price above the last add,
          // position up, recent flow still positive, no rug signals.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          if (h.nextMilestone >= p.addMilestones.length) continue;
          if (rq < p.addMilestones[h.nextMilestone]!) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.addFlowWindow) < p.addMinFlow) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now, invested: amount, peakValue: 0, lastAddPrice: price,
            lastAddRq: rq, nextMilestone: 0, tpTaken: false, exiting: false,
            filled: false, lastValue: 0, lastTradeSlot: now,
          });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
          h.lastAddRq = rq;
          h.nextMilestone++;
        }
      }

      // Guardrail pacing: only late in the window, and only when fills or coins still
      // lag the pace. Probes are the guardrail minimum (0.01 SOL) and sell on landing.
      if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (pace <= 0.6) return orders;
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const probeSol = 0.01;
          const minRq = (probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
