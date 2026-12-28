# Shopify access tokens

## What is this?

Stores keep the app installed when it moves, so the new app can call Shopify for them without waiting for each merchant to open it. Gadget held each store's offline token on the `shopifyShop` model and refreshed it for you. The new app has to get its own way to call each store, and it has to do that without the two apps breaking each other's tokens.

There are two ways to do it:

- **Move each store's tokens** from Gadget to the new app. This is what the Shopify app template expects, and most of this file is about doing it in a safe order.
- **Use application-only access tokens** for background work, which need no handoff at all. See [Skip the handoff](#skip-the-handoff-with-application-only-access-tokens).

## How expiring offline tokens work

Gadget requests expiring offline tokens for apps on Shopify API version 2026-04 and later. Shopify's rules for them:

- An access token lasts 1 hour (`expires_in: 3600`). Read `expires_in` instead of assuming it.
- Each refresh returns a new access token and a new refresh token. A refresh token lasts 90 days when issued.
- The refresh token you presented is not retired at once. It stays usable until the app uses the newer one, or a token exchange happens, or 30 days pass since its first use, or it reaches its 90-day expiry. So a refresh whose response was lost can be repeated with the same token.
- A token exchange, which is how an embedded app gets a token when a merchant opens it, retires every other refresh token for the store at once.
- A replaced access token keeps working until its own hour ends.
- A refresh token that can't be used gets `401` with the description `This request requires an active refresh_token`. [Shopify's docs](https://shopify.dev/docs/apps/build/authentication-authorization/implement-token-exchange#refresh-an-expiring-offline-token) give the error code as `invalid_grant`, and Shopify's own library looks for `invalid_request`, so don't branch on the code. That is final: the app can't call Shopify for that store until the merchant opens it again, or until it gets an [application-only token](#skip-the-handoff-with-application-only-access-tokens).

Public apps created on or after 1 April 2026 already require expiring offline tokens. For older public apps still using non-expiring offline tokens, [Shopify enforces two deadlines](https://shopify.dev/changelog/posts/migrate-to-expiring-offline-access-tokens-before-january-2027).

- On **1 January 2027**, Shopify removes the app from the App Store and blocks new installs.
- On **1 April 2027**, Admin API requests using those tokens return HTTP 403, including requests for existing installations.

These deadlines exclude custom and merchant-created apps. Those [created on or after 1 December 2026](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens) already require expiring offline tokens.

## Why moving tokens breaks apps

Gadget gets new tokens for a store in five ways while its environment is active:

1. When it calls Shopify in a token's last 2 minutes, for your code, a webhook, or a sync.
2. When Shopify rejects a token with `401`.
3. Once a day before its reconciliation, for every installed store that has a refresh token.
4. When a request signed with the store's session token reaches it, from the Gadget frontend or an extension that still calls Gadget. After the switch, that includes any admin page a merchant opened before it. If any of the store's four token fields is empty, this runs a token exchange.
5. On API version 2026-04 and later, Gadget can automatically exchange non-expiring tokens for eligible connections. The rollout flag, environment and migration status affect when this runs. A completed sweep has a one-day cooldown. Shopify revokes the old token as soon as the exchange succeeds.

Clearing Gadget's refresh token stops the first three. Only routing every request away from Gadget stops the fourth. The fifth only touches stores with a non-expiring token, and clearing a refresh token does nothing for those, because they have none.

Here is what skipping the routing does: the new app saves a store's tokens at 10:00. At 10:20 the merchant uses an admin extension that still calls Gadget, and Gadget runs a token exchange, retiring the new app's refresh token. The new app's access token works until 11:00, its refresh at 10:55 fails with the final `401`, and from 11:00 it can't call Shopify for that store.

A copied non-expiring token can stop working without warning if Gadget exchanges it. The new app then has no refresh token to recover with. Exchange it at handoff instead of copying it.

## The handoff, in order

1. Release extensions that point at the new app, and switch webhooks and app URLs with `shopify app deploy` ([cutover.md](cutover.md)). New page loads go to the new app after this, but an admin page a merchant opened before the switch still runs Gadget's frontend and sends session tokens to Gadget until it reloads. Wait until those requests stop appearing in Gadget's logs before step 4.
2. Let Gadget's background actions that call Shopify finish. Once a store's tokens move, Gadget's access token for it works for at most 1 more hour.
3. Choose one Shopify app and the installed stores whose traffic has switched. Use separate session storage for each client ID. The template keys offline sessions by shop domain alone.
4. Read each store's current credentials from Gadget's Internal API and check `installedViaApiKey` against the Shopify client ID. If a merchant visit already created a session, verify it before proceeding. Leave conflicting sessions and source tokens untouched until you establish which pair is current.
5. If the store has a refresh token, save both tokens and their expiry times in the new app. Read the session back and recheck Gadget's current pair before clearing `refreshToken` on that store's `shopifyShop` record. Pause refresh jobs during the handoff. The read and clear are separate operations.
6. If the store has a non-expiring token, exchange it for an expiring pair and save that. The exchange revokes Gadget's copy at once. On apps below API version 2026-04, set Gadget's off switch first ([cutover.md](cutover.md) steps 4 and 7), because Gadget's next sync runs the store's `uninstall` action when it finds the token revoked.
7. From then on, the new app refreshes every store before its refresh token expires, including quiet stores.

After the switch, an old browser tab can still send a session token to Gadget before your action code runs. Search for `running token exchange to upgrade` by `shopifyDomain`. The log precedes both backoff and the exchange request. It cannot tell you whether the exchange succeeded.

1. Hold offline jobs and stop old traffic and competing refreshes for that store. **Keep the destination session.** Check both stores of credentials without logging secrets.
2. Verify the destination installation with an Admin API read, a controlled refresh and another read. Persist the rotated pair. If that succeeds, keep it. If the result is uncertain, pause and investigate.
3. If Shopify rejects that pair and Gadget saved a replacement, verify the replacement the same way. Replace the destination session atomically only if it has not changed. Read it back and compare the pair and expiry times before clearing Gadget's copy. If neither pair works, have the merchant reopen the new app. Repeat verification before releasing jobs.

Before exchanging a non-expiring token, check the [rollback plan](cutover.md#moving-back). Connections before Shopify API 2026-04 lack the fields to take back an expiring pair.

These two functions do the refresh and the exchange with one request each:

```typescript
// in app/shopify/tokens.server.ts
export class ReauthorizationRequired extends Error {}
export class InvalidClient extends Error {}

async function requestTokens(shop: string, grant: Record<string, string>) {
  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      client_id: process.env.SHOPIFY_API_KEY!,
      client_secret: process.env.SHOPIFY_API_SECRET!,
      ...grant,
    }),
  });
  if (!response.ok) {
    // the app's id or secret is wrong, which says nothing about this store's token
    const detail = await response.text();
    if (detail.includes("invalid_client")) throw new InvalidClient("Shopify rejected SHOPIFY_API_KEY or SHOPIFY_API_SECRET");
    // final: only the merchant opening the app, or an application-only token, gets the store back
    if (response.status === 401 || detail.includes("invalid_subject_token")) throw new ReauthorizationRequired(shop);
    // 429 and 5xx are safe to retry with the same token. 400 and 403 fail the same way every time
    throw new Error(`token request for ${shop} failed with ${response.status}`);
  }
  const body = (await response.json()) as { access_token: string; scope: string; expires_in: number; refresh_token: string; refresh_token_expires_in: number };
  if (!body.refresh_token) throw new Error(`token response for ${shop} has no refresh token`);
  if (!body.access_token || !(body.expires_in > 0) || !(body.refresh_token_expires_in > 0)) {
    throw new Error(`incomplete token response for ${shop}`);
  }
  return {
    accessToken: body.access_token,
    scope: body.scope,
    expiresAt: new Date(Date.now() + body.expires_in * 1000),
    refreshToken: body.refresh_token,
    refreshTokenExpiresAt: new Date(Date.now() + body.refresh_token_expires_in * 1000),
  };
}

export function refreshOfflineToken(shop: string, refreshToken: string) {
  return requestTokens(shop, { grant_type: "refresh_token", refresh_token: refreshToken });
}

// Shopify revokes the non-expiring token when this succeeds. If the response is lost, the same
// request can recover the pair for up to 7 days, until a refresh or a later acquisition retires it.
export function exchangeNonExpiringToken(shop: string, nonExpiringToken: string) {
  return requestTokens(shop, {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: nonExpiringToken,
    subject_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
    requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
    expiring: "1",
  });
}
```

`invalid_client` is OAuth's error for wrong app credentials, and it can come with a `400` or a `401`. Gadget checks for it before it treats a `401` as a dead token, and so should you, or one wrong secret marks every store as needing its merchant. Shopify's docs don't say what a wrong secret returns, and this check wasn't run against Shopify.

This script does steps 3 to 6 for an app on Shopify's React Router template, which stores sessions with Prisma. It needs a Gadget API key with **Access control** turned off, created in the production environment, the app's generated client package, and the Shopify app's client ID and secret.

Set `SHOPIFY_API_KEY` and `SHOPIFY_API_SECRET` for one app and point Prisma at that app's session database. Set `MOVE_SHOP_IDS` to a comma-separated list of Gadget shop IDs for this batch, for example `MOVE_SHOP_IDS=123,456`. Start with a single development store and adjust the Gadget environment and API key for the rehearsal. Run the script from the new host with `npx tsx scripts/move-shopify-tokens.ts`. The script requires a list even if you're moving every store.

```typescript
// in scripts/move-shopify-tokens.ts
import { Client } from "@gadget-client/my-app";
import { PrismaClient } from "@prisma/client";
import { exchangeNonExpiringToken, InvalidClient, ReauthorizationRequired } from "../app/shopify/tokens.server";

const clientId = process.env.SHOPIFY_API_KEY;
const ids = (process.env.MOVE_SHOP_IDS ?? "").split(",").map((id) => id.trim());
if (!clientId || !process.env.SHOPIFY_API_SECRET || !process.env.GADGET_EXPORT_API_KEY || ids.some((id) => !id)) {
  throw new Error("Set the Shopify credentials, GADGET_EXPORT_API_KEY and MOVE_SHOP_IDS for this batch");
}
const gadget = new Client({ environment: "Production", authenticationMode: { apiKey: process.env.GADGET_EXPORT_API_KEY } });
const prisma = new PrismaClient();

type Status = "moved" | "existing" | "needs_reauthorization" | "conflict" | "error" | "unmatched";
type Result = { id: string; shop?: string; status: Status };
const results = new Map<string, Result>(ids.map(id => [id, { id, status: "unmatched" }]));
const filter = { state: { inState: "created.installed" as const }, installedViaApiKey: { equals: clientId }, id: { in: ids } };

let cursor: string | undefined;
do {
  const shops = await gadget.internal.shopifyShop.findMany({ first: 50, after: cursor, filter });
  for (const shop of shops) {
    const id = String(shop.id);
    if (shop.installedViaApiKey !== clientId || results.get(id)?.status !== "unmatched") continue;
    const domain = shop.myshopifyDomain;
    const record = (status: Status) => results.set(id, { id, shop: domain, status });
    const sessionId = `offline_${domain}`;
    const where = { id: sessionId };
    const existing = await prisma.session.findUnique({ where });
    if (!existing) {
      let tokens;
      if (shop.refreshToken) {
        if (!shop.accessToken || !shop.accessTokenExpiresAt || !shop.refreshTokenExpiresAt || !(new Date(shop.refreshTokenExpiresAt).getTime() > Date.now())) {
          console.error(`Check the source token and expiry times for ${domain}`);
          record("error");
          continue;
        }
        tokens = { accessToken: shop.accessToken, expiresAt: shop.accessTokenExpiresAt, refreshToken: shop.refreshToken, refreshTokenExpiresAt: shop.refreshTokenExpiresAt };
      } else if (shop.accessTokenExpiresAt) {
        console.error(`Merchant authorization required for ${domain}`);
        record("needs_reauthorization");
        continue;
      } else {
        try {
          tokens = await exchangeNonExpiringToken(domain, shop.accessToken);
        } catch (error) {
          if (error instanceof InvalidClient) throw error; // every store would fail the same way: fix the secret and run it again
          // one store's refusal must not end the run, or every later run stops at the same store.
          // These errors name only the store and the status, so they are safe to print
          record(error instanceof ReauthorizationRequired ? "needs_reauthorization" : "error");
          console.error(`failed ${domain}: ${error instanceof ReauthorizationRequired ? "Shopify requires reauthorization" : (error as Error).message}`);
          continue;
        }
      }

      await prisma.session.create({
        data: {
          id: sessionId,
          shop: domain,
          state: "",
          isOnline: false,
          scope: shop.grantedScopes?.join(",") ?? null,
          accessToken: tokens.accessToken,
          expires: tokens.expiresAt,
          refreshToken: tokens.refreshToken,
          refreshTokenExpires: tokens.refreshTokenExpiresAt,
        },
      });
    }

    // A retry can arrive after saving the session but before clearing Gadget's copy.
    const saved = existing ?? (await prisma.session.findUnique({ where }));
    if (!saved || saved.shop !== domain || saved.isOnline !== false || !saved.accessToken || !saved.expires ||
        !saved.refreshToken || !saved.refreshTokenExpires || !(new Date(saved.refreshTokenExpires).getTime() > Date.now())) {
      console.error(`Check the offline session for ${domain}`);
      record("error");
      continue;
    }
    if (shop.refreshToken) {
      const current = await gadget.internal.shopifyShop.findOne(shop.id);
      if (current.installedViaApiKey !== clientId || current.myshopifyDomain !== domain ||
          saved.accessToken !== current.accessToken || saved.refreshToken !== current.refreshToken ||
          !current.accessTokenExpiresAt || !current.refreshTokenExpiresAt ||
          new Date(saved.expires).getTime() !== new Date(current.accessTokenExpiresAt).getTime() ||
          new Date(saved.refreshTokenExpires).getTime() !== new Date(current.refreshTokenExpiresAt).getTime()) {
        console.error(`Conflicting session for ${domain}. Verify which pair is current before continuing.`);
        record("conflict");
        continue;
      }
      await gadget.internal.shopifyShop.update(shop.id, { refreshToken: null });
    }
    record(existing ? "existing" : "moved");
  }
  cursor = shops.hasNextPage ? shops.endCursor : undefined;
} while (cursor);

const stores = [...results.values()];
console.log(JSON.stringify({ clientId, stores }));
if (stores.some(s => ["unmatched", "conflict", "error"].includes(s.status))) {
  process.exitCode = 1;
} else if (stores.some(s => s.status === "needs_reauthorization")) {
  process.exitCode = 2;
}
```

Save stdout to a fresh private file for each batch. A completed run writes one JSON object with the client ID and one result per requested store ID. Diagnostics go to stderr. Treat a missing or malformed report, an unexpected client ID or a different set of IDs as a failed batch.

| Exit | Results | Action |
|---|---|---|
| `0` | All sessions are `moved` or `existing` | Verify each session on the new host. |
| `2` | At least one store `needs_reauthorization`, with no other failures | Keep its jobs paused until its merchant opens the app. The script continues through the other stores. |
| `1` | An `unmatched` ID, `conflict`, `error` or aborted run | Check the installation and client ID, resolve conflicting pairs, or back off on 429 and 5xx responses. This takes precedence over exit 2. |

**Gate jobs per store.** Even exit 0 only confirms session storage. For each moved or existing session, use `unauthenticated.admin(shop)` on the new host to check the shop and installation, then confirm a refresh and a second read succeed. Record that verification before releasing the store's offline jobs. Shopify's IP allowlist applies to the Admin API calls.

If you lose an exchange response, [retry the same request](https://shopify.dev/docs/apps/build/authentication-authorization/migrate-to-expiring-offline-access-tokens#recover-a-lost-migration-response) with the original token within seven days. Recovery ends when the pair is refreshed or a later acquisition retires it. Save the returned expiry times. If Shopify returns `invalid_subject_token`, acquire fresh authorization.

Some stores can't be moved by any run. Gadget can list a store as installed after Shopify stopped accepting its token, such as a store that uninstalled the app while its webhook was lost. Shopify refuses the exchange for those. The script reports each of these stores as `needs_reauthorization` and continues. A store on that list gets tokens again when its merchant opens the new app, and until then `unauthenticated.admin` has no session for it, so skip it in background jobs. Without the catch, the first such store ends the run, it never gets a session, and every later run stops at the same store with the ones after it never reached.

If a run stops after saving the session, rerun the same batch. The script clears Gadget's copy only when the session still matches. If a merchant visit created a different session, stop refresh jobs and verify the new session through its next refresh before retiring the old copy. If a late exchange in Gadget won, follow the repair steps above. Never clear either copy solely because a session row exists.

Things to know before running it on production:

- **Field names.** Apps on a Shopify API version before 2026-04 have no `refreshToken`, `accessTokenExpiresAt`, or `refreshTokenExpiresAt` fields, so every store takes the exchange branch. `grantedScopes` is an array on Gadget and a comma-separated string in the template's session.
- **The exchange ends Gadget's access to the store.** That is the point, but on an app below 2026-04, Gadget reacts to the `401` its next sync gets by running the store's `shopifyShop` `uninstall` action. Before the switch, make that action do nothing unless its trigger is the `app/uninstalled` webhook. See [cutover.md](cutover.md).
- **Don't copy a non-expiring token to save the exchange.** The template would use it without upgrading it. Public apps risk [losing API access](#how-expiring-offline-tokens-work), and Gadget can invalidate the token through an automatic exchange on 2026-04 or later.

## Skip the handoff with application-only access tokens

Shopify lets an app with public distribution get an access token for any store that has it installed, with no merchant session and no stored token. The app signs a short JWT, called a client assertion, with a private key, and Shopify checks it against a public key you add under **Settings** > **Credentials** > **Public keys** in the Dev Dashboard. The token lasts up to 1 hour, comes with no refresh token, and getting one doesn't retire the offline tokens Gadget holds. So the new app's background jobs can call Shopify from the first minute, and nothing Gadget does can cut them off. Custom apps can only use this for stores in their own organization.

Generate the key with `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out private.pem`, add its public half as a JWK with a `kid`, and request a token:

```typescript
// in app/shopify/appOnlyToken.server.ts
const base64url = (input: string | ArrayBuffer) => {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export async function appOnlyToken(shop: string) {
  // the audience must be the store's lowercase permanent domain
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) throw new Error(`not a myshopify.com domain: ${shop}`);
  const endpoint = `https://${shop}/admin/oauth/access_token`;
  const clientId = process.env.SHOPIFY_API_KEY!;

  const pem = process.env.SHOPIFY_PRIVATE_KEY!; // the contents of private.pem
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, "")), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);

  // one assertion per request: Shopify accepts each jti once, so sign a new one for every retry
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: process.env.SHOPIFY_KEY_ID! };
  const claims = { iss: clientId, sub: clientId, aud: endpoint, iat: now, exp: now + 60, jti: crypto.randomUUID() };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    // no client secret: Shopify rejects a request that authenticates two ways
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: `${unsigned}.${base64url(signature)}`,
    }),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`application-only token request for ${shop} failed with ${response.status}`);
  const body = (await response.json()) as { access_token: string; scope: string; expires_in: number };
  return { accessToken: body.access_token, scope: body.scope, expiresAt: new Date(Date.now() + body.expires_in * 1000) };
}
```

Cache the token per store and get a new one a few minutes before it expires. Send it in the `X-Shopify-Access-Token` header like any other token. `@shopify/shopify-api` 15.1 and later has the same two steps as `auth.createClientAssertion` and `auth.clientCredentials`. The template's `unauthenticated.admin` doesn't use them: it reads the stored offline session, so jobs on these tokens build their own client.

The assertion's claims and the request above follow Shopify's documentation and were checked against a locally generated key. They weren't run against Shopify.

## Refreshing tokens in the new app

Shopify's React Router template refreshes expiring offline tokens when `future.expiringOfflineAccessTokens` is `true` in `shopify.server.ts`, which is the template's default. What it does, checked by running the library:

- `unauthenticated.admin(shop)`, `authenticate.webhook`, and `authenticate.public.appProxy` refresh the stored token when it has less than 5 minutes left, and save both new tokens.
- `authenticate.admin` doesn't refresh. When a merchant opens the app and the stored token has less than 5 minutes left, it runs a token exchange, which retires every other refresh token for the store.
- When a refresh fails, the library throws a `Response` with status 500. The one exception is `authenticate.webhook` from version 4.0.3 on: for a `401` with `invalid_request`, it returns with `session` and `admin` undefined, so a route that then answers 200 without queuing the work loses the webhook. [shopify-webhooks.md](shopify-webhooks.md#respond-within-5-seconds) covers both cases.
- The library takes no lock. Two requests in the same 5 minutes both refresh.
- A stored token with no expiry is used as it is. The library never exchanges it for an expiring one.

Apps on another framework call `refreshOfflineToken` from the block above. Three rules keep it working:

- **One refresh per store at a time.** Two workers refreshing the same store can leave one of them holding a token the other has replaced. Take a lock per store, such as `pg_advisory_xact_lock(hashtextextended('shopify-refresh:' || shop, 0))`, then re-read the stored token: another worker may have refreshed it while you waited.
- **Save both tokens before using either.** The next refresh needs the new refresh token.
- **Refresh quiet stores.** A store with no traffic for 90 days loses its refresh token. Run a daily job that refreshes any store whose refresh token expires within a week.

## Common pitfalls

- **Moving tokens before switching URLs and extensions.** Any session token request that reaches Gadget can run a token exchange and retire the new app's tokens.
- **Overwriting a fresh session with Gadget's tokens.** If the merchant opened the new app after the switch, Gadget's tokens are already retired.
- **Copying a non-expiring token.** Gadget's background job or the 2027 deadline ends it. Exchange it.
- **Leaving Gadget's `uninstall` action armed.** On an app below 2026-04, Gadget runs it for every store whose token the new app replaced.
- **Uninstalling the store from the Gadget editor.** That removes the app from the store, and the new app is the same Shopify app.
- **Deploying the Gadget app from the editor after the switch.** On framework 1.7 and later, an editor deploy runs `shopify app deploy` with Gadget's TOML, which points webhooks and app URLs back at Gadget.
- **Calling the Admin API from a host that isn't on the app's IP allowlist.** Every call fails with `403`.
- **Letting one refused store end the token script.** Every rerun then stops at the same store. Record it and go on.
- **Treating every `401` as a dead store.** With `invalid_client` in the body, your own client ID or secret is wrong. Fix it before you mark any store.
- **Treating a refresh `401` as transient.** Retrying a retired refresh token never works. Mark the store and wait for the merchant, or use an application-only token.

## Related references

- [cutover.md](cutover.md): where the handoff fits in the move
- [shopify-signatures.md](shopify-signatures.md): verifying the session tokens the new app receives
- [shopify-webhooks.md](shopify-webhooks.md): what a dead token does to webhook intake
