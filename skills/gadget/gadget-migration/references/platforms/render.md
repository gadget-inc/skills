# Render

## What is this?

Render runs the web server, a background worker, cron jobs, Postgres, and Key Value (a Redis-compatible store) as services, described in one `render.yaml` Blueprint. Most of what goes wrong is in that file: a Key Value that deletes queued jobs, a worker that never hears `SIGTERM`, and migrations sent through the connection pool. Gadget's guide: https://docs.gadget.dev/guides/moving-to-another-platform/render

For Render itself (Blueprint syntax, the CLI, service types), load Render's `render-deploy` skill, and `render-blueprints` when you edit `render.yaml`: `render skills install` with Render CLI 2.10 or later, or `npx skills add render-oss/skills` (https://github.com/render-oss/skills). This file covers only what breaks or changes because the app came from Gadget.

Read [common.md](common.md) first.

## Checks to run

```bash
node path/to/skills/gadget-migration/scripts/preflight.ts path/to/new-app --platform render
```

| Check | What it catches | How to check by hand |
|---|---|---|
| `render/keyvalue-eviction` | The queue's Key Value without `maxmemoryPolicy: noeviction`. The default, `allkeys-lru`, deletes jobs when memory is full | `render kv get my-app-queue --environment production -o json` shows `"maxmemoryPolicy"`. Fix a live one with `render kv update my-app-queue --memory-policy noeviction` |
| `render/keyvalue-persistence` | A queue with `persistenceMode: off` (memory only) or `snapshot`, or with `plan: free`, whose storage [Render's free instance page](https://render.com/docs/free#free-key-value) describes | The same `render kv get` output shows `"persistenceMode"` |
| `render/worker-command` | A worker with no `dockerCommand`, which runs the Dockerfile's `CMD` (the template's web server), or one that starts through `npm`, `yarn`, or `pnpm` | |
| `render/worker-entrypoint` | A native Node worker with an install-only build and a missing source file in a literal `node` command or package script | Run the exact build and start commands from the worker's `rootDir` in a clean checkout. For generated files and Docker images, check the built artifact. Verify that the worker consumes a test job. |
| `render/shutdown-delay` | A worker on the default 30 seconds between `SIGTERM` and `SIGKILL`, or a `maxShutdownDelaySeconds` over 300 | Compare the delay with the longest `timeoutMS` in `MIGRATION_INVENTORY.md` |
| `render/migrate-on-start`, `render/no-migrations` | Prisma migrations on startup or no visible deploy step for Prisma migrations | |
| `render/sql-migrations` | A web service with database settings and SQL table definitions but no recognizable migration command | Trace the pre-deploy command or external pipeline. Run it against an empty test database before starting the web service and worker. Repeat the deployment and verify the existing rows survive. |
| `render/prisma-generate` | A `dockerCommand` that skips the template's `docker-start`, with no `prisma generate` in the Dockerfile | |
| `render/migrations-through-pool` | Prisma's `directUrl` variable, or the variable a migrating service uses, set from `connectionPoolString` | `render psql my-app-db -c "select pid from pg_locks where locktype = 'advisory' and objid = 72707369"` lists a stuck lock |
| `render/owner-skips-rls` | A table with row-level security that isn't forced, while the app connects with a `fromDatabase` URL, as the user that owns the tables. The guide's [Rewrite permissions and shop tenancy](https://docs.gadget.dev/guides/moving-to-another-platform/render#rewrite-permissions-and-shop-tenancy) gives the separate role | `psql "$DATABASE_URL" -f path/to/skills/gadget-migration/scripts/db-check.sql` |
| `render/health-check`, `render/single-instance` | A web service with no `healthCheckPath`, or one instance in production | `curl -sS -o /dev/null -w '%{http_code}\n' https://app.example.com/healthz` prints `200` |
| `render/open-to-internet` | A database with no `ipAllowList`, or any `0.0.0.0/0` entry | |
| `render/env-group-secret`, `render/env-group-reference` | `sync: false` in a Blueprint environment group (never set), or a group that references a database or service (fails validation) | |
| `render/shared-database-url` | A group sets the app's database URL, or a service may get it from a group outside the Blueprint | Check linked groups in the dashboard. Remove the runtime URL from them and verify each preview connects to its own database. |
| `render/region` | A service that reads a database or service in another region | |
| `render/free-plan`, `render/disk` | `plan: free` on a production service or database, whose limits are on [Render's free instance page](https://render.com/docs/free), and a persistent disk used as file storage | |
| `render/cron-job` | Every cron job: it runs from the moment a sync creates it | Add it in the cutover's **Move tokens** step only |
| `render/workflows-start` | `startTask` called outside a rate-limited queue job, so a burst over the workspace's [start limit](https://render.com/docs/workflows-limits#api-rate-limits) gets `429` errors nothing retries | Copy the slug from the task's page in the dashboard |
| `render/blueprint-unreadable` | A `render.yaml` the script can't parse | Validate it as `render-blueprints` describes, or against the JSON schema at https://render.com/schema/render.yaml.json, which needs no login |

Run these additional checks in Render.

- **The worker heard its eviction warning:** `render logs --resources <worker-service-id> --text "Eviction policy" --limit 5` prints nothing on a correct Key Value. BullMQ logs the warning once per connection.
- **A limit that must hold during deploys:** `render kv-cli my-app-queue`, then `HGET bull:external:meta concurrency`. It prints the global concurrency, or nothing when the only limit is each worker's `concurrency` option, which the deploy overlap doubles.
- **Outbound addresses for Shopify's allowlist:** the service's **Connect** > **Outbound** tab lists them. Add them as addresses or ranges next to Gadget's ASN; they need no ASN or country. Render's own ASN, `397273`, doesn't announce ranges such as Oregon's `216.24.60.0/24`, which come from Amazon's `16509` ([IP allowlists](https://docs.gadget.dev/guides/moving-to-another-platform/render#ip-allowlists)).

## Failure signatures

| You see | Cause | Fix |
|---|---|---|
| `IMPORTANT! Eviction policy is allkeys-lru. It should be "noeviction"` in the worker log, and jobs that never run, though every `add` succeeded | Key Value created without `maxmemoryPolicy` | `maxmemoryPolicy: noeviction` in `render.yaml`, or `render kv update` as above ([Create a Key Value instance](https://docs.gadget.dev/guides/moving-to-another-platform/render#create-a-key-value-instance-for-your-queue)) |
| `Error: P1002` with `Timed out trying to acquire a postgres advisory lock (SELECT pg_advisory_lock(72707369)). Timeout: 10000ms.` in the pre-deploy log | An earlier `prisma migrate deploy` ran through the pool on port 6432. The pool keeps Migrate's session-level lock on its server connection after Migrate exits, so even a migration over the direct URL waits for it | Set `directUrl`'s variable from `property: connectionString`, then end the holder: `select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and objid = 72707369` ([Connect through the connection pool](https://docs.gadget.dev/guides/moving-to-another-platform/render#connect-through-the-connection-pool)) |
| ``The table `public.Session` does not exist in the current database.`` on the first request | `dockerCommand: npm run start` replaced the template's `docker-start`, and no `preDeployCommand` runs migrations | `preDeployCommand: npx prisma migrate deploy` on the web service |
| `prepared statement "s0" already exists` through `connectionPoolString` | Render doesn't publish its PgBouncer version, and its pool string has no query string for `pgbouncer=true` | Add the parameter in code, as in [Connect through the connection pool](https://docs.gadget.dev/guides/moving-to-another-platform/render#connect-through-the-connection-pool) |
| `job stalled more than allowable limit` after two deploys close together, or after an environment group edit | Each deploy killed a job that outlived the shutdown delay, and a group edit redeploys every linked service with auto-deploy on | Jobs shorter than `maxShutdownDelaySeconds`, or a Workflows task ([Check your host's time limits](https://docs.gadget.dev/guides/moving-to-another-platform/render#check-your-host-s-time-limits)) |
| `Failed to run task:` from `startTask`, a `ClientError` with `statusCode` `429` | More starts than the workspace's limit, 50 a minute on Hobby and 150 a second on Pro or higher ([API rate limits](https://render.com/docs/workflows-limits#api-rate-limits)). Render rejects them instead of queuing | Start runs from a rate-limited queue, as in the example below |

## Complete examples

### A Blueprint with production and staging

Each environment has its own database, Key Value, and Shopify app. Validate the Blueprint as `render-blueprints` describes. The [JSON schema](https://render.com/schema/render.yaml.json) needs no login.

Set `DATABASE_URL` with `sync: false` on each web service and worker. Enter that environment's [app role URL](https://docs.gadget.dev/guides/moving-to-another-platform/render#rewrite-permissions-and-shop-tenancy) on each service. Keep `DIRECT_DATABASE_URL` on the web service for migrations with the database owner. Test the app role through the pool on staging before switching.

[Render previews](https://render.com/docs/preview-environments) can inherit values from dashboard groups. Keep database URLs and other production-only credentials out of those groups. Render omits `sync: false` values from previews, so give each preview its own credentials. For an [existing Blueprint](https://render.com/docs/blueprint-spec#prompting-for-secret-values), set the value manually on each service before removing the old group entry. Updating the YAML alone won't move the secret.

Supply `SHOPIFY_API_KEY` and `SHOPIFY_API_SECRET` to the web service and worker, and `RENDER_API_KEY` to the worker that starts Workflows. Use the same per-service pattern for secrets that previews must never receive. Omit the dashboard group links if you have no secrets to share.

```yaml
# in render.yaml
projects:
  - name: my-app
    environments:
      - name: production
        envVarGroups:
          # values only: a group defined here can't hold sync: false secrets or reference a database.
          # Create my-app-secrets in the dashboard only for values safe to share with previews.
          - name: my-app-config
            envVars:
              - { key: APP_ENV, value: production }
              - { key: SHOPIFY_APP_URL, value: https://app.example.com }
              - { key: SCOPES, value: "read_products,write_products" }
        services:
          - type: web
            name: my-app-web
            runtime: docker
            region: oregon
            plan: 1c-2g
            numInstances: 2
            healthCheckPath: /healthz
            # the server only; migrations run once per deploy, before it starts
            dockerCommand: npm run start
            preDeployCommand: npx prisma migrate deploy
            autoDeployTrigger: checksPass
            domains: [app.example.com]
            envVars:
              - key: DATABASE_URL
                sync: false
              # migrations run as the default user, which owns the tables
              - key: DIRECT_DATABASE_URL
                fromDatabase: { name: my-app-db, property: connectionString }
              - key: REDIS_URL
                fromService: { type: keyvalue, name: my-app-queue, property: connectionString }
              - fromGroup: my-app-config
              - fromGroup: my-app-secrets
          - type: worker
            name: my-app-worker
            runtime: docker
            region: oregon
            plan: 1c-2g
            # node itself, so SIGTERM reaches the worker; npm run build compiles it (see common.md)
            dockerCommand: node build/worker.js
            maxShutdownDelaySeconds: 300
            autoDeployTrigger: checksPass
            envVars:
              - key: DATABASE_URL
                sync: false
              - key: REDIS_URL
                fromService: { type: keyvalue, name: my-app-queue, property: connectionString }
              - fromGroup: my-app-config
              - fromGroup: my-app-secrets
          # add in the cutover's Move tokens step, not before. The enqueue script is in common.md
          - type: cron
            name: my-app-prune-audit-logs
            runtime: docker
            region: oregon
            plan: 0.5c-512mb
            schedule: "0 2 * * *"
            dockerCommand: node build/enqueue-prune-audit-logs.js
            envVars:
              - key: REDIS_URL
                fromService: { type: keyvalue, name: my-app-queue, property: connectionString }
          - type: keyvalue
            name: my-app-queue
            region: oregon
            plan: 1g
            # a full instance fails new adds instead of deleting queued jobs
            maxmemoryPolicy: noeviction
            ipAllowList: []
        databases:
          - name: my-app-db
            region: oregon
            plan: 1c-4g
            # room for every model and its indexes before the load; storage never shrinks
            diskSizeGB: 100
            connectionPool: pgbouncer
            ipAllowList: []
      - name: staging
        envVarGroups:
          - name: my-app-staging-config
            envVars:
              - { key: APP_ENV, value: staging }
              - { key: SHOPIFY_APP_URL, value: https://staging.example.com }
              - { key: SCOPES, value: "read_products,write_products" }
        services:
          - type: web
            name: my-app-staging-web
            runtime: docker
            region: oregon
            plan: 0.5c-512mb
            healthCheckPath: /healthz
            dockerCommand: npm run start
            preDeployCommand: npx prisma migrate deploy
            domains: [staging.example.com]
            envVars:
              - key: DATABASE_URL
                sync: false
              - key: DIRECT_DATABASE_URL
                fromDatabase: { name: my-app-staging-db, property: connectionString }
              - key: REDIS_URL
                fromService: { type: keyvalue, name: my-app-staging-queue, property: connectionString }
              - fromGroup: my-app-staging-config
              - fromGroup: my-app-staging-secrets
          - type: worker
            name: my-app-staging-worker
            runtime: docker
            region: oregon
            plan: 0.5c-512mb
            dockerCommand: node build/worker.js
            maxShutdownDelaySeconds: 300
            envVars:
              - key: DATABASE_URL
                sync: false
              - key: REDIS_URL
                fromService: { type: keyvalue, name: my-app-staging-queue, property: connectionString }
              - fromGroup: my-app-staging-config
              - fromGroup: my-app-staging-secrets
          - type: keyvalue
            name: my-app-staging-queue
            region: oregon
            plan: 256mb
            maxmemoryPolicy: noeviction
            ipAllowList: []
        databases:
          - name: my-app-staging-db
            region: oregon
            plan: 0.5c-1g
            diskSizeGB: 10
            connectionPool: pgbouncer
            ipAllowList: []
```

The Dockerfile needs `RUN npx prisma generate` after `COPY . .`, because `npm run start` skips the template's `docker-start` ([common.md](common.md)). The file puts 2 environments in one project, and how many a project can have depends on the workspace's plan, on Render's [pricing page](https://render.com/pricing).

The cron job only adds a job, so Render's one copy at a time covers that script and not the work: a job that outlasts its interval runs alongside the next one on a worker that takes more than one job at a time. Take the transaction-level advisory lock from [background-jobs.md](../background-jobs.md#scheduled-actions) in the job the worker runs.

### Start Workflows runs under the start limit

Start each Render Workflows run from a queued job, because Render rejects starts over its limit with a `429` instead of queuing them. The limit is 50 a minute on Hobby and 150 a second on Pro or higher ([API rate limits](https://render.com/docs/workflows-limits#api-rate-limits)). With BullMQ, for example, the nightly cron job calls `queueReconciliations` with every store's id, and this worker starts at most 40 runs a minute, which fits Hobby. Raise `max` on a higher plan. A workflow service runs only on the `node` and `python` runtimes, so it can't reuse the app's Dockerfile. BullMQ keeps the limiter in Redis, so it holds across every worker instance, including the old one during a deploy:

```typescript
// in app/jobs/reconcile-all-shops.server.ts
// from common.md's app/queues.server.ts
import { connection, workerConnection } from "../queues.server";
import { ClientError, Render } from "@renderinc/sdk";
import { Queue, Worker } from "bullmq";

// copied from the task's page in the Render Dashboard
const TASK_SLUG = "my-app-workflows/reconcileShop";

export const workflowStarts = new Queue("workflow-starts", { connection });

// the date of the most recent 02:00 UTC (the cron's schedule) at or before now, because Render's
// cron doesn't pass the scheduled time; a run that starts late keeps the date of the run it belongs to
export function scheduledDay(now = new Date()) {
  const scheduled = new Date(now);
  scheduled.setUTCHours(2, 0, 0, 0);
  if (scheduled > now) scheduled.setUTCDate(scheduled.getUTCDate() - 1);
  return scheduled.toISOString().slice(0, 10);
}

// one job per store and scheduled run, so a second cron run for the same 02:00 adds nothing
export async function queueReconciliations(shopIds: string[], day = scheduledDay()) {
  await workflowStarts.addBulk(
    shopIds.map((shopId) => ({
      name: "reconcileShop",
      data: { shopId, day },
      opts: { jobId: `reconcile-${shopId}-${day}`, attempts: 7, backoff: { type: "exponential", delay: 1000 } },
    }))
  );
}

export function startWorkflowStartsWorker() {
  // reads RENDER_API_KEY; created here, so a cron script that only queues jobs doesn't need the key
  const render = new Render();
  const worker: Worker = new Worker(
    "workflow-starts",
    async (job) => {
      try {
        // Render returns the first run for a repeated key within 24 hours, so a retry starts nothing new
        const run = await render.workflows.startTask(TASK_SLUG, [job.data.shopId], { idempotencyKey: `reconcile-${job.data.shopId}-${job.data.day}` });
        return run.taskRunId;
      } catch (error) {
        if (error instanceof ClientError && error.statusCode === 429) {
          // pause the whole queue for a minute without using one of the job's attempts
          await worker.rateLimit(60_000);
          throw Worker.RateLimitError();
        }
        throw error;
      }
    },
    { connection: workerConnection(), concurrency: 5, limiter: { max: 40, duration: 60_000 } }
  );
  return worker;
}
```

Build the day from the run's scheduled time, not the clock. With `new Date()`, a run that starts or retries after midnight takes the next day's job ids and idempotency keys, so that store runs twice, and the next night's real run finds its ids taken and starts nothing. Change the hour in `scheduledDay` with the cron's `schedule`, and pass the day on from the cron script to anything else that builds an id from it.

A concurrency limit needs the same treatment. Each worker's `concurrency` option counts only its own jobs, so a deploy doubles it for a minute, and the old instance keeps finishing jobs for up to `maxShutdownDelaySeconds`. Set the limit on the queue once, such as `await externalQueue.setGlobalConcurrency(10)` when the worker starts: BullMQ stores it in `bull:external:meta`, and every instance shares it.

## Cutover

The order in [cutover.md](../cutover.md) holds. On Render, per [Cut over to the new platform](https://docs.gadget.dev/guides/moving-to-another-platform/render#cut-over-to-the-new-platform):

- **Prepare, the backfill:** `render jobs create <worker-service-id> --start-command "npm run backfill"` runs it inside Render with the worker's latest build and variables, which Shopify's allowlist accepts. A one-off job runs up to 30 days, and a deploy of the worker doesn't stop it.
- **Prepare and Catch up, loading records** from a **PostgreSQL dump (.sql)** exported to a ZIP or S3, over the database's external URL on port 5432, not the pool URL on 6432, with your address on the IP allow list only for the load ([Load your records](https://docs.gadget.dev/guides/moving-to-another-platform/render#load-your-records)).
- **Move tokens:** once the jobs that call Shopify have a token, add the cron services to `render.yaml` and sync in this step. The preflight lists each one as `render/cron-job`.
- **Switch URLs and webhooks:** before `shopify app deploy`, the custom domain shows as verified, and `curl -sSf https://app.example.com/healthz` succeeds, which also proves the certificate.
- **During the switch:** don't edit an environment group. Render redeploys every linked service with auto-deploy on, and each worker gets at most `maxShutdownDelaySeconds` to finish its jobs.
- **Rolling back:** a dashboard rollback redeploys an earlier build with that deploy's variables and turns off auto-deploy for the service. It doesn't touch the database, so migrations stay applied. Turn auto-deploy back on once the fix ships ([Moving back](../cutover.md#moving-back)).

## Verification

A development-store rehearsal moved an installed Shopify app and 1,003 synthetic records to a Render web service and Postgres. A separate database role enforced store isolation. The rehearsal copied one new record back to Gadget, linked its different IDs and switched the same installation back to Render with 1,004 records. It used no offline token handoff or production traffic.

Run locally: the Blueprint above against https://render.com/schema/render.yaml.json (fetched 10 November 2026) with Ajv 8.17.1, and through `preflight.ts`; the Workflows starter against a stand-in for Render's API with `@renderinc/sdk` 1.8.0 and BullMQ 6.7.3, typechecked with TypeScript 5.9.3; `allkeys-lru` and `noeviction` with BullMQ on `valkey/valkey:8` (8.1.11), the major version Render runs; a job stalled by two worker kills; `setGlobalConcurrency` across two workers; the `P1002` lock left by `prisma migrate deploy` (Prisma 6.19.3) through PgBouncer 1.25.2 in transaction mode, and the `P2021` error on an unmigrated database.

The rehearsal did not sync the example Blueprint, run the Render CLI commands above or use Render's PgBouncer. Verify prepared statements and migration locks on the actual pool. The CLI flags come from `render --help` in CLI 2.36.0. The pnpm signal test ran for the Railway guide. The Render tests did not measure deploy overlap, platform rollback behavior, the exact `429` response at the start limit or whether a shell passes `SIGTERM` to npm for `dockerCommand`.
