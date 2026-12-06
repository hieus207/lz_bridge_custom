// Is a LayerZero lane actually delivering? Every on-chain check (send library, quoteSend, peer,
// rate limits, the destination's credit) can pass while nothing arrives: delivery also needs every
// required DVN to verify each message off-chain. ApeCoin's adapter on Ethereum quoted and sent
// fine for days while one required DVN verified none of its messages, so 51 transfers to Solana
// sat undelivered. LayerZero Scan lists an OApp's recent messages with their status: a lane with
// old undelivered messages and none delivered since is reported as suspected blocked, with one
// stuck transaction to look at.
import { cached, fetchJson } from "./http";

const API = "https://scan.layerzero-api.com/v1";
const STUCK_AFTER_S = 60 * 60; // delivery normally takes minutes; an hour undelivered is not "still on its way"

export const lzScanTxUrl = (txHash) => `https://layerzeroscan.com/tx/${txHash}`;

const sentAt = (m) => Number(m?.source?.tx?.blockTimestamp) || 0;
const delivered = (m) => m?.status?.name === "DELIVERED";

// Names of the required DVNs that have not verified this message (empty when verification is done)
function waitingDvns(m) {
  const dvns = m?.verification?.dvn?.dvns || {};
  const cfg = m?.config?.inboundConfig || {};
  const names = new Map((cfg.requiredDVNs || []).map((a, i) => [String(a).toLowerCase(), (cfg.requiredDVNNames || [])[i]]));
  return Object.entries(dvns)
    .filter(([, v]) => v?.status !== "SUCCEEDED")
    .map(([addr]) => names.get(addr.toLowerCase()) || `${addr.slice(0, 8)}…`);
}

// messages (LayerZero Scan) sent from `srcEid` → Map(dstEid → { count, since, newest, txHash, url, reason })
// for the lanes suspected blocked:
//   · at least one message undelivered for over an hour, and
//   · nothing sent after the oldest of them has been delivered, and
//   · either several are stuck, or the stuck one is still waiting for verification
//     (a single message that was verified but not executed is that transfer's own problem, not the lane's)
export function stuckLanes(messages, srcEid, now = Date.now() / 1000) {
  const byDst = new Map();
  for (const m of messages || []) {
    if (Number(m?.pathway?.srcEid) !== Number(srcEid)) continue;
    const dst = Number(m.pathway.dstEid);
    if (!byDst.has(dst)) byDst.set(dst, []);
    byDst.get(dst).push(m);
  }
  const out = new Map();
  for (const [dst, ms] of byDst) {
    const stuck = ms.filter((m) => !delivered(m) && sentAt(m) && now - sentAt(m) > STUCK_AFTER_S).sort((a, b) => sentAt(a) - sentAt(b));
    if (!stuck.length) continue;
    const oldest = stuck[0];
    if (ms.some((m) => delivered(m) && sentAt(m) > sentAt(oldest))) continue; // the lane moved since: not blocked
    const waiting = waitingDvns(oldest);
    const unverified = oldest?.verification?.dvn?.status !== "SUCCEEDED";
    if (stuck.length < 2 && !unverified) continue;
    const txHash = oldest.source.tx.txHash;
    out.set(dst, {
      count: stuck.length,
      since: sentAt(oldest),
      newest: sentAt(stuck[stuck.length - 1]),
      txHash,
      url: lzScanTxUrl(txHash),
      reason: unverified
        ? (waiting.length ? `required DVN ${waiting.join(", ")} has not verified them` : "not verified by the DVNs")
        : (oldest?.status?.message || "verified but not executed"),
    });
  }
  return out;
}

// Recent messages of one OApp (EVM address or Solana OFT store), newest first. null when Scan is unreachable.
export const loadLzStuck = (srcEid, oapp) => cached(`lz-stuck:${srcEid}:${String(oapp).toLowerCase()}`, async () => {
  try {
    const j = await fetchJson(`${API}/messages/oapp/${srcEid}/${oapp}?limit=100`, { timeout: 15000 });
    return stuckLanes(j.data, srcEid);
  } catch {
    return null;
  }
});

const day = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
export const stuckText = (s) =>
  `Suspected blocked: at least ${s.count} transfer${s.count > 1 ? "s" : ""} sent since ${day(s.since)} still undelivered and none delivered after (${s.reason})`;
