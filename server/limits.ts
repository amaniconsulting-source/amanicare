// Abuse limits (login codes, assistant calls, invitation-code guessing, site password).
// RATE_LIMIT_STORE=memory (default): counted in this server's memory; a restart resets them. Fine for one server.
// RATE_LIMIT_STORE=database: counted in Postgres, shared by every server and kept across restarts. Use it
// as soon as more than one server runs.
import type { IncomingMessage } from 'node:http';
import { HttpError } from './http.js';
import { config } from './config.js';
import { one, run } from './db.js';

const hits = new Map<string, number[]>();

function memoryLimit(key: string, max: number, windowMs: number): void {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((x) => x > now - windowMs);
  if (list.length >= max) throw new HttpError(429, 'too_many_requests');
  list.push(now); hits.set(key, list);
  if (hits.size > 20_000) for (const [k, v] of hits) if (!v.some((x) => x > now - windowMs)) hits.delete(k);
}

async function databaseLimit(key: string, max: number, windowMs: number): Promise<void> {
  const now = Date.now();
  const bucket = Math.floor(now / windowMs);
  const expires = new Date((bucket + 2) * windowMs);
  // One statement: counts the hit atomically, whichever server receives it.
  const r = await one<{ count: number }>(
    `INSERT INTO rate_hits(key, bucket, window_ms, count, expires_at) VALUES($1,$2,$3,1,$4)
     ON CONFLICT (key, bucket, window_ms) DO UPDATE SET count = rate_hits.count + 1
     RETURNING count`, key, bucket, windowMs, expires);
  if (r!.count > max) throw new HttpError(429, 'too_many_requests');
}

/** Refuses with 429 when `key` was used `max` times within `windowMs`. */
export async function limit(key: string, max: number, windowMs: number): Promise<void> {
  if (config.rateLimitStore === 'database') return databaseLimit(key, max, windowMs);
  memoryLimit(key, max, windowMs);
}
export async function resetLimits(): Promise<void> {
  hits.clear();
  if (config.rateLimitStore === 'database') await run('DELETE FROM rate_hits');
}
/** Drops expired database counters (called by the periodic upkeep). */
export async function pruneLimits(): Promise<void> {
  if (config.rateLimitStore === 'database') await run('DELETE FROM rate_hits WHERE expires_at < now()');
}
/** The visitor's address. Behind Cloudflare its own header; else the first X-Forwarded-For entry (Render).
 *  Both can be faked by a client talking to the server directly, so every per-address limit is paired
 *  with an overall limit that faking can't get around. */
export function clientIp(req: IncomingMessage): string {
  const cf = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cf) return cf;
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
}
