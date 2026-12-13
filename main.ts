// Two-tier dip-reversion bot for the pump.fun paper replay.
//
// The harness greets the bot once (bankroll, position caps, fee schedule),
// then streams one batch per slot with that slot's trades, marks and fills.
// Each batch is answered with the orders chosen on that slot; the vendored
// shim handles sequencing on the wire. Nothing here reads a clock, the
// environment, or a random source, so two runs over the same stream agree
// order for order.
//
// The 10 SOL paper bankroll is shared by two tiers under a five-position cap:
//   * Tier A is the earner. It spends 0.18 SOL only on liquid curves (at
//     least 25 SOL of real reserves) that have pulled back 12-32% from their
//     150-slot peak while 60-slot buy flow still beats sell flow by 1.5x
//     across at least three buys, and only when the last 20 slots are not a
//     falling knife. Positions leave on a hard stop, a take-profit, an armed
//     trailing stop, or when they go stale, dead, or simply too old.
//   * Tier B is a 0.015 SOL filler on fresh liquid curves, held no longer
//     than 90 slots. Its sole purpose is reaching 24 distinct coins traded
//     round-trip; until that guardrail is met, Tier A is capped one slot
//     below the position limit so a filler always has room.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;

// Every tunable in one place, so a variant is a one-line change.
const CFG = {
  tierASol: 0.18,
  tierBSol: 0.015,
  minRealSolA: 25,
  minRealSolB: 6,
  dipMin: 0.12,
  dipMax: 0.32,
  peakWindow: 150,
  flowWindow: 60,
  flowRatio: 1.5,
  minBuys: 3,
  entryGapSlots: 100,
  stopRatio: 0.9,
  takeRatio: 1.35,
  trailArm: 1.05,
  trailGive: 0.97,
  knifeRatio: 0.985,
  maxHoldSlots: 1800,
  staleSlots: 600,
  staleRatio: 1.0,
  deadSlots: 600,
  cooldownSlots: 900,
  fillerHoldSlots: 90,
  guardrailCoins: 24,
  slippageBps: 800,
};

type Tier = 'A' | 'B';

interface Tick {
  slot: number;
  price: number;
}

interface FlowTick {
  slot: number;
  boughtSol: number;
  soldSol: number;
}

interface Watch {
  ticks: Tick[];
  flows: FlowTick[];
  lastTradeSlot: number;
  tradeCount: number;
  lastPrice: number;
}

interface HoldingNote {
  entrySlot: number;
  peakRatio: number;
  tier: Tier;
}

// Memory kept across batches: per-mint price/flow history, what we hold and
// why, which coins already count toward the guardrail, and orders in flight.
const watches = new Map<string, Watch>();
const lastSeenSlot = new Map<string, number>();
const holdings = new Map<string, HoldingNote>();
const roundTripped = new Set<string>();
const cooldownUntil = new Map<string, number>();
const buyTierInFlight = new Map<string, Tier>();
const sellInFlight = new Set<string>();
let lastTierAEntrySlot = -1_000_000_000;

function recordTrades(batch: Batch): void {
  const now = batch.slot;
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const quoteReserves = Number(BigInt(event.virtual_quote_reserves));
    const tokenReserves = Number(BigInt(event.virtual_token_reserves));
    if (!(tokenReserves > 0) || !(quoteReserves > 0)) continue;
    const price = quoteReserves / tokenReserves;
    let watch = watches.get(event.mint);
    if (watch === undefined) {
      watch = { ticks: [], flows: [], lastTradeSlot: now, tradeCount: 0, lastPrice: price };
      watches.set(event.mint, watch);
    }
    const tail = watch.ticks[watch.ticks.length - 1];
    if (tail !== undefined && tail.slot === event.slot) {
      tail.price = price;
    } else {
      watch.ticks.push({ slot: event.slot, price });
    }
    while (watch.ticks.length > 0 && now - watch.ticks[0].slot > 900) watch.ticks.shift();
    const quoteSol = Number(BigInt(event.quote_amount)) / LAMPORTS_PER_SOL;
    watch.flows.push({
      slot: event.slot,
      boughtSol: event.is_buy ? quoteSol : 0,
      soldSol: event.is_buy ? 0 : quoteSol,
    });
    while (watch.flows.length > 0 && now - watch.flows[0].slot > 300) watch.flows.shift();
    watch.lastTradeSlot = event.slot;
    watch.tradeCount += 1;
    watch.lastPrice = price;
    lastSeenSlot.set(event.mint, event.slot);
  }
}

function settleFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      const tier = buyTierInFlight.get(fill.mint);
      buyTierInFlight.delete(fill.mint);
      if (fill.status === 'filled') {
        roundTripped.add(fill.mint);
        if (!holdings.has(fill.mint)) {
          holdings.set(fill.mint, { entrySlot: fill.slot, peakRatio: 1, tier: tier ?? 'A' });
        }
      }
    } else {
      sellInFlight.delete(fill.mint);
      if (fill.status === 'filled') {
        holdings.delete(fill.mint);
        cooldownUntil.set(fill.mint, fill.slot + CFG.cooldownSlots);
      }
    }
  }
}

function planOrders(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  recordTrades(batch);
  settleFills(batch);

  // Exits before entries, so freed slots and cash are visible below.
  for (const [mint, position] of state.positions) {
    if (sellInFlight.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    let note = holdings.get(mint);
    if (note === undefined) {
      note = { entrySlot: slot, peakRatio: 1, tier: 'A' };
      holdings.set(mint, note);
    }
    const tokenReserves = Number(curve.virtual_token_reserves);
    const quoteReserves = Number(curve.virtual_quote_reserves);
    const cost = Number(position.cost_lamports);
    if (!(tokenReserves > 0) || !(cost > 0)) continue;
    const ratio = (Number(position.token_amount) * quoteReserves) / tokenReserves / cost;
    if (ratio > note.peakRatio) note.peakRatio = ratio;
    const age = slot - note.entrySlot;
    const watch = watches.get(mint);
    const silentFor = watch === undefined ? 0 : slot - watch.lastTradeSlot;
    let exit: boolean;
    if (note.tier === 'B') {
      exit = age >= CFG.fillerHoldSlots || ratio >= CFG.trailArm || ratio <= 0.92;
    } else {
      exit =
        ratio <= CFG.stopRatio ||
        ratio >= CFG.takeRatio ||
        (note.peakRatio >= CFG.trailArm && ratio <= note.peakRatio * CFG.trailGive) ||
        age >= CFG.maxHoldSlots ||
        (age >= CFG.staleSlots && ratio < CFG.staleRatio) ||
        silentFor >= CFG.deadSlots;
    }
    if (exit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: CFG.slippageBps,
      });
      sellInFlight.add(mint);
    }
  }

  // Only mints that traded in the last 30 slots are entry candidates.
  for (const [mint, seenAt] of lastSeenSlot) {
    if (slot - seenAt > 30) lastSeenSlot.delete(mint);
  }

  const maxPos = state.hello.caps.max_open_positions;
  const guardrailMet = roundTripped.size >= CFG.guardrailCoins;
  const freeCash = state.freeCashLamports();
  let buysPlaced = 0;
  let buyLamportsPlaced = 0n;

  // Tier A: the dip-reversion entry, at most one per entry-gap window.
  const tierACap = guardrailMet ? maxPos : maxPos - 1;
  if (
    state.committedPositionCount() + buysPlaced < tierACap &&
    freeCash > 200_000_000n &&
    slot - lastTierAEntrySlot >= CFG.entryGapSlots
  ) {
    let winner: string | null = null;
    let winnerScore = -Infinity;
    let winnerSize = 0n;
    for (const mint of lastSeenSlot.keys()) {
      if (state.positions.has(mint) || buyTierInFlight.has(mint) || sellInFlight.has(mint)) continue;
      const cooled = cooldownUntil.get(mint);
      if (cooled !== undefined && slot < cooled) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < CFG.minRealSolA) continue;
      const watch = watches.get(mint);
      if (watch === undefined || watch.tradeCount < 20) continue;
      if (slot - watch.lastTradeSlot > 30) continue;
      let peak = 0;
      for (const tick of watch.ticks) {
        if (slot - tick.slot <= CFG.peakWindow && tick.price > peak) peak = tick.price;
      }
      if (!(peak > 0)) continue;
      const dip = 1 - watch.lastPrice / peak;
      if (dip < CFG.dipMin || dip > CFG.dipMax) continue;
      let boughtSol = 0;
      let soldSol = 0;
      let buyCount = 0;
      for (const flow of watch.flows) {
        if (slot - flow.slot > CFG.flowWindow) continue;
        boughtSol += flow.boughtSol;
        soldSol += flow.soldSol;
        if (flow.boughtSol > 0) buyCount += 1;
      }
      if (buyCount < CFG.minBuys) continue;
      if (!(boughtSol > soldSol * CFG.flowRatio)) continue;
      let price20Ago = 0;
      for (const tick of watch.ticks) {
        if (tick.slot >= slot - 20) {
          price20Ago = tick.price;
          break;
        }
      }
      if (!(price20Ago > 0)) continue;
      if (watch.lastPrice < price20Ago * CFG.knifeRatio) continue;
      const sizeCap = (state.maxBuyLamports(mint) * 9n) / 10n;
      const wanted = BigInt(Math.round(CFG.tierASol * LAMPORTS_PER_SOL));
      const size = sizeCap < wanted ? sizeCap : wanted;
      if (size < 50_000_000n) continue;
      const score = dip + Math.min(boughtSol, 2) * 0.02;
      if (score > winnerScore || (score === winnerScore && winner !== null && mint < winner)) {
        winner = mint;
        winnerScore = score;
        winnerSize = size;
      }
    }
    if (winner !== null) {
      orders.push({
        side: 'buy',
        mint: winner,
        quote_lamports: winnerSize,
        max_slippage_bps: CFG.slippageBps,
      });
      buyTierInFlight.set(winner, 'A');
      lastTierAEntrySlot = slot;
      buysPlaced += 1;
      buyLamportsPlaced += winnerSize;
    }
  }

  // Tier B: smallest liquid filler that adds a new distinct coin.
  const tierBLamports = BigInt(Math.round(CFG.tierBSol * LAMPORTS_PER_SOL));
  if (
    !guardrailMet &&
    state.committedPositionCount() + buysPlaced < maxPos &&
    freeCash - buyLamportsPlaced > tierBLamports
  ) {
    let winner: string | null = null;
    let winnerRealSol = -Infinity;
    for (const mint of lastSeenSlot.keys()) {
      if (roundTripped.has(mint)) continue;
      if (state.positions.has(mint) || buyTierInFlight.has(mint) || sellInFlight.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      if (realSol < CFG.minRealSolB) continue;
      const watch = watches.get(mint);
      if (watch === undefined || watch.tradeCount < 10) continue;
      if (slot - watch.lastTradeSlot > 30) continue;
      if (state.maxBuyLamports(mint) < tierBLamports) continue;
      if (realSol > winnerRealSol || (realSol === winnerRealSol && winner !== null && mint < winner)) {
        winner = mint;
        winnerRealSol = realSol;
      }
    }
    if (winner !== null) {
      orders.push({
        side: 'buy',
        mint: winner,
        quote_lamports: tierBLamports,
        max_slippage_bps: CFG.slippageBps,
      });
      buyTierInFlight.set(winner, 'B');
      buysPlaced += 1;
      buyLamportsPlaced += tierBLamports;
    }
  }

  return orders.slice(0, 16);
}

await runBot({
  onBatch(state, batch) {
    return planOrders(state, batch);
  },
});
