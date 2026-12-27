# Pitfalls on every host

## What is this?

Gadget's guides for each platform repeat a handful of mistakes, because they happen on every host: a URL that loses its slash, a migration written for SQLite, a worker that never hears `SIGTERM`, a database role that skips row-level security. This file covers those once. Read it before the platform file, then read the platform file for what changes there:

| Moving to | Reference | Docs guide |
|---|---|---|
| Vercel | [vercel.md](vercel.md) | https://docs.gadget.dev/guides/moving-to-another-platform/vercel |
| Render | [render.md](render.md) | https://docs.gadget.dev/guides/moving-to-another-platform/render |
| Railway | [railway.md](railway.md) | https://docs.gadget.dev/guides/moving-to-another-platform/railway |
| Fly.io | [fly-io.md](fly-io.md) | https://docs.gadget.dev/guides/moving-to-another-platform/fly-io |
| Google Cloud | [google-cloud.md](google-cloud.md) | https://docs.gadget.dev/guides/moving-to-another-platform/google-cloud |
| AWS | [aws.md](aws.md) | https://docs.gadget.dev/guides/moving-to-another-platform/aws |
| Azure | [azure.md](azure.md) | https://docs.gadget.dev/guides/moving-to-another-platform/azure |
| Supabase | [supabase.md](supabase.md) | https://docs.gadget.dev/guides/moving-to-another-platform/supabase |
| Cloudflare Workers | [cloudflare.md](cloudflare.md) | https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare |
| Hookdeck for webhooks | [hookdeck.md](hookdeck.md) | https://docs.gadget.dev/guides/moving-to-another-platform/hookdeck |
| Inngest for jobs | [inngest.md](inngest.md) | https://docs.gadget.dev/guides/moving-to-another-platform/inngest |
| Trigger.dev for jobs | [trigger-dev.md](trigger-dev.md) | https://docs.gadget.dev/guides/moving-to-another-platform/trigger-dev |

The examples use Shopify's React Router app template, Prisma, and BullMQ, because most Gadget apps move to that stack. The checks work the same with other frameworks and clients.

## Checks to run

Run the preflight script against the new app's repository. It finds every platform it can see from the config files, and `--platform` picks them yourself:

```bash
node path/to/skills/gadget-migration/scripts/preflight.ts path/to/new-app
node path/to/skills/gadget-migration/scripts/preflight.ts path/to/new-app --platform render
```

It needs Node 22.18+ or 23.6+ and no dependencies, and it exits with 1 when it finds an error, or with 2 when it can't run the checks, such as for a wrong directory or flag. Each finding gives the file and line, the error you'd see, the fix, and the docs section. Findings under "Check by hand" are things only a dashboard, CLI, or database can show. `--json` prints the same findings for another script.

Give it the app's own directory, the one with the app's `package.json`. In a monorepo that's a folder such as `apps/web`, not the workspace root: every check reads `package.json`, the Dockerfile, and the platform's config only in the directory it's given. Pointed at a workspace root, or given a `--platform` whose config isn't there, it reports `common/app-directory` and names the folder to run it on.

Then check the database as the app sees it. Use the exact URL the app connects with, pooled or not, because the role and the pooler are what you're checking:

```bash
psql "$DATABASE_URL" -f path/to/skills/gadget-migration/scripts/db-check.sql
```

psql stops at parameters that only Prisma reads, with `invalid URI query parameter: "pgbouncer"`. Remove `pgbouncer`, `connection_limit`, `pool_timeout`, and `schema` from the URL first. Keep the host, port, and user, which are what the script checks.

| Check | What a problem means |
|---|---|
| role bypasses row-level security | You're connected as a superuser or a role with `BYPASSRLS`, such as Railway's `postgres` or Supabase's `postgres`. Every shop policy is ignored, so a query with no store set returns every store's rows. |
| owns tables with row-level security | The role ran the migrations, so it owns the tables and skips their policies, as `fly-user` does on Fly.io. Connect the app as another role, or `alter table ... force row level security`. |
| tables with no policy for this role | Row-level security is on and nothing grants this role rows, so reads return 0 rows with no error. |
| views that skip row-level security | A view without `security_invoker` reads its tables as the view's owner, so it can return every store's rows. On Postgres 15 and later, run `alter view ... set (security_invoker = true)`. |
| pgvector reachable | `vector` lives in a schema this role can't use or doesn't search, as on Supabase. Similarity queries fail with `operator does not exist: extensions.vector <=> unknown`. |
| port | psql reached a different port than Postgres listens on, so a pooler, proxy, or port mapping is in between. The load script and migrations need the direct URL. |
| connections | The connection limit, to size each process's pool against: instances times pool size, plus migrations and one-off jobs, stays under it. |

Three checks need the host itself:

- **Redis eviction:** `redis-cli -u "$REDIS_URL" CONFIG GET maxmemory-policy` should print `noeviction`. Managed Redis that disables `CONFIG` shows it in its settings instead.
- **The egress address:** run `curl -s https://checkip.amazonaws.com` on the host, such as in a one-off job. Add it to Shopify's IP allowlist next to Gadget's ASN, `396982`, in the first form the host supports: a fixed address, the cloud provider's range for the region, or the network's ASN with the country. To find the ASN, run `whois -h whois.cymru.com " -v <address>"` (plain `whois` leaves it empty for AWS addresses). [IP allowlists](https://docs.gadget.dev/guides/moving-to-another-platform#ip-allowlists) has the deadlines.
- **The deployed app's environment:** compare `ggt var list` with the host's variable names before the switch. A worker or job that imports `shopify.server.ts` fails at startup without `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SCOPES`, and `SHOPIFY_APP_URL`.

## Failure signatures

| You see | Cause | Fix |
|---|---|---|
| A request to `https://app.example.comapi/callback`, or a 404 on a path that exists | Code adds a path to `GADGET_APP_URL`, which ends with `/`, and the new value doesn't | `new URL("api/callback", process.env.SHOPIFY_APP_URL)` ([Environment variables](https://docs.gadget.dev/guides/moving-to-another-platform#environment-variables)) |
| `TypeError: Invalid URL` | A host-only variable, such as `VERCEL_URL` or `RAILWAY_PUBLIC_DOMAIN`, used as a URL | Add `https://`, or use your own `SHOPIFY_APP_URL` |
| `type "datetime" does not exist` during `prisma migrate deploy` | Shopify's template ships a SQLite migration (`"expires" DATETIME`) | Delete `prisma/migrations`, run `prisma migrate dev --name init` against a local Postgres, commit ([Install and authenticate merchants](https://docs.gadget.dev/guides/moving-to-another-platform#install-and-authenticate-merchants)) |
| `@prisma/client did not initialize yet` | The image starts with `npm run start` instead of the template's `docker-start`, so nothing runs `prisma generate` after the schema is copied in | `RUN npx prisma generate` after `COPY . .` in the Dockerfile |
| `prepared statement "s0" already exists`, or `prepared statement "s15" does not exist` | A pooler in transaction mode that doesn't keep prepared statements | Add `pgbouncer=true` to a Prisma URL, or turn prepared statements off in your client. See [Prepared statements through a pooler](#prepared-statements-through-a-pooler) |
| `Error: P3009` and `migrate found failed migrations in the target database`, naming `20240530213853_create_session_table` | The first deploy ran the template's SQLite migration and Prisma recorded it as failed, so the fixed migrations won't apply | `npx prisma migrate resolve --rolled-back 20240530213853_create_session_table` against that database, then deploy again ([Install and authenticate merchants](https://docs.gadget.dev/guides/moving-to-another-platform#install-and-authenticate-merchants)) |
| `Error: P3019` and `does not match the one specified in the migration_lock.toml` | `prisma/migrations/migration_lock.toml` still says `sqlite` | Delete `prisma/migrations` and start a Postgres migration history with `prisma migrate dev --name init` |
| `remaining connection slots are reserved for roles with the SUPERUSER attribute`, or `sorry, too many clients already` | Instances times pool size is over the limit | Smaller pools, a cap on instances, or the host's pooler |
| Reads that return 0 rows, updates that change none, and `new row violates row-level security policy for table "audit_log"` on an insert | A query ran without the store set, as a role the policy applies to ([shop-tenancy.md](../shop-tenancy.md)) | Set the store in the transaction. Seeing every store's rows instead means the role skips row-level security |
| `unrecognized configuration parameter "app.shop_id"` on a fresh connection, or `invalid input syntax for type bigint: ""` on a reused one | The same, with a policy that reads `current_setting('app.shop_id')` with no default | Use `nullif(current_setting('app.shop_id', true), '')::bigint` in the policy, and set the store in the transaction |
| `IMPORTANT! Eviction policy is allkeys-lru. It should be "noeviction"` in the BullMQ log | Redis deletes keys when full, and queued jobs vanish without an error | Set `maxmemory-policy noeviction` |
| `OOM command not allowed when used memory > 'maxmemory'` | Redis with `noeviction` is full | Expected with `noeviction`: the add fails loudly and can retry. Add memory |
| `job stalled more than allowable limit` | A worker was killed mid-job more than `maxStalledCount` times, usually by deploys | Close workers on `SIGTERM` and give the host a drain time longer than your longest job |
| `Detected an empty appUrl configuration`, or `Missing values for: apiKey` or `apiSecretKey` | A process that imports `shopify.server.ts` lacks `SHOPIFY_APP_URL`, `SHOPIFY_API_KEY`, or `SHOPIFY_API_SECRET` | Set the Shopify variables on every service that runs the image |
| `403` from Shopify's Admin API after enforcement | The IP allowlist doesn't cover the address the request came from, or a change to it is less than 30 minutes old | Add the host's address, range, or network ([Checks to run](#checks-to-run)), or run the job on the host |

## Complete examples

### Build URLs from the app's origin

`GADGET_APP_URL` is `https://my-app.gadget.app/`, with a slash. Every replacement lacks one: your own `SHOPIFY_APP_URL`, `RENDER_EXTERNAL_URL`, and Railway's and Vercel's host-only variables. Build each URL with `new URL`, which handles both:

```typescript
// in app/app-url.server.ts
// SHOPIFY_APP_URL is the origin Shopify's app template reads, such as https://app.example.com
export function appUrl(path: string): string {
  const origin = process.env.SHOPIFY_APP_URL;
  if (!origin) throw new Error("set SHOPIFY_APP_URL to this environment's origin, such as https://app.example.com");
  // a relative path like "api/callback" resolves against the origin, with or without a trailing slash
  return new URL(path.replace(/^\/+/, ""), origin.endsWith("/") ? origin : `${origin}/`).toString();
}
```

`appUrl("api/callback")` and `appUrl("/api/callback")` both return `https://app.example.com/api/callback`, whether the variable ends with a slash or not.

### Run a BullMQ worker that drains on deploy

Render, Railway, and Fly.io all stop a worker by sending `SIGTERM` and then killing it after a drain time you set. A worker that ignores the signal loses the jobs it holds, and BullMQ reruns them about 30 seconds later, or fails them with `job stalled more than allowable limit` once a job has stalled more than `maxStalledCount` times (1 by default). These three files run the queues, the workers, and the web server's shutdown. They need `bullmq` and `ioredis` in `dependencies`; BullMQ 6 no longer installs ioredis itself.

```typescript
// in app/queues.server.ts
import { Queue } from "bullmq";
import IORedis from "ioredis";

// family 0 tries IPv4 and IPv6, which private networks on Railway and Fly.io need.
// for routes: add fails at once while Redis is down
export const connection = new IORedis(process.env.REDIS_URL!, { family: 0, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
// workers need maxRetriesPerRequest: null, which waits for Redis
export const workerConnection = () => new IORedis(process.env.REDIS_URL!, { family: 0, maxRetriesPerRequest: null });

export const externalQueue = new Queue("external", {
  connection,
  // 7 attempts with 1, 2, 4, 8, 16, and 32 second waits, like Gadget's 6 default retries
  defaultJobOptions: { attempts: 7, backoff: { type: "exponential", delay: 1000 }, removeOnComplete: 1000, removeOnFail: 5000 },
});
// the webhook route sets each job's attempts and deduplication
export const webhookQueue = new Queue("webhooks", { connection, defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 5000 } });
```

```typescript
// in app/worker.server.ts
import { Worker } from "bullmq";
import { workerConnection } from "./queues.server";
import { notifyExternalSystem } from "./services/external.server";
import { runScheduledJob } from "./services/scheduled.server";
import { handleWebhook } from "./services/webhooks.server";

const connection = workerConnection();
const workers = [
  new Worker("external", async (job) => await notifyExternalSystem(job.data.orderId), { connection, concurrency: 10 }),
  // job.data is the { shop, topic, payload, webhookId, cutover } that the webhook route added
  new Worker("webhooks", async (job) => await handleWebhook(job.data), { connection, concurrency: 10 }),
  new Worker("scheduled", async (job) => await runScheduledJob(job.name), { connection, concurrency: 1 }),
];

for (const worker of workers) {
  worker.on("failed", (job, error) => console.error(`job ${job?.id} failed on attempt ${job?.attemptsMade}`, error));
}

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`${signal}: taking no new jobs, closing after the running ones finish`);
  // stops taking jobs and waits for the running ones to finish
  await Promise.all(workers.map((worker) => worker.close()));
  await connection.quit();
  process.exit(0);
}
// SIGTERM on Render, Railway, Cloud Run, and Fly.io with kill_signal = "SIGTERM"; SIGINT is Fly.io's default and Ctrl+C
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
```

```typescript
// in app/entry.server.tsx
// add to the template's entry file: react-router-serve closes its HTTP server on SIGTERM,
// but Node keeps running while the routes' Redis connection is open
import { connection, externalQueue, webhookQueue } from "./queues.server";

process.once("SIGTERM", async () => {
  await Promise.all([externalQueue.close(), webhookQueue.close()]);
  await connection.quit();
});
```

The files under `app/services/` are your own code. `notifyExternalSystem(orderId)` stands for any background action, and `handleWebhook({ shop, topic, payload, webhookId, cutover })` does a webhook's work, which the route in [shopify-webhooks.md](../shopify-webhooks.md#respond-within-5-seconds) queues. `runScheduledJob(name)` calls the function for that job, such as `pruneAuditLogs` in [background-jobs.md](../background-jobs.md#scheduled-actions).

Both handlers listen for `SIGTERM`, which Fly.io sends only with `kill_signal = "SIGTERM"` ([fly-io.md](fly-io.md)).

The worker's handler only runs if the signal reaches Node, so start the worker with `node` and a compiled file. pnpm didn't pass `SIGTERM` on in a test on `node:22-alpine`, and Node's Docker guidance warns that npm can swallow it. The template's Dockerfile installs production dependencies only and its TypeScript imports have no file extensions, so bundle the worker during the build with esbuild, listed under `dependencies`:

```json
// in package.json
{
  "scripts": {
    "build": "react-router build && npm run build:worker",
    "build:worker": "esbuild app/worker.server.ts --bundle --platform=node --format=esm --packages=external --outfile=build/worker.js"
  }
}
```

Then start the worker with `node build/worker.js`. `--packages=external` loads the dependencies from `node_modules` at runtime.

### Queue a scheduled job from the host's cron

Render's cron jobs, Railway's cron services, and Supercronic on Fly.io don't retry a failed run, so have each one add a job to the `scheduled` queue and exit. The queue then retries the work:

```typescript
// in scripts/enqueue-prune-audit-logs.ts
import { Queue } from "bullmq";
import IORedis from "ioredis";

const connection = new IORedis(process.env.REDIS_URL!, { family: 0 });
const queue = new Queue("scheduled", { connection });

// the most recent 02:00 UTC, so a run that starts late keeps its own day
const scheduled = new Date();
scheduled.setUTCHours(2, 0, 0, 0);
if (scheduled.getTime() > Date.now()) scheduled.setUTCDate(scheduled.getUTCDate() - 1);
const day = scheduled.toISOString().slice(0, 10);

// one id per day, so a repeated run adds nothing. 5 attempts in total, like a Gadget scheduled action
await queue.add("pruneAuditLogs", { day }, { jobId: `pruneAuditLogs-${day}`, attempts: 5, backoff: { type: "exponential", delay: 1000 } });

// an open connection keeps the process running, and Railway and Render hold back later runs until it exits
await queue.close();
connection.disconnect();
```

Bundle it like the worker, and have the host's cron run `node build/enqueue-prune-audit-logs.js`:

```bash
npx esbuild scripts/enqueue-prune-audit-logs.ts --bundle --platform=node --format=esm --packages=external --outfile=build/enqueue-prune-audit-logs.js
```

Add that command to the `build` script, without `npx`. The host waits only for this script, so the job itself still takes the advisory lock from [background-jobs.md](../background-jobs.md#scheduled-actions).

### Prepared statements through a pooler

Whether your client works through a transaction-mode pooler depends on the client and the pooler's version, so try it before the switch. This script runs the same query from 20 concurrent callers through the URL you give it. A pooler that mixes up prepared statements fails it with `prepared statement "s0" already exists` or `prepared statement "s0" does not exist`:

```typescript
// in scripts/check-pooler.ts
// run with: DATABASE_URL="<pooled URL>" npx tsx scripts/check-pooler.ts
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const results = await Promise.allSettled(Array.from({ length: 200 }, (_, i) => prisma.$queryRaw`select ${i}::int as n`));
const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
console.log(`${results.length - failures.length} of ${results.length} queries succeeded`);
// each failure names its own statement, such as "s15", so print each kind of error once
const messages = failures.map((f) => String(f.reason?.message ?? f.reason).split("\n").pop()!.replace(/"s\d+"/, '"s<n>"'));
for (const message of new Set(messages)) console.log(message);
await prisma.$disconnect();
process.exit(failures.length ? 1 : 0);
```

Through PgBouncer 1.25.2 in transaction mode, it passed 200 of 200 with `max_prepared_statements = 100`, and failed between 110 and 180 of 200 across runs with it set to 0, with `prepared statement "s15" does not exist` and the like. With Prisma, a failure means adding `pgbouncer=true` to the URL, which turns prepared statements off: the same pooler then passed 200 of 200.

## Cutover

The order in [cutover.md](../cutover.md) holds on every host. The step names here are the ones in the guide's [cutover checklist](https://docs.gadget.dev/guides/moving-to-another-platform#cut-over-to-the-new-platform). Three steps go wrong the same way everywhere:

- **Scheduled work starts the moment the host creates it.** A cron service, schedule, or cron trigger deployed a week early runs in both apps for that week. Add it in the guide's **Move tokens** step, once the jobs that call Shopify have a token.
- **Your computer isn't on the IP allowlist.** Once enforcement is on, the **Prepare** step's backfill from a laptop gets `403` errors. Run it on the host.
- **A rollback doesn't undo migrations.** Keep each migration compatible with the release before it, as [environments.md](../environments.md) describes.

## What wasn't verified

Run on Postgres 18.6, PgBouncer 1.25.2 in transaction mode, Valkey 8, Prisma 6.19.3, BullMQ 6.7.3, and Shopify's React Router template as of October 2026:

- `db-check.sql`, as a superuser, as a role without a policy, through PgBouncer, and with pgvector moved to an `extensions` schema.
- The pooler check against PgBouncer with and without prepared statements, and with `pgbouncer=true`.
- The three Prisma errors: `type "datetime" does not exist`, then `P3009` until `prisma migrate resolve`, and `P3019`.
- The worker, built with the `build:worker` script into the template's Docker image: a running job finished and the container exited 0 two seconds after `SIGTERM`. The template's web server with the `entry.server.tsx` handler exited 6 seconds after `SIGTERM`, the keep-alive time of the last request, and without it Docker killed it at its 30-second stop timeout.

With Redis unreachable, `worker.close()` waits for a connection that never comes, and the host kills the worker at the end of its drain time. Nothing in this file prevents that.

The Hyperdrive, Supavisor, Neon, and Cloud SQL poolers weren't tested here. Their platform files say what was.
