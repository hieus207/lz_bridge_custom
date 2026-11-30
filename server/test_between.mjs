// Live end-to-end test of the bundled service: starts dist-server/bridgescan.mjs on a spare port
// with a throwaway cache, asks /between for real token pairs (live RPCs / APIs) and checks the
// verdicts. Run `npm run build:bridgescan` first.
//   node server/test_between.mjs [--only=<substring>] [--verbose]
import { spawn } from "child_process";
import path from "path";
import os from "os";
import fs from "fs";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = path.join(root, "dist-server/bridgescan.mjs");
const PORT = 8813 + Math.floor(Math.random() * 50);
const cacheFile = path.join(os.tmpdir(), `bridgescan-test-${process.pid}.json`);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const verbose = process.argv.includes("--verbose");

// expect: status, plus the protocol that must deliver dstToken (or none), plus extra checks
const CASES = [
  {
    name: "GEOD Polygon → Solana NTT mint (7JA5…)",
    q: { src: 137, srcToken: "0xac0f66379a6d7801d7726d5a943356a172549adb", dst: "solana", dstToken: "7JA5eZdCzztSfQbJvS8aVVxMFfd81Rs9VvwnocV1mKHu" },
    status: "bridge", via: "Wormhole NTT",
    check: (r) => {
      const ntt = r.routes.find((x) => x.protocol === "Wormhole NTT");
      const portal = r.routes.find((x) => x.protocol === "Wormhole Portal");
      if (ntt?.srcContract?.toLowerCase() !== "0x2006b44684b2a579466fc04fabc5a535946bc7ab") return "NTT route must start at manager 0x2006…C7AB";
      if (ntt.dstContract !== "ntTrjS9nYGsRCijV3v6Ks4QgMcEWp1SkoVnoTj4zxPJ") return `NTT peer program ${ntt.dstContract} ≠ ntTrjS9…`;
      if (portal && (portal.deliversDstToken || portal.dstToken !== "G93wN1H3k7vrHry3nfarQQa1rg2xKdXNJntHYqywtnyw")) return "Portal route must arrive as G93w… and not count";
      return null;
    },
  },
  {
    name: "GEOD Polygon → Solana Portal-wrapped mint (G93w…)",
    q: { src: 137, srcToken: "0xac0f66379a6d7801d7726d5a943356a172549adb", dst: "solana", dstToken: "G93wN1H3k7vrHry3nfarQQa1rg2xKdXNJntHYqywtnyw" },
    status: "bridge", via: "Wormhole Portal",
    check: (r) => {
      const ntt = r.routes.find((x) => x.protocol === "Wormhole NTT");
      if (ntt && (ntt.deliversDstToken || ntt.dstToken !== "7JA5eZdCzztSfQbJvS8aVVxMFfd81Rs9VvwnocV1mKHu")) return "NTT route must arrive as 7JA5… and not count";
      return null;
    },
  },
  {
    name: "GEOD Solana (7JA5…) → Polygon (reverse NTT)",
    q: { src: "solana", srcToken: "7JA5eZdCzztSfQbJvS8aVVxMFfd81Rs9VvwnocV1mKHu", dst: 137, dstToken: "0xac0f66379a6d7801d7726d5a943356a172549adb" },
    status: "bridge", via: "Wormhole NTT",
  },
  {
    name: "LayerZero: PACT Ethereum OFT → Aptos OFT (Kraken deposits PACT on Aptos)",
    q: { src: 1, srcToken: "0x9102a20f4ad56026eeffa8e121b14a9f7575f43f", dst: "aptos", dstToken: "0xc546cc2dd26d9e9a4516b4514288bedf1085259fcb106b84b6469337f527fb92" },
    status: "bridge", via: "LayerZero",
    check: (r) => {
      const lz = r.routes.find((x) => x.protocol === "LayerZero" && x.deliversDstToken);
      if (lz?.dstContract !== "0x081e9fc91f9a890a1b465b5a7763047aa43e39b11359d335733f8247bf45c7a3") return `Aptos OFT ${lz?.dstContract} ≠ 0x081e9fc9…c7a3`;
      if (lz.twoWay !== true) return "Aptos OFT get_peer(30101) must point back at the Ethereum OFT";
      return null;
    },
  },
  {
    name: "LayerZero: PACT Aptos → Ethereum (reverse, read from the Ethereum OFT)",
    q: { src: "aptos", srcToken: "0xc546cc2dd26d9e9a4516b4514288bedf1085259fcb106b84b6469337f527fb92", dst: 1, dstToken: "0x9102a20f4ad56026eeffa8e121b14a9f7575f43f" },
    status: "bridge", via: "LayerZero",
  },
  {
    name: "Aptos: a token with no lane is undecided, never 'none'",
    q: { src: 1, srcToken: "0x514910771AF9Ca656af840dff83E8264EcF986CA", dst: "aptos", dstToken: "0x1" },
    status: "unknown",
  },
  {
    name: "LayerZero: USDe Ethereum adapter → Arbitrum OFT",
    q: { src: 1, srcToken: "0x4c9EDD5852cd905f086C759E8383e09bff1E68B3", dst: 42161, dstToken: "0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34" },
    status: "bridge", via: "LayerZero",
  },
  {
    name: "LayerZero: PENGU BSC → Solana",
    q: { src: 56, srcToken: "0x6418c0dd099a9fda397c766304cdd918233e8847", dst: "solana", dstToken: "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv" },
    status: "bridge", via: "LayerZero",
  },
  {
    name: "CCIP: LINK Ethereum → Base (CCIP LINK, not the OP-bridged one)",
    q: { src: 1, srcToken: "0x514910771AF9Ca656af840dff83E8264EcF986CA", dst: 8453, dstToken: "0x88Fb150BDc53A65fe94Dea0c9BA0a6dAf8C6e196" },
    status: "bridge", via: "CCIP",
  },
  {
    name: "Hyperlane: PAXG Ethereum collateral → Arbitrum synthetic",
    q: { src: 1, srcToken: "0x45804880De22913dAFE09f4980848ECE6EcbAf78", dst: 42161, dstToken: "0xE7eFb127249Ec17B484B5Bb0Ea5f79A14A6d0721" },
    status: "bridge", via: "Hyperlane",
  },
  {
    name: "Hyperlane: HOLO BSC collateral → Solana synthetic",
    q: { src: 56, srcToken: "0x1a5D7E4c3A7F940B240b7357a4bFED30D17f9497", dst: "solana", dstToken: "69RX85eQoEsnZvXGmLNjYcWgVkp9r2JjahVm99KbJETU" },
    status: "bridge", via: "Hyperlane",
  },
  {
    name: "Native: PEPE Ethereum → Arbitrum canonical-gateway PEPE",
    q: { src: 1, srcToken: "0x6982508145454Ce325dDbE47a25d4ec3d2311933", dst: 42161, dstToken: "0x35E6A59F786d9266c7961eA28c7b768B33959cbB" },
    status: "bridge", via: "Native",
    check: (r) => (r.routes.find((x) => x.protocol === "LayerZero")?.deliversDstToken ? "the LayerZero PEPE OFT must not count for the gateway token" : null),
  },
  {
    name: "LayerZero v1: PEPE Ethereum ProxyOFT → Arbitrum PEPE OFT",
    q: { src: 1, srcToken: "0x6982508145454Ce325dDbE47a25d4ec3d2311933", dst: 42161, dstToken: "0x25d887Ce7a35172C62FeBFD67a1856F20FaEbB00" },
    status: "bridge", via: "LayerZero",
  },
  {
    name: "None: PEPE Ethereum → BRETT on Base (unrelated token)",
    q: { src: 1, srcToken: "0x6982508145454Ce325dDbE47a25d4ec3d2311933", dst: 8453, dstToken: "0x532f27101965dd16442E59d40670FaF5eBB142E4" },
    status: "none",
  },
].filter((c) => !only || c.name.toLowerCase().includes(only.toLowerCase()));

const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (p) => (await fetch(base + p)).json();

const child = spawn(process.execPath, [bundle], {
  env: { ...process.env, BRIDGESCAN_PORT: String(PORT), BRIDGESCAN_CACHE: cacheFile },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (d) => verbose && process.stdout.write(`  [svc] ${d}`));
child.stderr.on("data", (d) => process.stdout.write(`  [svc!] ${d}`));
let peakRss = 0;

async function waitHealthy() {
  for (let i = 0; i < 50; i++) {
    try { const h = await get("/health"); if (h.ok) return h; } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error("service did not start");
}

function summarize(r) {
  const lines = [`  status=${r.status} usable=${r.usable} scan=${r.ms}ms errors=${r.errors.length}`];
  for (const x of r.routes) {
    lines.push(`  ${x.deliversDstToken ? "✔" : "✗"} ${x.protocol.padEnd(15)} src ${x.srcContract} → dst ${x.dstContract}`);
    lines.push(`      arrives ${x.dstToken}  twoWay=${x.twoWay} deliveryOk=${x.deliveryOk} limit=${x.limit ? `${x.limit.available}/${x.limit.capacity} ${x.limit.unit}` : "none"}`);
    if (verbose) x.evidence.forEach((e) => lines.push(`        · ${e}`));
  }
  r.errors.forEach((e) => lines.push(`  ! ${e}`));
  return lines.join("\n");
}

let failures = 0;
try {
  const h = await waitHealthy();
  console.log(`service ${h.version} up on :${PORT}\n`);
  const qs = (q) => "/between?" + new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]));

  // Pending semantics: first call answers fast with "pending"
  const t0 = Date.now();
  const first = await Promise.all(CASES.map((c) => get(qs(c.q))));
  console.log(`first calls: ${first.map((r) => r.status).join(", ")} in ${Date.now() - t0} ms (expect pending, < ~1.5 s)\n`);
  if (first.some((r) => r.status !== "pending")) { console.log("FAIL: expected pending on first call"); failures++; }

  const results = await Promise.all(CASES.map(async (c) => {
    for (let i = 0; i < 200; i++) {
      const r = await get(qs(c.q));
      if (r.status !== "pending") return r;
      await sleep(3000);
      const hh = await get("/health").catch(() => null);
      if (hh?.rssMB > peakRss) peakRss = hh.rssMB;
    }
    return { status: "timeout", routes: [], errors: ["test timeout"] };
  }));

  CASES.forEach((c, i) => {
    const r = results[i];
    const deliver = r.routes.filter((x) => x.deliversDstToken).map((x) => x.protocol);
    let why = null;
    if (r.status !== c.status) why = `status ${r.status}, expected ${c.status}`;
    else if (c.via && !deliver.includes(c.via)) why = `no delivering ${c.via} route (got ${deliver.join(",") || "none"})`;
    else if (c.check) why = c.check(r);
    if (why) failures++;
    console.log(`${why ? "FAIL" : "PASS"}  ${c.name}${why ? `  — ${why}` : ""}`);
    console.log(summarize(r));
    console.log();
  });

  // Second call is served from cache
  const again = await get(qs(CASES[0].q));
  console.log(`cached re-query: status=${again.status} cached=${again.cached}`);
  const h2 = await get("/health");
  console.log(`health: ${JSON.stringify(h2)}  peak RSS seen ${Math.max(peakRss, h2.rssMB)} MB`);
} catch (e) {
  console.log("ERROR", e);
  failures++;
} finally {
  child.kill();
  try { fs.unlinkSync(cacheFile); } catch { /* none */ }
}
console.log(failures ? `\n${failures} failure(s)` : "\nall passed");
process.exit(failures ? 1 : 0);
