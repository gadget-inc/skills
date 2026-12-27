---
name: gadget-migration
description: Move a Gadget app to another platform, such as Vercel, Render, Railway, Fly.io, Google Cloud, Supabase, Cloudflare Workers, AWS, Azure, or Convex, with Hookdeck, Inngest, Trigger.dev, BullMQ, or Cloud Tasks for webhooks and jobs. Use when exporting records from Gadget, mapping models to Postgres, Prisma, or Drizzle, porting actions (run and onSuccess), background actions (api.enqueue), and scheduled actions, rebuilding shop tenancy (Gelly filters to row-level security) or the Shopify connection (webhook HMAC, app proxy signatures, session tokens, duplicate and out-of-order webhooks, reconciliation, offline token handoff), replacing @gadgetinc/react hooks, moving BigCommerce or non-Shopify apps, outside API callers, search, file uploads, live queries, computed views, or planning the cutover. Also use to check the new app (render.yaml, fly.toml, wrangler, vercel.json, Dockerfile, database roles) for pitfalls, debug deploy, worker, or pooler errors after the move, or verify Shopify webhooks outside Gadget.
---

# Moving a Gadget app to another platform

A Gadget app is several services in one: a Postgres database, an API generated from your models, servers for actions and HTTP routes, a job queue, a scheduler, file storage, search, email, frontend hosting, and a Shopify connection. Gadget also did things your code never saw: it verified every request from Shopify, applied the store filters in your access control rules, ignored stale webhooks, retried failed jobs, and refreshed Shopify tokens. A move means rebuilding each of these on purpose. The ones nobody rebuilds are the ones that break in production.

This skill gives you the order of work, code that runs on any Node-compatible host, and the pitfalls for each step. Gadget's public guide covers the same steps for people: https://docs.gadget.dev/guides/moving-to-another-platform

## Start with an inventory

Pull the production environment and list everything the move has to replace:

```bash
ggt pull --app my-app --env production
node path/to/skills/gadget-migration/scripts/inventory.ts . > MIGRATION_INVENTORY.md
```

`scripts/inventory.ts` needs Node 22.18+ or 23.6+ and no dependencies. It lists every model with its field types, a suggested table name, which fields to export and which Shopify can backfill, the fields that need extra steps, relationships, computed views, actions with their triggers, `api.enqueue` calls and their options, scheduled actions, HTTP routes, roles, merchant read grants and their Gelly filters, frontend hooks, every extension with its type, environment variables, and the webhook topics and URLs in `shopify.app.toml`. Each section names the reference below that covers it. It scans code as text, so confirm what it reports against the code. When it can't read something, it lists that under **Completeness** and exits with 1, so cover those parts by hand.

Follow the actions into their helpers. For each query under **Query page sizes**, check whether the caller reads more pages and which records it uses. Compare both apps with one more record than fits on a page. Record any ordering assumption and check [which changes trigger jobs](references/actions-and-transactions.md#test-the-action-through-its-helpers).

## Order of work

1. **Choose the platform.** Each part of the app needs a replacement: database, job queue, scheduler, sign-in, file storage, email, search. Put the database in the same region as the servers: Gadget ran them side by side, so code that makes many small queries per request pays a longer round trip on each one when they are apart. Once it's chosen, read [references/platforms/common.md](references/platforms/common.md) and the platform's file below, and run `scripts/preflight.ts` on the new app after each step.
2. **Map the schema and export data** with **Settings** > **Data export**. If it is unavailable, use the Internal API fallback for records. [references/schema-mapping.md](references/schema-mapping.md), [references/data-export.md](references/data-export.md)
3. **Port actions.** [references/actions-and-transactions.md](references/actions-and-transactions.md)
4. **Port background and scheduled actions.** [references/background-jobs.md](references/background-jobs.md)
5. **Rebuild shop tenancy and permissions.** Review merchant read grants and filter paths. Test intended reads in an embedded session and denial from another store. An export can bypass both checks. [references/shop-tenancy.md](references/shop-tenancy.md)
6. **Rebuild the Shopify connection.** [references/shopify-signatures.md](references/shopify-signatures.md), [references/shopify-webhooks.md](references/shopify-webhooks.md), [references/shopify-sync.md](references/shopify-sync.md), [references/shopify-tokens.md](references/shopify-tokens.md)
7. **Replace the frontend client.** [references/frontend.md](references/frontend.md)
8. **Move users and sign-in.** [references/users-and-auth.md](references/users-and-auth.md)
9. **Cut over.** Read [references/cutover.md](references/cutover.md) before step 1 to plan for IP allowlists, email domains and external callers. Rehearse [moving back](references/cutover.md#moving-back) with a record created on the new host. Save its verified Gadget ID and timestamps together, then reconcile twice against the new baseline and check for duplicates.

Read the platform's reference alongside the steps. Each has checks to run, the errors you'll see and their fixes, and complete config and worker files, with links to Gadget's guide for that platform. Start with [references/platforms/common.md](references/platforms/common.md), which covers the pitfalls every host shares. Each vendor publishes its own skill for platform basics; load it alongside ours, which covers only what changes because the app came from Gadget:

| Platform or service | Reference | Vendor's skill |
|---|---|---|
| Vercel | [references/platforms/vercel.md](references/platforms/vercel.md) | `vercel-schedules`, `vercel-functions` in [vercel/vercel-plugin](https://github.com/vercel/vercel-plugin) |
| Render | [references/platforms/render.md](references/platforms/render.md) | `render-deploy` in [render-oss/skills](https://github.com/render-oss/skills) |
| Railway | [references/platforms/railway.md](references/platforms/railway.md) | `use-railway` in [railwayapp/railway-skills](https://github.com/railwayapp/railway-skills) |
| Fly.io | [references/platforms/fly-io.md](references/platforms/fly-io.md) | `fly` in [superfly/skills](https://github.com/superfly/skills) |
| Google Cloud: Cloud Run, Cloud Tasks, Cloud SQL | [references/platforms/google-cloud.md](references/platforms/google-cloud.md) | `cloud-run-basics`, `cloud-sql-basics` in [google/skills](https://github.com/google/skills) |
| AWS: ECS on Fargate, RDS, SQS, EventBridge Scheduler | [references/platforms/aws.md](references/platforms/aws.md) | `aws-containers`, `aws-database`, `aws-messaging-and-streaming` in [aws/agent-toolkit-for-aws](https://github.com/aws/agent-toolkit-for-aws) |
| Azure: Container Apps, Service Bus, Flexible Server | [references/platforms/azure.md](references/platforms/azure.md) | `azure-messaging`, `azure-storage` in [microsoft/azure-skills](https://github.com/microsoft/azure-skills) |
| Supabase | [references/platforms/supabase.md](references/platforms/supabase.md) | `supabase` in [supabase/agent-skills](https://github.com/supabase/agent-skills) |
| Cloudflare Workers, Hyperdrive, Workflows | [references/platforms/cloudflare.md](references/platforms/cloudflare.md) | `cloudflare`, `wrangler` in [cloudflare/skills](https://github.com/cloudflare/skills) |
| Hookdeck for Shopify webhooks | [references/platforms/hookdeck.md](references/platforms/hookdeck.md) | `event-gateway` in [hookdeck/agent-skills](https://github.com/hookdeck/agent-skills) |
| Inngest for background jobs | [references/platforms/inngest.md](references/platforms/inngest.md) | `inngest-setup` in [inngest/inngest-skills](https://github.com/inngest/inngest-skills) |
| Trigger.dev for background jobs | [references/platforms/trigger-dev.md](references/platforms/trigger-dev.md) | `trigger-setup`, `trigger-tasks` in [triggerdotdev/skills](https://github.com/triggerdotdev/skills) |

Use these when the inventory lists the feature:

- **No Shopify connection:** [references/non-shopify-apps.md](references/non-shopify-apps.md). BigCommerce apps: [references/bigcommerce.md](references/bigcommerce.md)
- **Callers outside the app** (API keys, other frontends, mobile apps, third-party webhooks): [references/external-api-clients.md](references/external-api-clients.md)
- **File fields and uploads:** [references/files-and-storage.md](references/files-and-storage.md)
- **`search` or `searchFields`:** [references/search.md](references/search.md)
- **`live: true`:** [references/realtime.md](references/realtime.md)
- **Computed views:** [references/computed-views.md](references/computed-views.md)
- **OpenAI, vector similarity, ChatGPT apps, Sentry:** [references/other-connections.md](references/other-connections.md)
- **Development setup, migrations, and deploys:** [references/environments.md](references/environments.md). Every app needs this one.

## Rules that hold in every step

- **Keep every source ID.** Preserve Gadget IDs as strings or big integers. When destination IDs differ, translate relationships through the saved mapping. Shopify resources keep their Shopify IDs. Before updates or deletes, [verify the final export independently](references/data-export.md#reconcile-custom-records-before-committing), including parent IDs and content checksums. Compare the current destination with its imported baseline and verified source before writing. Stop on a conflicting edit even if Gadget wrote last. Rehearse swaps of unique keys.
- **Database writes go in one transaction, and outside calls happen after it commits.** That was the split between `run` and `onSuccess`.
- **Every write from Shopify checks `updated_at`.** Shopify doesn't deliver webhooks in order, so a write without the check can replace new data with old.
- **Scope store-owned data to one store.** Take the store from a verified session token or webhook, never from the request body. Confirm genuinely shared data against the model and access rules before allowing cross-store reads.
- **Every job can run twice.** Queues retry, and Shopify resends webhooks.
- **Only one app holds a store's Shopify tokens at a time.** Two apps refreshing the same store retire each other's tokens, and on API version 2026-04 and later an automatic exchange on eligible connections can revoke a copied non-expiring token.
- **The new app is the same Shopify app.** It runs with the `client_id` and secret merchants already installed. A new Shopify app has no installs.
- **The new app uses Gadget's Shopify API version.** Set the template's `apiVersion` and the TOML's `[webhooks]` `api_version` to the version the inventory reports. Upgrade later, as its own change.
- **After the switch, nothing deploys from the Gadget editor.** On framework 1.7 and later that deploy points Shopify back at Gadget. Use `ggt deploy` if Gadget's code has to change.
- **Every request from Shopify is verified.** Use `assets/shopify-signatures.ts`, or the template's `authenticate.*` helpers.

## What Gadget can't give you on the way out

Plan around these. They are true today and may change:

- **No direct database access.** Records leave through **Settings** > **Data export**, which copies the models and fields you choose to your Postgres, a ZIP, or S3-compatible storage, and uploaded files to a ZIP or S3. It has no row filters and leaves out password hashes, so for those, and for a changes-only catch-up, use the Internal API script in [references/data-export.md](references/data-export.md).
- **No one-step token handoff.** Choose one client ID and an explicit batch of store IDs. Read the current tokens through the Internal API and verify the saved pair before clearing Gadget's refresh token, in the order [references/shopify-tokens.md](references/shopify-tokens.md) gives. Check the per-store report. Exit 2 means a merchant must reauthorize. Release offline jobs only after a successful read, refresh and second read for that store. Public apps can use application-only access tokens for background work instead, which retire nothing Gadget holds.
- **No secret values.** `ggt var get` reads non-secret environment variables only. Get secret values from the service that issued them. `ggt var list` prints every name, secrets included, so compare it with the names on the new host before the switch.
- **No sessions.** Every signed-in user of a web app signs in again. Password hashes do move: they are standard bcrypt ([references/users-and-auth.md](references/users-and-auth.md)).

## Files in this skill

- `scripts/inventory.ts`: the inventory above
- `scripts/preflight.ts`: checks the new app's code and config (`render.yaml`, `fly.toml`, `wrangler.jsonc`, `vercel.json`, `.railway/railway.ts`, ECS task definitions, `gcloud`, `aws`, and `az` scripts, the Dockerfile, Prisma migrations, Supabase migrations, Inngest and Trigger.dev code) for the pitfalls in `references/platforms/`, with the error each one causes and its fix. Node 22.18+ or 23.6+, no dependencies: `node scripts/preflight.ts path/to/new-app`
- `scripts/db-check.sql`: run with `psql "$DATABASE_URL" -f scripts/db-check.sql` as the app's own role. It reports a role that skips row-level security, tables it owns, tables with no policy for it, views that skip the policies, pgvector it can't reach, a pooler in the way, and the connection limit.
- `assets/shopify-signatures.ts`: webhook HMAC, OAuth `hmac`, app proxy `signature`, session token, and checkout and customer account extension token verification with Web Crypto only. Copy it into the new app unchanged.
- `assets/bigcommerce-signed-payload.ts`: verifies BigCommerce's `signed_payload_jwt` with Web Crypto only.
- `references/*.md`: one file per step, each with code and the pitfalls that step tends to hit
- `references/platforms/*.md`: one file per platform or service with a Gadget guide, plus `common.md` for what they share
