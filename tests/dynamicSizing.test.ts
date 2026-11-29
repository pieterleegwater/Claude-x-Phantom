// Dynamic sizing on the real account balance: risk scales with the account, margin never exceeds
// what is actually free, open positions / fees / funding / daily losses are accounted for.
import { describe, it, expect } from "vitest";
import { accountBasis, sizePosition, type SizingInput } from "@/lib/engine/riskGovernor";
import { HyperliquidBroker } from "@/lib/engine/hlBroker";
import { DEFAULT_ENGINE_CONFIG } from "@/lib/engine/types";
import { FakeHl } from "./fakeHl";

const BTC = { szDecimals: 5, maxLeverage: 40 };
const base = (over: Partial<SizingInput> = {}) => sizePosition({
  equity: 1000, config: DEFAULT_ENGINE_CONFIG, mode: "live", lossStreak: 0, asset: BTC, side: "long",
  entry: 60_000, stop: 59_400, openRiskUsd: 0, account: { freeMargin: 1000, marginUsed: 0 }, remainingDailyRiskUsd: 15, fundingRateHourly: 0.0000125, ...over,
});

describe("dynamic sizing on the available balance", () => {
  it("risk scales with the account balance (no fixed $10 cap)", () => {
    const rows = [100, 1_000, 10_000].map((eq) => base({ equity: eq, account: { freeMargin: eq, marginUsed: 0 }, remainingDailyRiskUsd: eq * 0.015 }));
    for (const [k, r] of rows.entries()) {
      const eq = [100, 1_000, 10_000][k];
      expect(r.ok).toBe(true);
      expect(r.riskUsd).toBeLessThanOrEqual(eq * 0.005 + 1e-9);
      expect(r.riskUsd).toBeGreaterThan(eq * 0.005 * 0.9);
    }
    expect(rows[2].qty / rows[1].qty).toBeCloseTo(10, 0);
  });
  it("never uses more margin than is actually free (fees + funding reserved)", () => {
    const r = base({ equity: 1000, account: { freeMargin: 40, marginUsed: 0 } });
    if (r.ok) expect(r.margin + r.feesUsd).toBeLessThanOrEqual(40 * 0.9);
    else expect(r.reasons.join(" ")).toMatch(/margin|cap/i);
  });
  it("counts margin already used by open positions against the usage cap", () => {
    const r = base({ account: { freeMargin: 520, marginUsed: 499 } }); // 50% cap of $1000 = $500
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/margin|cap/i);
  });
  it("does not size on unrealized gains", () => {
    const b = accountBasis(1_100, 100, 1_000, 1.5);
    expect(b.sizingEquity).toBe(1_000);
    expect(accountBasis(950, -50, 1_000, 1.5).sizingEquity).toBe(950); // losses DO reduce size
  });
  it("daily room shrinks with today's losses and blocks risk beyond it", () => {
    expect(accountBasis(1_000, 0, 1_000, 1.5).remainingDailyRiskUsd).toBeCloseTo(15);
    expect(accountBasis(990, 0, 1_000, 1.5).remainingDailyRiskUsd).toBeCloseTo(5);
    expect(accountBasis(1_020, 0, 1_000, 1.5).remainingDailyRiskUsd).toBeCloseTo(15); // gains never enlarge the daily limit
    const r = base({ equity: 990, openRiskUsd: 2, remainingDailyRiskUsd: 5 });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/loss still allowed today/);
  });
  it("after losses the position gets smaller, never larger (no martingale)", () => {
    const a = base({ equity: 1000 });
    const b = base({ equity: 900, account: { freeMargin: 900, marginUsed: 0 } });
    const c = base({ equity: 900, account: { freeMargin: 900, marginUsed: 0 }, lossStreak: 3 });
    expect(b.qty).toBeLessThan(a.qty);
    expect(c.qty).toBeLessThan(b.qty);
  });
  it("prints worked examples", () => {
    const show = (label: string, x: Partial<SizingInput>) => {
      const r = base(x);
      console.log(`${label}: ${r.ok ? `qty ${r.qty} BTC, notional $${r.notional.toFixed(2)}, ${r.leverage}x, margin $${r.margin.toFixed(2)}, risk $${r.riskUsd.toFixed(2)} (${r.riskPct.toFixed(2)}%)` : `SKIP — ${r.reasons.join(" ")}`}`);
    };
    show("$100 account, 1% stop", { equity: 100, account: { freeMargin: 100, marginUsed: 0 }, remainingDailyRiskUsd: 1.5 });
    show("$1,000 account, 1% stop", {});
    show("$1,000, 1% stop, one position open ($217 margin)", { account: { freeMargin: 783, marginUsed: 217 }, openRiskUsd: 5 });
    show("$1,000, down $8 today", { equity: 992, remainingDailyRiskUsd: 7 });
    show("$10,000 account, 1% stop", { equity: 10_000, account: { freeMargin: 10_000, marginUsed: 0 }, remainingDailyRiskUsd: 150 });
  });
});

describe("Hyperliquid account read", () => {
  it("reads equity, free margin, margin used and unrealized PnL from clearinghouseState", async () => {
    const fx = new FakeHl();
    fx.accountValue = 1234; fx.withdrawable = 900;
    fx.pos.BTC = { szi: 0.01, entryPx: 59_000 }; fx.leverage[0] = 5;
    const b = new HyperliquidBroker("0x1111111111111111111111111111111111111111", null, { clients: { info: fx.info, ex: fx.ex }, verifyDelayMs: 0 });
    const a = await b.account();
    expect(a).toMatchObject({ source: "hyperliquid", equity: 1234, freeMargin: 900 });
    expect(a.marginUsed).toBeCloseTo(118);
    expect(a.unrealized).toBeCloseTo(10);
  });
});
