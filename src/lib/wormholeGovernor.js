// Wormhole Governor state per source chain, from what the guardians report right now.
//
// Wormholescan's /governor/limit also returns an `availableNotional`, but it is computed over every
// guardian record it ever stored, including guardians that stopped reporting months ago. With 13
// such records it showed "$7.8M of $10M left" out of Ethereum while every reporting guardian had
// under $200 left and held ~100 transfers in its 24h queue. So only /governor/limit's configuration
// (cap, big-tx size) is used here; what is left comes from /governor/status, guardians that
// reported in the last 15 minutes only, median across them.
import { cached, fetchJson } from "./http";

const API = "https://api.wormholescan.io";
const LIVE_MS = 15 * 60 * 1000;

const lc = (s) => (typeof s === "string" ? s.toLowerCase() : "");
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
// Wormholescan timestamps are UTC, sometimes without a zone suffix
const utcMs = (t) => Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(t) ? t : `${t}Z`);

// status rows → Map(chainId → { remaining: number[], enqueued: number[] }) over guardians reporting now
export function liveByChain(status, now = Date.now()) {
  const out = new Map();
  for (const g of status || []) {
    const at = utcMs(String(g.updatedAt || ""));
    if (!(now - at <= LIVE_MS)) continue; // also drops unparsable dates
    for (const c of g.chains || []) {
      const id = Number(c.chainId);
      if (!out.has(id)) out.set(id, { remaining: [], enqueued: [] });
      const e = out.get(id);
      e.remaining.push(Number(c.remainingAvailableNotional) || 0);
      e.enqueued.push((c.emitters || []).reduce((n, em) => n + (Number(em.totalEnqueuedVaas) || 0), 0));
    }
  }
  return out;
}

// byChain: Map(chainId → { limit, maxTx, available, guardians, enqueued })
//   available is null when no guardian reported that chain recently: unknown, never a stale number.
// prices: Map("originChainId:originAddress32" → USD price) of the governed tokens, or null if unreadable.
export const loadGovernor = () => cached("wh-governor", async () => {
  const [limits, status, tokens] = await Promise.all([
    fetchJson(`${API}/api/v1/governor/limit`, { timeout: 20000 }),
    fetchJson(`${API}/api/v1/governor/status?pageSize=100`, { timeout: 20000 }).catch(() => null),
    fetchJson(`${API}/v1/governor/token_list`, { timeout: 20000 }).catch(() => null),
  ]);
  const live = liveByChain(status?.data);
  const byChain = new Map((limits.data || []).map((x) => {
    const id = Number(x.chainId);
    const l = live.get(id);
    return [id, {
      chainId: id,
      limit: Number(x.notionalLimit) || 0,
      maxTx: Number(x.maxTransactionSize) || null,
      available: l ? median(l.remaining) : null,
      guardians: l ? l.remaining.length : 0,
      enqueued: l ? Math.max(...l.enqueued) : 0,
    }];
  }));
  const prices = tokens ? new Map((tokens.entries || []).map((t) => [`${t.originChainId}:${lc(t.originAddress)}`, Number(t.price) || 0])) : null;
  return { byChain, prices };
});

// ok | low | blocked | unknown | unlimited. `usd` = the transfer's value at the Governor's own price, when known.
//   blocked: the transfer does not fit what is left (it waits in the queue, up to 24h), or under 1% of
//            the cap is left, which in practice is the leftover no real transfer fits in
//   low:     under 10% left
export function governorStatus(g, usd) {
  if (!g || !g.limit) return "unlimited";
  if (g.available == null) return "unknown";
  if (usd != null && (usd > g.available || (g.maxTx && usd > g.maxTx))) return "blocked";
  if (g.available * 100 < g.limit) return "blocked";
  if (g.available * 10 < g.limit) return "low";
  return "ok";
}
