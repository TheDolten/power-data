import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedStatus, createMapReader, visibleChunks } from '../scripts/map-reader.js';

test('only visible chunks are read, unchanged geometry is skipped and expired colors are neutral offline', async () => {
  const bounds = [35.0459, 48.4640, 35.0461, 48.4642];
  const ids = visibleChunks(bounds);
  assert.equal(ids.length, 1);
  const [id] = ids;
  const geo = 'a'.repeat(24), first = 'b'.repeat(24), second = 'c'.repeat(24);
  let version = first;
  const hits = [], memory = new Map(), end = 1000;
  const read = createMapReader({ storage: { getItem: async key => memory.get(key), setItem: async (key, value) => memory.set(key, value) }, fetcher: async url => {
    const path = new URL(url).pathname;
    hits.push(path);
    if (path === '/meta/version.json') return Response.json(version);
    if (path === '/meta.json') return Response.json({
      schema: 1, chunkZoom: 16, version, extent: 8192, chunks: { [id]: { g: geo, p: version }, '16_0_0': { g: geo } },
    });
    return Response.json(path.startsWith('/geo') ? { b: { w1: [80, [[0, 0, 1, 0, 1, 1, 0, 0]]] } } : { w1: ['red', end] });
  } });
  const firstView = await read(bounds);
  assert.deepEqual(Object.keys(firstView.tiles), [id]);
  await read(bounds);
  version = second;
  await read(bounds);
  assert.equal(hits.filter(path => path.startsWith('/geo/')).length, 1);
  assert.equal(hits.filter(path => path.startsWith('/power/')).length, 2);
  const count = hits.length;
  const offline = await read(bounds, { cacheOnly: true });
  assert.equal(hits.length, count);
  assert.deepEqual(cachedStatus(offline.tiles[id].power, 'w1', end - 1), { s: 'red' });
  assert.deepEqual(cachedStatus(offline.tiles[id].power, 'w1', end), { s: 'gray' });
});
