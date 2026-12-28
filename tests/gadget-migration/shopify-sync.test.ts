// Run the skill's bulk reader, backfill, delete sweep and reconciliation against local Shopify responses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blocks, importBlock, sql } from "./integration/snippets.ts";

const read = (path: string) => sql("shopify-sync.md", path);
const [start, backfill] = blocks("shopify-sync.md", "app/jobs/backfill.server.ts");
const { bulkNodes, runBackfill, sweep, reconcile } = await importBlock(`
  ${blocks("shopify-sync.md", "app/shopify/bulkNodes.server.ts").join("\n")}
  ${read("app/shopify/orderFromGraphql.server.ts")}
  ${start.slice(0, start.indexOf("const response ="))}
  export async function runBackfill(admin, waitForBulk, handleOrderUpdated, shopId = 1) {
    ${start.slice(start.indexOf("const response ="))}
    ${backfill}
  }
  export async function sweep(admin, waitForBulk, deleteMissing, pool = {}, shopId = 1, hasReadAllOrders = false) {
    ${read("app/jobs/sweepDeletedOrders.server.ts")}
  }
  export async function reconcile(admin, waitForBulk, handleOrderUpdated, saveCheckpoint, lastRunAt, until, cutover, useBulk = false, shopId = 1) {
    ${read("app/jobs/reconcile.server.ts")}
  }
`);

const empty = { id: "operation", status: "COMPLETED", completedAt: "2026-11-03T02:00:00Z", objectCount: "0", url: null };
const order = (id: number) => ({
  id: `gid://shopify/Order/${id}`, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-11-01T01:15:00Z",
  displayFinancialStatus: "PAID", totalPriceSet: { shopMoney: { amount: "10.00" } },
});
const file = (nodes: object[]) => ({
  ...empty,
  objectCount: String(nodes.length),
  url: "data:application/jsonl," + encodeURIComponent(nodes.map((node) => JSON.stringify(node)).join("\n")),
});
const admin = {
  graphql: async () => Response.json({ data: { bulkOperationRunQuery: {
    bulkOperation: { id: "operation", createdAt: "2026-11-01T02:00:00Z" }, userErrors: [],
  } } }),
};

test("a completed empty export needs no fetch and is the only null URL eligible for a sweep", async () => {
  await runBackfill(admin, async () => empty, assert.fail);
  let swept = false;
  await sweep(admin, async () => empty, async (_: unknown, { currentIds, maxDeletes, createdSince, listStartedAt }: any) => {
    assert.equal(currentIds.size, 0);
    assert.equal(maxDeletes, 0);
    assert.equal(listStartedAt.toISOString(), "2026-11-01T02:00:00.000Z");
    assert.equal(createdSince.getTime(), Date.parse(empty.completedAt) - 59 * 86_400_000);
    swept = true;
    return [];
  });
  assert.ok(swept);
});

const item = (id: number) => ({ id: `gid://shopify/LineItem/${id}`, quantity: 2, sku: "SKU" });
const items = (nodes: object[], endCursor: string | null = null) => ({ nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } });

test("the backfill checks the whole result and sends a complete order in one write", async () => {
  const result = file([order(1), { ...item(2), __parentId: order(1).id }, order(3)]);
  const calls: unknown[] = [];
  await runBackfill(admin, async () => result,
    (shop: number, row: any, options: any) => calls.push([shop, row.id, row.financial_status, options.source, row.line_items]));
  assert.deepEqual(calls, [[1, "1", "paid", "backfill", [{ id: "2", quantity: 2, sku: "SKU" }]], [1, "3", "paid", "backfill", []]]);
  for (const invalid of [{ ...result, objectCount: "4" }, { ...result, id: "other" },
    file([order(1), order(2), { ...item(3), __parentId: order(1).id }])]) {
    await assert.rejects(runBackfill(admin, async () => invalid, assert.fail), /Expected 4|Wrong Shopify|ungrouped/);
  }
});

test("failed, incomplete, duplicate and wrong-model results never reach deleteMissing", async () => {
  let calls = 0;
  for (const result of [
    { ...empty, completedAt: null }, { ...empty, completedAt: "2026-10-30T00:00:00Z" },
    { ...empty, status: "FAILED" }, { ...empty, objectCount: "1" }, { ...empty, objectCount: undefined },
    { ...file([order(1)]), objectCount: "2" }, file([order(1), order(1)]), file([{ id: "gid://shopify/Product/1" }]),
  ]) {
    await assert.rejects(sweep(admin, async () => result, () => { calls++; return []; }), /Incomplete|Missing|Expected|Duplicate|Unexpected/);
  }
  assert.equal(calls, 0);
});

test("an HTTP failure is not a successful empty download", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  await assert.rejects(async () => {
    for await (const node of bulkNodes({ ...empty, url: "https://example.invalid/result" }, "operation")) assert.fail(node.id);
  }, /Bulk download failed \(403\)/);
});

const last = new Date("2026-11-01T01:00:00Z");
const until = new Date("2026-11-01T02:00:00Z");
const filter = "updated_at:>='2026-11-01T00:00:00.000Z' updated_at:<'2026-11-01T02:00:00.000Z'";
function capped() {
  return {
    async graphql(query: string, { variables }: any) {
      if (query.includes("bulkOperationRunQuery")) {
        assert.match(query, /groupObjects: true/);
        assert.match(variables.query, /lineItems/);
        assert.ok(variables.query.includes(JSON.stringify(filter)));
        return admin.graphql();
      }
      assert.equal(variables.query, filter);
      const offset = Number(variables.after);
      const nodes = Array.from({ length: 25 }, (_, index) => ({ ...order(offset + index + 1), lineItems: items([]) }));
      const pageInfo = { hasNextPage: offset + 25 < 25_000, endCursor: String(offset + 25) };
      return Response.json({ data: { orders: { nodes, pageInfo } } });
    },
  };
}

test("at 25,000 even a terminal page replays the entire interval and checkpoints after order 25,001", async (t) => {
  const seen = new Set<string>();
  const checkpoints: Date[] = [];
  const rows = Array.from({ length: 25_001 }, (_, i) => JSON.stringify(order(i + 1))).join("\n") + "\n" + JSON.stringify({ ...item(99), __parentId: order(25_001).id });
  t.mock.method(globalThis, "fetch", async () => new Response(rows));
  await reconcile(capped(), async (id: string) => {
    assert.equal(id, "operation");
    return { ...empty, url: "https://example.invalid/result", objectCount: "25002" };
  }, (_: number, row: any, options: any) => {
    assert.ok(options.cutover);
    assert.equal(options.source, "reconciliation");
    if (row.id === "25001") assert.deepEqual(row.line_items, [{ id: "99", sku: "SKU", quantity: 2 }]);
    seen.add(row.id);
  }, (_: number, time: Date) => {
    assert.equal(seen.size, 25_001);
    checkpoints.push(time);
  }, last, until, true);
  assert.deepEqual(checkpoints, [until]);
});

test("a truncated bulk replay leaves the checkpoint unchanged", async () => {
  let advanced = false;
  await assert.rejects(reconcile(capped(), async () => ({ ...file([order(1)]), objectCount: "25001" }),
    () => {}, () => { advanced = true; }, last, until, false), /Expected 25001/);
  assert.equal(advanced, false);
});

test("regular reconciliation finishes the child pages before writing, even on retry", async () => {
  let writes = 0;
  let checkpoints = 0;
  for (const changed of [true, false]) {
    const api = {
      async graphql(query: string, { variables }: any) {
        if (query.includes("MoreItems")) {
          assert.deepEqual(variables, { id: order(1).id, after: "next" });
          return Response.json({ data: { order: { updatedAt: changed ? until.toISOString() : order(1).updatedAt, lineItems: items([item(2)]) } } });
        }
        assert.match(query, /lineItems\(first: 10\)/);
        return Response.json({ data: { orders: { nodes: [{ ...order(1), lineItems: items([item(1)], "next") }], pageInfo: { hasNextPage: false } } } });
      },
    };
    const run = reconcile(api, assert.fail, (_: number, row: any) => {
      assert.deepEqual(row.line_items.map((i: any) => i.id), ["1", "2"]);
      writes++;
    }, () => { checkpoints++; }, last, until, true);
    if (changed) await assert.rejects(run, /Order changed/);
    else await run;
    assert.equal(writes, changed ? 0 : 1);
    assert.equal(checkpoints, writes);
  }
});
