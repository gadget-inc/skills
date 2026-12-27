# Backfilling and reconciling Shopify data

## What is this?

Gadget kept Shopify models current in three ways: webhooks, a sync when a store installed the app (if the install action called `api.shopifySync.run`), and a daily reconciliation that looked back 25 hours for records your app didn't receive and ran your model actions for them. Shopify doesn't guarantee every webhook arrives and recommends reconciliation jobs, so the new app needs two jobs besides its webhook handlers:

- **A backfill**, which loads a store's existing data at install, after the move, and when you add a model.
- **A reconciliation**, which runs on a schedule and asks each store for records updated since the last run.

Both write through the same stale-payload check as the webhooks in [shopify-webhooks.md](shopify-webhooks.md).

## Backfill with bulk operations

Paging through a connection stops at 25,000 objects, and every page counts against the store's rate limit. A bulk operation has neither problem: Shopify runs the query on its side, outside the rate limit, and gives you a JSONL file.

```typescript
// in app/jobs/backfill.server.ts
const START_BULK_QUERY = `#graphql
  mutation StartBackfill($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation { id status }
      userErrors { field message }
    }
  }`;

const ORDERS_QUERY = `{
  orders {
    edges {
      node {
        id
        createdAt
        updatedAt
        totalPriceSet { shopMoney { amount } }
        displayFinancialStatus
        lineItems {
          edges { node { id quantity sku } }
        }
      }
    }
  }
}`;

const response = await admin.graphql(START_BULK_QUERY, { variables: { query: ORDERS_QUERY } });
const { data } = await response.json();
if (data.bulkOperationRunQuery.userErrors.length) throw new Error(JSON.stringify(data.bulkOperationRunQuery.userErrors));
```

Subscribe to `bulk_operations/finish` and poll as a fallback. In the examples, `waitForBulk(id)` is your poller. Read `id status url objectCount` with `bulkOperation(id:)` on API version 2026-01 and later or `currentBulkOperation` on older versions. Wait for a terminal status, check the operation ID against the one you started for that store and fail on timeout or mismatch. The result URL expires after a week. Shopify stops an operation that runs longer than 10 days.

Each line of the file is one node. Nested nodes come on their own lines after their parent, with a `__parentId`:

```jsonl
{"id":"gid://shopify/Order/5123456789","createdAt":"2026-11-07T09:00:00Z","updatedAt":"2026-11-08T10:00:05Z","displayFinancialStatus":"PAID","totalPriceSet":{"shopMoney":{"amount":"12.50"}}}
{"id":"gid://shopify/LineItem/111","quantity":2,"sku":"TEE-M","__parentId":"gid://shopify/Order/5123456789"}
```

Share this reader across the backfill, reconciliation and delete sweep. Shopify [returns a null URL for an empty result](https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries). Accept it only when the completed operation reports zero objects. For the queries here, count every JSONL node, including child lines, against [`objectCount`](https://shopify.dev/docs/api/admin-graphql/latest/objects/BulkOperation). Never use `partialDataUrl`.

```typescript
// in app/shopify/bulkNodes.server.ts
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

type Result = { status: string; url: string | null; objectCount: string };

export async function* bulkNodes(result: Result) {
  if (result.status !== "COMPLETED" || !/^\d+$/.test(result.objectCount)) {
    throw new Error("Incomplete Shopify bulk operation");
  }
  const expected = BigInt(result.objectCount);
  if (result.url === null && expected === 0n) return;
  if (!result.url) throw new Error("Missing Shopify bulk download URL");

  const file = await fetch(result.url);
  if (file.status !== 200 || !file.body) throw new Error(`Bulk download failed (${file.status})`);
  const lines = createInterface({ input: Readable.fromWeb(file.body as any), crlfDelay: Infinity });
  let count = 0n;
  for await (const line of lines) {
    if (!line) continue;
    const node = JSON.parse(line);
    if (!node?.id || ++count > expected) throw new Error("Unexpected bulk record");
    yield node;
  }
  if (count !== expected) throw new Error(`Expected ${expected} bulk records, received ${count}`);
}
```

Import `bulkNodes` in each job. Finish the entire loop before saving a checkpoint or deleting anything. A failed stream can leave some upserts committed, so retry the same window with idempotent writes.

```typescript
// in app/jobs/backfill.server.ts
const result = await waitForBulk(data.bulkOperationRunQuery.bulkOperation.id);
for await (const node of bulkNodes(result)) {
  const id = BigInt(node.id.split("/").pop());
  if (node.__parentId) await upsertLineItem(shopId, BigInt(node.__parentId.split("/").pop()), id, node);
  else await handleOrderUpdated(shopId, orderFromGraphql(node), { source: "backfill" });
}
```

`orderFromGraphql` turns the GraphQL node into the shape the webhook sends, so the backfill, the reconciliation, and the webhook job all write the same values. Without it, an order the webhook stored as `paid` looks changed when the reconciliation reads `PAID`, and the nightly run writes it again:

```typescript
// in app/shopify/orderFromGraphql.server.ts
type OrderNode = {
  id: string;
  createdAt: string;
  updatedAt: string;
  displayFinancialStatus: string | null;
  totalPriceSet: { shopMoney: { amount: string } };
};

// Add a line for each field you kept, and select it in both queries
export function orderFromGraphql(node: OrderNode) {
  return {
    id: node.id.split("/").pop()!, // gid://shopify/Order/5123456789
    created_at: node.createdAt,
    updated_at: node.updatedAt,
    total_price: node.totalPriceSet.shopMoney.amount,
    financial_status: node.displayFinancialStatus?.toLowerCase() ?? null, // PARTIALLY_PAID is partially_paid in a webhook
  };
}
```

Limits to plan around:

- **Concurrency:** on API version 2026-01 and later, an app can run 5 bulk queries per store at once. Earlier versions allow 1.
- **Shape:** up to 5 connections in one query, nested at most 2 levels.
- **IP allowlist:** from 12 November 2026 Shopify blocks bulk operations from public apps that have no IP allowlist. See [cutover.md](cutover.md).
- **Orders older than 60 days** require `read_all_orders` alongside `read_orders` or `write_orders`. Check [granted scopes](https://shopify.dev/docs/api/usage/access-scopes#checking-granted-access-scopes) with `currentAppInstallation.accessScopes` for each store. If you can't confirm historical access, export all fields of orders and their related models from Gadget.
- **Values, not only names:** a GraphQL node differs from the webhook payload Gadget stored in ids (`gid://shopify/Order/5123456789` and `5123456789`), enums (`PAID` and `paid`), and money (`totalPriceSet.shopMoney.amount` and `total_price`). Convert every model's nodes the way `orderFromGraphql` does, and compare one record with its webhook payload before the first run.

## Reconcile on a schedule

For each store, capture `until` at the start of the run and use the previous successful checkpoint as `lastRunAt`. At cutover, start from that store's backfill start and set `cutover: true` for this job and held deliveries. This activates the [payment checks](shopify-webhooks.md#do-work-only-when-a-field-you-care-about-changed). Use `false` for normal scheduled runs.

Shopify [limits pagination to 25,000 objects](https://shopify.dev/docs/api/usage/pagination-graphql#pagination-limits). If a window reaches the limit, replay the **whole bounded window** as a bulk query, even if the page says there are no more results. The same upsert and payment checks make the overlap safe. Use the bulk path directly for known large windows. Reuse `START_BULK_QUERY`, `waitForBulk` and `bulkNodes` from the backfill.

```typescript
// in app/jobs/reconcile.server.ts
const fields = "id createdAt updatedAt displayFinancialStatus totalPriceSet { shopMoney { amount } }";
const RECONCILE_ORDERS = `#graphql
  query ReconcileOrders($query: String!, $after: String) {
    orders(first: 250, after: $after, query: $query, sortKey: UPDATED_AT) {
      nodes { ${fields} }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const since = new Date(lastRunAt.getTime() - 60 * 60 * 1000).toISOString();
const filter = `updated_at:>='${since}' updated_at:<'${until.toISOString()}'`;
const applyOrder = (node: Parameters<typeof orderFromGraphql>[0]) =>
  handleOrderUpdated(shopId, orderFromGraphql(node), { source: "reconciliation", cutover });

let after: string | null = null;
let seen = 0;
do {
  const response = await admin.graphql(RECONCILE_ORDERS, { variables: { query: filter, after } });
  const { data } = await response.json();
  const { nodes, pageInfo } = data.orders;
  seen += nodes.length;
  if (seen >= 25_000) {
    const query = `{ orders(query: ${JSON.stringify(filter)}) { edges { node { ${fields} } } } }`;
    const start = await admin.graphql(START_BULK_QUERY, { variables: { query } });
    const { bulkOperation, userErrors } = (await start.json()).data.bulkOperationRunQuery;
    if (userErrors.length) throw new Error(JSON.stringify(userErrors));
    const result = await waitForBulk(bulkOperation.id);
    for await (const node of bulkNodes(result)) await applyOrder(node);
    break;
  }
  for (const node of nodes) await applyOrder(node);
  if (pageInfo.hasNextPage && !pageInfo.endCursor) throw new Error("Missing order cursor");
  after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
} while (after);
await saveCheckpoint(shopId, until);
```

Run only one window at a time per store and model. Save the upper bound only after **all** writes succeed. On a throttle, failed query or incomplete download, retry from the old checkpoint. If bulk operations are unavailable, split the window and finish each part before advancing. A single timestamp with too many orders still needs a bulk query.

Gadget ran the whole model action for each record its reconciliation found, `onSuccess` included, with `trigger.type` set to `shopify_webhook_reconciliation`. A reconciliation that only upserts rows repairs the data and nothing else: an `orders/updated` webhook Shopify never delivered leaves the order correct a day later, and the "order paid" email it should have caused is never sent. So call the ported action, and have it pick the reconciliation upsert when `source` says so. Skip the work when the upsert wrote no row, or every nightly run repeats the side effects for records that didn't change. That decision comes from the write, so put the work in the outbox in the same transaction, as in [shopify-webhooks.md](shopify-webhooks.md#do-work-only-when-a-field-you-care-about-changed), for the reason in [Queue jobs that depend on a change](https://docs.gadget.dev/guides/moving-to-another-platform#queue-jobs-that-depend-on-a-change). A queue call after the commit that fails is lost: the reconciliation's retry upserts the same order, writes no row, and skips it.

The backfill on the day of the move is the opposite case. Gadget already ran your actions for those records, so a backfill that calls the same function sends every email a second time. Pass `source: "backfill"` and skip the side effects for it, the way an action that read `trigger.type` skipped them for `shopify_sync`.

Some stores Gadget lists as installed can't be called. Shopify answers `402` for a store frozen for an unpaid bill, `423` for a locked store, and `401` when the token was revoked. These fail the same way on every attempt, so catch the error per store, record the store, and go on to the next one. A backfill or reconciliation that throws on the first such store never reaches the stores after it.

Run the reconciliation per store as a job with a concurrency limit per store ([background-jobs.md](background-jobs.md)), so one large store doesn't use another job's share of that store's rate limit.

Some Shopify models have no webhook topic, such as `shopifyFile`. Gadget kept them current with the `scheduledShopifySync` global action. Add them to the reconciliation, or they stop updating after the move.

## Delete records Shopify deleted before the switch

A reconciliation asks for records updated since its last run, and a deleted record is never in that answer. A record deleted after the move-day backfill and before the switch sends its delete webhook to Gadget only, so the new database keeps it ([Keep Shopify data in sync](https://docs.gadget.dev/guides/moving-to-another-platform#keep-shopify-data-in-sync)). Close that gap once, in the **Catch up** step of the cutover (step 9 of [cutover.md](cutover.md#the-order)): for each store and each Shopify model your app deletes records from, list the ids Shopify returns now and delete the rows missing from the list.

An id missing from the list proves a deletion only for a row the list would have returned. A row whose `shopify_updated_at` is later than the moment the list started may be a record created while it ran, so it stays. Another store's rows were never in this store's list, so the delete filters on `shop_id`. An order older than 60 days is missing from every list made without the `read_all_orders` scope, so the caller passes `createdSince` and older rows stay. A partial list fails the same test: a failed or cancelled bulk operation's file holds only some records, and deleting from it removes the rest.

```typescript
// in app/jobs/deleteMissing.server.ts
import type { Pool } from "pg";

// Deletes one store's rows whose ids a complete list from Shopify doesn't contain, and returns their ids.
// Rename shopify_updated_at and shopify_created_at if your tables store Shopify's times under other names.
export async function deleteMissing(
  pool: Pool,
  { shopId, table, currentIds, listStartedAt, createdSince, maxDeletes = 100 }: { shopId: bigint; table: string; currentIds: Set<bigint>; listStartedAt: Date; createdSince?: Date; maxDeletes?: number }
): Promise<bigint[]> {
  if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new Error(`unexpected table name: ${table}`);
  const values: unknown[] = [shopId.toString(), [...currentIds].map(String), listStartedAt];
  // rows created before createdSince are outside what the query can return, so they stay
  let window = "";
  if (createdSince) {
    values.push(createdSince);
    window = "and stored.shopify_created_at >= $4";
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    // The shop policy reads this transaction-local setting on this connection.
    await client.query("select set_config('app.shop_id', $1, true)", [shopId.toString()]);
    // a row updated after the list started stays, and so does a row with no Shopify time
    const { rows } = await client.query(
      `delete from ${table} as stored
       where stored.shop_id = $1
         and stored.shopify_updated_at < $3
         ${window}
         and not exists (select 1 from unnest($2::bigint[]) as listed(id) where listed.id = stored.id)
       returning stored.id`,
      values
    );
    // a list that's missing records, such as from a filter or a failed bulk operation, deletes real rows: stop and look
    if (rows.length > maxDeletes) {
      await client.query("rollback");
      throw new Error(`would delete ${rows.length} rows from ${table} for shop ${shopId}, over maxDeletes ${maxDeletes}; check the list is complete before raising it`);
    }
    await client.query("commit");
    return rows.map((row) => BigInt(row.id));
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
```

`not exists` over `unnest` lets Postgres hash the list, so one statement handles a large store. `maxDeletes` rolls the delete back when it would remove more rows than you expect, because a list that left records out, such as one from a query with a filter you didn't mean or a bulk operation that stopped early, otherwise deletes them. Shopify's docs list `status` (`open`, `closed`, `cancelled`) as an optional filter on the GraphQL `orders` query and give no default, unlike the REST endpoint, which returns open orders unless asked; before the first sweep, compare the list's count with the store's order count on a development store. In a local test, a table of 1,000,000 orders and a list of 999,000 ids took 0.6 seconds and deleted the 1,000 missing rows.

Use Shopify's creation time for the order window. Both the backfill and reconciliation select `createdAt`, and the webhook carries `created_at`. The [order upserts](shopify-webhooks.md#ignore-stale-payloads) save that value in `shopify_created_at`. If older imports left this column empty, backfill it before sweeping. The time your app inserted an order can be much later than Shopify's creation time. The window check preserves rows with unknown creation times.

The list is a bulk query with only `id`. This example is for orders:

```typescript
// in app/jobs/sweepDeletedOrders.server.ts
const START_ID_LIST = `#graphql
  mutation StartIdList($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation { id status createdAt }
      userErrors { field message }
    }
  }`;

const response = await admin.graphql(START_ID_LIST, { variables: { query: "{ orders { edges { node { id } } } }" } });
const { data } = await response.json();
if (data.bulkOperationRunQuery.userErrors.length) throw new Error(JSON.stringify(data.bulkOperationRunQuery.userErrors));
// Shopify's clock, which also sets the updated_at values stored in shopify_updated_at
const listStartedAt = new Date(data.bulkOperationRunQuery.bulkOperation.createdAt);

const result = await waitForBulk(data.bulkOperationRunQuery.bulkOperation.id);
const currentIds = new Set<bigint>();
for await (const node of bulkNodes(result)) {
  if (!/^gid:\/\/shopify\/Order\/\d+$/.test(node.id)) throw new Error("Unexpected order ID");
  currentIds.add(BigInt(node.id.split("/").pop()));
}
if (BigInt(currentIds.size) !== BigInt(result.objectCount)) throw new Error("Duplicate order IDs");

const deleted = await deleteMissing(pool, {
  shopId,
  table: "shopify_order",
  currentIds,
  listStartedAt,
  // Set hasReadAllOrders from this installation's grants. If unsure, keep the 59-day window.
  createdSince: hasReadAllOrders ? undefined : new Date(listStartedAt.getTime() - 59 * 24 * 60 * 60 * 1000),
});
console.log(`deleted ${deleted.length} orders from shop ${shopId}`, deleted.map(String));
```

Only call `deleteMissing` after verifying the list belongs to the intended store and covers the full query scope. Review an unexpectedly empty list even when Shopify confirms zero results. Start each list after webhooks stop reaching Gadget. If the app has per-store subscriptions, that needs them moved for every store, in step 6 of [cutover.md](cutover.md). A record deleted while the list runs, after the query already read it, stays in the list, and if its delete webhook went to Gadget nothing removes it. In a staged move, sweep each store after its own switch. Gadget ran its delete action when each of these webhooks arrived, so delete the rows without the side effects your delete handler adds. Child rows such as line items go with their parent only through `on delete cascade`; otherwise sweep their table too. Keep the logged ids: if a list turns out wrong, they are the records to restore from your export.

## Pace calls to each store

Shopify's GraphQL Admin API gives each store 100 points per second on most plans, 200 on Advanced, 1,000 on Shopify Plus, and 2,000 on Shopify for enterprise. One query can cost at most 1,000 points. The limit is counted per app and store, and the new app is the same Shopify app as the Gadget one, so while both run they draw on one allowance for each store.

Gadget paced calls per store. Each response reports what's left in `extensions.cost.throttleStatus`, so wait when the next query would overdraw it. The template's `admin.graphql` throws on a throttled response instead of returning it, so catch that too:

```typescript
// in app/shopify/paced.server.ts
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function pacedGraphql(admin: { graphql: Function }, query: string, variables: object, estimatedCost = 100) {
  for (;;) {
    let body: any;
    try {
      body = await (await admin.graphql(query, { variables })).json();
    } catch (error: any) {
      // the template throws a throttled response, with Shopify's errors on error.body.errors.graphQLErrors
      const throttled = error?.body?.errors?.graphQLErrors?.some((item: any) => item.extensions?.code === "THROTTLED");
      if (!throttled) throw error;
      await sleep(1000);
      continue;
    }
    const status = body.extensions?.cost?.throttleStatus;
    if (status && status.currentlyAvailable < estimatedCost) {
      await sleep(((estimatedCost - status.currentlyAvailable) / status.restoreRate) * 1000);
    }
    return body;
  }
}
```

## Common pitfalls

- **Paging a large backfill instead of using a bulk operation.** It stops at 25,000 objects and uses the store's whole rate limit.
- **No `read_all_orders`.** The backfill looks complete and holds 60 days of orders.
- **A reconciliation with the strict `<` check.** It never repairs a change made in the same second as the previous one.
- **Writing GraphQL values next to webhook values.** `PAID` and `paid` in one column make every order look changed. Convert first.
- **A reconciliation that only writes rows.** The record is repaired and the email or job its webhook would have caused never happens.
- **Running side effects from the move-day backfill.** Gadget already ran them once for every record.
- **Stopping on one store's error.** Frozen (`402`), locked (`423`), and revoked (`401`) stores fail every time. Record them and move on.
- **Forgetting sync-only models.** Models without webhooks stop updating the day you switch.
- **Keeping records deleted before the switch.** Their delete webhooks went to Gadget, and no reconciliation finds them. Sweep each store once after the switch.
- **Deleting from an incomplete list.** A failed bulk operation's file, or a list without `read_all_orders` and no `createdSince`, deletes records that still exist.
- **Requests from a host that isn't on the app's IP allowlist.** Shopify answers `403`. See [cutover.md](cutover.md).

## Related references

- [shopify-webhooks.md](shopify-webhooks.md): the upserts both jobs use
- [shopify-tokens.md](shopify-tokens.md): the token each job calls Shopify with
