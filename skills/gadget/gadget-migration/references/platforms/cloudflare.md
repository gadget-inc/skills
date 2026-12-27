# Cloudflare

## What is this?

On Cloudflare the app runs as a Worker, a function Cloudflare starts for each request or event, with Workflows and Queues for background actions, Cron Triggers for scheduled actions, and R2 for files. Its database is either D1, Cloudflare's SQLite database, or Postgres outside Cloudflare reached through Hyperdrive. Each Wrangler environment, such as `staging`, deploys as a separate Worker with its own bindings, its handles to those services.

This file's examples use Hyperdrive, and the D1 note under "Complete examples" says what changes. Checks and failure rows marked **Hyperdrive** or **D1** apply to that database only.

For Cloudflare itself (product choice, bindings, Wrangler commands and config), load Cloudflare's `cloudflare` and `wrangler` skills: in Claude Code, `/plugin marketplace add cloudflare/skills` then `/plugin install cloudflare@cloudflare`; elsewhere, `npx skills add https://github.com/cloudflare/skills`. That skill prefers the `cf` CLI for new projects; with this file's `wrangler.jsonc`, use Wrangler.

Install version 1 of the Vite plugin, `npm install --save-dev @cloudflare/vite-plugin@^1 wrangler`. npm's `latest` is version 2, which reads `cloudflare.config.ts` instead of `wrangler.jsonc` and deploys with `cf` ([Migrate from v1 to v2](https://developers.cloudflare.com/workers/vite-plugin/v2-beta/)).

Read [common.md](common.md) first.

## Checks to run

```bash
node path/to/skills/gadget-migration/scripts/preflight.ts path/to/new-app --platform cloudflare
```

| Check | What it catches | How to check by hand |
|---|---|---|
| `cloudflare/vite-plugin-v2` | `@cloudflare/vite-plugin` 2 or later, or `latest`, in an app with a Wrangler configuration file, which version 2 doesn't read | `npm ls @cloudflare/vite-plugin` prints a version that starts with 1 |
| `cloudflare/entry-pipeable-stream`, `cloudflare/prisma-client` | Two template files that expect Node: `entry.server.tsx` and Prisma's default client. On D1 the Prisma fix is `@prisma/adapter-d1` | |
| `cloudflare/postgres-session-storage` | **Hyperdrive.** The template's other Node file: Shopify's PostgreSQL session storage | |
| `cloudflare/module-scope-client` | **Hyperdrive.** A `pg` or `postgres` client created when the module loads | |
| `cloudflare/kv-session-storage`, `cloudflare/long-running-worker` | Shopify sessions in Workers KV, and a BullMQ `Worker`, which needs a process that never stops. With Containers, or a Fly.io, Render, Railway, or Cloud Run config beside `wrangler.jsonc`, the worker can run there, so it's a warning | |
| `cloudflare/env-not-inherited` | Bindings, `vars`, or `secrets` at the top of the file that an environment leaves out | `npx wrangler deploy --dry-run --env staging` warns for each, and `npx wrangler secret list --env production` should list every name in `secrets.required` |
| `cloudflare/shared-resource-name` | One queue, Workflow, bucket, Hyperdrive id, D1 id, or KV id in two environments | `npx wrangler queues info my-app-external` names one consumer, `my-app-production` |
| `cloudflare/build-env-mismatch` | A script that builds for one environment and deploys another with `--env`, or passes `--env` and builds with no `CLOUDFLARE_ENV`. A script that builds with no `CLOUDFLARE_ENV` at all is meant to run as `CLOUDFLARE_ENV=staging npm run deploy`, so it's a warning only when `vite.config.ts` doesn't stop such a build, as the one below does | After `CLOUDFLARE_ENV=production react-router build`, `npx wrangler deploy --dry-run` lists what would deploy |
| `cloudflare/types-without-env`, `cloudflare/types-strict-vars` | `wrangler types` without `--env`, or with literal types for a var the template's `vite.config.ts` assigns | |
| `cloudflare/no-placement` | **Hyperdrive.** Hyperdrive with no `placement` | |
| `cloudflare/cron-weekday`, `cloudflare/queue-max-retries`, `cloudflare/webhook-waituntil`, `cloudflare/r2-dev-url` | A numeric weekday in a cron (1 is Sunday), a consumer on the default 3 retries, webhook work in `waitUntil`, and public files on `r2.dev` | |
| `cloudflare/crons-before-cutover` | Cron Triggers, which run from the deploy that adds them | The Worker's Settings > Trigger events in the dashboard. Locally, `curl -X POST "http://localhost:5173/cdn-cgi/handler/scheduled?cron=0+2+*+*+*"` runs that cron's handler |
| `cloudflare/hyperdrive-caching` | **Hyperdrive.** Hyperdrive's 60-second read cache | `npx wrangler hyperdrive get <id>` shows `"caching": { "disabled": true }` |
| `cloudflare/r2-cors` | Presigned uploads with no CORS rule on the bucket | `npx wrangler r2 bucket cors list my-app-files` |
| `cloudflare/d1-transaction` | **D1.** `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, or `RELEASE` sent through a D1 binding's `prepare()` or `exec()` | |
| `cloudflare/d1-postgres-sql` | **D1.** Postgres SQL in a string passed to a D1 binding or in a D1 migration: advisory locks, `set_config` and `current_setting`, `::` casts, `= any(...)`, `now()`, `ilike`, the jsonb operators `@>` and `#>>`, and `serial` columns. It skips `text[]`, `timestamptz`, and `jsonb` column types, which SQLite accepts | `npx wrangler d1 migrations apply my-app-staging-db --env staging --local` runs the migrations against local D1 |
| `cloudflare/d1-columns`, `cloudflare/d1-vector` | **D1.** A table in the migrations, or a Prisma model, with more than 100 columns, and a `vector(n)` column, a Prisma `Unsupported("vector(...)")` field, or a pgvector operator such as `<=>` | |
| `cloudflare/d1-bound-parameters` | **D1.** A multi-row insert built from one `"(?, ?, ?)"` per row, with nothing in the function that splits the rows. A warning, because the row count comes from the data | |
| `cloudflare/d1-size` | **D1.** Shopify data and indexes must fit the [per-database limit](https://developers.cloudflare.com/d1/platform/limits/). Free accounts get 500 MB and 7 days of Time Travel. Paid accounts get 10 GB and 30 days. | Check the size with `npx wrangler d1 info my-app-db --env production` and confirm the recovery window covers your rollback plan. |

The D1 checks read the migrations folder each `d1_databases` binding names in `migrations_dir`, and `migrations/` when no binding names one and the app has no Hyperdrive binding whose Postgres migrations might live there. On an app with D1 and no Hyperdrive, the script drops `common/prisma-sqlite`, because Prisma on D1 keeps `provider = "sqlite"`.

## Failure signatures

Every row was reproduced locally with Wrangler 4.160.0, with the Cloudflare Vite plugin 1.68.0 for the template's rows and Wrangler's local D1 for the D1 rows, except where the row says otherwise. Where D1 reports an offset, as in `at offset 8`, the number depends on the statement.

| You see | Cause | Fix |
|---|---|---|
| ``Error: Found `wrangler.jsonc` but no `cloudflare.config.ts`.`` from `react-router build` or `vite dev` | Version 2 of the Vite plugin. Reproduced with 2.2.3 | `npm install --save-dev @cloudflare/vite-plugin@^1` |
| `Error: No such module "assets/.prisma/client/default".` on every request | The template's Prisma client | Node-postgres through Hyperdrive, or Prisma with `@prisma/adapter-pg`, or with `@prisma/adapter-d1` on D1 ([Run Shopify's app template on Workers](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#run-shopify-s-app-template-on-workers)) |
| `TypeError: server_browserExports.renderToPipeableStream is not a function` | The template's `entry.server.tsx` | The entry file below |
| `Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope.` | **Hyperdrive.** A `pg` `Client` created when a module loads, which fails every route because all routes share one server build. A `PostgreSQLSessionStorage` created there fails every request that uses it | Open clients inside a handler ([Connect through Hyperdrive](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#connect-through-hyperdrive)) |
| `The Workers runtime canceled this request because it detected that your Worker's code had hung and would never generate a response.` on the second request | **Hyperdrive.** A client opened in one request and kept for the next | A client per request, closed in `finally` |
| `duplicate key value violates unique constraint "pg_type_typname_nsp_index"` | **Hyperdrive.** `PostgreSQLSessionStorage` created per call on an empty database: 10 of 10 concurrent first calls failed in Node | The guide's [`workerSessionStorage`](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#run-shopify-s-app-template-on-workers) |
| `Detected an empty appUrl configuration` under `vite dev` | Every var is inside an environment and `CLOUDFLARE_ENV` isn't set | The `vite.config.ts` below |
| OAuth and redirects go to `https://staging.example.com` while you test through the `shopify app dev` tunnel | The Worker reads its vars and `.dev.vars`, never the shell. Not even `CLOUDFLARE_INCLUDE_PROCESS_ENV=true` passes the CLI's `SHOPIFY_APP_URL` through | The `vite.config.ts` below, and the development app's secret in `.dev.vars` ([Run your app locally](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#run-your-app-locally)) |
| `"hyperdrive" exists at the top level, but not on "env.staging".` | Environments don't inherit bindings, `vars`, or `secrets` | Repeat them in each environment |
| `` You have specified the environment "production" via the `--env/-e` CLI argument. This does not match the target environment "staging" that was used when building the application. `` | A staging build deployed with `--env production` | `CLOUDFLARE_ENV=production react-router build`, then `wrangler deploy` with no `--env` |
| `No bindings found.` in `wrangler deploy`'s output | A build without `CLOUDFLARE_ENV` deploys the top-level Worker, `my-app` | Build with `CLOUDFLARE_ENV` |
| `error TS18048: 'env.HYPERDRIVE' is possibly 'undefined'.`, or the same for `env.DB` | `wrangler types` without `--env` | `wrangler types --env production --strict-vars=false` |
| `vite.config.ts: error TS2322: Type 'string' is not assignable to type '"https://app.example.com"'.` | `wrangler types` gave `SHOPIFY_APP_URL` its literal value, and the template's `vite.config.ts` assigns it | Add `--strict-vars=false` |
| `403` with `SignatureDoesNotMatch` from a browser upload | The upload's `Content-Type` or size differs from what the URL signed. Reproduced against an S3-compatible server, not R2 | Send the type the server signed, from the same `File` |
| `WorkflowTimeoutError: Execution timed out after 2000ms`, with the step's timeout in place of 2000, on every attempt | A step past its timeout, 10 minutes by default. From the guide's fact-check | Set `timeout` on the step ([Check your host's time limits](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#check-your-host-s-time-limits)) |
| `D1_ERROR: To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements.`, and more. `exec()` starts it with `D1_EXEC_ERROR: Error in line 1:` | **D1.** `BEGIN TRANSACTION`, `BEGIN`, `COMMIT`, or `SAVEPOINT` through the binding | One `db.batch([...])`, which runs as one transaction ([Use D1](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#use-d1)) |
| `D1_ERROR: too many SQL variables at offset 417: SQLITE_ERROR` | **D1.** More than 100 bound parameters, such as 250 rows of 3 in one `insert` | `insertRows` below |
| `D1_ERROR: no such function: set_config at offset 7: SQLITE_ERROR`, and the same for `current_setting`, `pg_try_advisory_xact_lock`, `now`, and `any` | **D1.** Postgres functions, and `= any(?)` | `where shop_id = ?` in each query, a `ShopGate` lease for a lock, `in (?, ?)`, and a time bound from code |
| `D1_ERROR: unrecognized token: ":" at offset 8: SQLITE_ERROR`, the same with `"@"` or `"#"`, and `D1_ERROR: near "ilike": syntax error` | **D1.** A `::` cast, the jsonb operators `@>` and `#>>`, and `ilike` | `cast(x as integer)`, `json_extract`, and `like` |
| `near "(": syntax error at offset 65: SQLITE_ERROR` from `wrangler d1 migrations apply` | **D1.** `default now()` in a migration | `default current_timestamp` |
| `{ id: null }` from `insert ... returning id` | **D1.** A `bigserial primary key` column. SQLite takes the type and generates no values | `id integer primary key autoincrement`. D1 tracks explicitly inserted IDs. Keep writes paused through the final load or [map source IDs](../schema-mapping.md#move-sequences-after-loading) from the first import |
| `too many columns on shopify_order: SQLITE_ERROR` from `wrangler d1 execute` or `migrations apply`, after `D1_ERROR: ` through the binding | **D1.** A table with 101 columns. 100 worked | The fields the app reads as columns, the rest in one JSON column ([Use D1](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#use-d1)) |
| `D1_ERROR: near ">": syntax error` from `order by embedding <=> ?` | **D1.** pgvector. SQLite accepted a `vector(1536)` column and stored the value as text | Vectorize ([Use D1](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#use-d1)) |
| `Couldn't find a D1 DB with the name or binding 'my-app-db' in your wrangler.jsonc file.` | **D1.** `wrangler d1 migrations apply my-app-db` without `--env production`, when the binding is only inside environments | Add `--env production` |
| `D1 DB is overloaded. Requests queued for too long.` or `D1 DB is overloaded. Too many requests queued.` | **D1.** More queries than one database runs in turn. From Cloudflare's [D1 debugging page](https://developers.cloudflare.com/d1/observability/debug-d1/): local D1 ran 3,000 concurrent queries without it | One database per store, or Postgres ([Use D1](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#use-d1)) |
| A write fails once a row passes 2,000,000 bytes | **D1.** From [D1's limits page](https://developers.cloudflare.com/d1/platform/limits/). Local D1 stored a 2.1MB row, so production's error text isn't known | Large values in R2, with the object's key on the record ([Use D1](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#use-d1)) |

## Complete examples

These files run Shopify's React Router template on Workers with node-postgres, next to two files from the guide: [`app/db.server.ts`](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#connect-through-hyperdrive) with `withDb`, and [`app/session-storage.server.ts`](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#run-shopify-s-app-template-on-workers) with `workerSessionStorage`. The files under `app/services/` that they import, other than `files.server.ts`, are your own code: `handleWebhook({ shop, topic, payload, webhookId, cutover })`, `reconcileShop(shop)`, and `notifyExternalSystem(job)`. Built for staging and served by the Vite plugin against local Postgres, the app answered two deliveries of one webhook with `200` and ran one Workflow, the `0 2 * * *` cron deleted 12,000 old `audit_log` rows in 5,000-row steps, and the hourly cron started one `ReconcileShop` per store.

### `wrangler.jsonc`

Every binding and variable the files below use, for both environments. `wrangler deploy --dry-run` accepts each environment's build. Deploy each with `CLOUDFLARE_ENV=production react-router build && wrangler deploy` after your migrations run over the database's own connection string, and type it with `wrangler types --env production --strict-vars=false`:

```jsonc
// in wrangler.jsonc
{
  "name": "my-app",
  "main": "./workers/app.ts",
  "compatibility_date": "2026-11-01",
  // every environment inherits the keys from here to "triggers". Bindings and vars are not inherited.
  "placement": { "region": "aws:us-east-1" },
  "limits": { "cpu_ms": 300000 },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ShopGate"] }],
  "triggers": { "crons": [] }, // inherited too, so an environment runs no schedules until it lists its own
  "env": {
    "production": {
      "routes": [{ "pattern": "app.example.com", "custom_domain": true }],
      // add these in the deploy for the cutover's Move tokens step. "crons": [] turns them off, deleting the key doesn't
      "triggers": { "crons": ["0 2 * * *", "0 * * * *"] },
      "vars": { "APP_ENV": "production", "SHOPIFY_APP_URL": "https://app.example.com", "SHOPIFY_API_KEY": "<production client_id>", "SCOPES": "write_products", "R2_ENDPOINT": "https://<account id>.r2.cloudflarestorage.com", "R2_BUCKET": "my-app-files" },
      "secrets": { "required": ["SHOPIFY_API_SECRET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] },
      "hyperdrive": [{ "binding": "HYPERDRIVE", "id": "<production Hyperdrive id>" }],
      "workflows": [
        { "binding": "PROCESS_WEBHOOK", "name": "my-app-process-webhook", "class_name": "ProcessWebhook" },
        { "binding": "RECONCILE_SHOP", "name": "my-app-reconcile-shop", "class_name": "ReconcileShop" },
        { "binding": "PRUNE_AUDIT_LOGS", "name": "my-app-prune-audit-logs", "class_name": "PruneAuditLogs" }
      ],
      "queues": { "producers": [{ "binding": "EXTERNAL_QUEUE", "queue": "my-app-external" }], "consumers": [{ "queue": "my-app-external", "max_batch_size": 1, "max_retries": 6 }] },
      "r2_buckets": [{ "binding": "FILES", "bucket_name": "my-app-files" }],
      "durable_objects": { "bindings": [{ "name": "SHOP_GATE", "class_name": "ShopGate" }] }
    },
    "staging": {
      "routes": [{ "pattern": "staging.example.com", "custom_domain": true }],
      "triggers": { "crons": ["0 2 * * *", "0 * * * *"] },
      "vars": { "APP_ENV": "staging", "SHOPIFY_APP_URL": "https://staging.example.com", "SHOPIFY_API_KEY": "<staging client_id>", "SCOPES": "write_products", "R2_ENDPOINT": "https://<account id>.r2.cloudflarestorage.com", "R2_BUCKET": "my-app-staging-files" },
      "secrets": { "required": ["SHOPIFY_API_SECRET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] },
      "hyperdrive": [{ "binding": "HYPERDRIVE", "id": "<staging Hyperdrive id>" }],
      "workflows": [
        { "binding": "PROCESS_WEBHOOK", "name": "my-app-staging-process-webhook", "class_name": "ProcessWebhook" },
        { "binding": "RECONCILE_SHOP", "name": "my-app-staging-reconcile-shop", "class_name": "ReconcileShop" },
        { "binding": "PRUNE_AUDIT_LOGS", "name": "my-app-staging-prune-audit-logs", "class_name": "PruneAuditLogs" }
      ],
      "queues": { "producers": [{ "binding": "EXTERNAL_QUEUE", "queue": "my-app-staging-external" }], "consumers": [{ "queue": "my-app-staging-external", "max_batch_size": 1, "max_retries": 6 }] },
      "r2_buckets": [{ "binding": "FILES", "bucket_name": "my-app-staging-files" }],
      "durable_objects": { "bindings": [{ "name": "SHOP_GATE", "class_name": "ShopGate" }] }
    }
  }
}
```

### `workers/app.ts`

The entry file: React Router for requests, `consumeExternal` for the queue, and one `scheduled` handler for both crons. The instance id stops only a repeat of the same run, so a job that can outlast its interval also needs a lock. In a Workflow with several steps, take a `ShopGate` lease named for the job, with a limit of 1, as the D1 note below says, because a transaction-level advisory lock ends with the step that took it:

```typescript
// in workers/app.ts
import { createRequestHandler } from "react-router";
import { withDb } from "../app/db.server";
import type { ExternalJob } from "../app/services/external.server";
import { consumeExternal } from "./external-consumer";

// Cloudflare finds Durable Object and Workflow classes by name among this file's exports
export { ShopGate } from "./shop-gate";
export { ProcessWebhook } from "./workflows/process-webhook";
export { ReconcileShop } from "./workflows/reconcile-shop";
export { PruneAuditLogs } from "./workflows/prune-audit-logs";

declare module "react-router" {
  export interface AppLoadContext { cloudflare: { env: Env; ctx: ExecutionContext } }
}

// the app's modules load inside the first request, where opening connections is allowed
const requestHandler = createRequestHandler(() => import("virtual:react-router/server-build"), import.meta.env.MODE);
// Workflow instance ids allow letters, digits, hyphens, and underscores, up to 100 characters, so a shop's dots become hyphens
const instanceId = (...parts: string[]) => parts.join("-").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 100);
// createBatch reports a repeated id as error 10405 instead of throwing. Anything else fails the handler.
async function start<P>(workflow: Workflow<P>, instances: WorkflowInstanceCreateOptions<P>[]) {
  const { errors } = await workflow.createBatch({ instances });
  for (const error of errors) if (error.code !== 10405) throw new Error(`${error.code}: ${error.message}`);
}

export default {
  async fetch(request, env, ctx) {
    // routes read bindings as context.cloudflare.env, such as context.cloudflare.env.PROCESS_WEBHOOK
    return requestHandler(request, { cloudflare: { env, ctx } });
  },
  // the consumer in "Per-store limits and Workflows" below
  queue: consumeExternal,
  async scheduled(controller, env) {
    const at = new Date(controller.scheduledTime).toISOString();
    // controller.cron is the expression exactly as written in triggers.crons
    switch (controller.cron) {
      case "0 2 * * *":
        // one instance per day, so a repeated run starts nothing
        return await start(env.PRUNE_AUDIT_LOGS, [{ id: instanceId("prune-audit-logs", at.slice(0, 10)) }]);
      case "0 * * * *": {
        const { rows } = await withDb((db) => db.query<{ shop: string }>("select distinct shop from shopify_session"));
        // createBatch takes 100 instances, and a Workflow answers more than 100 new instances a second with 429
        for (let i = 0; i < rows.length; i += 100) {
          if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
          await start(env.RECONCILE_SHOP, rows.slice(i, i + 100).map(({ shop }) => ({ id: instanceId("reconcile", shop, at.slice(0, 13)), params: { shopId: shop } })));
        }
        return;
      }
      default:
        throw new Error(`no handler for the cron "${controller.cron}"`);
    }
  },
} satisfies ExportedHandler<Env, ExternalJob>;
```

### Per-store limits and Workflows

`ShopGate` is a Durable Object with one instance per store. It hands out leases, so a store never runs more than 2 of these jobs at once:

```typescript
// in workers/shop-gate.ts
import { DurableObject } from "cloudflare:workers";

// one object per store, named after the store's id
export class ShopGate extends DurableObject<Env> {
  // these methods never await, so two calls for the same store never interleave
  acquire(jobId: string, limit: number, leaseMs: number): boolean {
    const now = Date.now();
    const leases = this.ctx.storage.kv.get<Record<string, number>>("leases") ?? {};
    for (const [id, expiresAt] of Object.entries(leases)) {
      // a lease left behind by a consumer that crashed expires on its own
      if (expiresAt < now) delete leases[id];
    }
    if (!(jobId in leases) && Object.keys(leases).length >= limit) return false;
    leases[jobId] = now + leaseMs;
    this.ctx.storage.kv.put("leases", leases);
    return true;
  }

  release(jobId: string): void {
    const leases = this.ctx.storage.kv.get<Record<string, number>>("leases") ?? {};
    delete leases[jobId];
    this.ctx.storage.kv.put("leases", leases);
  }
}
```

The queue consumer takes a lease before each job. When the store has none free, it sends the message again with a delay, because `message.retry()` counts toward `max_retries`, and a message that kept finding its store busy would be dropped without running. The job type needs an optional `failures` number, which carries the count to the new message. Keep `max_retries` at 6 or more, or Cloudflare deletes a message before this code gives up on it:

```typescript
// in workers/external-consumer.ts
import { notifyExternalSystem, type ExternalJob } from "../app/services/external.server";

export async function consumeExternal(batch: MessageBatch<ExternalJob>, env: Env) {
  for (const message of batch.messages) {
    // failures from earlier copies of this job, plus this copy's earlier deliveries
    const failures = (message.body.failures ?? 0) + message.attempts - 1;
    const gate = env.SHOP_GATE.getByName(message.body.shopId);
    // the lease lasts 15 minutes, the longest a consumer can run
    if (!(await gate.acquire(message.id, 2, 15 * 60 * 1000))) {
      await env.EXTERNAL_QUEUE.send({ ...message.body, failures }, { delaySeconds: 30 });
      message.ack();
      continue;
    }
    try {
      await notifyExternalSystem(message.body);
      message.ack();
    } catch (error) {
      if (failures < 6) {
        // 6 retries starting 1 second apart and doubling, like a Gadget background action
        message.retry({ delaySeconds: 2 ** failures });
      } else {
        console.error("giving up after 7 attempts", message.body, error);
        message.ack();
      }
    } finally {
      await gate.release(message.id);
    }
  }
}
```

`ProcessWebhook` runs each webhook that the guide's [webhook route](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#receive-webhooks) starts, with `{ shop, topic, payload, webhookId, cutover }` as its parameters:

```typescript
// in workers/workflows/process-webhook.ts
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { handleWebhook } from "../../app/services/webhooks.server";

type WebhookParams = { shop: string; topic: string; payload: unknown; webhookId: string; cutover: boolean };

export class ProcessWebhook extends WorkflowEntrypoint<Env, WebhookParams> {
  async run(event: WorkflowEvent<WebhookParams>, step: WorkflowStep) {
    await step.do(
      "handle webhook",
      // 9 retries give the step 10 attempts, starting 2 seconds apart, like Gadget's webhook processing
      { retries: { limit: 9, delay: "2 seconds", backoff: "exponential" } },
      async () => await handleWebhook(event.payload)
    );
  }
}
```

`ReconcileShop` takes the same lease in a step, and sleeps between tries, which uses none of its retries:

```typescript
// in workers/workflows/reconcile-shop.ts
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { reconcileShop } from "../../app/services/reconcile.server";

export class ReconcileShop extends WorkflowEntrypoint<Env, { shopId: string }> {
  async run(event: WorkflowEvent<{ shopId: string }>, step: WorkflowStep) {
    const gate = this.env.SHOP_GATE.getByName(event.payload.shopId);
    // longer than the step's 30-minute timeout, so the lease outlasts each attempt
    const leaseMs = 35 * 60 * 1000;
    for (let attempt = 1; ; attempt++) {
      const acquired = await step.do(`acquire lease ${attempt}`, async () => await gate.acquire(event.instanceId, 2, leaseMs));
      if (acquired) break;
      await step.sleep(`wait for lease ${attempt}`, "30 seconds");
    }
    try {
      await step.do("reconcile", { timeout: "30 minutes", retries: { limit: 6, delay: "1 second", backoff: "exponential" } }, async () => {
        // renews the lease, or fails this attempt to retry later if another job took the slot during a pause
        if (!(await gate.acquire(event.instanceId, 2, leaseMs))) throw new Error("lease lost");
        await reconcileShop(event.payload.shopId);
      });
    } finally {
      // releases the lease even when every attempt fails
      await step.do("release lease", async () => await gate.release(event.instanceId));
    }
  }
}
```

`PruneAuditLogs` deletes one batch per step, so a retry repeats one batch and no statement nears Hyperdrive's 60-second limit:

```typescript
// in workers/workflows/prune-audit-logs.ts
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { withDb } from "../../app/db.server";

const BATCH = 5000;

export class PruneAuditLogs extends WorkflowEntrypoint<Env> {
  async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
    for (let batch = 1; ; batch++) {
      // 4 retries make the 5 attempts Gadget gave a scheduled action
      const deleted = await step.do(`delete batch ${batch}`, { retries: { limit: 4, delay: "1 second", backoff: "exponential" } }, async () =>
        withDb(async (db) => {
          const result = await db.query("delete from audit_log where id in (select id from audit_log where created_at < now() - interval '90 days' limit $1)", [BATCH]);
          return result.rowCount ?? 0;
        })
      );
      if (deleted < BATCH) return { batches: batch };
    }
  }
}
```

### `app/entry.server.tsx`

Replaces the template's file, keeping its Shopify headers, timeout, and full render for bots:

```tsx
// in app/entry.server.tsx
import { isbot } from "isbot";
import { renderToReadableStream } from "react-dom/server";
import { ServerRouter, type EntryContext } from "react-router";
import { addDocumentResponseHeaders } from "./shopify.server";
// React Router rejects loader promises still pending after this many milliseconds
export const streamTimeout = 5000;

export default async function handleRequest(request: Request, responseStatusCode: number, responseHeaders: Headers, routerContext: EntryContext) {
  // the template's Shopify headers, such as the frame-ancestors policy for the admin
  addDocumentResponseHeaders(request, responseHeaders);
  const body = await renderToReadableStream(<ServerRouter context={routerContext} url={request.url} />, {
    // stop a second after React Router gives up on pending loaders, as the template does
    signal: AbortSignal.timeout(streamTimeout + 1000),
    onError: (error: unknown) => void ((responseStatusCode = 500), console.error(error)),
  });
  // bots and SPA mode get the whole page at once, like the template's onAllReady
  if (isbot(request.headers.get("user-agent") ?? "") || routerContext.isSpaMode) await body.allReady;
  responseHeaders.set("Content-Type", "text/html");
  return new Response(body, { headers: responseHeaders, status: responseStatusCode });
}
```

### `vite.config.ts`

The template's file with the plugin, a default environment for the dev server, the `shopify app dev` variables passed to the Worker, and a build that refuses to run without an environment:

```typescript
// in vite.config.ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig, type UserConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

// shopify app dev sets these in this process, and a Worker sees only its vars and .dev.vars
// SHOPIFY_API_SECRET isn't here: the Worker reads it from .dev.vars even when this sets it
const SHOPIFY_CLI_VARS = ["SHOPIFY_APP_URL", "SHOPIFY_API_KEY", "SCOPES"];

export default defineConfig(({ command }) => {
  // wrangler.jsonc keeps every binding inside an environment, so the dev server uses staging's
  if (command === "serve") process.env.CLOUDFLARE_ENV ??= "staging";
  // the template's workaround: the Shopify CLI passes the tunnel URL as HOST
  if (process.env.HOST && (!process.env.SHOPIFY_APP_URL || process.env.SHOPIFY_APP_URL === process.env.HOST)) {
    process.env.SHOPIFY_APP_URL = process.env.HOST;
    delete process.env.HOST;
  }
  const host = new URL(process.env.SHOPIFY_APP_URL || "http://localhost").hostname;
  const hmr = host === "localhost" ? { protocol: "ws", host, port: 64999, clientPort: 64999 } : { protocol: "wss", host, port: parseInt(process.env.FRONTEND_PORT!) || 8002, clientPort: 443 };
  return {
    server: { allowedHosts: [host], cors: { preflightContinue: true }, port: Number(process.env.PORT || 3000), hmr, fs: { allow: ["app", "node_modules"] } },
    plugins: [
      // a build without an environment deploys a third Worker, my-app, with no bindings
      { name: "require-cloudflare-env", apply: "build", buildStart() { if (!process.env.CLOUDFLARE_ENV) this.error("set CLOUDFLARE_ENV to staging or production when you build"); } },
      cloudflare({
        viteEnvironment: { name: "ssr" },
        // dev only, so a tunnel URL never reaches a build's configuration
        config: command === "serve" ? (config) => void (config.vars = { ...config.vars, ...Object.fromEntries(SHOPIFY_CLI_VARS.filter((n) => process.env[n]).map((n) => [n, process.env[n]!])) }) : undefined,
      }),
      reactRouter(),
      tsconfigPaths(),
    ],
    build: { assetsInlineLimit: 0 }, optimizeDeps: { include: ["@shopify/app-bridge-react"] },
  } satisfies UserConfig;
});
```

### Presigned R2 uploads and downloads

An R2 binding can't sign URLs, so this signs with R2's S3 credentials and `aws4fetch`, with the same rules as [files-and-storage.md](../files-and-storage.md): the server picks the key, and the URL signs the type and size. In development, point `R2_ENDPOINT` in `.dev.vars` at a local S3-compatible server, because the local R2 binding serves no presigned URLs:

```typescript
// in app/services/files.server.ts
import { env } from "cloudflare:workers";
import { AwsClient } from "aws4fetch";

const MAX_BYTES = 25 * 1024 * 1024;
const ALLOWED = new Set(["application/pdf", "image/png", "image/jpeg"]);
// R2's S3 API takes the region "auto"
const r2 = () => new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: "s3", region: "auto" });

function objectUrl(key: string, expiresInSeconds: number): URL {
  const url = new URL(`${env.R2_BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`, `${env.R2_ENDPOINT}/`);
  // without it, aws4fetch signs for 24 hours
  url.searchParams.set("X-Amz-Expires", String(expiresInSeconds));
  return url;
}
export async function createUpload(shopId: string, widgetId: string, file: { name: string; type: string; size: number }) {
  if (!ALLOWED.has(file.type)) throw new Response("file type not allowed", { status: 422 });
  if (file.size > MAX_BYTES) throw new Response("file too large", { status: 422 });
  const safeName = file.name.replace(/[^\w.-]+/g, "_").slice(-100);
  const key = `shops/${shopId}/widgets/${widgetId}/manual/${crypto.randomUUID()}-${safeName}`;
  const signed = await r2().sign(objectUrl(key, 15 * 60).toString(), {
    method: "PUT",
    headers: { "content-type": file.type, "content-length": String(file.size) },
    // aws4fetch leaves content-type and content-length unsigned unless allHeaders is set, and then any type and size uploads
    aws: { signQuery: true, allHeaders: true },
  });
  return { url: signed.url, key };
}
export async function downloadUrl(key: string, fileName: string) {
  // 3 hours, as long as Gadget's private file URLs last
  const url = objectUrl(key, 3 * 60 * 60);
  url.searchParams.set("response-content-disposition", `attachment; filename="${fileName.replace(/["\\\r\n]/g, "_")}"`);
  return (await r2().sign(url.toString(), { aws: { signQuery: true } })).url;
}
```

Against an S3-compatible server with region `auto`, a `PUT` with the signed type and size returned `200`, another type or size `403`, and the download URL `200` with the attachment header. The browser needs a CORS rule on the bucket, set with `npx wrangler r2 bucket cors set my-app-files --file r2-cors.json`:

```json
// in r2-cors.json
{ "rules": [{ "allowed": { "origins": ["https://app.example.com"], "methods": ["PUT"], "headers": ["content-type"] }, "maxAgeSeconds": 3600 }] }
```

### With D1 instead of Hyperdrive

The guide's [Map your models to database tables](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#map-your-models-to-database-tables) lists what changes. In these files:

- **`wrangler.jsonc`:** each environment replaces `hyperdrive` with its own database, such as `"d1_databases": [{ "binding": "DB", "database_name": "my-app-db", "database_id": "<production D1 id>", "migrations_dir": "migrations" }]`, and `my-app-staging-db` in staging. A D1 database has no region to name in `placement`, so drop the hint or measure smart placement as [Run your Worker next to your database](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#run-your-worker-next-to-your-database) describes.
- **Migrations:** run `npx wrangler d1 migrations apply my-app-db --env production --remote` before the deploy, in place of migrations over the database's connection string.
- **`workers/app.ts`:** the hourly cron reads stores with `const { results: rows } = await env.DB.prepare("select distinct shop from shopify_session").all<{ shop: string }>()` in place of `withDb`, and each `PruneAuditLogs` step deletes a batch that finishes inside D1's 30-second limit per query.
- **Locks:** a job that can outlast its interval takes a `ShopGate` lease named for the job, with a limit of 1, in place of `pg_try_advisory_xact_lock`.

A multi-row `insert` stays under D1's 100 bound parameters with this helper. Against local D1, 250 rows of 3 columns went in as 8 statements in one batch, the same rows in one statement failed with `too many SQL variables`, and a duplicate id in the last chunk left the table empty:

```typescript
// in app/d1.server.ts
// D1 rejects a statement with more than 100 bound parameters, so each insert holds at most 100 / columns.length rows.
// table and columns come from your code, never from a request, because they go into the SQL text.
export async function insertRows(db: D1Database, table: string, columns: string[], rows: unknown[][]) {
  const perStatement = Math.floor(100 / columns.length);
  const tuple = `(${columns.map(() => "?").join(", ")})`;
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += perStatement) {
    const chunk = rows.slice(i, i + perStatement);
    statements.push(db.prepare(`insert into ${table} (${columns.join(", ")}) values ${chunk.map(() => tuple).join(", ")}`).bind(...chunk.flat()));
  }
  // batch() runs the statements as one transaction, so a failed statement inserts none of the rows
  if (statements.length) await db.batch(statements);
}
```

Load D1 from a ZIP or S3 export in **JSON Lines (.ndjson)**, because Data export's PostgreSQL destination and dump need Postgres ([Use D1](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#use-d1)). JSON Lines writes ids and numbers as strings, so convert them before the insert. D1's 30-second limit covers a whole batch, so split a large load into several calls.

## Cutover

The order in [cutover.md](../cutover.md) and the guide's [Cut over to the new platform](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#cut-over-to-the-new-platform) holds. On Cloudflare:

- **Data export reaches Postgres hosts on the internet,** such as Neon and Supabase, through the **PostgreSQL database** destination. Run the load script and index builds over the database's own connection string, not Hyperdrive, which stops a statement after 60 seconds ([Load your records](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#load-your-records)).
- **Uploaded files can go straight to R2:** export to **S3-compatible storage** with `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` as the endpoint, `auto` as the signing region, an R2 API token with **Object Read & Write** on that bucket, and only **Uploaded files attached to records** checked ([Search, files, and other services](https://docs.gadget.dev/guides/moving-to-another-platform/cloudflare#search-files-and-other-services)).
- **Crons run from the deploy that adds them**, and a new one can take 15 minutes to start. Add `triggers.crons` in the deploy for the guide's **Move tokens** step, once each job that calls Shopify has a token. To stop them, deploy `"crons": []`.
- **Backfills (Prepare) run as Workflows**, one instance per store, such as `instanceId("backfill", shop)`. Each instance makes 10,000 subrequests by default, and `limits.subrequests` raises it. A backfill from your computer gets `403` once the IP allowlist is enforced.
- **Prepare the allowlist.** Send requests from each Worker, queue consumer, cron and Workflow and use Shopify's **Test policy** to check the observed ASNs and countries. Allow only the networks each workload needs. A cross-zone header alone doesn't identify the source address Shopify evaluates. Each ASN rule allows up to 10 countries, and an unrestricted rule admits that network worldwide.
- **Rollback.** `npx wrangler rollback --env production` moves the Worker back, not your migrations.

## What wasn't verified

Run locally with Wrangler 4.160.0, the Cloudflare Vite plugin 1.68.0, Postgres 18.6, and Shopify's React Router template: every example above typechecks after `wrangler types --env production --strict-vars=false`, both environments pass `wrangler deploy --dry-run`, and the app served the webhook, cron, and queue flows described above. The R2 helpers were signed against versitygw 1.0.20, an S3-compatible server, because no MinIO image could be pulled and nothing ran on a Cloudflare account.

Without an account, these come from Cloudflare's documentation and the guide's fact-check: Hyperdrive's caching and its 60-second statement limit, which local Hyperdrive skips; production error texts, which may differ from local ones; whether a failed cron run is retried; Cron propagation; R2's handling of signed `content-length` and of the CORS rule; Queue and Workflow limits; and the ASN and country Shopify sees for a Worker, consumer, cron, or Workflow.

D1 ran in Wrangler 4.160.0's local D1, through `wrangler dev` and `wrangler d1 execute --local`: every D1 failure row above except the last two, `insertRows`, and `wrangler d1 migrations apply --env staging --local`. Local D1 returned no `overloaded` error for 3,000 concurrent queries, stored a 2.1MB row, and accepted `BEGIN TRANSACTION` and `COMMIT` in a file for `wrangler d1 execute --file` and `migrations apply`, which the guide says a remote import rejects. Those limits, the 10GB database size, Time Travel, location hints, the 100KB statement and 5GiB file limits, `wrangler d1 info`'s output, and production's error texts come from Cloudflare's documentation and the guide. The 10GB here is the highest limit Cloudflare lists, and [D1's limits](https://developers.cloudflare.com/d1/platform/limits/), [Hyperdrive's limits](https://developers.cloudflare.com/hyperdrive/platform/limits/), and [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) give each account's figures.
