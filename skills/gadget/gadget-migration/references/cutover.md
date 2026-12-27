# Cutting over

## What is this?

The cutover is the hour where Shopify stops talking to Gadget and starts talking to the new app. Most failures come from doing the right steps in the wrong order: tokens moved while Gadget still receives requests, a backfill from a host Shopify rejects, or a Gadget deploy that quietly points everything back. Build and test the new app against a development store first, then follow this order for production.

## Before the day

Each of these has broken a cutover that got the order right:

- **Use the same Shopify app.** The new app runs with the `client_id` and client secret of the app merchants already installed. Run `shopify app config link` in the new project and pick that app. A new Shopify app has no installs, and every merchant would have to install again.
- **Copy the whole `extensions` folder into the new project** before its first `shopify app deploy`, each extension with its `shopify.extension.toml`. That includes the ones that never call Gadget: Shopify Functions, theme app extensions with no fetch, and web pixels. A deploy releases only the extensions in the project it runs from, and the new version replaces the old one on every store, so a discount Function left behind stops applying at checkout. The CLI lists the extensions it will remove and asks before it releases, so read that list. Never pass `--allow-deletes` on this deploy: it removes them without asking. The inventory lists every extension with its type. Storefront apps also need [declared network access](#declare-network-access), or Shopify rejects the deploy.
- **Rehearse on a development store with a separate Shopify app.** Install the new code there, send it real webhooks, and run the token script from [shopify-tokens.md](shopify-tokens.md) against it once.
- If `ggt shopify connect` reports a missing Shopify identity, reconnect the developer account in Gadget's Shopify connection settings for the rehearsal environment. Signing in to Shopify CLI alone can leave Gadget without an identity. Verify the client ID and store before installing.
- **Set production environment variables on the new host**, including the values Gadget supplied (`GADGET_APP_URL` and the rest in [frontend.md](frontend.md)). `ggt var get` can't read secret values, so collect those from the services that issued them. `ggt var list --app my-app --env production` prints the name of every variable, secrets included, so compare its output with the names set on the new host. A variable that is missing rarely fails loudly: a Slack notification whose webhook URL isn't set just stops arriving.
- **Use Gadget's Shopify API version.** Set the template's `apiVersion` in `app/shopify.server.ts`, and `api_version` under `[webhooks]` in `shopify.app.toml`, to the version the inventory reports. Shopify renames and removes fields between versions, so a version change during the move breaks queries and webhook handlers that were never touched. Upgrade afterwards, as its own change.
- **Run database migrations and time a full export and load,** which step 9 repeats. Note when the first export started, in case you catch up with the Internal API script in [data-export.md](data-export.md).
- **List everything outside Shopify that calls the Gadget app.** Webhooks from other services (payment, email, shipping, ERP) point at `https://my-app.gadget.app/...` routes and are signed with secrets you need on the new host. OAuth clients for other services list Gadget redirect URLs. Scripts, storefront themes, and other apps may call the Gadget API with an API key. Each one needs its URL changed at the switch, and Shopify's deploy changes none of them.
- **Verify the email sending domain** with the new provider. Gadget's built-in email sends from `noreply@my-app.gadget.app` unless your code set a `from` on your own domain, and that address stops working for you.
- **Check that the new code no longer needs Gadget.** Search it for `gadget-server`, `@gadgetinc/`, `@gadget-client/`, `.gadget.app`, and `process.env.GADGET_`. Only the export and token scripts should match. A leftover client call keeps working until the Gadget app is deleted, then fails.
- **Lower the DNS TTL** a day ahead if a custom domain moves, so the change takes minutes, not hours.
- **Tell users of a web app** that they will sign in again ([users-and-auth.md](users-and-auth.md)).

## The order

Each step starts with the name of the step it belongs to in the main guide's [cutover](https://docs.gadget.dev/guides/moving-to-another-platform#cut-over-to-the-new-platform).

1. **Prepare: allow the new host to call Shopify.** See [The IP allowlist](#the-ip-allowlist) below. Do this before the new host makes one call.
2. **Prepare: backfill Shopify data** for every store ([shopify-sync.md](shopify-sync.md)). Until step 8, the new app has sessions only for stores whose merchant opened it after step 6, and `unauthenticated.admin` throws `SessionNotFoundError` for the rest. So the backfill, and every job that calls Shopify before step 8, uses an [application-only token](shopify-tokens.md#skip-the-handoff-with-application-only-access-tokens) or Gadget's current `accessToken` from the Internal API, never saved as a session. Gadget refreshes only in [five cases](shopify-tokens.md#why-moving-tokens-breaks-apps), so a quiet store's token can have expired hours ago. When `accessTokenExpiresAt` is near or past, or Shopify answers `401`, call a Gadget global action, deployed before this step, that sends one query through `connections.shopify.forShopId`, then read the token again. Don't copy the refresh token: that is step 8.
3. **Prepare: choose how to handle IDs** and load the first Data export of custom models ([data-export.md](data-export.md), [schema-mapping.md](schema-mapping.md)). Keep new writes to imported custom tables paused through the final load. Queue incoming work durably. If writes must overlap, use separate destination IDs from the start. Include fields you added to Shopify models and all order history Shopify cannot return for each store. Save the imported values and parent IDs as the baseline for updates and deletes.
4. **Prepare to stop Gadget: turn off its schedules and add an off switch.** Turn off the scheduler triggers in the Gadget app, including `scheduledShopifySync`, and deploy that change. The new cron jobs start in step 8, so run by hand any job that comes due in between. Recreate background actions with a future `startAt` in the new queue and cancel them in Gadget's **Queues** dashboard ([background-jobs.md](background-jobs.md)). In the same Gadget deploy, put the side effects Gadget could still run after the switch behind an environment variable, so step 7 is a variable change and not a deploy. That means every side effect that leaves Gadget's database: emails, writes to Shopify, calls to other services, the `api.enqueue` calls that make them, and the `shopifyShop` `uninstall` action, which a sync runs on API versions before 2026-04 when the token move gets it a `401`.
5. **Switch URLs and webhooks: release extensions** that point at the new app.
6. **Switch URLs and webhooks: deploy the app configuration.** Set [the webhook cutover flag](shopify-webhooks.md#respond-within-5-seconds) on receivers before traffic moves. Make every change in one deploy: change the webhook `uri` values, `application_url`, the app proxy `url`, the `[auth]` `redirect_urls`, and the hosts under [`network_access`](#declare-network-access) in `shopify.app.toml`, then run `shopify app deploy`. If production keeps a custom domain, `application_url` keeps its host, so the DNS change is what moves merchants: make it in the same window as this deploy. On framework versions before 1.7, Gadget's per-store subscriptions also address the custom domain, at `/api/webhooks/shopify`, so after the DNS change they deliver to the new host, which has to accept them at that path until they are deleted. If the app has per-store subscriptions, which apps before framework 1.7 have for every topic and later apps have for metafield models, move them in this window: for each store, run the script in [Delete per-store webhook subscriptions](#delete-per-store-webhook-subscriptions) with the store's access token from Gadget, as in step 2, and create the new app's per-store subscriptions if it has any ([shopify-webhooks.md](shopify-webhooks.md#topics-gadget-handled-for-you)). Until then they keep delivering to Gadget, and on an active store the wait in step 7 never ends. Until step 8, jobs that call Shopify use step 2's tokens.
7. **Drain and stop Gadget.** Shopify can take several minutes to move stores to the new version, so wait until webhooks stop reaching Gadget. Wait also until session-token requests stop appearing in Gadget's logs, each logged as `verified shopify session token`: an admin page a merchant opened before the switch keeps calling Gadget until it reloads. Let the background actions queued before the switch finish, then set the environment variable from step 4 in Gadget's production environment, because until Gadget loses access to Shopify, its daily reconciliation runs your actions for every record changed since the switch. Do this before step 8: moving a non-expiring token revokes Gadget's copy, and on API versions before 2026-04 Gadget's next sync would run the `uninstall` action.
8. **Move tokens** for one app and an explicit batch of switched stores at a time ([shopify-tokens.md](shopify-tokens.md)). Save the per-store JSON report. Treat exit 2 as incomplete and exit 1 as failed. Hold each store's offline jobs until its session passes a Shopify read, refresh and second read, even on exit 0. Schedules can enqueue work, but hold workers that write imported data or send payment notifications until step 9. Gadget's access token for a store works for at most an hour after this. Afterwards, search Gadget's logs for `running token exchange to upgrade`: a session token that reached Gadget after the move made it take the store's tokens back, and the off switch doesn't prevent that. Delete the new app's session for each store it names and move its tokens again ([shopify-tokens.md](shopify-tokens.md)).
9. **Catch up: load the last changes and reconcile.** Let Gadget's read replica catch up, then run the final Data export into a new schema, or the Internal API catch-up for records changed since the first export, and [check the final data against an independent source manifest](data-export.md#reconcile-custom-records-before-committing). Before updating a surviving row, check it against the baseline and verified source even when Gadget has the later timestamp. Account for IDs the new app deliberately deleted. Only remove an import that is missing from the complete manifest and unchanged since import. Stop on a conflict. Verify the loaded data before committing. If you preserved IDs, [advance the sequences](schema-mapping.md#move-sequences-after-loading) before and after reconciliation. Import [payment outcomes](shopify-webhooks.md#do-work-only-when-a-field-you-care-about-changed) from Gadget after its queue drains. Replay held deliveries and reconcile from each store's backfill start with `cutover: true`. Review unresolved payments and drain held deliveries before setting `SHOPIFY_CUTOVER=false` and resuming normal workers. An order's update time alone cannot tell you who sent a notification. An updated-record query never finds a record deleted between the backfill and the switch, because its delete webhook went to Gadget, so compare each store's complete ID list with rows in the same time window and delete only missing rows within that window ([shopify-sync.md](shopify-sync.md#delete-records-shopify-deleted-before-the-switch)).
10. **Verify, and keep the Gadget app until the records match.** Keep the independent manifest and any approved exceptions. Check every imported ID, translated parent link and content checksum for the same stores. Rehearse a line moved to a different valid parent with unchanged totals, a deletion and a later source update that each conflict with a local edit, a swap of unique values and a second import with no changes. Test expected reads and cross-store denial as a merchant. Confirm that bad batches roll back and a clean retry leaves the data unchanged.

The deploy doesn't deploy your server. The new app must already be running at the new URLs, with its database migrated, before step 6.

## The IP allowlist

Shopify answers requests made with your app's tokens from outside its IP allowlist with `403`. The allowlist is a network policy, and it only counts once it is set to **Enforced**. [Shopify's page](https://shopify.dev/docs/apps/build/security/credentials-and-data/restrict-api-access-to-your-ip-addresses) has the current rules, and Gadget's guide summarizes them under [IP allowlists](https://docs.gadget.dev/guides/moving-to-another-platform#ip-allowlists):

- **Public apps** without an enforced policy lost bulk operations on 12 November 2026, and their App Store listing and new installs on 20 November 2026. On 15 January 2027 Shopify revokes their API access and uninstalls them from every store.
- **Custom apps on stores outside your organization:** an app created after 20 November 2026 needs a policy before you can install it. From 1 January 2027 every such app needs one, and while any of them has none, you can't install any of your custom apps on those stores.

Gadget's guide has apps allow Google Cloud's network, ASN `396982`, in the United States.

One allowlist policy holds IP addresses and ranges as well as networks (ASNs). Shopify checks the listed addresses and cloud provider ranges first, and looks up the ASN and country of every other request. So keep `396982` while Gadget still calls Shopify, and add the new host next to it:

1. Find the address the new host calls from. Send one request from it to any service that shows your IP address, such as `curl -s https://checkip.amazonaws.com` in a one-off job, and send it from more than one instance.
2. In the Dev Dashboard, open the app, click **Settings**, and create or open its policy from the **IP allowlist** card.
   - **The host gives you fixed outbound addresses**, such as a NAT gateway's or a static egress IP: add them as addresses, including any IPv6 address the host calls Shopify from. You don't need their ASN. Prefer dedicated addresses. A static address can be shared with other customers, and allowing an entire ASN such as Amazon's `16509` admits every customer on that network.
   - **The addresses change and the host runs on AWS or Azure:** add a cloud provider range for the region the host runs in, `EC2` for AWS or `AzureCloud` for Azure. Shopify keeps those address lists current. They still cover every other customer in the region.
   - **Neither fits:** look the address up in a public ASN registry, such as `whois -h whois.cymru.com " -v <address>"`, and add that ASN and the country the host runs in. Don't assume the network from the host's name: a host that runs on another cloud calls from that cloud's network. The country list narrows only the ASNs, never the addresses.
3. Click **Test policy** and choose **Last 30 days**, so it shows Gadget's traffic passing. It can't show the new host until the new host has called Shopify, so run it again after the backfill starts.
4. Check that **Enforcement** is **Enforced**, save, and wait for **All changes applied**, which can take 30 minutes. Start the backfill after that.

A policy allows up to 250 addresses or ranges, 25 cloud provider ranges, and 10 ASNs, and each ASN rule up to 10 countries. Verify the network and country Shopify sees for each Cloud Run service and job. Google's addresses span multiple ASNs.

Remove `396982` only once Gadget has stopped calling Shopify and you've confirmed that the new workloads and every other app sharing the policy can run without that rule.

## Declare network access

Since 8 December 2026 Shopify rejects `shopify app deploy` from storefront apps that don't declare which hosts they use on the online store. From 1 January 2027 it also delists public apps without a declaration, and while a custom app installed outside your organization has none, you can't install any of your apps there. [Shopify's page](https://shopify.dev/docs/apps/build/security/storefront/declare-network-access) has the current rules.

The declaration is required for public apps, and for custom apps installed on stores outside your organization, that use any of these: a theme app extension block or app embed, script tags on the online store, an app proxy, the `write_themes` scope, or a web pixel with the `write_open_pixels` scope.

```toml
# shopify.app.toml
[network_access]
# hosts the storefront code links customers to: no scheme, port, path, or wildcard
allowed_navigation_hosts = ["app.example.com"]
# servers the storefront code loads from or sends requests to: https:// or wss://, no path
allowed_sources = ["https://app.example.com"]
```

1. Search `extensions/` and the app proxy routes for every URL they load, fetch, or link to. Replace Gadget's hosts, such as `my-app.gadget.app`, with the new app's, in the code and in this list.
2. Add a separate `wss://` entry for a WebSocket server. An `https://` entry doesn't cover it.
3. Leave out the app proxy URL, files Shopify serves from an extension's `assets` folder, and servers only the admin pages use.
4. If nothing is left, set `allowed_sources = []`. An empty list counts as a declaration, and a missing one doesn't.

This is separate from the `network_access` capability in a checkout UI extension's own `shopify.extension.toml`, which that extension still needs to call `fetch()`.

## Never do these during a move

- **Uninstall a store from the Gadget editor.** It revokes the app's access to the store, and the new app is the same Shopify app.
- **Redeploy Gadget's saved TOML to clear a mismatch warning.** After the switch, compare Shopify's active app version with the destination configuration, including the client ID, app URL, redirects, proxy and webhook URLs. If those match, keep the old TOML for rollback. Deploying it would route traffic back to Gadget.
- **Deploy from the Gadget editor after the switch.** On framework 1.7 and later, an editor deploy runs `shopify app deploy` with Gadget's `shopify.app.toml`, which points webhooks and app URLs back at Gadget and registers per-store subscriptions again. If Gadget's code has to change after the switch, deploy it with `ggt deploy`, which doesn't run `shopify app deploy`.
- **Change Shopify models or webhook triggers in Gadget after the switch.** On framework versions before 1.7, a deploy with those changes registers per-store subscriptions again.
- **Delete the Gadget app before per-store subscriptions are gone.** Deleting the app doesn't remove them from Shopify.
- **Build the new app inside the directory you run `ggt` from.** `ggt` pushes every file its `.ignore` file doesn't match, so the new app's files land in Gadget. `.ignore` follows `.gitignore` rules, where a pattern with no leading slash matches at any depth: `routes`, added to keep the new app's folder out, also stops new files under `api/routes` from reaching Gadget. Keep the pulled Gadget app in a directory of its own.

## Delete per-store webhook subscriptions

`shopify app deploy` only changes the app-level subscriptions in `shopify.app.toml`. Apps on framework versions before 1.7 have a subscription per store that Gadget created through the Admin API, and apps on 1.7 and later have per-store subscriptions for metafield models. Those keep sending webhooks to Gadget. With each store's Admin API client, list them, check the list, then delete them:

```typescript
// in scripts/delete-store-subscriptions.ts
const LIST = `#graphql
  query ListSubscriptions($after: String) {
    webhookSubscriptions(first: 250, after: $after) {
      nodes { id topic uri }
      pageInfo { hasNextPage endCursor }
    }
  }`;
const DELETE = `#graphql
  mutation DeleteSubscription($id: ID!) {
    webhookSubscriptionDelete(id: $id) {
      deletedWebhookSubscriptionId
      userErrors { field message }
    }
  }`;

type Admin = { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> };
type Subscription = { id: string; topic: string; uri: string };

// customDomains lists every domain of your own the Gadget app has had, such as app.example.com
function isGadgets(uri: string, customDomains: string[]): boolean {
  if (!uri.startsWith("https://")) return false; // pubsub:// or an EventBridge ARN
  const { hostname, pathname } = new URL(uri);
  // webhooks.gadget-services.net is framework 1.7 and later, and app.gadget.dev is the oldest address
  if (hostname.endsWith(".gadget.app") || hostname === "webhooks.gadget-services.net" || hostname === "app.gadget.dev") return true;
  // the new app can keep the domain, so match Gadget's path on it too
  return customDomains.includes(hostname) && /^\/api\/webhooks\/shopify(\/|$)/.test(pathname);
}

// With dryRun, nothing is deleted.
export async function deleteStoreSubscriptions(admin: Admin, customDomains: string[], dryRun = true) {
  const stale: Subscription[] = [];
  let after: string | null = null;
  do {
    const { data } = await (await admin.graphql(LIST, { variables: { after } })).json();
    for (const subscription of data.webhookSubscriptions.nodes as Subscription[]) {
      if (isGadgets(subscription.uri, customDomains)) stale.push(subscription);
      else console.log("keeping", subscription.topic, subscription.uri);
    }
    after = data.webhookSubscriptions.pageInfo.hasNextPage ? data.webhookSubscriptions.pageInfo.endCursor : null;
  } while (after);

  for (const subscription of stale) {
    console.log(dryRun ? "would delete" : "deleting", subscription.topic, subscription.uri);
    if (dryRun) continue;
    const { data } = await (await admin.graphql(DELETE, { variables: { id: subscription.id } })).json();
    const errors = data.webhookSubscriptionDelete.userErrors;
    if (errors.length) throw new Error(`${subscription.topic}: ${errors.map((error: { message: string }) => error.message).join(", ")}`);
  }
  return stale;
}
```

The script collects every page before it deletes anything, so the dry run and the real run work from the same list. It deletes only what points at Gadget, so the new app's own per-store subscriptions stay, including ones that deliver to Hookdeck, Pub/Sub, or EventBridge. Run it with `dryRun` first and read both lists. `would delete` shows `webhooks.gadget-services.net` addresses on framework 1.7 and later, and `/api/webhooks/shopify` on your Gadget app's domain before that. If `keeping` shows a domain the Gadget app used, add it to `customDomains`.

`webhookSubscriptions` returns only subscriptions created through the API, so the app-level ones from either app's `shopify.app.toml` can't be deleted by mistake. The `uri` field exists on Admin API version 2025-10 and later, which covers the template's version. On an older version, select `callbackUrl` instead.

Gadget registers a store's subscriptions again if it sees that store reinstall the app or change its granted scopes, so run the script once more before you delete the Gadget app.

## Moving back

Save the working Shopify configuration and extension version before the switch. To move back, pause writes, jobs, schedules and token refreshes on the new host. Keep Gadget's side effects disabled until records and subscriptions agree. Hold incoming events for replay.

| Step | To undo it |
|---|---|
| Webhooks and URLs | Deploy the old `shopify.app.toml` again. On framework 1.7 and later, a deploy from the Gadget editor does this |
| Tokens | Stores the new app holds a session for have had Gadget's refresh token retired, whether the session came from step 8 or from a merchant who opened the new app after step 6. Copy the new app's current tokens back to the `shopifyShop` record and stop the new app from refreshing, or wait for the merchant to open the app in Gadget, which gets new tokens then |
| Scheduled work and the off switch | Turn the Gadget scheduler triggers back on, deploy, and clear the off switch variable |
| Records written in the new app | Reconcile creates, updates and confirmed deletes through the Internal API in the affected stores. Use the [ID mapping](#link-a-record-created-after-the-switch) for each custom model |
| Per-store subscriptions | Choose **Register Webhooks** for every store on the Shopify connection's **Installs** page, then delete the new app's |

Moving back is cheap only for stores the new app holds no session for. Step 8 gives every store one, and before it a store whose merchant has opened the new app already needs its tokens copied back.

### Link a record created after the switch

Suppose store `42` created widget `9001` on the destination. Its [source ID](data-export.md#load-the-records) is null. Gadget assigns it ID `104` when you copy it back.

Gadget sets its own `createdAt` and `updatedAt` when it creates the record. If you link only the IDs, the next reconciliation can flag a conflict even when all the business fields match.

1. Pause writes on both sides. Save the original destination row and timestamps for audit. For a new record, log an immutable unique key and include it in the Gadget write, for example `move-a:widget:42:9001`. After a timeout, look up that key before retrying. Stop if you can't verify the result. For existing imports, resolve conflicts first and use the saved Gadget IDs for updates and confirmed deletes.
2. With writes still paused, read the full model back from Gadget for the affected stores. Stage it in a fresh, read-only `rollback_base.widget` with the export columns and a primary key on `id`. Verify each restored record's store, key, Gadget ID, normalized fields and translated parent IDs against the saved record. Stop on any unexplained difference.
3. For each restored create or update, save the ID and timestamps together in a destination transaction. Bind the verified store ID, local ID and Gadget ID (`42`, `9001`, `104`), then the original local `created_at` and `updated_at` at full precision. Compare every imported field. The query accepts the original row or an identical retry.

```sql
-- in scripts/link-rollback-widget.sql
update widget as w
set gadget_source_id = g.id, created_at = g."createdAt", updated_at = g."updatedAt"
from rollback_base.widget as g
where w.shop_id = $1 and w.id = $2 and g.id = $3 and g.shop = w.shop_id
  and (w.gadget_source_id is null or w.gadget_source_id = g.id)
  and g."createdAt" is not null and g."updatedAt" is not null
  and ((w.created_at, w.updated_at) = ($4::timestamptz, $5::timestamptz)
       or (w.gadget_source_id, w.created_at, w.updated_at) = (g.id, g."createdAt", g."updatedAt"))
  and (w.name, w.sku) is not distinct from (g.name, g.sku)
returning w.id, w.gadget_source_id, w.created_at, w.updated_at;
```

Commit only if exactly one row returns the expected IDs and both Gadget timestamps. Roll back on a missing row, a conflicting mapping, a uniqueness violation or a trigger that overwrites a supplied time.

Before reopening writes, verify the complete snapshot against the destination, including unchanged records and confirmed deletions. Pass `-v first_schema=rollback_base` to the next [reconciliation](data-export.md#reconcile-custom-records-before-committing). Keep the old baseline for audit.

Use [separate destination IDs](schema-mapping.md#move-sequences-after-loading) and translate foreign keys and queued arguments through the mapping. Take a fresh final export and an independent read. Reconcile the same batch twice. Check that Gadget `104` still maps to exactly one local widget `9001`. In rehearsal, verify that a later Gadget edit imports and that a conflicting local edit stops the batch.

## Moving stores in stages

Shopify sends every store to the same `application_url` and delivers each app-level webhook to one address, so step 6 moves every store's traffic at once. That is the default, and the right choice for most apps. A store-by-store move fits the work that isn't tied to those URLs:

- **Tokens and background work.** After step 6, set `MOVE_SHOP_IDS` to a handful of switched stores for one Shopify client ID, watch the new app refresh them and run its jobs for those stores, then move the rest. Stores whose tokens haven't moved get new ones when a merchant opens the new app.
- **Web apps without Shopify.** Add a column that says which app handles each customer account and route requests on it at your own domain, since no outside party fixes the URL. Split the work no request starts per account too, as the last paragraphs of this section describe for stores, including the records that belong to no account.

Traffic tied to those URLs can be staged too, but only by building a forwarding layer. The new app becomes the address for every store in step 6, keeps a column that says which app handles each store, and passes requests for stores that haven't moved on to Gadget. What is known about each kind of request:

- **Webhooks forward cleanly.** Gadget checks a Shopify webhook by its HMAC over the raw body, and reads the store and topic from the `X-Shopify-` headers. Send the exact bytes Shopify sent, with those headers, to the Gadget app's webhook URL, and Gadget accepts it. A body that was parsed and serialized again fails the HMAC check. Answer Shopify with the status Gadget returned, inside the same 5 seconds.
- **Admin requests are harder.** The first request for a page names the store in its query string, and API calls carry a session token that names it. The scripts and styles the page then loads name no store, so the forwarder can't route them by store. This skill has no tested recipe for forwarding the embedded admin.
- **Per-store webhook subscriptions don't go through the forwarder.** They deliver straight to Gadget until you delete them for that store.

The token rule decides the order for each store: a merchant request that the forwarder passes to Gadget can make Gadget run a token exchange, which retires tokens the new app holds. So flip a store's column first, then move its tokens, and never forward a request for a store after its flip. This costs a forwarder that must stay up for the whole move, and two apps to watch for as long as it lasts. Forwarding wasn't run end to end for this skill.

A staged move also has to split the work no request starts. Mark each moved store on its `shopifyShop` record, and have Gadget's scheduled actions, the off switch, and the new cron jobs check that mark for each store. Export each store's records after its switch with the Internal API script filtered to that store, because Data export has no row filter. For each store, compare only the IDs imported for that store with a complete list of its surviving IDs using the [delete script](data-export.md#load-the-records). Save the earlier IDs separately before reusing a staging table. Use [separate destination IDs](schema-mapping.md#move-sequences-after-loading) for custom records from the first load, including when [moving one store at a time](https://docs.gadget.dev/guides/moving-to-another-platform#move-one-store-at-a-time). Records that belong to no store, such as app-wide settings, need one app that writes them for the whole move.

Only one app may hold a store's tokens at any time, staged or not.

## Common pitfalls

- **Creating a new Shopify app for the new code.** No store has it installed.
- **Backfilling before the allowlist change.** Every request gets `403` once Shopify enforces the allowlist.
- **Copying refresh tokens for the backfill.** The first refresh by either app retires the other's tokens. Borrow the access token only.
- **Forgetting per-store subscriptions.** Some webhooks keep going to Gadget after the switch.
- **Forgetting webhooks from other services.** They keep arriving at Gadget, or fail once the Gadget app is deleted, and nothing in Shopify's deploy tells you.
- **Deploying from the Gadget editor to fix something after the switch.** It undoes step 6. Use `ggt deploy`.
- **Deleting the Gadget app the same day.** Keep it until the records match.

## Related references

- [shopify-tokens.md](shopify-tokens.md): the token handoff in step 8
- [external-api-clients.md](external-api-clients.md): callers outside the app that also need the new URL
- [bigcommerce.md](bigcommerce.md) and [non-shopify-apps.md](non-shopify-apps.md): cutting over an app without Shopify
- [shopify-sync.md](shopify-sync.md): the backfill and reconciliation in steps 2 and 9
- [data-export.md](data-export.md): the first and final Data export, the Internal API catch-up, and the load
- [background-jobs.md](background-jobs.md): moving queued and scheduled work
- [users-and-auth.md](users-and-auth.md): sign-in for web apps
