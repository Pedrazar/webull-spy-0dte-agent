/**
 * SPY 0DTE call agent — one long-running session per trading day, able to
 * run more than one independent entry/exit cycle ("slot") within that same
 * session (2026-11-09: added a second slot, `midday`, at 12:30pm ET — see
 * `SPY_SLOTS` below). Each slot behaves exactly like the original
 * single-trade design:
 *
 *   - At its entry time, read SPY's price and buy SPY_CONTRACTS of the
 *     same-day-expiring CALL whose strike is nearest to
 *     (price - SPY_STRIKE_OFFSET), i.e. ~$2 out of the money (offset -2).
 *   - Watch it every POLL_MS. Close it if its mid price falls to
 *     (1 - SPY_STOP_LOSS_PCT) x the entry price (35% loss), on a profit-lock
 *     trailing-stop pullback once armed, or at EXIT_BEFORE_CLOSE_MIN minutes
 *     before the close, whichever comes first. At most one entry per slot
 *     per day.
 *
 * Slots run concurrently (Promise.all), not sequentially — a later slot
 * does NOT wait for an earlier one to close. Two safety rules keep that
 * from causing cross-slot damage:
 *   - A slot never enters a strike another still-open slot already holds
 *     (the broker can't tell two same-strike lots apart — see `enter()`).
 *   - A slot skips its entry entirely if the day's already-realized P&L
 *     (summed across slots that already closed) is at or below
 *     -SPY_DAILY_RISK_LIMIT — see `runSlotSession()`.
 *
 * The stop is client-side (this loop), not a resting broker STOP order:
 * option STOP orders have never been verified live against this sandbox,
 * and a resting stop would need a cancel-then-sell at EOD — the exact race
 * that stranded positions in ../webull-agent (see its CLAUDE.md).
 *
 * Hosting: GitHub Actions, dispatched once a day at ~10:20am ET (see
 * .github/workflows/spy-0dte.yml). The whole session must fit inside the
 * 6-hour hosted-runner cap, which is why startup refuses to run early.
 */

import "dotenv/config";
import { WebullClient } from "./webullClient";
import {
  getOptionChain,
  getOptionSnapshot,
  getPositions,
  getAccountBalance,
  extractOptionBuyingPower,
  placeOptionOrder,
  cancelOptionOrder,
  getOrderDetail,
  OptionContract,
  Position,
} from "./optionsClient";
import { isMarketHoliday, nyMinutesOf, marketCloseMinutes, todayNyDate } from "./marketHours";
import { logEvent, readDayState, updateSlotState } from "./tradeLogger";
import { supervisorPause } from "./supervisorControl";

const SYMBOL = "SPY";
const CONTRACTS = parseInt(process.env.SPY_CONTRACTS ?? "1", 10);
const STRIKE_OFFSET = parseFloat(process.env.SPY_STRIKE_OFFSET ?? "-2");
const STOP_LOSS_PCT = parseFloat(process.env.SPY_STOP_LOSS_PCT ?? "0.35");
const POLL_MS = parseInt(process.env.SPY_POLL_MS ?? "15000", 10);
// Profit-lock trailing stop — added 2026-10-21, after a real live trade
// peaked at +$402 unrealized (mid $6.39) then gave back to +$269 by the
// fixed 3:45pm EOD exit, a ~33% giveback with nothing in between to catch
// it. Once the position's peak mid since entry reaches
// SPY_PROFIT_LOCK_ARM_PCT above entry, it's "armed"; from then on, a pull
// back of SPY_PROFIT_LOCK_TRAIL_PCT off the peak (not off entry) exits
// immediately, same escalating-discount sell as the stop-loss. Before
// arming, behavior is unchanged (just the stop-loss + EOD).
const PROFIT_LOCK_ARM_PCT = parseFloat(process.env.SPY_PROFIT_LOCK_ARM_PCT ?? "0.50");
const PROFIT_LOCK_TRAIL_PCT = parseFloat(process.env.SPY_PROFIT_LOCK_TRAIL_PCT ?? "0.15");

const ENTRY_MIN = 10 * 60 + 30; // 10:30am ET
const ENTRY_DEADLINE_MIN = 11 * 60; // don't enter late if the session started late
const MIDDAY_ENTRY_MIN = 12 * 60 + 30; // 12:30pm ET
const MIDDAY_ENTRY_DEADLINE_MIN = 13 * 60;
// 2026-10-21: moved from 15 to 30 minutes before close (3:45pm -> 3:30pm
// ET). CONFIRMED via a real Webull "Forced Liquidation Warning" that day,
// triggered by the live account's own open position: Webull liquidates an
// account that lacks the equity to cover exercise/assignment of an ITM
// 0DTE option — for a SINGLE-leg position (all this strategy ever places),
// that liquidation window begins at 3:48pm ET (a MULTI-leg position's
// starts earlier, 3:28pm ET, not relevant here). The live Individual
// Margin account is nowhere near the ~$76,800/contract equity exercise
// would need, so this applies every single day a position is still open
// into the afternoon, not as an occasional edge case. 30 min (exit at
// 3:30pm) gives an 18-minute buffer before Webull's real 3:48pm deadline —
// also widens exitPosition()'s own retry budget (giveUpAtMin stays
// closeMin-1), so this is strictly safer on both counts, not a trade-off.
const EXIT_BEFORE_CLOSE_MIN = parseInt(process.env.SPY_EXIT_BEFORE_CLOSE_MIN ?? "30", 10); // 3:30pm ET on a normal day
/** On Actions, a session started before this can't reach the EOD exit
 * inside the 6-hour runner cap (10:10 -> 15:30 is 320 min + setup — even
 * more margin now that EOD moved from 3:45 to 3:30). Unaffected by adding
 * the midday slot: slots run concurrently, so the session's total wall-clock
 * length is still bounded by the EOD exit, not by how many slots there are. */
const EARLIEST_ACTIONS_START_MIN = 10 * 60 + 10;
/** 2026-11-09: added alongside the midday slot. If today's already-realized
 * P&L (summed across slots that have already closed) is at or below minus
 * this, a later slot skips its entry entirely rather than risking a second
 * loss on top of an already-bad day. User's explicit dollar figure, not
 * derived from anything else — a single max stop-loss on one ~$400 contract
 * is already close to this, so in practice this mostly blocks the 2nd trade
 * after a full stop-out, not after a small EOD loss. */
const DAILY_RISK_LIMIT = parseFloat(process.env.SPY_DAILY_RISK_LIMIT ?? "250");

interface Slot {
  id: string;
  entryMin: number;
  entryDeadlineMin: number;
}
const ALL_SLOTS: Record<string, Slot> = {
  morning: { id: "morning", entryMin: ENTRY_MIN, entryDeadlineMin: ENTRY_DEADLINE_MIN },
  midday: { id: "midday", entryMin: MIDDAY_ENTRY_MIN, entryDeadlineMin: MIDDAY_ENTRY_DEADLINE_MIN },
};
/** Which slots this session runs. Defaults to just `morning` — i.e. the
 * original single-trade-a-day behavior — so anything that doesn't
 * explicitly opt in (the live workflow, as of 2026-11-09) is unaffected.
 * The paper workflow opts into `morning,midday`. */
function activeSlots(): Slot[] {
  const ids = (process.env.SPY_SLOTS ?? "morning").split(",").map((s) => s.trim()).filter(Boolean);
  return ids.map((id) => {
    const slot = ALL_SLOTS[id];
    if (!slot) throw new Error(`Unknown SPY_SLOTS entry "${id}" — expected one of ${Object.keys(ALL_SLOTS).join(", ")}`);
    return slot;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function hhmm(min: number): string {
  return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;
}

/** Escalating repricing aggressiveness for an unfilled order: starts close
 * to the live quote and roughly doubles each attempt, capped at 50%.
 *
 * FIX for the 2026-10-02 incident: the old scheme stepped by a flat $0.05
 * per attempt (and waited 30s between attempts) — on that day the real
 * fillable price turned out to be ~42% below the live bid, so it took 7
 * attempts and 3.5 minutes to cross it, during which the option kept
 * losing value anyway: the stop triggered at a 51%-loss price but didn't
 * actually fill until a 75%-loss price, ~$42 worse than it should have
 * been. A flat-cents step doesn't scale with the option's price either
 * (nickel steps mean something very different on a $0.40 option than a
 * $4 one). Percentage-based and exponential instead: aggressive enough to
 * likely cross whatever the real matching price is within 3-4 attempts,
 * without jumping straight to a throwaway price on the very first try in
 * case (as on most other days) the live quote was actually fillable as-is. */
function escalatingDiscount(attempt: number): number {
  return Math.min(0.5, 0.03 * 2 ** (attempt - 1));
}

// ---------------------------------------------------------------------------
// Market data
// ---------------------------------------------------------------------------

/** SPY's last 1-minute bar close — same live-verified endpoint the sibling
 * projects use for the underlying price. */
export async function fetchSpyPrice(client: WebullClient): Promise<number | null> {
  try {
    const bars = await client.get<Array<{ close: string }>>("/openapi/market-data/stock/bars", {
      symbol: SYMBOL,
      category: "US_STOCK",
      timespan: "M1",
      count: "1",
    });
    if (bars?.[0]?.close) return parseFloat(bars[0].close);
  } catch (err) {
    console.warn("[price] SPY bars lookup failed:", err);
  }
  return null;
}

/** Nearest listed strike to the target; on an exact tie, the lower strike
 * (deeper in the money). */
export function pickStrikeNearest(contracts: OptionContract[], target: number): OptionContract | null {
  if (contracts.length === 0) return null;
  return [...contracts].sort((a, b) => {
    const da = Math.abs(parseFloat(a.strike_price) - target);
    const db = Math.abs(parseFloat(b.strike_price) - target);
    return da - db || parseFloat(a.strike_price) - parseFloat(b.strike_price);
  })[0];
}

interface Quote {
  bid: number;
  ask: number;
  mid: number;
  /** Last-trade price and the snapshot's own reported staleness, per
   * CLAUDE.md's "quotes are 15 minutes delayed in the sandbox" note —
   * logged at every order decision (2026-09-30 diagnostic) so a fill
   * failure can be checked against how stale the quote actually was. */
  lastPrice: number | null;
  delayMinutes: number | null;
}

async function quote(client: WebullClient, optionSymbol: string): Promise<Quote | null> {
  try {
    const snap = (await getOptionSnapshot(client, [optionSymbol]))[0];
    const bid = parseFloat(snap?.bid ?? "");
    const ask = parseFloat(snap?.ask ?? "");
    if (!(bid > 0) || !(ask > 0)) return null;
    return {
      bid,
      ask,
      mid: round2((bid + ask) / 2),
      lastPrice: snap?.price ? parseFloat(snap.price) : null,
      delayMinutes: (snap as { delay_minutes?: number })?.delay_minutes ?? null,
    };
  } catch (err) {
    console.warn(`[quote] snapshot for ${optionSymbol} failed:`, err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Broker truth
// ---------------------------------------------------------------------------

interface HeldCall {
  optionSymbol: string;
  strike: number;
  expiration: string;
  contracts: number;
  costPrice: number; // per-contract, per-share premium paid
}

/** The specific SPY 0DTE call this session is managing, matched by EXACT
 * strike — never falls back to "whatever SPY call the account holds".
 *
 * CONFIRMED LIVE 2026-10-20, the live account's second trading day: the
 * old version took the first long SPY call expiring today it found, with
 * no check that it was actually this agent's own position. The live
 * Individual Margin account is shared with the user's own manual trading
 * (known since the 2026-10-16 account-selection decision — this was never
 * a hidden risk, just not yet proven to matter) — that day the user had
 * separately bought a 770-strike call, and when the 771-strike call this
 * agent actually entered hit its stop, the exit retry loop's repeated
 * findHeldCall() calls found the 770 position first and sold it too,
 * mixed into the same proceeds/sold accounting as the real exit. A real,
 * unauthorized sale of a position this code had no business touching, not
 * just a bookkeeping error. This account can never be assumed dedicated
 * again, in code or in judgment.
 *
 * 2026-11-09: with two slots able to hold positions at once, an exact
 * strike match is no longer enough to guarantee "this is MY slot's
 * position" — if both slots ever targeted the identical strike, the
 * broker would show ONE combined position for both lots, indistinguishable
 * here. `enter()` avoids that case entirely (see its `avoidStrikes` param)
 * rather than trying to disambiguate lots within a single broker position,
 * which the API has no way to express. */
async function findHeldCall(client: WebullClient, accountId: string, expectedStrike: number): Promise<HeldCall | null> {
  const today = todayNyDate();
  const positions: Position[] = await getPositions(client, accountId);
  for (const p of positions) {
    const leg = p.legs?.[0];
    if (p.instrument_type !== "OPTION" || p.symbol !== SYMBOL || !leg) continue;
    if (leg.option_type !== "CALL" || leg.option_expire_date !== today) continue;
    const strike = parseFloat(leg.option_exercise_price ?? "");
    if (strike !== expectedStrike) continue;
    const qty = parseFloat(p.quantity);
    if (!(qty > 0)) continue;
    return {
      optionSymbol: occ(today, strike),
      strike,
      expiration: today,
      contracts: qty,
      costPrice: parseFloat(p.cost_price ?? leg.cost ?? "0"),
    };
  }
  return null;
}

function occ(expiration: string, strike: number): string {
  const [y, m, d] = expiration.split("-");
  return `${SYMBOL}${y.slice(2)}${m}${d}C${String(Math.round(strike * 1000)).padStart(8, "0")}`;
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

const TERMINAL = new Set(["FILLED", "CANCELLED", "REJECTED", "FAILED", "EXPIRED"]);

interface Settled {
  status: string; // a TERMINAL status, or "UNKNOWN" if even the cancel never settled
  filledQuantity: number;
  filledPrice: number | null;
}

/** CONFIRMED LIVE 2026-09-28: a transient API error here (that day, a 429
 * rate-limit from settleOrder()'s poll loop calling this repeatedly during
 * exitPosition()'s stop-loss retries) used to throw uncaught all the way
 * through exitPosition() and main(), killing the whole process mid-retry.
 * The position was left open with no further attempt to close it for the
 * rest of the trading day — exitPosition()'s own giveUpAtMin deadline and
 * "still holding -> log exit_failed with an auto-exercise warning" fallback
 * never got a chance to run, because the crash happened first. Caught
 * fortunate that day (the position was gone by end of day with no
 * unusual balance change, so it evidently expired rather than being
 * exercised — but that was luck, not this code working as designed).
 * Treating a transient fetch error the same as "no order data yet" lets
 * every caller's existing retry/timeout logic keep working instead of the
 * whole process dying. */
async function orderStatus(client: WebullClient, accountId: string, clientOrderId: string) {
  let o;
  try {
    o = (await getOrderDetail(client, accountId, clientOrderId)).orders?.[0];
  } catch (err) {
    console.warn(`[order] status check for ${clientOrderId} failed transiently, treating as unknown:`, err);
    o = undefined;
  }
  return {
    status: o?.status ?? "UNKNOWN",
    filledQuantity: parseFloat(o?.filled_quantity ?? "0"),
    filledPrice: o?.filled_price ? parseFloat(o.filled_price) : null,
  };
}

/** Waits up to waitMs for the order to reach a terminal state; if it
 * hasn't, cancels it and waits for the cancel to be CONFIRMED before
 * returning. Callers never place a replacement order until this returns,
 * so two working orders can't exist for the same contract.
 *
 * Every poll is logged with elapsed time (added 2026-09-30 as a
 * diagnostic, kept permanently — cheap and it's what caught the
 * 2026-10-02 pattern below) and it keeps watching for a while after a
 * cancel too, in case a fill and a cancel are racing rather than the
 * order simply never matching. Poll cadence is 2.5s (slower than the
 * original 1.5s) specifically to avoid retriggering the 429 that crashed
 * 2026-09-28's run (fixed separately in orderStatus() below, but no
 * reason to lean on that fix more than necessary).
 *
 * waitMs default: 2026-09-30 raised this to 30s to test whether orders
 * placed at the live quote simply needed more time. 2026-10-02 settled
 * that question — they don't: every confirmed fill across 5 live trading
 * days settled in under 3 seconds, and the one multi-attempt chase that
 * day showed repricing (escalatingDiscount(), used by both callers) is
 * what actually gets an order filled, not waiting longer at the same
 * price. Callers now pass an explicit short wait (10s) and lean on more,
 * more-aggressively-priced attempts instead; this default only matters
 * for a future caller that forgets to pass one. */
async function settleOrder(client: WebullClient, accountId: string, clientOrderId: string, waitMs = 10_000): Promise<Settled> {
  const start = Date.now();
  const deadline = start + waitMs;
  let s = await orderStatus(client, accountId, clientOrderId);
  console.log(`[order] ${clientOrderId} poll @0.0s: ${s.status}`);
  while (!TERMINAL.has(s.status) && Date.now() < deadline) {
    await sleep(2500);
    s = await orderStatus(client, accountId, clientOrderId);
    console.log(`[order] ${clientOrderId} poll @${((Date.now() - start) / 1000).toFixed(1)}s: ${s.status}`);
  }
  if (TERMINAL.has(s.status)) return s;

  console.log(`[order] ${clientOrderId} still ${s.status} after ${(waitMs / 1000).toFixed(0)}s — cancelling`);
  try {
    await cancelOptionOrder(client, accountId, clientOrderId);
  } catch (err) {
    // Can legitimately fail if it filled between the last poll and now —
    // the status re-check below is what decides.
    console.warn(`[order] cancel ${clientOrderId} failed:`, err);
  }
  for (let i = 0; i < 8; i++) {
    await sleep(2500);
    s = await orderStatus(client, accountId, clientOrderId);
    console.log(`[order] ${clientOrderId} post-cancel poll @${((Date.now() - start) / 1000).toFixed(1)}s: ${s.status}`);
    if (TERMINAL.has(s.status)) return s;
  }
  return { ...s, status: "UNKNOWN" };
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

/** @param avoidStrikes strikes another still-open slot already holds today
 * — entering any of these would merge two slots' lots into one
 * indistinguishable broker position (see findHeldCall()'s 2026-11-09 note),
 * so this slot skips its entry entirely rather than risking that. */
async function enter(client: WebullClient, accountId: string, slotId: string, avoidStrikes: number[]): Promise<HeldCall | null> {
  const today = todayNyDate();
  // Supervisor pause switch (webull-supervisor control.json), PAPER ONLY:
  // the live workflow (SPY_LOG_PREFIX=live) never consults it. Blocks NEW
  // entries only; an open position is always managed and closed as usual.
  if ((process.env.SPY_LOG_PREFIX ?? "spy") !== "live") {
    const pause = await supervisorPause("spy-0dte");
    if (pause.paused) {
      logEvent({ event: "skipped", slot: slotId, reason: "supervisor_paused", detail: pause.reason ?? "paused by supervisor" });
      return null;
    }
  }
  const price = await fetchSpyPrice(client);
  if (price === null) {
    logEvent({ event: "skipped", slot: slotId, reason: "no_price", detail: "SPY bars lookup returned nothing" });
    return null;
  }
  const target = round2(price - STRIKE_OFFSET);

  const chain = (
    await getOptionChain(client, {
      underlyingSymbol: SYMBOL,
      optionType: "CALL",
      startDate: today,
      endDate: today,
      strikePriceGte: Math.floor(target - 5),
      strikePriceLte: Math.ceil(price + 5),
    })
  ).filter((c) => c.expiration_date === today);
  const contract = pickStrikeNearest(chain, target);
  if (!contract) {
    logEvent({ event: "skipped", slot: slotId, reason: "no_0dte_contract", detail: `no SPY CALL expiring ${today} near strike ${target}` });
    return null;
  }
  const strike = parseFloat(contract.strike_price);
  console.log(`[${slotId}] [decision] SPY ${price} - ${STRIKE_OFFSET} = target ${target} -> ${contract.symbol} (strike ${strike})`);

  if (avoidStrikes.includes(strike)) {
    logEvent({
      event: "skipped",
      slot: slotId,
      reason: "strike_collision",
      detail: `target strike ${strike} is already held by another slot today — the broker can't distinguish a second lot at the same strike, so skipping rather than merging positions`,
    });
    return null;
  }

  // Buying-power guard — added 2026-10-16 for live trading. Sandbox's
  // ~$1M paper buying power never made this a real constraint, but a real
  // account's buying power is finite, and this one (Individual Margin) has
  // other activity sharing it (see CLAUDE.md's live-account notes). Checks
  // against the worst case the escalating-discount retry could pay (up to
  // 50% over the current ask), not just today's starting ask, so this
  // can't pass the check and then still fail to afford its own retries.
  const precheckQuote = await quote(client, contract.symbol);
  if (precheckQuote) {
    const worstCaseCost = round2(precheckQuote.ask * 1.5 * CONTRACTS * 100);
    const balance = await getAccountBalance(client, accountId).catch((err) => {
      console.warn("[guard] balance lookup failed, cannot verify buying power:", err);
      return null;
    });
    const buyingPower = balance ? extractOptionBuyingPower(balance) : null;
    if (buyingPower !== null && buyingPower < worstCaseCost) {
      logEvent({
        event: "skipped",
        slot: slotId,
        reason: "insufficient_buying_power",
        detail: `need up to $${worstCaseCost} (${CONTRACTS}x ${contract.symbol}, worst case 50% over ask $${precheckQuote.ask}), have $${buyingPower} option buying power`,
      });
      return null;
    }
    console.log(`[${slotId}] [guard] buying power ${buyingPower ?? "unknown"} >= worst-case cost ${worstCaseCost}, proceeding`);
  }

  // Buy at an escalating premium over the ask if earlier attempts don't
  // fill — see escalatingDiscount()'s comment for why (2026-10-02 fix).
  // Each attempt gets 10s to fill (down from 60s on 2026-09-30: every
  // confirmed fill across 5 live trading days settled in under 3s, so a
  // long wait was only ever wasted time, never a real chance at a fill —
  // the 2026-10-02 incident showed waiting longer doesn't help, repricing
  // does). 5 attempts x (10s + ~20s cancel-confirm) is ~2.5 minutes
  // worst case, trivial against the ~30 minute entry budget.
  for (let attempt = 1; attempt <= 5; attempt++) {
    const q = await quote(client, contract.symbol);
    if (!q) {
      logEvent({ event: "skipped", slot: slotId, reason: "no_quote", detail: `no usable bid/ask for ${contract.symbol}` });
      return null;
    }
    const limitPrice = round2(q.ask * (1 + escalatingDiscount(attempt)));
    console.log(`[${slotId}] [quote] ${contract.symbol} bid ${q.bid} ask ${q.ask} last ${q.lastPrice} delay_minutes ${q.delayMinutes}`);
    const res = await placeOptionOrder(client, accountId, {
      underlyingSymbol: SYMBOL,
      optionSymbol: contract.symbol,
      side: "BUY",
      quantity: CONTRACTS,
      optionType: "CALL",
      strikePrice: strike,
      expirationDate: today,
      limitPrice,
      positionIntent: "BUY_TO_OPEN",
    });
    const clientOrderId = (res.client_order_id as string) ?? "";
    const s = await settleOrder(client, accountId, clientOrderId, 10_000);
    console.log(`[${slotId}] [order] BUY_TO_OPEN attempt ${attempt} @ ${limitPrice} (ask ${q.ask} +${(escalatingDiscount(attempt) * 100).toFixed(0)}%): ${s.status}, filled ${s.filledQuantity}`);
    const qAfter = await quote(client, contract.symbol);
    if (qAfter) console.log(`[${slotId}] [quote] ${contract.symbol} AFTER settle: bid ${qAfter.bid} ask ${qAfter.ask} last ${qAfter.lastPrice} (was ask ${q.ask} at order time)`);

    // Broker positions decide what we actually hold (partial fills, or an
    // UNKNOWN settle, both land here correctly).
    const held = await findHeldCall(client, accountId, strike);
    if (held) {
      const entryPrice = held.costPrice || s.filledPrice || q.ask;
      held.costPrice = entryPrice;
      logEvent({
        event: "entry_filled",
        slot: slotId,
        optionSymbol: held.optionSymbol,
        strike: held.strike,
        expiration: today,
        contracts: held.contracts,
        entryPrice,
        totalCost: round2(entryPrice * held.contracts * 100),
        underlyingPrice: price,
        targetStrike: target,
        clientOrderId,
      });
      return held;
    }
    if (s.status === "UNKNOWN") break; // don't stack a second order on an unsettled one
  }
  logEvent({ event: "skipped", slot: slotId, reason: "order_not_filled", detail: `BUY_TO_OPEN ${contract.symbol} never filled` });
  return null;
}

// ---------------------------------------------------------------------------
// Exit
// ---------------------------------------------------------------------------

/** Sells the held call with LIMIT orders, repricing down from the bid by
 * escalatingDiscount() each unfilled attempt, until flat or `giveUpAtMin`
 * (NY minutes). Returns true once the broker shows no position. */
async function exitPosition(
  client: WebullClient,
  accountId: string,
  held: HeldCall,
  slotId: string,
  today: string,
  reason: "stop_loss" | "profit_lock" | "eod",
  giveUpAtMin: number,
  range: MidRange
): Promise<boolean> {
  let proceeds = 0;
  let sold = 0;
  for (let attempt = 1; nyMinutesOf(new Date()) < giveUpAtMin; attempt++) {
    // CONFIRMED LIVE 2026-09-28: an uncaught transient error anywhere in
    // this loop body (that day: a 429 from settleOrder's poll) used to kill
    // the whole process mid-retry, skipping past giveUpAtMin entirely and
    // leaving the position open with zero further attempts to close it —
    // the exit_failed/auto-exercise-warning fallback below never got a
    // chance to run. Wrapping the whole body means any transient error just
    // costs one retry (bounded by the loop's own giveUpAtMin deadline
    // either way), never gets misread as "no position, done" (that
    // conclusion only ever comes from a successful findHeldCall call
    // actually returning null, never from a failure), and — if genuinely
    // still unable to close by the deadline — always reaches the graceful
    // "still holding, log exit_failed, warn about exercise risk" path
    // below instead of crashing past it.
    try {
      const current = await findHeldCall(client, accountId, held.strike);
      if (!current) break;
      const q = await quote(client, current.optionSymbol);
      if (!q) {
        console.warn(`[${slotId}] [exit] no quote for ${current.optionSymbol}, retrying`);
        await sleep(5000);
        continue;
      }
      // FIX for the 2026-10-02 incident: a flat $0.05 step with a 30s wait
      // took 7 attempts / 3.5 minutes to cross the real fillable price,
      // which was ~42% below the live bid — the option lost most of its
      // remaining value during that chase, turning an on-target ~51%-loss
      // stop into an actual 75%-loss exit. Percentage-based escalation
      // (see escalatingDiscount()) plus a short 10s settle wait (down from
      // 30s — every confirmed fill across 5 trading days settled in under
      // 3s, so the extra wait was never buying a real chance at a fill)
      // means far more attempts fit in the same giveUpAtMin budget, each
      // one meaningfully more aggressive than the last.
      const limit = Math.max(0.01, round2(q.bid * (1 - escalatingDiscount(attempt))));
      console.log(`[${slotId}] [quote] ${current.optionSymbol} bid ${q.bid} ask ${q.ask} last ${q.lastPrice} delay_minutes ${q.delayMinutes}`);
      const res = await placeOptionOrder(client, accountId, {
        underlyingSymbol: SYMBOL,
        optionSymbol: current.optionSymbol,
        side: "SELL",
        quantity: current.contracts,
        optionType: "CALL",
        strikePrice: current.strike,
        expirationDate: current.expiration,
        limitPrice: limit,
        positionIntent: "SELL_TO_CLOSE",
      });
      const s = await settleOrder(client, accountId, (res.client_order_id as string) ?? "", 10_000);
      console.log(`[${slotId}] [exit] SELL_TO_CLOSE attempt ${attempt} @ ${limit} (bid ${q.bid} -${(escalatingDiscount(attempt) * 100).toFixed(0)}%) (${reason}): ${s.status}, filled ${s.filledQuantity}`);
      const qAfter = await quote(client, current.optionSymbol);
      if (qAfter) console.log(`[${slotId}] [quote] ${current.optionSymbol} AFTER settle: bid ${qAfter.bid} ask ${qAfter.ask} last ${qAfter.lastPrice} (was bid ${q.bid} at order time)`);
      if (s.filledQuantity > 0) {
        proceeds += (s.filledPrice ?? limit) * s.filledQuantity;
        sold += s.filledQuantity;
      }
      if (s.status === "UNKNOWN") await sleep(10_000); // let it settle before re-checking positions
    } catch (err) {
      console.warn(`[${slotId}] [exit] attempt ${attempt} hit a transient error, will retry:`, err);
      await sleep(5000);
    }
  }

  // CONFIRMED LIVE 2026-10-19 (the live account's very first stop-loss):
  // this final confirmation check used to run unconditionally and
  // unguarded — right after a real, broker-confirmed FILLED sell, it hit
  // a 429 and crashed the whole process uncaught (this line was OUTSIDE
  // the loop's own 2026-09-28 try/catch fix, a second instance of the
  // same class of bug). The exit itself had genuinely already succeeded
  // (verified after the fact directly against the broker's order record:
  // filled_price 1.04, a clean ~50% stop); only the logging/confirmation
  // step crashed, so no position was ever actually left unprotected — but
  // nothing in spy-trades.jsonl/live-trades.jsonl recorded that until a
  // human asked "how did we do" and it was reconstructed by hand. Fixed
  // two ways: (1) skip this re-check entirely when the loop itself already
  // got a broker-confirmed fill covering the whole position — that fill
  // IS the confirmation, a second positions/list call right after it was
  // always redundant, not just unsafe; (2) when a check is still needed
  // (the loop never confirmed a fill), it's now wrapped so a transient
  // failure logs an honest "unknown, verify manually" instead of crashing
  // or silently assuming either outcome.
  if (sold < held.contracts) {
    const stillHeld = await findHeldCall(client, accountId, held.strike).catch((err) => {
      console.warn(`[${slotId}] [exit] final position check failed, state is genuinely unknown:`, err);
      return "unknown" as const;
    });
    if (stillHeld === "unknown" || stillHeld) {
      logEvent({
        event: "exit_failed",
        slot: slotId,
        optionSymbol: held.optionSymbol,
        reason,
        detail:
          stillHeld === "unknown"
            ? `could not confirm final position state after retrying until ${hhmm(giveUpAtMin)} ET (the check itself failed) — VERIFY MANUALLY; an ITM 0DTE call left at expiry is auto-exercised into 100 SPY shares per contract`
            : `still holding after retrying until ${hhmm(giveUpAtMin)} ET — CLOSE MANUALLY; an ITM 0DTE call left at expiry is auto-exercised into 100 SPY shares per contract`,
      });
      return false;
    }
  }

  const exitPrice = sold > 0 ? round2(proceeds / sold) : 0;
  const realizedPnl = round2((exitPrice - held.costPrice) * held.contracts * 100);
  logEvent({
    event: "exit_filled",
    slot: slotId,
    optionSymbol: held.optionSymbol,
    reason,
    contracts: held.contracts,
    entryPrice: held.costPrice,
    exitPrice,
    realizedPnl,
    pctReturn: round2(((exitPrice - held.costPrice) / held.costPrice) * 100),
    ...range,
  });
  await updateSlotState(today, slotId, { exitPrice, exitReason: reason, realizedPnl });
  return true;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** Observed mid-price extremes while holding — logged on exit, never used
 * for any trading decision. */
interface MidRange {
  lowMid?: number;
  highMid?: number;
  rangeSince: string;
}

async function monitor(client: WebullClient, accountId: string, held: HeldCall, slotId: string, today: string): Promise<boolean> {
  const closeMin = marketCloseMinutes();
  const exitMin = closeMin - EXIT_BEFORE_CLOSE_MIN;
  const stopPrice = round2(held.costPrice * (1 - STOP_LOSS_PCT));
  const armPrice = round2(held.costPrice * (1 + PROFIT_LOCK_ARM_PCT));
  console.log(
    `[${slotId}] [monitor] ${held.optionSymbol} x${held.contracts} entry ${held.costPrice}, stop at mid <= ${stopPrice}, EOD exit ${hhmm(exitMin)} ET, profit-lock arms at mid >= ${armPrice} (${(PROFIT_LOCK_TRAIL_PCT * 100).toFixed(0)}% trail off peak once armed)`
  );

  let lastLog = 0;
  let lastReconcile = Date.now();
  let peakMid = held.costPrice; // highest mid seen since entry; only ever rises
  let armed = false;
  const range: MidRange = { rangeSince: new Date().toISOString() };
  for (;;) {
    if (nyMinutesOf(new Date()) >= exitMin) {
      return exitPosition(client, accountId, held, slotId, today, "eod", closeMin - 1, range);
    }
    const q = await quote(client, held.optionSymbol);
    if (q) {
      range.lowMid = Math.min(range.lowMid ?? q.mid, q.mid);
      range.highMid = Math.max(range.highMid ?? q.mid, q.mid);
    }
    if (q && q.mid <= stopPrice) {
      console.log(`[${slotId}] [monitor] STOP: mid ${q.mid} <= ${stopPrice}`);
      return exitPosition(client, accountId, held, slotId, today, "stop_loss", closeMin - 1, range);
    }
    if (q) {
      if (q.mid > peakMid) peakMid = q.mid;
      if (!armed && peakMid >= armPrice) {
        armed = true;
        console.log(`[${slotId}] [monitor] profit-lock ARMED: peak ${peakMid} >= ${armPrice}`);
      }
      if (armed) {
        const trailStop = round2(peakMid * (1 - PROFIT_LOCK_TRAIL_PCT));
        if (q.mid <= trailStop) {
          console.log(`[${slotId}] [monitor] PROFIT-LOCK: mid ${q.mid} <= ${trailStop} (${(PROFIT_LOCK_TRAIL_PCT * 100).toFixed(0)}% off peak ${peakMid})`);
          return exitPosition(client, accountId, held, slotId, today, "profit_lock", closeMin - 1, range);
        }
      }
    }
    if (Date.now() - lastLog >= 60_000) {
      const pnl = q ? round2((q.mid - held.costPrice) * held.contracts * 100) : null;
      console.log(`[${slotId}] [monitor] bid ${q?.bid ?? "-"} ask ${q?.ask ?? "-"} mid ${q?.mid ?? "-"} | unrealized ${pnl ?? "?"} | peak ${peakMid}${armed ? " (armed)" : ""}`);
      lastLog = Date.now();
    }
    // Every 5 minutes, confirm with the broker that we still hold it (it
    // could be closed by hand in the app).
    if (Date.now() - lastReconcile >= 300_000) {
      lastReconcile = Date.now();
      if (!(await findHeldCall(client, accountId, held.strike))) {
        logEvent({ event: "position_gone", slot: slotId, optionSymbol: held.optionSymbol, detail: "broker no longer shows the position (closed outside this agent?)" });
        return true;
      }
    }
    await sleep(POLL_MS);
  }
}

/** One slot's full lifecycle: resume-or-wait-for-entry, entry, monitor/exit.
 * Runs concurrently with any other active slot in the same process (see
 * `runSession()`'s `Promise.all`) — see the file header for the two
 * cross-slot safety rules this depends on. */
async function runSlotSession(client: WebullClient, accountId: string, slot: Slot, today: string): Promise<boolean> {
  // Resume first: a position we already hold for THIS slot (e.g. after a
  // crashed/re-run job) is always managed, whatever the clock says. BUT
  // only by checking today's own remembered strike for this slot (from a
  // previous successful entry_filled write) — never by scanning for "any
  // SPY call", per the 2026-10-20 finding in findHeldCall()'s own comment:
  // this account holds other SPY positions that are genuinely none of this
  // agent's business. If the state file itself is missing/stale (e.g. a
  // crash before it could ever be written), there is nothing safe to
  // resume — proceed to the normal entry flow instead of guessing at a
  // strike.
  const state = readDayState(today);
  const slotState = state.slots[slot.id];
  if (slotState?.entered) {
    if (slotState.optionSymbol && slotState.strike !== undefined) {
      const existing = await findHeldCall(client, accountId, slotState.strike);
      if (existing) {
        if (slotState.entryPrice) existing.costPrice = slotState.entryPrice;
        logEvent({ event: "resumed", slot: slot.id, optionSymbol: existing.optionSymbol, contracts: existing.contracts, entryPrice: existing.costPrice, detail: `found today's own ${slot.id} 0DTE call still open at startup` });
        return monitor(client, accountId, existing, slot.id, today);
      }
      // State says we entered but the broker no longer shows that exact
      // strike — already closed (by this agent earlier, or by hand).
      // Nothing to resume; fall through to "already_entered_today" below.
    }
    logEvent({ event: "skipped", slot: slot.id, reason: "already_entered_today", detail: `already traded ${slotState.optionSymbol} today (${slot.id})` });
    return true;
  }

  for (;;) {
    const min = nyMinutesOf(new Date());
    if (min >= slot.entryMin) break;
    console.log(`[${slot.id}] [session] waiting for ${hhmm(slot.entryMin)} ET entry (now ${hhmm(min)})`);
    await sleep(Math.min(60_000, (slot.entryMin - min) * 60_000));
  }
  if (nyMinutesOf(new Date()) >= slot.entryDeadlineMin) {
    logEvent({ event: "skipped", slot: slot.id, reason: "past_entry_window", detail: `${slot.id} session reached entry at ${hhmm(nyMinutesOf(new Date()))} ET, after the ${hhmm(slot.entryDeadlineMin)} cutoff` });
    return true;
  }

  // Daily risk limit (2026-11-09, user's call): if other slots that
  // already closed today are, combined, down more than this, don't risk a
  // second loss on top of it. Only ever matters for a slot entering later
  // than another — the very first slot of the day always sees $0 realized
  // so far and this is a no-op for it.
  const freshState = readDayState(today);
  const realizedToday = Object.values(freshState.slots).reduce((sum, s) => sum + (s.realizedPnl ?? 0), 0);
  if (realizedToday <= -DAILY_RISK_LIMIT) {
    logEvent({
      event: "skipped",
      slot: slot.id,
      reason: "daily_risk_limit",
      detail: `today's realized P&L across already-closed slots is $${round2(realizedToday)} (<= -$${DAILY_RISK_LIMIT} limit) — skipping ${slot.id} entry`,
    });
    return true;
  }

  // Strike-collision guard (2026-11-09): don't enter a strike another
  // still-open slot already holds — see enter()'s doc comment and
  // findHeldCall()'s 2026-11-09 note for why.
  const avoidStrikes = Object.entries(freshState.slots)
    .filter(([id, s]) => id !== slot.id && s.entered && s.strike !== undefined && s.exitPrice === undefined)
    .map(([, s]) => s.strike as number);

  const held = await enter(client, accountId, slot.id, avoidStrikes);
  if (!held) return true;
  await updateSlotState(today, slot.id, { entered: true, optionSymbol: held.optionSymbol, strike: held.strike, contracts: held.contracts, entryPrice: held.costPrice });
  return monitor(client, accountId, held, slot.id, today);
}

export async function runSession(client: WebullClient, accountId: string): Promise<boolean> {
  const now = new Date();
  const today = todayNyDate(now);
  if (isMarketHoliday(now)) {
    console.log(`[session] ${today} is a weekend/holiday — nothing to do`);
    return true;
  }
  if (process.env.GITHUB_ACTIONS === "true" && nyMinutesOf(now) < EARLIEST_ACTIONS_START_MIN) {
    throw new Error(
      `Started at ${hhmm(nyMinutesOf(now))} ET, before ${hhmm(EARLIEST_ACTIONS_START_MIN)} — the session wouldn't reach the EOD exit inside the 6h runner cap. Fix the dispatch time.`
    );
  }

  const slots = activeSlots();
  const results = await Promise.all(slots.map((slot) => runSlotSession(client, accountId, slot, today)));
  return results.every(Boolean);
}

async function main() {
  const baseUrl = process.env.WEBULL_BASE_URL ?? "https://api.sandbox.webull.com";
  const accountId = process.env.WEBULL_SANDBOX_ACCOUNT_ID;
  if (!accountId) throw new Error("WEBULL_SANDBOX_ACCOUNT_ID must be set — refusing to guess an account.");
  const client = new WebullClient({
    appKey: process.env.WEBULL_APP_KEY!,
    appSecret: process.env.WEBULL_APP_SECRET!,
    baseUrl,
    host: new URL(baseUrl).host,
  });
  const ok = await runSession(client, accountId);
  if (!ok) process.exit(1); // red run in the Actions UI = position may still be open
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[fatal]", err);
    process.exit(1);
  });
}
