/* Run EdgePilot Autopilot locally: dashboard + engine (every minute) in one command.
 *
 *   npm run live            (reads .env.local)
 *   npm run live -- --paper (paper only, never live)
 *   npm run live -- --no-ui (engine only, no dashboard)
 *
 * Live trading starts ONLY when: LIVE_TRADING_ENABLED=true + HL_ACCOUNT_ADDRESS + HL_AGENT_PRIVATE_KEY
 * are set, every read-only preflight check against Hyperliquid passes, and you type the
 * confirmation phrase in this terminal. Ctrl+C stops the engine; open positions keep their
 * stop-loss orders on Hyperliquid.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { HyperliquidBroker, type HlExchange } from "../src/lib/engine/hlBroker";
import { liveEnv, tick } from "../src/lib/engine/runtime";
import { loadState, updateState } from "../src/lib/engine/store";
import { LIVE_CONFIRM_PHRASE, effectiveConfig, type EngineState } from "../src/lib/engine/types";

const args = new Set(process.argv.slice(2));
const paperOnly = args.has("--paper");
const noUi = args.has("--no-ui");
const t = () => new Date().toLocaleTimeString();
const say = (m: string) => console.log(`[${t()}] ${m}`);
const die = (m: string): never => { console.error(`\n✖ ${m}\n`); process.exit(1); };

async function preflight(): Promise<string[]> {
  const env = liveEnv();
  const user = env.user!;
  const agent = privateKeyToAccount(env.key!).address;
  const api = env.testnet ? "https://api.hyperliquid-testnet.xyz" : "https://api.hyperliquid.xyz";
  const info = new InfoClient({ transport: new HttpTransport({ apiUrl: api, timeout: 10_000 }) });
  const noEx: HlExchange = { order: async () => die("preflight must not trade"), cancel: async () => die("preflight must not trade"), updateLeverage: async () => die("preflight must not trade") };
  const broker = new HyperliquidBroker(user, null, { clients: { info: info as never, ex: noEx } });
  const fails: string[] = [];
  const check = async (label: string, fn: () => Promise<string>) => {
    try { console.log(`  ✔ ${label}: ${await fn()}`); }
    catch (e) { const m = e instanceof Error ? e.message : String(e); fails.push(`${label}: ${m}`); console.log(`  ✖ ${label}: ${m}`); }
  };
  console.log(`\nPreflight (read-only, ${env.testnet ? "TESTNET" : "MAINNET"} — no orders):`);
  if (agent.toLowerCase() === user.toLowerCase()) die("HL_AGENT_PRIVATE_KEY is the key of your Phantom account itself. Use a separate Hyperliquid API wallet.");
  await check("Account (Phantom Ethereum address)", async () => {
    const r = await info.userRole({ user });
    if (r.role !== "user") throw new Error(r.role === "missing" ? "no Hyperliquid account for this address" : `role ${r.role}`);
    return user;
  });
  await check("API wallet authorized", async () => {
    const r = await info.userRole({ user: agent });
    if (!(r.role === "agent" && r.data.user.toLowerCase() === user.toLowerCase())) throw new Error(`${agent} is not an approved API wallet of this account`);
    const ex = (await info.extraAgents({ user })).find((a) => a.address.toLowerCase() === agent.toLowerCase());
    if (ex?.validUntil && ex.validUntil < Date.now()) throw new Error("API wallet expired — authorize a new one");
    return `${agent}${ex?.validUntil ? ` (valid until ${new Date(ex.validUntil).toLocaleDateString()})` : ""}`;
  });
  await check("Balance & account mode", async () => {
    const a = await broker.account();
    if (!a.reliable) throw new Error((a.issues ?? []).join(" "));
    if (a.freeMargin < 10.5) throw new Error(`free margin $${a.freeMargin.toFixed(2)} — Hyperliquid's minimum order is $10 at 1x`);
    return `account value $${a.equity.toFixed(2)}, free margin $${a.freeMargin.toFixed(2)}, mode ${a.abstraction ?? "default"}`;
  });
  await check("Open positions / orders", async () => {
    const v = await broker.venue();
    const oo = await info.frontendOpenOrders({ user });
    if (Object.keys(v.pos).length || oo.length) throw new Error(`${Object.keys(v.pos).join(", ") || "0"} position(s), ${oo.length} order(s) — close them in Phantom first (the engine starts from a flat account)`);
    return "none";
  });
  return fails;
}

async function armLive() {
  const s = (await loadState()).state;
  if (s.config.mode === "live" && s.liveArmed && s.config.autoTrading) return say("Live trading already armed and ON.");
  if (s.killSwitch) die("STOP ALL is active. Clear it in the dashboard (only possible once the exchange confirmed it) and restart.");
  if (s.positions.some((p) => p.mode === "paper")) die("There are open PAPER positions. Close them in the dashboard first (or reset the paper account).");
  const v = effectiveConfig({ ...s.config, mode: "live" }, "live");
  console.log(`\nLIVE trading with REAL funds on ${liveEnv().testnet ? "TESTNET" : "your Phantom Perps account"}.`);
  console.log(`Limits: ${v.maxLeverageLive}x leverage, ${v.maxOpenPositions} position, ${v.riskPerTradePct}% risk/trade, ${v.maxDailyLossPct}% max daily loss, verified stop-loss on every trade.`);
  console.log("This software has not yet placed orders on the real exchange in testing. Losses are possible.");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Type "${LIVE_CONFIRM_PHRASE}" to start live trading: `)).trim();
  rl.close();
  if (answer !== LIVE_CONFIRM_PHRASE) die("Not confirmed — nothing was changed.");
  await updateState((x: EngineState) => ({
    ...x,
    config: { ...x.config, mode: "live", autoTrading: true },
    liveArmed: true,
    day: { key: "", startEquity: 0 }, week: { key: "", startEquity: 0, peak: 0 }, lossStreak: 0, tradesToday: 0, halted: null,
    alerts: [{ id: randomBytes(4).toString("hex"), at: Date.now(), level: "warn", msg: "LIVE trading armed from the local runner (typed confirmation)." }, ...x.alerts],
  }));
  say("LIVE trading armed. Automatic trading ON.");
}

function summary(s?: EngineState, why?: string) {
  if (!s) return say(`cycle skipped: ${why ?? "unknown"}`);
  const a = s.account;
  const pos = s.positions.filter((p) => p.mode === s.config.mode).map((p) => `${p.coin} ${p.side} ${p.qty} @ ${p.entry} (stop ${p.stop}${p.unprotected ? " NOT VERIFIED" : " ✓"})`);
  const best = s.opportunities.find((o) => o.decision === "TRADE") ?? s.opportunities[0];
  say(`${s.config.mode.toUpperCase()}${s.killSwitch ? " · STOP ALL" : ""} · auto ${s.config.autoTrading ? "ON" : "OFF"}${a ? ` · equity $${a.equity.toFixed(2)} · free $${a.freeMargin.toFixed(2)}` : ""} · ${pos.length ? pos.join("; ") : "no positions"}${best ? ` · ${best.coin} ${best.tf}: ${best.decision}${best.score ? ` ${best.score}` : ""}` : ""}${s.lastTick?.ok === false ? ` · ERROR ${s.lastTick.error}` : ""}`);
  const fresh = s.alerts.filter((x) => s.lastTick && x.at >= s.lastTick.at).slice(0, 5);
  for (const x of fresh) console.log(`    ${x.level === "critical" ? "‼" : x.level === "warn" ? "!" : "·"} ${x.msg}`);
}

async function main() {
  const env = liveEnv();
  if (!process.env.ENGINE_ADMIN_TOKEN || process.env.ENGINE_ADMIN_TOKEN.length < 16) {
    process.env.ENGINE_ADMIN_TOKEN = randomBytes(18).toString("hex");
    console.log(`No ENGINE_ADMIN_TOKEN in .env.local — temporary dashboard token for this session:\n  ${process.env.ENGINE_ADMIN_TOKEN}\n`);
  }
  const wantLive = !paperOnly && env.enabled;
  if (wantLive) {
    if (!env.configured) die("LIVE_TRADING_ENABLED=true but HL_ACCOUNT_ADDRESS / HL_AGENT_PRIVATE_KEY are missing or malformed in .env.local.");
    const fails = await preflight();
    if (fails.length) die(`Preflight failed — live trading NOT started:\n  - ${fails.join("\n  - ")}`);
    await armLive();
  } else {
    say(paperOnly ? "Paper mode only (--paper)." : "LIVE_TRADING_ENABLED is not true — running in PAPER mode.");
    const s = (await loadState()).state;
    if (s.config.mode === "live") await updateState((x) => (x.positions.some((p) => p.mode === "live") ? x : { ...x, config: { ...x.config, mode: "paper" }, liveArmed: false }));
  }

  let ui: ChildProcess | null = null;
  if (!noUi) {
    ui = spawn(process.platform === "win32" ? "npx.cmd" : "npx", ["next", "dev", "-p", process.env.PORT ?? "3000"], { stdio: ["ignore", "ignore", "inherit"], env: process.env });
    say(`Dashboard: http://localhost:${process.env.PORT ?? "3000"}/autopilot  (token: ENGINE_ADMIN_TOKEN)`);
  }
  const shutdown = () => {
    say("Engine stopped. Open positions keep their stop-loss orders on Hyperliquid. Use STOP ALL in the dashboard to close everything.");
    ui?.kill("SIGINT");
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  say("Engine running — one cycle per minute. Ctrl+C to stop.");
  for (;;) {
    try { const r = await tick({ budgetMs: 15_000 }); summary(r.state, r.why); }
    catch (e) { say(`cycle error: ${e instanceof Error ? e.message : e}`); }
    await new Promise((r) => setTimeout(r, 60_000 - (Date.now() % 60_000) + 1_000));
  }
}
main().catch((e) => die(e instanceof Error ? e.message : String(e)));
