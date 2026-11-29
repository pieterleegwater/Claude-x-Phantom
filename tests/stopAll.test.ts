// STOP ALL, live-validation clamps and the data-reliability gate.
import { describe, it, expect } from "vitest";
import { HyperliquidBroker } from "@/lib/engine/hlBroker";
import type { Broker, FlattenResult } from "@/lib/engine/broker";
import { PaperBroker } from "@/lib/engine/broker";
import { runCycle } from "@/lib/engine/engine";
import type { AssetInfo, MarketFeed } from "@/lib/engine/market";
import { sizePosition } from "@/lib/engine/riskGovernor";
import { DEFAULT_ENGINE_CONFIG, effectiveConfig, newEngineState, type EngineState } from "@/lib/engine/types";
import { FakeHl } from "./fakeHl";

const USER = "0x1111111111111111111111111111111111111111" as const;
const now = 1_800_000_000_000;
const asset = (coin: string, idx: number, px: number, szDecimals: number): AssetInfo => ({ coin, assetIndex: idx, szDecimals, maxLeverage: 40, markPx: px, midPx: px, funding: 0, openInterest: 1, dayNtlVlm: 1, prevDayPx: px });
const ALL = (fx: FakeHl) => ({ BTC: asset("BTC", 0, fx.mids.BTC, 5), ETH: asset("ETH", 1, fx.mids.ETH, 4), SOL: asset("SOL", 2, fx.mids.SOL, 2) });
const liveState = (): EngineState => ({ ...newEngineState({ ...DEFAULT_ENGINE_CONFIG, mode: "live", coins: ["BTC"] }), killSwitch: true });
const feedOf = (fx: FakeHl): MarketFeed => ({ assets: async () => ALL(fx), candles: async () => [], book: async () => null });
const brokerOf = (fx: FakeHl) => new HyperliquidBroker(USER, null, { clients: { info: fx.info, ex: fx.ex }, verifyDelayMs: 0 });

describe("STOP ALL via the engine (live broker, scripted exchange)", () => {
  it("confirmed only when the exchange shows 0 positions and 0 orders; also closes unknown positions in other coins", async () => {
    const fx = new FakeHl();
    fx.pos.BTC = { szi: 0.0002, entryPx: 60_000 };
    fx.pos.SOL = { szi: -0.1, entryPx: 150 }; // unknown to the engine, coin not configured
    fx.orders.push({ oid: 77, coin: "ETH", isBuy: true, px: 2_000, sz: 0.01, reduceOnly: false, trigger: null, tif: "Gtc" });
    const s = await runCycle(liveState(), { feed: feedOf(fx), broker: brokerOf(fx), now });
    expect(Object.keys(fx.pos)).toHaveLength(0);
    expect(fx.orders).toHaveLength(0);
    expect(s.stopAll?.confirmedAt).toBe(now);
    expect(s.killSwitch).toBe(true); // stays on until the user clears it
    expect(s.config.autoTrading).toBe(false);
  });
  it("partial close → NOT confirmed, remaining size reported, kill switch stays active", async () => {
    const fx = new FakeHl();
    fx.pos.BTC = { szi: 0.001, entryPx: 60_000 };
    fx.closeFillRatio = 0.5;
    const s = await runCycle(liveState(), { feed: feedOf(fx), broker: brokerOf(fx), now });
    expect(s.stopAll?.confirmedAt).toBeNull();
    expect(s.stopAll?.remaining.positions[0]).toMatchObject({ coin: "BTC" });
    expect(s.stopAll?.remaining.positions[0].size).toBeCloseTo(0.0005);
    expect(s.killSwitch).toBe(true);
    // next cycle finishes the job
    fx.closeFillRatio = 1;
    const s2 = await runCycle(s, { feed: feedOf(fx), broker: brokerOf(fx), now: now + 60_000 });
    expect(s2.stopAll?.confirmedAt).toBe(now + 60_000);
    expect(s2.stopAll?.attempts).toBe(2);
  });
  it("failed close (exchange rejects) → NOT confirmed, position listed as still open", async () => {
    const fx = new FakeHl();
    fx.pos.ETH = { szi: 0.01, entryPx: 3_000 };
    fx.failNext("close", "reject", 10);
    const s = await runCycle(liveState(), { feed: feedOf(fx), broker: brokerOf(fx), now });
    expect(s.stopAll?.confirmedAt).toBeNull();
    expect(s.stopAll?.remaining.positions.map((p) => p.coin)).toEqual(["ETH"]);
  });
  it("exchange timeout during STOP ALL → state UNKNOWN, never reported as success, retried next cycle", async () => {
    const fx = new FakeHl();
    fx.pos.BTC = { szi: 0.0002, entryPx: 60_000 };
    fx.infoDown = 2; // read + its retry fail
    const s = await runCycle(liveState(), { feed: feedOf(fx), broker: brokerOf(fx), now });
    expect(s.stopAll?.confirmedAt).toBeNull();
    expect(s.stopAll?.note).toMatch(/UNKNOWN/);
    expect(s.lastTick?.ok).toBe(false);
    const s2 = await runCycle(s, { feed: feedOf(fx), broker: brokerOf(fx), now: now + 60_000 });
    expect(s2.stopAll?.confirmedAt).toBe(now + 60_000);
  });
  it("close order times out after being accepted → verified flat from the exchange, then confirmed", async () => {
    const fx = new FakeHl();
    fx.pos.BTC = { szi: 0.0002, entryPx: 60_000 };
    fx.failNext("close", "timeout_after_accept");
    const s = await runCycle(liveState(), { feed: feedOf(fx), broker: brokerOf(fx), now });
    expect(fx.pos.BTC).toBeUndefined();
    expect(s.stopAll?.confirmedAt).toBe(now);
  });
  it("a broker that throws keeps the emergency stop active", async () => {
    const bad: Broker = { ...new PaperBroker(4.5, 3), mode: "live", flattenAll: async (): Promise<FlattenResult> => { throw new Error("network down"); } } as unknown as Broker;
    const s = await runCycle(liveState(), { feed: feedOf(new FakeHl()), broker: bad, now });
    expect(s.killSwitch).toBe(true);
    expect(s.stopAll?.confirmedAt).toBeNull();
  });
});

describe("live validation clamps", () => {
  it("live + validation mode → 1x, 1 position, ≤0.5%/trade, ≤1%/day", () => {
    const e = effectiveConfig({ ...DEFAULT_ENGINE_CONFIG, maxLeverageLive: 5, maxOpenPositions: 3, riskPerTradePct: 1, maxDailyLossPct: 3 }, "live");
    expect(e).toMatchObject({ maxLeverageLive: 1, maxOpenPositions: 1, riskPerTradePct: 0.5, maxDailyLossPct: 1 });
    expect(effectiveConfig(DEFAULT_ENGINE_CONFIG, "paper")).toBe(DEFAULT_ENGINE_CONFIG);
  });
  it("$15 account at 1x: trades only when a $10+ order fits within 0.5% risk and real free margin", () => {
    const cfg = effectiveConfig(DEFAULT_ENGINE_CONFIG, "live");
    const run = (stopPct: number, freeMargin = 15) => sizePosition({ equity: 15, config: cfg, mode: "live", lossStreak: 0, asset: { szDecimals: 5, maxLeverage: 40 }, side: "long", entry: 60_000, stop: 60_000 * (1 - stopPct / 100), openRiskUsd: 0, account: { freeMargin, marginUsed: 0 }, remainingDailyRiskUsd: 0.15 });
    const ok = run(0.3);
    expect(ok.ok).toBe(true);
    expect(ok.leverage).toBe(1);
    expect(ok.riskUsd).toBeLessThanOrEqual(0.075 + 1e-9);
    expect(ok.margin).toBeLessThanOrEqual(15 * 0.9);
    expect(run(1).ok).toBe(false); // 1% stop: $10 minimum would risk more than $0.075 → skipped
    expect(run(0.3, 9).ok).toBe(false); // not enough free margin for a $10 order at 1x → never forced
  });
});

describe("account reliability (Hyperliquid)", () => {
  it("unified/portfolio-margin account mode → unreliable (not validated) → no trading", async () => {
    const fx = new FakeHl(); fx.abstraction = "unifiedAccount";
    const a = await brokerOf(fx).account();
    expect(a.reliable).toBe(false);
    expect(a.issues?.join(" ")).toMatch(/unifiedAccount/);
  });
  it("USDC sitting in spot instead of perps is detected", async () => {
    const fx = new FakeHl(); fx.accountValue = 0; fx.withdrawable = 0; fx.spotUsdc = 15;
    const a = await brokerOf(fx).account();
    expect(a.reliable).toBe(false);
    expect(a.issues?.join(" ")).toMatch(/SPOT balance/);
  });
  it("default mode with consistent numbers → reliable", async () => {
    const fx = new FakeHl(); fx.accountValue = 15; fx.withdrawable = 15;
    const a = await brokerOf(fx).account();
    expect(a).toMatchObject({ reliable: true, equity: 15, freeMargin: 15, address: USER });
  });
});

describe("data reliability gate in the engine", () => {
  it("unreliable account data blocks new trades (auto trading ON)", async () => {
    const fx = new FakeHl(); fx.abstraction = "portfolioMargin"; fx.accountValue = 15; fx.withdrawable = 15;
    const s0: EngineState = { ...newEngineState({ ...DEFAULT_ENGINE_CONFIG, mode: "live", coins: ["BTC"], autoTrading: true }) };
    const s = await runCycle(s0, { feed: feedOf(fx), broker: brokerOf(fx), now, validationBudgetMs: 0 });
    expect(s.lastTick?.notes.join(" ")).toMatch(/data not reliable/);
    expect(s.account?.reliable).toBe(false);
    expect(s.positions).toHaveLength(0);
  });
});
