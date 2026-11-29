import assert from 'node:assert/strict';
import test from 'node:test';
import { currentStatus, localTime, parseSchedule, preserveSchedule } from '../scripts/schedules.js';

const reference = Date.parse('2026-11-29T02:00:00Z');
const raw = (status, slots) => Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i + 1}.1`, {
  updatedOn: '2026-11-29T00:00:00Z', today: { date: '2026-11-29T00:00:00+02:00', status, slots },
}]));

test('Kyiv clock, exact minute boundaries, possible outages and gaps', () => {
  assert.deepEqual(localTime(reference), { date: '2026-11-29', minute: 240 });
  const schedule = parseSchedule(raw('ScheduleApplies', [
    { start: 0, end: 240, type: 'NotPlanned' }, { start: 240, end: 270, type: 'Definite' },
    { start: 270, end: 315, type: 'Possible' },
  ]), 'dtek', reference);
  assert.deepEqual(currentStatus(schedule, '1.1', reference - 1), { s: 'green', until: reference });
  assert.deepEqual(currentStatus(schedule, '1.1', reference), { s: 'red', until: reference + 1_800_000 });
  assert.equal(currentStatus(schedule, '1.1', reference + 1_800_000).s, 'yellow');
  assert.deepEqual(currentStatus(schedule, '1.1', reference + 75 * 60_000), { s: 'gray' });
  assert.deepEqual(currentStatus(schedule, '1.2', reference), { s: 'gray' });
});

test('confirmed no outages and emergency are separate, waiting is neutral', () => {
  for (const [mode, color] of [['NoOutages', 'green'], ['EmergencyShutdowns', 'gray'], ['WaitingForSchedule', 'gray']]) {
    const graph = parseSchedule(raw(mode, []), 'cek', reference);
    const status = currentStatus(graph, '1.1', reference);
    assert.equal(status.s, color);
    assert.equal(Boolean(status.e), mode === 'EmergencyShutdowns');
  }
});

test('bad schema, overlapping slots, stale dates and older revisions are rejected', () => {
  assert.throws(() => parseSchedule({}, 'cek', reference), /queue list/);
  assert.throws(() => parseSchedule(raw('ScheduleApplies', [{ start: 0, end: 1440, type: 'unknown' }]), 'dtek', reference), /invalid interval/);
  assert.throws(() => parseSchedule(raw('NoOutages', [{ start: 0, end: 1440, type: 'Definite' }]), 'dtek', reference), /conflicting/);
  assert.throws(() => parseSchedule(raw('ScheduleApplies', [
    { start: 0, end: 241, type: 'Definite' }, { start: 240, end: 600, type: 'NotPlanned' },
  ]), 'dtek', reference), /overlapping/);
  assert.throws(() => parseSchedule(raw('NoOutages', []), 'dtek', reference + 86_400_000), /current Kyiv date/);
  const good = parseSchedule(raw('NoOutages', []), 'dtek', reference);
  assert.equal(preserveSchedule(good, undefined), good);
  assert.throws(() => preserveSchedule(good, { ...good, updatedAt: '2026-11-28T00:00:00Z' }), /Older/);
});
