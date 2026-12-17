import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;
const MAX_ORDERS = 16;
const MAX_POSITIONS = 5;
// Hard portfolio brake: flatten and pause well before the 50% guardrail.
const DRAWDOWN_BRAKE = 0.28;
// Equity estimate haircuts marked positions for exit fees.
const FEE_HAIRCUT = 0.9875;

type Order = {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
};

type Coin = {
  mint: string;
  createdSlot: number;
  firstSlot: number;
  lastSlot: number;
  lastTradeSlot: number;
  price: number;
  peakPrice: number;
  realQuoteSol: number;
  virtualQuoteSol: number;
  buyFlow: number;
  sellFlow: number;
  flowSlot: number;
  buyers: Map<string, number>;
  sellers: Map<string, number>;
  trades: number;
  complete: boolean;
  priceHistory: Array<{ slot: number; price: number }>;
  reserveHistory: Array<{ slot: number; reserve: number }>;
};

type PositionState = {
  mint: string;
  peakPrice: number;
  enteredSlot: number;
  lastOrderSlot: number;
  adds: number;
  slices: Set<number>;
  scout: boolean;
};

const coins = new Map<string, Coin>();
const positionState = new Map<string, PositionState>();
const pending = new Map<string, { mint: string; side: string; slot: number }>();
const boughtMints = new Set<string>();
const soldMints = new Set<string>();
let orderCounter = 0;
let startSlot = 0;
let lastSlot = 0;
let cashSol = 10;
let peakEquity = 10;
let brakeUntilSlot = 0;
let brakeCount = 0;
let sizeScale = 1;

function num(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      createdSlot: slot,
      firstSlot: slot,
      lastSlot: slot,
      lastTradeSlot: slot,
      price: 0,
      peakPrice: 0,
      realQuoteSol: 0,
      virtualQuoteSol: 0,
      buyFlow: 0,
      sellFlow: 0,
      flowSlot: slot,
      buyers: new Map(),
      sellers: new Map(),
      trades: 0,
      complete: false,
      priceHistory: [],
      reserveHistory: [],
    };
    coins.set(mint, coin);
  }
  return coin;
}

function decayFlow(coin: Coin, slot: number): void {
  const delta = Math.max(0, slot - coin.flowSlot);
  if (delta > 0) {
    const factor = Math.pow(0.5, delta / 150);
    coin.buyFlow *= factor;
    coin.sellFlow *= factor;
    coin.flowSlot = slot;
  }
}

function updatePrice(coin: Coin, slot: number, virtualQuote: number, virtualToken: number): void {
  if (virtualQuote > 0 && virtualToken > 0) {
    coin.price = virtualQuote / virtualToken;
    coin.peakPrice = Math.max(coin.peakPrice, coin.price);
    const last = coin.priceHistory[coin.priceHistory.length - 1];
    if (!last || slot - last.slot >= 25) {
      coin.priceHistory.push({ slot, price: coin.price });
      while (coin.priceHistory.length > 80) coin.priceHistory.shift();
    }
  }
}

function momentum(coin: Coin, slot: number, lookbackSlots: number): number {
  if (coin.price <= 0) return 0;
  let reference = 0;
  for (const point of coin.priceHistory) {
    if (point.slot <= slot - lookbackSlots) reference = point.price;
    else break;
  }
  if (!reference && coin.priceHistory.length > 0) reference = coin.priceHistory[0].price;
  return reference > 0 ? coin.price / reference - 1 : 0;
}

function recentCount(map: Map<string, number>, slot: number, windowSlots: number): number {
  let count = 0;
  for (const seenSlot of map.values()) if (slot - seenSlot <= windowSlots) count += 1;
  return count;
}

function pruneCoin(coin: Coin, slot: number): void {
  if (coin.buyers.size > 400) {
    for (const [user, seenSlot] of coin.buyers) {
      if (slot - seenSlot > 3000) coin.buyers.delete(user);
    }
  }
  if (coin.sellers.size > 400) {
    for (const [user, seenSlot] of coin.sellers) {
      if (slot - seenSlot > 3000) coin.sellers.delete(user);
    }
  }
}

function processEvent(event: any, slot: number): void {
  const mint = String(event?.mint ?? "");
  if (!mint) return;
  const coin = getCoin(mint, slot);
  coin.lastSlot = slot;
  if (event.event === "CreateEvent") {
    coin.createdSlot = slot;
    coin.realQuoteSol = 0;
    coin.virtualQuoteSol = num(event.virtual_quote_reserves ?? event.virtual_sol_reserves) / LAMPORTS;
    updatePrice(
      coin,
      slot,
      num(event.virtual_quote_reserves ?? event.virtual_sol_reserves),
      num(event.virtual_token_reserves),
    );
    return;
  }
  if (event.event === "CompleteEvent") {
    coin.complete = true;
    return;
  }
  if (event.event !== "TradeEvent") return;
  coin.lastTradeSlot = slot;
  coin.trades += 1;
  coin.realQuoteSol = num(event.real_quote_reserves ?? event.real_sol_reserves) / LAMPORTS;
  const lastReserve = coin.reserveHistory[coin.reserveHistory.length - 1];
  if (!lastReserve || slot - lastReserve.slot >= 10) {
    coin.reserveHistory.push({ slot, reserve: coin.realQuoteSol });
    while (coin.reserveHistory.length > 120) coin.reserveHistory.shift();
  }
  coin.virtualQuoteSol = num(event.virtual_quote_reserves ?? event.virtual_sol_reserves) / LAMPORTS;
  updatePrice(
    coin,
    slot,
    num(event.virtual_quote_reserves ?? event.virtual_sol_reserves),
    num(event.virtual_token_reserves),
  );
  decayFlow(coin, slot);
  const sol = num(event.quote_amount ?? event.sol_amount) / LAMPORTS;
  const user = String(event.user ?? "");
  if (event.is_buy) {
    coin.buyFlow += sol;
    if (user) coin.buyers.set(user, slot);
  } else {
    coin.sellFlow += sol;
    if (user) coin.sellers.set(user, slot);
  }
  pruneCoin(coin, slot);
}

function processMark(mark: any, slot: number): void {
  const mint = String(mark?.mint ?? "");
  if (!mint) return;
  const coin = getCoin(mint, slot);
  coin.lastSlot = slot;
  coin.realQuoteSol = num(mark.real_quote_reserves) / LAMPORTS;
  coin.virtualQuoteSol = num(mark.virtual_quote_reserves) / LAMPORTS;
  updatePrice(coin, slot, num(mark.virtual_quote_reserves), num(mark.virtual_token_reserves));
}

function processFill(fill: any): void {
  const clientId = String(fill?.client_id ?? "");
  pending.delete(clientId);
  if (fill?.status !== "filled") return;
  const mint = String(fill.mint ?? "");
  if (!mint) return;
  if (fill.side === "buy" && num(fill.quote_lamports) >= 10_000_000) boughtMints.add(mint);
  if (fill.side === "sell") soldMints.add(mint);
}

function makeOrder(side: "buy" | "sell", mint: string, amount: number, slot: number): Order | null {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  orderCounter += 1;
  const clientId = `b${orderCounter}`;
  pending.set(clientId, { mint, side, slot });
  if (side === "buy") {
    return {
      side,
      client_id: clientId,
      mint,
      quote_lamports: String(Math.max(1, Math.floor(amount))),
      max_slippage_bps: 2500,
    };
  }
  return {
    side,
    client_id: clientId,
    mint,
    token_amount: String(Math.max(1, Math.floor(amount))),
    max_slippage_bps: 2500,
  };
}

function hasPending(mint: string, side: string): boolean {
  for (const item of pending.values()) if (item.mint === mint && item.side === side) return true;
  return false;
}

function entryScore(coin: Coin, slot: number): number {
  if (coin.complete || coin.price <= 0) return -Infinity;
  decayFlow(coin, slot);
  const reserve = coin.realQuoteSol;
  const totalFlow = coin.buyFlow + coin.sellFlow;
  const buyShare = totalFlow > 0 ? coin.buyFlow / totalFlow : 0;
  const buyers = recentCount(coin.buyers, slot, 750);
  const mom = momentum(coin, slot, 250);
  const age = slot - coin.createdSlot;
  let reserveThen = 0;
  for (const point of coin.reserveHistory) {
    if (point.slot <= slot - 150) reserveThen = point.reserve;
    else break;
  }
  const velocity = reserveThen > 0 ? reserve - reserveThen : 0;
  let score = -Infinity;
  if (
    age <= 6000 &&
    reserve >= 5 &&
    reserve <= 25 &&
    coin.buyFlow >= 0.8 &&
    buyShare >= 0.7 &&
    buyers >= 10 &&
    mom > 0.02
  ) {
    score = Math.max(
      score,
      2.2 +
        Math.min(2.4, coin.buyFlow / 2.5) +
        buyShare * 1.6 +
        Math.min(1.2, buyers / 35) +
        Math.min(1.4, Math.max(-0.5, mom * 3)) +
        Math.min(1.2, reserve / 70) +
        Math.min(2, velocity / 3),
    );
  }
  if (
    age <= 0 &&
    reserve >= 3 &&
    reserve <= 30 &&
    coin.buyFlow >= 1.8 &&
    buyShare >= 0.68 &&
    buyers >= 14 &&
    mom > 0.02
  ) {
    score = Math.max(
      score,
      1.8 +
        Math.min(2.2, coin.buyFlow / 3) +
        buyShare * 1.5 +
        Math.min(1.1, buyers / 40) +
        Math.min(1.5, mom * 2.5),
    );
  }
  return score;
}

function decide(batch: any): Order[] {
  const slot = num(batch.slot);
  lastSlot = slot;
  if (!startSlot) startSlot = slot;
  for (const [clientId, item] of pending) {
    if (slot - item.slot > 30) pending.delete(clientId);
  }
  const account = batch.account ?? {};
  cashSol = num(account.cash_lamports) / LAMPORTS;
  const positions = Array.isArray(account.positions) ? account.positions : [];
  const held = new Map<string, any>();
  let equity = cashSol;
  for (const position of positions) {
    const mint = String(position.mint ?? "");
    if (!mint) continue;
    held.set(mint, position);
    const coin = coins.get(mint);
    const tokens = num(position.token_amount);
    if (coin && coin.price > 0) equity += (tokens * coin.price * FEE_HAIRCUT) / LAMPORTS;
    else equity += num(position.cost_lamports) / LAMPORTS;
    if (!positionState.has(mint)) {
      positionState.set(mint, {
        mint,
        peakPrice: coin?.price ?? 0,
        enteredSlot: slot,
        lastOrderSlot: slot,
        adds: 0,
        slices: new Set(),
        scout: false,
      });
    }
  }
  for (const mint of [...positionState.keys()]) {
    if (!held.has(mint) && !hasPending(mint, "buy")) positionState.delete(mint);
  }
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const floorScale = equity < 9.5 ? 0.25 : equity < 10 ? 0.5 : equity > 12 ? 2 : equity > 10.5 ? 1.5 : 1;
  const orders: Order[] = [];

  if (drawdown >= DRAWDOWN_BRAKE && slot >= brakeUntilSlot && held.size > 0) {
    brakeCount += 1;
    brakeUntilSlot = slot + 3000;
    sizeScale = brakeCount >= 2 ? 0.25 : 0.5;
    for (const [mint, position] of held) {
      if (orders.length >= MAX_ORDERS) break;
      if (hasPending(mint, "sell")) continue;
      const order = makeOrder("sell", mint, num(position.token_amount), slot);
      if (order) orders.push(order);
    }
    return orders;
  }

  for (const [mint, position] of held) {
    if (orders.length >= MAX_ORDERS) break;
    const coin = coins.get(mint);
    const state = positionState.get(mint);
    if (!coin || !state || coin.price <= 0 || hasPending(mint, "sell")) continue;
    state.peakPrice = Math.max(state.peakPrice, coin.price);
    const tokens = num(position.token_amount);
    const cost = num(position.cost_lamports);
    const entryPrice = tokens > 0 ? cost / tokens : 0;
    const multiple = entryPrice > 0 ? coin.price / entryPrice : 1;
    const age = slot - state.enteredSlot;
    decayFlow(coin, slot);
    const totalFlow = coin.buyFlow + coin.sellFlow;
    const buyShare = totalFlow > 0 ? coin.buyFlow / totalFlow : 0.5;
    let sellFraction = 0;
    if (state.scout && age > 150) sellFraction = 1;
    else if (coin.complete) sellFraction = 1;
    else if (multiple <= 0.72) sellFraction = 1;
    else if (state.peakPrice > entryPrice * 1.4 && coin.price <= state.peakPrice * 0.8) sellFraction = 1;
    else if (state.peakPrice > entryPrice * 2.5 && coin.price <= state.peakPrice * 0.85) sellFraction = 0.6;
    else if (coin.realQuoteSol >= 84.5 && multiple > 1.05) sellFraction = 0.85;
    else if (age > 9000) sellFraction = 1;
    else if (slot - coin.lastTradeSlot > 900 && multiple < 1.1) sellFraction = 1;
    else if (coin.sellFlow > coin.buyFlow * 2.5 && coin.sellFlow > 1.5 && multiple < 0.9) sellFraction = 1;
    else if (buyShare < 0.25 && totalFlow > 3 && multiple > 1.6) sellFraction = 0.5;

    if (!sellFraction) {
      const slices: Array<[number, number]> = [
        [1.8, 0.3],
        [3, 0.4],
        [6, 0.5],
        [10, 0.6],
      ];
      for (const [level, fraction] of slices) {
        if (multiple >= level && !state.slices.has(level)) {
          state.slices.add(level);
          sellFraction = fraction;
          break;
        }
      }
    }
    if (sellFraction > 0) {
      const order = makeOrder("sell", mint, tokens * sellFraction, slot);
      if (order) {
        orders.push(order);
        state.lastOrderSlot = slot;
      }
      continue;
    }

    const positionValue = (tokens * coin.price) / LAMPORTS;
    if (
      slot >= brakeUntilSlot &&
      multiple >= 1.3 &&
      coin.buyFlow >= 0.6 &&
      buyShare >= 0.6 &&
      coin.realQuoteSol < 84 &&
      positionValue < equity * 0.75 &&
      slot - state.lastOrderSlot >= 25 &&
      state.adds < 24 &&
      !hasPending(mint, "buy")
    ) {
      const reserveCap = Math.max(0.02, coin.realQuoteSol * 0.009);
      const wanted = equity * 0.12 * sizeScale * floorScale;
      const spend = Math.min(wanted, reserveCap, Math.max(0, cashSol - equity * 0.08));
      if (spend >= 0.03) {
        const order = makeOrder("buy", mint, spend * LAMPORTS, slot);
        if (order) {
          orders.push(order);
          state.adds += 1;
          state.lastOrderSlot = slot;
          cashSol -= spend;
        }
      }
    }
  }

  if (slot < brakeUntilSlot) return orders;

  const elapsed = slot - startSlot;
  const roundTrips = [...boughtMints].filter((mint) => soldMints.has(mint)).length;
  const needScouts = roundTrips < 24 && elapsed > 5000;
  const candidates: Array<{ coin: Coin; score: number }> = [];
  for (const coin of coins.values()) {
    if (held.has(coin.mint) || hasPending(coin.mint, "buy")) continue;
    if (slot - coin.lastTradeSlot > 300) continue;
    const score = entryScore(coin, slot);
    if (Number.isFinite(score)) candidates.push({ coin, score });
    else if (
      needScouts &&
      !boughtMints.has(coin.mint) &&
      !coin.complete &&
      coin.realQuoteSol >= 1 &&
      coin.buyFlow >= 0.15 &&
      recentCount(coin.buyers, slot, 750) >= 3
    ) {
      candidates.push({ coin, score: 0.1 });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.coin.mint.localeCompare(b.coin.mint));

  let openCount = held.size + [...pending.values()].filter((item) => item.side === "buy").length;
  for (const candidate of candidates) {
    if (orders.length >= MAX_ORDERS || openCount >= MAX_POSITIONS) break;
    const coin = candidate.coin;
    const scout = candidate.score < 1;
    const reserveCap = Math.max(0.02, coin.realQuoteSol * 0.009);
    const wanted = scout
      ? equity * 0.0015 * sizeScale
      : equity * 0.006 * sizeScale * floorScale;
    const spend = Math.min(wanted, scout ? reserveCap : Infinity, Math.max(0, cashSol - equity * 0.05));
    if (spend < (scout ? 0.012 : 0.04)) continue;
    const sliceCount = scout
      ? 1
      : Math.max(1, Math.min(MAX_ORDERS - orders.length, Math.ceil(spend / reserveCap)));
    const sliceSpend = spend / sliceCount;
    let placed = 0;
    for (let slice = 0; slice < sliceCount; slice += 1) {
      const order = makeOrder("buy", coin.mint, sliceSpend * LAMPORTS, slot);
      if (!order) continue;
      orders.push(order);
      placed += 1;
    }
    if (!placed) continue;
    openCount += 1;
    cashSol -= spend;
    positionState.set(coin.mint, {
      mint: coin.mint,
      peakPrice: coin.price,
      enteredSlot: slot,
      lastOrderSlot: slot,
      adds: 0,
      slices: new Set(),
      scout,
    });
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message: any;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type === "hello") {
    cashSol = num(message.capital?.lamports) / LAMPORTS || 10;
    peakEquity = cashSol;
    return;
  }
  if (message.type !== "batch") return;
  const slot = num(message.slot);
  if (Array.isArray(message.events)) {
    for (const event of message.events) processEvent(event, slot);
  }
  if (Array.isArray(message.marks)) {
    for (const mark of message.marks) processMark(mark, slot);
  }
  if (Array.isArray(message.fills)) {
    for (const fill of message.fills) processFill(fill);
  }
  const orders = decide(message);
  process.stdout.write(`${JSON.stringify({ type: "reply", seq: message.seq, orders })}\n`);
});
