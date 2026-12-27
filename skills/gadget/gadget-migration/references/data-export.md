# Exporting data from Gadget

## What is this?

You can't connect to a Gadget app's database, but **Settings** > **Data export** in the editor copies it out: every row of the models and fields you choose, with their ids, and uploaded files, source code, and non-secret environment variables if you want them. Use it for the first export and the final one. If the option is unavailable to your account, use the Internal API fallback for records. The [Internal API script](#export-with-the-internal-api) is the fallback for what Data export doesn't do: only some rows, such as one store's in a staged move; password hashes; and only the records changed since the first export.

Run `scripts/inventory.ts` first. Its model table says which models to export, which to backfill from Shopify, and which to skip.

## Export with Data export

Open **Settings** > **Data export**, pick **production** under **Environment to export**, and choose the models and fields. Keep `id` on every model: relationships point at it. Then pick a destination:

| Destination | When to use it |
|---|---|
| **PostgreSQL database** | Gadget can reach the database over the internet with verified TLS. Records go into a new schema |
| **Download a ZIP** | The database is private or isn't Postgres. Download it within 3 days. The compressed ZIP can be 50 GB at most |
| **S3-compatible storage** | The same contents as the ZIP, in a private bucket, including exports too large for a ZIP |

Uploaded files only go to a ZIP or S3, so export them that way even when records go to Postgres.

### To a PostgreSQL database

Create a role for the export as the database admin. Replace `postgres` with the role that reads and drops the export schemas:

```sql
create role gadget_export login password '<a long random password>';
grant create on database my_app to gadget_export;
grant gadget_export to postgres;
```

Give Data export a connection string such as `postgresql://gadget_export:<password>@db.example.com/my_app?sslmode=require`, with a public hostname and no options other than `sslmode` and `channel_binding`. Gadget verifies the certificate and hostname. For a private CA, paste its PEM under **Custom TLS certificate authority**. Data export refuses `channel_binding=require`, so if the database requires channel binding, or can't accept Gadget's connection without loosening its network rules, use a ZIP or S3.

Click **Test connection**, then **Export to PostgreSQL**. When it finishes, **Recent exports** shows the schema name and one total for the rows copied. This export has no `manifest.json`, so count each table yourself. Each export creates a new schema, and one ending in `_loading` didn't finish. One export runs at a time per app.

### To a ZIP or S3

Choose **PostgreSQL dump (.sql)** for Postgres or **JSON Lines (.ndjson)** for any other database, and under **Customize contents** add uploaded files, source code, or non-secret environment variables. For S3, give the endpoint, a private bucket, the signing region, and credentials that can only upload to that bucket and abort multipart uploads. Add a session token for temporary credentials under **Connection options**.

`manifest.json` lists each model's row count, its field and column names, and the password fields left out. JSON Lines are under `data/<model>/`. Restore the dump into a schema of its own, over a direct connection, not a pooler:

```sh
psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 \
  -c "create schema gadget_export_first" \
  -c "set local search_path to gadget_export_first" \
  -f data.sql
```

From S3, decompress `data.sql.gz` first. Use another schema, such as `gadget_export_final`, for the final export.

### What the export holds

- Tables and columns are named with API identifiers, so quote mixed-case names such as `"createdAt"`. Namespaced models keep their namespace, as in `"billing/invoice"`, and `manifest.json` maps names too long for Postgres to the ones the dump used. `id` is the primary key when you select it. There are no other constraints or indexes.
- Ids, belongsTo fields, and numbers are `numeric` columns, and JSON Lines writes them as strings, to keep their precision. Rich text, files, role assignments, JSON, vectors, and multiple-value enums are `jsonb`.
- A belongsTo field holds the parent's id under the field's name, such as `shop`. Rich text holds `{ markdown }`. Role assignments hold role keys, the `storageKey` of each role in `accessControl/permissions.gadget.ts`, such as `Role-Shopify-App` for `shopify-app-users`, so map them to the names your new code checks. File fields hold `fileName`, `mimeType`, and `byteSize`, plus the file's `path` in the export when it includes uploaded files.
- Password fields, computed fields, and hasMany, hasOne, and hasManyThrough fields are left out. Export the join model of a hasManyThrough like any other model.
- Direct PostgreSQL transfers and SQL dumps remove NUL characters from encrypted strings. Use JSON Lines to retain them and encode them for a destination that cannot store them in text.
- Encrypted strings and Shopify access and refresh tokens are plaintext. Keep the export where only you can read it, encrypt those values again on the new platform, and delete the export files and schemas when you finish.

### It isn't a snapshot

Data export notes each model's highest id when it starts, then reads rows in id order from a read replica. A row created after that is missing, a row changed after its read is stale, and the replica can lag behind. So export twice:

1. **First export,** while Gadget still runs. Note the time a few minutes before it starts, to allow for replica lag, in case you need the Internal API catch-up. Load it, and rehearse the load until it's routine.
2. **Final export,** after writes to Gadget stop and its queue drains ([cutover.md](cutover.md)). Let the replica catch up, export into a new schema, and [check it against an independent read](#reconcile-custom-records-before-committing) before applying it.

## Load the records

Give each imported custom table a nullable, unique source ID before the first load. Only the importer sets it. Records created by the new app leave it null. If a Gadget ID collides with a local primary key, the insert fails and preserves the local row. Stop and resolve the mapping before retrying. For an earlier import, populate this column only from verified import records.

```sql
-- in db/migrations/widget_source_id.sql
alter table widget add column gadget_source_id bigint unique;
```

Skip that migration if you used the Prisma schema in [schema-mapping.md](schema-mapping.md), which already includes the column. Load parents before children. The script below preserves IDs while destination writes are paused. For a staged move, use the [separate ID mapping](schema-mapping.md#move-sequences-after-loading) from the first load.

After a rollback, [link records copied back to Gadget](cutover.md#link-a-record-created-after-the-switch) before loading again. A destination record can now have a different Gadget ID. Keep the source ID unique and allow it to differ from the primary key.

```sql
-- in scripts/load-widgets.sql
-- run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v export_schema=gadget_export_first -f scripts/load-widgets.sql
insert into widget (id, gadget_source_id, shop_id, name, sku, created_at, updated_at)
select id::bigint, id::bigint, shop::bigint, name, sku, "createdAt", "updatedAt"
from :"export_schema".widget
on conflict (gadget_source_id) do update
  set shop_id = excluded.shop_id, name = excluded.name, sku = excluded.sku, updated_at = excluded.updated_at
  -- Skip stale copies. The reconciliation script checks for edits on both sides.
  where widget.shop_id = excluded.shop_id and widget.updated_at < excluded.updated_at;
```

Run the loader by itself only for the first import into an empty target. For every catch-up, [reconcile before writing](#reconcile-custom-records-before-committing). The `where` clause skips stale copies but cannot detect edits on both sides. When records can trade unique keys, use the [deferrable constraint](schema-mapping.md#decisions-the-table-hides) and load the whole swap together.

Gadget set `updatedAt` to `statement_timestamp()` on every update and upsert, and the new app has to do the same. Prisma's `@updatedAt` covers only the writes Prisma makes. For every other writer, set `updated_at` in the update or add a trigger. Either way, give `created_at` and `updated_at` a default of `now()`, because Gadget set both and the schema files list neither.

A trigger that always writes the current time can hide a Gadget edit made between the first export and the first load. Preserve the timestamp supplied by the import. During [rollback](cutover.md#link-a-record-created-after-the-switch), preserve both timestamps read back from Gadget, even when only the creation time differs.

```sql
-- in db/migrations/widget_updated_at.sql
create function set_updated_at() returns trigger language plpgsql as $$
begin
  -- The importer owns the mapping and creation time. Ignore the generated SKU.
  if new.updated_at is not distinct from old.updated_at
     and (to_jsonb(new) - 'gadget_source_id' - 'created_at' - 'sku_fold')
         is distinct from (to_jsonb(old) - 'gadget_source_id' - 'created_at' - 'sku_fold') then
    new.updated_at := statement_timestamp();
  end if;
  return new;
end;
$$;

create trigger widget_set_updated_at before update on widget
for each row execute function set_updated_at();
```

**Skip rows the new app deleted.** The `where` clause can't protect a row that no longer exists: a record the new app deleted before the final load has no row for `on conflict` to find, so the load inserts it again. If the new app deletes rows of this model before then, save each deleted row’s non-null `gadget_source_id` in a table such as `deleted_widget`, from the code that deletes or with an `after delete` trigger, and add `where id::bigint not in (select id from deleted_widget)` after `from :"export_schema".widget`.

### Reconcile custom records before committing

A line can move to another sheet without changing the line count or the total. A foreign key check still passes if both sheets exist. Comparing the destination to the file you just loaded misses a wrong sheet in that file.

1. Keep the **imported baseline**. For a first load into an empty table, keep the first export. If you skipped records or loaded several batches, save the version actually imported for each ID, including its store, parent IDs, fields and timestamps. Keep these values separate from later destination edits. After a rollback, use the [verified rollback snapshot](cutover.md#link-a-record-created-after-the-switch) as the new baseline.
2. Stop Gadget writes, drain jobs and wait for the replica to catch up. Take a complete final export for the same environment, model and stores. **Read Gadget again independently** into a separate schema, for example with the [Internal API](#export-with-the-internal-api) without a time filter. Confirm both reads completed and covered the intended stores, including any with zero survivors. Keep the three schemas read-only. A copy of the final file or the ZIP's row totals cannot serve as the independent read.
3. Build a **source manifest** from that second read. Include each record's source ID, store, every parent source ID and a checksum of its normalized fields. Match the export and destination against it in both directions. Preserve nulls, zeroes, decimal precision and timestamp precision. Normalize values that the two export paths represent differently before comparing them.
4. Compare each surviving ID with its imported baseline and the verified source **before** writing. A destination rename at 10:05 can disappear when Gadget updates only the SKU at 10:10. A timestamp check accepts the later row, and a comparison after the load misses the loss. Allow an unchanged destination, a new ID absent on both the first import and the destination, or an exact retry. Stop on any other change, including a missing imported row. Resolve the conflict and record the agreed values before retrying.
5. Review the IDs missing from the final export. Delete only imported rows that still match their baseline. If the destination changed a row Gadget deleted, stop and resolve the conflict. Keep a record of authorized local edits and deletions and apply those exceptions to the expected destination only after checking the source. Never regenerate the baseline from the edited destination.

This example checks a complete final export and loads it in one transaction. It stops on any unresolved difference, even if Gadget wrote last. The widget's only parent is its Shopify store, whose ID stays the same. For a remapped parent such as a count sheet, include `sheet` in the source checksum and look up its original ID in the destination with a left join on **both** store and destination sheet ID. Include that source ID in the destination checksum. Reject missing mappings. Add every field you migrate to both projections.

```sql
-- in scripts/reconcile-widgets.sql
-- Run with the psql command below, including shop_counts. Keep load-widgets.sql beside this file.
set transaction isolation level repeatable read;
set local time zone 'UTC';
lock table widget in share row exclusive mode;
select :'manifest_schema' in (:'first_schema', :'export_schema')
    or :'first_schema' = :'export_schema' as reused_schema \gset
\if :reused_schema
  do $$ begin raise exception 'Use three separate exports'; end $$;
\endif

-- Compare source IDs, including each parent ID, before touching the destination.
create temp table widget_manifest on commit drop as
select batch, id::bigint as source_id, shop::bigint as shop_id,
       sha256(convert_to(jsonb_build_array(name, sku,
         "createdAt", "updatedAt")::text, 'UTF8')) as checksum
from (
  select 'first' as batch, id, shop, name, sku, "createdAt", "updatedAt" from :"first_schema".widget
  union all
  select 'final', id, shop, name, sku, "createdAt", "updatedAt" from :"export_schema".widget
  union all
  select 'source', id, shop, name, sku, "createdAt", "updatedAt" from :"manifest_schema".widget
) as exports;
alter table widget_manifest add primary key (batch, source_id), alter column shop_id set not null;

-- Confirm the intended stores and independently counted survivors, including zero.
create temp table widget_scope (shop_id bigint primary key, expected bigint not null check (expected >= 0)) on commit drop;
insert into widget_scope select key::bigint, value::bigint from jsonb_each_text(:'shop_counts'::jsonb);

create temp view widget_target as
select gadget_source_id as source_id, shop_id,
       sha256(convert_to(jsonb_build_array(name, sku,
         created_at, updated_at)::text, 'UTF8')) as checksum
from widget where gadget_source_id is not null;

do $$
declare conflict_id bigint;
begin
  if not exists (select from widget_scope) or exists (
    select from widget_manifest where shop_id not in (select shop_id from widget_scope)
  ) then raise exception 'Check the store scope of all three exports'; end if;
  if exists (
    select from widget_scope c left join widget_manifest s on s.shop_id = c.shop_id and s.batch = 'source'
    group by c.shop_id, c.expected having count(s.source_id) <> c.expected
  ) then raise exception 'Source read differs from confirmed store counts'; end if;

  select source_id into conflict_id
  from (select * from widget_manifest where batch = 'source') s
  full join (select * from widget_manifest where batch = 'final') f using (source_id)
  where (s.source_id, s.shop_id, s.checksum) is distinct from (f.source_id, f.shop_id, f.checksum)
  limit 1;
  if found then raise exception 'Final export differs from Gadget for widget %', conflict_id; end if;

  -- A survivor may still match the import or already match Gadget on a retry.
  -- Include the ID so a missing destination row differs from a known baseline.
  select s.source_id into conflict_id
  from widget_manifest s
  left join widget_manifest b on b.batch = 'first' and b.source_id = s.source_id
  left join widget_target t on t.source_id = s.source_id
  where s.batch = 'source'
    and (t.source_id, t.shop_id, t.checksum) is distinct from (b.source_id, b.shop_id, b.checksum)
    and (t.source_id, t.shop_id, t.checksum) is distinct from (s.source_id, s.shop_id, s.checksum)
  limit 1;
  if found then raise exception 'Destination changed before update for widget %', conflict_id; end if;
end $$;

-- Only rows that still match their imported version are safe to delete.
create temp table widget_deletes on commit drop as
select b.source_id, b.shop_id, b.checksum
from widget_manifest b
where b.batch = 'first' and not exists (
  select from widget_manifest s where s.batch = 'source' and s.source_id = b.source_id
);

do $$
declare conflict_id bigint;
begin
  select source_id into conflict_id from widget_deletes b join widget_target t using (source_id)
  where (t.shop_id, t.checksum) is distinct from (b.shop_id, b.checksum) limit 1;
  if found then raise exception 'Destination changed before delete for widget %', conflict_id; end if;
end $$;

delete from widget w using widget_deletes d
where w.gadget_source_id = d.source_id and w.shop_id = d.shop_id;

\ir load-widgets.sql

-- Read the actual destination again, including all previously imported IDs in scope.
do $$
declare conflict_id bigint;
begin
  select source_id into conflict_id
  from (select * from widget_manifest where batch = 'source') s
  full join (select * from widget_target
             where shop_id in (select shop_id from widget_scope)
                or source_id in (select source_id from widget_manifest)) t
    using (source_id)
  where (s.source_id, s.shop_id, s.checksum) is distinct from (t.source_id, t.shop_id, t.checksum)
  limit 1;
  if found then raise exception 'Destination differs from Gadget for widget %', conflict_id; end if;
end $$;
drop view pg_temp.widget_target;
```

Save `load-widgets.sql` and `reconcile-widgets.sql` together. Pause destination writers and run the reconciliation script for the final load. A disagreement rolls back the transaction.

Use `shop_counts` to supply the intended store IDs and their independently confirmed final row counts. Replace the example with your own counts. Include a zero only after confirming the store really has no surviving rows. Never infer an empty store from a missing page. For large batches, load the same counts from a file into `widget_scope`.

```sh
psql "$DATABASE_URL" -X -1 -v ON_ERROR_STOP=1 \
  -v first_schema=gadget_export_first -v export_schema=gadget_export_final \
  -v manifest_schema=gadget_source_check -v shop_counts='{"42":250,"73":0}' \
  -f scripts/reconcile-widgets.sql
```

The example requires a full export. A changes-only export cannot prove a deletion. For a partial catch-up, check each changed row against the independent read and run the same baseline comparison before the upsert. Apply the changes and compare the complete result against the manifest before committing. Use the complete manifest to identify deletions. If you cannot confirm its scope or completeness, leave those rows in place. For related tables, run all checks in one transaction, delete children first and load parents first. Reconcile Shopify-owned records from Shopify.

## Export with the Internal API

The Internal API reads every stored field, including password hashes, and ignores your roles' permissions and filters. It only accepts system admin callers: create an API key in the **production** environment's **Settings** > **API keys** and turn **Access control** off. Delete the key when you're done. Its requests count against the environment's request and database rate limits, so run large exports outside busy hours.

The script writes one model to newline-delimited JSON, 250 records per request, so a 2.4 million record model takes 9,600 requests. It waits and retries when a request fails, and a run that stops partway continues from the last page it finished when you start it again. For filtered rows, change `filter`:

```typescript
// in scripts/export-model.ts
import { Client } from "@gadget-client/my-app";
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";

// usage: node scripts/export-model.ts widget
//        node scripts/export-model.ts billing/invoice 2026-11-01T00:00:00Z
const [model, since] = process.argv.slice(2);
const api = new Client({ environment: "Production", authenticationMode: { apiKey: process.env.GADGET_EXPORT_API_KEY! } });

// a namespaced model such as billing/invoice lives at api.internal.billing.invoice
const manager = model.split("/").reduce((node: any, part) => node?.[part], api.internal);
if (!manager?.findMany) throw new Error(`no model named ${model}`);

const name = model.replaceAll("/", ".") + (since ? ".changes" : "");
const output = `${name}.ndjson`;
const checkpoint = `${name}.cursor`;
// with a second argument, export only records changed at or after that time
const filter = since ? { updatedAt: { greaterThanOrEqual: since } } : undefined;

async function fetchPage(after: string | undefined) {
  for (let attempt = 1; ; attempt++) {
    try {
      // without a select, the Internal API returns every stored field
      return await manager.findMany({ first: 250, after, filter });
    } catch (error) {
      // the client doesn't retry rate limit errors or dropped connections, so wait and try again
      if (attempt === 8) throw error;
      const seconds = Math.min(60, 2 ** attempt);
      console.error(`request failed (${(error as Error).message}), trying again in ${seconds}s`);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }
}

// Discard any unfinished page before fetching it again.
let cursor: string | undefined;
if (existsSync(checkpoint)) {
  const saved = JSON.parse(readFileSync(checkpoint, "utf8"));
  if (
    typeof saved?.cursor !== "string" ||
    !saved.cursor ||
    !Number.isSafeInteger(saved.bytes) ||
    saved.bytes <= 0 ||
    saved.filter !== JSON.stringify(filter) ||
    !existsSync(output) ||
    statSync(output).size < saved.bytes
  ) {
    throw new Error("Checkpoint does not match the query or partial output. Restart in a clean directory.");
  }
  truncateSync(output, saved.bytes);
  cursor = saved.cursor;
} else if (existsSync(output)) {
  throw new Error("Existing output without a checkpoint. Start in a clean directory.");
}
let exported = 0;
appendFileSync(output, ""); // also create an empty file for zero rows

for (;;) {
  const page = await fetchPage(cursor);
  if (page.length) appendFileSync(output, page.map((record: unknown) => JSON.stringify(record)).join("\n") + "\n");
  exported += page.length;
  if (!page.hasNextPage) break;
  cursor = page.endCursor;
  if (!cursor) throw new Error("Missing cursor for the next page");
  writeFileSync(checkpoint, JSON.stringify({ cursor, bytes: statSync(output).size, filter: JSON.stringify(filter) }));
}

rmSync(checkpoint, { force: true });
console.log(`exported ${exported} records this run from ${model}`);
```

For a catch-up, pass the time you noted before the first Data export started. The file holds only records changed since, so it can't tell you what Gadget deleted. Use a clean directory for each new export or catch-up. To resume, keep the partial file and its checkpoint together. If either is missing or damaged, or the checkpoint came from an older script, restart in a clean directory.

Resuming discards bytes after the saved checkpoint, including any partial record, then fetches that page again. Stage the file into a table shaped like Data export's, keeping the newest copy of each id, and pass `export_schema=gadget_api_export` to the load script above. CSV mode with quote and delimiter characters that never appear in the file keeps the backslashes inside JSON strings:

```sql
-- in scripts/stage-widgets.sql
-- run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/stage-widgets.sql, next to widget.ndjson
create schema if not exists gadget_api_export;
drop table if exists gadget_api_export.widget_import, gadget_api_export.widget;
create table gadget_api_export.widget_import (record jsonb);

\copy gadget_api_export.widget_import (record) from 'widget.ndjson' with (format csv, quote e'\x01', delimiter e'\x02')

create table gadget_api_export.widget as
select distinct on ((record->>'id')::bigint)
  (record->>'id')::numeric as id,
  (record->>'shop')::numeric as shop,
  record->>'name' as name,
  record->>'sku' as sku,
  (record->>'createdAt')::timestamptz as "createdAt",
  (record->>'updatedAt')::timestamptz as "updatedAt"
from gadget_api_export.widget_import
-- keeps the newest copy of a record that appears twice
order by (record->>'id')::bigint, (record->>'updatedAt')::timestamptz desc;
```

For a catch-up, point `\copy` at `widget.changes.ndjson`.

The Internal API returns some values differently from Data export: numbers as JSON numbers, which lose precision past about 15 significant digits; role assignments as role names, such as `["shopify-app-users"]`; passwords as `{ "hash": "$2b$10$..." }` ([users-and-auth.md](users-and-auth.md)); and files with a `url` that expires 3 hours after the read for private files, so download each file as soon as you read its record.

## Uploaded files

Select **Uploaded files attached to records** in a ZIP or S3 export, and keep `id` selected before clearing **Database records** so each path includes the record's id, as in `uploads/widget/123/manual`. Each file field's `path` names its file, and `uploads.ndjson`, where the export has one, lists them all. Copy the objects to your storage and save each key, file name, MIME type, and size on its record. Public file URLs you stored elsewhere, such as in Shopify metafields or emails, should point at the new storage before you delete the Gadget app. Gadget doesn't guarantee they keep working after that. [files-and-storage.md](files-and-storage.md) covers uploads and downloads after the move.

## Values that need care

- **Ids:** keep them. Records in Shopify models use Shopify's ids, except `shopifySync` and `shopifyGdprRequest`, which use Gadget's.
- **Numbers:** Gadget stored a `decimal`, so load them into `numeric`.
- **DateTime without a time:** load into `date`.
- **Multiple-value enums and role assignments:** an empty one is `[]`, not `null`.
- **`state` on `shopifyShop`:** nested, such as `{ "created": "installed" }`. Store `installed` or `uninstalled` ([schema-mapping.md](schema-mapping.md)).
- **`shopifyShop` tokens:** exported tokens go stale. Read them fresh at the handoff ([shopify-tokens.md](shopify-tokens.md)).

**Stored records can break your validations.** Gadget runs validations when an action saves a record. Records written through the Internal API, or saved before you added a validation, were never checked. Count the nulls and empty strings in a column before you add `not null` to it ([schema-mapping.md](schema-mapping.md)).

## Shopify models

Export every field of orders and related models unless you've verified that each installation has `read_all_orders` with `read_orders` or `write_orders`. A scope in a TOML file only describes what the app requests. Check [granted scopes](https://shopify.dev/docs/api/usage/access-scopes#checking-granted-access-scopes) with `currentAppInstallation.accessScopes`. Without historical access, Shopify returns only the last 60 days of orders. Include shipping lines and duties, payment terms and schedules, exchange line items, requested order edits and their line items. Load older records from Gadget and keep them out of the recent-order delete sweep.

For data you can [backfill from Shopify](shopify-sync.md), export only `id` and the fields your app added, such as a `reviewed` flag on `shopifyOrder`. Join them back on the Shopify ID after the backfill. Read metafields with the resource if you rely on the backfill to restore them. The inventory script lists both kinds.

Three models are not Shopify's data, so Shopify can't give them back:

- **`shopifySync`** is Gadget's history of sync runs. Export it only if you want the history.
- **`shopifyGdprRequest`** is Gadget's record of each compliance webhook. Export it if you keep these as an audit trail.
- **`session`** holds browser sessions. Don't export it. Your new sign-in sessions, or Shopify session tokens, replace it.

## Common pitfalls

- **Exporting from development.** Development environments usually hold test data. Use production.
- **Leaving `id` out of a model's fields.** Every BelongsTo that points at the record breaks.
- **Loading the `_loading` schema.** That export didn't finish.
- **Changing models during an export.** A schema change fails it, so export again without changing models or fields. For a read timeout, export fewer models at a time. A failed PostgreSQL export is usually the hostname, credentials, CA, or permission to create schemas on the writable primary.
- **Loading with plain inserts.** The final load can include records you already imported. Upsert on `gadget_source_id`.
- **Treating the first export as final.** Records changed during it are stale or missing. Export again after writes stop.
- **Deleting against a partial ID list.** An incomplete export makes live records look deleted. Verify the final export independently and check destination rows against their imported versions before deleting anything.
- **Forgetting the sequence.** After the final load with preserved IDs, advance the sequence before allowing writes ([schema-mapping.md](schema-mapping.md)).

## Related references

- [schema-mapping.md](schema-mapping.md): the tables you load into
- [shopify-sync.md](shopify-sync.md): the backfill that replaces exporting Shopify models
- [files-and-storage.md](files-and-storage.md): file uploads and downloads after the move
- [users-and-auth.md](users-and-auth.md): password hashes from the Internal API
- [cutover.md](cutover.md): when the final export runs
