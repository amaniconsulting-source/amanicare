# Growing AmaniCare: what to switch on, and when

The app is ready for growth: each step below is a **setting** in Render (Environment) or a **plan
change** in Neon/Render. No code change is needed. The defaults are right for the pilot (one server).

Before each step, run a load test to see where the current setup reaches its limit.

## Step 1 — Pilot and first months (today)

| Where | Setting |
|---|---|
| Neon | Launch plan, scale-to-zero **off**, autoscaling 0.25 → 2 CU |
| Render | Starter plan, 1 web server |
| `DATABASE_URL` | Neon's **pooled** connection string (contains `-pooler`) |
| `DATABASE_POOL_MAX` | 20 |
| everything else | defaults |

## Step 2 — Hundreds of bills a day: switch on the job queue

Status messages (bill confirmed, bill paid, support alerts) and hospital payouts go through a queue
stored in Postgres. If WhatsApp or FlexPaie is briefly down, messages are retried automatically
(15 s, 30 s, 1 min, … up to 5 times). Payouts are **never retried automatically**: a payout that
fails, or a server that stops in the middle of one, leaves the bill in "payout failed" for an operator,
so a hospital can never be paid twice.

| Setting | Value |
|---|---|
| `JOBS_MODE` | `queue` |
| `WORKER` | `1` (the web server also runs the jobs) |
| `WORKER_CONCURRENCY` | `4` (raise to 8–16 if the queue builds up) |

Login codes, invitations and support replies are always sent straight away: someone is waiting for them.

## Step 3 — Two web servers or more

| Where | Setting |
|---|---|
| Render | larger plan, **2+ instances** |
| `RATE_LIMIT_STORE` | `database` (abuse limits shared by every server) — **required** before adding a 2nd server |
| `JOBS_MODE` | `queue` |

The payment check that runs every 2 minutes, and the queue's housekeeping, automatically run on
one server at a time (Postgres advisory lock). Sessions are already stored in the database.

## Step 4 — Tens of thousands of customers

| Where | Setting |
|---|---|
| Render | add a **Background Worker** service: start command `npm run worker`, same environment |
| Web servers | `WORKER=0` (the separate worker runs the jobs) |
| Neon | add a **read replica**; put its address in `DATABASE_READ_URL` |
| Neon | raise autoscaling max (4–8 CU) |

With `DATABASE_READ_URL`, the admin overview and the customer, payment, message and audit lists read
from the copy, so reports never slow down payments. The copy can be a second or two behind; nothing that
decides a payment ever reads from it.

## Step 5 — Hundreds of thousands to millions

Neon **Scale** plan (uptime SLA), more web servers and workers, monitoring and alerts, regular load
tests, and payment partners' limits (per minute / per day) confirmed in writing.

## Settings reference

| Setting | Default | Meaning |
|---|---|---|
| `DATABASE_POOL_MAX` | 10 | Database connections per server |
| `DATABASE_READ_URL` | — | Read-only copy for reports and admin lists |
| `RATE_LIMIT_STORE` | `memory` | `database` when more than one server runs |
| `JOBS_MODE` | `inline` | `queue`: messages and payouts through the job queue |
| `WORKER` | `1` | Whether this server runs queued jobs |
| `WORKER_CONCURRENCY` | 4 | Jobs run at the same time per server |
| `BILL_LIST_LIMIT` | 500 | Most recent bills in each person's list |

The server prints its growth settings at start-up, e.g.
`Growth: limits memory · jobs inline · db pool 10`.

## Tested

The full test suite runs in every mode: `npm test` (defaults), `JOBS_MODE=queue npm test`,
`RATE_LIMIT_STORE=database npm test`.
