#!/usr/bin/env node
/**
 * Treasury Efficiency Score (TES) — reference implementation.
 *
 * Given a wallet address, computes TES from on-chain state:
 *   - liquid wallet USDC balance
 *   - principal deposited in ClicksYieldRouter
 *   - estimated yield earned
 *   - idle-capable total + TES ratio
 *
 * Usage:
 *   npx tsx src/tes.ts <address> [--rpc <url>] [--json]
 *
 * Exit codes: 0 ok, 1 bad input, 2 RPC error.
 */

import { Contract, formatUnits, JsonRpcProvider, isAddress, getAddress } from "ethers";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const YIELD_ROUTER = "0x053167a233d18E05Bc65a8d5F3F8808782a3EECD";
const DEFAULT_RPC = "https://mainnet.base.org";

const USDC_ABI = [
  "function balanceOf(address) view returns (uint256)",
];

const ROUTER_ABI = [
  "function agentDeposited(address) view returns (uint256)",
  "function getTotalBalance() view returns (uint256)",
  "function totalDeposited() view returns (uint256)",
];

type Tier = "IDLE" | "LOW" | "MID" | "HIGH" | "ELITE";

function tierFor(tes: number): Tier {
  if (tes <= 0) return "IDLE";
  if (tes < 5) return "LOW";
  if (tes < 15) return "MID";
  if (tes < 30) return "HIGH";
  return "ELITE";
}

function tierBlurb(tier: Tier): string {
  switch (tier) {
    case "IDLE":  return "everything liquid, nothing earning";
    case "LOW":   return "some yield but most capital idle";
    case "MID":   return "typical Clicks default 80/20 range";
    case "HIGH":  return "aggressive yield allocation";
    case "ELITE": return "maxed allocation, fast-moving capital";
  }
}

export type TESReport = {
  address: string;
  liquidUSDC: string;
  principalInYield: string;
  yieldEarned: string;
  idleCapable: string;
  tes: number;
  tier: Tier;
  notes: string[];
};

export async function computeTES(address: string, rpcUrl: string): Promise<TESReport> {
  const addr = getAddress(address);
  const provider = new JsonRpcProvider(rpcUrl);
  const usdc = new Contract(USDC, USDC_ABI, provider);
  const router = new Contract(YIELD_ROUTER, ROUTER_ABI, provider);

  // Three on-chain reads in parallel.
  const [liquidRaw, principalRaw, totalRouterRaw, totalDepositedRaw] = await Promise.all([
    usdc.balanceOf(addr) as Promise<bigint>,
    router.agentDeposited(addr) as Promise<bigint>,
    router.getTotalBalance() as Promise<bigint>,
    router.totalDeposited() as Promise<bigint>,
  ]);

  // Per-agent yield approximation:
  //   agent share of router yield = principal_agent * (routerBalance - totalDeposited) / totalDeposited
  // This attributes the router's aggregate yield proportionally to the agent's principal.
  const routerYield = totalRouterRaw > totalDepositedRaw
    ? totalRouterRaw - totalDepositedRaw
    : 0n;
  const yieldEarnedRaw = (totalDepositedRaw === 0n || principalRaw === 0n)
    ? 0n
    : (principalRaw * routerYield) / totalDepositedRaw;

  const idleCapableRaw = liquidRaw + principalRaw;
  const tes = idleCapableRaw === 0n
    ? 0
    : Number((yieldEarnedRaw * 10_000n) / idleCapableRaw) / 100;

  const notes: string[] = [];
  if (principalRaw === 0n && liquidRaw > 0n) {
    notes.push("No router deposit. Yield activation (clicks.quickStart) would lift TES out of IDLE.");
  }
  if (totalDepositedRaw === 0n) {
    notes.push("Router totalDeposited is 0 — protocol-wide no activity yet; TES floor is 0.");
  }
  if (yieldEarnedRaw === 0n && principalRaw > 0n) {
    notes.push("Agent has principal in router but no accrued yield yet. Wait one APY cycle.");
  }

  return {
    address: addr,
    liquidUSDC: formatUnits(liquidRaw, 6),
    principalInYield: formatUnits(principalRaw, 6),
    yieldEarned: formatUnits(yieldEarnedRaw, 6),
    idleCapable: formatUnits(idleCapableRaw, 6),
    tes: Math.round(tes * 100) / 100,
    tier: tierFor(tes),
    notes,
  };
}

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  let rpc = process.env.CLICKS_RPC_URL || DEFAULT_RPC;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--rpc") { rpc = argv[++i]; continue; }
    if (a === "--json") { json = true; continue; }
    if (a.startsWith("--")) { continue; }
    positional.push(a);
  }
  return { positional, rpc, json };
}

async function main() {
  const argv = process.argv.slice(2);
  const { positional, rpc, json } = parseArgs(argv);

  if (positional.length !== 1 || !isAddress(positional[0])) {
    console.error("Usage: tes.ts <0xaddress> [--rpc <url>] [--json]");
    process.exit(1);
  }

  let report: TESReport;
  try {
    report = await computeTES(positional[0], rpc);
  } catch (e: any) {
    console.error("RPC error:", e.shortMessage || e.message);
    process.exit(2);
  }

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`TES Report — ${report.address}`);
  console.log(`  Liquid wallet USDC:   ${report.liquidUSDC}`);
  console.log(`  In yield (principal): ${report.principalInYield}`);
  console.log(`  Yield earned:         ${report.yieldEarned}`);
  console.log(`  Idle-capable total:   ${report.idleCapable}`);
  console.log(`  TES:                  ${report.tes.toFixed(2)}`);
  console.log(`  Tier:                 ${report.tier} (${tierBlurb(report.tier)})`);
  if (report.notes.length > 0) {
    console.log("");
    for (const n of report.notes) console.log(`  • ${n}`);
  }
}

// Only run main if invoked directly
import { fileURLToPath } from "node:url";
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
