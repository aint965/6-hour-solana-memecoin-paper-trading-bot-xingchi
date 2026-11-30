// Surge Hunter — a paper-trading bot for the make.fun 6-hour Solana memecoin sprint.
//
// Strategy in one paragraph: watch every pump.fun bonding curve from its CreateEvent,
// keep a short tape of its trades, and buy only young coins (at least 60 slots old —
// the first ~24 seconds of a launch are mostly bundled dumps, but waiting 300 slots
// misses the run) whose tape shows strong, accelerating buying over a 90-slot window
// (net SOL flowing in, several distinct buyers, price rising and sitting near its
// window high). No cap is put on a single wallet's share of the buying: the winners
// are whale-driven early, and capping that share excluded them. Winners are pyramided
// in small adds only while the price keeps stepping up; once a curve holds 50+ SOL of
// real reserves the bot rides toward migration with wide stops instead of selling
// into the take-profit. Every position exits on a take-profit (+40%: winners peak
// near +40-50% and reverse, so +50% and +60% both gave the gains back), a stop-loss
// (-8%), a trailing stop (arms at +15%, exits on a 15% fall from peak), a fade in
// flow, a creator sell, or a time limit. (A dip-buying signal was tried in v1 and
// removed in v2: it caught falling knives. Young-launch sniping was tried in v3 and
// removed in v4: it flooded the run with 442 small round trips whose fees swamped
// the edge. A +100% take-profit was tried in v5 and reverted: winners round-tripped
// back to the trailing stop. A stricter entry filter was tried in v6 and reverted:
// it cut winners as well as losers.)
//
// Revision rounds in this session (each kept or reverted on the dev grader, all
// numbers dev-window net PnL in SOL): probes removed (+0.06 — the run already trades
// 89 coins, far above the 20-mint bar, so the probe round trips were pure fee bleed);
// entry window 40 -> 90 slots (+0.07 — sustained trends beat 16-second spikes; 120
// is equally good, 240 is worse); minimum age 300 -> 60 slots (the big one: -0.05
// at 150, +0.28 at 60, +0.20 at 90, -0.33 at 30, -2.59 at 0 — the first minute is
// where the runs are, but the first seconds are dumps); take-profit +40% kept
// (+50% and +60% both lost money at every operating point tried); trailing stop
// 20% -> 15% (+0.02); stop-loss -12% -> -8% (a wash, +0.01); single-wallet share
// cap removed (+0.10, and the top-3 concentration fell to 41%); reverted as
// harmful: tighter stop/fade (-0.56), pyramid to 0.75 SOL (-1.36), no pyramid
// (-0.41), bigger first size 0.20 SOL (-0.62), stricter entries (-0.29), wider buy
// slippage (-0.23), minimum inflow 4.0 SOL (-0.06), 8 distinct buyers (-0.39),
// run-up allowance 3x (-0.15 after fees), 3 entries per coin (-0.09), 400-slot
// hold cap (-0.05). The fitted peak (+0.49 dev: inflow 3.0, take-profit +50%,
// trail 15%, stale 500) was rejected in favour of this config: it scored +0.49
// on dev but its stress median was -0.66 with the top 3 coins making 63% of the
// gains, while this config scores +0.42 on dev with a -0.55 stress median and
// 41% top-3 concentration.
//
// Fully deterministic: no clock, no randomness, no environment reads. The only order
// in which coins are considered is the order the harness delivers them, with held
// positions processed in sorted mint order. Client ids come from deterministic counters.

import * as readline from "node:readline";

const LAMPORTS = 1_000_000_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps charged on every curve trade
const BPS = 10_000n;

// ---------------------------------------------------------------------------
// Parameters. Chosen to generalise to a fresh 6-hour window, not to fit one coin:
// wide entry bands, small size, fast exits. See README.md for the reasoning.
// ---------------------------------------------------------------------------
const P = {
  // Momentum entry: window in slots, net inflow, counts, price move.
  momWindow: 90, // settled: 90 and 120 slots are equally good on net; 90 has lower drawdown and less drag ex-top-3
  momMinNetSol: 2.5, // back to 2.5: the 3.0 peak (+0.49 dev) had top-3 concentration 63% and a -0.66 stress median — overfit
  momMinBuys: 4,
  momMinBuyers: 6,
  momMinUp: 0.08, // price up at least 8% across the window (v41: 12% was identical — it never binds)
  momMaxUp: 1.5, // ...but not more than 150% (already ran)
  momNearHigh: 0.96, // price at least 96% of the window high
  momMaxTopShare: 1.0, // v37: no cap on a single wallet's share — winners had concentrated early buying
  momMinRqSol: 5,
  momMaxRqSol: 80,
  momMaxRunup: 2.0, // never chase a coin that already ran 2x from creation (v38: 3x flooded entries, fees ate the gross)
  momMinAge: 60, // settled: 30 -> -0.33, 60 -> +0.28, 90 -> +0.20, 150 -> -0.05 — the first ~24s of a launch are mostly dumps
  momFirstSol: 0.15,
  momAddSol: 0.15,
  momMaxInvestSol: 0.45, // restored: bigger size (v27: 0.20/0.60) collapsed gross by -1.06 SOL — price impact and reversal losses scale faster than winners
  momAddStep: 0.05, // add only 5% above the last buy's decision price
  momAddIfUp: 0.02, // ...and only while the position is up 2%
  momAddNetSol: 0.5,
  // Ride-to-completion: once a curve holds this much real SOL, the migration leg
  // is near — disable the take-profit and use wide stops instead of selling early.
  rideRqSol: 50, // restored: 25 was a wash (+0.39 vs +0.42)
  rideSlBps: 2500, // -25% stop while riding
  rideTrailBps: 3000, // 30% fall from peak while riding
  // Exits (bps against cost, or slots held).
  tpMomBps: 4000, // +40% take-profit (v39: +50% hurt again — winners peak near +40-50% and reverse)
  slBps: 800, // v36: retest the tighter stop at the young-entry operating point
  trailArmBps: 1500, // trailing stop arms at +15%
  trailBps: 1500, // v40: retest the tighter trail at the whale-driven entry mix
  maxHoldMom: 2000, // restored: the 400-slot cap cut winners that needed time (v35)
  fadeWindow: 20, // exit when net flow over this window falls below...
  fadeNetSol: -0.5, // ...-0.5 SOL while the position is under water (v7: -0.25 over 15 slots cut winners too)
  staleSlots: 800, // exit a flat position with no trade for this long
  cooldown: 150, // slots to wait after an exit before re-buying the same coin
  maxEntriesPerCoin: 2, // settled: 1 -> +0.36, 2 -> +0.46, 3 -> +0.37
  maxNewPerBatch: 2,
  maxExposureSol: 5,
  minBuyLamports: 12_000_000n, // 0.012 SOL: clears the 0.01 SOL round-trip bar
  buySlipBps: 500, // restored: v12's 1500 bps filled buys at the top of fast pumps
  sellSlipBps: 10000,
  // Guardrail pacing: keep fills / distinct coins on a 4-hour pace.
  targetCoins: 30,
  targetFills: 200,
  paceSecs: 14400,
  probeLamports: 20_000_000n, // 0.02 SOL probe round trips
  maxProbes: 0, // probes removed in v7: the run already trades far more than 20 coins, so probes were pure fee bleed
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface Trade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: number; // virtual_quote_reserves / virtual_token_reserves
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string;
  createPrice: number;
  trades: Trade[];
  complete: boolean;
  devSold: boolean;
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
}

interface Held {
  mint: string;
  kind: "mom";
  openedSlot: number;
  peakValue: bigint;
  lastAddPrice: number;
  exiting: boolean;
  filled: boolean;
  devSoldAtOpen: boolean;
}

interface Reserves {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  slot: number;
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let hello: any = null;
const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const reserves = new Map<string, Reserves>();
const positions = new Map<string, { token_amount: bigint; cost_lamports: bigint }>();
const pending = new Map<string, { mint: string; side: "buy" | "sell"; quote: bigint }>();
const probes = new Map<string, boolean>(); // mint -> true once its buy has landed
let cash = 0n;
let buyCounter = 0;
let sellCounter = 0;
let myFills = 0;
const myCoins = new Set<string>();
let firstTime: number | null = null;
let lastTime = 0;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      creator: "",
      createPrice: 0,
      trades: [],
      complete: false,
      devSold: false,
      lastTradeSlot: -1,
      entries: 0,
      lastExitSlot: -1e12,
    };
    coins.set(mint, c);
  }
  return c;
}

function txFee(): bigint {
  return BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
}

function priceOf(mint: string): number {
  const r = reserves.get(mint);
  if (r === undefined || r.vt === 0n) return 0;
  return Number(r.vq) / Number(r.vt);
}

/** What selling `tokens` would pay now, curve fees deducted, tx fee deducted. */
function sellValue(mint: string, tokens: bigint): bigint {
  const r = reserves.get(mint);
  if (r === undefined || tokens <= 0n || r.vt === 0n) return 0n;
  const q = (tokens * r.vq) / (r.vt + tokens);
  const fee = (q * FEE_BPS + BPS - 1n) / BPS;
  const v = q - fee - txFee();
  return v > 0n ? v : 0n;
}

/** Most this batch's buys on `mint` may spend together (97% of the 1% cap, for safety). */
function maxBuyLamports(mint: string): bigint {
  const r = reserves.get(mint);
  if (r === undefined) return 0n;
  return ((r.rq * BigInt(hello.caps.max_order_bps_of_real_reserve)) / BPS * 97n) / 100n;
}

function freeCash(): bigint {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee();
    if (p.side === "buy") free -= p.quote;
  }
  return free;
}

function pendingBuyLamports(mint: string): bigint {
  let sum = 0n;
  for (const p of pending.values()) if (p.mint === mint && p.side === "buy") sum += p.quote;
  return sum;
}

function hasPending(mint: string, side?: "buy" | "sell"): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && (side === undefined || p.side === side)) return true;
  }
  return false;
}

function exposureSol(): number {
  let total = 0;
  for (const [mint, pos] of positions) total += Number(pos.cost_lamports) / 1e9;
  for (const p of pending.values()) if (p.side === "buy") total += Number(p.quote) / 1e9;
  return total;
}

/** Net lamports (buys minus sells) over the last `w` slots of a coin's tape. */
function flow(c: Coin, now: number, w: number): bigint {
  let net = 0n;
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i]!;
    if (t.slot <= now - w) break;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

interface WindowStats {
  ok: boolean;
  net: bigint;
  netOld: bigint;
  netNew: bigint;
  buys: number;
  buySol: bigint;
  buyers: number;
  topShare: number;
  up: number;
  nearHigh: number;
  last: number;
}

function windowStats(c: Coin, now: number, w: number): WindowStats {
  const bad: WindowStats = {
    ok: false, net: 0n, netOld: 0n, netNew: 0n, buys: 0, buySol: 0n,
    buyers: 0, topShare: 1, up: 0, nearHigh: 0, last: 0,
  };
  const from = now - w;
  const mid = now - w / 2;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  let net = 0n;
  let netOld = 0n;
  let netNew = 0n;
  let buys = 0;
  let buySol = 0n;
  const byUser = new Map<string, bigint>();
  for (const t of c.trades) {
    if (t.slot <= from) {
      startPrice = t.price;
      continue;
    }
    if (startPrice < 0) startPrice = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot <= mid) netOld += signed;
    else netNew += signed;
    if (t.buy) {
      buys++;
      buySol += t.sol;
      byUser.set(t.user, (byUser.get(t.user) ?? 0n) + t.sol);
    }
    if (t.price > high) high = t.price;
    last = t.price;
  }
  if (buys === 0 || startPrice <= 0 || high <= 0) return bad;
  let top = 0n;
  for (const v of byUser.values()) if (v > top) top = v;
  return {
    ok: true,
    net,
    netOld,
    netNew,
    buys,
    buySol,
    buyers: byUser.size,
    topShare: buySol > 0n ? Number(top) / Number(buySol) : 1,
    up: last / startPrice - 1,
    nearHigh: last / high,
    last,
  };
}

function momentumSignal(c: Coin, now: number): boolean {
  if (c.complete || c.createdSlot === null) return false;
  if (now - c.createdSlot < P.momMinAge) return false;
  if (now - c.lastExitSlot < P.cooldown) return false;
  if (c.entries >= P.maxEntriesPerCoin) return false;
  const r = reserves.get(c.mint);
  if (r === undefined) return false;
  const rqSol = Number(r.rq) / 1e9;
  if (rqSol < P.momMinRqSol || rqSol > P.momMaxRqSol) return false;
  const s = windowStats(c, now, P.momWindow);
  if (!s.ok) return false;
  if (s.buys < P.momMinBuys || s.buyers < P.momMinBuyers) return false;
  if (s.net < BigInt(Math.floor(P.momMinNetSol * 1e9))) return false;
  if (s.up < P.momMinUp || s.up > P.momMaxUp) return false;
  if (s.nearHigh < P.momNearHigh) return false;
  if (s.netNew <= 0n || s.netNew < s.netOld) return false; // accelerating inflow
  if (s.topShare > P.momMaxTopShare) return false;
  if (c.createPrice > 0 && s.last / c.createPrice > P.momMaxRunup) return false;
  return true;
}

// ---------------------------------------------------------------------------
// One batch in, orders out.
// ---------------------------------------------------------------------------
function onBatch(batch: any): Order[] {
  const now: number = batch.slot;
  const cap: number = hello.caps.max_orders_per_batch;
  const orders: Order[] = [];
  const traded: string[] = [];

  // 1. Fills: clear pending, count our own fills and coins.
  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (typeof f.client_id === "string" && f.client_id.startsWith("_")) {
      held.delete(f.mint);
      probes.delete(f.mint);
      continue;
    }
    if (f.status === "filled") {
      myFills++;
      myCoins.add(f.mint);
      const h = held.get(f.mint);
      if (h !== undefined && f.side === "buy") h.filled = true;
      if (f.side === "sell") probes.delete(f.mint);
    }
  }

  // 2. Account.
  cash = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) {
      positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
    }
  }

  // 3. Marks: latest reserves.
  for (const m of batch.marks ?? []) {
    const cur = reserves.get(m.mint);
    if (cur !== undefined && m.slot < cur.slot) continue;
    reserves.set(m.mint, {
      vq: BigInt(m.virtual_quote_reserves),
      vt: BigInt(m.virtual_token_reserves),
      rq: BigInt(m.real_quote_reserves),
      rt: BigInt(m.real_token_reserves),
      slot: m.slot,
    });
  }

  // 4. Events: build tapes, track creators, block time, completions.
  for (const e of batch.events ?? []) {
    if (e.block_time !== null && e.block_time !== undefined) {
      if (firstTime === null) firstTime = e.block_time;
      if (e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === "CreateEvent") {
      const c = coinOf(e.mint);
      c.createdSlot = e.slot;
      c.creator = e.creator;
      c.createPrice =
        BigInt(e.virtual_token_reserves) === 0n
          ? 0
          : Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      reserves.set(e.mint, {
        vq: BigInt(e.virtual_quote_reserves),
        vt: BigInt(e.virtual_token_reserves),
        rq: BigInt(e.real_quote_reserves ?? "0"),
        rt: 0n,
        slot: e.slot,
      });
    } else if (e.event === "TradeEvent") {
      const c = coinOf(e.mint);
      const price =
        BigInt(e.virtual_token_reserves) === 0n
          ? 0
          : Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      c.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: BigInt(e.sol_amount),
        user: e.user,
        price,
      });
      c.lastTradeSlot = e.slot;
      if (!e.is_buy && e.user === c.creator) c.devSold = true;
      reserves.set(e.mint, {
        vq: BigInt(e.virtual_quote_reserves),
        vt: BigInt(e.virtual_token_reserves),
        rq: BigInt(e.real_quote_reserves),
        rt: BigInt(e.real_token_reserves),
        slot: e.slot,
      });
      if (traded[traded.length - 1] !== e.mint && !traded.includes(e.mint)) traded.push(e.mint);
    } else if (e.event === "CompleteEvent") {
      const c = coinOf(e.mint);
      c.complete = true;
    }
  }

  // 5. Prune old tape entries (keep ~4000 slots of history per traded coin).
  for (const mint of traded) {
    const c = coins.get(mint)!;
    let cut = 0;
    while (cut < c.trades.length && c.trades[cut]!.slot <= now - 4000) cut++;
    if (cut > 0) c.trades.splice(0, cut);
  }

  // 6. Drop held records whose position is gone and nothing is pending.
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !hasPending(mint)) {
      const h = held.get(mint)!;
      held.delete(mint);
      const c = coinOf(mint);
      if (h.filled) c.lastExitSlot = now;
    }
  }
  for (const mint of [...probes.keys()]) {
    if (!positions.has(mint) && !hasPending(mint)) probes.delete(mint);
  }

  const pushSell = (mint: string, tokens: bigint): void => {
    if (orders.length >= cap) return;
    sellCounter++;
    orders.push({
      side: "sell",
      client_id: `s${sellCounter}`,
      mint,
      token_amount: tokens.toString(),
      max_slippage_bps: P.sellSlipBps,
    });
  };

  const pushBuy = (mint: string, lamports: bigint): void => {
    if (orders.length >= cap) return;
    buyCounter++;
    orders.push({
      side: "buy",
      client_id: `b${buyCounter}`,
      mint,
      quote_lamports: lamports.toString(),
      max_slippage_bps: P.buySlipBps,
    });
    pending.set(`b${buyCounter}`, { mint, side: "buy", quote: lamports });
  };

  // 7a. Probe positions are sold the moment their buy has landed.
  for (const mint of [...probes.keys()].sort()) {
    if (orders.length >= cap) break;
    const pos = positions.get(mint);
    if (pos === undefined) continue;
    if (hasPending(mint, "sell")) continue;
    pushSell(mint, pos.token_amount);
  }

  // 7b. Exits first (sorted mint order: deterministic).
  const heldMints = [...held.keys()].sort();
  for (const mint of heldMints) {
    if (orders.length >= cap) break;
    const h = held.get(mint)!;
    const pos = positions.get(mint);
    if (pos === undefined) continue;
    const c = coins.get(mint);
    if (c === undefined || c.complete) continue;
    if (hasPending(mint, "sell")) continue;
    const value = sellValue(mint, pos.token_amount);
    const cost = pos.cost_lamports;
    if (value > h.peakValue) h.peakValue = value;
    const rqSol = Number(reserves.get(mint)?.rq ?? 0n) / 1e9;
    const riding = rqSol >= P.rideRqSol;
    let exit = false;
    if (riding) {
      // Near migration: no take-profit, wide stops only — let the final leg run.
      if (cost > 0n && value * BPS <= cost * (BPS - BigInt(P.rideSlBps))) exit = true;
      if (
        h.peakValue > cost &&
        value * BPS <= h.peakValue * (BPS - BigInt(P.rideTrailBps))
      ) {
        exit = true;
      }
    } else {
      if (cost > 0n && value * BPS >= cost * (BPS + BigInt(P.tpMomBps))) exit = true; // take profit
      if (cost > 0n && value * BPS <= cost * (BPS - BigInt(P.slBps))) exit = true; // stop loss
      if (
        cost > 0n &&
        h.peakValue * BPS >= cost * (BPS + BigInt(P.trailArmBps)) &&
        value * BPS <= h.peakValue * (BPS - BigInt(P.trailBps))
      ) {
        exit = true; // trailing stop
      }
      if (now - h.openedSlot >= P.maxHoldMom) exit = true; // time limit
      if (
        !exit &&
        value < cost &&
        flow(c, now, P.fadeWindow) < BigInt(Math.floor(P.fadeNetSol * 1e9))
      ) {
        exit = true; // flow faded while under water
      }
      if (!exit && now - c.lastTradeSlot >= P.staleSlots && value <= cost) exit = true; // stale
    }
    if (c.devSold && !h.devSoldAtOpen) exit = true; // creator sold while held
    if (!exit) continue;
    h.exiting = true;
    pushSell(mint, pos.token_amount);
  }

  // 8. Pyramid adds into strength (momentum positions only).
  for (const mint of heldMints) {
    if (orders.length >= cap) break;
    const h = held.get(mint);
    if (h === undefined || h.kind !== "mom" || h.exiting || !h.filled) continue;
    const pos = positions.get(mint);
    const c = coins.get(mint);
    if (pos === undefined || c === undefined || c.complete) continue;
    if (hasPending(mint)) continue;
    const invested =
      Number(pos.cost_lamports) / 1e9 + Number(pendingBuyLamports(mint)) / 1e9;
    if (invested >= P.momMaxInvestSol - 0.005) continue;
    const price = priceOf(mint);
    if (price < h.lastAddPrice * (1 + P.momAddStep)) continue;
    const value = sellValue(mint, pos.token_amount);
    if (value * BPS < pos.cost_lamports * (BPS + BigInt(Math.floor(P.momAddIfUp * 10000)))) continue;
    if (flow(c, now, P.momWindow) < BigInt(Math.floor(P.momAddNetSol * 1e9))) continue;
    let want = BigInt(Math.floor(Math.min(P.momAddSol, P.momMaxInvestSol - invested) * 1e9));
    const sizeCap = maxBuyLamports(mint);
    if (want > sizeCap) want = sizeCap;
    if (want < P.minBuyLamports) continue;
    if (freeCash() < want + txFee()) continue;
    if (exposureSol() + Number(want) / 1e9 > P.maxExposureSol) continue;
    pushBuy(mint, want);
    h.lastAddPrice = price;
  }

  // 9. New entries on coins that traded this batch, in delivery order.
  let openSlots = hello.caps.max_open_positions - committedCount();
  let newEntries = 0;
  let free = freeCash();
  for (const mint of traded) {
    if (orders.length >= cap || newEntries >= P.maxNewPerBatch || openSlots <= 0) break;
    const c = coins.get(mint)!;
    if (c.complete || positions.has(mint) || hasPending(mint) || probes.has(mint)) continue;
    if (held.has(mint)) continue;
    const isMom = momentumSignal(c, now);
    if (!isMom) continue;
    const kind = "mom";
    const wantSol = P.momFirstSol;
    let want = BigInt(Math.floor(wantSol * 1e9));
    const sizeCap = maxBuyLamports(mint);
    if (want > sizeCap) want = sizeCap;
    if (want < P.minBuyLamports) continue;
    if (free < want + txFee()) continue;
    if (exposureSol() + Number(want) / 1e9 > P.maxExposureSol) continue;
    pushBuy(mint, want);
    free -= want + txFee();
    held.set(mint, {
      mint,
      kind,
      openedSlot: now,
      peakValue: 0n,
      lastAddPrice: priceOf(mint),
      exiting: false,
      filled: false,
      devSoldAtOpen: c.devSold,
    });
    c.entries++;
    newEntries++;
    openSlots--;
  }

  // 10. Guardrail pacing: tiny probe round trips when fills or coins lag the pace.
  if (probes.size < P.maxProbes && openSlots > 0 && firstTime !== null) {
    const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
    const needCoins = myCoins.size < Math.ceil(P.targetCoins * pace);
    const needFills = myFills < Math.ceil(P.targetFills * pace);
    if (needCoins || needFills) {
      for (const mint of traded) {
        if (orders.length >= cap || probes.size >= P.maxProbes) break;
        if (held.has(mint) || probes.has(mint) || hasPending(mint) || positions.has(mint)) continue;
        if (needCoins && !needFills && myCoins.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.complete) continue;
        const r = reserves.get(mint);
        if (r === undefined || Number(r.rq) / 1e9 < 3) continue;
        if (maxBuyLamports(mint) < P.probeLamports) continue;
        if (free < P.probeLamports + 2n * txFee()) break;
        pushBuy(mint, P.probeLamports);
        probes.set(mint, false);
        free -= P.probeLamports + txFee();
      }
    }
  }

  return orders;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") mints.add(p.mint);
  return mints.size;
}

// ---------------------------------------------------------------------------
// Wire loop: one JSON line in, exactly one reply line out per batch.
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      hello = msg;
      cash = BigInt(msg.capital.lamports);
    } else if (msg.type === "batch") {
      if (hello === null) continue;
      const orders = onBatch(msg);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      break;
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
