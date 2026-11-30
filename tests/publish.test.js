import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { buildGeometry } from '../scripts/geometry.js';
import { collect, emptyState } from '../scripts/process.js';
import { commitPlan, makePlan } from '../scripts/update-firebase.js';
import { digest } from '../scripts/shared.js';

const now = Date.parse('2026-11-29T04:30:00Z');
const clock = '2026-11-29T02:00:00.000Z';
const rectangle = [[35.046, 48.464], [35.0463, 48.464], [35.0463, 48.4642], [35.046, 48.4642], [35.046, 48.464]];
const addresses = (number) => ({ 'addr:street': 'вул. Калинова', 'addr:housenumber': number });
const features = [
  { id: 'w100', geometry: { type: 'Polygon', coordinates: [rectangle] }, properties: { building: 'yes' } },
  { id: 'n1', geometry: { type: 'Point', coordinates: [35.0462, 48.4641] }, properties: addresses('7') },
  { id: 'w200', geometry: { type: 'LineString', coordinates: [[35.044, 48.462], [35.048, 48.468]] }, properties: { highway: 'primary' } },
];

function prior() {
  const { chunks, ...geometry } = buildGeometry(features, { minimum: 1 });
  geometry.sourceUpdatedAt = clock;
  const state = emptyState();
  state.geometryVersion = digest(geometry);
  state.schedules.cek = { updatedAt: clock, queues: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
    `${i + 1}_1`, { '2026-11-29': { mode: 'schedule', slots: [[0, 420, 'red'], [420, 1440, 'green']] } },
  ])) };
  return { state, geometry, geometryChunks: chunks, matched: { w100: { operator: 'cek', queue: '2.1' } } };
}

test('a verified address node is associated with its polygon only', () => {
  const graph = buildGeometry(features, { minimum: 1 });
  assert.deepEqual(graph.index.w100.address, ['вул. Калинова', '7']);
  assert.ok(graph.index.w100.tiles.every(tile => graph.chunks[tile].b.w100));
  const another = { ...features[1], id: 'n2', properties: addresses('9') };
  assert.equal(buildGeometry([...features, another], { minimum: 1 }).index.w100, undefined);
});

test('only changed colors and associated versions are written', async () => {
  const data = prior();
  const blank = { head: {}, state: emptyState(), version: '' };
  const first = await makePlan(blank, data, now);
  const snapshot = JSON.parse(gunzipSync(Buffer.from(first.blobs[`internal/snapshots/${first.version}`], 'base64')));
  const previous = { head: first.meta, state: snapshot, version: first.version };
  const input = { ...data, state: snapshot, geometryChunks: {} };
  assert.equal(first.updates['power/buildings/w100'].s, 'red');
  const idle = await makePlan(previous, input, now + 15 * 60_000);
  assert.deepEqual(idle.updates, {});
  assert.deepEqual(idle.blobs, {});
  assert.equal(await commitPlan(null, idle), false);
  const next = await makePlan(previous, input, now + 60 * 60_000);
  assert.equal(next.updates['power/buildings/w100'].s, 'green');
  assert.ok(next.updates['meta/version']);
  assert.equal(next.updates['schedules/cek'], undefined);
  assert.equal(Object.keys(next.blobs).some(path => path.startsWith('geo/')), false);
  let written;
  await commitPlan({ ref: () => ({ update: async patch => { written = patch; } }) }, next);
  assert.deepEqual(written, { ...next.blobs, ...next.updates });
});

test('source outages retain validated schedules and geometry', async () => {
  const data = prior();
  const warnings = [];
  const result = await collect(data.state, data.geometry, {
    now, schedulesOnly: true, fetcher: async () => new Response('unavailable', { status: 503 }), log: message => warnings.push(message),
  });
  assert.equal(result.state.schedules.cek, data.state.schedules.cek);
  assert.equal(result.geometry, data.geometry);
  assert.equal(warnings.length, 2);
});

test('known assignments remain in map tiles during a gap in the schedule', async () => {
  const data = prior();
  data.state.schedules.cek.queues['2_1']['2026-11-29'] = { mode: 'waiting' };
  const plan = await makePlan({ head: {}, state: emptyState(), version: '' }, data, now);
  const tile = data.geometry.index.w100.tiles[0];
  assert.deepEqual(plan.blobs[`power/chunks/${tile}/${plan.meta.chunks[tile].p}`].w100, ['gray', 0, 0, 'cek', '2_1']);
  assert.equal(plan.updates['meta/scheduleVersions/cek'], digest(data.state.schedules.cek));
});

test('a failed staged write never advances the published manifest', async () => {
  const calls = [];
  let fail = true;
  const db = { ref: path => ({
    set: async value => { calls.push({ [path]: value }); },
    update: async patch => {
      if (fail && patch['geo/chunks/t/v2']) throw new Error('unavailable');
      calls.push(patch);
    },
  }) };
  const plan = { blobs: { 'geo/chunks/t/v1': 'a'.repeat(55), 'geo/chunks/t/v2': 'b'.repeat(55) }, updates: { 'meta/version': 'next' }, interrupted: [] };
  await assert.rejects(() => commitPlan(db, plan, 100), /unavailable/);
  assert.ok(calls[0]['internal/staged']);
  assert.ok(calls.every(patch => !patch['meta/version']));
  fail = false;
  await commitPlan(db, plan, 100);
  assert.deepEqual(calls.at(-1), { 'meta/version': 'next', 'internal/staged': null });
});
