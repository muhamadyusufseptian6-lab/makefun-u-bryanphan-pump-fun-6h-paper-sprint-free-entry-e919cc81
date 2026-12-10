// Grinder-rider v4 — Pump.fun 6h Paper Sprint (v3, strategy v4).
//
// v3 (official grade-local dev): -2.21 SOL. Harvesting fixed the big losers
// (EMr3 -1.94 -> +0.14, 5Npt -1.91 -> +0.21) but two coins still lost -1.19
// each: H8XT (5.64x already at trade #20) and 6Z5BAVCx57. Coins that have
// already run >4x by trade #20 have little upside left vs collapse risk,
// while the four best grinders were all 2.95-3.94x at trade #20.
//
// v4 changes ONLY the entry filter: price at the trade-#20 check must now be
// between 2.5x and 4x of create (was: >= 2.5x, no cap). Everything else is
// v3 unchanged (harvest 50% at 2x avg cost, 50% of rest at 3x, 25% trail
// armed at +50%, -20% hard stop, +25% adds to 2 SOL max).
//
// Deterministic: exact BigInt price ratios, first-seen iteration order, no
// clock, no randomness, no environment reads.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters ----
const CHECK_TRADES = 20; // decide once a mint has 20 trades
// v4: cap the run-up at check — coins already >4x by trade #20 have little
// upside left vs collapse risk (H8XT was 5.64x at trade 20 and lost -1.19;
// the four best grinders were all 2.95-3.94x at trade 20).
const MIN_RUNUP_NUM = 5n; // price at check must be >= 2.5x create (5/2)
const MIN_RUNUP_DEN = 2n;
const MAX_RUNUP_NUM = 4n; // ...and <= 4x create (4/1)
const MAX_RUNUP_DEN = 1n;
const MIN_REAL_SOL = 20n * LAMPORTS_PER_SOL; // real SOL reserve at check
const NEAR_HIGH_NUM = 9n; // price at check must be >= 90% of running peak (9/10)
const NEAR_HIGH_DEN = 10n;
const FIRST_BUY = LAMPORTS_PER_SOL / 2n; // 0.5 SOL first buy
const ADD_BUY = LAMPORTS_PER_SOL / 2n; // 0.5 SOL per add
const MAX_INVEST = 2n * LAMPORTS_PER_SOL; // 2 SOL max per coin
const ADD_STEP_NUM = 5n; // add when price is >= 25% above last buy (5/4)
const ADD_STEP_DEN = 4n;
const HARVEST1_NUM = 2n; // sell half at 2x average cost
const HARVEST1_DEN = 1n;
const HARVEST2_NUM = 3n; // sell half of the rest at 3x average cost
const HARVEST2_DEN = 1n;
const TRAIL_ARM_NUM = 3n; // trailing stop arms at +50% over average cost (3/2)
const TRAIL_ARM_DEN = 2n;
const TRAIL_NUM = 3n; // sell when price falls to 75% of peak (3/4)
const TRAIL_DEN = 4n;
const HARD_SL_NUM = 4n; // hard stop at -20% under average cost (4/5)
const HARD_SL_DEN = 5n;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 10_000;
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 200n; // 0.005 SOL

/** Create-time price of a mint, as a virtual-quote / virtual-token ratio. */
const createPrice = new Map<string, { q: bigint; t: bigint }>();
/** Running peak price per mint since create. */
const peaks = new Map<string, { q: bigint; t: bigint }>();
/** Mints whose trade-#20 check has been evaluated (decide once). */
const checked = new Set<string>();
/** Mints already bought or skipped: never re-enter. */
const decided = new Set<string>();
/** Open positions: cost basis, size, last buy price, peak since entry, harvest stage. */
const entries = new Map<
  string,
  {
    costQ: bigint;
    tokens: bigint;
    invested: bigint;
    lastAdd: { q: bigint; t: bigint };
    peak: { q: bigint; t: bigint };
    harvestStage: number; // 0 = none sold, 1 = first tranche sold, 2 = second sold
  }
>();

/** priceA >= priceB * num / den, with prices as {q, t} ratios. All BigInt. */
function priceAtLeast(a: { q: bigint; t: bigint }, b: { q: bigint; t: bigint }, num: bigint, den: bigint): boolean {
  return a.q * b.t * den >= b.q * a.t * num;
}

function priceAtMost(a: { q: bigint; t: bigint }, b: { q: bigint; t: bigint }, num: bigint, den: bigint): boolean {
  return a.q * b.t * den <= b.q * a.t * num;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;

    // Fold this batch's fills into the position table first.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const q = BigInt(f.quote_lamports);
        const t = BigInt(f.token_amount);
        const prev = entries.get(f.mint);
        if (prev === undefined) {
          entries.set(f.mint, {
            costQ: q,
            tokens: t,
            invested: q,
            lastAdd: { q, t },
            peak: { q, t },
            harvestStage: 0,
          });
        } else {
          prev.costQ += q;
          prev.tokens += t;
          prev.invested += q;
          prev.lastAdd = { q, t };
          if (priceAtLeast({ q, t }, prev.peak, 1n, 1n)) prev.peak = { q, t };
        }
      }
      if (f.side === 'buy') decided.add(f.mint); // filled, rejected or failed: decided
      if (f.side === 'sell' && f.status === 'filled') {
        // Reduce the position pro-rata by the tokens sold.
        const sold = BigInt(f.token_amount);
        const prev = entries.get(f.mint);
        if (prev !== undefined) {
          if (sold >= prev.tokens) {
            entries.delete(f.mint);
          } else {
            prev.costQ = (prev.costQ * (prev.tokens - sold)) / prev.tokens;
            prev.tokens -= sold;
          }
        }
      }
    }

    // Mints with a sell already in flight: never send a second sell.
    const sellPending = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') sellPending.add(p.order.mint);
    }

    // Track running peaks for mints seen in this batch.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        createPrice.set(e.mint, { q: BigInt(e.virtual_sol_reserves), t: BigInt(e.virtual_token_reserves) });
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined) continue;
      const now = { q: curve.virtual_quote_reserves, t: curve.virtual_token_reserves };
      const peak = peaks.get(e.mint);
      if (peak === undefined || priceAtLeast(now, peak, 1n, 1n)) peaks.set(e.mint, now);
    }

    // Cash and position slots tracked locally so one batch never over-commits.
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // ---- exits, harvests and adds on open positions ----
    for (const [mint, pos] of entries) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (sellPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined || pos.tokens === 0n) continue;
      const now = { q: curve.virtual_quote_reserves, t: curve.virtual_token_reserves };
      if (priceAtLeast(now, pos.peak, 1n, 1n)) pos.peak = now;
      const avg = { q: pos.costQ, t: pos.tokens }; // average cost per token
      const hardStop = priceAtMost(now, avg, HARD_SL_NUM, HARD_SL_DEN);
      const trailHit =
        priceAtLeast(pos.peak, avg, TRAIL_ARM_NUM, TRAIL_ARM_DEN) && priceAtMost(now, pos.peak, TRAIL_NUM, TRAIL_DEN);
      if (hardStop || trailHit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        sellPending.add(mint);
        continue;
      }
      // Harvest tranches on the way up: half at 2x average cost, half of the
      // rest at 3x. The fill updates the position pro-rata; the stage flag
      // moves only when the sell is SENT (the fill may lag a batch).
      if (pos.harvestStage === 0 && priceAtLeast(now, avg, HARVEST1_NUM, HARVEST1_DEN)) {
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
          sellPending.add(mint);
          pos.harvestStage = 1;
          continue;
        }
      }
      if (pos.harvestStage === 1 && priceAtLeast(now, avg, HARVEST2_NUM, HARVEST2_DEN)) {
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
          sellPending.add(mint);
          pos.harvestStage = 2;
          continue;
        }
      }
      // Add on a new high: price >= 25% above the last buy's fill price.
      if (pos.invested < MAX_INVEST && priceAtLeast(now, pos.lastAdd, ADD_STEP_NUM, ADD_STEP_DEN)) {
        const cap = state.maxBuyLamports(mint);
        const room = MAX_INVEST - pos.invested;
        const amount = cap < ADD_BUY ? cap : ADD_BUY;
        const sized = amount < room ? amount : room;
        if (sized >= MIN_BUY_LAMPORTS && free >= sized + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: sized, max_slippage_bps: BUY_SLIPPAGE_BPS });
          free -= sized + tx;
        }
      }
    }

    // ---- entries: the trade-#20 grinder check ----
    if (slots > 0) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        if (decided.has(mint) || checked.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          checked.add(mint);
          continue;
        }
        if (curve.trades < CHECK_TRADES) continue;
        checked.add(mint);
        const create = createPrice.get(mint);
        if (create === undefined) continue;
        if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
        const now = { q: curve.virtual_quote_reserves, t: curve.virtual_token_reserves };
        if (!priceAtLeast(now, create, MIN_RUNUP_NUM, MIN_RUNUP_DEN)) continue;
        if (!priceAtMost(now, create, MAX_RUNUP_NUM, MAX_RUNUP_DEN)) continue;
        const peak = peaks.get(mint);
        if (peak === undefined || !priceAtLeast(now, peak, NEAR_HIGH_NUM, NEAR_HIGH_DEN)) continue;
        // Qualifies: probe the grinder.
        decided.add(mint);
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY_LAMPORTS) continue;
        const amount = cap < FIRST_BUY ? cap : FIRST_BUY;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        slots -= 1;
      }
    }
    return orders;
  },
});
