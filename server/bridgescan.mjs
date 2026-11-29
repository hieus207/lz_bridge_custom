// bridgescan — headless HTTP service around HLT Bridge's own bridge detection (src/lib), so the
// trading bot (gapscan) and the website answer "is there a bridge?" with ONE implementation.
//
//   GET /health
//   GET /between?src=<evm chainId|solana>&srcToken=<addr|mint>&dst=<…>&dstToken=<…>[&fresh=1]
//
// Env: BRIDGESCAN_PORT (8803), BRIDGESCAN_HOST (127.0.0.1), BRIDGESCAN_CACHE (./bridgescan-cache.json),
//      BRIDGESCAN_CONCURRENCY (3), BRIDGESCAN_WAIT_MS (900)
import http from "http";
import fs from "fs";
import path from "path";
import { scanBetween, normalizeSide, resetBetweenConnections } from "../src/lib/between.js";
import { setRegistryTtl } from "../src/lib/http.js";
import { clearProviderCache } from "../src/lib/bridgeLimits.js";
// The website's OKLink holder proxy (Vercel function), called in-process instead of over HTTP
import oklinkHandler from "../api/holders/[chain]/[address].js";

/* global __BRIDGESCAN_VERSION__ */
const VERSION = typeof __BRIDGESCAN_VERSION__ !== "undefined" ? __BRIDGESCAN_VERSION__ : "dev";
const env = process.env;
const PORT = Number(env.BRIDGESCAN_PORT || 8803);
const HOST = env.BRIDGESCAN_HOST || "127.0.0.1";
const CACHE_FILE = path.resolve(env.BRIDGESCAN_CACHE || "./bridgescan-cache.json");
const MAX_CONCURRENT = Math.max(1, Number(env.BRIDGESCAN_CONCURRENCY || 3));
const WAIT_MS = Number(env.BRIDGESCAN_WAIT_MS || 900);
const H = 3600e3;
const TTL = { bridge: 12 * H, none: 3 * H, unknown: 10 * 60e3 };

setRegistryTtl(15 * 60e3); // registries (LZ / CCIP / Wormhole / Hyperlane lists) shared across scans

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ─── OKLink holders, server-side ─────────────────────────────────────────────

function oklinkHolders(slug, token, query) {
  const q = Object.fromEntries(new URLSearchParams(query));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("OKLink timeout after 12s")), 12000);
    let code = 200;
    const done = (body) => {
      clearTimeout(timer);
      if (code >= 400) return reject(new Error(`OKLink HTTP ${code}`));
      try { resolve(typeof body === "string" ? JSON.parse(body) : body); } catch { reject(new Error(`OKLink: not JSON (HTTP ${code})`)); }
    };
    const res = { setHeader: () => res, status: (c) => { code = c; return res; }, send: done, json: done, end: () => done("{}") };
    Promise.resolve(oklinkHandler({ method: "GET", query: { ...q, chain: slug, address: token } }, res)).catch((e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

// ─── Cache (memory + JSON file) ──────────────────────────────────────────────

const cache = new Map(); // key → { result, expiresAt }
try {
  const raw = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  const now = Date.now();
  for (const [k, v] of Object.entries(raw)) if (v?.expiresAt > now && v.result) cache.set(k, v);
  log(`cache: ${cache.size} entries loaded from ${CACHE_FILE}`);
} catch (e) {
  if (e.code !== "ENOENT") log(`cache: could not read ${CACHE_FILE}: ${e.message}`);
}

let saveTimer = null;
function saveCache() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const now = Date.now();
    for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
    const tmp = `${CACHE_FILE}.tmp`;
    fs.promises.writeFile(tmp, JSON.stringify(Object.fromEntries(cache)))
      .then(() => fs.promises.rename(tmp, CACHE_FILE))
      .catch((e) => log(`cache: write failed: ${e.message}`));
  }, 500);
}

// ─── Scan queue (bounded concurrency, identical scans deduped) ──────────────

const inflight = new Map(); // key → promise of result
const queue = [];
let running = 0;

function schedule(key, params) {
  if (inflight.has(key)) return inflight.get(key);
  const p = new Promise((resolve) => queue.push({ key, params, resolve }));
  inflight.set(key, p);
  pump();
  return p;
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    running++;
    runJob(job).finally(() => { running--; pump(); });
  }
}

async function runJob({ key, params, resolve }) {
  const t0 = Date.now();
  let result;
  try {
    result = await scanBetween({ ...params, proxyBase: oklinkHolders });
  } catch (e) {
    result = { status: "unknown", usable: false, routes: [], errors: [`scan failed: ${e?.message || e}`], scannedAt: new Date().toISOString() };
  }
  result.version = VERSION;
  cache.set(key, { result, expiresAt: Date.now() + (TTL[result.status] || TTL.unknown) });
  saveCache();
  inflight.delete(key);
  const d = result.routes?.filter((r) => r.deliversDstToken).map((r) => r.protocol).join("+") || "-";
  log(`scan ${key} → ${result.status} (${d}) routes=${result.routes?.length ?? 0} errors=${result.errors?.length ?? 0} ${Date.now() - t0}ms rss=${rssMB()}MB`);
  resolve(result);
}

// Public RPCs die: re-pick providers every 30 min when idle
setInterval(() => {
  if (running) return;
  clearProviderCache();
  resetBetweenConnections();
}, 30 * 60e3).unref();

// ─── HTTP ────────────────────────────────────────────────────────────────────

const rssMB = () => Math.round(process.memoryUsage().rss / 1048576);
const json = (res, code, body) => {
  const text = JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(text);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (S, D) => {
  const t = (s) => (s.chain === "solana" ? s.token : s.token.toLowerCase());
  return `${S.chain}:${t(S)}>${D.chain}:${t(D)}`;
};

async function between(req, res, url) {
  const q = url.searchParams;
  let S, D;
  try {
    S = normalizeSide(q.get("src"), q.get("srcToken"));
    D = normalizeSide(q.get("dst"), q.get("dstToken"));
    if (S.chain === D.chain) throw new Error("src and dst must be different chains");
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
  const key = keyOf(S, D);
  const fresh = q.get("fresh") === "1";
  const hit = cache.get(key);
  if (hit && !fresh && hit.expiresAt > Date.now()) {
    return json(res, 200, { ...hit.result, cached: true, ageSec: Math.round((Date.now() - Date.parse(hit.result.scannedAt)) / 1000) });
  }
  const p = schedule(key, { src: S.chain, srcToken: S.token, dst: D.chain, dstToken: D.token });
  const done = await Promise.race([p, sleep(WAIT_MS).then(() => null)]);
  if (done) return json(res, 200, { ...done, cached: false });
  const pos = queue.findIndex((j) => j.key === key);
  return json(res, 200, {
    status: "pending",
    routes: [],
    errors: [],
    scannedAt: null,
    queued: pos >= 0 ? pos + 1 : 0, // 0 = running now
    previous: hit?.result || null, // expired / forced-fresh result, for reference only
    version: VERSION,
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    if (url.pathname === "/health") {
      return json(res, 200, { ok: true, version: VERSION, cacheSize: cache.size, running, queued: queue.length, rssMB: rssMB(), uptimeSec: Math.round(process.uptime()) });
    }
    if (url.pathname === "/between") return await between(req, res, url);
    return json(res, 404, { error: "not found", endpoints: ["/health", "/between?src=&srcToken=&dst=&dstToken=[&fresh=1]"] });
  } catch (e) {
    log(`request error ${url.pathname}: ${e?.stack || e}`);
    if (!res.headersSent) json(res, 500, { error: e?.message || String(e) });
  }
});

process.on("unhandledRejection", (e) => log(`unhandledRejection: ${e?.message || e}`));
process.on("uncaughtException", (e) => log(`uncaughtException: ${e?.stack || e}`));
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    clearTimeout(saveTimer);
    try { fs.writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(cache))); } catch { /* best effort */ }
    process.exit(0);
  });
}

server.listen(PORT, HOST, () => log(`bridgescan ${VERSION} listening on http://${HOST}:${PORT} (cache ${CACHE_FILE}, concurrency ${MAX_CONCURRENT})`));
