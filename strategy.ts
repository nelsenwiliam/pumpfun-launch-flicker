// Launch Flicker — a fresh-launch paper-trading bot for the pump.fun replay
// (agent-fun/replay/v2). Written fresh for this bounty.
//
// Why launches, why fast: on this tape almost every curve bleeds out within
// minutes of creation, so buying a run-up after the fact mostly buys the top.
// The only edge available is at the very start: take a tiny, fixed stake in
// a launch that does not smell like a rug, then get out within a few slots —
// a small win, a small loss, never a slow bleed. The bot therefore:
//
//   * watches every coin from its CreateEvent and decides within a few slots;
//   * skips a launch when the creator already sold, when the creator's own
//     opening buy is huge, when a crowd of wallets piled in at the first
//     slot (a bundled cluster waiting to dump), or when the price already
//     ran far above its create price;
//   * buys one fixed stake per coin, never adds, never re-enters a coin;
//   * exits on the first of: take-profit, stop-loss, a trailing give-back
//     once up, the creator selling while held, no trade for a while, or a
//     short time limit.
//
// Guardrails: the run needs round trips on at least 20 coins. Launches are
// plentiful on this tape (over a thousand creates in the dev window), so the
// bot reaches that bar from real entries alone and carries no probe trades.
//
// Deterministic by construction: no clock, no randomness, no environment —
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Fixed stake per coin, in SOL. */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for, in SOL. */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRqSol: number;
  maxRqSol: number;
  /** Creator's own buys in the create slot: at most this many SOL. */
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as a fraction, at most. */
  maxSellRatio: number;
  /** Price now over the create price: allowed band. */
  minRunup: number;
  maxRunup: number;
  /** Skip the coin when the creator sold before entry. */
  skipDevSold: boolean;
  /** Slippage allowed on buys, in bps. */
  buySlipBps: number;
  /** Exit when the position is worth this much over its cost. */
  takeProfit: number;
  /** Exit when it is worth this much under its cost. */
  stopLoss: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit on a fall of this much from the best value. */
  trailGiveback: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most positions open at once. */
  maxOpen: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 5,
  stakeSol: 0.08,
  minBuySol: 0.005,
  minRqSol: 0.3,
  maxRqSol: 30,
  maxDevBuySol: 2.5,
  maxBuyers: 3,
  maxSellRatio: 1.0,
  minRunup: -0.2,
  maxRunup: 0.4,
  skipDevSold: true,
  buySlipBps: 10000,
  takeProfit: 0.2,
  stopLoss: 0.08,
  trailArm: 0.06,
  trailGiveback: 0.08,
  maxHold: 10,
  exitOnDevSell: true,
  staleSlots: 60,
  maxOpen: 5,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fee charged on sells (0.95% + 0.30%). */
const CURVE_FEE = 0.0125;

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: number;
  vt0: number;
  devBuySol: number;
  buyers: Set<Pubkey>;
  boughtSol: number;
  soldByOthersSol: number;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Best close value seen (SOL, fees deducted). */
  best: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();

  const coinOf = (mint: Pubkey): Coin | undefined => coins.get(mint);

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            vq0: Number(e.virtual_quote_reserves),
            vt0: Number(e.virtual_token_reserves),
            devBuySol: 0,
            buyers: new Set(),
            boughtSol: 0,
            soldByOthersSol: 0,
            devSold: false,
            lastTradeSlot: e.slot,
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          if (c === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.lastTradeSlot = e.slot;
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.boughtSol += sol;
            if (isDev && e.slot === c.createSlot) c.devBuySol += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthersSol += sol;
          }
        } else {
          const c = coinOf(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      const hasPendingSell = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };
      const hasPendingBuy = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'buy') return true;
        }
        return false;
      };

      // Drop bookkeeping for positions that are gone with nothing pending.
      for (const mint of [...selling]) if (!hasPendingSell(mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(mint)) held.delete(mint);
      }

      // Exits first: sell a whole position on the first trigger that fires.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coinOf(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, best: 0 };
          held.set(mint, h);
        }
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : curve ? Number(curve.virtual_quote_reserves) : 0;
        const vt = mk ? Number(mk.virtual_token_reserves) : curve ? Number(curve.virtual_token_reserves) : 0;
        if (vt <= 0) continue;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.best) h.best = value;
        let exit = false;
        if (cost > 0) {
          if (value >= cost * (1 + p.takeProfit)) exit = true;
          if (value <= cost * (1 - p.stopLoss)) exit = true;
          if (h.best >= cost * (1 + p.trailArm) && value <= h.best * (1 - p.trailGiveback)) exit = true;
        }
        if (now - h.openedSlot >= p.maxHold) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold) exit = true;
          if (now - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: one fixed stake per fresh launch that passes the rug filter.
      let free = Number(state.freeCashLamports());
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = now - c.createSlot;
        if (age < p.minAge || age > p.maxAge) {
          if (age > p.maxAge) c.done = true;
          continue;
        }
        if (open >= Math.min(p.maxOpen, state.hello.caps.max_open_positions)) continue;
        if (hasPendingBuy(c.mint) || state.positions.has(c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (p.skipDevSold && c.devSold) {
          c.done = true;
          continue;
        }
        // Rug filter: creator size, crowd size, sell pressure, run-up band.
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        if (c.devBuySol > p.maxDevBuySol) continue;
        if (c.buyers.size > p.maxBuyers) continue;
        if (c.boughtSol > 0 && c.soldByOthersSol > c.boughtSol * p.maxSellRatio) continue;
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        if (c.vq0 <= 0 || c.vt0 <= 0 || vt <= 0) continue;
        const runup = (vq * c.vt0) / (vt * c.vq0) - 1;
        if (runup < p.minRunup || runup > p.maxRunup) continue;
        // Size the buy inside the 1%-of-real-reserve cap.
        const capSol = Math.floor(Number(state.maxBuyLamports(c.mint))) / LAMPORTS;
        const amount = Math.min(p.stakeSol, capSol);
        if (amount < p.minBuySol) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        open += 1;
        c.done = true;
      }
      return orders;
    },
  };
}
