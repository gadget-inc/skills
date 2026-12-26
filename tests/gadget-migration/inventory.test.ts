// Run with: node --test "tests/**/*.test.ts"
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../skills/gadget/gadget-migration/scripts/inventory.ts", import.meta.url));
const app = fileURLToPath(new URL("./fixtures/sample-app", import.meta.url));
const output = execFileSync(process.execPath, [script, app], { encoding: "utf8" });

describe("inventory.ts on the sample app", () => {
  it("reads app settings and shopify.app.toml", () => {
    assert.match(output, /Framework version: `v1\.7\.0`/);
    assert.match(output, /Shopify API version: `2026-04`/);
    assert.match(output, /Email and password sign-in/);
    // settings files name the method googleOAuth, not google
    assert.match(output, /Google sign-in \(see references\/users-and-auth\.md\)/);
    assert.match(output, /Full text search \(`search` or `searchFields`\) in 1 file: `web\/routes\/index\.tsx` \(see references\/search\.md\)/);
    assert.match(output, /## Callers outside this repository/);
    assert.match(output, /Webhook topics \(2\): `orders\/create`, `orders\/updated`/);
    assert.match(output, /Compliance topics: `customers\/data_request`, `customers\/redact`, `shop\/redact`/);
    assert.match(output, /include_fields/);
    assert.match(output, /App proxy configured/);
  });

  it("lists models and flags fields that need extra steps", () => {
    assert.match(output, /## Models \(9\)/);
    // no semicolons and a value import: the import is dropped and the schema still loads
    assert.match(output, /\| `gizmo` \| `gizmo` \| custom \| 1 string, 1 number \| export from production \|/);
    assert.doesNotMatch(output, /could not load/);
    for (const field of ["widget.apiSecret` \\(encryptedString\\)", "widget.embedding` \\(vector\\)", "widget.displayName` \\(computed\\)", "user.password` \\(password\\)", "user.roles` \\(roleList\\)", "billing/invoice.notes` \\(richText\\)"]) {
      assert.match(output, new RegExp(field));
    }
    assert.match(output, /`widget\.tags` \(enum, multiple values\): use `text\[\]`/);
    assert.match(output, /`widget\.shop` belongs to `shopifyShop`/);
  });

  it("separates what to export from what Shopify can backfill", () => {
    // only the field the app added is exported; the metafield field comes back with the backfill
    assert.match(output, /\| `shopifyOrder` \| `shopify_order` \| Shopify \| 1 boolean \| backfill the 4 Shopify fields from Shopify; export only `reviewed`, with `id` \|/);
    assert.match(output, /\| `shopifyProduct` \| `shopify_product` \| Shopify \| [^|]+ \| backfill the 3 Shopify fields and 1 metafield field from Shopify; export only `featured`, with `id` \|/);
    assert.match(output, /`shopifyProduct\.careGuide` holds the Shopify metafield `custom\.care_guide`: backfill it from Shopify/);
    // records Shopify can't give back are not marked for backfill
    assert.match(output, /\| `shopifySync` \| `shopify_sync` \| Gadget-managed \|/);
    assert.match(output, /\| `session` \| `session` \| session \| 1 roleList \| don't export/);
    // a custom model whose name starts with "shopify" still needs exporting
    assert.match(output, /\| `shopifyHelper` \| `shopify_helper` \| custom \| 1 string \| export from production \|/);
  });

  it("handles namespaced models and reserved table names", () => {
    assert.match(output, /\| `billing\/invoice` \| `billing_invoice` \| custom \|/);
    assert.match(output, /`billing\/invoice\.widget` belongs to `widget`/);
    // `create table user` is a syntax error in Postgres
    assert.match(output, /\| `user` \| `users` \| custom \|/);
  });

  it("reads the field options that change the column or index", () => {
    assert.match(output, /`widget\.sku` is unique per `shop`, ignoring case: add a unique index on `lower\(\.\.\.\)`/);
    assert.match(output, /`user\.email` is unique, ignoring case/);
    assert.match(output, /`billing\/invoice\.number` is unique: add a unique index \(/); // caseSensitive: true
    assert.match(output, /`billing\/invoice\.dueOn` \(dateTime without a time\): use `date`/);
    assert.match(output, /`billing\/invoice\.status` \(enum\) accepts values outside its options/);
    assert.match(output, /`widget\.manual` \(file\): [^\n]*private URLs expire after 3 hours/);
    assert.match(output, /`billing\/invoice\.receipt` \(file\): [^\n]*these URLs are public/);
    assert.match(output, /`api\/views\/widgetCount\.gelly`: rewrite as a SQL query or view/);
  });

  it("finds triggers, background jobs, and schedules in actions", () => {
    assert.match(output, /`models\/shopifyOrder\/actions\/create` \| not callable from the API; webhooks: orders\/create; checks record\.changed; shop tenancy check; has onSuccess \|/);
    assert.match(output, /`api\/models\/shopifyOrder\/actions\/create\.ts:12` enqueues `api\.notifyExternalSystem` with `queue`, `maxConcurrency`, `retries`, `id`/);
    assert.match(output, /`actions\/pruneAuditLogs`: `\[\{ every: "day", at: "02:00 UTC" \}\]`/);
    assert.match(output, /`actions\/pruneAuditLogs` \| not callable from the API; scheduled; timeoutMS 900000; calls Shopify \|/);
  });

  it("reports webhook filters from the TOML and from action triggers", () => {
    // framework 1.7 and later keep a filter on the subscription in shopify.app.toml
    assert.match(output, /- Webhook filter `financial_status:paid`: keep it on the new subscription/);
    // earlier versions, and models with metafield fields, keep it in the action's trigger. Quotes inside the filter survive
    assert.match(output, /`models\/shopifyProduct\/actions\/update`: `products\/update` \(shopifyFilter `vendor:"Nike Air" AND variants\.price:>=10\.00`: set it as the subscription's `filter`\)/);
    assert.match(output, /`models\/shopifyProduct\/actions\/update` \| not callable from the API; webhooks: products\/update; filters webhooks with shopifyFilter; shop tenancy check \|/);
    // an action without a filter gets no note
    assert.doesNotMatch(output, /shopifyOrder\/actions\/create`[^\n]*shopifyFilter/);
  });

  it("says where the Shopify API version and the belongsTo indexes go", () => {
    assert.match(output, /Shopify API version: `2026-04`\. Set the new app's `apiVersion` and the `\[webhooks\]` `api_version`/);
    assert.match(output, /### Relationships \([^\n]*index each of these columns/);
  });

  it("maps route files to paths", () => {
    assert.match(output, /`GET \/` from `api\/routes\/GET\.ts`/);
    assert.match(output, /`GET \/products\/:id` from `api\/routes\/products\/GET-\[id\]\.ts`/);
    assert.match(output, /`POST \/webhooks\/stripe`/);
    assert.match(output, /Route plugin `api\/routes\/\+scope\.ts`/);
  });

  it("lists roles, filters, frontend hooks, and environment variables", () => {
    // the fixture's permissions file is indented with tabs
    // Data export writes role keys, so a key that differs from the name is shown
    assert.match(output, /Roles: `shopify-app-users` \(key `Role-Shopify-App`\), `unauthenticated`/);
    assert.match(output, /Gelly filter: `accessControl\/filters\/shopify\/widget\.gelly`/);
    assert.match(output, /2 files import the Gadget client/);
    assert.match(output, /`useFindMany`: 1 uses/);
    assert.match(output, /`useFindOne`: 1 uses/); // from the older frontend/ folder
    assert.match(output, /`live: true`: 1 live queries/);
    assert.match(output, /`EXTERNAL_WEBHOOK_URL`: copy the value/);
    assert.match(output, /`STRIPE_SECRET`: copy the value/);
    assert.match(output, /`VITE_DEFAULT_NAME`: copy the value/);
    assert.match(output, /`GADGET_ENV`: set by Gadget/);
  });

  it("lists every extension with its type, and marks the ones that call the Gadget app", () => {
    assert.match(output, /## Shopify extensions \(references\/cutover\.md\)/);
    assert.match(output, /Copy every one of these into the new project before its first `shopify app deploy`/);
    // the setting's `type = "single_line_text_field"` is not the extension's type
    assert.match(output, /- `extensions\/checkout-banner`: `ui_extension`\. Calls Gadget in `extensions\/checkout-banner\/src\/Checkout\.tsx`\n/);
    // a Function and a theme block never call the app, and still have to move
    assert.match(output, /- `extensions\/order-discount`: `function`\n/);
    // theme app extensions keep `type` at the top level
    assert.match(output, /- `extensions\/product-badge`: `theme`\n/);
    assert.doesNotMatch(output, /single_line_text_field/);
  });
});

// Runs the script on an app made of these files
const apps: string[] = [];
after(() => apps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function inventory(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "gadget-inventory-"));
  apps.push(dir);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
}

describe("inventory.ts on what one app can hide", () => {
  it("counts Shopify fields in a v2 schema, where they are an object", () => {
    const schema = `export const schema = { type: "gadget/model-schema/v2", storageKey: "DataModel-Shopify-Product", fields: {}, shopify: { fields: { title: true, handle: { filterIndex: false } } } };`;
    const { stdout, status } = inventory({ "api/models/shopifyProduct/schema.gadget.ts": schema });
    assert.equal(status, 0);
    assert.match(stdout, /backfill the 2 Shopify fields from Shopify/);
  });

  it("finds enqueue calls in services, routes, and loaders, with their lines", () => {
    const call = `export const go = async ({ api }) => {\n  await api.enqueue(api.example, {}, { priority: "high" });\n};\n`;
    const { stdout } = inventory({
      "api/services/example.ts": call,
      "api/routes/POST-example.ts": call,
      "web/routes/_index.tsx": call.replace("api.enqueue", "context.api.enqueue"),
      "api/services/example.test.ts": call,
      "api/services/old.ts": `// await api.enqueue(api.retired)\n`,
    });
    for (const file of ["api/services/example.ts", "api/routes/POST-example.ts", "web/routes/_index.tsx"]) {
      assert.ok(stdout.includes(`\`${file}:2\` enqueues \`api.example\` with \`priority\``), file);
    }
    assert.doesNotMatch(stdout, /example\.test\.ts|api\.retired/);
  });

  it("tells a job id from an id in the action's input", () => {
    const { stdout } = inventory({
      "api/actions/a.ts": [
        `await api.enqueue(api.example, { id: "item" });`,
        `await api.enqueue(api.example, {}, { id: "job" });`,
        `await api.enqueue(api.example, { note: "a, b (c" }, { /* one at a time */ queue: { name: "q", maxConcurrency: 1 }, id });`,
        `await api.enqueue(api.example, {}, { queue: "id: x" });`,
      ].join("\n"),
    });
    assert.match(stdout, /a\.ts:1` enqueues `api\.example` with default options\n/);
    assert.match(stdout, /a\.ts:2` enqueues `api\.example` with `id`\n/);
    assert.match(stdout, /a\.ts:3` enqueues `api\.example` with `queue`, `maxConcurrency`, `id`\n/);
    assert.match(stdout, /a\.ts:4` enqueues `api\.example` with `queue`\n/);
  });

  it("reads through TypeScript casts", () => {
    const { stdout } = inventory({ "api/actions/a.ts": `await (api as any).enqueue((api as any).example, {}, { retries: 1 });\nawait api.enqueue(api.other as any);\n` });
    assert.match(stdout, /a\.ts:1` enqueues `api\.example` with `retries`\n/);
    assert.match(stdout, /a\.ts:2` enqueues `api\.other` with default options\n/);
    assert.doesNotMatch(stdout, /Check these by hand/);
  });

  it("asks for a check by hand when the action or the options are chosen at run time", () => {
    const { stdout, status } = inventory({
      "api/services/dispatch.ts": `await api.enqueue(api[task], {}, options);\nawait api.enqueue(api.example, {}, { ...defaults, id: "job" });\n`,
    });
    assert.equal(status, 0);
    assert.match(stdout, /dispatch\.ts:1` enqueues an action chosen at run time, `api\[task\]`, with options the code builds: `options`/);
    assert.match(stdout, /- `api\/services\/dispatch\.ts:1` picks the action to enqueue at run time/);
    assert.match(stdout, /- `api\/services\/dispatch\.ts:1` builds its enqueue options in code/);
    assert.match(stdout, /- `api\/services\/dispatch\.ts:2` builds its enqueue options in code/);
  });

  it("doesn't report an empty scheduler list as a schedule", () => {
    const action = (scheduler: string) => `export const run = async () => {};\nexport const options = { triggers: { scheduler: ${scheduler} } };\n`;
    const { stdout } = inventory({
      "api/actions/off.ts": action("[]"),
      "api/actions/commented.ts": action(`[\n// { every: "day" },\n]`),
      "api/actions/on.ts": action(`[{ every: "day" }]`),
    });
    const scheduled = stdout.split("### Scheduled actions")[1].split("###")[0];
    assert.match(scheduled, /actions\/on/);
    assert.doesNotMatch(scheduled, /actions\/(off|commented)/);
    assert.match(stdout, /`actions\/off` \| has an empty scheduler list, so no schedule runs it \|/);
  });

  it("flags extension requests to an address the file doesn't spell out", () => {
    const { stdout } = inventory({
      "api/actions/a.ts": "",
      "extensions/upsell/shopify.extension.toml": `type = "ui_extension"\n`,
      "extensions/upsell/src/generated.js": `import { API_ROOT } from "./config.generated";\nfetch(\`\${API_ROOT}/api/graphql\`, options);\n`,
      "extensions/upsell/src/proxy.js": `fetch("/apps/my-app/offers");\n`,
      "extensions/upsell/src/shopify.js": `fetch("shopify:admin/api/graphql.json", options);\n`,
      "extensions/upsell/src/other.js": `fetch(\`https://api.example.com/items/\${id}\`);\n`,
      "extensions/shared/format.js": `export const format = (x) => x;\n`,
    });
    assert.match(stdout, /`extensions\/upsell`: `ui_extension`\. May call Gadget in `extensions\/upsell\/src\/generated\.js`, `extensions\/upsell\/src\/proxy\.js`\n/);
    assert.match(stdout, /- `extensions\/upsell\/src\/generated\.js` sends a request to an address the file doesn't spell out/);
    assert.match(stdout, /`extensions\/shared`: shared code, not an extension/);
  });
});

describe("inventory.ts when it can't read the app", () => {
  it("says a complete inventory is complete", () => {
    assert.match(output, /## Completeness\n\nEvery file the script looks for was read/);
  });

  it("exits 1 and names a model schema it can't load, and still reports the rest", () => {
    const { stdout, stderr, status } = inventory({
      "api/models/broken/schema.gadget.ts": "export const schema = {",
      "api/models/widget/schema.gadget.ts": `export const schema = { storageKey: "w", fields: { name: { type: "string" } } };`,
    });
    assert.equal(status, 1);
    assert.match(stdout, /\*\*Incomplete\.\*\*[^\n]*\n\n- could not load `api\/models\/broken\/schema\.gadget\.ts`/);
    assert.match(stderr, /Incomplete inventory:\n- could not load `api\/models\/broken/);
    assert.match(stdout, /\| `widget` \| `widget` \| custom \| 1 string \|/);
  });

  it("exits 1 on a permissions file it can't load, and calls the roles unknown", () => {
    const { stdout, status } = inventory({ "api/actions/a.ts": "", "accessControl/permissions.gadget.ts": "export const permissions = {" });
    assert.equal(status, 1);
    assert.match(stdout, /Custom roles are unknown/);
    assert.doesNotMatch(stdout, /No custom roles found/);
  });

  it("exits 2 with no report when the directory is empty or missing", () => {
    const empty = inventory({});
    assert.equal(empty.status, 2);
    assert.equal(empty.stdout, "");
    assert.match(empty.stderr, /No Gadget app found/);
    const missing = spawnSync(process.execPath, [script, join(tmpdir(), "no-such-gadget-app")], { encoding: "utf8" });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /ENOENT/);
  });
});
