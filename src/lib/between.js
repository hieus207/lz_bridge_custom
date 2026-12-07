/* global BigInt */
// "Is there a 1:1 bridge from token A on chain X to token B on chain Y?" — built on the Scan
// page's detectors (scanToken / scanSolanaToken), so the bridgescan service and the website
// share one implementation.
//
// 1. Both tokens are scanned with the normal detectors; every high-confidence finding with a
//    contract (OFT / adapter, CCIP pool, NTT manager, Hyperlane router, native bridge) is a
//    candidate. Portal (Wormhole Token Bridge) is asked directly: its pairing is deterministic.
// 2. Each candidate's lane to the other chain is read ON-CHAIN (peers / getPeer / routers /
//    getRemoteToken / wrappedAsset): which contract sits on the other side and which token it
//    credits. A route counts only when what arrives on the destination IS the requested token.
// 3. Status "none" only when every detector on both sides finished cleanly; any error or
//    timeout makes it "unknown". Registry listings never make a route on their own, and
//    cross-chain swaps (Mayan & co.) are not bridges.
import { ethers } from "ethers";
import { PublicKey, Connection } from "@solana/web3.js";
import { Buffer } from "buffer";
import { CHAINS, SOLANA, chainName } from "./chains";
import { scanToken, PROTOCOL_KEYS, loadHyperlane } from "./bridgeScan";
import { scanSolanaToken } from "./solanaScan";
import { multicall, ERC20 } from "./onchain";
import { providerFor, loadLzEids, loadCcipChains, loadCcipToken, readLimits } from "./bridgeLimits";
import { safeSimulateCredit, solanaMintAuthorityCheck } from "./deliveryCheck";
import { stuckText } from "./lzStuck";
import { makeSolana, resolveSolanaOft, getPeerLimits, SOLANA_EID, SOLANA_RPCS } from "./solanaOft";

const SITE = "https://hltbridge.vercel.app";
const WH_SOLANA_TOKEN_BRIDGE = new PublicKey("wormDTUJ6AWPNvk59vGQbDvGJmqbDTdgWgAqcLBCgUb");
const CCIP_SOLANA = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const HYPERLANE_SOLANA_DOMAIN = 1399811149;
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const ZERO32 = ethers.ZeroHash;
const UINT64_MAX = (1n << 64n) - 1n;

const lc = (s) => (typeof s === "string" ? s.toLowerCase() : "");
const isSol = (c) => c === SOLANA;
// Aptos (gapscan 2026-11-30, PACT: Ethereum OFT → Aptos OFT, Kraken deposits PACT on Aptos). No detector runs on the
// Aptos side: its lanes are read from the other chain's OFT (peers(30108)) and the Aptos OFT's own view functions.
export const APTOS = "aptos";
const APTOS_EID = 30108;
const APTOS_API = "https://fullnode.mainnet.aptoslabs.com/v1";
const isApt = (c) => c === APTOS;
const aptNorm = (a) => "0x" + String(a || "").trim().toLowerCase().replace(/^0x/, "").padStart(64, "0");
const errText = (e) => (e?.shortMessage || e?.message || String(e)).slice(0, 200);
const withTimeout = (p, ms, label) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout after ${ms / 1000}s`)), ms); })])
    .finally(() => clearTimeout(t));
};

// Same token? EVM case-insensitive, Solana exact.
export const sameToken = (chain, a, b) => !!a && !!b && (isSol(chain) ? a === b : isApt(chain) ? aptNorm(a) === aptNorm(b) : lc(a) === lc(b));

const evmFrom32 = (b32) => ethers.getAddress("0x" + b32.slice(-40));
const solFrom32 = (b32) => new PublicKey(ethers.getBytes(b32)).toBase58();
const pad32 = (addr) => lc(ethers.zeroPadValue(addr, 32));
const solTo32 = (b58) => lc(ethers.hexlify(new PublicKey(b58).toBytes()));
const nonZero32 = (v) => typeof v === "string" && v !== "0x" && lc(v) !== ZERO32;
// bytes32 / bytes of the other side's address, rendered for that chain
const addrOn = (chain, raw) => (isSol(chain) ? solFrom32(raw) : evmFrom32(raw));
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-4)}` : a);

export function normalizeSide(chain, token) {
  if (chain == null || token == null || token === "") throw new Error("missing chain or token");
  if (String(chain).toLowerCase() === APTOS) {
    if (!/^(0x)?[0-9a-fA-F]{1,64}$/.test(String(token).trim())) throw new Error(`not an Aptos address: ${token}`);
    return { chain: APTOS, token: aptNorm(token), name: "Aptos" };
  }
  const c = String(chain).toLowerCase() === SOLANA ? SOLANA : Number(chain);
  if (isSol(c)) {
    let pk;
    try { pk = new PublicKey(String(token).trim()); } catch { throw new Error(`not a Solana address: ${token}`); }
    return { chain: SOLANA, token: pk.toBase58(), name: "Solana" };
  }
  if (!CHAINS[c]) throw new Error(`unsupported chain ${chain} (EVM: ${Object.keys(CHAINS).join(", ")}; or "solana", "aptos")`);
  if (!ethers.isAddress(String(token).trim().toLowerCase())) throw new Error(`not an EVM address: ${token}`);
  return { chain: c, token: ethers.getAddress(String(token).trim().toLowerCase()), name: chainName(c) };
}

// ─── Shared connections ──────────────────────────────────────────────────────

let solCtx = null;
const sol = () => (solCtx ||= makeSolana(SOLANA_RPCS[0]));
export const resetBetweenConnections = () => { solCtx = null; };

async function evm(chainId) {
  const p = await withTimeout(providerFor(chainId), 20000, `${chainName(chainId)} RPC`);
  if (!p) throw new Error(`no ${chainName(chainId)} RPC reachable`);
  return p;
}

// getAccountInfo with a second public RPC as fallback; RPC failures throw (never "absent")
async function solAccount(pubkey) {
  const key = typeof pubkey === "string" ? new PublicKey(pubkey) : pubkey;
  let lastErr;
  for (const conn of [sol().connection, ...SOLANA_RPCS.slice(1).map((u) => new Connection(u, "confirmed"))]) {
    try { return await withTimeout(conn.getAccountInfo(key), 10000, "Solana RPC"); } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

const pda = (seeds, program) => PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0];
const u16be = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u16le = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };

const fmtUnits = (raw, decimals) => (raw == null ? null : ethers.formatUnits(BigInt(raw), decimals ?? 18));

// ─── Wormhole ids ────────────────────────────────────────────────────────────

const whId = (chain) => (isSol(chain) ? 1 : CHAINS[chain]?.wormhole?.chainId ?? null);

// ─── Lanes: from a contract on side A, what is on side B? ─────────────────────
// Every resolver returns { aContract, aToken, bContract, bToken, aToB, bToA, evidence }
// or throws; "null" reads of a required function are errors, never a silent "no lane".

const LZ = new ethers.Interface([
  "function token() view returns (address)",
  "function peers(uint32) view returns (bytes32)",
  "function trustedRemoteLookup(uint16) view returns (bytes)",
]);
// LayerZero v1 chain ids (OFT v1 / ProxyOFT keep trustedRemoteLookup instead of peers)
const LZ_V1_IDS = { 1: 101, 56: 102, 43114: 106, 137: 109, 42161: 110, 10: 111, 8453: 184 };
// trustedRemoteLookup = abi.encodePacked(remote, local): remote is the first 20 bytes
const v1Remote = (b) => (b && b !== "0x" && ethers.dataLength(b) >= 20 ? ethers.getAddress(ethers.dataSlice(b, 0, 20)) : null);

// v1 lane (EVM <-> EVM only)
async function lzV1Lane(A, contract, B, p, ev) {
  const idA = LZ_V1_IDS[A.chain];
  const idB = LZ_V1_IDS[B.chain];
  if (!idA || !idB) throw new Error(`LayerZero v1: no v1 chain id for ${idA ? B.name : A.name}`);
  const [inner, tr] = await multicall(p, [
    { target: contract, iface: LZ, fn: "token" },
    { target: contract, iface: LZ, fn: "trustedRemoteLookup", args: [idB] },
  ]);
  if (tr == null) throw new Error(`LayerZero: neither peers() nor trustedRemoteLookup() readable on ${short(contract)} (${A.name})`);
  const aToken = inner || contract;
  const bAddr = v1Remote(tr);
  ev.push(`${A.name} OFT v1 ${contract}: token() ${aToken}, trustedRemoteLookup(${idB}) ${bAddr || "not set"}`);
  if (!bAddr) return { aContract: contract, aToken, bContract: null, bToken: null, aToB: false, bToA: null, evidence: ev, v1: true };
  const pB = await evm(B.chain);
  const [innerB, back] = await multicall(pB, [
    { target: bAddr, iface: LZ, fn: "token" },
    { target: bAddr, iface: LZ, fn: "trustedRemoteLookup", args: [idA] },
  ]);
  if (back == null && innerB == null) throw new Error(`LayerZero v1: remote ${short(bAddr)} on ${B.name} unreadable`);
  const bToken = innerB || bAddr;
  ev.push(`${B.name} OFT v1 ${bAddr}: token() ${bToken}, trustedRemoteLookup(${idA}) ${v1Remote(back) || "not set"}`);
  return { aContract: contract, aToken, bContract: bAddr, bToken, aToB: true, bToA: back == null ? null : lc(v1Remote(back)) === lc(contract), evidence: ev, v1: true };
}

// A registry listing pointing at an address without code on this chain is not a contract here
async function noCode(p, address) {
  return (await p.getCode(address)) === "0x";
}

// Aptos Move view call: POST /view → JSON array of return values; HTTP errors throw (never "absent")
async function aptosView(fn, args = []) {
  const r = await withTimeout(fetch(`${APTOS_API}/view`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ function: fn, type_arguments: [], arguments: args }),
  }), 15000, "Aptos view");
  const j = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(j)) throw new Error(`Aptos view ${fn}: HTTP ${r.status} ${JSON.stringify(j).slice(0, 120)}`);
  return j;
}

// The Aptos OFT behind an EVM peer: which fungible asset it credits and whether it points back at A
async function aptosOftSide(addr, eidA, back32, ev) {
  const [meta] = await aptosView(`${addr}::oft::metadata`);
  const bToken = aptNorm(meta?.inner || meta);
  let bToA = null;
  try {
    const [peer] = await aptosView(`${addr}::oft::get_peer`, [Number(eidA)]); // u32 must be a JSON number
    bToA = lc(typeof peer === "string" ? peer : "") === lc(back32);
    ev.push(`Aptos OFT ${addr}: metadata ${bToken}, get_peer(${eidA}) ${peer}`);
  } catch (e) {
    ev.push(`Aptos OFT ${addr}: metadata ${bToken}, get_peer(${eidA}) unreadable (${errText(e)})`);
  }
  return { bToken, bToA };
}

async function lzEid(chain) {
  if (isSol(chain)) return SOLANA_EID;
  if (isApt(chain)) return APTOS_EID;
  const { byKey } = await loadLzEids();
  const eid = byKey.get(CHAINS[chain].lzKey);
  if (!eid) throw new Error(`LayerZero: no v2 eid known for ${chainName(chain)}`);
  return eid;
}

async function lzLane(A, contract, B) {
  if (isApt(A.chain)) throw new Error("LayerZero: lanes are read from the EVM / Solana side of an Aptos pair");
  const [eidA, eidB] = await Promise.all([lzEid(A.chain), lzEid(B.chain)]);
  const ev = [];
  let aToken, peer32, aStore = null;
  if (isSol(A.chain)) {
    const t = await resolveSolanaOft(sol(), A.token);
    aToken = t.mint;
    aStore = t.oftStore;
    const [pl] = await getPeerLimits(sol(), t, [eidB]);
    peer32 = pl?.peer || ZERO32;
    ev.push(`Solana OFT store ${t.oftStore}${t.paused ? " (paused)" : ""}: peer for eid ${eidB} ${nonZero32(peer32) ? peer32 : "not set"}`);
  } else {
    const p = await evm(A.chain);
    const [inner, peer] = await multicall(p, [
      { target: contract, iface: LZ, fn: "token" },
      { target: contract, iface: LZ, fn: "peers", args: [eidB] },
    ]);
    if (peer == null) {
      if (await noCode(p, contract)) {
        ev.push(`${A.name}: no contract at ${contract} (registry listing for another chain)`);
        return { aContract: contract, aToken: null, bContract: null, bToken: null, aToB: false, bToA: null, evidence: ev };
      }
      if (isSol(B.chain)) throw new Error(`LayerZero: peers(${eidB}) unreadable on ${short(contract)} (${A.name})`);
      return lzV1Lane(A, contract, B, p, ev);
    }
    aToken = inner || contract;
    peer32 = peer;
    ev.push(`${A.name} OFT ${contract}: token() ${aToken}, peers(${eidB}) ${nonZero32(peer) ? peer : "0x0 (no peer)"}`);
  }
  if (!nonZero32(peer32)) return { aContract: aStore || contract, aToken, bContract: null, bToken: null, aToB: false, bToA: null, evidence: ev };

  const back32 = isSol(A.chain) ? solTo32(aStore) : pad32(contract);
  if (isApt(B.chain)) {
    const addr = aptNorm(peer32);
    const { bToken, bToA } = await aptosOftSide(addr, eidA, back32, ev);
    return { aContract: aStore || contract, aToken, bContract: addr, bToken, aToB: true, bToA, evidence: ev };
  }
  if (isSol(B.chain)) {
    const store = solFrom32(peer32);
    const t = await resolveSolanaOft(sol(), store);
    const [pl] = await getPeerLimits(sol(), t, [eidA]);
    const bToA = !!pl && lc(pl.peer) === back32;
    ev.push(`Solana OFT store ${store}: mint ${t.mint}, peer for eid ${eidA} ${pl ? pl.peer : "not set"}`);
    return { aContract: aStore || contract, aToken, bContract: store, bToken: t.mint, aToB: true, bToA, evidence: ev, bOft: t };
  }
  const bAddr = evmFrom32(peer32);
  const pB = await evm(B.chain);
  const [innerB, backPeer] = await multicall(pB, [
    { target: bAddr, iface: LZ, fn: "token" },
    { target: bAddr, iface: LZ, fn: "peers", args: [eidA] },
  ]);
  if (backPeer == null && innerB == null) throw new Error(`LayerZero: peer ${short(bAddr)} on ${B.name} is not readable as an OFT`);
  const bToken = innerB || bAddr;
  ev.push(`${B.name} OFT ${bAddr}: token() ${bToken}, peers(${eidA}) ${backPeer || "unreadable"}`);
  return { aContract: aStore || contract, aToken, bContract: bAddr, bToken, aToB: true, bToA: backPeer == null ? null : lc(backPeer) === back32, evidence: ev };
}

const NTT = new ethers.Interface([
  "function token() view returns (address)",
  "function getMode() view returns (uint8)",
  "function getPeer(uint16) view returns ((bytes32 peerAddress, uint8 tokenDecimals))",
]);
const peerOf = (r) => (r ? r[0] ?? r.peerAddress : null);

// Solana NTT program: Config PDA ["config"]:
//   disc 8 | bump u8 | owner 32 | pending_owner Option<Pubkey> | mint 32 | token_program 32 | mode u8 |
//   chain_id u16 | next_transceiver_id u8 | threshold u8 | enabled_transceivers u128 | paused bool | custody 32
async function solanaNttConfig(program) {
  const info = await solAccount(pda([Buffer.from("config")], program));
  if (!info || info.owner.toBase58() !== program) return null;
  const d = info.data;
  let o = 8 + 1 + 32;
  o += d[o] === 1 ? 33 : 1;
  const mint = new PublicKey(d.subarray(o, o + 32)).toBase58();
  o += 64;
  const mode = d[o];
  o += 1 + 2 + 1 + 1 + 16;
  const paused = d[o] === 1;
  const custody = new PublicKey(d.subarray(o + 1, o + 33)).toBase58();
  return { mint, mode, paused, custody };
}
// Peer PDA ["peer", chain id]: disc 8 | bump u8 | address [32] | token_decimals u8
async function solanaNttPeer(program, wh) {
  for (const seed of [u16be(wh), u16le(wh)]) {
    const info = await solAccount(pda([Buffer.from("peer"), seed], program));
    if (info && info.owner.toBase58() === program && info.data.length >= 41) return "0x" + Buffer.from(info.data.subarray(9, 41)).toString("hex");
  }
  return null;
}

async function nttLane(A, manager, B) {
  if (isSol(A.chain)) throw new Error("NTT: Solana-side managers are resolved from the EVM side");
  const whB = whId(B.chain);
  const whA = whId(A.chain);
  if (!whA || !whB) return null;
  const p = await evm(A.chain);
  const [tok, peer, mode] = await multicall(p, [
    { target: manager, iface: NTT, fn: "token" },
    { target: manager, iface: NTT, fn: "getPeer", args: [whB] },
    { target: manager, iface: NTT, fn: "getMode" },
  ]);
  if (tok == null || peer == null) throw new Error(`NTT: manager ${short(manager)} on ${A.name} unreadable`);
  const peer32 = peerOf(peer);
  const ev = [`${A.name} NTT manager ${manager} (${["Locking", "Burning"][Number(mode)] || mode}): token() ${tok}, getPeer(${whB}) ${nonZero32(peer32) ? peer32 : "not set"}`];
  if (!nonZero32(peer32)) return { aContract: manager, aToken: tok, bContract: null, bToken: null, aToB: false, bToA: null, evidence: ev };
  if (isSol(B.chain)) {
    const program = solFrom32(peer32);
    const cfg = await solanaNttConfig(program);
    if (!cfg) throw new Error(`NTT: Solana program ${short(program)} has no readable config`);
    const back = await solanaNttPeer(program, whA);
    ev.push(`Solana NTT program ${program}: config mint ${cfg.mint}${cfg.paused ? " (PAUSED)" : ""}, peer for chain ${whA} ${back || "not set"}`);
    return { aContract: manager, aToken: tok, bContract: program, bToken: cfg.mint, aToB: true, bToA: back ? lc(back) === pad32(manager) : false, evidence: ev, bNtt: cfg };
  }
  const bAddr = evmFrom32(peer32);
  const pB = await evm(B.chain);
  const [bTok, back] = await multicall(pB, [
    { target: bAddr, iface: NTT, fn: "token" },
    { target: bAddr, iface: NTT, fn: "getPeer", args: [whA] },
  ]);
  if (bTok == null) throw new Error(`NTT: peer manager ${short(bAddr)} on ${B.name} unreadable`);
  ev.push(`${B.name} NTT manager ${bAddr}: token() ${bTok}, getPeer(${whA}) ${peerOf(back) || "unreadable"}`);
  return { aContract: manager, aToken: tok, bContract: bAddr, bToken: bTok, aToB: true, bToA: back == null ? null : lc(peerOf(back)) === pad32(manager), evidence: ev };
}

const CCIP = new ethers.Interface([
  "function getToken() view returns (address)",
  "function typeAndVersion() view returns (string)",
  "function getSupportedChains() view returns (uint64[])",
  "function getRemoteToken(uint64) view returns (bytes)",
  "function getRemotePools(uint64) view returns (bytes[])",
  "function getRemotePool(uint64) view returns (bytes)",
  "function isSupportedChain(uint64) view returns (bool)",
]);
const ccipKey = (chain) => (isSol(chain) ? CCIP_SOLANA : String(chain));
const lastAddr = (hex) => (hex && hex !== "0x" && ethers.dataLength(hex) >= 20 ? ethers.getAddress(ethers.dataSlice(hex, ethers.dataLength(hex) - 20)) : null);
const remoteOn = (chain, hex) => {
  if (!hex || hex === "0x") return null;
  if (isSol(chain)) return ethers.dataLength(hex) === 32 ? solFrom32(hex) : null;
  return lastAddr(hex);
};

// Solana CCIP pool chain config ["ccip_tokenpool_chainconfig", selector LE, mint]:
//   disc 8 | pool_addresses Vec<Vec<u8>> | token_address Vec<u8> | decimals u8 | …
async function solanaCcipRemote(poolState, mint, sel) {
  const state = await solAccount(poolState);
  if (!state) throw new Error(`CCIP: Solana pool ${short(poolState)} not found`);
  const s = Buffer.alloc(8);
  s.writeBigUInt64LE(BigInt(sel));
  const info = await solAccount(pda([Buffer.from("ccip_tokenpool_chainconfig"), s, new PublicKey(mint).toBuffer()], state.owner.toBase58()));
  if (!info) return null;
  const d = info.data;
  let o = 8;
  const n = d.readUInt32LE(o); o += 4;
  const pools = [];
  for (let i = 0; i < n; i++) { const len = d.readUInt32LE(o); o += 4; pools.push("0x" + d.subarray(o, o + len).toString("hex")); o += len; }
  const len = d.readUInt32LE(o); o += 4;
  return { pools, token: "0x" + d.subarray(o, o + len).toString("hex") };
}

const TAR = new ethers.Interface(["function getPool(address) view returns (address)"]);
async function activeCcipPool(side, token) {
  if (isSol(side.chain)) return null;
  const { registryByChain } = await loadCcipChains();
  const reg = registryByChain?.get(ccipKey(side.chain));
  if (!reg) return null;
  const [pool] = await multicall(await evm(side.chain), [{ target: reg, iface: TAR, fn: "getPool", args: [token] }]);
  return pool && pool !== ethers.ZeroAddress ? pool : null;
}

async function ccipLane(A, pool, B, { symbol } = {}) {
  const { selByChain } = await loadCcipChains();
  const selA = selByChain.get(ccipKey(A.chain));
  const selB = selByChain.get(ccipKey(B.chain));
  if (selA == null || selB == null) throw new Error(`CCIP: chain selector unknown for ${selA == null ? A.name : B.name}`);
  const ev = [];
  let aToken, remoteToken = null, remotePool = null, aToB;
  if (isSol(A.chain)) {
    aToken = A.token;
    const r = await solanaCcipRemote(pool, A.token, selB);
    aToB = !!r;
    if (r) { remoteToken = r.token; remotePool = r.pools[0] || null; }
    ev.push(`Solana CCIP pool ${pool}: chain config for ${B.name} ${r ? `remote token ${r.token}` : "not set"}`);
  } else {
    const p = await evm(A.chain);
    const [tok, tv, chains, rTok, rPools, rPool] = await multicall(p, [
      { target: pool, iface: CCIP, fn: "getToken" },
      { target: pool, iface: CCIP, fn: "typeAndVersion" },
      { target: pool, iface: CCIP, fn: "getSupportedChains" },
      { target: pool, iface: CCIP, fn: "getRemoteToken", args: [selB] },
      { target: pool, iface: CCIP, fn: "getRemotePools", args: [selB] },
      { target: pool, iface: CCIP, fn: "getRemotePool", args: [selB] },
    ]);
    if (tok == null || chains == null) {
      if (await noCode(p, pool)) {
        ev.push(`${A.name}: no contract at ${pool}`);
        return { aContract: pool, aToken: null, bContract: null, bToken: null, aToB: false, bToA: null, evidence: ev };
      }
      throw new Error(`CCIP: pool ${short(pool)} on ${A.name} unreadable`);
    }
    aToken = tok;
    // The router only uses the token's pool in the TokenAdminRegistry (v1.5+): an old pool is no route
    const active = await activeCcipPool(A, tok);
    if (active && lc(active) !== lc(pool)) {
      ev.push(`${A.name} CCIP pool ${pool}: not the active pool (TokenAdminRegistry -> ${active})`);
      return { aContract: pool, aToken, bContract: null, bToken: null, aToB: false, bToA: null, evidence: ev };
    }
    aToB = [...chains].map((x) => BigInt(x)).includes(BigInt(selB));
    remoteToken = rTok && rTok !== "0x" ? rTok : null;
    const pools = rPools ? [...rPools] : [];
    remotePool = pools[0] || (rPool && rPool !== "0x" ? rPool : null);
    ev.push(`${A.name} CCIP pool ${pool} (${tv || "?"}): getToken() ${tok}, ${B.name} ${aToB ? "supported" : "not supported"}${remoteToken ? `, getRemoteToken ${remoteToken}` : ""}${pools.length ? `, remote pools ${pools.map((x) => remoteOn(B.chain, x)).join(" ")}` : ""}`);
  }
  if (!aToB) return { aContract: pool, aToken, bContract: null, bToken: null, aToB: false, bToA: null, evidence: ev };

  let bToken = remoteOn(B.chain, remoteToken);
  let bPool = remoteOn(B.chain, remotePool);
  // Pools before v1.5 keep no remote token: the CCIP directory names it, both pools confirm on-chain
  if (!bToken || !bPool) {
    const dir = symbol ? await loadCcipToken(symbol).catch(() => ({})) : {};
    const e = dir[ccipKey(B.chain)];
    const mine = dir[ccipKey(A.chain)];
    if (e && mine && sameToken(A.chain, mine.tokenAddress, aToken)) {
      bToken = bToken || e.tokenAddress;
      bPool = bPool || e.pool?.address || null;
      ev.push(`CCIP directory (${symbol}): ${B.name} token ${e.tokenAddress}, pool ${e.pool?.address || "?"}`);
    }
  }
  if (!bToken) throw new Error(`CCIP: remote token for ${B.name} not readable from pool ${short(pool)} (old pool, not in directory)`);
  // Arrivals are credited by the destination's active pool for that token
  const activeB = await activeCcipPool(B, bToken);
  if (activeB) bPool = activeB;
  let bToA = null;
  if (bPool) {
    if (isSol(B.chain)) {
      const r = await solanaCcipRemote(bPool, bToken, selA).catch(() => undefined);
      bToA = r ? true : r === null ? false : null;
    } else {
      const pB = await evm(B.chain);
      const [bTok, bChains] = await multicall(pB, [
        { target: bPool, iface: CCIP, fn: "getToken" },
        { target: bPool, iface: CCIP, fn: "getSupportedChains" },
      ]);
      if (bTok != null && !sameToken(B.chain, bTok, bToken)) throw new Error(`CCIP: ${B.name} pool ${short(bPool)} handles ${bTok}, not ${bToken}`);
      bToA = bChains ? [...bChains].map((x) => BigInt(x)).includes(BigInt(selA)) : null;
      ev.push(`${B.name} CCIP pool ${bPool}: getToken() ${bTok}, ${A.name} ${bToA ? "supported" : bToA === false ? "not supported" : "unreadable"}`);
    }
  }
  return { aContract: pool, aToken, bContract: bPool, bToken, aToB: true, bToA, evidence: ev };
}

const HL = new ethers.Interface([
  "function routers(uint32) view returns (bytes32)",
  "function wrappedToken() view returns (address)",
  "function mailbox() view returns (address)",
  "function token() view returns (address)",
]);
const hlDomain = (chain) => (isSol(chain) ? HYPERLANE_SOLANA_DOMAIN : Number(chain));

// Sealevel warp route program: synthetic mint PDA, or collateral escrow token account (mint at 0..32)
async function hlSolanaToken(program) {
  const seed = (x) => ["hyperlane_token", "-", x].map((s) => Buffer.from(s));
  const mintPda = pda(seed("mint"), program);
  const m = await solAccount(mintPda);
  if (m && TOKEN_PROGRAMS.has(m.owner.toBase58())) return { token: mintPda.toBase58(), kind: "synthetic" };
  const esc = await solAccount(pda(seed("escrow"), program));
  if (esc && TOKEN_PROGRAMS.has(esc.owner.toBase58())) return { token: new PublicKey(esc.data.subarray(0, 32)).toBase58(), kind: "collateral" };
  return null;
}

async function hyperlaneLane(A, router, B) {
  const ev = [];
  if (isSol(A.chain)) {
    // Sealevel: remote routers live in a Borsh HashMap we don't parse — take the registry's
    // connection and prove it from the EVM router (it must have this program enrolled)
    const t = await hlSolanaToken(router);
    if (!t) throw new Error(`Hyperlane: Solana program ${short(router)} has no token PDA`);
    const entry = (await loadHyperlane()).find((x) => x.chainName === "solanamainnet" && x.addressOrDenom === router);
    // connections: "<protocol>|<chainName>|<address>"
    const conn = (entry?.connections || []).map((c) => c.split("|")).find(([, ch]) => ch === CHAINS[B.chain]?.hyperlane);
    ev.push(`Solana warp program ${router}: ${t.kind} token ${t.token}${conn ? `, registry connection ${conn[2]}` : ""}`);
    if (!conn) return { aContract: router, aToken: t.token, bContract: null, bToken: null, aToB: false, bToA: null, evidence: ev };
    const pB = await evm(B.chain);
    const bAddr = ethers.getAddress(conn[2]);
    const [wrapped, back] = await multicall(pB, [
      { target: bAddr, iface: HL, fn: "wrappedToken" },
      { target: bAddr, iface: HL, fn: "routers", args: [hlDomain(A.chain)] },
    ]);
    if (back == null) throw new Error(`Hyperlane: ${B.name} router ${short(bAddr)} unreadable`);
    const enrolled = lc(back) === solTo32(router);
    ev.push(`${B.name} router ${bAddr}: routers(${hlDomain(A.chain)}) ${back}${enrolled ? " = this program" : ""}`);
    // aToB from the Solana side is not read; the EVM side enrolment + registry stand for it
    return { aContract: router, aToken: t.token, bContract: bAddr, bToken: wrapped || bAddr, aToB: enrolled, bToA: enrolled, evidence: ev, partial: true };
  }
  const p = await evm(A.chain);
  const [remote, wrapped, tokenFn] = await multicall(p, [
    { target: router, iface: HL, fn: "routers", args: [hlDomain(B.chain)] },
    { target: router, iface: HL, fn: "wrappedToken" },
    { target: router, iface: HL, fn: "token" },
  ]);
  if (remote == null) throw new Error(`Hyperlane: routers() unreadable on ${short(router)} (${A.name})`);
  const aToken = wrapped || tokenFn || router;
  ev.push(`${A.name} warp router ${router}: token ${aToken}, routers(${hlDomain(B.chain)}) ${nonZero32(remote) ? remote : "not enrolled"}`);
  if (!nonZero32(remote)) return { aContract: router, aToken, bContract: null, bToken: null, aToB: false, bToA: null, evidence: ev };
  if (isSol(B.chain)) {
    const program = solFrom32(remote);
    const t = await hlSolanaToken(program);
    if (!t) throw new Error(`Hyperlane: Solana program ${short(program)} has no token PDA`);
    ev.push(`Solana warp program ${program}: ${t.kind} token ${t.token}`);
    return { aContract: router, aToken, bContract: program, bToken: t.token, aToB: true, bToA: null, evidence: ev };
  }
  const bAddr = evmFrom32(remote);
  const pB = await evm(B.chain);
  const [bWrapped, back, bTokenFn] = await multicall(pB, [
    { target: bAddr, iface: HL, fn: "wrappedToken" },
    { target: bAddr, iface: HL, fn: "routers", args: [hlDomain(A.chain)] },
    { target: bAddr, iface: HL, fn: "token" },
  ]);
  const bToken = bWrapped || bTokenFn || bAddr;
  ev.push(`${B.name} warp router ${bAddr}: token ${bToken}, routers(${hlDomain(A.chain)}) ${back || "unreadable"}`);
  return { aContract: router, aToken, bContract: bAddr, bToken, aToB: true, bToA: back == null ? null : lc(back) === pad32(router), evidence: ev };
}

// ─── Portal (Wormhole Token Bridge): deterministic pairing ───────────────────

const TB = new ethers.Interface([
  "function isWrappedAsset(address) view returns (bool)",
  "function wrappedAsset(uint16 tokenChainId, bytes32 tokenAddress) view returns (address)",
]);
const WRAPPED = new ethers.Interface([
  "function chainId() view returns (uint16)",
  "function nativeContract() view returns (bytes32)",
]);

async function portalOrigin(S) {
  if (isSol(S.chain)) {
    // Wrapped mints have a ["meta", mint] PDA: chain u16 LE | token_address [32] | decimals
    const meta = await solAccount(pda([Buffer.from("meta"), new PublicKey(S.token).toBuffer()], WH_SOLANA_TOKEN_BRIDGE));
    if (meta) return { wh: meta.data.readUInt16LE(0), addr32: "0x" + meta.data.subarray(2, 34).toString("hex"), wrapped: true };
    return { wh: 1, addr32: solTo32(S.token), wrapped: false };
  }
  const tb = CHAINS[S.chain].wormhole.tokenBridge;
  const p = await evm(S.chain);
  const [isW] = await multicall(p, [{ target: tb, iface: TB, fn: "isWrappedAsset", args: [S.token] }]);
  if (isW == null) throw new Error(`Portal: Token Bridge on ${S.name} unreadable`);
  if (!isW) return { wh: whId(S.chain), addr32: pad32(S.token), wrapped: false };
  const [oc, nc] = await multicall(p, [
    { target: S.token, iface: WRAPPED, fn: "chainId" },
    { target: S.token, iface: WRAPPED, fn: "nativeContract" },
  ]);
  if (oc == null || nc == null) throw new Error(`Portal: wrapped token ${short(S.token)} on ${S.name} unreadable`);
  return { wh: Number(oc), addr32: lc(nc), wrapped: true };
}

// What a Portal transfer of S's token credits on chain D (null = no Portal pair: Portal's UI
// would route it through Mayan, a swap — not a bridge).
async function portalArrival(S, D) {
  const whD = whId(D.chain);
  if (!whId(S.chain) || !whD) return null;
  const o = await portalOrigin(S);
  const ev = [`${S.name} token ${S.token}: ${o.wrapped ? `Portal-wrapped, origin chain ${o.wh} ${o.addr32}` : "native (not Portal-wrapped)"}`];
  const origin = `${o.wh}:${lc(o.addr32)}`; // the Governor prices tokens by origin
  if (o.wh === whD) {
    const back = addrOn(D.chain, o.addr32);
    ev.push(`origin is ${D.name}: unlocks the original ${back}`);
    return { token: back, kind: "unwrap", origin, evidence: ev };
  }
  if (isSol(D.chain)) {
    const ch = u16be(o.wh);
    const mint = pda([Buffer.from("wrapped"), ch, ethers.getBytes(o.addr32)], WH_SOLANA_TOKEN_BRIDGE);
    const info = await solAccount(mint);
    ev.push(`Solana wrapped mint PDA ${mint.toBase58()} ${info ? "exists (attested)" : "not created (never attested)"}`);
    return info ? { token: mint.toBase58(), kind: "wrapped", origin, evidence: ev } : { token: null, evidence: ev };
  }
  const pD = await evm(D.chain);
  const [w] = await multicall(pD, [{ target: CHAINS[D.chain].wormhole.tokenBridge, iface: TB, fn: "wrappedAsset", args: [o.wh, o.addr32] }]);
  if (w == null) throw new Error(`Portal: Token Bridge on ${D.name} unreadable`);
  const real = w !== ethers.ZeroAddress;
  ev.push(`${D.name} Token Bridge wrappedAsset(${o.wh}, …) = ${real ? w : "0x0 (never attested)"}`);
  return real ? { token: w, kind: "wrapped", origin, evidence: ev } : { token: null, evidence: ev };
}

// ─── Side scans ──────────────────────────────────────────────────────────────

async function scanSide(S, { proxyBase, timeoutMs }) {
  const errors = [];
  if (isApt(S.chain)) return { state: null, errors }; // no detector on Aptos: its lanes come from the other side
  let state;
  try {
    state = await withTimeout(
      isSol(S.chain)
        ? scanSolanaToken({ mint: S.token, onState: () => {} })
        : scanToken({ token: S.token, chainId: S.chain, proxyBase, onState: () => {} }),
      timeoutMs, `${S.name} scan`,
    );
  } catch (e) {
    return { state: null, errors: [`${S.name} scan: ${errText(e)}`] };
  }
  for (const k of PROTOCOL_KEYS) {
    for (const e of [...new Set(state.protocols[k].errors)]) errors.push(`${S.name} ${k}: ${e}`);
  }
  if (state.meta.error) errors.push(`${S.name}: ${state.meta.error}`);
  // No holder source answered → lock-mode contracts (NTT lockers, adapters) may be missed
  // (the on-chain log scan answering "no data" = no recent activity, a clean empty answer)
  const logs = (state.meta.holderAttempts || []).find((a) => a.source === "On-chain logs");
  if (!isSol(S.chain) && !state.meta.holderSource && logs?.error !== "no data") {
    const why = (state.meta.holderAttempts || []).map((a) => `${a.source}: ${a.error}`).join("; ");
    errors.push(`${S.name}: holder discovery failed${why ? ` (${why})` : ""}`);
  }
  return { state, errors };
}

const findingsOf = (state, protocol) => (state?.protocols?.[protocol]?.findings || []).filter((f) => f.confidence === "high");
const detail = (f, key) => f.details?.find(([k]) => k === key)?.[1];

// Candidates (protocol + contract) from one side's findings
function candidates(state, side) {
  const out = [];
  const push = (protocol, address, finding) => {
    if (!address) return;
    if (!out.some((c) => c.protocol === protocol && sameToken(side.chain, c.address, address))) out.push({ protocol, address, finding });
  };
  for (const f of findingsOf(state, "LayerZero")) if (f.address && /OFT/.test(f.title)) push("LayerZero", f.address, f);
  for (const f of findingsOf(state, "Chainlink CCIP")) if (f.address && /pool/i.test(f.title)) push("CCIP", f.address, f);
  for (const f of findingsOf(state, "Wormhole")) if (f.address && /NTT Manager/.test(f.title)) push("Wormhole NTT", f.address, f);
  for (const f of findingsOf(state, "Hyperlane")) if (f.address) push("Hyperlane", f.address, f);
  return out;
}

// ─── Per-route extras: live limits and the destination credit check ─────────

// NTT stores limits as TrimmedAmount (u64 at ≤ 8 decimals): u64 max there = no limit
const nttNoLimit = (cap, decimals) => cap != null && BigInt(cap) >= UINT64_MAX * 10n ** BigInt(Math.max(0, (decimals ?? 18) - 8));
const toLimit = (row, decimals, unit, { ntt = false } = {}) => {
  if (!row) return null;
  if (ntt && nttNoLimit(row.capacity, decimals)) return null;
  if (row.usd) return row.capacityUsd && row.availableUsd != null ? { available: String(row.availableUsd), capacity: String(row.capacityUsd), unit: "USD" } : null;
  let available = row.available ?? null;
  let capacity = row.capacity ?? null;
  if (row.inbound?.capacity != null && (available == null || row.inbound.available < available)) {
    available = row.inbound.available;
    capacity = row.inbound.capacity;
  }
  if (capacity == null && available == null) return null;
  if (capacity != null && capacity >= UINT64_MAX * 10n ** 12n) return null;
  return { available: fmtUnits(available, decimals), capacity: fmtUnits(capacity, decimals), unit };
};
const okOf = (status) => (status === "ok" ? true : status === "blocked" ? false : null);

async function enrich(route, ctx) {
  const { S, D, srcDecimals, srcSymbol, lane } = ctx;
  const unit = srcSymbol || "token";
  const lim = (args) => withTimeout(readLimits({ decimals: srcDecimals, ...args }), 60000, "limits");
  try {
    if (route.protocol === "LayerZero" && lane.v1) {
      route.evidence.push("LayerZero v1 OFT: limits / destination credit not read (v2 only)");
    } else if (route.protocol === "LayerZero") {
      const finding = { title: "OFT", address: route.srcContract, confidence: "high", details: [] };
      const r = await lim({ kind: "lz", finding, token: S.token, chainId: S.chain });
      const row = (r.rows || []).find((x) => x.route === `→ ${D.name}`);
      if (row) {
        route.limit = toLimit(row, srcDecimals, unit);
        route.deliveryOk = row.status === "blocked" ? false : okOf(row.delivery?.status);
        if (row.note) route.evidence.push(`limits: ${row.note}`);
        if (row.delivery?.note) route.evidence.push(`destination credit: ${row.delivery.status}${row.delivery.note ? ` — ${row.delivery.note}` : ""}`);
        if (row.stuck) {
          // Messages on this lane stopped being delivered (LayerZero Scan): row.status is "blocked", so deliveryOk is false
          route.stuck = row.stuck;
          route.evidence.push(`${stuckText(row.stuck)} — stuck tx: ${row.stuck.url}`);
        }
      }
    } else if (route.protocol === "CCIP") {
      const { nameBySel, selByChain } = await loadCcipChains();
      const name = nameBySel.get(String(selByChain.get(ccipKey(D.chain))));
      const finding = { title: "Token pool", address: route.srcContract, confidence: "high", details: srcSymbol ? [["Symbol", srcSymbol]] : [] };
      const r = await lim({ kind: "ccip", finding, token: S.token, chainId: S.chain });
      const row = (r.rows || []).find((x) => x.route === `⇄ ${name}`);
      if (row) {
        route.limit = toLimit(row, srcDecimals, unit);
        const st = [row.delivery?.status, row.sendPool?.status === "low" ? "ok" : row.sendPool?.status].filter(Boolean);
        route.deliveryOk = st.includes("blocked") ? false : st.includes("unknown") ? null : st.length ? true : null;
        if (row.sendPool) route.evidence.push(`${D.name} pool holds ${fmtUnits(row.sendPool.held, srcDecimals)} (${row.sendPool.status})`);
        if (row.delivery?.note) route.evidence.push(`destination credit: ${row.delivery.note}`);
        if (row.note) route.evidence.push(`limits: ${row.note}`);
      }
    } else if (route.protocol === "Wormhole NTT") {
      if (isSol(D.chain)) {
        const cfg = lane.bNtt;
        const auth = pda([Buffer.from("token_authority")], route.dstContract).toBase58();
        const m = await solanaMintAuthorityCheck(sol().connection, route.dstToken, auth);
        if (m.status === "ok") route.deliveryOk = !cfg?.paused;
        else {
          const cust = cfg?.custody ? await solAccount(cfg.custody) : null;
          const held = cust && cust.data.length >= 72 ? cust.data.readBigUInt64LE(64) : null;
          route.deliveryOk = cfg?.paused ? false : held == null ? null : held > 0n;
          route.evidence.push(`Solana custody ${cfg?.custody} holds ${held ?? "?"} (raw)`);
        }
        route.evidence.push(`Solana mint authority: ${m.note || m.status}`);
      } else {
        const pD = await evm(D.chain);
        const [mode, dDec] = await multicall(pD, [
          { target: route.dstContract, iface: NTT, fn: "getMode" },
          { target: route.dstToken, iface: ERC20, fn: "decimals" },
        ]);
        const d = await safeSimulateCredit(pD, {
          token: route.dstToken, spender: route.dstContract, amount: 10n ** BigInt(dDec ?? 18), mode: Number(mode) === 1 ? "mint" : "release",
        });
        route.deliveryOk = okOf(d.status);
        route.evidence.push(`destination credit (${d.mode || "?"}) simulated: ${d.status}${d.note ? ` — ${d.note}` : ""}`);
      }
      if (!isSol(S.chain)) {
        const r = await lim({ kind: "ntt", finding: { title: "NTT Manager", address: route.srcContract }, token: S.token, chainId: S.chain });
        route.limit = toLimit((r.rows || []).find((x) => x.route.startsWith("→ all chains")), srcDecimals, unit, { ntt: true });
      } else {
        // From Solana: the EVM manager's inbound limit for Solana, in the EVM token's decimals
        const [dDec] = await multicall(await evm(D.chain), [{ target: route.dstToken, iface: ERC20, fn: "decimals" }]);
        const dd = dDec != null ? Number(dDec) : 18;
        const r = await lim({ kind: "ntt", finding: { title: "NTT Manager", address: route.dstContract }, token: route.dstToken, chainId: D.chain, decimals: dd });
        route.limit = toLimit((r.rows || []).find((x) => x.route === "← Solana"), dd, unit, { ntt: true });
      }
    } else if (route.protocol === "Wormhole Portal") {
      const r = await lim({ kind: "portal", finding: { title: "Portal", details: [] }, token: S.token, chainId: S.chain, origin: lane.origin });
      if (!(r.notes || []).some((n) => /not on the Governor/.test(n))) {
        const row = (r.rows || [])[0];
        route.limit = toLimit(row, srcDecimals, unit);
        if (row?.status) route.limitStatus = row.status; // ok | low | blocked | unknown, from the live guardians
        if (row?.note) route.evidence.push(`Governor: ${row.note}`);
      }
      if (lane.kind === "wrapped") {
        route.deliveryOk = true;
        route.evidence.push("Token Bridge mints its own wrapped asset");
      } else if (!isSol(D.chain)) {
        const pD = await evm(D.chain);
        const [bal] = await multicall(pD, [{ target: route.dstToken, iface: ERC20, fn: "balanceOf", args: [CHAINS[D.chain].wormhole.tokenBridge] }]);
        route.deliveryOk = bal == null ? null : BigInt(bal) > 0n;
        route.evidence.push(`${D.name} Token Bridge holds ${bal ?? "?"} (raw) of the original`);
      }
    } else if (route.protocol === "Hyperlane" && isSol(D.chain)) {
      const t = await hlSolanaToken(route.dstContract);
      if (t?.kind === "synthetic") {
        // Sealevel synthetic: the mint PDA is its own mint authority
        const m = await solanaMintAuthorityCheck(sol().connection, t.token, t.token);
        route.deliveryOk = okOf(m.status);
        route.evidence.push(`Solana synthetic mint authority: ${m.note || m.status}`);
      } else if (t?.kind === "collateral") {
        const esc = await solAccount(pda(["hyperlane_token", "-", "escrow"].map((x) => Buffer.from(x)), route.dstContract));
        const held = esc && esc.data.length >= 72 ? esc.data.readBigUInt64LE(64) : null;
        route.deliveryOk = held == null ? null : held > 0n;
        route.evidence.push(`Solana collateral escrow holds ${held ?? "?"} (raw)`);
      }
    } else if (route.protocol === "Hyperlane" && !isSol(S.chain)) {
      const r = await lim({ kind: "hyperlane", finding: { address: route.srcContract }, token: S.token, chainId: S.chain });
      route.limit = toLimit((r.rows || []).find((x) => x.dir === "out"), srcDecimals, unit);
      if (!isSol(D.chain) && !sameToken(D.chain, route.dstToken, route.dstContract)) {
        // collateral router on the destination pays from what it holds
        const pD = await evm(D.chain);
        const [bal] = await multicall(pD, [{ target: route.dstToken, iface: ERC20, fn: "balanceOf", args: [route.dstContract] }]);
        route.deliveryOk = bal == null ? null : BigInt(bal) > 0n;
        route.evidence.push(`${D.name} collateral router holds ${bal ?? "?"} (raw)`);
      } else if (!isSol(D.chain)) route.deliveryOk = true; // synthetic: the router is the token and mints
    }
  } catch (e) {
    route.evidence.push(`limits/delivery not checked: ${errText(e)}`);
  }
}

// ─── Entry point ─────────────────────────────────────────────────────────────

const LANES = { LayerZero: lzLane, CCIP: ccipLane, "Wormhole NTT": nttLane, Hyperlane: hyperlaneLane };
const PROTOCOL_URL = {
  CCIP: "https://app.transporter.io/",
  "Wormhole NTT": "https://portalbridge.com/",
  "Wormhole Portal": "https://portalbridge.com/",
};

/**
 * scanBetween({ src, srcToken, dst, dstToken, proxyBase }) →
 *   { status, routes, scannedAt, errors, src, dst, ms }
 * proxyBase: api/holders base URL or a (slug, token, query) → JSON function (see holders.js).
 */
export async function scanBetween({ src, srcToken, dst, dstToken, proxyBase, sideTimeoutMs = 150000, laneTimeoutMs = 60000, onLog }) {
  const t0 = Date.now();
  const S = normalizeSide(src, srcToken);
  const D = normalizeSide(dst, dstToken);
  if (S.chain === D.chain) throw new Error("src and dst must be different chains");
  const errors = [];
  const routes = [];
  const log = onLog || (() => {});

  // Portal is read straight from the Token Bridges, in parallel with the scans
  const portal = withTimeout(portalArrival(S, D), laneTimeoutMs, "Portal").then(
    (v) => ({ v }), (e) => ({ e }));
  const [sSide, dSide] = await Promise.all([
    scanSide(S, { proxyBase, timeoutMs: sideTimeoutMs }),
    scanSide(D, { proxyBase, timeoutMs: sideTimeoutMs }),
  ]);
  errors.push(...sSide.errors, ...dSide.errors);
  log(`scans done in ${Date.now() - t0} ms`);

  const srcSymbol = sSide.state?.meta?.token?.symbol || dSide.state?.meta?.token?.symbol
    || Object.values(sSide.state?.protocols || {}).flatMap((p) => p.findings).map((f) => detail(f, "Symbol")).find(Boolean) || null;
  let srcDecimals = sSide.state?.meta?.token?.decimals ?? null;
  if (srcDecimals == null && !isSol(S.chain) && !isApt(S.chain)) {
    const [d] = await multicall(await evm(S.chain), [{ target: S.token, iface: ERC20, fn: "decimals" }]).catch(() => [null]);
    if (d != null) srcDecimals = Number(d);
  }

  const add = (r) => {
    const dup = routes.find((x) => x.protocol === r.protocol && lc(x.srcContract) === lc(r.srcContract) && lc(x.dstContract) === lc(r.dstContract));
    if (dup) {
      dup.evidence = [...new Set([...dup.evidence, ...r.evidence])];
      if (dup.twoWay == null) dup.twoWay = r.twoWay;
      return;
    }
    routes.push(r);
  };
  const route = (protocol, o) => ({
    protocol, detail: o.detail, srcContract: o.srcContract || null, dstContract: o.dstContract || null,
    dstToken: o.dstToken || null, deliversDstToken: sameToken(D.chain, o.dstToken, D.token),
    twoWay: o.twoWay ?? null, limit: null, deliveryOk: null, url: o.url || PROTOCOL_URL[protocol] || null,
    evidence: o.evidence || [], _lane: o.lane,
  });

  // Lanes from contracts found on either side
  const symbolOf = (f) => detail(f, "Symbol") || srcSymbol;
  const jobs = [];
  for (const [side, other, st, forward] of [[S, D, sSide.state, true], [D, S, dSide.state, false]]) {
    for (const c of candidates(st, side)) {
      if (c.protocol === "Wormhole NTT" && isSol(side.chain)) continue;
      jobs.push((async () => {
        try {
          const lane = await withTimeout(
            LANES[c.protocol](side, c.address, other, { symbol: symbolOf(c.finding) }),
            laneTimeoutMs, `${c.protocol} lane ${short(c.address)}`);
          if (!lane) return;
          if (!sameToken(side.chain, lane.aToken, side.token)) return; // contract for another token
          if (forward) {
            if (!lane.aToB) return; // no lane to dst from this contract
            add(route(c.protocol, {
              srcContract: lane.aContract, dstContract: lane.bContract, dstToken: lane.bToken, twoWay: lane.bToA,
              detail: `${c.protocol} ${short(lane.aContract)} (${S.name}) → ${short(lane.bContract)} (${D.name}) credits ${lane.bToken}`,
              evidence: lane.evidence, lane, url: urlFor(c, S),
            }));
          } else {
            // Contract on the destination: the route exists if its counterpart on src is wired to it
            if (!lane.bContract || !sameToken(other.chain, lane.bToken, S.token)) return;
            if (lane.bToA === false) return;
            add(route(c.protocol, {
              srcContract: lane.bContract, dstContract: lane.aContract, dstToken: lane.aToken, twoWay: lane.aToB,
              detail: `${c.protocol} ${short(lane.bContract)} (${S.name}) → ${short(lane.aContract)} (${D.name}) credits ${lane.aToken}${lane.bToA == null ? " (src-side wiring not readable)" : ""}`,
              evidence: lane.evidence, lane: { ...lane, bNtt: null }, url: null,
            }));
          }
        } catch (e) {
          errors.push(`${c.protocol} lane from ${side.name} ${short(c.address)}: ${errText(e)}`);
        }
      })());
    }
  }

  // Native bridges: the finding names the counterpart token on the other chain
  for (const [side, other, st, forward] of [[S, D, sSide.state, true], [D, S, dSide.state, false]]) {
    for (const f of findingsOf(st, "Native bridge")) {
      const counterpart = detail(f, `Token on ${other.name}`);
      if (!counterpart) continue;
      if (forward) {
        add(route("Native", {
          srcContract: f.address, dstContract: null, dstToken: counterpart, twoWay: true,
          detail: `${f.title}: ${S.name} ${short(S.token)} ↔ ${D.name} ${short(counterpart)}`, url: f.appUrl,
          evidence: [`${f.title} (${(f.sources || [f.source]).join(", ")}): token on ${other.name} ${counterpart}`],
        }));
      } else if (sameToken(other.chain, counterpart, S.token)) {
        add(route("Native", {
          srcContract: null, dstContract: f.address, dstToken: D.token, twoWay: true,
          detail: `${f.title}: ${S.name} ${short(S.token)} ↔ ${D.name} ${short(D.token)}`, url: f.appUrl,
          evidence: [`${f.title} on ${D.name} (${(f.sources || [f.source]).join(", ")}): token on ${S.name} ${counterpart}`],
        }));
      }
    }
  }
  await Promise.all(jobs);
  // Native routes seen from both sides describe the same pair
  const natives = routes.filter((r) => r.protocol === "Native");
  natives.slice(1).forEach((r) => {
    const first = natives.find((x) => x !== r && sameToken(D.chain, x.dstToken, r.dstToken));
    if (first && routes.indexOf(first) < routes.indexOf(r)) {
      first.evidence = [...new Set([...first.evidence, ...r.evidence])];
      first.dstContract = first.dstContract || r.dstContract;
      routes.splice(routes.indexOf(r), 1);
    }
  });

  const p = await portal;
  if (p.e) errors.push(`Wormhole Portal: ${errText(p.e)}`);
  else if (p.v?.token) {
    const srcTb = isSol(S.chain) ? WH_SOLANA_TOKEN_BRIDGE.toBase58() : CHAINS[S.chain].wormhole.tokenBridge;
    add(route("Wormhole Portal", {
      srcContract: srcTb, dstContract: isSol(D.chain) ? WH_SOLANA_TOKEN_BRIDGE.toBase58() : CHAINS[D.chain].wormhole.tokenBridge,
      dstToken: p.v.token, twoWay: true, lane: p.v,
      detail: `Portal Token Bridge: ${S.name} ${short(S.token)} → ${p.v.kind === "unwrap" ? "original" : "Portal-wrapped"} ${p.v.token} on ${D.name}`,
      evidence: p.v.evidence,
    }));
  }

  // Limits + destination credit for every route (delivering ones matter; others are cheap to skip)
  await Promise.all(routes.filter((r) => r.deliversDstToken).map((r) =>
    enrich(r, { S, D, srcDecimals, srcSymbol, lane: r._lane || {} })));
  routes.forEach((r) => { delete r._lane; });
  routes.sort((a, b) => Number(b.deliversDstToken) - Number(a.deliversDstToken));

  const delivering = routes.filter((r) => r.deliversDstToken);
  // Aptos has no detector of its own (only lanes read from the other side): nothing found ≠ "no bridge"
  if (!delivering.length && (isApt(S.chain) || isApt(D.chain))) {
    errors.push("Aptos: no detector on the Aptos side (Aptos-native bridges are not scanned) — undecided, not 'none'");
  }
  const status = delivering.length ? "bridge" : errors.length ? "unknown" : "none";
  return {
    status,
    usable: delivering.some((r) => r.deliveryOk !== false),
    src: { chain: S.chain, token: S.token, symbol: srcSymbol, decimals: srcDecimals },
    dst: { chain: D.chain, token: D.token },
    routes,
    errors: [...new Set(errors)],
    scannedAt: new Date().toISOString(),
    ms: Date.now() - t0,
  };
}

function urlFor(c, S) {
  const link = c.finding?.bridgeLink;
  if (link) return `${SITE}${link}`;
  if (c.protocol === "LayerZero" && !isSol(S.chain)) return `${SITE}/bridge?oftadr=${c.address}&chainId=${S.chain}&auto=true`;
  return null;
}
