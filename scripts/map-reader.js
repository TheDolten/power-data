const idPattern = /^16_\d{1,5}_\d{1,5}$/u;
const versionPattern = /^[a-f0-9]{24}$/u;
const prefix = 'power-map-v1:';

export function visibleChunks(bounds, zoom = 16) {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) return [];
  const [west, south, east, north] = bounds;
  // The dataset covers Dnipro and does not cross the antimeridian.
  if (west < -180 || east >= 180 || south < -85 || north > 85 || west > east || south > north || zoom !== 16) return [];
  const n = 2 ** zoom;
  const x = lon => Math.floor((lon + 180) / 360 * n);
  const y = lat => Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n);
  const left = x(west), right = x(east), top = y(north), bottom = y(south);
  if ((right - left + 1) * (bottom - top + 1) > 32) return [];
  const ids = [];
  for (let tx = left; tx <= right; tx++) for (let ty = top; ty <= bottom; ty++) ids.push(`${zoom}_${tx}_${ty}`);
  return ids;
}

export function cachedStatus(power, id, now = Date.now()) {
  const row = power?.[id];
  if (!row || !Number.isSafeInteger(row[1]) || row[1] <= now) return { s: 'gray' };
  if (row[2] === 1) return { s: 'gray', e: true };
  return ['red', 'yellow', 'green'].includes(row[0]) ? { s: row[0] } : { s: 'gray' };
}

// storage implements AsyncStorage's getItem/setItem methods, without a native dependency.
export function createMapReader({ databaseURL = 'https://light-app-f0b2e-default-rtdb.europe-west1.firebasedatabase.app/', storage, fetcher = fetch }) {
  const base = databaseURL.replace(/\/+$/u, '');
  const pending = new Map();
  let maintenance = Promise.resolve();

  async function stored(key) {
    try { return JSON.parse(await storage.getItem(prefix + key)); } catch { return null; }
  }

  async function store(key, value) {
    await storage.setItem(prefix + key, JSON.stringify(value)).catch(() => {});
  }

  async function retain(entries) {
    if (!storage.removeItem || !entries.length) return;
    const update = maintenance.then(async () => {
      const recent = await stored('recent');
      const keys = entries.flatMap(id => [`geo:${id}`, `power:${id}`]);
      const previous = Array.isArray(recent) ? recent.filter(key => /^(?:geo|power):16_\d{1,5}_\d{1,5}$/u.test(key)) : [];
      const order = [...new Set([...keys, ...previous])];
      await Promise.all(order.slice(96).map(key => storage.removeItem(prefix + key).catch(() => {})));
      await store('recent', order.slice(0, 96));
    });
    maintenance = update.catch(() => {});
    await maintenance;
  }

  async function get(path) {
    if (!pending.has(path)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5500);
      const network = Promise.resolve().then(() => fetcher(`${base}/${path}.json`, { signal: controller.signal })).then(response => {
        if (!response.ok) throw new Error('Map data unavailable');
        return response.json();
      }).finally(() => { clearTimeout(timer); pending.delete(path); });
      pending.set(path, network);
    }
    return pending.get(path);
  }

  async function manifest(localOnly) {
    const local = await stored('manifest');
    if (localOnly) return local;
    try {
      const version = await get('meta/version');
      if (!versionPattern.test(version)) return local;
      if (local?.version === version) return local;
      const remote = await get('meta');
      if (remote?.schema !== 1 || remote.chunkZoom !== 16 || !versionPattern.test(remote.version)) return local;
      await store('manifest', remote);
      return remote;
    } catch { return local; }
  }

  async function layer(kind, id, version, localOnly) {
    if (!versionPattern.test(version)) return null;
    const key = `${kind}:${id}`;
    const local = await stored(key);
    if (localOnly || local?.version === version) return local?.data ?? null;
    try {
      const data = await get(`${kind}/chunks/${id}/${version}`);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        await store(key, { version, data });
        return data;
      }
    } catch { /* Display the last downloaded tile when offline. */ }
    return local?.data ?? null;
  }

  return async function read(bounds, { cacheOnly = false } = {}) {
    const requested = visibleChunks(bounds);
    if (!requested.length) return { tiles: {} };
    const index = await manifest(cacheOnly);
    if (!index) return { tiles: {} };
    const entries = requested.filter(id => idPattern.test(id) && index.chunks?.[id]);
    if (!cacheOnly) await retain(entries);
    const tiles = {};
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(entries.length, 3) }, async () => {
      while (cursor < entries.length) {
        const id = entries[cursor++], versions = index.chunks[id];
        const [geometry, power] = await Promise.all([layer('geo', id, versions.g, cacheOnly), layer('power', id, versions.p, cacheOnly)]);
        if (geometry) tiles[id] = { geometry, power: power || {} };
      }
    }));
    return { version: index.version, extent: index.extent, tiles };
  };
}
