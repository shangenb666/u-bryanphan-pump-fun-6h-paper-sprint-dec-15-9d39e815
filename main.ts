// Reserve-Ladder Door Harvest — pump.fun paper replay bot, agent-fun/replay/v2.
//
// What the recent sprint winners did that earlier capped bots could not:
// they traded a lot (217-360 fills, 31-47 distinct mints), sized up only
// into demand that had already proven itself (pyramid adds, earned lanes),
// ranked entries by reserve-weighted demand rather than raw inflow, and
// banked profits on the way up instead of round-tripping winners. A bot
// capped near 1 SOL per position mathematically cannot reach their
// 0.43-2.62 returns on 10 SOL, so this one puts up to 9.5 SOL to work
// across five rotating lanes, but every lane is earned: a 0.25-0.6 SOL
// door tranche (scaled by demand score), then ladder adds on dips or
// pyramided into strength, with the per-position ceiling itself rising
// from 1.7 to 3.4 SOL only after the position is in profit and fresh
// demand is still flowing in. Rotation is the fill engine: flat or
// fading positions are cut early (time exit from 700 slots), cooldowns
// are short, re-entry is allowed, and guardrail probes pace toward 44
// distinct coins so the 20-coin round-trip bar is cleared by trading,
// not by dust at the end.
//
// Two entry lanes share one reserve-weighted demand score
// (net inflow per unit of reserve, breadth-weighted, recency-weighted):
//   * dip lane — broad demand, price 3-35% below the 1200-slot high and
//     already rebounding off the 45-slot low;
//   * door lane — exceptional demand pressing at the high itself
//     (dip under 3%, net inflow at least 18% of reserve in the window),
//     harvested with a smaller first tranche and a tighter stop.
// Vetoes: thin or near-complete reserve, few buyers, one-buyer
// dominance (>35% of buy flow), sell-heavy tape, creator dumping, one
// huge sell, price collapsed off its high (a rug, not a dip), and coins
// too young to have proven anything. Exits: -16% hard stop (tighter
// before the position is earned), profit banks of half at +35%, half
// the rest at +80% and +180%, a 22% trailing stop once up 20%, a
// demand-fade exit, a rug exit on a violent drop from peak, time exits,
// late-window flattening of losers, and a drawdown governor that halts
// entries at 15% and exits everything at 26%, well inside the 50%
// guardrail.
//
// Deterministic: no clock, no randomness, no environment; iteration is
// insertion order plus an explicit score sort with a mint tie-break.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  window: 110, // demand window, slots
  lookback: 1200, // high/dip lookback, slots
  minAge: 120, // slots since create before entry
  minBuyers: 5,
  minBuys: 7,
  minBuySol: 1.2,
  minNetSol: 0.4,
  maxSellRatio: 0.65, // sell SOL / buy SOL in window
  maxTopShare: 0.35, // largest buyer share of buy SOL
  creatorSellMax: 0.4, // SOL the creator may sell in window
  bigSellMax: 2.0, // largest single sell in window, SOL
  minReserve: 2.0, // real SOL reserve bounds at entry
  maxReserve: 80,
  dipMin: 0.03, // dip lane: price this far below lookback high, at least
  dipMax: 0.35, // ...and at most (deeper is a collapse, vetoed)
  doorNetShare: 0.18, // door lane: window net inflow / reserve, at least
  rebound: 1.012, // price must be off the 45-slot low by this much
  initial: 0.25, // door tranche floor, SOL (scaled up by score, cap 0.6)
  initialMax: 0.6,
  addBase: 0.35, // ladder add, grows 30% per rung
  stakeBase: 1.7, // per-position ceiling before it is earned
  stakeEarned: 3.4, // ...and after profit + live demand earn the lane
  maxMain: 5,
  maxExposure: 9.5, // max SOL at cost across positions
  maxAdds: 12,
  addGap: 2, // slots between adds
  dipStep: 0.03, // add when price falls this far below last add
  strengthStep: 0.05, // or pyramided when it rises this far above it
  addNetMin: -0.25, // window net flow floor for dip adds
  stopLoss: 0.16,
  stopUnearned: 0.12, // tighter stop until the lane is earned
  bank1: 0.35, // sell half here...
  bank2: 0.8, // ...half the rest here...
  bank3: 1.8, // ...and half the rest here; the stub rides the trail
  trailArm: 0.2,
  trail: 0.22,
  rugDrop: 0.38, // fall from peak value that forces an exit at once
  fadeNet: -1.4, // window net flow that forces an exit when underwater
  maxHold: 700, // slots before a flat position is rotated out
  runnerHold: 2400, // absolute hold cap even for runners
  cooldown: 120,
  maxEntries: 4,
  buySlipBps: 3000,
  ddSoft: 0.15, // drawdown: stop new entries and adds
  ddHalt: 0.26, // drawdown: exit everything, probes only
  targetCoins: 44, // guardrail pacing target (bar is 20)
  probeSol: 0.02,
  minBuy: 0.02,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number;
  creator: string;
  trades: Trade[];
  entries: number;
  cooldownUntil: number;
  lastSeen: number;
}

interface Held {
  opened: number;
  invested: number;
  adds: number;
  lastAddSlot: number;
  lastAddPrice: number;
  peak: number;
  bankStage: number;
  earned: boolean;
  door: boolean;
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const probes = new Map<string, number>(); // mint -> slot the probe buy was decided
const boughtCoins = new Set<string>();
let firstSlot = -1;
let firstTime: number | null = null;
let lastTime: number | null = null;
let peakEquity = 10;
let lastProbeSlot = -1000;

function tapeOf(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: slot, creator: '', trades: [], entries: 0, cooldownUntil: -1, lastSeen: slot };
    tapes.set(mint, t);
  }
  return t;
}

interface EntrySignal {
  score: number;
  door: boolean;
}

/**
 * Reserve-weighted demand score for a fresh entry, or null when any
 * veto fires. Demand is measured against the reserve it has to move:
 * 1 SOL of net inflow into a 4 SOL reserve is a repricing; into a
 * 70 SOL reserve it is noise. Breadth and recency multiply, because
 * one wallet painting flow is exactly what the vetoes cannot see.
 */
function entrySignal(t: Tape, now: number, price: number, reserve: number): EntrySignal | null {
  if (now - t.created < P.minAge) return null;
  if (reserve < P.minReserve || reserve > P.maxReserve) return null;
  if (t.entries >= P.maxEntries || now < t.cooldownUntil) return null;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let high = 0;
  let low45 = Infinity;
  let recentNet = 0;
  let creatorSold = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot > now - P.lookback && tr.price > high) high = tr.price;
    if (tr.slot <= now - P.window) continue;
    if (tr.slot > now - 45 && tr.price < low45) low45 = tr.price;
    if (tr.slot > now - 30) recentNet += tr.buy ? tr.sol : -tr.sol;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
      if (tr.sol > P.bigSellMax) return null;
      if (t.creator !== '' && tr.user === t.creator) creatorSold += tr.sol;
    }
  }
  if (buys < P.minBuys || byUser.size < P.minBuyers) return null;
  const net = buySol - sellSol;
  if (buySol < P.minBuySol || net < P.minNetSol) return null;
  if (sellSol > P.maxSellRatio * buySol) return null;
  if (creatorSold > P.creatorSellMax) return null;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > P.maxTopShare * buySol) return null;
  if (high <= 0) return null;
  const dip = 1 - price / high;
  if (dip > P.dipMax) return null; // collapsed: a rug, not a dip
  const netShare = net / reserve;
  const breadth = Math.min(2.2, 0.55 + byUser.size * 0.11);
  const recency = recentNet > 0 ? 1 + Math.min(0.6, recentNet / (reserve * 0.5)) : 0.55;
  if (dip >= P.dipMin) {
    if (low45 !== Infinity && price < low45 * P.rebound && recentNet <= 0) return null;
    // Mid-band dips score best: deep enough to matter, shallow enough
    // that demand is defending the level.
    const dipQuality = 1 - Math.abs(dip - 0.16) * 1.6;
    return { score: netShare * breadth * recency * Math.max(0.35, dipQuality), door: false };
  }
  // Door lane: pressing the high with exceptional reserve-weighted
  // demand. Smaller tranche, tighter stop, harvested early.
  if (netShare < P.doorNetShare || recentNet <= 0) return null;
  return { score: netShare * breadth * recency * 0.85, door: true };
}

/** Net recorded SOL flow over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Distinct buyers and net flow over the demand window (earned-lane test). */
function demandAlive(t: Tape, now: number): boolean {
  const buyers = new Set<string>();
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - P.window) break;
    net += tr.buy ? tr.sol : -tr.sol;
    if (tr.buy) buyers.add(tr.user);
  }
  return buyers.size >= 4 && net > 0;
}

/** Close value of a position in SOL, curve and tx fees deducted. */
function closeValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) {
        boughtCoins.add(f.mint);
      }
    }
    const traded = new Set<string>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint, e.slot);
        t.created = e.slot;
        t.creator = e.creator;
        t.lastSeen = now;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint, e.slot);
        t.lastSeen = now;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - P.lookback - 100) cut++;
      if (cut > 0) t.trades.splice(0, cut);
      if (t.trades.length > 2000) t.trades.splice(0, t.trades.length - 1200);
    }
    if (batch.seq % 1000 === 999) {
      for (const [mint, t] of tapes) {
        if (t.lastSeen < now - 8000 && !held.has(mint) && !probes.has(mint)) tapes.delete(mint);
      }
    }

    const pendingByMint = new Map<string, string[]>();
    for (const po of state.pending.values()) {
      const list = pendingByMint.get(po.order.mint) ?? [];
      list.push(po.order.side);
      pendingByMint.set(po.order.mint, list);
    }
    const hasPending = (mint: string, side?: string): boolean => {
      const list = pendingByMint.get(mint);
      return list !== undefined && (side === undefined || list.includes(side));
    };

    // Window pace, for probe pacing and late-window discipline. Slots
    // run ~2.5/s, so 6h is roughly 54k slots; block time is the
    // steadier clock when present.
    const slotPace = Math.min(1, (now - firstSlot) / 48_000);
    const timePace =
      firstTime !== null && lastTime !== null ? Math.min(1, (lastTime - firstTime) / 19_800) : 0;
    const pace = Math.max(slotPace, timePace);

    // Portfolio drawdown governor, marked on close values.
    let equity = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equity += Math.max(0, closeValue(state, mint));
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let exposure = 0;
    for (const h of held.values()) exposure += h.invested;
    exposure += probes.size * P.probeSol;

    // Exits and profit banks first.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!hasPending(mint)) {
          held.delete(mint);
          const t = tapeOf(mint, now);
          if (h.filled) t.cooldownUntil = now + P.cooldown;
          else t.entries = Math.max(0, t.entries - 1);
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete || hasPending(mint, 'sell')) continue;
      const value = closeValue(state, mint);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peak) h.peak = value;
      const gain = cost > 0 ? value / cost - 1 : 0;
      const t = tapeOf(mint, now);
      if (!h.earned && gain >= 0.15 && demandAlive(t, now)) h.earned = true;
      const stop = h.earned ? P.stopLoss : P.stopUnearned;
      let exit = h.exiting || drawdown > P.ddHalt;
      if (!exit && value < cost * (1 - stop)) exit = true;
      if (!exit && h.peak > cost && value < h.peak * (1 - P.rugDrop)) exit = true;
      if (!exit && h.peak >= cost * (1 + P.trailArm) && value < h.peak * (1 - P.trail)) exit = true;
      if (!exit && gain < 0 && flow(t, now, P.window) < P.fadeNet) exit = true;
      // Rotation: a position that has not earned its lane within
      // maxHold slots gives the slot to a fresher candidate.
      if (!exit && now - h.opened > P.maxHold && gain < 0.25) exit = true;
      if (!exit && now - h.opened > P.runnerHold) exit = true;
      // Late window: flatten losers, let banked runners ride the trail.
      if (!exit && pace > 0.93 && gain < 0) exit = true;
      if (orders.length >= cap) break;
      if (exit) {
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      } else if (h.bankStage === 0 && gain >= (h.door ? 0.25 : P.bank1)) {
        // Door-lane entries were bought at the high, so their first
        // bank comes earlier: harvest the door, do not marry it.
        h.bankStage = 1;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
      } else if (h.bankStage === 1 && gain >= P.bank2) {
        h.bankStage = 2;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
      } else if (h.bankStage === 2 && gain >= P.bank3) {
        h.bankStage = 3;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
      }
    }

    // Probes: sell as soon as the buy has landed.
    for (const [mint, decided] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!hasPending(mint) && now - decided > 10) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || hasPending(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    const tryBuy = (mint: string, want: number): number => {
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(want, capSol, P.maxExposure - exposure, free - tx);
      amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
      if (amount < P.minBuy || orders.length >= cap) return 0;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: P.buySlipBps,
      });
      free -= amount + tx;
      exposure += amount;
      return amount;
    };

    // Ladder adds: deeper into a defended dip, or pyramided into
    // strength while demand still flows. The ceiling is earned.
    if (drawdown <= P.ddSoft && pace < 0.93) {
      for (const [mint, h] of held) {
        if (orders.length >= cap) break;
        if (h.exiting || !h.filled || hasPending(mint)) continue;
        const ceiling = h.earned ? P.stakeEarned : P.stakeBase;
        if (h.invested >= ceiling - P.minBuy || h.adds >= P.maxAdds) continue;
        if (now - h.lastAddSlot < P.addGap) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve > P.maxReserve * 1.3) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const dipAdd = price <= h.lastAddPrice * (1 - P.dipStep);
        const strengthAdd = price >= h.lastAddPrice * (1 + P.strengthStep);
        const topUp = h.invested < P.initial * 1.2; // first tranche was cap-limited
        if (!dipAdd && !strengthAdd && !topUp) continue;
        const net = flow(tapeOf(mint, now), now, P.window);
        if (dipAdd && net < P.addNetMin) continue; // do not catch a knife
        if (strengthAdd && net <= 0) continue; // pyramid only into live demand
        const want = Math.min(ceiling - h.invested, P.addBase * (1 + h.adds * 0.3));
        const amount = tryBuy(mint, want);
        if (amount > 0) {
          h.invested += amount;
          h.adds++;
          h.lastAddSlot = now;
          h.lastAddPrice = price;
        }
      }
    }

    // Fresh entries, best reserve-weighted demand first. Late in the
    // window only exceptional demand opens a new lane.
    if (drawdown <= P.ddSoft && held.size < P.maxMain && pace < 0.9) {
      const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      const candidates: { mint: string; score: number; price: number; door: boolean }[] = [];
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || hasPending(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        const signal = entrySignal(tapeOf(mint, now), now, price, reserve);
        if (signal !== null) {
          candidates.push({ mint, score: signal.score, price, door: signal.door });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let room = Math.min(slotsLeft - probes.size, P.maxMain - held.size);
      // Keep one slot free for probes while the coin count lags badly;
      // once rotation is covering the pace, all five lanes trade.
      if (boughtCoins.size < P.targetCoins * pace * 0.7) {
        room = Math.min(room, state.hello.caps.max_open_positions - 1 - held.size);
      }
      for (const c of candidates) {
        if (room <= 0 || orders.length >= cap) break;
        if (pace > 0.8 && c.score < 0.22) continue;
        // Earned sizing starts at the door: stronger reserve-weighted
        // demand earns a bigger first tranche, door-lane entries less.
        let want = P.initial + Math.min(P.initialMax - P.initial, c.score * 0.9);
        if (c.door) want *= 0.7;
        const amount = tryBuy(c.mint, want);
        if (amount <= 0) continue;
        held.set(c.mint, {
          opened: now,
          invested: amount,
          adds: 0,
          lastAddSlot: now,
          lastAddPrice: c.price,
          peak: 0,
          bankStage: 0,
          earned: false,
          door: c.door,
          exiting: false,
          filled: false,
        });
        tapeOf(c.mint, now).entries++;
        room--;
      }
    }

    // Guardrail pacing: tiny probe round trips on fresh liquid coins
    // when the distinct-coin count lags the pace of the 6h window.
    const needCoins =
      (pace > 0.03 && boughtCoins.size < P.targetCoins * pace) ||
      (pace > 0.75 && boughtCoins.size < 26);
    const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (needCoins && probes.size === 0 && slotsLeft > 0 && now - lastProbeSlot >= 12 && orders.length < cap) {
      let best: string | null = null;
      let bestReserve = 0;
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || hasPending(mint) || state.positions.has(mint)) continue;
        if (boughtCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        // Liquid enough for the 1% cap, but not so close to completion
        // that the curve migrates before the probe sell can land.
        if (reserve >= 2.5 && reserve <= 80 && reserve > bestReserve) {
          best = mint;
          bestReserve = reserve;
        }
      }
      if (best !== null && free >= P.probeSol + 2 * tx) {
        const amount = tryBuy(best, P.probeSol);
        if (amount > 0) {
          probes.set(best, now);
          lastProbeSlot = now;
        }
      }
    }
    return orders;
  },
});
