// Fetch helpers: hard timeouts (a dead API must never hang the scan) and
// request de-duplication for the bridge registries.

const hostOf = (url) => {
  try { return new URL(url, window.location.href).host; } catch { return url; }
};

export async function fetchWithTimeout(url, { timeout = 15000, ...init } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (err.name === "AbortError") throw new Error(`Timeout after ${timeout / 1000}s: ${hostOf(url)}`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson(url, opts) {
  const resp = await fetchWithTimeout(url, opts);
  if (!resp.ok) throw new Error(`${hostOf(url)} HTTP ${resp.status}`);
  return resp.json();
}

const inflight = new Map(); // key -> promise
const kept = new Map(); // key -> { value, until } (only when a TTL is set)
let ttlMs = 0;

// A long-running process (the bridgescan service) keeps registry downloads for `ms` instead of
// refetching multi-MB lists for every scan. The website leaves it at 0.
export function setRegistryTtl(ms) {
  ttlMs = Math.max(0, Number(ms) || 0);
  kept.clear();
}

// Concurrent callers within one scan share a request; nothing is kept afterwards (TTL 0),
// so every scan reads the bridges' APIs fresh (a pair added minutes ago shows up).
export function cached(key, loader) {
  if (inflight.has(key)) return inflight.get(key);
  const hit = kept.get(key);
  if (hit && hit.until > Date.now()) return Promise.resolve(hit.value);
  const promise = loader()
    .then((value) => {
      if (ttlMs) kept.set(key, { value, until: Date.now() + ttlMs });
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}
