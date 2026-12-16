// Deterministic pump.fun paper bot: hello -> batch -> orders, decided per slot.
// Three sleeves (reserve climb, crowd momentum, early sweep) plus a tiny probe
// backstop for the 20-coin guardrail. No clock, random, network, or env reads:
// every decision is a pure function of the hello caps and the batch stream.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
type Sleeve = 'climb' | 'crowd' | 'sweep' | 'probe';

interface Coin {
  creator: string;
  createdSlot: number;
  initPrice: number; // virtual quote / virtual token at create (scaled)
  buyers: Set<string>;
  trades: number;
  buyCount: number;
  sellCount: number;
  buySol: number;
  sellSol: number;
  creatorSold: boolean;
  creatorCreateBuy: number;
  recent: { slot: number; user: string; sol: number }[];
  danger: boolean; // creator sell or whale sell seen in the current batch
}
interface Held {
  sleeve: Sleeve;
  fillSlot: number;
  peak: number; // best estimated return ratio (value / cost)
  sellSent: boolean;
}
interface Plan { sleeve: Sleeve; mint: string; ticket: number; score: number }

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const attempted = new Set<string>();
const pendingPlan = new Map<string, Plan>(); // client_id -> plan
let firstSlot = -1;
let orderSeq = 0;
let sweepTrips = 0;
let probeTrips = 0;
let roundTrips = 0;

const PARAMS: Record<Sleeve, { tp: number; sl: number; maxHold: number }> = {
  climb: { tp: 0.60, sl: -0.16, maxHold: 1200 },
  crowd: { tp: 0.34, sl: -0.17, maxHold: 1150 },
  sweep: { tp: 0.14, sl: -0.14, maxHold: 24 },
  probe: { tp: 0, sl: -1, maxHold: 0 },
};

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}
// Estimated net sell proceeds: constant-product output less ~1.25% curve fees.
function valueOf(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  const t = Number(tokens);
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / SOL;
  if (t <= 0 || vt <= 0) return 0;
  return (vq * t) / (vt + t) * 0.9875;
}
function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}
function ruggy(coin: Coin): boolean {
  return coin.creatorSold || coin.creatorCreateBuy > 2.4 ||
    (coin.buySol > 0 && coin.sellSol > 0.49 * coin.buySol);
}
function freshFlow(coin: Coin, slot: number, window: number): { sol: number; wallets: number } {
  let sol = 0;
  const wallets = new Set<string>();
  for (const r of coin.recent) {
    if (slot - r.slot <= window) { sol += r.sol; wallets.add(r.user); }
  }
  return { sol, wallets: wallets.size };
}

function classify(state: BotState, mint: string, slot: number): Plan | null {
  const coin = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!coin || !curve || curve.complete || ruggy(coin)) return null;
  const reserve = reserveSol(state, mint);
  const age = slot - coin.createdSlot;
  const ratio = coin.initPrice > 0 ? priceOf(state, mint) / coin.initPrice : 0;
  const nonCreatorBuyers = coin.buyers.size - (coin.buyers.has(coin.creator) ? 1 : 0);

  // Main risk: a mature curve (age >= 400 slots; fresh curves are mostly
  // bundled launches that dump) in mid-climb, broadly bought, fresh inflow
  // still arriving. Ticket scales with inflow; the 1%-of-reserve cap must
  // nearly fit it, which itself filters for deeper reserves on big tickets.
  const climbFlow = freshFlow(coin, slot, 110);
  if (reserve >= 18 && reserve <= 55 && nonCreatorBuyers >= 15 && age >= 400 &&
      climbFlow.sol >= 1.5 && climbFlow.wallets >= 6) {
    return { sleeve: 'climb', mint, ticket: climbFlow.sol >= 3 ? 0.52 : 0.20, score: 300 + reserve + nonCreatorBuyers };
  }
  // Crowd momentum: many distinct buyers, few sellers, fresh inflow still hot.
  const flow = freshFlow(coin, slot, 110);
  if (age >= 50 && age <= 1100 && coin.buyers.size >= 50 && coin.trades >= 80 &&
      coin.sellCount <= 0.24 * Math.max(1, coin.buyCount) && reserve >= 9 &&
      ratio >= 1.18 && ratio <= 2.1 && flow.sol >= 1.8 && flow.wallets >= 13) {
    const ticket = flow.sol >= 4 ? 0.085 : 0.055;
    return { sleeve: 'crowd', mint, ticket, score: 200 + flow.sol * 4 + coin.buyers.size / 10 };
  }
  // Early sweep: breadth for the guardrail, tiny ticket, very short leash.
  if (age <= 38 && reserve >= 5 && coin.buyers.size >= 7 &&
      coin.buySol >= 2.0 * Math.max(0.001, coin.sellSol) && sweepTrips < 24) {
    return { sleeve: 'sweep', mint, ticket: 0.04, score: 100 + reserve };
  }
  return null;
}

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const touched = new Set<string>();

  for (const coin of coins.values()) coin.danger = false;
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        creator: e.creator, createdSlot: e.slot,
        initPrice: Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves)),
        buyers: new Set(), trades: 0, buyCount: 0, sellCount: 0,
        buySol: 0, sellSol: 0, creatorSold: false, creatorCreateBuy: 0,
        recent: [], danger: false,
      });
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          creator: e.creator, createdSlot: e.slot, initPrice: 0,
          buyers: new Set(), trades: 0, buyCount: 0, sellCount: 0,
          buySol: 0, sellSol: 0, creatorSold: false, creatorCreateBuy: 0,
          recent: [], danger: false,
        };
        coins.set(e.mint, coin);
      }
      const sol = Number(e.quote_amount) / SOL;
      coin.trades += 1;
      touched.add(e.mint);
      if (e.is_buy) {
        coin.buyCount += 1; coin.buySol += sol; coin.buyers.add(e.user);
        if (e.user === coin.creator && e.slot - coin.createdSlot <= 2) coin.creatorCreateBuy += sol;
        if (e.user !== coin.creator) coin.recent.push({ slot: e.slot, user: e.user, sol });
      } else {
        coin.sellCount += 1; coin.sellSol += sol;
        if (e.user === coin.creator) { coin.creatorSold = true; coin.danger = true; }
        if (sol >= 0.29 * Math.max(0.001, Number(e.real_quote_reserves) / SOL)) coin.danger = true;
      }
      while (coin.recent.length > 0 && slot - coin.recent[0].slot > 160) coin.recent.shift();
    }
  }

  // Fills: register held positions from our own client ids; count round trips.
  for (const f of batch.fills) {
    const plan = pendingPlan.get(f.client_id);
    if (plan) pendingPlan.delete(f.client_id);
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && plan) {
      held.set(f.mint, { sleeve: plan.sleeve, fillSlot: f.slot, peak: 1, sellSent: false });
    } else if (f.side === 'sell') {
      if (held.delete(f.mint)) roundTrips += 1;
    }
  }
  // Drop metadata for positions the harness closed (complete/flatten).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // --- Exits first: danger, take-profit, stop-loss, trailing, stale, max hold.
  for (const [mint, pos] of state.positions) {
    const meta = held.get(mint);
    if (!meta || meta.sellSent || orders.length >= maxOrders) continue;
    if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    const value = valueOf(state, mint, pos.token_amount);
    const ret = cost > 0 ? value / cost - 1 : 0;
    if (value / Math.max(cost, 1e-9) > meta.peak) meta.peak = value / Math.max(cost, 1e-9);
    const age = slot - meta.fillSlot;
    const p = PARAMS[meta.sleeve];
    const coin = coins.get(mint);
    let exit = false;
    if (meta.sleeve === 'probe') exit = true; // sell on landing
    else if (coin?.danger) exit = true;
    else if (ret >= p.tp) exit = true;
    else if (ret <= p.sl) exit = true;
    else if (meta.sleeve === 'climb' && meta.peak >= 1.18 && ret <= (meta.peak - 1) * 0.65) exit = true;
    else if (meta.sleeve === 'crowd' && meta.peak >= 1.5 && ret <= (meta.peak - 1) * 0.7) exit = true;
    else if (meta.sleeve === 'crowd' && age >= 390 && ret < 0.05) exit = true;
    else if (age >= p.maxHold && !(meta.sleeve === 'climb' && ret >= 0.25 && age < 2400)) exit = true;
    if (exit) {
      meta.sellSent = true;
      orders.push({
        side: 'sell', mint, token_amount: pos.token_amount,
        max_slippage_bps: 1800, client_id: `s${++orderSeq}`,
      });
    }
  }

  // --- Entries.
  let equity = Number(state.cash) / SOL;
  let exposure = 0;
  for (const [mint, pos] of state.positions) {
    equity += valueOf(state, mint, pos.token_amount);
    exposure += Number(pos.cost_lamports) / SOL;
  }
  const riskOn = equity >= 9.45;
  const scale = equity < 9.7 ? 0.5 : 1;
  let free = Number(state.freeCashLamports()) / SOL;
  const tx = Number(state.txFeeLamports()) / SOL;
  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  let buys = 0;

  const plans: Plan[] = [];
  for (const mint of touched) {
    if (attempted.has(mint) || state.positions.has(mint)) continue;
    const plan = classify(state, mint, slot);
    if (plan) plans.push(plan);
  }
  // Probe backstop: only when the 20-coin pace is behind schedule.
  const elapsed = slot - firstSlot;
  const doneCoins = roundTrips + held.size;
  const paceNeed = elapsed > 30000 ? 20 : elapsed > 9000 ? Math.floor(elapsed / 2600) : 0;
  if (probeTrips < 14 && doneCoins < paceNeed) {
    for (const mint of touched) {
      if (attempted.has(mint) || state.positions.has(mint)) continue;
      const coin = coins.get(mint);
      if (coin && !ruggy(coin) && reserveSol(state, mint) >= 1.2 && coin.buyers.size >= 4) {
        plans.push({ sleeve: 'probe', mint, ticket: 0.011, score: 10 + reserveSol(state, mint) });
        break;
      }
    }
  }
  plans.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const plan of plans) {
    if (buys >= 3 || slots <= 0 || orders.length >= maxOrders) break;
    if (plan.sleeve !== 'probe' && !riskOn) continue;
    if (plan.sleeve === 'sweep' && [...held.values()].filter((h) => h.sleeve === 'sweep').length >= 3) continue;
    const want = plan.ticket * (plan.sleeve === 'probe' ? 1 : scale);
    if (exposure + want > 4.5) continue;
    const cap = Number(state.maxBuyLamports(plan.mint)) / SOL;
    const amount = Math.min(want, cap);
    if (amount < 0.85 * want || amount < 0.0105) continue; // cap must nearly fit; guardrail floor
    if (free < amount + tx) continue;
    const id = `b${++orderSeq}`;
    pendingPlan.set(id, plan);
    attempted.add(plan.mint);
    if (plan.sleeve === 'sweep') sweepTrips += 1;
    if (plan.sleeve === 'probe') probeTrips += 1;
    orders.push({
      side: 'buy', mint: plan.mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: 700, client_id: id,
    });
    free -= amount + tx;
    exposure += amount;
    slots -= 1;
    buys += 1;
  }
  return orders;
}
