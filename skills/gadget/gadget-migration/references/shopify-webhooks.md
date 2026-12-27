# Processing Shopify webhooks

## What is this?

On Gadget, a webhook turned into a model action run and nothing else. Behind that, Gadget did five things your new app has to do itself:

1. **Verify the HMAC.** See [shopify-signatures.md](shopify-signatures.md).
2. **Respond fast and work later.** Gadget answered as soon as the work was queued, then ran the action with up to 10 attempts in production, starting 2 seconds apart and doubling.
3. **Drop duplicates.** Shopify resends a webhook it thinks failed. Gadget dropped a second delivery with the same webhook id.
4. **Ignore stale payloads.** Shopify doesn't deliver in order. Gadget skipped a payload whose `updated_at` was older than the stored `shopifyUpdatedAt`.
5. **Keep child records in step.** When an order's line items changed, Gadget deleted stored line items that were missing from the new payload.

Here is what happens without them. Shopify needs a response within 5 seconds, counts anything outside the 200 range as a failure, including a redirect, and retries a failed delivery up to 8 times over 4 hours. A handler that takes 6 seconds to write an order processes it twice. An `orders/updated` for a change at 10:00:05 can arrive before the one for 10:00:02. A handler that writes whatever arrives last ends with the older data.

## Respond within 5 seconds

Verify, queue, and respond. Do the work in the job.

```typescript
// in app/routes/webhooks.orders.updated.tsx
import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { webhookQueue } from "../queues.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId } = await authenticate.webhook(request);

  await webhookQueue.add(
    topic,
    { shop, topic, payload, webhookId, cutover: process.env.SHOPIFY_CUTOVER !== "false" },
    {
      // drops a second delivery of the same webhook for 24 hours. The worker reads the id from job.data.webhookId
      deduplication: { id: webhookId, ttl: 24 * 60 * 60 * 1000 },
      // 10 attempts starting 2 seconds apart and doubling, like Gadget's webhook retries
      attempts: 10,
      backoff: { type: "exponential", delay: 2000 },
    }
  );
  return new Response();
};
```

Set `SHOPIFY_CUTOVER=true` on webhook receivers before switching traffic. Keep it on until you have reconciled payments and drained deliveries from the switch. Then set it to `false` for new deliveries. For a staged move, read the flag for the authenticated store instead. Save the value in the job so retries keep it even after the setting changes. Treat a missing flag as a handoff delivery and review uncertain payments.

`webhookQueue` is a BullMQ queue named `webhooks`, exported from `app/queues.server.ts` ([platforms/common.md](platforms/common.md#run-a-bullmq-worker-that-drains-on-deploy) has that file and the worker's). Its Redis connection needs `enableOfflineQueue: false` and `maxRetriesPerRequest: 1`, so `add` fails at once while Redis is down, the route answers 500, and Shopify sends the webhook again. With the worker's `maxRetriesPerRequest: null`, the route waits for Redis past the 5 seconds. The worker passes `job.data` to `handleWebhook`, one function that picks the work by `topic`. The template spells the topic `ORDERS_UPDATED`, and Shopify's `X-Shopify-Topic` header spells it `orders/updated`.

`authenticate.webhook` can refresh a nearly expired access token before the route reaches `webhookQueue.add`. Test both outcomes with your installed library. With `@shopify/shopify-app-react-router` 4.0.8, a valid webhook can take either path.

- **The handler receives a verified delivery without `admin` or `session`.** This happens when the store has no session or the refresh returns `401 invalid_request`. Queue the delivery and restore access before the worker calls Shopify.
- **The library throws an HTTP 500 response before queueing.** This happens on a refresh with [Shopify's documented `401 invalid_grant`](https://shopify.dev/docs/apps/build/authentication-authorization/implement-token-exchange#refresh-an-expiring-offline-token), or a transient failure such as a `429`. A retired refresh token needs fresh authorization. Let Shopify retry failed deliveries and reconcile missed changes.

If intake needs to work independently of token refresh, verify the HMAC over the raw body with `verifyWebhook` before queueing.

Without the template, verify with `verifyWebhook` from [shopify-signatures.md](shopify-signatures.md) and read `X-Shopify-Webhook-Id`, `X-Shopify-Topic`, and `X-Shopify-Shop-Domain` from the headers.

If the app has no queue, Shopify can deliver to Google Cloud Pub/Sub or Amazon EventBridge instead: set the subscription's `uri` in `shopify.app.toml` to `pubsub://<project-id>:<topic-id>` or an EventBridge event source ARN. That removes the 5-second limit from your servers. These deliveries carry no HMAC, and Pub/Sub can deliver a message more than once, so the duplicate check below still applies.

## Or let Hookdeck answer Shopify

Hookdeck is a hosted webhook gateway that keeps HTTPS delivery. Shopify delivers to a Hookdeck source, Hookdeck answers Shopify, and then it delivers to your app and waits 60 seconds by default, up to 15 minutes per destination. The route can then do the work before it responds, without a job queue for webhook retries. Hookdeck only needs an HTTPS route, so this works whatever framework, database client, or queue the app uses. Gadget's guide has the full setup: https://docs.gadget.dev/guides/moving-to-another-platform/hookdeck

Set it up like this:

- **Source:** type `SHOPIFY`, with the app's client secret. With the CLI, pass it as `--source-config "{\"auth\":{\"webhook_secret_key\":\"$SHOPIFY_API_SECRET\"}}"`. Hookdeck's Shopify source schema only accepts `webhook_secret_key`. A delivery whose signature doesn't match gets a 401 and is recorded as `VERIFICATION_FAILED`. With the wrong secret, such as the development app's, Shopify retries each webhook for 4 hours, and after 8 failed attempts stops delivering it.
- **`uri` and destination:** Hookdeck forwards the path after the source URL. Put the route's path in the TOML `uri`, such as `https://hkdk.events/<source-id>/webhooks/orders/updated`, and only the app's origin in the destination URL. A destination URL that also has the path receives `/webhooks/orders/updated/webhooks/orders/updated` and gets a 404.
- **Retry rule:** add one. Exponential from 60,000 ms with 10 retries doubles the wait each time, so the retries cover at least 8.5 hours. Retry every response outside the 200 range, not only 5xx, so a 404 from a wrong path recovers once you fix it.
- **Deduplication rule:** include the field `headers.x-shopify-webhook-id`, with the maximum window of 1 hour. The window is in milliseconds (`3600000`) in the API and in the CLI's `--rules` JSON. The CLI's `--rule-deduplicate-window` help says seconds but passes the value to the API unchanged, so `3600` there is 3.6 seconds. Keep the `processed_webhook` check below anyway. Shopify can resend after an hour, and Hookdeck retries a delivery whose response it never got.
- **Delivery groups:** a key of `headers.x-shopify-shop-domain` gives each store its own rate. Group rates are per second, minute, or hour, not a concurrency limit.

Hookdeck forwards Shopify's body and headers unchanged, so whatever checks Shopify's HMAC in the app still works, whether that's `authenticate.webhook` from Shopify's app template, `shopify.webhooks.validate` from `@shopify/shopify-api`, or `verifyWebhook`. Don't add a Hookdeck transformation that changes the body: even reformatted whitespace fails that check on every delivery. Hookdeck also signs each request in `x-hookdeck-signature`, plus `x-hookdeck-signature-2` while a rolled secret is still active. It's the same algorithm as Shopify's, a base64 HMAC-SHA256 of the raw body, keyed with the Hookdeck project's signing secret, so `verifyWebhook` checks it too. The example below is a route in Shopify's app template; on another framework, run the same check on the raw body before the Shopify check:

```typescript
// in app/routes/webhooks.orders.updated.tsx
const rawBody = new Uint8Array(await request.clone().arrayBuffer());
const secret = process.env.HOOKDECK_WEBHOOK_SECRET!;
const fromHookdeck =
  (await verifyWebhook(rawBody, request.headers.get("x-hookdeck-signature"), secret)) ||
  (await verifyWebhook(rawBody, request.headers.get("x-hookdeck-signature-2"), secret));
if (!fromHookdeck) return new Response(undefined, { status: 401 });

// authenticate.webhook reads the original body, so the copy above leaves it intact
const { shop, payload, webhookId } = await authenticate.webhook(request);
```

What Hookdeck doesn't change:

- **Order.** Its retries and rate limits reorder webhooks further, so keep the `updated_at` check.
- **Missed webhooks.** A webhook Shopify never sends never reaches Hookdeck, so keep the reconciliation in [shopify-sync.md](shopify-sync.md).
- **Admin requests.** Hookdeck answers every request itself and can't return your app's response, so the app URL, app proxy, and extension routes go to the app directly.
- **Per-store subscriptions Gadget created.** They deliver to Gadget until you delete them, as in [cutover.md](cutover.md).

For a store-by-store cutover, filters on `x-shopify-shop-domain` can route each store's webhooks to Gadget or to the new app, which replaces the webhook half of a forwarding layer. A filter change only applies to webhooks received after it, so wait for a store's queued deliveries to Gadget to finish before moving its tokens. Every write to a connection's rules replaces the whole array, through the API and through the CLI's filter flags, so resend all of them with each filter change: a write with only the header filter drops the retry and deduplication rules, and on a Gadget connection also the path filter, which shares one filter rule with the header filter. Gadget answers a webhook as soon as it queues a background action for it, so an empty Hookdeck queue only means Gadget received them: also wait until Gadget's Queues dashboard has no Shopify webhooks received before that point waiting, running, or retrying. Keep the new app's webhook `api_version` equal to the Gadget app's until every store has moved, because Gadget processes a payload from another API version without converting it. Gadget's webhook routes only answer requests whose `Host` is Gadget's webhook domain, and Hookdeck's docs don't say which `Host` a delivery carries, so test each Gadget connection before the switch deploy: send a sample with `shopify app webhook trigger` to the production source URL and check that the event's response is Gadget's `404` saying `cannot handle topic orders/updated for shop`, which it sends for a store it doesn't have. Any other response means the connection doesn't reach Gadget. The guide has the order.

Limits that matter at Shopify volume: Hookdeck counts every webhook it receives, so an app on 300 stores that gets 10 a day from each sends it about 90,000 a month. Each destination delivers no faster than the project's throughput, and deliveries above it queue instead of dropping: at 5 events per second, 20,000 `products/update` webhooks from one bulk edit take about 67 minutes. Hookdeck deletes events after a retention period, and retries and replays only work before then. The monthly event allowance, throughput, and retention all come from the user's Hookdeck plan, and Hookdeck changes its plans, so don't quote plan limits or estimate costs. Have the user compare their busiest month of webhooks with https://hookdeck.com/pricing.

## Drop duplicate deliveries

A queue's deduplication covers deliveries that arrive while the job is known to the queue. For a guarantee that outlives the queue, record the webhook id in the same transaction as the write:

```sql
-- in db/migrations/processed_webhook.sql
create table processed_webhook (
  webhook_id text primary key,
  processed_at timestamptz not null default now()
);
```

```typescript
// in app/jobs/processWebhook.server.ts
// delivery is the saved job.data passed to handleWebhook.
const { webhookId, payload, cutover } = delivery;
if (!webhookId) throw new Error("Missing webhook ID");
await withShop(pool, shopId, async (client) => {
  const { rowCount } = await client.query("insert into processed_webhook (webhook_id) values ($1) on conflict do nothing", [webhookId]);
  if (rowCount === 0) return; // already processed

  // Pass the same transaction to the order write and its outbox entry.
  await handleOrderUpdated(shopId, payload, {
    source: "webhook",
    cutover: cutover !== false,
    client,
  });
});
```

Run this block in the worker for order writes. Resolve `shopId` from `job.data.shop` and use the saved `webhookId`. For older queued BullMQ jobs that lack it, copy `job.deduplicationId` into the delivery first. Reject jobs with no ID. Because the insert and the write commit together, a job that fails halfway leaves no record of the id, and the retry processes the webhook. Recording the id in its own statement first would make the retry skip a webhook that was never processed. Delete rows older than a week on a schedule.

`X-Shopify-Webhook-Id` identifies one delivery and stays the same across retries. Two subscriptions to the same topic get different webhook ids for the same change. They share `X-Shopify-Event-Id`, so use that if you subscribe twice and want one run.

## Ignore stale payloads

A delayed update or bulk result can recreate a deleted order because there is no timestamp left to compare. Keep the deleted IDs for each store. Use the same [shop isolation](shop-tenancy.md) as for orders and grant your worker only select and insert on this table. Keep markers while an old delivery, retry or snapshot can still arrive. Include them in store cleanup.

```sql
-- in db/migrations/deleted_shopify_order.sql
create table deleted_shopify_order (
  shop_id bigint not null,
  order_id bigint not null,
  primary key (shop_id, order_id)
);
alter table deleted_shopify_order enable row level security;
create policy shop_orders_deleted on deleted_shopify_order
  using (shop_id = nullif(current_setting('app.shop_id', true), '')::bigint);
```

Use one shop-scoped transaction at `READ COMMITTED` for each handler below. Take the shared store lock before the per-order lock. The [delete sweep](shopify-sync.md#delete-records-shopify-deleted-before-the-switch) takes the matching exclusive store lock. Run the writes as separate statements after acquiring the locks so they see any deletion that committed while waiting.

For `orders/delete`, record the deletion even if the initial import has not reached this order yet. Delete children by cascade or in this transaction.

```typescript
// in app/jobs/handleOrderDeleted.server.ts
const orderId = payload.id;
await client.query("select pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [`order-sweep:${shopId}`]);
await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`order:${shopId}:${orderId}`]);
await client.query(
  "insert into deleted_shopify_order (shop_id, order_id) values ($1, $2) on conflict do nothing",
  [shopId, orderId]
);
await client.query("delete from shopify_order where shop_id = $1 and id = $2", [shopId, orderId]);
```

Make the timestamp check part of the write so two workers can't race between reading and writing. Bind Shopify's `updated_at` to `$5` and `created_at` to `$6`. Preserve the original creation time for the [order deletion window](shopify-sync.md#delete-records-shopify-deleted-before-the-switch).

```sql
-- in app/sql/upsert_order_from_webhook.sql
insert into shopify_order (id, shop_id, total_price, financial_status, shopify_updated_at, shopify_created_at)
select $1::bigint, $2::bigint, $3, $4, $5, $6
where not exists (select from deleted_shopify_order where shop_id = $2 and order_id = $1)
on conflict (id) do update
  set total_price = excluded.total_price,
      financial_status = excluded.financial_status,
      shopify_updated_at = excluded.shopify_updated_at,
      shopify_created_at = coalesce(shopify_order.shopify_created_at, excluded.shopify_created_at)
  where shopify_order.shopify_updated_at is null
     or shopify_order.shopify_updated_at < excluded.shopify_updated_at;
```

With Prisma, run it with `prisma.$executeRaw`, because Prisma's `upsert` has no conditional update. `$executeRaw` returns the number of rows written, so `0` means the order was deleted or the payload was stale.

When the two timestamps are equal, this keeps the stored row, which is what Gadget did for most webhooks. `updated_at` only has one-second precision, so two changes in the same second share a timestamp. Gadget's reconciliation compared fields in that case, and so should yours:

```sql
-- in app/sql/upsert_order_from_reconciliation.sql
insert into shopify_order (id, shop_id, total_price, financial_status, shopify_updated_at, shopify_created_at)
select $1::bigint, $2::bigint, $3, $4, $5, $6
where not exists (select from deleted_shopify_order where shop_id = $2 and order_id = $1)
on conflict (id) do update
  set total_price = excluded.total_price,
      financial_status = excluded.financial_status,
      shopify_updated_at = excluded.shopify_updated_at,
      shopify_created_at = coalesce(shopify_order.shopify_created_at, excluded.shopify_created_at)
  where shopify_order.shopify_updated_at is null
     or shopify_order.shopify_updated_at < excluded.shopify_updated_at
     or (shopify_order.shopify_updated_at = excluded.shopify_updated_at
         and ((shopify_order.total_price, shopify_order.financial_status)
                is distinct from (excluded.total_price, excluded.financial_status)
              or (shopify_order.shopify_created_at is null and excluded.shopify_created_at is not null)));
```

Gadget made two more exceptions. Delete webhooks always ran, since their payload has no `updated_at`. And for `orders/create` and `orders/updated` with equal timestamps but a different payment status, it read the order again from Shopify.

## Keep child records in step

Order payloads carry their line items. Write the parent and the children in one transaction, and delete stored children the payload no longer has:

```sql
-- in app/sql/prune_line_items.sql
delete from shopify_order_line_item
where order_id = $1
  and not (id = any($2::bigint[]));
```

Only prune a verified complete array. For partial or omitted `line_items`, leave the field undefined and schedule a fresh read. An empty complete array removes every item. For reconciliation, fetch [every page](shopify-sync.md#reconcile-on-a-schedule) even when the parent fields look unchanged. Never prune on a stale order. The combined handler below uses the same delete with a shop filter and assumes `shopify_order_line_item` has `id`, `order_id`, `shop_id`, `quantity` and nullable `sku` columns.

Handle the delete topics too, such as `orders/delete` and `products/delete`. Their payload is just `{ "id": ... }`. Give child tables a foreign key with `on delete cascade`, or delete the children in the same transaction.

## Do work only when a field you care about changed

Gadget actions often checked `record.changed("financialStatus")` before doing work. Take a lock, read the old value, write, and compare, all in one transaction. This example sends one paid notification per store and order. If the app sends one per payment, use the stable Shopify transaction ID in the key and payload and reconcile individual transactions. A webhook ID or the order's last update time cannot identify the same payment across two apps.

```sql
-- in db/migrations/order_paid_work.sql
create table order_paid_work (
  shop_id bigint not null,
  order_id bigint not null,
  status text not null check (status in ('handled', 'ready', 'review', 'queued')),
  primary key (shop_id, order_id)
);
```

At the switch, keep accepting webhooks into a durable queue and hold the workers. After Gadget drains, import evidence from its job history or the service that sent the notification. Mark confirmed deliveries `handled` and confirmed unsent work `ready`. Leave uncertain keys absent. Keep this table private to workers and use the same shop policies as for orders.

Use the supplied `client` when called inside the webhook transaction. For calls from sync jobs, open a shop-scoped transaction around the same block. Pass `cutover: true` to `handleOrderUpdated(shopId, payload, { source, cutover, client })` for catch-up and deliveries received during the handoff, including retries. Persist that flag with queued work. Use `false` for normal traffic. Load the SQL statements above as `upsertOrderFromWebhook` and `upsertOrderFromReconciliation`. Run this block in a transaction scoped to the shop. Only a fresh read can repair a same-second change. A backfill writes the order without sending historical payment jobs.

```typescript
// in app/jobs/handleOrderUpdated.server.ts
const orderId = payload.id;
const values = [orderId, shopId, payload.total_price, payload.financial_status, payload.updated_at, payload.created_at ?? null];
const upsert = source === "reconciliation" ? upsertOrderFromReconciliation : upsertOrderFromWebhook;
// orders/create and orders/updated can run at the same moment, and `for update` can't lock a row that isn't there yet
await client.query("select pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [`order-sweep:${shopId}`]);
await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`order:${shopId}:${orderId}`]);
const before = await client.query(
  "select financial_status, shopify_updated_at = $2::timestamptz as same_version from shopify_order where id = $1 for update",
  [orderId, payload.updated_at]
);
const written = await client.query(upsert, values);
// Reconciliation can repair children alone, even when no parent field changed.
const current = written.rowCount === 1 || (source === "reconciliation" && before.rows[0]?.same_version);
if (current && Array.isArray(payload.line_items)) {
  const ids = [];
  for (const item of payload.line_items) {
    const saved = await client.query(
      `insert into shopify_order_line_item (id, order_id, shop_id, quantity, sku)
       values ($1, $2, $3, $4, $5)
       on conflict (id) do update set quantity = excluded.quantity, sku = excluded.sku
       where shopify_order_line_item.order_id = excluded.order_id
         and shopify_order_line_item.shop_id = excluded.shop_id`,
      [item.id, orderId, shopId, item.quantity, item.sku]
    );
    if (saved.rowCount !== 1) throw new Error("Line item belongs to a different order");
    ids.push(item.id);
  }
  if (new Set(ids.map(String)).size !== ids.length) throw new Error("Duplicate line item");
  await client.query(
    "delete from shopify_order_line_item where order_id = $1 and shop_id = $2 and not (id = any($3::bigint[]))",
    [orderId, shopId, ids]
  );
}
const becamePaid = written.rowCount === 1 && payload.financial_status === "paid" && before.rows[0]?.financial_status !== "paid";
if (source !== "backfill" && becamePaid) {
  // Unknown handoff work stays visible for review. Only a new claim can queue a job.
  const claim = await client.query(
    `insert into order_paid_work (shop_id, order_id, status) values ($1, $2, $3)
     on conflict (shop_id, order_id) do update set status = 'queued'
       where order_paid_work.status = 'ready'
     returning status`,
    [shopId, orderId, cutover === false ? "queued" : "review"]
  );
  if (claim.rows[0]?.status === "queued") {
    await client.query("insert into outbox (job_name, payload) values ('orderPaid', $1)", [{ shopId: String(shopId), orderId: String(orderId) }]);
  }
}
```

Check remaining `review` and `ready` rows before finishing. A replay may find an already-paid order, so resolve each key directly. For a confirmed delivery mark it `handled`. For confirmed unsent work run this statement once with the shop and order IDs. It queues the work even when the order no longer changes.

```sql
-- in app/sql/release_order_paid.sql
with claimed as (
  update order_paid_work set status = 'queued'
  where shop_id = $1 and order_id = $2 and status in ('review', 'ready')
  returning shop_id, order_id
)
insert into outbox (job_name, payload)
select 'orderPaid', jsonb_build_object('shopId', shop_id::text, 'orderId', order_id::text) from claimed;
```

Keep the claim after the outbox drains. Use the same business key for provider idempotency on worker retries.

Compare with the value you act on, not only for a change: a check for any change also fires on `pending` and `refunded`. The comparison also stops echo loops, where your app writes to Shopify, Shopify sends the change back as a webhook, and the handler writes to Shopify again.

Queue the job through the outbox in [actions-and-transactions.md](actions-and-transactions.md#a-job-that-must-never-be-lost), not with a `queue.add` after the commit, which loses the job when the `add` fails ([Queue jobs that depend on a change](https://docs.gadget.dev/guides/moving-to-another-platform#queue-jobs-that-depend-on-a-change)).

If the Gadget app narrowed webhooks with `includeFields`, keep the same `include_fields` on the new subscriptions. `include_fields` narrows the payload. It doesn't stop deliveries: Shopify still sends a webhook when a field outside the list changes. The one exception is that Shopify drops a delivery whose narrowed payload is identical to another within a short window.

For order subscriptions with `include_fields`, request `id`, `created_at`, `updated_at`, `total_price`, `financial_status` and any other fields the handler reads. The [webhook guide](https://docs.gadget.dev/guides/moving-to-another-platform#receive-webhooks) explains why the update timestamp matters. If an existing order lacks its creation time, a fresh reconciliation can fill it in even when the update timestamp is unchanged.

If the Gadget app filtered webhooks with `shopifyFilter`, keep the filter too. Shopify applies it before sending, so without it the new app receives every change for the topic. On framework 1.7 and later the filter is already the `filter` of the subscription in `shopify.app.toml`, and it moves with the file. On earlier versions, and on 1.7 and later for models with metafield fields, it is `shopifyFilter` in the action's `triggers`, and the inventory script lists each one. Gadget also applied the filter to records its reconciliation found, so put the same condition in your reconciliation's query, or it writes the records the filter kept out.

## Install, reinstall, and uninstall

Gadget ran the `shopifyShop` `install` action once per store and `reinstall` when a store came back. The template's `hooks.afterAuth` is not an install hook, although Shopify's reference describes it as running after a merchant installs the app. It runs after every token exchange, and `authenticate.admin` exchanges a token whenever the store has no stored session or its stored access token has less than 5 minutes left.

Here is what porting install code into it unchanged does. An app on 300 stores sends a welcome email from `install`. After the move, no store has a session in the new app, so the first visit from each of the 300 merchants runs `afterAuth` and sends the email again. It runs again on any later visit that finds the stored token within 5 minutes of expiry.

So `afterAuth` asks your own table what happened. One statement claims the install and, only when it added the row, writes an `install` job to the outbox from [actions-and-transactions.md](actions-and-transactions.md#a-job-that-must-never-be-lost), so the job commits with the claim:

```typescript
// in app/shopify/afterAuth.server.ts
import type { Pool } from "pg";

type Admin = { graphql: (query: string) => Promise<Response> };

// Call from hooks.afterAuth, which runs after every token exchange and not only on install.
// Returns the job it wrote to the outbox, or null.
export async function claimInstall(pool: Pool, admin: Admin, shop: string): Promise<"install" | "reinstall" | null> {
  // the session names the store by domain, and shopify_shop is keyed on Shopify's shop id, as on Gadget
  const { data } = await (await admin.graphql("{ shop { id } }")).json();
  const shopId = BigInt(data.shop.id.split("/").pop()); // gid://shopify/Shop/111222333

  // two requests can exchange tokens at the same moment: only one of them inserts the row.
  // The outbox row is in the same statement, so it commits with the claim or not at all
  const installed = await pool.query(
    `with claimed as (
       insert into shopify_shop (id, myshopify_domain, state) values ($1, $2, 'installed')
       on conflict (id) do nothing
       returning id
     )
     insert into outbox (job_name, payload) select 'install', jsonb_build_object('shopId', id::text) from claimed`,
    [String(shopId), shop]
  );
  if (installed.rowCount === 1) return "install";

  const reinstalled = await pool.query(
    `with claimed as (
       update shopify_shop set state = 'installed' where id = $1 and state = 'uninstalled'
       returning id
     )
     insert into outbox (job_name, payload) select 'reinstall', jsonb_build_object('shopId', id::text) from claimed`,
    [String(shopId)]
  );
  return reinstalled.rowCount === 1 ? "reinstall" : null;
}
```

```typescript
// in app/shopify.server.ts, inside shopifyApp({ ... })
hooks: {
  afterAuth: ({ session, admin }) => claimInstall(pool, admin, session.shop),
},
```

Stores imported from Gadget already have a row with `state = 'installed'`, so their first visit writes no job. The drain in actions-and-transactions.md moves each row to your queue, where the worker runs the install code for an `install` job and the reinstall code for a `reinstall` job, with the store's id in `job.data.shopId`. The queue retries that work.

Don't run the install code, or add its job to the queue, in `afterAuth` after the insert, for the reason in [Queue jobs that depend on a change](https://docs.gadget.dev/guides/moving-to-another-platform#queue-jobs-that-depend-on-a-change). Here is what that does for an install: store 111222333 installs at 10:00, the insert commits, and adding its backfill job fails while Redis fails over, so `afterAuth` throws. At 10:55 the access token is within 5 minutes of expiry, so a token exchange runs `afterAuth` again. The insert finds the row, and the install code never runs again, so the store never gets its backfill. With the outbox, the `install` row from 10:00 waits until the drain reaches the queue.

The `uninstall` action becomes the `app/uninstalled` webhook handler. Set `state = 'uninstalled'` there, which is what makes the next `afterAuth` for that store a reinstall. The template's own handler already deletes the store's sessions.

## Topics Gadget handled for you

| Gadget model action | Webhook topics |
|---|---|
| `shopifyShop` install, reinstall, update, uninstall | `shop/update` and `app/uninstalled`. Install and reinstall come from `afterAuth` (see above) |
| `shopifyOrder` create, update, delete | `orders/create`, `orders/updated`, `orders/delete` |
| `shopifyProduct` create, update, delete | `products/create`, `products/update`, `products/delete` |
| `shopifyGdprRequest` create | `customers/data_request`, `customers/redact`, `shop/redact` in `compliance_topics` |

The inventory script lists the topics in `shopify.app.toml`. Apps on framework versions before 1.7 had per-store subscriptions instead; the topics are in each model action's trigger and in the Shopify connection settings.

Gadget subscribed every app to `shop/update`, so add it even when no action uses it. Without it, each store's name, email, plan, and currency stay as they were on the day of the move.

If the app charges merchants through the Billing API, two more things pointed at Gadget. The `returnUrl` passed to [`appSubscriptionCreate`](https://shopify.dev/docs/api/admin-graphql/latest/mutations/appSubscriptionCreate) is where Shopify sends the merchant after they approve a charge, so build it from the new app's URL. And subscribe to `app_subscriptions/update`, which reports each change to a subscription's status. An app on [Shopify App Pricing](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing#redirection-url) sets a welcome link on each plan instead: change any that is a full URL on the Gadget domain.

`shop/redact` arrives 48 hours after the store uninstalls the app, so its handler must work without a session or an access token. The template's `authenticate.webhook` returns `session` as undefined when it has no session for the store, and the template's own `app/uninstalled` handler deletes the store's sessions. Shopify requires a 401 for a compliance webhook with a bad HMAC, which `authenticate.webhook` and the pattern in [shopify-signatures.md](shopify-signatures.md) both give. When you port the `shop/redact` handler, find the tables to clear by listing every table with a `shop_id` column from `information_schema.columns`, as the policy check in [shop-tenancy.md](shop-tenancy.md) does. A list kept by hand misses the table you add next year.

Subscriptions come in two kinds, and they fail differently. Shopify never deletes a failing subscription from `shopify.app.toml`. It deletes a per-store subscription, created through the Admin API, after 8 failed deliveries in a row. Gadget created per-store subscriptions for apps on framework versions before 1.7 and for metafield models, and [cutover.md](cutover.md) covers deleting them. Gadget registers them again when it sees the store reinstall or its scopes change, so check for them once more before you delete the Gadget app.

Gadget uses per-store subscriptions for models with metafield fields because subscriptions in `shopify.app.toml` can't ask for metafields. If a model you're moving has metafield fields, either create per-store subscriptions through the Admin API with `metafieldNamespaces` or `metafields`, or read the metafields from the Admin API after each webhook.

## Common pitfalls

- **Doing the work before responding.** Anything slower than 5 seconds is processed twice, unless a gateway such as Hookdeck answers Shopify for you.
- **Answering 200 without doing the work when `admin` is undefined.** The store's token is dead, and Shopify won't send the webhook again. Queue it.
- **A redirect on the webhook URL.** A trailing-slash or `www` redirect counts as a failed delivery. Give Shopify the final URL.
- **Recording the webhook id outside the write's transaction.** A failed job then marks a webhook processed that never was.
- **Checking `updated_at` in a separate `select`.** Two workers can both pass the check and the older one can write last. Put the check in the `where` of the upsert.
- **Pruning children from a narrowed payload.** Deletes every line item when `line_items` isn't in `include_fields`.
- **Porting install code into `afterAuth` as it is.** It runs for every existing store on its merchant's first visit after the move, and again after later token exchanges.
- **A host that scales to zero.** Shopify waits 5 seconds. A server that takes longer than that to start fails the first webhook after every quiet period. Keep one instance running, such as with Cloud Run's minimum instances, and don't take webhooks on an instance type that stops when idle.
- **Dropping `shopifyFilter`.** The new subscription delivers every change for the topic, not only the ones the Gadget action ran for.
- **Parsing ids as JavaScript numbers.** Store them in `bigint` columns, and convert with `BigInt(payload.id)`. Prisma maps `bigint` to `BigInt`.

## Related references

- [shopify-sync.md](shopify-sync.md): backfill and reconciliation, which catch webhooks Shopify never delivered
- [background-jobs.md](background-jobs.md): retries and per-store concurrency for the webhook queue
