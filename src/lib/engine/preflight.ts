// Read-only live preflight against Hyperliquid (no orders, no signatures). Shared by the local
// runner (npm run live) and the dashboard's "Go live" action on Netlify.
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { HyperliquidBroker, type HlExchange } from "./hlBroker";
import { liveEnv } from "./runtime";

export interface PreflightCheck { label: string; ok: boolean; detail: string }
export interface PreflightResult { ok: boolean; network: "mainnet" | "testnet"; checks: PreflightCheck[]; at: number }

const refuse = async (): Promise<never> => { throw new Error("preflight is read-only"); };
const READ_ONLY_EX: HlExchange = { order: refuse, cancel: refuse, updateLeverage: refuse };

export async function runPreflight(): Promise<PreflightResult> {
  const env = liveEnv();
  const network = env.testnet ? "testnet" : "mainnet";
  const checks: PreflightCheck[] = [];
  const add = (label: string, ok: boolean, detail: string) => checks.push({ label, ok, detail });
  add("LIVE_TRADING_ENABLED=true (server)", env.enabled, env.enabled ? "set" : "not set — add it in Netlify environment variables and redeploy");
  add("API wallet configured (server)", env.configured, env.configured ? "HL_ACCOUNT_ADDRESS + HL_AGENT_PRIVATE_KEY present" : "HL_ACCOUNT_ADDRESS / HL_AGENT_PRIVATE_KEY missing or malformed");
  const token = (process.env.ENGINE_ADMIN_TOKEN ?? "").length >= 16;
  add("ENGINE_ADMIN_TOKEN (server)", token, token ? "set" : "missing or shorter than 16 characters");
  if (!env.configured) return { ok: false, network, checks, at: Date.now() };

  const user = env.user!;
  const agent = privateKeyToAccount(env.key!).address;
  if (agent.toLowerCase() === user.toLowerCase()) {
    add("Separate API wallet", false, "HL_AGENT_PRIVATE_KEY is the key of the account itself — use a separate Hyperliquid API wallet");
    return { ok: false, network, checks, at: Date.now() };
  }
  const info = new InfoClient({ transport: new HttpTransport({ isTestnet: env.testnet, timeout: 8_000 }) });
  const broker = new HyperliquidBroker(user, null, { clients: { info: info as never, ex: READ_ONLY_EX } });
  const run = async (label: string, fn: () => Promise<string>) => {
    try { add(label, true, await fn()); } catch (e) { add(label, false, e instanceof Error ? e.message : String(e)); }
  };
  await run("Account on Hyperliquid (Phantom Ethereum address)", async () => {
    const r = await info.userRole({ user });
    if (r.role !== "user") throw new Error(r.role === "missing" ? `no Hyperliquid account for ${user}` : `address has role ${r.role}`);
    return user;
  });
  await run("API wallet authorized and not expired", async () => {
    const r = await info.userRole({ user: agent });
    if (!(r.role === "agent" && r.data.user.toLowerCase() === user.toLowerCase())) throw new Error(`${agent} is not an approved API wallet of this account`);
    const ex = (await info.extraAgents({ user })).find((a) => a.address.toLowerCase() === agent.toLowerCase());
    if (ex?.validUntil && ex.validUntil < Date.now()) throw new Error("API wallet expired — authorize a new one on app.hyperliquid.xyz");
    return `${agent}${ex?.validUntil ? ` · valid until ${new Date(ex.validUntil).toISOString().slice(0, 10)}` : ""}`;
  });
  await run("Balance, free margin and account mode", async () => {
    const a = await broker.account();
    if (!a.reliable) throw new Error((a.issues ?? []).join(" "));
    if (a.freeMargin < 10.5) throw new Error(`free margin $${a.freeMargin.toFixed(2)} — Hyperliquid's minimum order is $10 at 1x`);
    return `account value $${a.equity.toFixed(2)} · free margin $${a.freeMargin.toFixed(2)} · mode ${a.abstraction ?? "default"}`;
  });
  await run("Flat account (no open positions / orders)", async () => {
    const v = await broker.venue();
    const oo = await info.frontendOpenOrders({ user });
    if (Object.keys(v.pos).length || oo.length) throw new Error(`${Object.keys(v.pos).join(", ") || "0"} position(s) and ${oo.length} order(s) open — close them in Phantom first`);
    return "no positions, no orders";
  });
  return { ok: checks.every((c) => c.ok), network, checks, at: Date.now() };
}
