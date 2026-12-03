/* global BigInt */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ethers } from "ethers";
import { LogOut } from "lucide-react";
import useWallet from "../hooks/useWallet";
import Alert from "../components/Alert";
import { CHAINS, CHAIN_LIST, getRpcs, chainName, chainIdFromWormholeId } from "../lib/chains";
import { makeProvider } from "../lib/onchain";
import { fetchJson } from "../lib/http";

// Wormhole Portal Token Bridge, called directly: lock/burn on the source chain, guardians sign a VAA,
// the user redeems it on the destination (completeTransfer). The contracts take ANY ERC-20 to any
// chain the token is attested on; portalbridge.com's new UI only lists its own token list (NPC → Base
// shows "No supported destination tokens" while 50+ NPC redeems a week go through these contracts).
// No relayer: the redeem is a second wallet transaction, paid in the destination chain's gas.
const WH_API = "https://api.wormholescan.io/api/v1";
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
const PORTAL_CHAINS = CHAIN_LIST.filter((c) => c.wormhole);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const txUrl = (chainId, h) => `${(CHAINS[chainId]?.explorer || "").replace(/\/$/, "")}/tx/${h}`;
const pad32 = (a) => ethers.zeroPadValue(ethers.getAddress(a), 32);
const emitterHex = (tokenBridge) => pad32(tokenBridge).slice(2).toLowerCase();
const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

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

// Where the token is from, and what the destination Token Bridge hands out for it
export async function resolveRoute({ srcChainId, token, dstChainId }) {
  const src = CHAINS[srcChainId], dst = CHAINS[dstChainId];
  if (!src?.wormhole || !dst?.wormhole) throw new Error("chain without a Portal Token Bridge");
  const p = readProvider(srcChainId);
  const tb = new ethers.Contract(src.wormhole.tokenBridge, TB, p);
  const erc = new ethers.Contract(token, ERC20, p);
  const [isWrapped, decimals, symbol] = await Promise.all([tb.isWrappedAsset(token), erc.decimals(), erc.symbol().catch(() => "?")]);
  let originChain = src.wormhole.chainId, originToken = pad32(token).toLowerCase();
  if (isWrapped) {
    const w = new ethers.Contract(token, WRAPPED, p);
    [originChain, originToken] = await Promise.all([w.chainId().then(Number), w.nativeContract().then((x) => x.toLowerCase())]);
  }
  let dstToken, kind;
  if (originChain === dst.wormhole.chainId) {
    dstToken = ethers.getAddress("0x" + originToken.slice(-40));
    kind = "unlock the original";
  } else {
    const dtb = new ethers.Contract(dst.wormhole.tokenBridge, TB, readProvider(dstChainId));
    dstToken = await dtb.wrappedAsset(originChain, originToken);
    kind = "mint the Portal-wrapped token";
  }
  if (!dstToken || dstToken === ethers.ZeroAddress) {
    const oc = chainIdFromWormholeId(originChain);
    throw new Error(`${symbol} is not attested on ${dst.name}: the Token Bridge there has no wrapped version of ${oc ? chainName(oc) : "chain " + originChain} ${"0x" + originToken.slice(-40)}. Nothing would be delivered.`);
  }
  return { isWrapped, originChain, originToken, decimals: Number(decimals), symbol, dstToken, kind };
}

// Governor: USD cap per source chain shared by every priced token; a single transfer above the big-tx size waits 24h
async function governor(srcChainId) {
  const whId = CHAINS[srcChainId]?.wormhole?.chainId;
  const j = await fetchJson(`${WH_API}/governor/limit`, { timeout: 20000 });
  const g = (j.data || []).find((x) => Number(x.chainId) === whId);
  return g ? { available: Number(g.availableNotional), limit: Number(g.notionalLimit), maxTx: Number(g.maxTransactionSize) } : null;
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
  const wallet = useWallet();
  const { address, connect, disconnect, switchChain, getSigner } = wallet;
  const q = useMemo(() => new URLSearchParams(window.location.search), []);
  const [srcChainId, setSrcChainId] = useState(Number(q.get("chainId")) || 1);
  const [dstChainId, setDstChainId] = useState(Number(q.get("dst")) || 8453);
  const [token, setToken] = useState(q.get("token") || "");
  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("1");
  const [route, setRoute] = useState(null);
  const [routeErr, setRouteErr] = useState(null);
  const [bal, setBal] = useState(null);
  const [gov, setGov] = useState(null);
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState(null);
  const [pending, setPending] = useState(loadPending);
  const [resumeTx, setResumeTx] = useState("");
  const [result, setResult] = useState(null);
  const [log, setLog] = useState([]);
  const logRef = useRef(null);
  const say = useCallback((m) => setLog((l) => [...l.slice(-300), `${new Date().toTimeString().slice(0, 8)} ${m}`]), []);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = 1e9; }, [log]);
  useEffect(() => { if (address && !recipient) setRecipient(address); }, [address, recipient]);
  useEffect(() => { if (srcChainId === dstChainId) setDstChainId(PORTAL_CHAINS.find((c) => c.id !== srcChainId)?.id); }, [srcChainId, dstChainId]);

  const src = CHAINS[srcChainId], dst = CHAINS[dstChainId];
  const onSrcChain = wallet.chainId === srcChainId;

  // route + balance follow the form
  useEffect(() => {
    setRoute(null); setRouteErr(null); setBal(null);
    if (!ethers.isAddress(token) || !src?.wormhole || !dst?.wormhole || srcChainId === dstChainId) return;
    let dead = false;
    resolveRoute({ srcChainId, token, dstChainId })
      .then((r) => { if (!dead) setRoute(r); })
      .catch((e) => { if (!dead) setRouteErr(e.shortMessage || e.message); });
    if (address) {
      new ethers.Contract(token, ERC20, readProvider(srcChainId)).balanceOf(address).then((b) => { if (!dead) setBal(b); }).catch(() => {});
    }
    return () => { dead = true; };
  }, [token, srcChainId, dstChainId, address, src, dst]);
  useEffect(() => { setGov(null); governor(srcChainId).then(setGov).catch(() => setGov(null)); }, [srcChainId]);

  const fail = (e) => { const msg = e.shortMessage || e.message || String(e); say("✗ " + msg); setAlert({ type: "error", message: msg }); };

  // ── step 2+3: wait for the guardians, redeem on the destination ──
  const redeem = useCallback(async (p) => {
    const dstC = CHAINS[p.dstChainId];
    const url = `${WH_API}/vaas/${CHAINS[p.srcChainId].wormhole.chainId}/${emitterHex(CHAINS[p.srcChainId].wormhole.tokenBridge)}/${p.sequence}`;
    say(`waiting for the guardians' signatures (${chainName(p.srcChainId)} finality: Ethereum ≈ 15 min, L2s a few min)…`);
    let vaa = null;
    for (let i = 0; i < 360 && !vaa; i++) {
      try {
        const j = await fetchJson(url, { timeout: 15000 });
        if (j?.data?.vaa) vaa = b64ToBytes(j.data.vaa);
      } catch (e) {
        if (!/404/.test(e.message) && i % 6 === 0) say(`  wormholescan: ${e.message.slice(0, 80)}`);
      }
      if (!vaa) { if (i % 12 === 11) say(`  still waiting (${(i + 1) * 10} s)`); await sleep(10000); }
    }
    if (!vaa) throw new Error("No VAA after 60 min. Keep this page's pending transfer and press Resume later.");
    say(`✓ VAA signed (${vaa.length} bytes) · https://wormholescan.io/#/tx/${p.tx}`);
    const hash = vaaHash(vaa);
    const dtb = new ethers.Contract(dstC.wormhole.tokenBridge, TB, readProvider(p.dstChainId));
    if (await dtb.isTransferCompleted(hash)) {
      say("already redeemed on " + dstC.name + " (someone relayed it)");
      savePending(null); setPending(null);
      setResult({ chainId: p.dstChainId, tx: null, note: "already redeemed" });
      return;
    }
    say(`switch the wallet to ${dstC.name} and confirm the redeem…`);
    const signer = await getSigner(p.dstChainId);
    const tx = await new ethers.Contract(dstC.wormhole.tokenBridge, TB, signer).completeTransfer(ethers.hexlify(vaa));
    say(`redeem ${txUrl(p.dstChainId, tx.hash)}`);
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error("redeem reverted: " + tx.hash);
    say(`✓ delivered on ${dstC.name}: ${p.amountText || ""} ${p.symbol || ""} → ${p.dstToken}`);
    savePending(null); setPending(null);
    setResult({ chainId: p.dstChainId, tx: tx.hash });
  }, [getSigner, say]);

  // ── step 1: lock / burn on the source chain ──
  const bridge = async () => {
    setBusy(true); setAlert(null); setResult(null);
    try {
      if (!route) throw new Error("route not resolved");
      if (!ethers.isAddress(recipient)) throw new Error("recipient address");
      let value = ethers.parseUnits(String(amount || "0"), route.decimals);
      const trimmed = trimDust(value, route.decimals);
      if (trimmed !== value) say(`amount trimmed to 8 decimals: ${ethers.formatUnits(trimmed, route.decimals)} ${route.symbol} (Token Bridge limit)`);
      value = trimmed;
      if (value <= 0n) throw new Error("amount too small");
      if (bal != null && bal < value) throw new Error(`wallet has ${ethers.formatUnits(bal, route.decimals)} ${route.symbol}`);
      const signer = await getSigner(srcChainId);
      const erc = new ethers.Contract(token, ERC20, signer);
      const tbAddr = src.wormhole.tokenBridge;
      if ((await erc.allowance(address, tbAddr)) < value) {
        const t = await erc.approve(tbAddr, value);
        say(`approve ${txUrl(srcChainId, t.hash)}`); await t.wait();
      }
      const nonce = Math.floor(Math.random() * 2 ** 32);
      const tb = new ethers.Contract(tbAddr, TB, signer);
      const t = await tb.transferTokens(token, value, dst.wormhole.chainId, pad32(recipient), 0, nonce);
      say(`transferTokens ${txUrl(srcChainId, t.hash)}`);
      const rc = await t.wait();
      if (rc.status !== 1) throw new Error("transfer reverted");
      const sequence = sequenceFromReceipt(rc, tbAddr);
      if (!sequence) throw new Error("no LogMessagePublished in the receipt (not a Token Bridge transfer?)");
      const p = { srcChainId, dstChainId, tx: t.hash, sequence, dstToken: route.dstToken, symbol: route.symbol, amountText: ethers.formatUnits(value, route.decimals), t: Date.now() };
      savePending(p); setPending(p);
      say(`✓ locked on ${src.name}, Wormhole sequence ${sequence}`);
      await redeem(p);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  // ── resume: a transfer sent earlier (this page's pending one, or any source tx hash) ──
  const resume = async (p) => {
    setBusy(true); setAlert(null); setResult(null);
    try {
      if (!p) {
        if (!/^0x[0-9a-fA-F]{64}$/.test(resumeTx)) throw new Error("paste the source transaction hash");
        const rc = await readProvider(srcChainId).getTransactionReceipt(resumeTx);
        if (!rc) throw new Error(`tx not found on ${src.name} (is the source chain right?)`);
        const sequence = sequenceFromReceipt(rc, src.wormhole.tokenBridge);
        if (!sequence) throw new Error("this tx published no Token Bridge message");
        p = { srcChainId, dstChainId, tx: resumeTx, sequence, t: Date.now() };
        savePending(p); setPending(p);
        say(`found Wormhole sequence ${sequence} in ${resumeTx.slice(0, 12)}…; destination taken from the form: ${dst.name}`);
      }
      await redeem(p);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const ready = !!(address && route && ethers.isAddress(recipient) && Number(amount) > 0);
  const input = "border-[1.5px] border-[var(--line-2)] bg-[var(--surface)] px-2 py-1.5 text-xs font-mono focus:outline-none focus:border-[var(--ink)] min-w-0";
  const select = "border-[1.5px] border-[var(--line-2)] bg-[var(--surface)] px-2 py-1.5 text-xs";
  const usd = (v) => "$" + Math.round(v).toLocaleString();

  return (
    <div className="flex items-start justify-center font-sans px-4 py-8">
      <div className="w-full max-w-[760px] flex flex-col gap-5">
        <div className="text-center flex flex-col items-center gap-2 pt-2">
          <h1 className="text-[24px] md:text-[32px] font-extrabold tracking-[0.08em] uppercase leading-tight text-gray-900">
            <span className="mark">Portal</span> · Token Bridge
          </h1>
          <p className="text-[12px] tracking-[0.14em] uppercase text-gray-500">
            Wormhole contracts called directly · any attested ERC-20 · you redeem on the destination (2 wallet txs)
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
              <button type="button" disabled={!address} onClick={() => resume(pending)} className="btn-primary px-3 h-8 text-xs disabled:opacity-50">Resume: wait for VAA + redeem</button>
              <button type="button" onClick={() => { savePending(null); setPending(null); }} className="btn-outline px-3 h-8 text-xs">Forget</button>
            </div>
          </section>
        )}

        {/* 1. source */}
        <section className="relative bg-white rounded-2xl p-5 space-y-3">
          <span className="tile-tab"><b>01</b>Send from</span>
          <div className="flex flex-wrap gap-2 items-center">
            <select className={select} value={srcChainId} onChange={(e) => setSrcChainId(Number(e.target.value))}>
              {PORTAL_CHAINS.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            {!address ? (
              <button type="button" onClick={() => connect("metamask")} className="btn-primary px-3 h-8 text-xs">Connect wallet</button>
            ) : (
              <span className="flex items-center gap-2 text-xs font-mono">
                {address.slice(0, 6)}…{address.slice(-4)}
                {!onSrcChain && <button type="button" onClick={() => switchChain(srcChainId).catch(fail)} className="btn-outline px-2 h-7 text-[11px]">Switch to {src?.name}</button>}
                <button type="button" onClick={disconnect} className="p-1 rounded hover:bg-red-100" title="Disconnect"><LogOut className="w-4 h-4 text-red-500" /></button>
              </span>
            )}
          </div>
          <input className={input + " w-full"} value={token} onChange={(e) => setToken(e.target.value.trim())} placeholder={`token contract on ${src?.name || "source"}`} spellCheck={false} />
          {route && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <Row k="Token" v={`${route.symbol} · ${route.decimals} decimals · ${route.isWrapped ? `Portal-wrapped, origin ${chainName(chainIdFromWormholeId(route.originChain)) || "chain " + route.originChain}` : "native on " + src.name}`} />
              <Row k="In wallet" v={bal != null ? ethers.formatUnits(bal, route.decimals) : "—"} />
              {gov && <Row k="Governor" v={`${usd(gov.available)} of ${usd(gov.limit)} left out of ${src.name} today · single tx above ${usd(gov.maxTx)} waits 24 h`} cls={gov.available <= 0 ? "text-[var(--down)]" : ""} />}
            </dl>
          )}
          {routeErr && <p className="text-xs text-[var(--down)]">{routeErr}</p>}
        </section>

        {/* 2. destination */}
        <section className="relative bg-white rounded-2xl p-5 space-y-3">
          <span className="tile-tab"><b>02</b>Receive on</span>
          <div className="flex flex-wrap gap-2 items-center">
            <select className={select} value={dstChainId} onChange={(e) => setDstChainId(Number(e.target.value))}>
              {PORTAL_CHAINS.filter((c) => c.id !== srcChainId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <input className={input + " flex-1"} value={recipient} onChange={(e) => setRecipient(e.target.value.trim())} placeholder="recipient address (defaults to your wallet)" spellCheck={false} />
          </div>
          {route && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <Row k="Delivers" v={<a className="underline" target="_blank" rel="noreferrer" href={`${dst.explorer}/token/${route.dstToken}`}>{route.dstToken}</a>} cls="text-[var(--up)]" />
              <Row k="How" v={`${dst.name} Token Bridge will ${route.kind} · redeem = your 2nd tx on ${dst.name} (gas in ${dst.nativeCurrency.symbol})`} />
            </dl>
          )}
          <p className="text-[11px] text-gray-500">Check that the delivered contract is the one your exchange / DEX trades. Solana destination: not here yet (use the Solana tab's tools or Portal itself).</p>
        </section>

        {/* 3. amount + go */}
        <section className="relative bg-white rounded-2xl p-5 space-y-3">
          <span className="tile-tab"><b>03</b>Amount</span>
          <div className="flex flex-wrap gap-2 items-center">
            <input className={input + " w-40"} value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
            <span className="text-xs">{route?.symbol || ""}</span>
            {bal != null && route && <button type="button" onClick={() => setAmount(ethers.formatUnits(trimDust(bal, route.decimals), route.decimals))} className="btn-outline px-2 h-7 text-[11px]">Max</button>}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || !ready} onClick={bridge} className="btn-primary px-4 h-10 text-sm disabled:opacity-50">
              {busy ? "Working…" : `Bridge ${src?.name || ""} → ${dst?.name || ""}`}
            </button>
          </div>
          <div className="flex flex-wrap gap-2 items-center pt-2 border-t border-[var(--line-2)]">
            <span className="text-[11px] text-gray-500">Sent already (Portal, Etherscan, this page)? paste the {src?.name} tx hash:</span>
            <input className={input + " flex-1"} value={resumeTx} onChange={(e) => setResumeTx(e.target.value.trim())} placeholder="0x…" spellCheck={false} />
            <button type="button" disabled={busy || !address} onClick={() => resume(null)} className="btn-outline px-3 h-8 text-xs disabled:opacity-50">Redeem on {dst?.name}</button>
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
