/* global BigInt */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ethers } from "ethers";
import { PublicKey } from "@solana/web3.js";
import { LogOut } from "lucide-react";
import useWallet from "../hooks/useWallet";
import useSolanaWallet from "../hooks/useSolanaWallet";
import Alert from "../components/Alert";
import { CHAINS, CHAIN_LIST, getRpcs, chainName, chainIdFromWormholeId, SOLANA } from "../lib/chains";
import { makeProvider } from "../lib/onchain";
import { fetchJson } from "../lib/http";
import { loadGovernor, governorStatus } from "../lib/wormholeGovernor";
import {
  SOL_WH_CHAIN, solConnection, solEmitterHex, isSolAddress, toHex32, solTokenInfo, solWrappedMint, solAtaState, solCreateAta,
  solTransfer, solRedeem, solSequence, parseTransferVaa,
} from "../lib/portalSolana";

// Wormhole Portal Token Bridge, called directly: lock/burn on the source chain, guardians sign a VAA,
// the user redeems it on the destination. The contracts take ANY attested token to any chain;
// portalbridge.com's new UI only lists its own token list (NPC → Base shows "No supported destination
// tokens" while 50+ NPC redeems a week go through these contracts) and the legacy UI is gone.
// No relayer: the redeem is a second wallet transaction, paid in the destination chain's gas.
const WH_API = "https://api.wormholescan.io/api/v1";
const CG = "https://api.coingecko.com/api/v3";
const PENDING_KEY = "portal-pending";
const TB = new ethers.Interface([
  "function transferTokens(address token, uint256 amount, uint16 recipientChain, bytes32 recipient, uint256 arbiterFee, uint32 nonce) payable returns (uint64)",
  "function completeTransfer(bytes encodedVm)",
  "function isTransferCompleted(bytes32 hash) view returns (bool)",
  "function isWrappedAsset(address) view returns (bool)",
  "function wrappedAsset(uint16 tokenChainId, bytes32 tokenAddress) view returns (address)",
]);
const WRAPPED = ["function chainId() view returns (uint16)", "function nativeContract() view returns (bytes32)"];
const ERC20 = [
  "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)", "function decimals() view returns (uint8)", "function symbol() view returns (string)",
];
const LOG_PUBLISHED = ethers.id("LogMessagePublished(address,uint64,uint32,bytes,uint8)");
const PORTAL_CHAINS = [...CHAIN_LIST.filter((c) => c.wormhole), { id: SOLANA, name: "Solana", cgPlatform: "solana", explorer: "https://solscan.io", nativeCurrency: { symbol: "SOL" }, wormhole: { chainId: SOL_WH_CHAIN } }];
const chainOf = (id) => PORTAL_CHAINS.find((c) => c.id === id);
const whId = (id) => chainOf(id)?.wormhole.chainId;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const txUrl = (chainId, h) => (chainId === SOLANA ? `https://solscan.io/tx/${h}` : `${(CHAINS[chainId]?.explorer || "").replace(/\/$/, "")}/tx/${h}`);
const tokenUrl = (chainId, a) => (chainId === SOLANA ? `https://solscan.io/token/${a}` : `${CHAINS[chainId]?.explorer}/token/${a}`);
const pad32 = (a) => ethers.zeroPadValue(ethers.getAddress(a), 32);
const emitterHex = (tokenBridge) => pad32(tokenBridge).slice(2).toLowerCase();
const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const validAddr = (chainId, a) => (chainId === SOLANA ? isSolAddress(a) : ethers.isAddress(a));
const sameAddr = (a, b) => (a || "").toLowerCase() === (b || "").toLowerCase();

// Wormhole VAA: version(1) guardianSet(4) nSigs(1) sigs(66 each) body; the core bridge's vm.hash = keccak(keccak(body))
const vaaHash = (vaa) => ethers.keccak256(ethers.keccak256(vaa.subarray(6 + vaa[5] * 66)));
// The Token Bridge moves at most 8 decimals: the rest of the amount stays in the wallet
const trimDust = (amount, decimals) => (decimals > 8 ? amount - (amount % 10n ** BigInt(decimals - 8)) : amount);
const readProvider = (chainId) => makeProvider(getRpcs(chainId)[0], chainId);

// Sequence of the Wormhole message a Token Bridge transfer published (from the tx receipt)
export function sequenceFromReceipt(receipt, tokenBridge) {
  const want = pad32(tokenBridge).toLowerCase();
  for (const log of receipt.logs || []) {
    if (log.topics?.[0] !== LOG_PUBLISHED || (log.topics[1] || "").toLowerCase() !== want) continue;
    const [sequence] = ethers.AbiCoder.defaultAbiCoder().decode(["uint64", "uint32", "bytes", "uint8"], log.data);
    return sequence.toString();
  }
  return null;
}

// Where the token is from (its Wormhole origin), and what the destination Token Bridge hands out for it
export async function resolveRoute({ srcChainId, token, dstChainId }) {
  const src = chainOf(srcChainId), dst = chainOf(dstChainId);
  if (!src || !dst) throw new Error("chain without a Portal Token Bridge");
  if (srcChainId === dstChainId) throw new Error("same chain");
  let originChain, originToken, decimals, symbol, isWrapped;
  if (srcChainId === SOLANA) {
    const info = await solTokenInfo(solConnection(), token);
    decimals = info.decimals; symbol = "SPL"; isWrapped = !!info.wrapped;
    originChain = info.wrapped ? info.wrapped.chain : SOL_WH_CHAIN;
    originToken = info.wrapped ? info.wrapped.tokenAddress.toLowerCase() : toHex32(token);
  } else {
    const p = readProvider(srcChainId);
    const tb = new ethers.Contract(src.wormhole.tokenBridge, TB, p);
    const erc = new ethers.Contract(token, ERC20, p);
    [isWrapped, decimals, symbol] = await Promise.all([tb.isWrappedAsset(token), erc.decimals().then(Number), erc.symbol().catch(() => "?")]);
    originChain = src.wormhole.chainId; originToken = pad32(token).toLowerCase();
    if (isWrapped) {
      const w = new ethers.Contract(token, WRAPPED, p);
      [originChain, originToken] = await Promise.all([w.chainId().then(Number), w.nativeContract().then((x) => x.toLowerCase())]);
    }
  }
  const originChainId = chainIdFromWormholeId(originChain) || (originChain === SOL_WH_CHAIN ? SOLANA : null);
  const originLabel = `${originChainId ? chainName(originChainId) : "chain " + originChain} ${originChain === SOL_WH_CHAIN ? new PublicKey(Buffer.from(originToken.slice(2), "hex")).toBase58() : "0x" + originToken.slice(-40)}`;
  let dstToken, kind;
  if (originChain === dst.wormhole.chainId) {
    dstToken = dstChainId === SOLANA ? new PublicKey(Buffer.from(originToken.slice(2), "hex")).toBase58() : ethers.getAddress("0x" + originToken.slice(-40));
    kind = "unlock the original";
  } else if (dstChainId === SOLANA) {
    const w = await solWrappedMint(solConnection(), originChain, originToken);
    dstToken = w.exists ? w.mint : null;
    kind = "mint the Portal-wrapped SPL token";
  } else {
    const dtb = new ethers.Contract(dst.wormhole.tokenBridge, TB, readProvider(dstChainId));
    const w = await dtb.wrappedAsset(originChain, originToken);
    dstToken = w && w !== ethers.ZeroAddress ? w : null;
    kind = "mint the Portal-wrapped token";
  }
  if (!dstToken) throw new Error(`${symbol} is not attested on ${dst.name}: its Token Bridge has no wrapped version of ${originLabel}. Nothing would be delivered.`);
  return { isWrapped, originChain, originToken, originLabel, decimals, symbol, dstToken, kind };
}

// Governor: USD cap per source chain shared by every priced token; a single transfer above the big-tx size waits 24h
// What is left comes from the guardians reporting now (lib/wormholeGovernor), not Wormholescan's stale aggregate.
async function governor(srcChainId) {
  const { byChain, prices } = await loadGovernor();
  const g = byChain.get(whId(srcChainId));
  return g ? { ...g, prices } : null;
}

function Row({ k, v, cls = "" }) {
  return (
    <div className="contents">
      <dt className="text-gray-400 text-[10px] uppercase tracking-wider pt-px whitespace-nowrap">{k}</dt>
      <dd className={`font-mono text-xs break-all ${cls}`}>{v}</dd>
    </div>
  );
}

const loadPending = () => { try { return JSON.parse(localStorage.getItem(PENDING_KEY) || "null"); } catch { return null; } };
const savePending = (p) => { try { p ? localStorage.setItem(PENDING_KEY, JSON.stringify(p)) : localStorage.removeItem(PENDING_KEY); } catch { /* private mode */ } };

export default function Portal() {
  const evm = useWallet();
  const sol = useSolanaWallet();
  const q = useMemo(() => new URLSearchParams(window.location.search), []);
  const parseChain = (v, dflt) => (v === SOLANA ? SOLANA : Number(v) || dflt);
  const [srcChainId, setSrcChainId] = useState(parseChain(q.get("chainId"), 1));
  const [dstChainId, setDstChainId] = useState(parseChain(q.get("dst"), 8453));
  const [token, setToken] = useState(q.get("token") || "");
  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("1");
  const [route, setRoute] = useState(null);
  const [routeErr, setRouteErr] = useState(null);
  const [bal, setBal] = useState(null);
  const [ata, setAta] = useState(null); // destination Solana token account of the recipient
  const [gov, setGov] = useState(null);
  const [cgQuery, setCgQuery] = useState("");
  const [cgHits, setCgHits] = useState([]);
  const [coin, setCoin] = useState(null); // { id, name, symbol, platforms }
  const [check, setCheck] = useState(null); // [{ ok: true|false|null, text }]
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState(null);
  const [pending, setPending] = useState(loadPending);
  const [resumeTx, setResumeTx] = useState("");
  const [result, setResult] = useState(null);
  const [log, setLog] = useState([]);
  const logRef = useRef(null);
  const stopRef = useRef(false);          // "Stop waiting" while polling for the VAA
  const recipientTouched = useRef(false); // the user typed a recipient: never overwrite it
  const say = useCallback((m) => setLog((l) => [...l.slice(-300), `${new Date().toTimeString().slice(0, 8)} ${m}`]), []);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = 1e9; }, [log]);

  const src = chainOf(srcChainId), dst = chainOf(dstChainId);
  const srcIsSol = srcChainId === SOLANA, dstIsSol = dstChainId === SOLANA;
  const srcWallet = srcIsSol ? sol.address : evm.address;
  const dstWalletDefault = dstIsSol ? sol.address : evm.address;
  const formKey = `${srcChainId}|${token}|${dstChainId}`;
  useEffect(() => { if (dstWalletDefault && !recipientTouched.current) setRecipient(dstWalletDefault); }, [dstWalletDefault, dstChainId]);
  useEffect(() => { if (srcChainId === dstChainId) setDstChainId(PORTAL_CHAINS.find((c) => c.id !== srcChainId)?.id); }, [srcChainId, dstChainId]);
  // a picked coin follows the source chain
  useEffect(() => { if (coin) setToken(coin.platforms[src?.cgPlatform] || ""); }, [coin, src]);

  // route + balance follow the form
  useEffect(() => {
    setRoute(null); setRouteErr(null); setBal(null); setCheck(null);
    if (!validAddr(srcChainId, token) || !src || !dst || srcChainId === dstChainId) return;
    let dead = false;
    const key = `${srcChainId}|${token}|${dstChainId}`;
    resolveRoute({ srcChainId, token, dstChainId })
      .then((r) => { if (!dead) setRoute({ ...r, key }); })
      .catch((e) => { if (!dead) setRouteErr(e.shortMessage || e.message); });
    if (srcWallet) {
      const read = srcIsSol
        ? solAtaState(solConnection(), token, srcWallet).then((s) => s.amount)
        : new ethers.Contract(token, ERC20, readProvider(srcChainId)).balanceOf(srcWallet);
      read.then((b) => { if (!dead) setBal(b); }).catch(() => {});
    }
    return () => { dead = true; };
  }, [token, srcChainId, dstChainId, srcWallet, src, dst, srcIsSol]);
  useEffect(() => { setGov(null); governor(srcChainId).then(setGov).catch(() => setGov(null)); }, [srcChainId]);
  // Solana destination: the recipient's token account for the delivered mint must exist
  useEffect(() => {
    setAta(null);
    if (!dstIsSol || !route?.dstToken || !isSolAddress(recipient)) return;
    let dead = false;
    solAtaState(solConnection(), route.dstToken, recipient).then((s) => { if (!dead) setAta(s); }).catch(() => {});
    return () => { dead = true; };
  }, [dstIsSol, route, recipient]);

  const fail = (e) => { const msg = e.shortMessage || e.message || String(e); say("✗ " + msg); setAlert({ type: "error", message: msg }); };

  // ── coin list (CoinGecko) ──
  const searchCoins = async () => {
    try {
      const j = await fetchJson(`${CG}/search?query=${encodeURIComponent(cgQuery.trim())}`, { timeout: 15000 });
      setCgHits((j.coins || []).slice(0, 8));
    } catch (e) { fail(e); }
  };
  const pickCoin = async (hit) => {
    try {
      setCgHits([]);
      const j = await fetchJson(`${CG}/coins/${hit.id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`, { timeout: 15000 });
      const platforms = Object.fromEntries(Object.entries(j.platforms || {}).filter(([, v]) => v));
      setCoin({ id: j.id, name: j.name, symbol: (j.symbol || "").toUpperCase(), platforms });
      const chains = PORTAL_CHAINS.filter((c) => platforms[c.cgPlatform]).map((c) => c.name);
      say(`${j.name}: CoinGecko lists contracts on ${chains.join(", ") || "no supported chain"}`);
      if (!platforms[src?.cgPlatform]) setAlert({ type: "error", message: `${j.name} has no contract on ${src?.name} per CoinGecko` });
    } catch (e) { fail(e); }
  };

  // ── route check (no wallet needed) ──
  const runCheck = async () => {
    setBusy(true); setCheck(null);
    const lines = [];
    const add = (ok, text) => lines.push({ ok, text });
    try {
      const r = await resolveRoute({ srcChainId, token, dstChainId });
      setRoute({ ...r, key: formKey }); setRouteErr(null);
      add(true, `Token Bridge route exists: ${src.name} → ${dst.name} will ${r.kind} ${r.dstToken}`);
      const listed = coin?.platforms?.[dst.cgPlatform];
      if (coin && !listed) add(null, `CoinGecko lists no ${coin.symbol} contract on ${dst.name}: nothing to compare the delivered token with — check where it trades before sending`);
      else if (listed) add(sameAddr(listed, r.dstToken), sameAddr(listed, r.dstToken)
        ? `Delivered token = the ${coin.symbol} contract CoinGecko lists on ${dst.name} (what exchanges / DEXs trade)`
        : `MISMATCH: Portal delivers ${r.dstToken} but CoinGecko lists ${listed} on ${dst.name} — exchanges would not credit the Portal token`);
      if (dstIsSol) {
        if (!isSolAddress(recipient)) add(false, "Solana recipient missing");
        else {
          const s = await solAtaState(solConnection(), r.dstToken, recipient);
          setAta(s);
          add(s.exists, s.exists ? `Recipient token account exists (${s.uiAmount} held)` : "Recipient token account for this mint does not exist yet — create it below before sending");
        }
      } else if (!ethers.isAddress(recipient)) add(false, "EVM recipient missing");
      const g = await governor(srcChainId).catch(() => null);
      setGov(g);
      if (!g || g.available == null) add(null, "Governor limit not readable (no guardian reported this chain to Wormholescan in the last 15 min)");
      else {
        const fmt = (v) => "$" + Math.round(v).toLocaleString();
        const price = g.prices ? g.prices.get(`${r.originChain}:${r.originToken}`) : undefined;
        const left = `Governor out of ${src.name}: ${fmt(g.available)} of ${fmt(g.limit)} left${g.enqueued ? `, ${g.enqueued} transfers waiting in its queue` : ""}`;
        const mark = (st) => (st === "blocked" ? false : st === "low" ? null : true);
        if (g.prices && price === undefined) add(true, `${r.symbol} is not on the Governor's priced list: no USD cap applies to it (${left})`);
        else if (price > 0 && Number(amount) > 0) {
          const value = Number(amount) * price;
          add(mark(governorStatus(g, value)),
            value > g.available ? `${left}; your transfer is worth ${fmt(value)} at the Governor's price: it does NOT fit and would wait in the queue, up to 24 h`
              : g.maxTx && value > g.maxTx ? `Your transfer is worth ${fmt(value)}, above the ${fmt(g.maxTx)} big-transfer size: it waits 24 h whatever is left (${left})`
              : `${left}; your transfer is worth ${fmt(value)} at the Governor's price: it fits`);
        } else {
          add(mark(governorStatus(g)), `${left}; a single tx above ${fmt(g.maxTx || 0)} waits 24 h (no Governor price for this token: compare with your amount's USD value yourself)`);
        }
      }
      if (r.decimals > 8) add(null, `token has ${r.decimals} decimals: the bridge moves 8, the rest of the amount stays in the wallet`);
      if (bal != null && Number(amount) > 0) {
        const want = ethers.parseUnits(String(amount), r.decimals);
        add(bal >= want, bal >= want ? `Wallet holds enough (${ethers.formatUnits(bal, r.decimals)})` : `Wallet holds ${ethers.formatUnits(bal, r.decimals)} < ${amount}`);
      }
      add(null, `Redeem = your own tx on ${dst.name} (${dstIsSol ? "≈0.00002 SOL + rent of the posted VAA ≈0.01 SOL" : "gas in " + dst.nativeCurrency.symbol}); no relayer`);
    } catch (e) {
      add(false, e.shortMessage || e.message);
      setRouteErr(e.shortMessage || e.message);
    } finally {
      setCheck(lines); setBusy(false);
    }
  };

  // ── step 2+3: wait for the guardians, redeem on the destination ──
  const redeem = useCallback(async (p) => {
    if (!p.sequence) {
      if (p.srcChainId !== SOLANA) throw new Error("pending transfer has no sequence");
      p = { ...p, sequence: await solSequence(solConnection(), p.tx) };
      savePending(p); setPending(p);
      say(`Wormhole sequence ${p.sequence}`);
    }
    const emChain = whId(p.srcChainId);
    const emitter = p.srcChainId === SOLANA ? solEmitterHex() : emitterHex(CHAINS[p.srcChainId].wormhole.tokenBridge);
    const url = `${WH_API}/vaas/${emChain}/${emitter}/${p.sequence}`;
    say(`waiting for the guardians' signatures (${chainName(p.srcChainId)} finality: Ethereum ≈ 15 min, Solana / L2s a few min)…`);
    let vaa = null;
    for (let i = 0; i < 360 && !vaa; i++) {
      try {
        const j = await fetchJson(url, { timeout: 15000 });
        if (j?.data?.vaa) vaa = b64ToBytes(j.data.vaa);
      } catch (e) {
        if (!/404/.test(e.message) && i % 6 === 0) say(`  wormholescan: ${e.message.slice(0, 80)}`);
      }
      if (!vaa) {
        if (stopRef.current) throw new Error("stopped waiting; the transfer stays pending — press Resume later");
        if (i % 12 === 11) say(`  still waiting (${(i + 1) * 10} s)`);
        await sleep(10000);
      }
    }
    if (!vaa) throw new Error("No VAA after 60 min. Keep this page's pending transfer and press Resume later.");
    say(`✓ VAA signed (${vaa.length} bytes) · https://wormholescan.io/#/tx/${p.tx}`);
    // the VAA itself says where it delivers: never redeem on a chain the form happens to show
    const t = parseTransferVaa(vaa);
    if (t.toChain !== whId(p.dstChainId)) {
      const real = chainIdFromWormholeId(t.toChain) || (t.toChain === SOL_WH_CHAIN ? SOLANA : null);
      if (!real) throw new Error(`this transfer delivers to Wormhole chain ${t.toChain}, which this page does not support`);
      say(`VAA delivers to ${chainName(real)}, not ${chainName(p.dstChainId)}: redeeming on ${chainName(real)}`);
      p = { ...p, dstChainId: real }; savePending(p); setPending(p);
    }
    say(`VAA: ${t.amount.toString()} units (8 dp) → ${t.toChain === SOL_WH_CHAIN ? new PublicKey(t.to).toBase58() : "0x" + Buffer.from(t.to).toString("hex").slice(-40)}`);
    const dstC = chainOf(p.dstChainId);
    if (p.dstChainId === SOLANA) {
      if (!sol.signer) throw new Error("connect a Solana wallet (Phantom / Solflare / OKX) to redeem");
      const r = await solRedeem({ connection: solConnection(), wallet: sol.signer, vaa, say });
      if (r.already) say("already redeemed on Solana"); else say(`✓ delivered on Solana to token account ${r.to}: ${txUrl(SOLANA, r.signature)}`);
      savePending(null); setPending(null);
      setResult({ chainId: SOLANA, tx: r.signature || null, note: r.already ? "already redeemed" : null });
      return;
    }
    const hash = vaaHash(vaa);
    const dtb = new ethers.Contract(dstC.wormhole.tokenBridge, TB, readProvider(p.dstChainId));
    if (await dtb.isTransferCompleted(hash)) {
      say("already redeemed on " + dstC.name + " (someone relayed it)");
      savePending(null); setPending(null);
      setResult({ chainId: p.dstChainId, tx: null, note: "already redeemed" });
      return;
    }
    say(`switch the wallet to ${dstC.name} and confirm the redeem…`);
    const signer = await evm.getSigner(p.dstChainId);
    const tx = await new ethers.Contract(dstC.wormhole.tokenBridge, TB, signer).completeTransfer(ethers.hexlify(vaa));
    say(`redeem ${txUrl(p.dstChainId, tx.hash)}`);
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error("redeem reverted: " + tx.hash);
    say(`✓ delivered on ${dstC.name}: ${p.amountText || ""} ${p.symbol || ""} → ${p.dstToken}`);
    savePending(null); setPending(null);
    setResult({ chainId: p.dstChainId, tx: tx.hash });
  }, [evm, sol.signer, say]);

  // ── step 1: lock / burn on the source chain ──
  const bridge = async () => {
    setBusy(true); setAlert(null); setResult(null); stopRef.current = false;
    try {
      if (!route || route.key !== formKey) throw new Error("route not resolved for the current token / chains");
      if (!validAddr(dstChainId, recipient)) throw new Error("recipient address");
      let value = ethers.parseUnits(String(amount || "0"), route.decimals);
      const trimmed = trimDust(value, route.decimals);
      if (trimmed !== value) say(`amount trimmed to 8 decimals: ${ethers.formatUnits(trimmed, route.decimals)} ${route.symbol} (Token Bridge limit)`);
      value = trimmed;
      if (value <= 0n) throw new Error("amount too small");
      if (bal != null && bal < value) throw new Error(`wallet has ${ethers.formatUnits(bal, route.decimals)} ${route.symbol}`);
      // where the destination Token Bridge sends the tokens: an EVM address, or the recipient's Solana token account
      let target32;
      if (dstIsSol) {
        const s = await solAtaState(solConnection(), route.dstToken, recipient);
        if (!s.exists) throw new Error(`recipient token account ${s.ata} does not exist: create it first (button in step 02)`);
        target32 = toHex32(s.ata);
      } else target32 = pad32(recipient);
      let txHash, sequence;
      const amountText = ethers.formatUnits(value, route.decimals);
      if (srcIsSol) {
        if (!sol.signer) throw new Error("connect the Solana wallet");
        const r = await solTransfer({
          connection: solConnection(), wallet: sol.signer, mint: token, amount: value, targetChain: dst.wormhole.chainId, targetAddress32: target32,
          wrapped: route.isWrapped ? { chain: route.originChain, tokenAddress: route.originToken } : null,
          onSent: (sig) => {     // recorded the moment it is broadcast: a confirmation timeout must not lead to a second send
            say(`transfer sent ${txUrl(SOLANA, sig)}`);
            const p0 = { srcChainId, dstChainId, tx: sig, sequence: null, dstToken: route.dstToken, symbol: route.symbol, amountText, t: Date.now() };
            savePending(p0); setPending(p0);
          },
        });
        txHash = r.signature; sequence = r.sequence;
      } else {
        const signer = await evm.getSigner(srcChainId);
        const erc = new ethers.Contract(token, ERC20, signer);
        const tbAddr = src.wormhole.tokenBridge;
        if ((await erc.allowance(evm.address, tbAddr)) < value) {
          const t = await erc.approve(tbAddr, value);
          say(`approve ${txUrl(srcChainId, t.hash)}`); await t.wait();
        }
        const nonce = Math.floor(Math.random() * 2 ** 32);
        const t = await new ethers.Contract(tbAddr, TB, signer).transferTokens(token, value, dst.wormhole.chainId, target32, 0, nonce);
        say(`transferTokens ${txUrl(srcChainId, t.hash)}`);
        const rc = await t.wait();
        if (rc.status !== 1) throw new Error("transfer reverted");
        txHash = t.hash;
        sequence = sequenceFromReceipt(rc, tbAddr);
        if (!sequence) throw new Error("no LogMessagePublished in the receipt (not a Token Bridge transfer?)");
      }
      const p = { srcChainId, dstChainId, tx: txHash, sequence, dstToken: route.dstToken, symbol: route.symbol, amountText, t: Date.now() };
      savePending(p); setPending(p);
      say(`✓ sent from ${src.name}${sequence ? `, Wormhole sequence ${sequence}` : ""}`);
      await redeem(p);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  // ── resume: a transfer sent earlier (this page's pending one, or any source tx hash) ──
  const resume = async (p) => {
    setBusy(true); setAlert(null); setResult(null); stopRef.current = false;
    try {
      if (!p) {
        let sequence;
        if (srcIsSol) {
          sequence = await solSequence(solConnection(), resumeTx.trim());
        } else {
          if (!/^0x[0-9a-fA-F]{64}$/.test(resumeTx)) throw new Error("paste the source transaction hash");
          const rc = await readProvider(srcChainId).getTransactionReceipt(resumeTx);
          if (!rc) throw new Error(`tx not found on ${src.name} (is the source chain right?)`);
          sequence = sequenceFromReceipt(rc, src.wormhole.tokenBridge);
          if (!sequence) throw new Error("this tx published no Token Bridge message");
        }
        p = { srcChainId, dstChainId, tx: resumeTx.trim(), sequence, t: Date.now() };
        savePending(p); setPending(p);
        say(`found Wormhole sequence ${sequence}; destination taken from the form: ${dst.name}`);
      }
      await redeem(p);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const createAta = async () => {
    setBusy(true);
    try {
      if (!sol.signer) throw new Error("connect a Solana wallet first (it pays the ~0.002 SOL rent)");
      const sig = await solCreateAta(solConnection(), sol.signer, route.dstToken, recipient);
      say(`token account created ${txUrl(SOLANA, sig)}`);
      setAta(await solAtaState(solConnection(), route.dstToken, recipient));
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const ready = !!(srcWallet && route && route.key === formKey && validAddr(dstChainId, recipient) && Number(amount) > 0 && (!dstIsSol || ata?.exists));
  const input = "border-[1.5px] border-[var(--line-2)] bg-[var(--surface)] px-2 py-1.5 text-xs font-mono focus:outline-none focus:border-[var(--ink)] min-w-0";
  const select = "border-[1.5px] border-[var(--line-2)] bg-[var(--surface)] px-2 py-1.5 text-xs";
  const usd = (v) => "$" + Math.round(v).toLocaleString();
  // wallet pickers: EVM = MetaMask / OKX (useWallet), Solana = Phantom / Solflare / OKX (useSolanaWallet)
  const SolConnect = () => (
    <span className="flex gap-1">
      {[["phantom", "Phantom"], ["solflare", "Solflare"], ["okx", "OKX"]].map(([t, l]) => (
        <button key={t} type="button" onClick={() => sol.connect(t)} className="btn-primary px-3 h-8 text-xs">{l}</button>
      ))}
    </span>
  );
  const EvmConnect = () => (
    <span className="flex gap-1">
      {[["metamask", "MetaMask"], ["okx", "OKX"]].map(([t, l]) => (
        <button key={t} type="button" onClick={() => evm.connect(t)} className="btn-primary px-3 h-8 text-xs">{l}</button>
      ))}
    </span>
  );
  const WalletChip = ({ isSol }) => {
    const w = isSol ? sol : evm;
    if (!w.address) return isSol ? <SolConnect /> : <EvmConnect />;
    return (
      <span className="flex items-center gap-2 text-xs font-mono">
        {isSol ? "◎" : "⟠"} {w.walletType || ""} {w.address.slice(0, 6)}…{w.address.slice(-4)}
        {!isSol && evm.chainId !== srcChainId && !srcIsSol && <button type="button" onClick={() => evm.switchChain(srcChainId).catch(fail)} className="btn-outline px-2 h-7 text-[11px]">Switch to {src?.name}</button>}
        <button type="button" onClick={w.disconnect} className="p-1 rounded hover:bg-red-100" title="Disconnect"><LogOut className="w-4 h-4 text-red-500" /></button>
      </span>
    );
  };

  return (
    <div className="flex items-start justify-center font-sans px-4 py-8">
      <div className="w-full max-w-[760px] flex flex-col gap-5">
        <div className="text-center flex flex-col items-center gap-2 pt-2">
          <h1 className="text-[24px] md:text-[32px] font-extrabold tracking-[0.08em] uppercase leading-tight text-gray-900">
            <span className="mark">Portal</span> · Token Bridge
          </h1>
          <p className="text-[12px] tracking-[0.14em] uppercase text-gray-500">
            Wormhole contracts called directly · EVM &amp; Solana · any attested token · you redeem on the destination
          </p>
        </div>

        {alert && <Alert type={alert.type} message={alert.message} onClose={() => setAlert(null)} />}

        {pending && !busy && (
          <section className="relative bg-white rounded-2xl p-5 space-y-2 border-2 border-[var(--warn)]">
            <span className="tile-tab"><b>!</b>Unfinished transfer</span>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <Row k="Sent" v={<a className="underline" target="_blank" rel="noreferrer" href={txUrl(pending.srcChainId, pending.tx)}>{pending.tx}</a>} />
              <Row k="Route" v={`${chainName(pending.srcChainId)} → ${chainName(pending.dstChainId)} · sequence ${pending.sequence}${pending.amountText ? ` · ${pending.amountText} ${pending.symbol}` : ""}`} />
            </dl>
            <div className="flex gap-2">
              <button type="button" onClick={() => resume(pending)} className="btn-primary px-3 h-8 text-xs">Resume: wait for VAA + redeem</button>
              <button type="button" onClick={() => { savePending(null); setPending(null); }} className="btn-outline px-3 h-8 text-xs">Forget</button>
            </div>
          </section>
        )}

        {/* 0. coin list */}
        <section className="relative bg-white rounded-2xl p-5 space-y-3">
          <span className="tile-tab"><b>00</b>Coin</span>
          <div className="flex flex-wrap gap-2 items-center">
            <input className={input + " flex-1"} value={cgQuery} onChange={(e) => setCgQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && searchCoins()} placeholder="search CoinGecko: name or symbol (NPC, Non-Playable Coin…)" spellCheck={false} />
            <button type="button" onClick={searchCoins} className="btn-outline px-3 h-8 text-xs">Search</button>
            {coin && <span className="text-xs">{coin.name} ({coin.symbol})</span>}
          </div>
          {cgHits.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {cgHits.map((h) => <button key={h.id} type="button" onClick={() => pickCoin(h)} className="btn-outline px-2 h-7 text-[11px]">{h.name} · {h.symbol}</button>)}
            </div>
          )}
          {coin && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              {PORTAL_CHAINS.filter((c) => coin.platforms[c.cgPlatform]).map((c) => (
                <Row key={c.id} k={c.name} v={<a className="underline" target="_blank" rel="noreferrer" href={tokenUrl(c.id, coin.platforms[c.cgPlatform])}>{coin.platforms[c.cgPlatform]}</a>} />
              ))}
            </dl>
          )}
          <p className="text-[11px] text-gray-500">The route check compares what Portal delivers with the contract CoinGecko lists on the destination (the one exchanges credit).</p>
        </section>

        {/* 1. source */}
        <section className="relative bg-white rounded-2xl p-5 space-y-3">
          <span className="tile-tab"><b>01</b>Send from</span>
          <div className="flex flex-wrap gap-2 items-center">
            <select className={select} value={srcChainId} onChange={(e) => setSrcChainId(parseChain(e.target.value, 1))}>
              {PORTAL_CHAINS.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <WalletChip isSol={srcIsSol} />
          </div>
          <input className={input + " w-full"} value={token} onChange={(e) => { setToken(e.target.value.trim()); setCoin(null); }} placeholder={srcIsSol ? "SPL mint address" : `token contract on ${src?.name || "source"}`} spellCheck={false} />
          {route && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <Row k="Token" v={`${route.symbol} · ${route.decimals} decimals · ${route.isWrapped ? "Portal-wrapped, origin " + route.originLabel : "native on " + src.name}`} />
              <Row k="In wallet" v={bal != null ? ethers.formatUnits(bal, route.decimals) : "—"} />
              {gov && gov.available != null && <Row k="Governor" v={`${usd(gov.available)} of ${usd(gov.limit)} left out of ${src.name} now${gov.enqueued ? ` · ${gov.enqueued} transfers waiting in its queue` : ""} · single tx above ${usd(gov.maxTx || 0)} waits 24 h`} cls={governorStatus(gov) === "blocked" ? "text-[var(--down)]" : ""} />}
            </dl>
          )}
          {routeErr && <p className="text-xs text-[var(--down)]">{routeErr}</p>}
        </section>

        {/* 2. destination */}
        <section className="relative bg-white rounded-2xl p-5 space-y-3">
          <span className="tile-tab"><b>02</b>Receive on</span>
          <div className="flex flex-wrap gap-2 items-center">
            <select className={select} value={dstChainId} onChange={(e) => { setDstChainId(parseChain(e.target.value, 8453)); setRecipient(""); recipientTouched.current = false; }}>
              {PORTAL_CHAINS.filter((c) => c.id !== srcChainId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            {dstIsSol && !sol.address && <SolConnect />}
            {!dstIsSol && !evm.address && <EvmConnect />}
            <input className={input + " flex-1"} value={recipient} onChange={(e) => { recipientTouched.current = true; setRecipient(e.target.value.trim()); }} placeholder={dstIsSol ? "Solana wallet address" : "recipient address (defaults to your wallet)"} spellCheck={false} />
          </div>
          {route && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <Row k="Delivers" v={<a className="underline" target="_blank" rel="noreferrer" href={tokenUrl(dstChainId, route.dstToken)}>{route.dstToken}</a>} cls="text-[var(--up)]" />
              <Row k="How" v={`${dst.name} Token Bridge will ${route.kind} · redeem = your tx on ${dst.name}`} />
              {dstIsSol && ata && <Row k="Token account" v={ata.exists ? `${ata.ata} · exists (${ata.uiAmount} held)` : <span>{ata.ata} · MISSING <button type="button" disabled={busy || !sol.signer} onClick={createAta} className="btn-outline px-2 h-6 text-[11px] ml-2">Create (Solana wallet pays ~0.002 SOL)</button></span>} cls={ata.exists ? "text-[var(--up)]" : "text-[var(--down)]"} />}
            </dl>
          )}
          {coin && dst && (
            <p className="text-[11px] text-gray-500">CoinGecko lists {coin.symbol} on {dst.name}: {coin.platforms[dst.cgPlatform] || "nothing"}{route && coin.platforms[dst.cgPlatform] ? (sameAddr(coin.platforms[dst.cgPlatform], route.dstToken) ? " · same as delivered ✓" : " · DIFFERENT from what Portal delivers ⚠") : ""}</p>
          )}
        </section>

        {/* 3. amount + check + go */}
        <section className="relative bg-white rounded-2xl p-5 space-y-3">
          <span className="tile-tab"><b>03</b>Amount</span>
          <div className="flex flex-wrap gap-2 items-center">
            <input className={input + " w-40"} value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
            <span className="text-xs">{route?.symbol || ""}</span>
            {bal != null && route && <button type="button" onClick={() => setAmount(ethers.formatUnits(trimDust(bal, route.decimals), route.decimals))} className="btn-outline px-2 h-7 text-[11px]">Max</button>}
            <button type="button" disabled={busy || !validAddr(srcChainId, token)} onClick={runCheck} className="btn-outline px-3 h-8 text-xs disabled:opacity-50">Check route</button>
          </div>
          {check && (
            <ul className="text-xs space-y-1">
              {check.map((l, i) => <li key={i} className={l.ok === true ? "text-[var(--up)]" : l.ok === false ? "text-[var(--down)]" : "text-gray-500"}>{l.ok === true ? "✓" : l.ok === false ? "⛔" : "ℹ"} {l.text}</li>)}
              <li className={`font-bold ${check.some((l) => l.ok === false) ? "text-[var(--down)]" : "text-[var(--up)]"}`}>{check.some((l) => l.ok === false) ? "Route NOT ok — do not send" : "Route ok"}</li>
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || !ready} onClick={bridge} className="btn-primary px-4 h-10 text-sm disabled:opacity-50">
              {busy ? "Working…" : `Bridge ${src?.name || ""} → ${dst?.name || ""}`}
            </button>
            {busy && <button type="button" onClick={() => { stopRef.current = true; }} className="btn-outline px-3 h-10 text-sm">Stop waiting (keep pending)</button>}
          </div>
          <div className="flex flex-wrap gap-2 items-center pt-2 border-t border-[var(--line-2)]">
            <span className="text-[11px] text-gray-500">Sent already (Portal, explorer, this page)? paste the {src?.name} tx {srcIsSol ? "signature" : "hash"}:</span>
            <input className={input + " flex-1"} value={resumeTx} onChange={(e) => setResumeTx(e.target.value.trim())} placeholder={srcIsSol ? "signature" : "0x…"} spellCheck={false} />
            <button type="button" disabled={busy} onClick={() => resume(null)} className="btn-outline px-3 h-8 text-xs disabled:opacity-50">Redeem on {dst?.name}</button>
          </div>
          {result && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <Row k="Status" v={result.note || "delivered"} cls="text-[var(--up)]" />
              {result.tx && <Row k="Destination tx" v={<a className="underline" target="_blank" rel="noreferrer" href={txUrl(result.chainId, result.tx)}>{result.tx}</a>} />}
            </dl>
          )}
        </section>

        <section className="relative bg-white rounded-2xl p-5">
          <span className="tile-tab"><b>Log</b></span>
          <pre ref={logRef} className="mt-2 bg-[var(--ink)] text-gray-200 text-[11px] p-3 h-44 overflow-auto whitespace-pre-wrap">{log.join("\n")}</pre>
        </section>
      </div>
    </div>
  );
}
