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
- Encrypted strings and Shopify access and refresh tokens are plaintext. Keep the export where only you can read it, encrypt those values again on the new platform, and delete the export files and schemas when you finish.

### It isn't a snapshot

Data export notes each model's highest id when it starts, then reads rows in id order from a read replica. A row created after that is missing, a row changed after its read is stale, and the replica can lag behind. So export twice:

1. **First export,** while Gadget still runs. Note the time a few minutes before it starts, to allow for replica lag, in case you need the Internal API catch-up. Load it, and rehearse the load until it's routine.
2. **Final export,** after writes to Gadget stop and its queue drains ([cutover.md](cutover.md)). Let the replica catch up, export into a new schema, load it with the same script, and compare the ids in each table with the export's.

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
  -- keeps a row the new app changed after the export
  where widget.updated_at < excluded.updated_at;
```

The `where` clause keeps the final load from putting Gadget's older copy over a row the new app changed, but only if the new app moved `updated_at` when it changed the row. If the new app updates record 42 at 11:10 with plain SQL that leaves `updated_at` at 09:00, the 11:20 final load writes Gadget's 10:05 copy over the change. Gadget set `updatedAt` to `statement_timestamp()` on every update and upsert, and the new app has to do the same. Prisma's `@updatedAt` covers only the writes Prisma makes. For every other writer, set `updated_at` in the update or add a trigger. Either way, give `created_at` and `updated_at` a default of `now()`, because Gadget set both and the schema files list neither.

A trigger that always writes the current time can hide a Gadget edit made between the first export and the first load. Preserve the timestamp supplied by the import. Linking an ID during rollback must also leave the timestamp alone, or the next import can skip a newer edit from Gadget.

```sql
-- in db/migrations/widget_updated_at.sql
create function set_updated_at() returns trigger language plpgsql as $$
begin
  -- Ignore changes to the mapping alone. The load sets updated_at itself.
  if new.updated_at is not distinct from old.updated_at
     and (to_jsonb(new) - 'gadget_source_id') is distinct from (to_jsonb(old) - 'gadget_source_id') then
    new.updated_at := statement_timestamp();
  end if;
  return new;
end;
$$;

create trigger widget_set_updated_at before update on widget
for each row execute function set_updated_at();
```

**Skip rows the new app deleted.** The `where` clause can't protect a row that no longer exists: a record the new app deleted before the final load has no row for `on conflict` to find, so the load inserts it again. If the new app deletes rows of this model before then, save each deleted row’s non-null `gadget_source_id` in a table such as `deleted_widget`, from the code that deletes or with an `after delete` trigger, and add `where id::bigint not in (select id from deleted_widget)` after `from :"export_schema".widget`.

**Remove the records Gadget deleted.** Keep the IDs you imported from Gadget. For a first load into an empty table, use the first export as that list. If you skipped rows, loaded more batches or started with a populated table, record the IDs you actually imported in a separate staging table and use that instead.

Only compare those IDs with a completed final export containing every surviving ID for the same model and stores. A changes-only catch-up cannot supply this list. Preview the candidates with a `select` using the same conditions before deleting them. Pass both schema names to `psql`.

```sql
-- in scripts/delete-widgets.sql
-- psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -v first_schema=gadget_export_first -v export_schema=gadget_export_final -f scripts/delete-widgets.sql
delete from widget
using :"first_schema".widget as imported
where widget.gadget_source_id = imported.id::bigint
  and not exists (select 1 from :"export_schema".widget as final where final.id::bigint = widget.gadget_source_id);
```

## Export with the Internal API

The Internal API reads every stored field, including password hashes, and ignores your roles' permissions and filters. It only accepts system admin callers: create an API key in the **production** environment's **Settings** > **API keys** and turn **Access control** off. Delete the key when you're done. Its requests count against the environment's request and database rate limits, so run large exports outside busy hours.

The script writes one model to newline-delimited JSON, 250 records per request, so a 2.4 million record model takes 9,600 requests. It waits and retries when a request fails, and a run that stops partway continues from the last page it finished when you start it again. For filtered rows, change `filter`:

```typescript
// in scripts/export-model.ts
import { Client } from "@gadget-client/my-app";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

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

let cursor = existsSync(checkpoint) ? readFileSync(checkpoint, "utf8").trim() || undefined : undefined;
let exported = 0;
appendFileSync(output, ""); // create an empty file for zero rows and preserve a partial export on resume

for (;;) {
  const page = await fetchPage(cursor);
  if (page.length) appendFileSync(output, page.map((record: unknown) => JSON.stringify(record)).join("\n") + "\n");
  exported += page.length;
  if (!page.hasNextPage) break;
  cursor = page.endCursor;
  writeFileSync(checkpoint, cursor!); // written after the page, so a restart never skips records
}

// a finished run deletes its checkpoint, so the next run, such as a second catch-up, starts from the first page
rmSync(checkpoint, { force: true });
console.log(`exported ${exported} records from ${model}`);
```

For a catch-up, pass the time you noted before the first Data export started. The file holds only records changed since, so it can't tell you what Gadget deleted. Each run appends to its file. Use a clean output path for each new export or catch-up. Keep the file and its cursor together only when resuming the same run.

A run that dies between writing a page and saving the cursor writes that page again on restart. Stage the file into a table shaped like Data export's, keeping the newest copy of each id, and pass `export_schema=gadget_api_export` to the load script above. CSV mode with quote and delimiter characters that never appear in the file keeps the backslashes inside JSON strings:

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

Select **Uploaded files attached to records** in a ZIP or S3 export, and keep `id` so each path includes the record's id, as in `uploads/widget/123/manual`. Each file field's `path` names its file, and `uploads.ndjson`, where the export has one, lists them all. Copy the objects to your storage and save each key, file name, MIME type, and size on its record. Public file URLs you stored elsewhere, such as in Shopify metafields or emails, should point at the new storage before you delete the Gadget app. Gadget doesn't guarantee they keep working after that. [files-and-storage.md](files-and-storage.md) covers uploads and downloads after the move.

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
- **Loading with plain inserts.** The final load and a restarted Internal API export both repeat rows. Upsert on `gadget_source_id`.
- **Treating the first export as final.** Records changed during it are stale or missing. Export again after writes stop.
- **Deleting against a partial id list.** A changes-only catch-up, or an export that stopped partway, lists live records as missing, and the delete removes them.
- **Forgetting the sequence.** After the final load with preserved IDs, advance the sequence before allowing writes ([schema-mapping.md](schema-mapping.md)).

## Related references

- [schema-mapping.md](schema-mapping.md): the tables you load into
- [shopify-sync.md](shopify-sync.md): the backfill that replaces exporting Shopify models
- [files-and-storage.md](files-and-storage.md): file uploads and downloads after the move
- [users-and-auth.md](users-and-auth.md): password hashes from the Internal API
- [cutover.md](cutover.md): when the final export runs
