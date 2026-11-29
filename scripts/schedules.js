import { DAY, MINUTE, SourceError, object, ordered, request, sources } from './shared.js';
import { queueKey } from './addresses.js';

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: sources.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const types = { Definite: 'red', Possible: 'yellow', Probable: 'yellow', NotPlanned: 'green' };
const modes = { ScheduleApplies: 'schedule', WaitingForSchedule: 'waiting', NoOutages: 'clear', EmergencyShutdowns: 'emergency' };

export function localTime(now) {
  const parts = Object.fromEntries(clock.formatToParts(now).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

function expiration(now, local, end) {
  const midnight = Date.parse(`${local.date}T00:00:00Z`);
  const target = midnight + end * MINUTE;
  const offsets = [now, now + DAY].map(time => {
    const parts = localTime(time);
    return Date.parse(`${parts.date}T00:00:00Z`) + parts.minute * MINUTE - Math.floor(time / MINUTE) * MINUTE;
  });
  // On a clock change, prefer expiration before either possible civil-time boundary.
  return target - Math.max(...offsets);
}

export function parseSchedule(raw, operator, now = Date.now()) {
  const reject = message => { throw new SourceError(`${operator} schedule: ${message}`); };
  if (!object(raw) || Object.keys(raw).length < sources.operators[operator].minQueues) reject('incomplete queue list');
  const today = localTime(now).date;
  const queues = {};
  let at = 0;
  for (const [id, group] of Object.entries(raw)) {
    const key = queueKey(id);
    const updated = typeof group?.updatedOn === 'string' && Date.parse(group.updatedOn);
    if (!key || !updated || updated > now + 10 * MINUTE) reject('invalid queue or update timestamp');
    at = Math.max(at, updated);
    const days = {};
    for (const day of [group.today, group.tomorrow]) {
      if (day == null) continue;
      const date = typeof day.date === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(day.date) && day.date.slice(0, 10);
      if (!date || !Number.isFinite(Date.parse(day.date)) || Object.hasOwn(days, date) || !Object.hasOwn(modes, day.status) || !Array.isArray(day.slots)) reject('invalid day');
      const mode = modes[day.status];
      if (mode === 'clear' && day.slots.some(slot => slot?.type !== 'NotPlanned')) reject('conflicting no-outages status');
      const slots = [];
      if (mode === 'schedule') {
        if (!day.slots.length) reject('missing scheduled intervals');
        for (const slot of day.slots.slice().sort((a, b) => a?.start - b?.start)) {
          if (!object(slot) || !Number.isInteger(slot.start) || !Number.isInteger(slot.end) ||
            slot.start < 0 || slot.end > 1440 || slot.end <= slot.start || !Object.hasOwn(types, slot.type)) reject('invalid interval');
          const last = slots.at(-1), color = types[slot.type];
          if (last && slot.start < last[1]) reject('overlapping intervals');
          if (last && slot.start === last[1] && color === last[2]) last[1] = slot.end;
          else slots.push([slot.start, slot.end, color]);
        }
      }
      days[date] = slots.length ? { mode, slots } : { mode };
    }
    if (!Object.hasOwn(days, today)) reject('no schedule for the current Kyiv date');
    queues[key] = ordered(days);
  }
  return { updatedAt: new Date(at).toISOString(), queues: ordered(queues) };
}

export async function fetchSchedule(operator, { now = Date.now(), fetcher = fetch } = {}) {
  const url = `${sources.yasno}/regions/${sources.regionId}/dsos/${sources.operators[operator].id}/planned-outages`;
  return parseSchedule(await request(url, `${operator} schedule`, { fetcher }), operator, now);
}

export function preserveSchedule(previous, incoming) {
  if (!incoming) return previous;
  if (!previous) return incoming;
  const previousQueueCount = Object.keys(previous.queues).length;
  if (incoming.updatedAt < previous.updatedAt || Object.keys(incoming.queues).length < Math.ceil(previousQueueCount * 0.75)) {
    throw new SourceError('Older or incomplete schedule rejected');
  }
  return incoming;
}

export function currentStatus(schedule, queue, now) {
  const local = localTime(now);
  const day = schedule?.queues[queueKey(queue)]?.[local.date];
  const unknown = { s: 'gray' };
  if (!day) return unknown;
  if (day.mode === 'emergency') return { ...unknown, e: true, until: expiration(now, local, 1440) };
  const slot = day.mode === 'clear' ? [0, 1440, 'green']
    : day.slots?.find(([start, end]) => start <= local.minute && local.minute < end);
  if (!slot) return unknown;
  const until = expiration(now, local, slot[1]);
  return until > now ? { s: slot[2], until } : unknown;
}
