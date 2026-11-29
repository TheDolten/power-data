import { setTimeout as wait } from 'node:timers/promises';
import { address, houseNumber, normalize, sameStreet, streetAliases } from './addresses.js';
import { fetchSchedule } from './schedules.js';
import { DAY, SourceError, isMain, request, runSource, sources } from './shared.js';

export const fetchDtek = options => fetchSchedule('dtek', options);
export class BudgetReached extends Error {}

export function createDtekDirectory({ cache = {}, now = Date.now(), fetcher = fetch, budget = sources.addressRequestsPerRun } = {}) {
  let used = 0, nextStart = 0, blocked = false;
  const inFlight = new Map();

  async function lookup(path, params) {
    if (used >= budget || blocked) throw new BudgetReached();
    used++;
    const start = Math.max(nextStart, Date.now());
    nextStart = start + 250;
    await wait(start - Date.now());
    if (blocked) throw new BudgetReached();
    const query = new URLSearchParams({ regionId: sources.regionId, dsoId: sources.operators.dtek.id, cityId: sources.cityId, ...params });
    try {
      return await request(`${sources.yasno}/addresses/v2/${path}?${query}`, `DTEK address ${path}`, { fetcher, limit: 75_000 });
    } catch (error) {
      if (path === 'group' && error instanceof SourceError && error.status === 404) return null;
      // No retries against protection pages, throttling or an unavailable directory.
      blocked = true;
      throw error;
    }
  }

  async function list(path, params) {
    const key = `${path}:${new URLSearchParams(params)}`;
    if (cache[key]?.until > now) return cache[key].rows;
    if (!inFlight.has(key)) {
      const pending = lookup(path, params).then(rows => {
        if (!Array.isArray(rows) || !rows.every(row => Number.isSafeInteger(row?.id) && row.id > 0 && typeof row.value === 'string')) {
          blocked = true;
          throw new SourceError(`DTEK address ${path}: invalid directory entries`);
        }
        cache[key] = { until: now + DAY, rows };
        return rows;
      }).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    return inFlight.get(key);
  }

  async function resolve(street, number) {
    const target = address(street, number);
    if (!target) return null;
    const query = target.name.words.flatMap(word => word.split(/[’'ʼ`]/)).sort((a, b) => b.length - a.length)[0];
    if (!query || query.length < 3) return null;
    const matches = new Map();
    function addStreets(rows) {
      for (const row of rows) {
        if (streetAliases(row.value).some(name => sameStreet(target.name, name))) matches.set(row.id, row);
      }
    }
    const streets = await list('streets', { query });
    addStreets(streets);
    if (streets.length >= 20 && target.name.words.length > 1 && matches.size < 2) {
      addStreets(await list('streets', { query: target.name.words.join(' ') }));
      addStreets(await list('streets', { query: target.name.words.slice().reverse().join(' ') }));
      // Match a complete type-less name only when the source did not cap the broad search.
      if (!target.name.type) return null;
    }

    const homes = new Map();
    for (const streetId of matches.keys()) {
      const all = await list('houses', { streetId });
      const exact = row => houseNumber(row.value) === target.home;
      const feed = row => {
        const base = /^(.*?)\s+ввод\s+\d+$/u.exec(normalize(row.value));
        return base && houseNumber(base[1]) === target.home;
      };
      const rows = all.length >= 20 ? await list('houses', { streetId, query: target.home.match(/^\d+/u)[0] }) : all;
      if ([...all, ...rows].some(feed)) return null;
      // The numeric search returns substrings. Use a more specific suffix if it filled the page.
      const refined = rows.length >= 20 && !/^\d+$/u.test(target.home)
        ? await list('houses', { streetId, query: target.home }) : rows;
      if (refined.some(feed)) return null;
      for (const row of [...all, ...rows, ...refined].filter(exact)) homes.set(`${streetId}:${row.id}`, { streetId, houseId: row.id });
    }
    if (homes.size !== 1) return null;
    const raw = await lookup('group', homes.values().next().value);
    if (raw === null) return null;
    if (!Number.isInteger(raw?.group) || !Number.isInteger(raw?.subgroup)) {
      throw new SourceError('DTEK address group: invalid group response');
    }
    return raw.group > 0 && raw.group < 1000 && raw.subgroup > 0 && raw.subgroup < 100
      ? { operator: 'dtek', queue: `${raw.group}.${raw.subgroup}` } : { operator: 'dtek' };
  }

  return { resolve, exhausted: () => used >= budget || blocked, requestsUsed: () => used };
}

if (isMain(import.meta.url)) await runSource(() => fetchDtek());
