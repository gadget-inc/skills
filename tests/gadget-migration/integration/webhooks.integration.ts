// Runs the SQL and the changed-field block in references/shopify-webhooks.md against Postgres. See tests/README.md.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type pg from "pg";
import { scratchDatabase, skipWithoutDatabase as skip } from "./db.ts";
import { blocks, importBlock, sql } from "./snippets.ts";

let admin: pg.Pool;

before(async () => {
  if (skip) return;
  ({ admin } = await scratchDatabase("gadget_migration_webhooks_test"));
  await admin.query(`
    create table shopify_order (id bigint primary key, shop_id bigint not null, total_price numeric, financial_status text, shopify_updated_at timestamptz, shopify_created_at timestamptz);
    create table shopify_order_line_item (id bigint primary key, shop_id bigint not null default 1, order_id bigint not null references shopify_order (id) on delete cascade, quantity int, sku text);
  `);
  await admin.query(sql("shopify-webhooks.md", "db/migrations/deleted_shopify_order.sql"));
  await admin.query(sql("shopify-webhooks.md", "db/migrations/processed_webhook.sql"));
  await admin.query(sql("shopify-webhooks.md", "db/migrations/order_paid_work.sql"));
  await admin.query(sql("actions-and-transactions.md", "db/migrations/outbox.sql"));
});

after(async () => {
  await admin?.end();
});

describe("shopify-webhooks.md", { skip }, () => {
  const webhookUpsert = () => sql("shopify-webhooks.md", "app/sql/upsert_order_from_webhook.sql");
  const reconcileUpsert = () => sql("shopify-webhooks.md", "app/sql/upsert_order_from_reconciliation.sql");
  const write = async (statement: string, values: unknown[]) =>
    (await admin.query(statement, [...values, "2026-11-07T09:00:00Z"])).rowCount;
  const stored = async (id: number) => (await admin.query("select total_price::text, financial_status from shopify_order where id = $1", [id])).rows[0];

  it("ignores older and equal payloads and applies newer ones", async () => {
    assert.equal(await write(webhookUpsert(), [10, 1, "12.50", "pending", "2026-11-08T10:00:05Z"]), 1);
    assert.equal(await write(webhookUpsert(), [10, 1, "9.00", "pending", "2026-11-08T10:00:02Z"]), 0); // older, arrived late
    assert.equal(await write(webhookUpsert(), [10, 1, "9.00", "paid", "2026-11-08T10:00:05Z"]), 0); // same second
    assert.deepEqual(await stored(10), { total_price: "12.50", financial_status: "pending" });
    assert.equal(await write(webhookUpsert(), [10, 1, "12.50", "paid", "2026-11-08T10:00:09Z"]), 1);
    assert.deepEqual(await stored(10), { total_price: "12.50", financial_status: "paid" });
  });

  it("writes over a row with no stored timestamp", async () => {
    await admin.query("insert into shopify_order (id, shop_id, total_price) values (11, 1, 1)");
    assert.equal(await write(webhookUpsert(), [11, 1, "2.00", "paid", "2026-11-08T10:00:00Z"]), 1);
  });

  it("lets reconciliation repair a same-second change only when a field differs", async () => {
    await write(webhookUpsert(), [12, 1, "5.00", "pending", "2026-11-08T11:00:00Z"]);
    assert.equal(await write(reconcileUpsert(), [12, 1, "5.00", "pending", "2026-11-08T11:00:00Z"]), 0);
    assert.equal(await write(reconcileUpsert(), [12, 1, "5.00", "paid", "2026-11-08T11:00:00Z"]), 1);
    assert.equal(await write(reconcileUpsert(), [12, 1, "1.00", "refunded", "2026-11-08T10:59:59Z"]), 0);
    assert.deepEqual(await stored(12), { total_price: "5.00", financial_status: "paid" });
  });

  it("prunes line items missing from the payload", async () => {
    await write(webhookUpsert(), [13, 1, "5.00", "paid", "2026-11-08T12:00:00Z"]);
    await admin.query("insert into shopify_order_line_item (id, order_id) values (1, 13), (2, 13), (3, 13)");
    await admin.query(sql("shopify-webhooks.md", "app/sql/prune_line_items.sql"), [13, [1, 3]]);
    const { rows } = await admin.query("select id::int from shopify_order_line_item where order_id = 13 order by id");
    assert.deepEqual(rows.map((row) => row.id), [1, 3]);
  });

  it("records a webhook id only when the write commits", async () => {
    const process = async (webhookId: string, fail: boolean) => {
      const client = await admin.connect();
      try {
        await client.query("begin");
        const { rowCount } = await client.query("insert into processed_webhook (webhook_id) values ($1) on conflict do nothing", [webhookId]);
        if (rowCount === 0) {
          await client.query("rollback");
          return "duplicate";
        }
        if (fail) throw new Error("write failed");
        await client.query("commit");
        return "processed";
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    };
    await assert.rejects(process("wh-1", true), /write failed/);
    assert.equal(await process("wh-1", false), "processed"); // the retry is not dropped
    assert.equal(await process("wh-1", false), "duplicate");
  });

  describe("the changed-field block, in a webhook job the queue retries", () => {
    // Run the same handler and SQL the guide uses for all three sources.
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const changedField = new AsyncFunction(
      "client", "shopId", "payload", "source", "cutover", "upsertOrderFromWebhook", "upsertOrderFromReconciliation",
      blocks("shopify-webhooks.md", "app/jobs/handleOrderUpdated.server.ts")[0]
    );
    let drainOutbox: Function;

    // Stands in for the queue. Like BullMQ given a jobId, it drops a job whose id it already has.
    // While `down` is above 0, each add throws, as during a Redis failover.
    let queued: { id: string; name: string; data: any }[] = [];
    let down = 0;
    const add = async (name: string, data: any, { jobId }: { jobId: string }) => {
      if (down > 0) {
        down--;
        throw new Error("connect ECONNREFUSED 127.0.0.1:6379");
      }
      if (!queued.some((job) => job.id === jobId)) queued.push({ id: jobId, name, data });
    };

    type Payload = { id: number | string; total_price: string; financial_status: string | null; updated_at: string; created_at?: string };
    type Source = "webhook" | "reconciliation" | "backfill";
    const handleOrderUpdated = async (shopId: number, payload: Payload, { source, cutover = false }: { source: Source; cutover?: boolean }) => {
      const client = await admin.connect();
      try {
        await client.query("begin");
        await changedField(client, shopId, payload, source, cutover, webhookUpsert(), reconcileUpsert());
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    };
    // the webhook queue's 10 attempts
    const processWebhook = async (payload: Payload) => {
      for (let tries = 1; ; tries++) {
        try {
          return await handleOrderUpdated(1, payload, { source: "webhook" });
        } catch (error) {
          if (tries === 10) throw error;
        }
      }
    };
    // one pass of the drain timer from actions-and-transactions.md, which logs a failed drain and carries on
    const tick = () => drainOutbox(admin, (job: any) => add(job.name, job.payload, { jobId: job.id })).catch(() => {});
    const waiting = async () => (await admin.query("select count(*)::int as count from outbox")).rows[0].count;

    before(async () => {
      ({ drainOutbox } = await importBlock(sql("actions-and-transactions.md", "app/jobs/outbox.server.ts")));
    });

    beforeEach(async () => {
      queued = [];
      down = 0;
      await admin.query("truncate outbox");
    });

    it("repairs a same-second payment through the reconciliation loop and queues the job once", async () => {
      const { orderFromGraphql } = await importBlock(sql("shopify-sync.md", "app/shopify/orderFromGraphql.server.ts"));
      const loop = sql("shopify-sync.md", "app/jobs/reconcile.server.ts");
      const { reconcile } = await importBlock(`
        export async function reconcile(admin, shopId, lastRunAt, handleOrderUpdated, orderFromGraphql, cutover = false) {
          const useBulk = false;
          const until = new Date("2026-11-08T11:00:00Z");
          const saveCheckpoint = async () => {};
          ${loop}
        }
      `);
      const updatedAt = "2026-11-08T10:05:00Z";
      const createdAt = "2026-11-07T09:00:00Z";
      const pending = { id: 23, total_price: "15.00", financial_status: "pending", updated_at: updatedAt };
      await processWebhook(pending);
      await processWebhook({ ...pending, financial_status: "paid" });
      assert.equal((await stored(23)).financial_status, "pending");
      assert.equal(await waiting(), 0);

      const node = {
        id: "gid://shopify/Order/23", createdAt, updatedAt, displayFinancialStatus: "PAID",
        totalPriceSet: { shopMoney: { amount: pending.total_price } },
        lineItems: { nodes: [], pageInfo: { hasNextPage: false } },
      };
      const shopify = {
        graphql: async (query: string) => {
          assert.match(query, /\bcreatedAt\b/);
          return Response.json({ data: { orders: { nodes: [node], pageInfo: { hasNextPage: false } } } });
        },
      };
      for (let run = 0; run < 2; run++) {
        await reconcile(shopify, 1, new Date(updatedAt), handleOrderUpdated, orderFromGraphql);
      }
      assert.equal((await stored(23)).financial_status, "paid");
      assert.equal(await waiting(), 1);
      await tick();
      assert.deepEqual(queued.map(({ name, data }) => ({ name, data })), [{ name: "orderPaid", data: { shopId: "1", orderId: "23" } }]);
    });

    it("checks payment outcomes for both catch-up and held deliveries and releases reviewed work once", async () => {
      const pending = { id: 71, total_price: "15.00", financial_status: "pending", updated_at: "2026-11-08T08:00:00Z" };
      await admin.query("insert into order_paid_work values (1, 71, 'handled'), (1, 72, 'ready')");
      for (const id of [71, 72, 73]) {
        await handleOrderUpdated(1, { ...pending, id }, { source: "backfill" });
        const paid = { ...pending, id, financial_status: "paid", updated_at: "2026-11-08T08:30:00Z" };
        await handleOrderUpdated(1, paid, { source: id === 73 ? "webhook" : "reconciliation", cutover: true });
        await handleOrderUpdated(1, paid, { source: "reconciliation", cutover: true });
        assert.equal((await stored(id)).financial_status, "paid");
      }
      await tick();
      assert.deepEqual(queued.map((job) => job.data.orderId), ["72"]);
      assert.equal((await admin.query("select status from order_paid_work where shop_id = 1 and order_id = 73")).rows[0].status, "review");
      const release = sql("shopify-webhooks.md", "app/sql/release_order_paid.sql");
      for (const id of [71, 72, 73, 73]) await admin.query(release, [1, id]);
      await tick();
      assert.deepEqual(queued.map((job) => job.data.orderId), ["72", "73"]);
    });

    it("retains a held delivery's cutover decision across serialization and a retry", async () => {
      const source = blocks("shopify-webhooks.md", "app/routes/webhooks.orders.updated.tsx")[0]
        .replace(/^import .+$/gm, "").replace("export const action", "const action");
      const { receive, processJob } = await importBlock(`
        export async function receive(authenticate, webhookQueue, process) {
          ${source}
          return action({ request: {} });
        }
        export async function processJob(delivery, withShop, handleOrderUpdated, pool, shopId) {
          ${sql("shopify-webhooks.md", "app/jobs/processWebhook.server.ts")}
        }`);
      const withShop = async (pool: pg.Pool, _shop: number, fn: Function) => {
        const client = await pool.connect();
        try {
          await client.query("begin");
          await fn(client);
          await client.query("commit");
        } catch (error) {
          await client.query("rollback");
          throw error;
        } finally {
          client.release();
        }
      };
      const writeOrder = async (shop: number, row: Payload, options: any) =>
        changedField(options.client, shop, row, options.source, options.cutover, webhookUpsert(), reconcileUpsert());
      for (const [id, phase, status] of [[81, "true", "review"], [82, "false", "queued"], [83, undefined, "review"]] as const) {
        const payload = { id, total_price: "10", financial_status: "paid", updated_at: "2026-11-01T10:00:00Z" };
        const fixture = { shop: "shop.myshopify.com", webhookId: `delivery-${id}`, topic: "ORDERS_UPDATED", payload };
        let job: any;
        await receive({ webhook: async () => fixture }, { add: (_: string, data: any) => { job = JSON.parse(JSON.stringify(data)); } }, { env: { SHOPIFY_CUTOVER: phase } });
        assert.equal(job.webhookId, fixture.webhookId);
        const fail = async (...args: Parameters<typeof writeOrder>) => {
          await writeOrder(...args);
          throw new Error("interrupted");
        };
        await assert.rejects(processJob(job, withShop, fail, admin, 1), /interrupted/);
        assert.equal(await stored(id), undefined);
        for (let run = 0; run < 2; run++) await processJob(job, withShop, writeOrder, admin, 1);
        const result = await admin.query("select status from order_paid_work where shop_id = 1 and order_id = $1", [id]);
        assert.equal(result.rows[0].status, status);
      }
      assert.equal(await waiting(), 1);
    });

    it("repairs child-only changes, keeps newer items and rolls back on child failure", async () => {
      const order = { id: 91, total_price: "15", financial_status: "pending", updated_at: "2026-11-03T10:30:00Z" };
      const item = (id: number, quantity: number) => ({ id, quantity, sku: "sku" });
      const apply = (fields: object) => handleOrderUpdated(1, { ...order, ...fields }, { source: "reconciliation" });
      const rows = async () => (await admin.query("select id::int, quantity from shopify_order_line_item where order_id=91 order by id")).rows;
      await apply({ line_items: [item(111, 1), item(112, 2)] });
      await apply({ line_items: [item(111, 3), item(113, 4)] });
      await apply({ updated_at: "2026-11-02T10:00:00Z", line_items: [] });
      await apply({});
      const expected = [{ id: 111, quantity: 3 }, { id: 113, quantity: 4 }];
      assert.deepEqual(await rows(), expected);
      await assert.rejects(apply({ financial_status: "paid", line_items: [item(111, 8), item(111, 9)] }), /Duplicate line item/);
      assert.equal((await stored(91)).financial_status, "pending");
      assert.equal(await waiting(), 0);
      assert.deepEqual(await rows(), expected);
      await apply({ line_items: [] });
      assert.deepEqual(await rows(), []);
    });

    it("prevents a late delivery, backfill or reconciliation from reviving a deleted order", async () => {
      const remove = new AsyncFunction("client", "shopId", "payload", blocks("shopify-webhooks.md", "app/jobs/handleOrderDeleted.server.ts")[0]);
      const order = { id: 805, total_price: "5.00", financial_status: "paid", updated_at: "2026-12-18T00:00:00Z" };
      await handleOrderUpdated(1, order, { source: "backfill" });
      const client = await admin.connect();
      try {
        await client.query("begin");
        await remove(client, 1, order);
        await remove(client, 1, order);
        await remove(client, 1, { id: 806 }); // delete before the initial import
        await client.query("commit");
      } finally {
        client.release();
      }
      for (const source of ["webhook", "backfill", "reconciliation"] as const) {
        await handleOrderUpdated(1, order, { source });
        assert.equal(await stored(order.id), undefined);
      }
      await handleOrderUpdated(1, { ...order, id: 806 }, { source: "backfill" });
      assert.equal(await stored(806), undefined);
      await handleOrderUpdated(2, { ...order, id: 806 }, { source: "backfill" });
      assert.equal((await stored(806)).financial_status, "paid");
      await admin.query("delete from shopify_order where id = 806");
      assert.equal((await admin.query("select * from order_paid_work where order_id = 805")).rowCount, 0);
    });

    it("carries Shopify creation times through the order writes into the 59-day delete sweep", async () => {
      const { orderFromGraphql } = await importBlock(sql("shopify-sync.md", "app/shopify/orderFromGraphql.server.ts"));
      const { deleteMissing } = await importBlock(sql("shopify-sync.md", "app/jobs/deleteMissing.server.ts"));
      assert.match(sql("shopify-sync.md", "app/jobs/backfill.server.ts"), /\bcreatedAt\b/);
      const updatedAt = "2026-12-18T10:00:00Z";
      const createdAt = "2026-12-17T09:00:00Z";
      const order = (id: number, created: string) => orderFromGraphql({
        id: `gid://shopify/Order/${id}`, createdAt: created, updatedAt, displayFinancialStatus: "PAID",
        totalPriceSet: { shopMoney: { amount: "12.50" } },
      });
      await handleOrderUpdated(2, order(24, createdAt), { source: "backfill" });
      await handleOrderUpdated(2, order(25, "2026-01-01T00:00:00Z"), { source: "backfill" });
      assert.equal(await waiting(), 0); // the merchant already handled those payments
      const webhook = { id: 26, total_price: "7.00", financial_status: "pending", updated_at: updatedAt };
      await handleOrderUpdated(2, { ...webhook, created_at: createdAt }, { source: "webhook" });
      await handleOrderUpdated(2, { ...webhook, updated_at: "2026-12-19T00:00:00Z" }, { source: "webhook" });
      await handleOrderUpdated(2, { ...webhook, id: 27 }, { source: "webhook" });
      await handleOrderUpdated(2, { ...webhook, id: 28 }, { source: "webhook" });
      // An equal-time reconciliation fills a missing creation time without a payment change.
      await handleOrderUpdated(2, { ...webhook, id: 28, created_at: createdAt }, { source: "reconciliation" });
      const listStartedAt = new Date("2026-12-20T00:00:00Z");
      const deleted = await deleteMissing(admin, {
        shopId: 2n, table: "shopify_order", currentIds: new Set(), listStartedAt,
        createdSince: new Date(listStartedAt.getTime() - 59 * 86400_000),
      });
      assert.deepEqual(deleted.map(Number).sort(), [24, 26, 28]);
      await handleOrderUpdated(2, order(24, createdAt), { source: "backfill" });
      await handleOrderUpdated(2, { ...webhook, id: 28 }, { source: "reconciliation" });
      const kept = await admin.query("select id::int from shopify_order where shop_id = 2 order by id");
      assert.deepEqual(kept.rows, [{ id: 25 }, { id: 27 }]); // old and unknown dates stay
    });

    it("still queues the job when the write changes the field and the queue fails once after the commit", async () => {
      await write(webhookUpsert(), [20, 1, "30.00", "pending", "2026-11-08T10:00:00Z"]);
      down = 1; // Redis fails over as the paid webhook arrives
      await processWebhook({ id: 20, total_price: "30.00", financial_status: "paid", updated_at: "2026-11-08T10:05:00Z" });
      await tick();
      await tick();
      assert.deepEqual(
        queued.map((job) => [job.name, String(job.data.orderId)]),
        [["orderPaid", "20"]]
      );
      assert.equal(await waiting(), 0);
    });

    it("queues nothing when the payload leaves the field as it was, or is stale", async () => {
      await write(webhookUpsert(), [21, 1, "30.00", "paid", "2026-11-08T10:00:00Z"]);
      await processWebhook({ id: 21, total_price: "25.00", financial_status: "paid", updated_at: "2026-11-08T10:05:00Z" }); // newer, same status
      await processWebhook({ id: 21, total_price: "30.00", financial_status: "pending", updated_at: "2026-11-08T09:59:00Z" }); // older, arrived late
      await tick();
      assert.deepEqual(queued, []);
      assert.equal(await waiting(), 0);
      assert.deepEqual(await stored(21), { total_price: "25.00", financial_status: "paid" });
    });

    it("queues nothing when a pending order is refunded, although the field changed", async () => {
      await write(webhookUpsert(), [22, 1, "30.00", "pending", "2026-11-08T10:00:00Z"]);
      await processWebhook({ id: 22, total_price: "30.00", financial_status: "refunded", updated_at: "2026-11-08T10:05:00Z" });
      await tick();
      assert.deepEqual(queued, []);
      assert.equal(await waiting(), 0);
      assert.deepEqual(await stored(22), { total_price: "30.00", financial_status: "refunded" });
    });

    it("queues one job per order when an order's first two webhooks arrive at the same moment", async () => {
      // orders/create and orders/updated for orders no row exists for yet, both already paid
      const orders = Array.from({ length: 5 }, (_, i) => 30 + i);
      const paid = (id: number, updated_at: string) => processWebhook({ id, total_price: "30.00", financial_status: "paid", updated_at });
      await Promise.all(orders.flatMap((id) => [paid(id, "2026-11-08T10:00:00Z"), paid(id, "2026-11-08T10:00:01Z")]));
      await tick();
      assert.deepEqual(queued.map((job) => Number(job.data.orderId)).sort(), orders);
      assert.equal(await waiting(), 0);
    });
  });
});
