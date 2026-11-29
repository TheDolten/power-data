import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const sources = JSON.parse(readFileSync(new URL('../config/sources.json', import.meta.url), 'utf8'));
export const MINUTE = 60_000;
export const DAY = 1440 * MINUTE;
export const isMain = url => Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === url;
export const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const digest = value => sha(JSON.stringify(value)).slice(0, 24);
export const ordered = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));

export class SourceError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function request(url, label, { as = 'json', limit = 2_000_000, fetcher = fetch } = {}) {
  let response;
  try {
    response = await fetcher(url, {
      headers: { 'User-Agent': 'power-data/1.0 (Dnipro consumer outage schedules)', accept: as === 'json' ? 'application/json' : 'text/html' },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new SourceError(`${label}: HTTP ${response.status}`, response.status);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) throw new SourceError(`${label}: response too large`);
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return as === 'json' ? JSON.parse(text) : text;
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw new SourceError(`${label}: ${response?.ok ? 'invalid or incomplete response' : 'network failure'}`);
  }
}

export async function runSource(task) {
  try {
    process.stdout.write(JSON.stringify(await task()) + '\n');
  } catch (error) {
    console.error(error instanceof SourceError ? error.message : 'Source validation failed');
    process.exitCode = 1;
  }
}
