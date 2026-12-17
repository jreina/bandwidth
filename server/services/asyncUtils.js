// In-memory TTL cache with in-flight promise coalescing so concurrent callers
// share one upstream call and manual refreshes (`fresh: true`) bypass the cache.
export function createTtlCache(ttlMs) {
  const entries = new Map();  // key -> { value, expiresAt }
  const inflight = new Map(); // key -> Promise

  async function get(key, loader, { fresh = false } = {}) {
    const now = Date.now();
    if (!fresh) {
      const hit = entries.get(key);
      if (hit && hit.expiresAt > now) return hit.value;
      const pending = inflight.get(key);
      if (pending) return pending;
    }

    const run = Promise.resolve().then(loader).then(value => {
      entries.set(key, { value, expiresAt: Date.now() + ttlMs });
      return value;
    }).finally(() => {
      if (inflight.get(key) === run) inflight.delete(key);
    });

    inflight.set(key, run);
    return run;
  }

  function invalidate(key) {
    if (key === undefined) {
      entries.clear();
      inflight.clear();
    } else {
      entries.delete(key);
      inflight.delete(key);
    }
  }

  return { get, invalidate };
}

// Runs `fn` over `items` with at most `limit` concurrent executions, preserving order.
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}
