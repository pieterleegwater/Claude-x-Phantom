/* READ-ONLY live integration check for your Phantom Perps (= Hyperliquid) account.
 *
 *   npm run live:check        (reads .env.live — gitignored)
 *
 * Places NO orders and signs NOTHING: every request to the Hyperliquid /exchange endpoint is
 * blocked before it leaves the process, and only https://api.hyperliquid.xyz/info is allowed.
 * The API-wallet private key is only used locally to derive its public address, which is then
 * checked against Hyperliquid's record of approved agents for your account.
 * Writes live-check-report.md (no secrets; addresses are public).
 */
import { writeFileSync } from "node:fs";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { HyperliquidBroker, type HlExchange } from "../src/lib/engine/hlBroker";
import { HyperliquidFeed } from "../src/lib/engine/market";
import { accountBasis, sizePosition } from "../src/lib/engine/riskGovernor";
import { DEFAULT_ENGINE_CONFIG, effectiveConfig } from "../src/lib/engine/types";

const MAINNET_API = "https://api.hyperliquid.xyz";
type Row = { test: string; result: "PASS" | "FAIL" | "WARN" | "INFO"; evidence: string };
const rows: Row[] = [];
const log = (r: Row) => { rows.push(r); console.log(`${r.result.padEnd(4)} ${r.test} — ${r.evidence}`); };
const stop = (msg: string): never => { console.error(`\nSTOPPED: ${msg}\n`); process.exit(2); };
const must = (c: unknown, m: string): void => { if (!c) throw new Error(m); };
async function step(test: string, fn: () => Promise<string | { result: Row["result"]; evidence: string }>) {
  try { const r = await fn(); log(typeof r === "string" ? { test, result: "PASS", evidence: r } : { test, ...r }); }
  catch (e) { log({ test, result: "FAIL", evidence: e instanceof Error ? e.message : String(e) }); }
}

// ---- hard guard: read-only, mainnet info endpoint only
const realFetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.host !== "api.hyperliquid.xyz") stop(`blocked request to ${url.host}`);
  if (url.pathname !== "/info") stop(`blocked request to ${url.pathname} — this check is read-only and never calls /exchange.`);
  requests++;
  return realFetch(input, init);
}) as typeof fetch;
const readOnlyEx: HlExchange = {
  order: async () => stop("an order was attempted during the read-only check"),
  cancel: async () => stop("a cancel was attempted during the read-only check"),
  updateLeverage: async () => stop("a leverage change was attempted during the read-only check"),
};

async function main() {
  const user = (process.env.HL_ACCOUNT_ADDRESS ?? "").trim() as `0x${string}`;
  const key = (process.env.HL_AGENT_PRIVATE_KEY ?? "").trim() as `0x${string}`;
  if (!/^0x[0-9a-fA-F]{40}$/.test(user)) stop("HL_ACCOUNT_ADDRESS missing/malformed. Use the Ethereum address of your Phantom account (Phantom → your account → Ethereum → copy address).");
  if (process.env.HL_TESTNET === "true") stop("HL_TESTNET=true — this is the MAINNET read-only check. Use npm run testnet:check for testnet.");
  let agentAddr: `0x${string}` | null = null;
  if (key) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) stop("HL_AGENT_PRIVATE_KEY malformed (0x + 64 hex).");
    agentAddr = privateKeyToAccount(key).address;
    if (agentAddr.toLowerCase() === user.toLowerCase()) stop("HL_AGENT_PRIVATE_KEY is the key of your Phantom account itself. NEVER use it — create a separate Hyperliquid API wallet.");
  }
  const info = new InfoClient({ transport: new HttpTransport({ apiUrl: MAINNET_API, timeout: 10_000 }) });
  const broker = new HyperliquidBroker(user, null, { clients: { info: info as never, ex: readOnlyEx } });
  const feed = new HyperliquidFeed(false, info);
  console.log(`Network : MAINNET (read-only, ${MAINNET_API}/info only)\nAccount : ${user}\nAPI wallet: ${agentAddr ?? "(no key given — authorization check skipped)"}\nLIVE_TRADING_ENABLED: ${process.env.LIVE_TRADING_ENABLED ?? "(not set)"}\n`);

  await step("Account exists on Hyperliquid (userRole)", async () => {
    const r = await info.userRole({ user });
    must(r.role === "user", r.role === "missing" ? "no Hyperliquid account for this address — is this the Ethereum address Phantom Perps uses?" : `address has role "${r.role}" (expected "user")`);
    return `role: user`;
  });
  await step("API wallet authorized for this account (userRole + extraAgents)", async () => {
    if (!agentAddr) return { result: "WARN", evidence: "no HL_AGENT_PRIVATE_KEY given — cannot verify authorization" };
    const r = await info.userRole({ user: agentAddr });
    must(r.role === "agent" && r.data.user.toLowerCase() === user.toLowerCase(), `API wallet ${agentAddr} is not an approved agent of ${user} (role: ${r.role}${r.role === "agent" ? `, master ${r.data.user}` : ""})`);
    const extra = await info.extraAgents({ user });
    const me = extra.find((a) => a.address.toLowerCase() === agentAddr!.toLowerCase());
    const until = me?.validUntil ? new Date(me.validUntil).toISOString() : "no expiry listed";
    if (me?.validUntil && me.validUntil < Date.now() + 3 * 86_400_000) return { result: "WARN", evidence: `authorized as "${me?.name ?? "?"}", but expires soon: ${until}` };
    return `authorized as "${me?.name ?? "(unnamed)"}", valid until ${until}. Agents can trade but cannot withdraw.`;
  });
  await step("Account mode (userAbstraction)", async () => {
    const m = await info.userAbstraction({ user });
    must(m === "default" || m === "disabled", `account mode "${m}": margin is shared with spot — the engine's balance reading for this mode is not validated, so live trading stays blocked`);
    return `mode: ${m}`;
  });
  await step("Balance, free margin, margin used (clearinghouseState + spot)", async () => {
    const a = await broker.account();
    const b = accountBasis(a.equity, a.unrealized, a.equity, effectiveConfig(DEFAULT_ENGINE_CONFIG, "live").maxDailyLossPct);
    const txt = `account value $${a.equity.toFixed(2)}, free margin $${a.freeMargin.toFixed(2)}, margin used $${a.marginUsed.toFixed(2)}, unrealized $${a.unrealized.toFixed(2)}, spot USDC $${(a.spotUsdc ?? 0).toFixed(2)}, sizing basis $${b.sizingEquity.toFixed(2)}`;
    must(a.reliable, `${txt} — ${a.issues?.join(" ")}`);
    return txt;
  });
  await step("Market prices + metadata BTC/ETH/SOL (metaAndAssetCtxs)", async () => {
    const as = await feed.assets(["BTC", "ETH", "SOL"]);
    must(as.BTC && as.ETH && as.SOL, "missing market");
    return ["BTC", "ETH", "SOL"].map((c) => `${c} ${as[c].midPx} (szDec ${as[c].szDecimals}, max ${as[c].maxLeverage}x, funding ${(as[c].funding * 100).toFixed(4)}%/h)`).join("; ");
  });
  await step("Open positions (clearinghouseState)", async () => {
    const v = await broker.venue();
    const list = Object.entries(v.pos).map(([c, p]) => `${c} ${p.szi} @ ${p.entryPx} (liq ${p.liq ?? "—"})`);
    return { result: list.length ? "WARN" : "PASS", evidence: list.length ? `${list.join("; ")} — close these before the first live run (the engine trades only from a flat account)` : "none" };
  });
  await step("Open orders (frontendOpenOrders)", async () => {
    const oo = await info.frontendOpenOrders({ user });
    return { result: oo.length ? "WARN" : "PASS", evidence: oo.length ? oo.map((o) => `${o.coin} ${o.side} ${o.sz} ${o.orderType}${o.isTrigger ? ` trig ${o.triggerPx}` : ` @ ${o.limitPx}`} (oid ${o.oid})`).join("; ") : "none" };
  });
  await step("Order status lookup (historicalOrders + orderStatus)", async () => {
    const h = await info.historicalOrders({ user });
    if (!h.length) return { result: "INFO", evidence: "no order history yet — orderStatus could not be exercised on a real order" };
    const last = h[0];
    const st = await info.orderStatus({ user, oid: last.order.oid });
    return `latest order oid ${last.order.oid} ${last.order.coin}: history "${last.status}", orderStatus "${st.status === "order" ? st.order.status : st.status}"`;
  });
  await step("Recent fills + rate limit (userFills, userRateLimit)", async () => {
    const f = await info.userFills({ user });
    const rl = await info.userRateLimit({ user });
    return `${f.length} recent fills; requests used ${rl.nRequestsUsed}/${rl.nRequestsCap}`;
  });
  await step("STOP ALL readiness (dry run — nothing is sent)", async () => {
    const v = await broker.venue();
    const oo = await info.frontendOpenOrders({ user });
    const all = await feed.assets(["*"]);
    const coins = [...new Set([...Object.keys(v.pos), ...oo.map((o) => o.coin)])];
    const missing = coins.filter((c) => !all[c]);
    must(!missing.length, `no metadata for ${missing.join(", ")} — STOP ALL could not close these`);
    return `would cancel ${oo.length} order(s) and close ${Object.keys(v.pos).length} position(s); metadata available for all; success is only reported after the exchange shows 0/0`;
  });
  await step("Position sizing preview (live validation: 1x, 1 position, 0.5%/trade, 1%/day)", async () => {
    const a = await broker.account();
    const cfg = effectiveConfig(DEFAULT_ENGINE_CONFIG, "live");
    const as = await feed.assets(["BTC", "ETH", "SOL"]);
    const b = accountBasis(a.equity, a.unrealized, a.equity, cfg.maxDailyLossPct);
    const out: string[] = [];
    for (const c of ["BTC", "ETH", "SOL"]) for (const sp of [0.3, 0.5, 1]) {
      const px = as[c].midPx;
      const r = sizePosition({ equity: b.sizingEquity, config: cfg, mode: "live", lossStreak: 0, asset: as[c], side: "long", entry: px, stop: px * (1 - sp / 100), openRiskUsd: 0, account: { freeMargin: a.freeMargin, marginUsed: a.marginUsed }, remainingDailyRiskUsd: b.remainingDailyRiskUsd, fundingRateHourly: as[c].funding });
      out.push(`${c} stop ${sp}%: ${r.ok ? `$${r.notional.toFixed(2)} @ ${r.leverage}x, risk $${r.riskUsd.toFixed(3)}` : "SKIP"}`);
    }
    return { result: "INFO", evidence: out.join("; ") };
  });

  const failed = rows.filter((r) => r.result === "FAIL").length;
  const md = [
    `# Live read-only check — ${new Date().toISOString()}`, "",
    `Network: MAINNET, read-only (${MAINNET_API}/info only; /exchange blocked) · ${requests} requests · no orders, no signatures`, "",
    `Account (Phantom Ethereum address): ${user}`, `API wallet: ${agentAddr ?? "—"}`, `LIVE_TRADING_ENABLED: ${process.env.LIVE_TRADING_ENABLED ?? "(not set)"}`, "",
    "| Result | Check | Evidence from Hyperliquid |", "|---|---|---|",
    ...rows.map((r) => `| ${r.result} | ${r.test} | ${r.evidence.replace(/\|/g, "/")} |`),
  ].join("\n");
  writeFileSync("live-check-report.md", md);
  console.log(`\n${failed ? `${failed} FAILED` : "No failures"} — see live-check-report.md (no orders were placed).`);
  process.exitCode = failed ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exit(1); });
