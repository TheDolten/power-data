import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import geojsonvt from 'geojson-vt';
import { address } from './addresses.js';
import { SourceError, digest, ordered, request, sources } from './shared.js';

const osmium = promisify(execFile);
const boundaryFile = fileURLToPath(new URL('../config/dnipro.geojson', import.meta.url));
const roadPattern = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|pedestrian|service|cycleway|footway|steps|track)(?:_link)?$/u;
const railPattern = /^(rail|tram|light_rail)$/u;

function osmId(feature) {
  const match = /^([awnr])(\d+)$/u.exec(String(feature.id || ''));
  if (!match) return '';
  if (match[1] !== 'a') return match[0];
  const id = Number(match[2]);
  return `${id % 2 ? 'r' : 'w'}${Math.floor(id / 2)}`;
}

export function slippyTile([lon, lat], zoom) {
  const n = 2 ** zoom;
  return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n)];
}

function inside([x, y], ring) {
  let hit = false;
  for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
    const [x1, y1] = ring[a], [x2, y2] = ring[b];
    if ((y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) hit = !hit;
  }
  return hit;
}

function addressTags(tags) {
  const street = tags['addr:street'], number = tags['addr:housenumber'];
  return typeof street === 'string' && typeof number === 'string' && address(street, number) ? [street, number] : null;
}

function height(tags) {
  const actual = /^(\d+(?:\.\d+)?)\s*(m|ft)?$/iu.exec(String(tags.height || '').trim());
  const measured = actual ? Number(actual[1]) * (actual[2]?.toLowerCase() === 'ft' ? 0.3048 : 1) : 0;
  return Math.round(10 * Math.min(400, Math.max(2, measured || Number(tags['building:levels']) * 3 || 8)));
}

export function buildGeometry(features, { zoom = sources.geometry.chunkZoom, extent = sources.geometry.extent, minimum = sources.geometry.minBuildings } = {}) {
  const buildings = new Map(), roads = new Map(), points = [];
  for (const feature of features) {
    if (!feature.geometry) continue;
    const { type, coordinates } = feature.geometry;
    const id = osmId(feature), tags = feature.properties || {};
    if (!id) continue;
    if (type === 'Point') {
      const pair = addressTags(tags);
      if (pair) points.push([coordinates, pair]);
    } else if ((type === 'Polygon' || type === 'MultiPolygon') && tags.building && tags.building !== 'no') {
      const polygons = type === 'Polygon' ? [coordinates] : coordinates;
      if (!polygons.length || polygons.some(polygon => polygon[0]?.length < 4 || !polygon[0])) continue;
      buildings.set(id, { geometry: feature.geometry, polygons, height: height(tags), addresses: new Map() });
      const pair = addressTags(tags);
      if (pair) buildings.get(id).addresses.set(address(...pair).key, pair);
    } else if ((type === 'LineString' || type === 'MultiLineString') && (roadPattern.test(tags.highway) || railPattern.test(tags.railway))) {
      roads.set(id, { geometry: feature.geometry, properties: { k: tags.highway || tags.railway, n: String(tags.name || '').slice(0, 160) } });
    }
  }
  if (buildings.size < minimum) throw new SourceError('OSM extract: too few buildings');

  const buckets = new Map();
  for (const [id, building] of buildings) {
    for (const [ring] of building.polygons) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const position of ring) {
        const [x, y] = slippyTile(position, zoom);
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      }
      if ((maxX - minX + 1) * (maxY - minY + 1) > 256) throw new SourceError('OSM extract: invalid building bounds');
      for (let x = minX; x <= maxX; x++) for (let y = minY; y <= maxY; y++) {
        const key = `${x}_${y}`;
        if (!buckets.has(key)) buckets.set(key, new Set());
        buckets.get(key).add(id);
      }
    }
  }
  for (const [coordinates, pair] of points) {
    const key = slippyTile(coordinates, zoom).join('_');
    const candidates = [];
    for (const id of buckets.get(key) || []) {
      const building = buildings.get(id);
      if (building.polygons.some(([outer, ...holes]) => inside(coordinates, outer) && !holes.some(hole => inside(coordinates, hole)))) candidates.push(building);
    }
    if (candidates.length === 1) candidates[0].addresses.set(address(...pair).key, pair);
  }

  const index = {}, featuresForTiles = [];
  for (const [id, building] of buildings) {
    const pair = building.addresses.size === 1 ? building.addresses.values().next().value : null;
    const properties = { h: building.height, a: pair };
    if (pair) index[id] = { address: pair, tiles: [] };
    featuresForTiles.push({ type: 'Feature', id, geometry: building.geometry, properties });
  }
  for (const [id, road] of roads) featuresForTiles.push({ type: 'Feature', id, ...road });
  featuresForTiles.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.properties.k ? 1 : -1);
  const vector = geojsonvt({ type: 'FeatureCollection', features: featuresForTiles }, {
    maxZoom: zoom, indexMaxZoom: zoom, indexMaxPoints: 0, extent, buffer: 0, tolerance: 0,
  });
  const chunks = {};
  for (const { z, x, y } of vector.tileCoords) {
    if (z !== zoom) continue;
    const key = `${z}_${x}_${y}`, chunk = {};
    for (const { id, type, geometry, tags } of vector.getTile(z, x, y)?.features || []) {
      if ((type !== 2 && type !== 3) || !geometry.length) continue;
      const lines = geometry.filter(line => line.length >= (type === 3 ? 4 : 2) &&
        new Set(line.map(point => point.join(','))).size >= (type === 3 ? 3 : 2)).map(line => line.flat());
      if (!lines.length) continue;
      if (type === 3) {
        (chunk.b ||= {})[id] = [tags.h, lines, ...(tags.a || [])];
        index[id]?.tiles.push(key);
      } else (chunk.r ||= {})[id] = [tags.k, tags.n, lines];
    }
    if (chunk.b || chunk.r) {
      if (chunk.b) chunk.b = ordered(chunk.b);
      if (chunk.r) chunk.r = ordered(chunk.r);
      chunks[key] = chunk;
    }
  }
  for (const [id, item] of Object.entries(index)) {
    if (!item.tiles.length) delete index[id];
    else item.tiles.sort();
  }
  const versions = ordered(Object.fromEntries(Object.entries(chunks).map(([tile, data]) => [tile, digest(data)])));
  const count = new Set(Object.values(chunks).flatMap(chunk => Object.keys(chunk.b || {}))).size;
  if (count < minimum) throw new SourceError('OSM extract: incomplete building tiles');
  return { index: ordered(index), chunks, versions, count };
}

async function downloadExtract(destination) {
  const url = sources.geometry.extract;
  const checksum = (await request(`${url}.md5`, 'Geofabrik checksum', { as: 'text', limit: 2048 })).match(/^[\da-f]{32}(?=\s)/iu)?.[0];
  if (!checksum) throw new SourceError('Geofabrik: invalid checksum');
  const response = await fetch(url, { signal: AbortSignal.timeout(360_000) }).catch(() => { throw new SourceError('Geofabrik: network failure'); });
  if (!response.ok) {
    await response.body?.cancel();
    throw new SourceError(`Geofabrik: HTTP ${response.status}`);
  }
  const hash = createHash('md5');
  let size = 0;
  const verify = new Transform({ transform(chunk, _, callback) {
    size += chunk.length;
    hash.update(chunk);
    callback(size > 1_600_000_000 ? new SourceError('Geofabrik: extract too large') : null, chunk);
  } });
  await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(destination));
  if (hash.digest('hex') !== checksum.toLowerCase()) throw new SourceError('Geofabrik: checksum mismatch');
  const modified = Date.parse(response.headers.get('last-modified'));
  if (!Number.isFinite(modified)) throw new SourceError('Geofabrik: missing source timestamp');
  return new Date(modified).toISOString();
}

export async function fetchGeometry() {
  const directory = await mkdtemp(join(tmpdir(), 'power-data-osm-'));
  const source = join(directory, 'ukraine.osm.pbf'), city = join(directory, 'dnipro.osm.pbf');
  const selected = join(directory, 'features.osm.pbf'), output = join(directory, 'features.geojsonseq');
  const run = args => osmium('osmium', args, { timeout: 240_000, windowsHide: true, maxBuffer: 256_000 })
    .catch(() => { throw new SourceError(`OSM extract: osmium ${args[0]} failed`); });
  try {
    await run(['--version']);
    const sourceUpdatedAt = await downloadExtract(source);
    await run(['extract', '--strategy=smart', '--polygon', boundaryFile, source, '-o', city]);
    await run(['tags-filter', city, 'w/building', 'r/building', 'w/highway', 'w/railway', 'n/addr:housenumber', '-o', selected]);
    await run(['export', selected, '-a', 'id,type', '--add-unique-id=type_id', '-f', 'geojsonseq', '-o', output]);
    const features = [];
    const reader = createInterface({ input: createReadStream(output), crlfDelay: Infinity });
    for await (const line of reader) if (line.trim()) features.push(JSON.parse(line.replace(/^\x1e/, '')));
    return { ...buildGeometry(features), sourceUpdatedAt };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
