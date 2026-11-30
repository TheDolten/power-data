import { address, queueKey } from './addresses.js';
import { countHouses, fetchCek, fetchCekDirectory, indexCekDirectory } from './fetch-cek.js';
import { BudgetReached, createDtekDirectory, fetchDtek } from './fetch-dtek.js';
import { fetchGeometry, slippyTile } from './geometry.js';
import { currentStatus, preserveSchedule } from './schedules.js';
import { DAY, MINUTE, SourceError, digest, ordered, sources } from './shared.js';
import { validateGeometry } from './validate.js';

const ASSIGNMENT_AGE = 14 * DAY;
const geometryOptions = sources.geometry;
const center = slippyTile([35.0462, 48.4647], geometryOptions.chunkZoom);
const distance = tile => {
  const [, x, y] = tile.split('_').map(Number);
  return (x - center[0]) ** 2 + (y - center[1]) ** 2;
};

export const emptyState = () => ({ schema: 1, schedules: {}, matches: {}, lists: {}, published: {}, retained: {} });

export function geometryDue(state, now, force = false) {
  if (force) return true;
  if ((state.geometryRetryAt || 0) > now) return false;
  return !state.geometryVersion || now - (state.geometryCheckedAt || 0) >= geometryOptions.refreshDays * DAY;
}

async function lookupDtek(addresses, state, { fetcher, now, log, addressBudget }) {
  const catalogue = createDtekDirectory({ cache: state.lists, fetcher, now, budget: addressBudget });
  const signature = digest(Object.keys(state.schedules.dtek?.queues || {}));
  const active = Object.keys(addresses);
  const pending = active.filter(key => {
    const item = state.matches[key];
    return !item || item.signature !== signature || now - item.at >= (item.match?.queue ? ASSIGNMENT_AGE : DAY);
  });
  pending.sort((a, b) => (state.matches[a]?.at || 0) - (state.matches[b]?.at || 0) || addresses[a].distance - addresses[b].distance || a.localeCompare(b));
  let cursor = 0;
  let failureLogged = false;
  let checked = 0, confirmed = 0;
  async function worker() {
    while (cursor < Math.min(pending.length, addressBudget * 3) && !catalogue.exhausted()) {
      const key = pending[cursor++];
      try {
        const match = await catalogue.resolve(...addresses[key].pair);
        state.matches[key] = { at: now, signature, match };
        checked++;
        if (match?.queue) confirmed++;
      } catch (error) {
        if (!(error instanceof BudgetReached) && !failureLogged) {
          failureLogged = true;
          log(error instanceof SourceError ? error.message : 'DTEK directory lookup failed');
        }
      }
    }
  }
  await Promise.all([worker(), worker()]);
  return { requests: catalogue.requestsUsed(), checked, confirmed, remaining: pending.length - checked };
}

function setGeo(state, old, loaded, now) {
  if (old && loaded.count < old.count * 0.88) throw new SourceError('OSM extract: significant building count loss');
  if (old && loaded.sourceUpdatedAt < old.sourceUpdatedAt) throw new SourceError('OSM extract: older data');
  const { chunks, ...geometry } = loaded;
  validateGeometry(geometry, chunks);
  const changed = !old || digest(geometry.versions) !== digest(old.versions) || digest(geometry.index) !== digest(old.index);
  state.geometryCheckedAt = now;
  delete state.geometryRetryAt;
  if (!changed) return { geometry: old, chunks: {} };
  state.geometryVersion = digest(geometry);
  return { geometry, chunks };
}

export async function collect(previous, priorGeometry, options = {}) {
  const { now = Date.now(), fetcher = fetch, forceGeometry = false, skipGeometry = false, schedulesOnly = false,
    geometryLoader = fetchGeometry, log = console.warn, addressBudget = sources.addressRequestsPerRun } = options;
  const state = { ...previous, schedules: { ...previous.schedules }, matches: { ...previous.matches }, lists: {} };
  const enabledGeometry = !schedulesOnly && !skipGeometry && geometryDue(state, now, forceGeometry);
  const refreshCek = !schedulesOnly && now >= (state.cekRetryAt || 0) && (!state.cek || now - state.cek.at >= DAY);
  const [dtek, cek, catalog, map] = await Promise.allSettled([
    fetchDtek({ now, fetcher }), fetchCek({ now, fetcher }),
    refreshCek ? fetchCekDirectory(fetcher) : undefined, enabledGeometry ? geometryLoader() : undefined,
  ]);
  function accept(label, outcome, handler) {
    try {
      if (outcome.status === 'rejected') throw outcome.reason;
      if (outcome.value) handler(outcome.value);
    } catch (error) {
      log(error instanceof SourceError ? error.message : `${label}: failed`);
    }
  }
  accept('DTEK schedule', dtek, data => { state.schedules.dtek = preserveSchedule(previous.schedules.dtek, data); });
  accept('CEK schedule', cek, data => { state.schedules.cek = preserveSchedule(previous.schedules.cek, data); });
  if (refreshCek) {
    state.cekRetryAt = now + 2 * 60 * MINUTE;
    accept('CEK directory', catalog, data => {
      if (state.cek && (Object.keys(data).length < Object.keys(state.cek.directory).length * 0.9 || countHouses(data) < countHouses(state.cek.directory) * 0.9)) {
        throw new SourceError('CEK directory: significant address count loss');
      }
      state.cek = { at: now, directory: data };
      delete state.cekRetryAt;
    });
  }
  let geometry = priorGeometry, chunks = {};
  if (enabledGeometry) {
    state.geometryRetryAt = now + 6 * 60 * MINUTE;
    accept('OSM extract', map, data => { ({ geometry, chunks } = setGeo(state, priorGeometry, data, now)); });
  }

  const directory = indexCekDirectory(state.cek?.directory);
  const addresses = {}, matched = {};
  for (const [id, { address: pair, tiles }] of Object.entries(geometry?.index || {})) {
    const key = address(...pair).key;
    const value = directory(...pair);
    matched[id] = value || key;
    if (!value && !Object.hasOwn(addresses, key)) addresses[key] = { pair, distance: Math.min(...tiles.map(distance)) };
  }
  let addressProgress;
  if (schedulesOnly) state.lists = previous.lists;
  else if (state.cek && now - state.cek.at < 7 * DAY && state.schedules.dtek) {
    state.lists = Object.fromEntries(Object.entries(previous.lists).filter(([, item]) => item.until > now));
    addressProgress = await lookupDtek(addresses, state, { now, fetcher, log, addressBudget });
    for (const key of Object.keys(state.matches)) if (!addresses[key]) delete state.matches[key];
  } else state.lists = previous.lists;
  return { state, geometry, geometryChunks: chunks, matched, addressProgress };
}

export function makePublic({ state, geometry, matched }, now = Date.now()) {
  const rows = {}, byTile = {}, statusCache = new Map();
  const signature = digest(Object.keys(state.schedules.dtek?.queues || {}));
  for (const [id, value] of Object.entries(matched)) {
    const lookup = typeof value === 'string' ? state.matches[value] : null;
    const resolved = typeof value === 'string' ? (lookup?.signature === signature && now - lookup.at < ASSIGNMENT_AGE ? lookup.match : null) : value;
    if (!resolved?.operator) continue;
    const { operator, queue } = resolved;
    const key = `${operator}:${queue || ''}`;
    if (!statusCache.has(key)) statusCache.set(key, currentStatus(state.schedules[operator], queue, now));
    const status = statusCache.get(key);
    rows[id] = { o: operator, ...(queueKey(queue) ? { q: queue } : {}), ...status };
    const assigned = queueKey(queue);
    if (status.s === 'gray' && !status.e && !assigned) continue;
    for (const tile of geometry.index[id].tiles) {
      (byTile[tile] ||= {})[id] = assigned
        ? [status.s, status.until || 0, status.e ? 1 : 0, operator, assigned]
        : [status.s, status.until, 1];
    }
  }
  const chunks = {}, powerChunks = {};
  for (const [tile, version] of Object.entries(geometry?.versions || {})) {
    chunks[tile] = { g: version };
    if (byTile[tile]) {
      powerChunks[tile] = ordered(byTile[tile]);
      chunks[tile].p = digest(powerChunks[tile]);
    }
  }
  const sourceUpdatedAt = {}, scheduleVersions = {};
  for (const operator of ['dtek', 'cek']) {
    if (state.schedules[operator]) {
      sourceUpdatedAt[operator] = state.schedules[operator].updatedAt;
      scheduleVersions[operator] = digest(state.schedules[operator]);
    }
  }
  if (geometry) sourceUpdatedAt.osm = geometry.sourceUpdatedAt;
  const meta = {
    schema: 1,
    chunkZoom: geometryOptions.chunkZoom,
    extent: geometryOptions.extent,
    attribution: geometryOptions.attribution,
    license: geometryOptions.license,
    sourceUpdatedAt,
    scheduleVersions,
    chunks: ordered(chunks),
  };
  const buildings = ordered(rows);
  const version = digest([meta, state.schedules, buildings]);
  return { meta: { ...meta, version }, buildings, powerChunks };
}
