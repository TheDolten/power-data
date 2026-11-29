import assert from 'node:assert/strict';
import test from 'node:test';
import { address, houseNumber } from '../scripts/addresses.js';
import { indexCekDirectory, parseCekDirectory } from '../scripts/fetch-cek.js';
import { createDtekDirectory } from '../scripts/fetch-dtek.js';

test('street type, house suffix, building and section normalization', () => {
  assert.equal(address('просп. Дмитра Яворницького', '12-А').key, address('Яворницького Дмитра проспект', '12A').key);
  assert.notEqual(address('вул. Яворницького', '12А').key, address('пров. Яворницького', '12А').key);
  assert.equal(houseNumber('буд. 12 корпус 2'), houseNumber('12k2'));
  assert.notEqual(houseNumber('12 корпус 2'), houseNumber('12/2'));
  assert.equal(houseNumber('22А секція №1'), houseNumber('22А/СЕКЦ1'));
  assert.equal(houseNumber('1; 2'), '');
});

test('CEK keeps distinct numbers and refuses ambiguous addresses or multiple subqueues', () => {
  const resolve = indexCekDirectory({
    'вул. Калинова': { 3: 'Черга 2.1', 5: 'Черга 5.2', '5А': 'Черга 2.1 та 5.2' },
    'пров. Калинова': { 3: 'Черга 5.2' },
  });
  assert.deepEqual(resolve('вулиця Калинова', '3'), { operator: 'cek', queue: '2.1' });
  assert.deepEqual(resolve('вулиця Калинова', '5'), { operator: 'cek', queue: '5.2' });
  assert.deepEqual(resolve('Калинова', '3'), { ambiguous: true });
  assert.deepEqual(resolve('вул. Калинова', '5-А'), { operator: 'cek' });
  assert.equal(resolve('вул. Калинова', '55'), null);
  assert.throws(() => parseCekDirectory('<script>const locations = {};</script>'), /incomplete/);
});

test('DTEK shares street lookups and only requests an exact and unique house', async () => {
  const calls = [];
  const directory = createDtekDirectory({ fetcher: async url => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.split('/').at(-1);
    calls.push(path);
    assert.equal(searchParams.get('cityId'), '6');
    if (path === 'streets') return Response.json([{ id: 1, value: 'вул. Калинова' }]);
    if (path === 'houses') return Response.json([{ id: 2, value: '3Б' }, { id: 3, value: '4' }, { id: 4, value: '4 ввод 2' }]);
    assert.equal(searchParams.get('houseId'), '2');
    return Response.json({ group: 17, subgroup: 1 });
  } });
  assert.deepEqual(await Promise.all([directory.resolve('Калинова вулиця', '3-Б'), directory.resolve('Калинова вулиця', '4')]), [
    { operator: 'dtek', queue: '17.1' }, null,
  ]);
  assert.deepEqual(calls, ['streets', 'houses', 'group']);
});

test('DTEK duplicate street and house entries are left unresolved', async () => {
  const directory = createDtekDirectory({ fetcher: async url => {
    const path = new URL(url).pathname.split('/').at(-1);
    if (path === 'streets') return Response.json([{ id: 1, value: 'просп. Дмитра Яворницького' }, { id: 2, value: 'просп. Яворницького Дмитра' }]);
    assert.equal(path, 'houses');
    return Response.json([{ id: 3, value: '41' }]);
  } });
  assert.equal(await directory.resolve('проспект Дмитра Яворницького', '41'), null);
});

test('an address-specific 404 does not stop verification of other buildings', async () => {
  const directory = createDtekDirectory({ fetcher: async url => {
    const target = new URL(url);
    if (target.pathname.endsWith('/streets')) return Response.json([{ id: 1, value: 'вул. Калинова' }]);
    if (target.pathname.endsWith('/houses')) return Response.json([{ id: 2, value: '1' }, { id: 3, value: '3' }]);
    if (target.searchParams.get('houseId') === '2') return new Response(null, { status: 404 });
    return Response.json({ group: 17, subgroup: 1 });
  } });
  assert.equal(await directory.resolve('Калинова вулиця', '1'), null);
  assert.equal(directory.exhausted(), false);
  assert.deepEqual(await directory.resolve('Калинова вулиця', '3'), { operator: 'dtek', queue: '17.1' });
  assert.equal(directory.requestsUsed(), 4);
});
