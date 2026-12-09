// makefun-pumpfun-paper-bot
//
// A deterministic paper-trading bot for make.fun's `agent-fun/replay/v2`
// protocol (Pump.fun 6H Paper Bot Sprint). Zero dependencies: it uses no
// imports at all, only Node built-ins (process.stdin / process.stdout).
// Run it as `node main.ts` (Node 22.18+ runs the erasable TypeScript as-is).
//
// Wire: the harness sends NDJSON on stdin (hello, then one batch per slot
// group, then done). The bot answers every batch with exactly one reply on
// stdout (type "reply", same seq, an orders array that may be empty).
// Diagnostics go to stderr; stdout carries replies only.
//
// Determinism: the bot never reads the clock, the environment or
// Math.random. Every decision is a pure function of the hello, the batches
// seen so far and a counter, so two executions on the same input produce
// byte-identical replies.
//
// Strategy (simple, robust new-coin momentum with hard risk controls):
//   * Only buy a coin that is young (first seen within MAX_AGE_SLOTS),
//     has at least MIN_TRADES trades with net buying (buy volume above sell
//     volume), and whose price is already up at least MOMENTUM_MIN_BPS over
//     its first-seen price, while its market cap is still small
//     (below MAX_MCAP_LAMPORTS).
//   * One small, fixed-size bet per coin (BUY_LAMPORTS, capped by the
//     harness's per-mint size cap: max_order_bps_of_real_reserve of the real
//     SOL reserve). Never buy below MIN_BUY_LAMPORTS, so every round trip
//     clears the competition's 0.01 SOL minimum. One entry per mint.
//   * Exit a position in full when it hits take-profit (+60%), stop-loss
//     (-25%) or the maximum hold time (MAX_HOLD_SLOTS). Completed curves
//     are never traded again.
//   * Hard limits, always read from hello (never hard-coded): at most
//     max_open_positions open (positions + pending buys), at most
//     max_orders_per_batch orders per reply, never more than the free cash
//     (cash minus pending buys and their tx fees). No shorts, no leverage.
//   * Every client_id is assigned from a counter (o1, o2, ...): unique in
//     the run, never starting with "_" (reserved for the harness).
//
// Robustness: every input line is parsed defensively. A line that is not
// JSON, or a batch with malformed fields, is skipped (logged to stderr)
// without crashing the process; a batch that parses still always gets its
// reply, even when it carries no usable signal.

const PROTOCOL = "agent-fun/replay/v2";

// ---------------------------------------------------------------------------
// Strategy parameters (lamports; 1 SOL = 1_000_000_000 lamports).
// ---------------------------------------------------------------------------
const BUY_LAMPORTS = 500_000_000n; // 0.5 SOL per new position (before caps)
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL: above the 0.01 SOL round-trip bar
const MAX_MCAP_LAMPORTS = 150_000_000_000n; // 150 SOL market cap ceiling
const MOMENTUM_MIN_BPS = 500; // price must be +5% over its first-seen price
const MIN_TRADES = 3; // trades seen on the curve before we consider it
const MIN_BUYS = 2; // of which at least this many are buys
const MAX_AGE_SLOTS = 6000; // coin must be young (~40 min at ~0.4 s/slot)
const TAKE_PROFIT_BPS = 6000; // sell all at +60% over entry
const STOP_LOSS_BPS = 2500; // sell all at -25% under entry
const MAX_HOLD_SLOTS = 9000; // sell all after ~60 min held, win or lose
const MAX_SLIPPAGE_BPS = 500; // 5% max slippage on every order
const BPS = 10_000n;

// ---------------------------------------------------------------------------
// Defensive readers: harness fields are u64 decimal strings, but a bad line
// must never throw. Anything unusable falls back to a safe default.
// ---------------------------------------------------------------------------
function asU64(value: unknown, fallback: bigint): bigint {
  try {
    if (typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value)) return BigInt(value);
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  } catch {
    // fall through to the fallback
  }
  return fallback;
}

function asInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  return fallback;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Price in lamports per token unit, as a float; 0 when reserves are unusable. */
function priceOf(quoteReserves: bigint, tokenReserves: bigint): number {
  if (quoteReserves <= 0n || tokenReserves <= 0n) return 0;
  return Number(quoteReserves) / Number(tokenReserves);
}

// ---------------------------------------------------------------------------
// Per-curve state, updated from events and marks.
// ---------------------------------------------------------------------------
interface CurveState {
  mint: string;
  firstSeenSlot: number;
  createdSlot: number | null;
  firstPrice: number;
  lastPrice: number;
  realQuoteReserves: bigint;
  totalSupply: bigint;
  buyVolume: bigint;
  sellVolume: bigint;
  buyCount: number;
  tradeCount: number;
  complete: boolean;
  entered: boolean; // a buy of ours filled on this mint before
}

interface EntryInfo {
  entryPrice: number; // lamports per token, from cost / tokens held
  entrySlot: number; // batch slot where the position first appeared
}

interface PendingOrder {
  side: string;
  mint: string;
  quoteLamports: bigint;
}

interface BotState {
  hello: Record<string, unknown> | null;
  maxOpenPositions: number;
  maxOrdersPerBatch: number;
  maxOrderBpsOfRealReserve: number;
  txFeeLamports: bigint;
  cash: bigint;
  positions: Map<string, { tokenAmount: bigint; costLamports: bigint }>;
  entries: Map<string, EntryInfo>;
  curves: Map<string, CurveState>;
  pending: Map<string, PendingOrder>;
  nextClientId: number;
}

function newState(): BotState {
  return {
    hello: null,
    maxOpenPositions: 5,
    maxOrdersPerBatch: 16,
    maxOrderBpsOfRealReserve: 100,
    txFeeLamports: 105_000n,
    cash: 0n,
    positions: new Map(),
    entries: new Map(),
    curves: new Map(),
    pending: new Map(),
    nextClientId: 1,
  };
}

function curveFor(state: BotState, mint: string, slot: number): CurveState {
  let curve = state.curves.get(mint);
  if (curve === undefined) {
    curve = {
      mint,
      firstSeenSlot: slot,
      createdSlot: null,
      firstPrice: 0,
      lastPrice: 0,
      realQuoteReserves: 0n,
      totalSupply: 0n,
      buyVolume: 0n,
      sellVolume: 0n,
      buyCount: 0,
      tradeCount: 0,
      complete: false,
      entered: false,
    };
    state.curves.set(mint, curve);
  }
  return curve;
}

function applyHello(state: BotState, msg: Record<string, unknown>): void {
  state.hello = msg;
  const caps = (msg.caps ?? {}) as Record<string, unknown>;
  state.maxOpenPositions = asInt(caps.max_open_positions, 5);
  state.maxOrdersPerBatch = asInt(caps.max_orders_per_batch, 16);
  state.maxOrderBpsOfRealReserve = asInt(caps.max_order_bps_of_real_reserve, 100);
  const fees = (msg.fees ?? {}) as Record<string, unknown>;
  state.txFeeLamports =
    asU64(fees.base_fee_lamports, 5000n) + asU64(fees.priority_fee_lamports, 100_000n);
  const capital = (msg.capital ?? {}) as Record<string, unknown>;
  state.cash = asU64(capital.lamports, 0n);
}

function applyBatch(state: BotState, batch: Record<string, unknown>): void {
  const slot = asInt(batch.slot, 0);

  // Fills: pending orders resolve; a filled buy marks the mint entered.
  for (const raw of asArray(batch.fills)) {
    if (typeof raw !== "object" || raw === null) continue;
    const fill = raw as Record<string, unknown>;
    const clientId = asString(fill.client_id);
    if (clientId === null) continue;
    const pending = state.pending.get(clientId);
    if (pending !== undefined && fill.status === "filled" && pending.side === "buy") {
      const curve = state.curves.get(pending.mint);
      if (curve !== undefined) curve.entered = true;
    }
    state.pending.delete(clientId);
  }

  // Account: authoritative cash and positions.
  const account = batch.account as Record<string, unknown> | undefined;
  if (typeof account === "object" && account !== null) {
    state.cash = asU64(account.cash_lamports, state.cash);
    const seen = new Set<string>();
    for (const raw of asArray(account.positions)) {
      if (typeof raw !== "object" || raw === null) continue;
      const pos = raw as Record<string, unknown>;
      const mint = asString(pos.mint);
      if (mint === null) continue;
      const tokenAmount = asU64(pos.token_amount, 0n);
      const costLamports = asU64(pos.cost_lamports, 0n);
      if (tokenAmount <= 0n) continue;
      seen.add(mint);
      state.positions.set(mint, { tokenAmount, costLamports });
      if (!state.entries.has(mint)) {
        state.entries.set(mint, {
          entryPrice: priceOf(costLamports, tokenAmount),
          entrySlot: slot,
        });
      }
    }
    // Positions that vanished (sold, completed, flattened) drop their entry.
    for (const mint of [...state.positions.keys()]) {
      if (!seen.has(mint)) {
        state.positions.delete(mint);
        state.entries.delete(mint);
      }
    }
  }

  // Marks: latest reserves for held / pending mints.
  for (const raw of asArray(batch.marks)) {
    if (typeof raw !== "object" || raw === null) continue;
    const mark = raw as Record<string, unknown>;
    const mint = asString(mark.mint);
    if (mint === null) continue;
    const curve = curveFor(state, mint, slot);
    const quote = asU64(mark.virtual_quote_reserves, 0n);
    const tokens = asU64(mark.virtual_token_reserves, 0n);
    const price = priceOf(quote, tokens);
    if (price > 0) {
      if (curve.firstPrice === 0) curve.firstPrice = price;
      curve.lastPrice = price;
    }
    curve.realQuoteReserves = asU64(mark.real_quote_reserves, curve.realQuoteReserves);
  }

  // Events, in chain order.
  for (const raw of asArray(batch.events)) {
    if (typeof raw !== "object" || raw === null) continue;
    const event = raw as Record<string, unknown>;
    const kind = asString(event.event);
    const mint = asString(event.mint);
    if (kind === null || mint === null) continue;
    const eventSlot = asInt(event.slot, slot);
    if (kind === "CreateEvent") {
      const curve = curveFor(state, mint, eventSlot);
      curve.createdSlot = eventSlot;
      const quote = asU64(event.virtual_sol_reserves, 0n);
      const tokens = asU64(event.virtual_token_reserves, 0n);
      const price = priceOf(quote, tokens);
      if (price > 0) {
        curve.firstPrice = price;
        curve.lastPrice = price;
      }
      curve.totalSupply = asU64(event.token_total_supply, curve.totalSupply);
    } else if (kind === "TradeEvent") {
      const curve = curveFor(state, mint, eventSlot);
      const quote = asU64(event.virtual_sol_reserves, asU64(event.virtual_quote_reserves, 0n));
      const tokens = asU64(event.virtual_token_reserves, 0n);
      const price = priceOf(quote, tokens);
      if (price > 0) {
        if (curve.firstPrice === 0) curve.firstPrice = price;
        curve.lastPrice = price;
      }
      curve.realQuoteReserves = asU64(
        event.real_sol_reserves,
        asU64(event.real_quote_reserves, curve.realQuoteReserves),
      );
      const amount = asU64(event.sol_amount, 0n);
      if (event.is_buy === true) {
        curve.buyVolume += amount;
        curve.buyCount += 1;
      } else if (event.is_buy === false) {
        curve.sellVolume += amount;
      }
      curve.tradeCount += 1;
    } else if (kind === "CompleteEvent") {
      const curve = curveFor(state, mint, eventSlot);
      curve.complete = true;
    }
    // Unknown event kinds are ignored.
  }
}

// ---------------------------------------------------------------------------
// Decisions: sells first (exits), then buys, capped by the hello limits.
// ---------------------------------------------------------------------------
interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function decideOrders(state: BotState, slot: number): Order[] {
  const orders: Order[] = [];
  const cap = state.maxOrdersPerBatch;

  const pendingBuyMints = new Set<string>();
  const pendingSellMints = new Set<string>();
  let pendingBuyLamports = 0n;
  let pendingCount = 0;
  for (const pending of state.pending.values()) {
    pendingCount += 1;
    if (pending.side === "buy") {
      pendingBuyMints.add(pending.mint);
      pendingBuyLamports += pending.quoteLamports;
    } else {
      pendingSellMints.add(pending.mint);
    }
  }

  // --- Exits: take-profit, stop-loss, or maximum hold time. Sell in full.
  for (const [mint, position] of state.positions) {
    if (orders.length >= cap) break;
    if (pendingSellMints.has(mint)) continue;
    const entry = state.entries.get(mint);
    const curve = state.curves.get(mint);
    if (entry === undefined || entry.entryPrice <= 0) continue;
    const price = curve !== undefined && curve.lastPrice > 0 ? curve.lastPrice : 0;
    if (price <= 0) continue;
    const changeBps = Math.round(((price - entry.entryPrice) / entry.entryPrice) * 10_000);
    const heldSlots = slot - entry.entrySlot;
    if (changeBps >= TAKE_PROFIT_BPS || changeBps <= -STOP_LOSS_BPS || heldSlots >= MAX_HOLD_SLOTS) {
      const clientId = `o${state.nextClientId++}`;
      orders.push({
        side: "sell",
        client_id: clientId,
        mint,
        token_amount: position.tokenAmount.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      state.pending.set(clientId, { side: "sell", mint, quoteLamports: 0n });
      pendingSellMints.add(mint);
    }
  }

  // --- Entries: young, small-cap, net-buying momentum coins, one per mint.
  const committed = new Set<string>(state.positions.keys());
  for (const mint of pendingBuyMints) committed.add(mint);
  let freeCash =
    state.cash - pendingBuyLamports - BigInt(pendingCount) * state.txFeeLamports;

  for (const curve of state.curves.values()) {
    if (orders.length >= cap) break;
    if (committed.size >= state.maxOpenPositions) break;
    if (curve.complete || curve.entered) continue;
    if (committed.has(curve.mint) || pendingBuyMints.has(curve.mint)) continue;
    if (slot - curve.firstSeenSlot > MAX_AGE_SLOTS) continue;
    if (curve.tradeCount < MIN_TRADES || curve.buyCount < MIN_BUYS) continue;
    if (curve.buyVolume <= curve.sellVolume) continue;
    if (curve.firstPrice <= 0 || curve.lastPrice <= 0) continue;
    const momentumBps = Math.round(((curve.lastPrice - curve.firstPrice) / curve.firstPrice) * 10_000);
    if (momentumBps < MOMENTUM_MIN_BPS) continue;
    if (curve.totalSupply > 0n) {
      const mcap = BigInt(Math.round(curve.lastPrice * Number(curve.totalSupply)));
      if (mcap > MAX_MCAP_LAMPORTS) continue;
    }
    // Per-mint size cap from hello: at most max_order_bps_of_real_reserve
    // of the real SOL reserve, in this reply.
    const maxBuy =
      (curve.realQuoteReserves * BigInt(state.maxOrderBpsOfRealReserve)) / BPS;
    if (maxBuy < MIN_BUY_LAMPORTS) continue;
    const size = BUY_LAMPORTS < maxBuy ? BUY_LAMPORTS : maxBuy;
    if (freeCash - (size + state.txFeeLamports) < 0n) continue;
    freeCash -= size + state.txFeeLamports;
    const clientId = `o${state.nextClientId++}`;
    orders.push({
      side: "buy",
      client_id: clientId,
      mint: curve.mint,
      quote_lamports: size.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    state.pending.set(clientId, { side: "buy", mint: curve.mint, quoteLamports: size });
    pendingBuyMints.add(curve.mint);
    committed.add(curve.mint);
  }

  return orders;
}

// ---------------------------------------------------------------------------
// The line loop: one reply per batch, always, even on empty signal.
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const state = newState();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let buffer = "";
  let sawDone = false;

  const handleLine = (line: string): boolean => {
    if (line.trim() === "") return false;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error("skip: input line is not JSON");
      return false;
    }
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      console.error("skip: input line is not a JSON object");
      return false;
    }
    const type = asString((msg as Record<string, unknown>).type);
    try {
      if (type === "hello") {
        const hello = msg as Record<string, unknown>;
        if (asString(hello.protocol) !== PROTOCOL) {
          console.error(`skip: unexpected protocol ${String(hello.protocol)}`);
          return false;
        }
        applyHello(state, hello);
      } else if (type === "batch") {
        const batch = msg as Record<string, unknown>;
        const seq = asInt(batch.seq, 0);
        const slot = asInt(batch.slot, 0);
        applyBatch(state, batch);
        const orders = decideOrders(state, slot);
        process.stdout.write(
          JSON.stringify({ type: "reply", seq, orders }) + "\n",
        );
      } else if (type === "done") {
        return true;
      }
      // Unknown message types are ignored; only batches get a reply.
    } catch (err) {
      // A single bad batch must never kill the run: log and keep going.
      // If this was a batch we could not answer, the harness moves on;
      // the next well-formed batch is answered normally.
      console.error(`error handling ${type ?? "message"}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  };

  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (handleLine(line)) {
        sawDone = true;
        break;
      }
      idx = buffer.indexOf("\n");
    }
    if (sawDone) break;
  }
  if (!sawDone && buffer.trim() !== "") {
    handleLine(buffer);
  }
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(`fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
