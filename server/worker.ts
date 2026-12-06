// Separate job worker (JOBS_MODE=queue, WORKER=0 on the web servers): `npm run worker`.
// Processes queued notifications and payouts. Several workers can run at once.
import * as Sentry from '@sentry/node';
import { config } from './config.js';
import { openDb, closeDb } from './db.js';
import { startWorker, stopWorker } from './jobs.js';
// Registers the job handlers.
import './messaging/index.js';
import './payments/flow.js';

if (config.jobsMode !== 'queue') {
  console.error('[worker] JOBS_MODE is not "queue": nothing to do.');
  process.exit(1);
}
openDb();
config.worker = true;
startWorker();
const stop = async () => { stopWorker(); await Sentry.flush(2000); await closeDb(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
