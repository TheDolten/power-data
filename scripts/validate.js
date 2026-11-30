import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMain, object, digest, sources } from './shared.js';
import { address, queueKey } from './addresses.js';

export const hashPattern = /^[a-f0-9]{24}$/u;
export const tilePattern = /^16_\d{1,5}_\d{1,5}$/u;
const buildingPattern = /^[wr]\d+$/u;
const colors = new Set(['red', 'yellow', 'green', 'gray']);
const modes = new Set(['schedule', 'waiting', 'clear', 'emergency']);

const valid = (condition, label) => { if (!condition) throw new Error(`Validation failed: ${label}`); };
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function validateSchedules(schedules) {
  valid(object(schedules), 'schedule collection');
  for (const [operator, data] of Object.entries(schedules)) {
    valid(Object.hasOwn(sources.operators, operator) && timestamp(data?.updatedAt) && object(data.queues), 'schedule source');
    valid(Object.keys(data.queues).length >= sources.operators[operator].minQueues, 'schedule queue count');
    for (const [queue, days] of Object.entries(data.queues)) {
      valid(/^\d{1,3}_\d{1,2}$/u.test(queue) && object(days) && Object.keys(days).length > 0, 'schedule queue');
      for (const [date, day] of Object.entries(days)) {
        valid(/^\d{4}-\d{2}-\d{2}$/u.test(date) && timestamp(date) && modes.has(day?.mode), 'schedule date');
        if (day.mode !== 'schedule') { valid(!day.slots, 'intervals without a schedule'); continue; }
        valid(Array.isArray(day.slots) && day.slots.length > 0, 'schedule intervals');
        let end = 0;
        for (const slot of day.slots) {
          valid(Array.isArray(slot) && slot.length === 3 && Number.isInteger(slot[0]) && Number.isInteger(slot[1]) &&
            slot[0] >= end && slot[1] > slot[0] && slot[1] <= 1440 && colors.has(slot[2]) && slot[2] !== 'gray', 'schedule interval');
          end = slot[1];
        }
      }
    }
  }
}

function validatePaths(lines, minimum) {
  valid(Array.isArray(lines) && lines.length > 0 && lines.every(line => Array.isArray(line) && line.length >= minimum &&
    line.length % 2 === 0 && line.every(value => Number.isInteger(value) && value >= 0 && value <= sources.geometry.extent)), 'tile coordinates');
}

export function validateGeometry(geometry, loaded = {}) {
  if (!geometry) { valid(!Object.keys(loaded).length, 'unexpected geometry tiles'); return; }
  valid(object(geometry.index) && object(geometry.versions) && timestamp(geometry.sourceUpdatedAt) && Number.isInteger(geometry.count) &&
    geometry.count >= Object.keys(geometry.index).length && Object.keys(geometry.versions).length > 0, 'geometry index');
  for (const [tile, version] of Object.entries(geometry.versions)) valid(tilePattern.test(tile) && hashPattern.test(version), 'geometry tile version');
  for (const [id, item] of Object.entries(geometry.index)) {
    valid(buildingPattern.test(id) && Array.isArray(item.address) && item.address.length === 2 && item.address.every(v => typeof v === 'string') &&
      address(...item.address) && Array.isArray(item.tiles) && item.tiles.length > 0 && new Set(item.tiles).size === item.tiles.length &&
      item.tiles.every(tile => Object.hasOwn(geometry.versions, tile)), 'building address index');
  }
  for (const [tile, chunk] of Object.entries(loaded)) {
    valid(tilePattern.test(tile) && digest(chunk) === geometry.versions[tile] && (object(chunk.b) || object(chunk.r)), 'geometry chunk');
    for (const [id, row] of Object.entries(chunk.b || {})) {
      valid(buildingPattern.test(id) && Array.isArray(row) && [2, 4].includes(row.length) && Number.isInteger(row[0]) && row[0] >= 20 && row[0] <= 4000,
        'building geometry');
      if (row.length === 4) valid(address(row[2], row[3]) && geometry.index[id]?.tiles.includes(tile), 'building geometry address');
      validatePaths(row[1], 8);
    }
    for (const [id, row] of Object.entries(chunk.r || {})) {
      valid(buildingPattern.test(id) && Array.isArray(row) && row.length === 3 && typeof row[0] === 'string' && typeof row[1] === 'string', 'road geometry');
      validatePaths(row[2], 4);
    }
  }
}

export function validateState(state) {
  valid(object(state) && state.schema === 1 && object(state.matches) && object(state.lists) && object(state.published) && object(state.retained), 'private checkpoint schema');
  valid(!state.geometryVersion || hashPattern.test(state.geometryVersion), 'private geometry version');
  valid(!state.publicVersion || hashPattern.test(state.publicVersion), 'private public version');
  validateSchedules(state.schedules);
}

export function validatePublication(result, manifest, now) {
  validateState(result.state);
  validateGeometry(result.geometry, result.geometryChunks);
  for (const [operator, schedule] of Object.entries(result.state.schedules)) {
    valid(manifest.meta.scheduleVersions[operator] === digest(schedule), 'schedule version');
  }
  for (const [id, row] of Object.entries(manifest.buildings)) {
    valid(result.geometry?.index[id] && Object.hasOwn(sources.operators, row.o) && (!row.q || queueKey(row.q)) && colors.has(row.s), 'building power record');
    valid(!row.e || row.s === 'gray', 'emergency color');
    if (row.s !== 'gray' || row.e) {
      valid(Number.isSafeInteger(row.until) && row.until > now && row.until <= now + 26 * 60 * 60_000, 'power cache expiration');
    }
    if (row.q || row.e || row.s !== 'gray') {
      valid(result.geometry.index[id].tiles.every(tile => Object.hasOwn(manifest.powerChunks[tile] || {}, id)), 'assigned building missing from tile');
    }
  }
  for (const [tile, chunk] of Object.entries(manifest.powerChunks)) {
    valid(tilePattern.test(tile) && digest(chunk) === manifest.meta.chunks[tile]?.p, 'power chunk version');
    for (const [id, values] of Object.entries(chunk)) {
      const power = manifest.buildings[id];
      valid(power && result.geometry.index[id].tiles.includes(tile) && power.s === values[0] &&
        (power.until || 0) === values[1] && Boolean(power.e) === Boolean(values[2]) &&
        (power.q ? values.length === 5 && power.o === values[3] && queueKey(power.q) === values[4] : values.length === 3),
      'power chunk membership');
    }
  }
}

function check() {
  const root = new URL('../', import.meta.url);
  for (const directory of ['scripts', 'tests']) {
    for (const path of readdirSync(new URL(`${directory}/`, root)).filter(name => name.endsWith('.js'))) {
      const child = spawnSync(process.execPath, ['--check', fileURLToPath(new URL(`${directory}/${path}`, root))], { stdio: 'inherit' });
      valid(child.status === 0, 'JavaScript syntax');
    }
  }
  for (const path of ['package.json', 'config/sources.json', 'config/dnipro.geojson', 'database.rules.json', 'firebase.json']) {
    JSON.parse(readFileSync(new URL(path, root), 'utf8'));
  }
  console.log('JavaScript and JSON syntax OK');
}

if (isMain(import.meta.url)) check();
