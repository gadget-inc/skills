# Replacing live queries

## What is this?

A Gadget read with `live: true` keeps a WebSocket open and re-renders when the records on screen change:

```tsx
const [{ data }] = useFindMany(api.widget, { live: true, first: 50, sort: { createdAt: "Descending" } });
```

After the move, the same component shows the page as it was when it loaded, and nothing tells the user it is out of date. The inventory script counts `live: true` in the frontend. Also search for `live: true` in scripts and outside callers, where the client returns an async iterator instead of a hook result.

## What Gadget's live queries did

| Behavior | What it means for the replacement |
|---|---|
| Re-ran the query when a record on the current page changed, was added, or was removed | You need a signal that a table changed, then a refetch |
| Pushed at most one update every 500 ms, and merged changes in between | Clients saw the latest state, not every intermediate one. A debounced refetch is equivalent |
| Watched related records selected through `select` | The signal has to cover every table the page reads |
| Applied the caller's permissions and filters | The refetch must go through the same store-scoped query as the first load |
| Did not refresh when only a computed field changed | No behavior to keep |
| Capped at 250 records per page | Same as any other read |

## Pick the smallest thing that works

| Option | Use when | Cost |
|---|---|---|
| Polling | An admin page where a few seconds of delay is fine | One query per open tab per interval |
| Postgres `listen`/`notify` with server-sent events | You run a long-lived Node server and want updates within a second | One trigger per table, one dedicated database connection per server |
| Supabase Realtime, Convex, or a hosted pub/sub service | You are already on that platform, or you run on serverless functions that can't hold connections open | Their SDK and their permission model |

Most `live: true` call sites in admin apps are progress indicators and dashboards. Polling replaces those in three lines, so start there and move a page to push only when polling is too slow or too expensive.

## ✅ Polling

```tsx
// in app/routes/app.widgets.tsx
import { useEffect } from "react";
import { useRevalidator } from "react-router";

export function useLiveLoaderData(intervalMs = 5000) {
  const revalidator = useRevalidator();
  useEffect(() => {
    const tick = () => {
      // skip hidden tabs, and skip a tick while the last one is still loading
      if (document.visibilityState === "visible" && revalidator.state === "idle") revalidator.revalidate();
    };
    const timer = setInterval(tick, intervalMs);
    return () => clearInterval(timer);
  }, [revalidator, intervalMs]);
}
```

`revalidate` re-runs the route's loader, so the data goes through the same authenticated, store-scoped query as the first load. Without the visibility check, 200 merchants with a forgotten tab each cost 40 queries a second at a 5 second interval.

## ✅ Push with `listen`/`notify`

A trigger tells the database to announce each change. It sends ids only, never row data, so the browser still fetches through your permission checks:

```sql
-- in db/migrations/notify_changes.sql
create function notify_record_change() returns trigger language plpgsql as $$
declare
  changed record;
begin
  if tg_op = 'DELETE' then changed := old; else changed := new; end if;
  perform pg_notify(
    'record_changes',
    json_build_object('table', tg_table_name, 'op', lower(tg_op), 'id', changed.id, 'shop_id', changed.shop_id)::text
  );
  return null;
end;
$$;

create trigger widget_notify_change
  after insert or update or delete on widget
  for each row execute function notify_record_change();
```

Postgres delivers a notification when the transaction commits and drops it when the transaction rolls back, so a listener never hears about a write that did not happen.

One server process holds one listening connection and fans changes out to the browsers connected to it:

```typescript
// in app/services/changes.server.ts
import { EventEmitter } from "node:events";
import pg from "pg";

export type RecordChange = { table: string; op: "insert" | "update" | "delete"; id: number; shop_id: number };

// Emits `shop:<id>` for each change, and `reconnected` after a gap in which changes were missed.
// 0 turns off the warning at 10 listeners: every open tab adds one
export const changes = new EventEmitter().setMaxListeners(0);

// Call once at server start. Use a direct connection, not a transaction-mode pooler:
// a pooler hands the connection to another client and the LISTEN goes with it.
export async function listenForChanges(connectionString: string): Promise<{ end: () => Promise<void> }> {
  let current: pg.Client | undefined;
  let ended = false;

  async function connect() {
    const client = new pg.Client({ connectionString, keepAlive: true });
    // without a listener for `error`, a dropped connection crashes the whole server
    client.on("error", (error) => console.error("change listener:", error.message));
    client.on("end", () => {
      if (client === current && !ended) void reconnect();
    });
    client.on("notification", (message) => {
      if (message.channel !== "record_changes" || !message.payload) return;
      const change = JSON.parse(message.payload) as RecordChange;
      changes.emit(`shop:${change.shop_id}`, change);
    });
    await client.connect();
    await client.query("listen record_changes");
    current = client;
  }

  async function reconnect() {
    for (let wait = 500; !ended; wait = Math.min(wait * 2, 30_000)) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        await connect();
        changes.emit("reconnected");
        return;
      } catch (error) {
        console.error("change listener: reconnect failed:", (error as Error).message);
      }
    }
  }

  await connect();
  return {
    end: async () => {
      ended = true;
      await current?.end();
    },
  };
}
```

A database restart, a failover, or a pooler timeout drops this connection sooner or later. Postgres doesn't keep notifications for a listener that is away, so `reconnected` tells every open page to load again.

A route streams the current store's changes as server-sent events:

```typescript
// in app/routes/app.changes.tsx
import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { changes, type RecordChange } from "../services/changes.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await prisma.shopifyShop.findUniqueOrThrow({ where: { myshopifyDomain: session.shop } });
  const channel = `shop:${shop.id}`; // the store comes from the session, never from the query string

  const encoder = new TextEncoder();
  let stop = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (request.signal.aborted) return controller.close(); // the browser left during the checks above
      const write = (text: string) => controller.enqueue(encoder.encode(text));
      const send = (change: RecordChange) => write(`data: ${JSON.stringify({ table: change.table })}\n\n`);
      const reload = () => write(`data: ${JSON.stringify({ table: "*" })}\n\n`);
      const keepAlive = setInterval(() => write(": ping\n\n"), 25_000);
      changes.on(channel, send);
      changes.on("reconnected", reload);
      stop = () => {
        clearInterval(keepAlive);
        changes.off(channel, send);
        changes.off("reconnected", reload);
      };
      request.signal.addEventListener("abort", () => stop());
      reload(); // covers changes made before this stream opened
    },
    // The browser can leave before or after the server starts reading, so both this and the abort stop the writes.
    // A write after that throws
    cancel: () => stop(),
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
};
```

In the browser, read the stream with `fetch`, and reload the page's data when a message names a table the page shows:

```typescript
// in app/hooks/useChangeStream.ts
import { useEffect } from "react";
import { useRevalidator } from "react-router";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// useChangeStream(["widget"]) reloads the route's data when a widget in this store changes
export function useChangeStream(tables: string[]) {
  const { revalidate } = useRevalidator();
  const watched = tables.join(",");

  useEffect(() => {
    const abort = new AbortController();
    let wait = 1000;
    let changed = false;
    let loading = false;

    // one reload at a time, at most every 500 ms. Changes that arrive meanwhile share the next one
    async function reload() {
      changed = true;
      if (loading) return;
      loading = true;
      while (changed && !abort.signal.aborted) {
        changed = false;
        await revalidate();
        await sleep(500);
      }
      loading = false;
    }

    async function read() {
      const response = await fetch("/app/changes", { signal: abort.signal });
      if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
        throw new Error(`the change stream answered ${response.status}`);
      }
      wait = 1000;
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        const messages = (buffer + value).split("\n\n");
        buffer = messages.pop()!; // the start of a message whose end hasn't arrived
        for (const message of messages) {
          if (!message.startsWith("data: ")) continue; // a ping
          const { table } = JSON.parse(message.slice("data: ".length));
          if (table === "*" || watched.split(",").includes(table)) void reload();
        }
      }
    }

    async function run() {
      while (!abort.signal.aborted) {
        // a deploy, a lost network, and an expired session all end up here
        await read().catch(() => {});
        await sleep(wait);
        wait = Math.min(wait * 2, 30_000);
      }
    }
    void run();
    return () => abort.abort();
  }, [revalidate, watched]);
}
```

Don't use `EventSource` in the embedded admin. App Bridge adds the session token to `fetch` calls only, and `EventSource` can't send an `Authorization` header, so `authenticate.admin` answers it with a redirect or an HTML page and the stream never opens. A web app that signs users in with a cookie can use `EventSource`.

The stream sends `*` first, so each page loads its data once more when it connects and after every reconnect. That covers changes made while it was away.

### ❌ Sending row data in the notification

```sql
perform pg_notify('record_changes', row_to_json(new)::text); -- every listener sees every store's rows
```

A notification goes to every listener on the channel, and its payload is limited to 8,000 bytes, so one large row raises an error inside the trigger and fails the write that fired it. Send ids and fetch.

## Common pitfalls

- **Listening through a transaction-mode pooler.** Notifications never arrive. Supabase's pooler on port 6543, PgBouncer in transaction mode, and Neon's pooled connection string all behave this way. Use the direct connection for the listener only.
- **No `error` listener on the listening connection.** The first database restart crashes the server.
- **More than one server instance.** Each instance needs its own listening connection. The trigger reaches all of them, so nothing else changes.
- **Serverless hosts.** A function that lives for one request can't hold a `listen` connection or an event stream. Use polling or a hosted realtime service there.
- **Bulk writes.** A backfill that touches 2 million rows fires 2 million notifications. Disable the trigger for the backfill, or use a statement-level trigger for that table.
- **Trusting a store id from the client.** Take the channel from the session, the same as every other query.

## Related references

- [frontend.md](frontend.md): the hooks that carried `live: true`
- [shop-tenancy.md](shop-tenancy.md): the scoping the refetch goes through
