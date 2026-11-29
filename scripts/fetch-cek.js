import { address, houseNumber, normalize, sameStreet, streetAliases } from './addresses.js';
import { fetchSchedule } from './schedules.js';
import { SourceError, isMain, object, request, runSource, sources } from './shared.js';

export const fetchCek = options => fetchSchedule('cek', options);
export const countHouses = catalog => Object.values(catalog).reduce((sum, houses) => sum + Object.keys(houses).length, 0);

export function parseCekDirectory(html) {
  const match = /\bconst\s+locations\s*=\s*(\{[\s\S]*?\})\s*;/.exec(html);
  if (!match) throw new SourceError('CEK directory: data not found');
  let catalog;
  try {
    catalog = Object.entries(JSON.parse(match[1])).find(([name]) => normalize(name).replace(/^м\.\s*/u, '') === 'дніпро')?.[1];
  } catch {
    throw new SourceError('CEK directory: invalid JSON');
  }
  if (!object(catalog) || Object.keys(catalog).length < 50 || !Object.values(catalog).every(houses =>
    object(houses) && Object.values(houses).every(value => typeof value === 'string')) ||
    countHouses(catalog) < 1000) {
    throw new SourceError('CEK directory: incomplete Dnipro records');
  }
  return catalog;
}

export async function fetchCekDirectory(fetcher = fetch) {
  return parseCekDirectory(await request(sources.operators.cek.directory, 'CEK directory', { as: 'text', fetcher }));
}

export function indexCekDirectory(catalog) {
  const byName = new Map();
  for (const [street, houses] of Object.entries(catalog || {})) {
    const numbers = new Map();
    for (const [number, raw] of Object.entries(houses)) {
      const home = houseNumber(number);
      if (!home) continue;
      const value = /^черга\s+(\d{1,3}\.\d{1,2})$/iu.exec(raw.trim())?.[1] || '';
      numbers.set(home, numbers.has(home) && numbers.get(home) !== value ? '' : value);
    }
    for (const name of streetAliases(street)) {
      if (!byName.has(name.token)) byName.set(name.token, []);
      byName.get(name.token).push({ street, name, numbers });
    }
  }
  return (street, number) => {
    const candidate = address(street, number);
    if (!candidate) return null;
    const matches = new Map();
    for (const row of byName.get(candidate.name.token) || []) {
      if (sameStreet(row.name, candidate.name) && row.numbers.has(candidate.home)) matches.set(row.street, row.numbers.get(candidate.home));
    }
    if (!matches.size) return null;
    if (matches.size !== 1) return { ambiguous: true };
    const queue = matches.values().next().value;
    return queue ? { operator: 'cek', queue } : { operator: 'cek' };
  };
}

if (isMain(import.meta.url)) await runSource(() => process.argv.includes('--directory') ? fetchCekDirectory() : fetchCek());
