// Slows down sign-in attempts (from Zahlma). Failures count per account, per address and in total.
export function createLoginLimit({ perAccount = 5, perAddress = 20, total = 200, windowMs = 15 * 60 * 1000, now = Date.now } = {}) {
  const byAccount = new Map();
  const byAddress = new Map();
  let all = [];

  const prune = () => {
    const since = now() - windowMs;
    all = all.filter((t) => t > since);
    for (const map of [byAccount, byAddress]) {
      for (const [key, times] of map) {
        const kept = times.filter((t) => t > since);
        if (kept.length) map.set(key, kept); else map.delete(key);
      }
    }
  };
  const count = (map, key) => (key ? (map.get(key) || []).length : 0);
  const add = (map, key, t) => { if (key) map.set(key, [...(map.get(key) || []), t]); };

  return {
    blocked({ address, account } = {}) {
      prune();
      return all.length >= total || count(byAccount, account) >= perAccount || count(byAddress, address) >= perAddress;
    },
    fail({ address, account } = {}) {
      prune();
      const t = now();
      all.push(t);
      add(byAccount, account, t);
      add(byAddress, address, t);
    },
    succeed({ address, account } = {}) {
      byAccount.delete(account);
      byAddress.delete(address);
    },
    retryAfterSeconds: Math.ceil(windowMs / 1000),
  };
}
