// Dip-bounce recycler with a momentum/crowd breadth sleeve.
// Paper-trading bot for a six-hour Pump.fun replay: it buys liquid coins that
// have fallen to half-to-seven-tenths of their trailing peak and bounced off
// the trough, stages adds toward a five-SOL position while the marked gain
// stays above minus ten percent, and recycles capital out of stalled winners.
// A second sleeve buys crowded momentum near the peak when few positions are
// committed. Everything is deterministic: no clock, no randomness, no I/O
// beyond the replay protocol spoken by the vendored shim.
import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, Mark, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;
const SLEEVE_MAX = 3; // breadth sleeve concurrency cap; zero disables the sleeve
// The sleeve only opens while at most two positions are committed, so crowded
// momentum can never crowd out the dip-bounce core that carries the book.
const DIP_STAKE_SOL = 1.0;
const SLEEVE_STAKE_SOL = 2.0;
const POSITION_TARGET_SOL = 5.0;
const POSITION_CAP_RATIO = 0.97;
const ORDER_CAP_RATIO = 0.99;
const MIN_REAL_SOL = 13;
const PEAK_WINDOW_SLOTS = 1500;
const BAND_LOW = 0.5;
const BAND_HIGH = 0.7;
const BOUNCE_RATIO = 1.05;
const SLEEVE_NEAR_PEAK = 0.85;
const SLEEVE_MIN_AGE_SLOTS = 50;
const SLEEVE_MIN_BUYERS = 8;
const SLEEVE_COMMITTED_GATE = 2;
const ADD_MIN_GAIN = -0.1;
const TAKE_PROFIT_GAIN = 0.25;
const STOP_GAIN = -0.12;
const TRAIL_ARM_GAIN = 0.2;
const TRAIL_DROP_POINTS = 0.12;
const STALL_SLOTS = 200;
const STALL_MIN_GAIN = 0.1;
const MAX_HOLD_SLOTS = 1200;
const COOLDOWN_SLOTS = 150;
const CASH_RESERVE_SOL = 0.02;
const LIQUIDATION_HAIRCUT_BPS = 125;
const ENTRY_SLIPPAGE_BPS = 500;
const SLEEVE_SLIPPAGE_BPS = 10000;
const ADD_SLIPPAGE_BPS = 10000;
const EXIT_SLIPPAGE_BPS = 3000;
const MAX_COMMITTED = 5;
const MAX_ORDERS_PER_BATCH = 16;

interface TailTrade { readonly bought: boolean; readonly actor: string; readonly sol: number }
interface PriceTick { readonly slot: number; readonly px: number }
interface MintWatch {
  bornSlot: number;
  bornKnown: boolean;
  ticks: PriceTick[];
  tail: TailTrade[];
  lastSellSlot: number;
}
interface PositionMeta {
  sinceSlot: number;
  bestGain: number;
  bestGainSlot: number;
  sleeve: boolean;
  leaving: boolean;
}
interface Candidate {
  mint: string;
  maxBuyLamports: number;
  sleeveRank: number;
}

const watches = new Map<string, MintWatch>();
const metas = new Map<string, PositionMeta>();
const orderKinds = new Map<string, string>();
let orderCounter = 0;
let sleeveEntriesFilled = 0;

function watchFor(mint: string, slot: number): MintWatch {
  let found = watches.get(mint);
  if (found === undefined) {
    found = { bornSlot: slot, bornKnown: false, ticks: [], tail: [], lastSellSlot: -1_000_000 };
    watches.set(mint, found);
  }
  return found;
}

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken > 0n ? Number(virtualQuote) / Number(virtualToken) : 0;
}

function ingestEvents(batch: Batch, tradedNow: string[]): void {
  const seenNow = new Set<string>();
  for (const event of batch.events) {
    if (event.event === "CreateEvent") {
      const watch = watchFor(event.mint, event.slot);
      watch.bornSlot = event.slot;
      watch.bornKnown = true;
      watch.ticks.push({ slot: event.slot, px: curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)) });
    } else if (event.event === "TradeEvent") {
      const watch = watchFor(event.mint, event.slot);
      watch.ticks.push({ slot: event.slot, px: curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)) });
      watch.tail.push({ bought: event.is_buy, actor: event.user, sol: Number(BigInt(event.quote_amount)) / LAMPORTS });
      if (watch.tail.length > 12) watch.tail.splice(0, watch.tail.length - 12);
      if (!seenNow.has(event.mint)) { seenNow.add(event.mint); tradedNow.push(event.mint); }
    }
    const watch = watches.get(event.mint);
    if (watch !== undefined) {
      const floorSlot = batch.slot - PEAK_WINDOW_SLOTS;
      let drop = 0;
      while (drop < watch.ticks.length && watch.ticks[drop].slot < floorSlot) drop += 1;
      if (drop > 0) watch.ticks.splice(0, drop);
    }
  }
}

function ingestFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    const kind = orderKinds.get(fill.client_id);
    orderKinds.delete(fill.client_id);
    if (fill.status !== "filled") {
      // A refused or failed exit must not strand the position: clear the
      // leaving flag so the next batch can retry the sell or resume adds.
      const stranded = metas.get(fill.mint);
      if (fill.side === "sell" && stranded !== undefined) stranded.leaving = false;
      continue;
    }
    if (fill.side === "sell") {
      watchFor(fill.mint, fill.slot).lastSellSlot = fill.slot;
      if (!state.positions.has(fill.mint)) metas.delete(fill.mint);
      else {
        const remainder = metas.get(fill.mint);
        if (remainder !== undefined) remainder.leaving = false;
      }
    } else if (!metas.has(fill.mint)) {
      if (kind === "sleeve") sleeveEntriesFilled += 1;
      metas.set(fill.mint, {
        sinceSlot: fill.slot,
        bestGain: -9,
        bestGainSlot: fill.slot,
        sleeve: kind === "sleeve",
        leaving: false,
      });
    }
  }
}

function liquidationGain(state: BotState, mint: string, marks: Map<string, Mark>): number {
  const holding = state.positions.get(mint);
  if (holding === undefined || holding.cost_lamports <= 0n) return -9;
  const mark = marks.get(mint);
  const curve = state.curves.get(mint);
  const virtualQuote = mark !== undefined ? BigInt(mark.virtual_quote_reserves) : curve?.virtual_quote_reserves ?? 0n;
  const virtualToken = mark !== undefined ? BigInt(mark.virtual_token_reserves) : curve?.virtual_token_reserves ?? 0n;
  const realQuote = mark !== undefined ? BigInt(mark.real_quote_reserves) : curve?.real_quote_reserves ?? 0n;
  const tokens = Number(holding.token_amount);
  if (tokens <= 0 || virtualToken <= 0n) return -9;
  let proceeds = (Number(virtualQuote) * tokens) / (Number(virtualToken) + tokens);
  const realCap = Number(realQuote);
  if (proceeds > realCap) proceeds = realCap;
  proceeds *= 1 - LIQUIDATION_HAIRCUT_BPS / 10000;
  return proceeds / Number(holding.cost_lamports) - 1;
}

function flowStats(tail: TailTrade[], count: number): { buys: number; net: number; lastBuy: boolean } {
  const slice = tail.slice(-count);
  let buys = 0;
  let net = 0;
  for (const trade of slice) {
    if (trade.bought) { buys += 1; net += trade.sol; } else { net -= trade.sol; }
  }
  return { buys, net, lastBuy: slice.length > 0 && slice[slice.length - 1].bought };
}

function peakAndTrough(watch: MintWatch, nowSlot: number): { peak: number; trough: number; current: number } {
  // The trailing peak only counts ticks inside the last PEAK_WINDOW_SLOTS,
  // even for a mint that has not traded recently enough to prune its ticks.
  const floorSlot = nowSlot - PEAK_WINDOW_SLOTS;
  let peak = 0;
  let peakIndex = -1;
  for (let i = 0; i < watch.ticks.length; i += 1) {
    if (watch.ticks[i].slot < floorSlot) continue;
    if (watch.ticks[i].px > peak) { peak = watch.ticks[i].px; peakIndex = i; }
  }
  if (peakIndex < 0) return { peak: 0, trough: 0, current: 0 };
  let trough = peak;
  for (let i = peakIndex; i < watch.ticks.length; i += 1) {
    if (watch.ticks[i].px < trough) trough = watch.ticks[i].px;
  }
  const current = watch.ticks.length > 0 ? watch.ticks[watch.ticks.length - 1].px : 0;
  return { peak, trough, current };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const tradedNow: string[] = [];
    ingestEvents(batch, tradedNow);
    ingestFills(state, batch);
    const marks = new Map<string, Mark>();
    for (const mark of batch.marks) marks.set(mark.mint, mark);
    const orders: OrderInput[] = [];
    let queuedSpend = 0;
    const txFee = Number(state.txFeeLamports());
    const spendable = (): number =>
      Number(state.freeCashLamports()) - CASH_RESERVE_SOL * LAMPORTS - queuedSpend;
    const queueBuy = (mint: string, lamports: number, slippageBps: number, kind: string): boolean => {
      const amount = Math.floor(lamports);
      if (amount < 1_000_000 || orders.length >= MAX_ORDERS_PER_BATCH) return false;
      orderCounter += 1;
      const clientId = `q${orderCounter}`;
      orderKinds.set(clientId, kind);
      orders.push({ side: "buy", client_id: clientId, mint, quote_lamports: BigInt(amount), max_slippage_bps: slippageBps });
      queuedSpend += amount + txFee;
      return true;
    };

    const sellPending = new Set<string>();
    const buyPending = new Set<string>();
    let sleevePending = 0;
    for (const pending of state.pending.values()) {
      if (pending.order.side === "sell") sellPending.add(pending.order.mint);
      else {
        buyPending.add(pending.order.mint);
        if (orderKinds.get(pending.order.client_id) === "sleeve") sleevePending += 1;
      }
    }

    // Exits first for every open position; staged adds are collected here
    // and only queued after fresh entries, so adds never starve new entries
    // of the cash they need to open.
    const pendingAdds: { mint: string; room: number; orderCap: number }[] = [];
    for (const [mint, holding] of state.positions) {
      let meta = metas.get(mint);
      if (meta === undefined) {
        meta = { sinceSlot: batch.slot, bestGain: -9, bestGainSlot: batch.slot, sleeve: false, leaving: false };
        metas.set(mint, meta);
      }
      if (meta.leaving || sellPending.has(mint)) continue;
      const gain = liquidationGain(state, mint, marks);
      if (gain > meta.bestGain) { meta.bestGain = gain; meta.bestGainSlot = batch.slot; }
      const heldSlots = batch.slot - meta.sinceSlot;
      const stalledWinner =
        heldSlots >= STALL_SLOTS && gain > STALL_MIN_GAIN && batch.slot - meta.bestGainSlot >= STALL_SLOTS;
      const trailingOut = meta.bestGain >= TRAIL_ARM_GAIN && gain <= meta.bestGain - TRAIL_DROP_POINTS;
      if (
        gain >= TAKE_PROFIT_GAIN || gain <= STOP_GAIN || trailingOut || stalledWinner ||
        heldSlots >= MAX_HOLD_SLOTS
      ) {
        if (orders.length < MAX_ORDERS_PER_BATCH) {
          orderCounter += 1;
          const clientId = `q${orderCounter}`;
          orderKinds.set(clientId, "exit");
          orders.push({
            side: "sell", client_id: clientId, mint,
            token_amount: holding.token_amount, max_slippage_bps: EXIT_SLIPPAGE_BPS,
          });
          queuedSpend += txFee;
          meta.leaving = true;
        }
        continue;
      }
      if (gain >= ADD_MIN_GAIN) {
        const room = POSITION_TARGET_SOL * POSITION_CAP_RATIO * LAMPORTS - Number(holding.cost_lamports);
        const orderCap = ORDER_CAP_RATIO * Number(state.maxBuyLamports(mint));
        pendingAdds.push({ mint, room, orderCap });
      }
    }

    // Fresh entries scan every watched mint each batch: a dip signal that
    // formed while the book was full can still be taken when a slot frees,
    // and the dip core fills committed slots before the sleeve is considered.
    const tradedSet = new Set(tradedNow);
    let committed = state.committedPositionCount();
    const dipCandidates: Candidate[] = [];
    const sleeveCandidates: Candidate[] = [];
    for (const mint of watches.keys()) {
      if (state.positions.has(mint) || buyPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      const watch = watches.get(mint);
      if (curve === undefined || watch === undefined || curve.complete) continue;
      if (batch.slot - watch.lastSellSlot < COOLDOWN_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < MIN_REAL_SOL || watch.ticks.length === 0) continue;
      const { peak, trough, current } = peakAndTrough(watch, batch.slot);
      if (peak <= 0 || current <= 0) continue;
      const maxBuyLamports = ORDER_CAP_RATIO * Number(state.maxBuyLamports(mint));
      const flow6 = flowStats(watch.tail, 6);
      const troughRatio = trough / peak;
      const currentRatio = current / peak;
      if (
        watch.tail.length >= 6 && troughRatio >= BAND_LOW && troughRatio <= BAND_HIGH &&
        currentRatio >= BAND_LOW && currentRatio <= BAND_HIGH &&
        current >= trough * BOUNCE_RATIO &&
        flow6.buys >= 3 && flow6.net >= 0 && flow6.lastBuy
      ) {
        dipCandidates.push({ mint, maxBuyLamports, sleeveRank: 0 });
      }
      // The sleeve needs a fresh crowd: only mints trading in this very batch
      // qualify, never a stale breadth signal left over from an earlier slot.
      if (SLEEVE_MAX > 0 && tradedSet.has(mint) && watch.bornKnown && currentRatio >= SLEEVE_NEAR_PEAK && batch.slot - watch.bornSlot >= SLEEVE_MIN_AGE_SLOTS) {
        const buyers = new Set<string>();
        for (const trade of watch.tail) if (trade.bought) buyers.add(trade.actor);
        if (buyers.size >= SLEEVE_MIN_BUYERS && flow6.buys >= 4 && flow6.net > 0 && flow6.lastBuy) {
          sleeveCandidates.push({ mint, maxBuyLamports, sleeveRank: buyers.size * 10 + flow6.net });
        }
      }
    }

    let dipEntered = 0;
    for (const candidate of dipCandidates) {
      if (committed >= MAX_COMMITTED) break;
      // Entries open at their full nominal stake or not at all: shrinking an
      // entry to whatever cash happens to be free opens dust positions that
      // still consume a committed slot and invite churn.
      const stake = Math.min(DIP_STAKE_SOL * LAMPORTS, candidate.maxBuyLamports);
      if (spendable() < stake) continue;
      if (queueBuy(candidate.mint, stake, ENTRY_SLIPPAGE_BPS, "dip")) { committed += 1; dipEntered += 1; }
    }

    // The sleeve is a breadth filler, not a rival: it only opens on batches
    // where the dip core found nothing to buy.
    if (SLEEVE_MAX > 0 && dipEntered === 0) {
      sleeveCandidates.sort((a, b) => b.sleeveRank - a.sleeveRank);
      let sleeveOpen = sleevePending;
      for (const [mint, meta] of metas) {
        if (meta.sleeve && state.positions.has(mint)) sleeveOpen += 1;
      }
      for (const candidate of sleeveCandidates) {
        if (committed > SLEEVE_COMMITTED_GATE || committed >= MAX_COMMITTED) break;
        if (sleeveOpen >= SLEEVE_MAX) break;
        // The sleeve is a small breadth budget, not a second core book: at
        // most SLEEVE_MAX sleeve entries are filled over the whole replay.
        // Crowded momentum has negative forward drift in this universe, so
        // an uncapped sleeve churns the book to death; a capped one only
        // spends its few entries while the dip core is idle.
        if (sleeveEntriesFilled + sleevePending >= SLEEVE_MAX) break;
        if (state.positions.has(candidate.mint) || buyPending.has(candidate.mint)) continue;
        const stake = Math.min(SLEEVE_STAKE_SOL * LAMPORTS, candidate.maxBuyLamports);
        if (spendable() < stake) continue;
        if (queueBuy(candidate.mint, stake, SLEEVE_SLIPPAGE_BPS, "sleeve")) {
          committed += 1;
          sleeveOpen += 1;
          sleevePending += 1;
        }
      }
    }

    for (const add of pendingAdds) {
      queueBuy(add.mint, Math.min(add.room, add.orderCap, spendable()), ADD_SLIPPAGE_BPS, "add");
    }

    return orders;
  },
});
