import { Buffer } from 'node:buffer';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { cert, deleteApp, initializeApp } from 'firebase-admin/app';
import { getDatabase } from 'firebase-admin/database';
import { collect, emptyState, geometryDue, makePublic } from './process.js';
import { SourceError, digest, isMain, sources } from './shared.js';
import { hashPattern, tilePattern, validateGeometry, validatePublication, validateState } from './validate.js';

const compress = promisify(gzip), decompress = promisify(gunzip);
const cacheDirectory = new URL('../.cache/', import.meta.url);
const LIMIT = 11 * 1024 * 1024;
const stagePath = /^(?:(?:geo|power)\/chunks\/16_\d{1,5}_\d{1,5}\/[a-f0-9]{24}|internal\/(?:snapshots|geometries)\/[a-f0-9]{24})$/u;
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function credentials() {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const databaseURL = process.env.FIREBASE_DATABASE_URL;
  const secret = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!projectId || !databaseURL || !secret) throw new SourceError('Required GitHub Secrets are missing');
  if (projectId !== sources.firebase.projectId || databaseURL.replace(/\/$/u, '') !== sources.firebase.databaseURL.replace(/\/$/u, '')) {
    throw new SourceError('Firebase secrets point to a different project or database');
  }
  let parsed;
  try { parsed = JSON.parse(secret); } catch { throw new SourceError('Invalid Firebase service account secret'); }
  if (parsed?.type !== 'service_account' || parsed.project_id !== projectId || !parsed.client_email || !parsed.private_key) {
    throw new SourceError('Invalid Firebase service account secret');
  }
  return { projectId, databaseURL, credential: cert(parsed) };
}

async function deadline(operation) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new SourceError('Firebase operation timed out')), 30_000);
    })]);
  } finally { clearTimeout(timer); }
}

async function encode(value) {
  const text = (await compress(JSON.stringify(value))).toString('base64');
  if (text.length > 8 * 1024 * 1024) throw new SourceError('Firebase private checkpoint exceeds size limit');
  return text;
}

async function decode(text, expected) {
  if (typeof text !== 'string' || text.length > 8 * 1024 * 1024) throw new SourceError('Missing or invalid Firebase checkpoint');
  const payload = await decompress(Buffer.from(text, 'base64'), { maxOutputLength: 64 * 1024 * 1024 });
  const value = JSON.parse(payload.toString('utf8'));
  if (digest(value) !== expected) throw new SourceError('Firebase checkpoint checksum mismatch');
  return value;
}

async function getBlob(db, kind, version) {
  if (!hashPattern.test(version)) throw new SourceError('Invalid Firebase checkpoint version');
  const cache = new URL(`${kind}.b64`, cacheDirectory);
  try { return await decode(await readFile(cache, 'utf8'), version); } catch { /* Restore authoritative state from Firebase. */ }
  const value = await deadline(db.ref(`internal/${kind}/${version}`).get());
  const text = value.val();
  const blob = await decode(text, version);
  await mkdir(cacheDirectory, { recursive: true });
  await writeFile(cache, text);
  return blob;
}

function chunkReferences(chunks) {
  const paths = new Set();
  for (const [tile, row] of Object.entries(chunks || {})) {
    if (!tilePattern.test(tile) || !hashPattern.test(row?.g) || (row.p && !hashPattern.test(row.p))) throw new SourceError('Invalid Firebase tile manifest');
    paths.add(`geo/chunks/${tile}/${row.g}`);
    if (row.p) paths.add(`power/chunks/${tile}/${row.p}`);
  }
  return paths;
}

async function loadPrevious(db) {
  if (!db) return { head: {}, state: emptyState(), geometry: null, version: '' };
  const [meta, current, staging] = await Promise.all(['meta', 'internal/current', 'internal/staged'].map(path => deadline(db.ref(path).get())));
  const head = meta.val() || {}, version = current.val() || '';
  const state = version ? await getBlob(db, 'snapshots', version) : emptyState();
  validateState(state);
  if ((head.version || '') !== (state.publicVersion || '') || (head.version && head.schema !== 1)) throw new SourceError('Firebase metadata and checkpoint disagree');
  chunkReferences(head.chunks);
  const staged = staging.val() || [];
  if (!Array.isArray(staged) || staged.length > 8000 || !staged.every(path => typeof path === 'string' && stagePath.test(path))) {
    throw new SourceError('Invalid Firebase staging record');
  }
  const geometry = state.geometryVersion ? await getBlob(db, 'geometries', state.geometryVersion) : null;
  validateGeometry(geometry);
  return { head, state, geometry, version, staged };
}

export async function makePlan(previous, result, now = Date.now()) {
  const { head, state: prior, version: priorVersion, staged: interrupted = [] } = previous;
  if (!result.geometry && !Object.keys(result.state.schedules).length) throw new SourceError('No validated schedules or geometry available');
  const published = makePublic(result, now);
  validatePublication(result, published, now);
  const { meta, buildings, powerChunks } = published;
  const publicChanged = head.version !== meta.version;
  const updates = {}, blobs = {};
  const currentChunks = chunkReferences(head.chunks);
  const retainedChunks = chunkReferences(prior.retained);
  const nextState = { ...result.state, published: buildings, publicVersion: meta.version, retained: publicChanged ? head.chunks || {} : prior.retained };
  const wanted = chunkReferences(meta.chunks);

  for (const [tile, data] of Object.entries(result.geometryChunks)) {
    const path = `geo/chunks/${tile}/${meta.chunks[tile].g}`;
    if (!currentChunks.has(path) && !retainedChunks.has(path)) blobs[path] = data;
  }
  for (const [tile, data] of Object.entries(powerChunks)) {
    const path = `power/chunks/${tile}/${meta.chunks[tile].p}`;
    if (!currentChunks.has(path) && !retainedChunks.has(path)) blobs[path] = data;
  }
  for (const path of wanted) {
    if (!Object.hasOwn(blobs, path) && !currentChunks.has(path) && !retainedChunks.has(path)) {
      throw new SourceError('Required chunk is missing from publication');
    }
  }
  if (publicChanged) {
    for (const [id, row] of Object.entries(buildings)) if (!equal(row, prior.published[id])) updates[`power/buildings/${id}`] = row;
    for (const id of Object.keys(prior.published)) if (!Object.hasOwn(buildings, id)) updates[`power/buildings/${id}`] = null;
    for (const [operator, schedule] of Object.entries(result.state.schedules)) {
      if (!equal(schedule, prior.schedules[operator])) updates[`schedules/${operator}`] = schedule;
    }
    for (const key of ['schema', 'chunkZoom', 'extent', 'attribution', 'license', 'version']) {
      if (!equal(meta[key], head[key])) updates[`meta/${key}`] = meta[key];
    }
    for (const [operator, timestamp] of Object.entries(meta.sourceUpdatedAt)) {
      if (head.sourceUpdatedAt?.[operator] !== timestamp) updates[`meta/sourceUpdatedAt/${operator}`] = timestamp;
    }
    for (const [operator, revision] of Object.entries(meta.scheduleVersions)) {
      if (head.scheduleVersions?.[operator] !== revision) updates[`meta/scheduleVersions/${operator}`] = revision;
    }
    for (const [tile, row] of Object.entries(meta.chunks)) if (!equal(row, head.chunks?.[tile])) updates[`meta/chunks/${tile}`] = row;
    for (const tile of Object.keys(head.chunks || {})) if (!Object.hasOwn(meta.chunks, tile)) updates[`meta/chunks/${tile}`] = null;
    updates['meta/updatedAt'] = new Date(now).toISOString();
  }
  for (const path of chunkReferences(nextState.retained)) wanted.add(path);

  const version = digest(nextState);
  const checkpoint = `internal/snapshots/${version}`;
  wanted.add(checkpoint);
  if (version !== priorVersion) {
    blobs[checkpoint] = await encode(nextState);
    updates['internal/current'] = version;
    if (priorVersion) updates[`internal/snapshots/${priorVersion}`] = null;
  }
  if (nextState.geometryVersion) wanted.add(`internal/geometries/${nextState.geometryVersion}`);
  if (nextState.geometryVersion !== prior.geometryVersion) {
    blobs[`internal/geometries/${nextState.geometryVersion}`] = await encode(result.geometry);
    if (prior.geometryVersion) updates[`internal/geometries/${prior.geometryVersion}`] = null;
  }
  for (const path of new Set([...retainedChunks, ...interrupted])) if (!wanted.has(path)) updates[path] = null;
  if (interrupted.length) updates['internal/staged'] = null;
  if (bytes(updates) > LIMIT) throw new SourceError('Atomic Firebase update exceeds size limit');
  const coverage = { addressed: Object.keys(result.geometry?.index || {}).length, assigned: 0, active: 0 };
  for (const row of Object.values(buildings)) {
    if (row.q) coverage.assigned++;
    if (row.s !== 'gray' || row.e) coverage.active++;
  }
  return { updates, blobs, publicChanged, version, meta, interrupted, coverage };
}

export async function commitPlan(db, plan, limit = LIMIT) {
  const { blobs, updates, interrupted } = plan;
  if (!Object.keys(blobs).length && !Object.keys(updates).length) return false;
  const root = db.ref();
  if (bytes(blobs) + bytes(updates) <= limit) {
    await deadline(root.update({ ...blobs, ...updates }));
  } else {
    // Immutable chunks are invisible through the current manifest until the final atomic update.
    const staging = [...new Set([...interrupted, ...Object.keys(blobs)])];
    if (staging.length > 8000) throw new SourceError('Firebase staging record exceeds size limit');
    await deadline(db.ref('internal/staged').set(staging));
    let batch = {}, size = 2;
    for (const [path, data] of Object.entries(blobs)) {
      const entrySize = bytes({ [path]: data });
      if (entrySize + 2 > limit) throw new SourceError('Firebase chunk exceeds size limit');
      if (size + entrySize > limit) { await deadline(root.update(batch)); batch = {}; size = 2; }
      batch[path] = data;
      size += entrySize;
    }
    if (Object.keys(batch).length) await deadline(root.update(batch));
    await deadline(root.update({ ...updates, 'internal/staged': null }));
  }
  return true;
}

async function saveLocal(plan) {
  await mkdir(cacheDirectory, { recursive: true });
  for (const [path, data] of Object.entries(plan.blobs)) {
    if (path.startsWith('internal/snapshots/')) await writeFile(new URL('snapshots.b64', cacheDirectory), data);
    if (path.startsWith('internal/geometries/')) await writeFile(new URL('geometries.b64', cacheDirectory), data);
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run'), schedulesOnly = args.has('--schedules-only');
  const forceGeometry = args.has('--refresh-geometry');
  const skipGeometry = args.has('--skip-geometry');
  const budgets = [...args].filter(arg => arg.startsWith('--address-budget='));
  const addressBudget = budgets.length ? Number(budgets[0].slice('--address-budget='.length)) : sources.addressRequestsPerRun;
  if (budgets.length > 1 || !Number.isInteger(addressBudget) || addressBudget < 1 || addressBudget > 600) {
    throw new SourceError('Address budget must be between 1 and 600 requests');
  }
  if ([...args].some(arg => !budgets.includes(arg) && !['--dry-run', '--schedules-only', '--refresh-geometry', '--skip-geometry', '--needs-geometry'].includes(arg))) throw new SourceError('Unknown argument');
  const hasCredentials = Boolean(process.env.FIREBASE_PROJECT_ID || process.env.FIREBASE_DATABASE_URL || process.env.FIREBASE_SERVICE_ACCOUNT);
  const app = !dryRun || hasCredentials ? initializeApp(credentials()) : null;
  try {
    const db = app ? getDatabase(app) : null;
    const previous = await loadPrevious(db);
    if (args.has('--needs-geometry')) {
      console.log(!schedulesOnly && geometryDue(previous.state, Date.now(), forceGeometry));
      return;
    }
    const result = await collect(previous.state, previous.geometry, { forceGeometry, skipGeometry, schedulesOnly, addressBudget });
    const plan = await makePlan(previous, result);
    const changes = Object.keys(plan.updates).length + Object.keys(plan.blobs).length;
    console.log(`${dryRun ? 'Dry-run' : 'Update'}: ${changes} changed paths, ${Object.keys(plan.meta.chunks).length} tiles, ${Object.keys(result.state.schedules).length} schedules`);
    if (result.geometry) console.log(`Coverage: ${plan.coverage.active} current statuses, ${plan.coverage.assigned}/${plan.coverage.addressed} buildings with an assigned queue, ${result.geometry.count} buildings total`);
    if (result.addressProgress) console.log(`DTEK lookup: ${result.addressProgress.requests}/${addressBudget} requests, ${result.addressProgress.checked} checked, ${result.addressProgress.confirmed} with a queue, ${result.addressProgress.remaining} due`);
    const changed = !dryRun && await commitPlan(db, plan);
    if (changed) await saveLocal(plan);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
  } finally {
    if (app) await deleteApp(app);
  }
}

if (isMain(import.meta.url)) {
  try { await main(); }
  catch (error) {
    // SDK errors can contain connection context. Never log raw errors, env or credentials.
    console.error(error instanceof SourceError ? error.message : 'Update failed during validation or Firebase I/O');
    process.exitCode = 1;
  }
}
