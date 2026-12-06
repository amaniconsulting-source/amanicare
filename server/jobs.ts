// Background jobs: WhatsApp notifications and hospital payouts.
//
// JOBS_MODE=inline (default): dispatch() runs the work straight away, exactly as before.
// JOBS_MODE=queue: dispatch() stores a job in Postgres and a worker runs it, with retries and backoff.
//   The worker runs inside the web server (WORKER=1, default) or in a separate process (npm run worker),
//   and several workers can run side by side: each job is claimed by one of them (FOR UPDATE SKIP LOCKED).
//
// Payout jobs run once (maxAttempts 1): a payout that fails is never retried on its own, an operator decides.
import * as Sentry from '@sentry/node';
import { config } from './config.js';
import { all, one, run, runExclusive } from './db.js';

type Handler = (payload: any) => Promise<void>;
const handlers = new Map<string, Handler>();

export function registerJob(kind: string, fn: Handler): void { handlers.set(kind, fn); }

export interface DispatchOptions {
  /** The same key is never queued twice (e.g. one payout per collection). */
  dedupeKey?: string;
  /** Attempts before the job is marked failed. Default 5; payouts use 1. */
  maxAttempts?: number;
  /** Delay before the first run, in ms. */
  delayMs?: number;
}

/** Runs the work now (inline mode) or queues it (queue mode). */
export async function dispatch(kind: string, payload: unknown, opts: DispatchOptions = {}): Promise<void> {
  const fn = handlers.get(kind);
  if (!fn) throw new Error(`No job handler for ${kind}`);
  if (config.jobsMode === 'inline') return fn(payload);
  await enqueue(kind, payload, opts);
}

export async function enqueue(kind: string, payload: unknown, opts: DispatchOptions = {}): Promise<void> {
  await run(
    `INSERT INTO jobs(kind, payload, max_attempts, run_after, dedupe_key)
     VALUES($1, $2, $3, now() + ($4 || ' milliseconds')::interval, $5)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    kind, JSON.stringify(payload ?? null), opts.maxAttempts ?? 5, String(opts.delayMs ?? 0), opts.dedupeKey ?? null);
  wake();
}

interface JobRow { id: string; kind: string; payload: string; attempts: number; max_attempts: number }

/** Wait before retry n (1-based): 15 s, 30 s, 1 min, 2 min, … capped at 30 min. */
export function backoffMs(attempt: number): number {
  return Math.min(30 * 60_000, 15_000 * 2 ** Math.max(0, attempt - 1));
}

/** Claims up to `limit` ready jobs and runs them. Returns how many ran. */
export async function processJobsOnce(limit = config.workerConcurrency): Promise<number> {
  const jobs = await all<JobRow>(
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_at = now(), updated_at = now()
     WHERE id IN (SELECT id FROM jobs WHERE status = 'pending' AND run_after <= now()
                  ORDER BY run_after, id LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING id, kind, payload, attempts, max_attempts`, limit);
  await Promise.all(jobs.map(runJob));
  return jobs.length;
}

async function runJob(job: JobRow): Promise<void> {
  const fn = handlers.get(job.kind);
  try {
    if (!fn) throw new Error(`No job handler for ${job.kind}`);
    await fn(JSON.parse(job.payload));
    await run("UPDATE jobs SET status = 'done', last_error = NULL, locked_at = NULL, updated_at = now() WHERE id = $1", job.id);
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    if (job.attempts < job.max_attempts) {
      await run(`UPDATE jobs SET status = 'pending', last_error = $1, locked_at = NULL, updated_at = now(),
                 run_after = now() + ($2 || ' milliseconds')::interval WHERE id = $3`, msg, String(backoffMs(job.attempts)), job.id);
    } else {
      await run("UPDATE jobs SET status = 'failed', last_error = $1, locked_at = NULL, updated_at = now() WHERE id = $2", msg, job.id);
      console.error(`[jobs] ${job.kind} #${job.id} failed after ${job.attempts} attempt(s): ${msg}`);
      Sentry.captureException(e, { tags: { area: 'jobs', kind: job.kind } });
    }
  }
}

/** Housekeeping, run by one server at a time: jobs stuck in "running" (a server stopped mid-job) go
 *  back to the queue, and finished jobs older than 14 days are deleted. Payouts stuck mid-run are marked
 *  failed rather than re-run, so a hospital is never paid twice. */
export async function jobsUpkeep(): Promise<void> {
  await run(`UPDATE jobs SET status = 'failed', last_error = 'stopped while running', locked_at = NULL, updated_at = now()
             WHERE status = 'running' AND locked_at < now() - interval '10 minutes' AND attempts >= max_attempts`);
  await run(`UPDATE jobs SET status = 'pending', locked_at = NULL, updated_at = now()
             WHERE status = 'running' AND locked_at < now() - interval '10 minutes'`);
  await run("DELETE FROM jobs WHERE status = 'done' AND updated_at < now() - interval '14 days'");
}

/** Counts by status, for the admin health view. */
export async function jobStats(): Promise<Record<string, number>> {
  const rows = await all<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM jobs GROUP BY status');
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

// ---------- the worker loop ----------
let running = false;
let timer: NodeJS.Timeout | null = null;
let wakeUp: (() => void) | null = null;
let upkeepTimer: NodeJS.Timeout | null = null;

function wake(): void { wakeUp?.(); }

/** Starts processing queued jobs in this process (queue mode only). */
export function startWorker(opts: { pollMs?: number } = {}): void {
  if (running || config.jobsMode !== 'queue') return;
  running = true;
  const pollMs = opts.pollMs ?? 1000;
  const loop = async () => {
    while (running) {
      let n = 0;
      try { n = await processJobsOnce(); }
      catch (e) { console.warn('[jobs] worker:', (e as Error).message); }
      if (n === 0 && running) await new Promise<void>((r) => { wakeUp = r; timer = setTimeout(r, pollMs); });
      wakeUp = null;
    }
  };
  void loop();
  const upkeep = () => runExclusive('jobs-upkeep', jobsUpkeep).catch((e) => console.warn('[jobs] upkeep:', (e as Error).message));
  upkeepTimer = setInterval(upkeep, 5 * 60_000); upkeepTimer.unref();
  console.log(`[jobs] worker started (${config.workerConcurrency} at a time)`);
}

export function stopWorker(): void {
  running = false;
  if (timer) clearTimeout(timer);
  if (upkeepTimer) clearInterval(upkeepTimer);
  wakeUp?.();
}

/** Waits until no job is pending or running (tests and graceful shutdown). */
export async function drainJobs(timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await one<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE status IN ('pending','running') AND run_after <= now()");
    if (!r!.n) return;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('jobs did not finish in time');
}
