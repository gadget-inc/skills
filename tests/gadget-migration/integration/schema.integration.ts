// Runs the SQL and the Prisma schema in references/schema-mapping.md, the restore, staging, load, and
// delete scripts in references/data-export.md (through psql), the rollback link in cutover.md and the read query in frontend.md,
// against Postgres. See tests/README.md.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { scratchDatabase, skipWithoutDatabase as skip } from "./db.ts";
import { blocks, sql } from "./snippets.ts";

const prisma = fileURLToPath(new URL("./node_modules/.bin/prisma", import.meta.url));
const datasource = 'datasource db {\n  provider = "postgresql"\n  url      = env("DATABASE_URL")\n}\n\n';
const scratch = mkdtempSync(join(tmpdir(), "gadget-schema-"));

// The SQL Prisma would run to create the given models in an empty database.
function prismaSql(models: string): string {
  const file = join(scratch, `schema-${Math.random().toString(36).slice(2)}.prisma`);
  writeFileSync(file, datasource + models);
  return execFileSync(prisma, ["migrate", "diff", "--from-empty", "--to-schema-datamodel", file, "--script"], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "postgres://unused@localhost/unused" },
  });
}

let admin: pg.Pool;
let databaseUrl: URL;
let foreignKeys: string[];
let hasPgvector = false;

before(async () => {
  if (skip) return;
  ({ admin, url: databaseUrl } = await scratchDatabase("gadget_migration_schema_test"));

  // create the tables from the reference's own Prisma schema, holding the foreign keys back the
  // way a migration has to until the orphans are gone
  const statements = prismaSql(blocks("schema-mapping.md", "prisma/schema.prisma")[0]).split(/;\s*\n/);
  foreignKeys = statements.filter((statement) => /FOREIGN KEY/.test(statement));
  await admin.query(statements.filter((statement) => !/FOREIGN KEY/.test(statement)).join(";\n"));
  await admin.query(`
    alter table shopify_order add column customer_id bigint;
    create table shopify_customer (id bigint primary key, shop_id bigint not null);
  `);
  await admin.query(sql("schema-mapping.md", "db/migrations/widget_unique_sku.sql"));
  await admin.query(sql("schema-mapping.md", "db/migrations/customer_total_order_value.sql"));
  hasPgvector = (await admin.query("select 1 from pg_available_extensions where name = 'vector'")).rowCount === 1;
});

after(async () => {
  await admin?.end();
  rmSync(scratch, { recursive: true, force: true });
});

const widget = "insert into widget (id, shop_id, name, sku, updated_at)";

describe("schema-mapping.md", { skip }, () => {
  it("has a Prisma schema that creates the column types the field table names", async () => {
    const { rows } = await admin.query(
      "select table_name || '.' || column_name as col, data_type, numeric_precision from information_schema.columns where table_schema = 'public' and table_name in ('widget', 'shopify_order')"
    );
    const types = Object.fromEntries(rows.map((row) => [row.col, row]));
    assert.equal(types["widget.id"].data_type, "bigint");
    assert.equal(types["widget.price"].data_type, "numeric");
    assert.equal(types["widget.price"].numeric_precision, null); // no fixed scale, like Gadget's decimal
    assert.equal(types["widget.tags"].data_type, "ARRAY");
    assert.equal(types["widget.due_on"].data_type, "date");
    assert.equal(types["widget.updated_at"].data_type, "timestamp with time zone");
    assert.equal(types["shopify_order.total_price"].numeric_precision, null);
  });

  it("shows why Decimal needs @db.Decimal in Prisma", () => {
    assert.match(prismaSql("model Gizmo {\n  id BigInt @id\n  weight Decimal\n}\n"), /"weight" DECIMAL\(65,30\) NOT NULL/);
  });

  it("drifts in double precision and stays exact in numeric", async () => {
    const { rows } = await admin.query("select (0.1::float8 + 0.2::float8)::text as float, (0.1::numeric + 0.2::numeric)::text as numeric");
    assert.deepEqual(rows[0], { float: "0.30000000000000004", numeric: "0.3" });
  });

  it("can't name a table user, order, or group", async () => {
    for (const name of ["user", "order", "group"]) {
      await assert.rejects(admin.query(`create table ${name} (id bigint primary key)`), new RegExp(`syntax error at or near "${name}"`));
    }
    await admin.query("create table users (id bigint primary key)");
  });

  it("finds belongsTo values that point at missing records, which block the foreign key until removed", async () => {
    await admin.query("insert into shopify_shop (id, myshopify_domain) values (1, 'one.myshopify.com')");
    await admin.query(`${widget} values (100, 1, 'kept', 'A-1', now()), (101, 99, 'orphan', 'A-2', now())`);
    const { rows } = await admin.query(sql("schema-mapping.md", "db/checks/orphaned_widgets.sql"));
    assert.deepEqual(rows.map((row) => Number(row.id)), [101]);

    const widgetKey = foreignKeys.find((statement) => /"widget"/.test(statement))!;
    await assert.rejects(admin.query(widgetKey), /violates foreign key constraint/);
    await admin.query("delete from widget where id = 101");
    for (const statement of foreignKeys) await admin.query(statement);
  });

  it("rejects a SKU that differs only in case within a store, and allows it in another store", async () => {
    await admin.query("insert into shopify_shop (id, myshopify_domain) values (2, 'two.myshopify.com')");
    await assert.rejects(admin.query(`${widget} values (102, 1, 'dupe', 'a-1', now())`), /widget_sku_per_shop/);
    await admin.query(`${widget} values (102, 2, 'other store', 'a-1', now())`);
    // like Gadget's own index, it allows any number of records with no value
    await admin.query(`${widget} values (103, 1, 'no sku', null, now()), (104, 1, 'no sku either', null, now())`);
  });

  it("counts the rows a required validation never checked, which block not null and the empty-string check", async () => {
    await admin.query("alter table widget alter column name drop not null"); // the state right after a raw load
    await admin.query(`${widget} values (105, 1, null, null, now()), (106, 1, '', null, now())`);
    const { rows } = await admin.query(sql("schema-mapping.md", "db/checks/widget_missing_names.sql"));
    assert.equal(Number(rows[0].count), 2);
    await assert.rejects(admin.query("alter table widget alter column name set not null"), /contains null values/);
    await assert.rejects(admin.query("alter table widget add constraint widget_name_present check (name <> '')"), /violated by some row/);
    await admin.query("delete from widget where id in (105, 106)");
    await admin.query("alter table widget alter column name set not null, add constraint widget_name_present check (name <> '')");
    await assert.rejects(admin.query(`${widget} values (107, 1, '', null, now())`), /widget_name_present/);
  });

  it("advances the sequence after the last import without rewinding an empty or depleted table", async () => {
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("create temporary table widget (id bigserial primary key)");
      const next = async () => Number((await client.query("insert into widget default values returning id")).rows[0].id);
      const reset = sql("schema-mapping.md", "db/after_import.sql");
      await client.query(reset);
      assert.equal(await next(), 1);
      await client.query("insert into widget values (1000001)");
      await client.query(reset);
      assert.equal(await next(), 1_000_002);
      await client.query("delete from widget");
      await client.query(reset);
      assert.equal(await next(), 1_000_003);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("keeps customers with no orders in the computed view", async () => {
    await admin.query("insert into shopify_customer (id, shop_id) values (500, 1), (501, 1)");
    await admin.query("insert into shopify_order (id, shop_id, customer_id, total_price) values (10, 1, 500, 12.50), (12, 1, 500, 5.00)");
    const { rows } = await admin.query("select customer_id::int, total_order_value::text from customer_total_order_value where customer_id in (500, 501) order by customer_id");
    assert.deepEqual(rows, [{ customer_id: 500, total_order_value: "17.50" }, { customer_id: 501, total_order_value: null }]);
  });

  it("reads every store's orders for one store's page until the index exists, although shop_id has a foreign key", async () => {
    const latestOrders = sql("schema-mapping.md", "app/sql/latest_orders.sql").replace(/^-- in .*\n/, "").replace("$1", "1042");
    const client = await admin.connect();
    try {
      // rolled back at the end, so the other tests never see these rows or the index
      await client.query("begin");
      // 20,000 orders across 200 stores, the numbers the reference gives
      await client.query("insert into shopify_shop (id, myshopify_domain) select 1000 + n, 'store-' || n || '.myshopify.com' from generate_series(0, 199) n");
      await client.query(
        "insert into shopify_order (id, shop_id, total_price, shopify_created_at) select 100000 + n, 1000 + n % 200, 10, now() - n * interval '1 minute' from generate_series(0, 19999) n"
      );
      // start from what Postgres gives a foreign key column by itself: the constraint and no index
      const { rows: indexes } = await client.query("select indexname from pg_indexes where tablename = 'shopify_order' and indexname <> 'shopify_order_pkey'");
      for (const { indexname } of indexes) await client.query(`drop index "${indexname}"`);
      const foreignKey = "select 1 from pg_constraint where conrelid = 'shopify_order'::regclass and contype = 'f'";
      // an earlier test adds the foreign keys. Add this one here when that test was filtered out
      if ((await client.query(foreignKey)).rowCount === 0) await client.query(foreignKeys.find((statement) => /"shopify_order"/.test(statement))!);
      assert.equal((await client.query(foreignKey)).rowCount, 1);
      await client.query("analyze shopify_order");

      const plan = async () => (await client.query(`explain ${latestOrders}`)).rows.map((row) => row["QUERY PLAN"]).join("\n");
      const before = await plan();
      assert.match(before, /Seq Scan on shopify_order/);
      assert.doesNotMatch(before, /Index/);

      await client.query(sql("schema-mapping.md", "db/migrations/shopify_order_shop_created_index.sql"));
      await client.query("analyze shopify_order");
      const after = await plan();
      assert.match(after, /Index Scan using shopify_order_shop_id_shopify_created_at_idx/);
      assert.doesNotMatch(after, /Seq Scan|Sort/); // the index also returns the rows already in order

      // the query returns the store's 50 newest orders either way
      const { rows } = await client.query(latestOrders);
      assert.equal(rows.length, 50);
      assert.equal(Number(rows[0].id), 100000 + 42);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("reads a date-only value the same in any session time zone when cast straight to date", async () => {
    const client = await admin.connect();
    try {
      await client.query("set timezone = 'America/Los_Angeles'");
      const { rows } = await client.query("select '2026-11-07T00:00:00.000Z'::date::text as direct, '2026-11-07T00:00:00.000Z'::timestamptz::date::text as through_timestamptz");
      assert.deepEqual(rows[0], { direct: "2026-11-07", through_timestamptz: "2026-11-06" });
    } finally {
      client.release();
    }
  });

  it("indexes a vector column the way Gadget did, up to 2,000 dimensions", { skip: skip || undefined }, async (t) => {
    if (!hasPgvector) return t.skip("pgvector is not installed on this server");
    await admin.query("create extension if not exists vector");
    await admin.query("alter table widget add column embedding vector(3)");
    await admin.query(sql("schema-mapping.md", "db/migrations/widget_embedding_index.sql"));
    await admin.query("update widget set embedding = '[1,0,0]' where id = 100");
    await admin.query("update widget set embedding = '[0,1,0]' where id = 102");
    const { rows } = await admin.query("select id::int from widget where embedding is not null order by embedding <=> '[0.9,0.1,0]' limit 1");
    assert.equal(rows[0].id, 100);

    await admin.query("create table wide (id bigint primary key, fits vector(2000), too_wide vector(2001))");
    await admin.query("create index on wide using hnsw (fits vector_cosine_ops)");
    await assert.rejects(admin.query("create index on wide using hnsw (too_wide vector_cosine_ops)"), /2000 dimensions/);
  });
});

describe("data-export.md", { skip }, () => {
  // psql runs the scripts, because \copy and :"export_schema" are psql features
  function psql(args: string[], cwd = scratch) {
    const result = spawnSync("psql", [databaseUrl.toString(), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...args], { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr || String(result.error));
    return result.stdout;
  }
  const record = (id: number, name: string, updatedAt: string, sku: string | null = null, shop = "1") =>
    JSON.stringify({ id: String(id), shop, name, sku, createdAt: "2026-01-01T00:00:00.000Z", updatedAt });

  // stages an Internal API export file the way the reference does, from a directory holding widget.ndjson
  function stage(lines: string[], stageSql = sql("data-export.md", "scripts/stage-widgets.sql")) {
    const dir = mkdtempSync(join(scratch, "stage-"));
    writeFileSync(join(dir, "widget.ndjson"), lines.join("\n") + "\n");
    writeFileSync(join(dir, "stage.sql"), stageSql);
    psql(["-f", "stage.sql"], dir);
  }
  function load(schema = "gadget_api_export", statement = sql("data-export.md", "scripts/load-widgets.sql")) {
    const file = join(scratch, `load-${Math.random().toString(36).slice(2)}.sql`);
    writeFileSync(file, statement);
    psql(["-v", `export_schema=${schema}`, "-f", file]);
  }
  const apiLoad = (lines: string[], statement?: string) => {
    stage(lines);
    load("gadget_api_export", statement);
  };
  const names = async (ids: number[]) =>
    Object.fromEntries((await admin.query("select id::int, name from widget where id = any($1)", [ids])).rows.map((row) => [row.id, row.name]));

  it("stages and loads an export file whose text has quotes, backslashes, tabs, and non-ASCII characters", async () => {
    const tricky = 'He said "hi" \\ C:\\temp\tünï 日本 \n second line';
    apiLoad([record(200, tricky, "2026-11-01T00:00:00.000Z"), record(201, "plain", "2026-11-01T00:00:00.000Z")]);
    assert.deepEqual(await names([200, 201]), { 200: tricky, 201: "plain" });
    const { rows } = await admin.query("select shop_id::int, sku, created_at = '2026-01-01T00:00:00Z' as created_kept, updated_at = '2026-11-01T00:00:00Z' as updated_kept from widget where id = 200");
    assert.deepEqual(rows[0], { shop_id: 1, sku: null, created_kept: true, updated_kept: true });
  });

  it("restores a dump into its own schema with the reference's command, and loads it with the same script", async () => {
    const reference = readFileSync(new URL("../../../skills/gadget/gadget-migration/references/data-export.md", import.meta.url), "utf8");
    const restore = reference.match(/```sh\n(psql "\$DATABASE_URL" -1[\s\S]*?)```/)?.[1];
    assert.ok(restore, "no restore command in data-export.md");
    const commands = [...restore.matchAll(/-c "([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(commands, ["create schema gadget_export_first", "set local search_path to gadget_export_first"]);
    // a dump shaped like Data export's: unqualified names, API identifiers, numeric ids
    const dir = mkdtempSync(join(scratch, "dump-"));
    writeFileSync(
      join(dir, "data.sql"),
      `SET standard_conforming_strings = on;
create table "widget" ("id" numeric primary key, "shop" numeric, "name" text, "sku" text, "createdAt" timestamptz, "updatedAt" timestamptz);
insert into "widget" values (220, 1, 'from the dump', 'SKU-220', '2026-01-01T00:00:00Z', '2026-11-01T00:00:00Z');
`
    );
    psql(["-1", ...commands.flatMap((command) => ["-c", command]), "-f", "data.sql"], dir);
    const { rows } = await admin.query("select table_schema from information_schema.tables where table_name = 'widget' and table_schema like 'gadget_export%'");
    assert.deepEqual(rows.map((row) => row.table_schema), ["gadget_export_first"]);
    load("gadget_export_first");
    assert.deepEqual(await names([220]), { 220: "from the dump" });
  });

  it("keeps one copy of a record a restarted export wrote twice", async () => {
    const page = [record(210, "first", "2026-11-01T00:00:00.000Z"), record(211, "second", "2026-11-01T00:00:00.000Z")];
    apiLoad([...page, ...page, record(212, "third", "2026-11-01T00:00:00.000Z")]);
    assert.deepEqual(await names([210, 211, 212]), { 210: "first", 211: "second", 212: "third" });

    // staged without `distinct on`, the repeated ids of new records reach the upsert, which rejects them
    const withoutDistinct = sql("data-export.md", "scripts/stage-widgets.sql").replace(/select distinct on \(.*\)\n/, "select\n").replace(/order by .*\n/, "");
    assert.doesNotMatch(withoutDistinct, /distinct on/);
    const fresh = [record(213, "fourth", "2026-11-01T00:00:00.000Z")];
    stage([...fresh, ...fresh], withoutDistinct);
    assert.throws(() => load(), /cannot affect row a second time/);
  });

  // The separate-ID variant in schema-mapping.md omits the local key on both sides of the insert.
  const mapped = sql("data-export.md", "scripts/load-widgets.sql")
    .replace("(id, gadget_source_id,", "(gadget_source_id,")
    .replace("select id::bigint, id::bigint,", "select id::bigint,");

  it("rejects a primary key collision and maps a staged import separately on retries", async () => {
    await admin.query(`${widget} values (1000001, 2, 'local', null, '2026-10-01')`);
    const incoming = [record(1_000_001, "imported", "2026-11-01T00:00:00Z")];
    assert.throws(() => apiLoad(incoming), /widget_pkey/);
    assert.deepEqual(await names([1_000_001]), { 1000001: "local" });

    apiLoad(incoming, mapped);
    apiLoad(incoming, mapped);
    const { rows } = await admin.query("select id, name from widget where gadget_source_id = 1000001");
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].id, "1000001");
    assert.equal(rows[0].name, "imported");
    assert.deepEqual(await names([1_000_001]), { 1000001: "local" });
  });

  it("applies a later export, and never lets an older copy overwrite a newer row", async () => {
    apiLoad([record(210, "renamed", "2026-11-05T00:00:00.000Z")]);
    assert.deepEqual(await names([210]), { 210: "renamed" });
    apiLoad([record(210, "stale", "2026-11-02T00:00:00.000Z")]);
    assert.deepEqual(await names([210]), { 210: "renamed" });
  });

  it("brings back a row the new app deleted, unless the load skips the ids in deleted_widget", async () => {
    // the clause the reference tells you to add after the load's from
    const reference = readFileSync(new URL("../../../skills/gadget/gadget-migration/references/data-export.md", import.meta.url), "utf8");
    const clause = reference.match(/`(where id::bigint not in \(select id from deleted_widget\))` after `from :"export_schema"\.widget`/)?.[1];
    assert.ok(clause, "no deleted_widget clause in data-export.md");
    const plain = sql("data-export.md", "scripts/load-widgets.sql");
    const skipDeleted = plain.replace('from :"export_schema".widget\n', `from :"export_schema".widget\n${clause}\n`);
    assert.notEqual(skipDeleted, plain);

    await admin.query("create table deleted_widget (id bigint primary key)");
    try {
      // the first export loads record 320, it changes in Gadget, and the new app deletes it before the final load
      apiLoad([record(320, "from Gadget", "2020-01-01T09:00:00.000Z")]);
      await admin.query("delete from widget where id = 320");
      await admin.query("insert into deleted_widget (id) values (320)");
      const final = [record(320, "changed in Gadget", "2020-01-01T10:05:00.000Z"), record(321, "new in Gadget", "2020-01-01T10:06:00.000Z")];

      // no row for on conflict to find, so the plain load inserts it again
      apiLoad(final);
      assert.deepEqual(await names([320, 321]), { 320: "changed in Gadget", 321: "new in Gadget" });

      await admin.query("delete from widget where id in (320, 321)");
      apiLoad(final, skipDeleted);
      assert.deepEqual(await names([320, 321]), { 321: "new in Gadget" });
    } finally {
      await admin.query("drop table deleted_widget");
    }
  });

  describe("reconcile-widgets.sql", () => {
    const dir = mkdtempSync(join(scratch, "reconcile-"));
    const reconcile = (manifest = "source_check", loader = mapped, counts: Record<string, number> = { 1: 1, 13: 1 }, baseline = "first_batch") => {
      writeFileSync(join(dir, "load-widgets.sql"), loader);
      writeFileSync(join(dir, "reconcile-widgets.sql"), sql("data-export.md", "scripts/reconcile-widgets.sql"));
      psql(["-1", "-v", `first_schema=${baseline}`, "-v", "export_schema=final_batch", "-v", `manifest_schema=${manifest}`,
        "-v", `shop_counts=${JSON.stringify(counts)}`, "-c", "set local search_path to target", "-f", "reconcile-widgets.sql"], dir);
    };
    const destination = async () => (await admin.query("select * from target.widget order by id")).rows;

    before(async () => {
      await admin.query(`
        create schema first_batch;
        create schema final_batch;
        create schema source_check;
        create schema target;
        create table first_batch.widget (id numeric primary key, shop numeric, name text, sku text, "createdAt" timestamptz, "updatedAt" timestamptz);
        create table final_batch.widget (like first_batch.widget);
        create table source_check.widget (like first_batch.widget);
        create table target.widget (
          id bigint generated by default as identity (start with 101) primary key, gadget_source_id bigint unique,
          shop_id bigint, name text, sku text, created_at timestamptz, updated_at timestamptz
        );
      `);
      await admin.query(sql("schema-mapping.md", "db/migrations/widget_unique_sku.sql").replace("alter table widget", "alter table target.widget"));
    });

    beforeEach(async () => {
      await admin.query(`
        truncate first_batch.widget, final_batch.widget, source_check.widget, target.widget;
        insert into first_batch.widget values
          (1, 13, 'original', null, '2026-01-01', '2026-01-01'),
          (2, 13, 'deleted', null, '2026-01-01', '2026-01-01'),
          (3, 1, 'also deleted', 'A', '2026-01-01', '2026-01-01');
        insert into target.widget (gadget_source_id, shop_id, name, sku, created_at, updated_at)
          select id, shop, name, sku, "createdAt", "updatedAt" from first_batch.widget;
        insert into target.widget (id, gadget_source_id, shop_id, name) values (2, null, 13, 'local'), (41, 40, 9, 'other store');
        insert into final_batch.widget values
          (1, 13, 'edited', null, '2026-01-01', '2026-01-02'),
          (4, 1, 'new', 'A', '2026-01-02', '2026-01-02');
        insert into source_check.widget values
          (1, 13, 'edited', null, '2026-01-01', '2026-01-02'),
          (4, 1, 'new', 'A', '2026-01-02', '2026-01-02');
      `);
    });

    describe("link-rollback-widget.sql", () => {
      const link = sql("cutover.md", "scripts/link-rollback-widget.sql");
      const localTimes = ["2026-10-01 01:02:03.123456Z", "2026-10-02 04:05:06.654321Z"];
      const params = [42, 9001, 104, ...localTimes];
      const reload = () => reconcile("source_check", mapped, { 42: 1 }, "rollback_base");
      let client: pg.PoolClient;

      before(async () => {
        client = await admin.connect();
        await client.query("set search_path to target");
        await client.query("create schema rollback_base; create table rollback_base.widget (like first_batch.widget including all)");
        await client.query(sql("data-export.md", "db/migrations/widget_updated_at.sql"));
      });

      after(async () => {
        try {
          await client.query("drop trigger widget_set_updated_at on widget; drop function set_updated_at(); reset search_path");
        } finally {
          client.release();
        }
      });

      beforeEach(async () => {
        await client.query(`
          truncate widget, rollback_base.widget, final_batch.widget, source_check.widget;
          insert into rollback_base.widget values (104, 42, 'local', null, '2026-10-03T00:00:00Z', '2026-10-04T00:00:00Z');
          insert into final_batch.widget select * from rollback_base.widget;
          insert into source_check.widget select * from rollback_base.widget;
        `);
        await client.query(`
          insert into widget (id, shop_id, name, created_at, updated_at)
          values (9001, 42, 'local', $1, $2)
        `, localTimes);
      });

      it("reconciles twice after Gadget assigns new timestamps, then accepts a later Gadget edit", async () => {
        // Linking only the ID used to pass a plain upsert but fail the real reconciliation.
        await client.query("update widget set gadget_source_id = 104 where id = 9001");
        assert.throws(reload, /Destination changed before update for widget 104/);
        await client.query("update widget set gadget_source_id = null where id = 9001");
        for (let i = 0; i < 2; i++) {
          const result = await client.query(link, params);
          assert.deepEqual(result.rows, [{
            id: "9001", gadget_source_id: "104", created_at: new Date("2026-10-03T00:00:00Z"), updated_at: new Date("2026-10-04T00:00:00Z"),
          }]);
        }
        const linked = await destination();
        reload();
        reload();
        assert.deepEqual(await destination(), linked);

        for (const schema of ["final_batch", "source_check"]) {
          await client.query(`update ${schema}.widget set name = 'edited in Gadget', "updatedAt" = '2026-10-05T00:00:00Z'`);
        }
        reload();
        reload();
        assert.deepEqual((await destination()).map(r => [r.id, r.gadget_source_id, r.name]), [
          ["9001", "104", "edited in Gadget"],
        ]);
      });

      it("preserves the supplied update time when only the creation time differs", async () => {
        await client.query("update widget set updated_at = '2026-10-04T00:00:00Z' where id = 9001");
        const result = await client.query(link, [42, 9001, 104, localTimes[0], "2026-10-04T00:00:00Z"]);
        assert.equal(result.rowCount, 1);
        reload();
      });

      it("refuses missing, cross-store, conflicting and duplicate mappings or a changed local version", async () => {
        await client.query(`
          insert into rollback_base.widget values
            (105, 42, 'local', null, '2026-10-03T00:00:00Z', '2026-10-04T00:00:00Z'),
            (106, 7, 'local', null, '2026-10-03T00:00:00Z', '2026-10-04T00:00:00Z'),
            (107, 42, 'local', 'different', '2026-10-03T00:00:00Z', '2026-10-04T00:00:00Z'),
            (108, 42, 'local', null, '2026-10-03T00:00:00Z', null)
        `);
        const before = await destination();
        for (const ids of [[42, 9001, null], [7, 9001, 104], [42, 9001, 106], [42, 9001, 107], [42, 9001, 108]]) {
          assert.equal((await client.query(link, [...ids, ...localTimes])).rowCount, 0);
        }
        assert.equal((await client.query(link, [42, 9001, 104, localTimes[0], "2026-10-02 04:05:06.654320Z"])).rowCount, 0);
        assert.deepEqual(await destination(), before);
        assert.equal((await client.query(link, params)).rowCount, 1);
        assert.equal((await client.query(link, [42, 9001, 105, "2026-10-03T00:00:00Z", "2026-10-04T00:00:00Z"])).rowCount, 0);
        await client.query("insert into widget (id, shop_id, name, created_at, updated_at) values (9002, 42, 'local', $1, $2)", localTimes);
        await assert.rejects(client.query(link, [42, 9002, 104, ...localTimes]), { code: "23505" });
      });

      it("reconciles an existing mapping and refuses to reset a more recent timestamp on retry", async () => {
        await client.query("update widget set gadget_source_id = 104, created_at = '2026-10-03T00:00:00Z', updated_at = '2026-10-03T12:00:00Z' where id = 9001");
        const existing = [42, 9001, 104, "2026-10-03T00:00:00Z", "2026-10-03T12:00:00Z"];
        assert.equal((await client.query(link, existing)).rowCount, 1);
        reload();
        await client.query("update widget set updated_at = '2026-10-06T00:00:00Z' where id = 9001");
        const newer = await destination();
        assert.equal((await client.query(link, existing)).rowCount, 0);
        assert.deepEqual(await destination(), newer);
      });

      it("protects a real edit from both an old link retry and a later import", async () => {
        await client.query(link, params);
        await client.query("update widget set name = 'local edit', updated_at = '2026-10-06T00:00:00Z' where id = 9001");
        for (const schema of ["final_batch", "source_check"]) {
          await client.query(`update ${schema}.widget set sku = 'B', "updatedAt" = '2026-11-01T00:00:00Z'`);
        }
        const edited = await destination();
        assert.equal((await client.query(link, params)).rowCount, 0);
        assert.throws(reload, /Destination changed before update for widget 104/);
        assert.deepEqual(await destination(), edited);
      });
    });

    it("deletes only unchanged imports, keeps a colliding local ID and repeats cleanly", async () => {
      reconcile();
      const rows = await destination();
      assert.deepEqual(rows.map(r => [r.gadget_source_id, r.name]), [[null, "local"], ["40", "other store"], ["1", "edited"], ["4", "new"]]);
      reconcile();
      assert.deepEqual(await destination(), rows);
    });

    it("preserves local edits even when Gadget changed only the SKU later", async () => {
      await admin.query(`
        update target.widget set name = 'local rename' where gadget_source_id = 1;
        update final_batch.widget set name = 'original', sku = 'B' where id = 1;
        update source_check.widget set name = 'original', sku = 'B' where id = 1;
      `);
      for (const change of [
        "set updated_at = '2026-01-01 12:00Z'",
        "set updated_at = '2026-01-01'",
        "set name = 'original', sku = 'local SKU'",
      ]) {
        await admin.query(`update target.widget ${change} where gadget_source_id = 1`);
        const before = await destination();
        assert.throws(() => reconcile(), /Destination changed before update for widget 1/);
        assert.deepEqual(await destination(), before);
      }
    });

    it("does not silently restore a locally deleted import", async () => {
      await admin.query("delete from target.widget where gadget_source_id = 1");
      const before = await destination();
      assert.throws(() => reconcile(), /Destination changed before update for widget 1/);
      assert.deepEqual(await destination(), before);
    });

    it("protects edits to new imports on the next retry even without a first-batch row", async () => {
      reconcile();
      await admin.query("update target.widget set name = 'local edit', updated_at = '2026-01-01' where gadget_source_id = 4");
      const before = await destination();
      assert.throws(() => reconcile(), /Destination changed before update for widget 4/);
      assert.deepEqual(await destination(), before);
    });

    for (const { codes, duplicate } of [
      { codes: ["b", "a"], duplicate: false },
      { codes: ["b", "c", "a"], duplicate: false },
      { codes: ["new", "NEW"], duplicate: true },
    ]) {
      it(`${duplicate ? "rolls back duplicate SKUs" : "rotates SKUs"} (${codes.join(", ")})`, async () => {
        await admin.query(`
          insert into first_batch.widget
          select i+10, 13, 'part', chr(64+i), '2026-01-01', '2026-01-01' from generate_series(1, $1::int) i
        `, [codes.length]);
        await admin.query(`
          insert into target.widget (gadget_source_id, shop_id, name, sku, created_at, updated_at)
            select id, shop, name, sku, "createdAt", "updatedAt" from first_batch.widget where id > 10
        `);
        for (const schema of ["final_batch", "source_check"]) {
          await admin.query(`insert into ${schema}.widget
            select i+10, 13, 'part', code, '2026-01-01', '2026-01-02' from unnest($1::text[]) with ordinality as t(code, i)`, [codes]);
        }
        const rotate = () => reconcile("source_check", mapped, { 1: 1, 13: 1 + codes.length });
        const before = await destination();
        if (duplicate) {
          assert.throws(() => rotate(), /widget_sku_per_shop/);
          assert.deepEqual(await destination(), before);
        } else {
          rotate();
          const rows = await destination();
          assert.deepEqual(rows.filter(r => r.name === "part").map(r => r.sku), codes);
          rotate();
          assert.deepEqual(await destination(), rows);
        }
      });
    }

    it("rolls back unexpected imports in scope but allows unrelated stores and local records", async () => {
      await admin.query("insert into target.widget (shop_id, gadget_source_id) values (13, 9000)");
      const before = await destination();
      assert.throws(() => reconcile(), /Destination differs from Gadget for widget 9000/);
      assert.deepEqual(await destination(), before);
    });

    it("requires independent confirmation before removing the last records in a store", async () => {
      await admin.query("delete from final_batch.widget where shop = 1; delete from source_check.widget where shop = 1");
      const before = await destination();
      assert.throws(() => reconcile("source_check", mapped, { 13: 1 }), /store scope/);
      assert.throws(() => reconcile(), /confirmed store counts/);
      assert.deepEqual(await destination(), before);
      reconcile("source_check", mapped, { 1: 0, 13: 1 });
      assert.deepEqual((await destination()).map(r => r.gadget_source_id), [null, "40", "1"]);
    });

    it("stops the whole batch on a changed deletion candidate, even if the timestamp did not advance", async () => {
      for (const change of ["updated_at = '2026-02-01'", "name = 'local edit'", "shop_id = 1"]) {
        await admin.query(`update target.widget set name = 'deleted', updated_at = '2026-01-01', shop_id = 13 where gadget_source_id = 2`);
        await admin.query(`update target.widget set ${change} where gadget_source_id = 2`);
        const before = await destination();
        assert.throws(() => reconcile(), /Destination changed before delete for widget 2/);
        assert.deepEqual(await destination(), before);
      }
    });

    it("requires a separate read and rejects a valid but wrong parent, a substituted ID and changed content", async () => {
      const before = await destination();
      assert.throws(() => reconcile("final_batch"), /Use three separate exports/);
      for (const change of ["shop = 1", "id = 5", "sku = '0'"]) {
        await admin.query("truncate final_batch.widget; insert into final_batch.widget select * from source_check.widget");
        await admin.query(`update final_batch.widget set ${change} where id = 1`);
        assert.throws(() => reconcile(), /Final export differs from Gadget/);
        assert.deepEqual(await destination(), before);
      }
    });

    it("rolls back earlier deletes when a load attaches a new row to the wrong parent", async () => {
      const before = await destination();
      const badMapping = mapped.replace("shop::bigint", "13::bigint");
      assert.throws(() => reconcile("source_check", badMapping), /Destination differs from Gadget for widget 4/);
      assert.deepEqual(await destination(), before);
    });
  });

  it("loses the new app's change to the final load when its update leaves updated_at alone", async () => {
    apiLoad([record(300, "from Gadget", "2020-01-01T09:00:00.000Z")]);
    await admin.query("update widget set name = 'renamed in the new app' where id = 300");
    apiLoad([record(300, "changed in Gadget", "2020-01-01T10:05:00.000Z")]);
    assert.deepEqual(await names([300]), { 300: "changed in Gadget" });
  });

  it("keeps the new app's change once the trigger moves updated_at, and keeps Gadget's time on loaded rows", async () => {
    await admin.query(sql("data-export.md", "db/migrations/widget_updated_at.sql"));
    try {
      // the same scenario with the trigger: the plain SQL update now moves updated_at, so the older copy is skipped
      apiLoad([record(310, "from Gadget", "2020-01-01T09:00:00.000Z")]);
      await admin.query("update widget set name = 'renamed in the new app' where id = 310");
      apiLoad([record(310, "changed in Gadget", "2020-01-01T10:05:00.000Z")]);
      assert.deepEqual(await names([310]), { 310: "renamed in the new app" });

      // a row the new app never touched takes Gadget's newer copy, and repeating that copy keeps Gadget's time
      apiLoad([record(311, "first", "2020-01-01T09:00:00.000Z")]);
      apiLoad([record(311, "second", "2020-01-01T10:05:00.000Z")]);
      apiLoad([record(311, "second", "2020-01-01T10:05:00.000Z")]);
      const gadgetTime = "select name, updated_at = '2020-01-01T10:05:00Z' as gadget_time from widget where id = 311";
      assert.deepEqual((await admin.query(gadgetTime)).rows[0], { name: "second", gadget_time: true });

      // an update that changes nothing, or sets updated_at itself as Prisma's @updatedAt does, keeps its value
      await admin.query("update widget set name = name where id = 311");
      await admin.query("update widget set name = 'third', updated_at = '2020-01-01T11:00:00Z' where id = 300");
      assert.deepEqual((await admin.query(gadgetTime)).rows[0], { name: "second", gadget_time: true });
      const { rows } = await admin.query("select updated_at = '2020-01-01T11:00:00Z' as kept from widget where id = 300");
      assert.equal(rows[0].kept, true);

      // a trigger that always writes now() stamps the load time on the row instead, so the next load skips Gadget's later change
      await admin.query("create or replace function set_updated_at() returns trigger language plpgsql as $$ begin new.updated_at := now(); return new; end; $$");
      apiLoad([record(311, "third", "2020-01-01T12:00:00.000Z")]);
      const stamped = await admin.query("select name, updated_at > '2020-01-02' as load_time from widget where id = 311");
      assert.deepEqual(stamped.rows[0], { name: "third", load_time: true });
      apiLoad([record(311, "fourth", "2020-01-01T13:00:00.000Z")]);
      assert.deepEqual(await names([311]), { 311: "third" });
    } finally {
      await admin.query("drop trigger if exists widget_set_updated_at on widget; drop function if exists set_updated_at()");
    }
  });
});

describe("frontend.md", { skip }, () => {
  it("returns 6 rows with <> where Gadget's notEquals returned 8, and 8 in Gadget's order with is distinct from", async () => {
    const client = await admin.connect();
    try {
      // a temporary table named widget hides the real one for this connection only
      await client.query("create temporary table widget (id bigint primary key, status text)");
      // inserted out of order, so only the order by puts them in id order
      await client.query("insert into widget values (9, 'active'), (2, null), (7, 'draft'), (4, 'archived'), (1, 'active'), (6, null), (3, 'draft'), (8, 'active'), (5, 'active')");
      const [plain, ported] = (await client.query(sql("frontend.md", "app/sql/unarchived_widgets.sql"))) as unknown as pg.QueryResult[];
      assert.equal(plain.rowCount, 6);
      assert.deepEqual(ported.rows.map((row) => Number(row.id)), [1, 2, 3, 5, 6, 7, 8, 9]);
    } finally {
      await client.query("drop table if exists pg_temp.widget");
      client.release();
    }
  });
});
