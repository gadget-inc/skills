// Run with: node --test "tests/**/*.test.ts"
// Each test writes a small Gadget app to a temporary directory and runs inventory.ts on it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

const script = fileURLToPath(new URL("../../skills/gadget/gadget-migration/scripts/inventory.ts", import.meta.url));
const created: string[] = [];
after(() => created.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const SETTINGS = 'export const settings = { type: "gadget/settings/v1", frameworkVersion: "v1.7.0", plugins: { connections: { shopify: { apiVersion: "2026-04" } } } };\n';
const PERMISSIONS = 'export const permissions = { type: "gadget/permissions/v1", roles: { unauthenticated: { storageKey: "unauthenticated" } } };\n';

function write(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "inventory-"));
  created.push(dir);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status, stdout, stderr };
}

// A complete app plus the given files, so a run exits 0 unless one of the files is the problem
const inventory = (files: Record<string, string>) => run(write({ "settings.gadget.ts": SETTINGS, "accessControl/permissions.gadget.ts": PERMISSIONS, ...files }));

// The text of one "## " or "### " section
const section = (output: string, title: string) => output.split(/^(?=##+ )/m).find((part) => part.startsWith(`## ${title}`) || part.startsWith(`### ${title}`)) ?? "";

const action = (body: string, options = "") => `export const run: ActionRun = async ({ api, config, connections }) => {\n${body}\n};\n${options}`;

describe("merchant reads in the migration inventory", () => {
  const path = "accessControl/filters/shopify/ticket.gelly";
  const model = "billing/ticket";
  const report = (read?: unknown, defaultRead = false) => {
    const role = {
      storageKey: "Role-Shopify-App",
      default: { read: defaultRead },
      models: { [model]: { read, actions: { update: { filter: path } } } },
    };
    const roles = { "shopify-app-users": role, operator: { models: { [model]: { read: { filter: path } } } } };
    const { stdout, status } = inventory({
      "api/models/(group)/billing/ticket/schema.gadget.ts": "export const schema = { fields: {} };",
      "accessControl/permissions.gadget.ts": `export const permissions = ${JSON.stringify({ roles })};`,
      [path]: "filter ($session: Session) on Ticket [ where shopId == $session.shopId ]",
    });
    assert.equal(status, 0);
    return section(stdout, "Merchant reads");
  };

  it("requires the merchant read grant even with a matching action and another role's read filter", () => {
    const missing = report();
    assert.match(missing, /`billing\/ticket` has no read grant/);
    assert.match(missing, /ticket\.gelly` is unused by merchant reads/);
    const scoped = report({ filter: path });
    assert.match(scoped, /`billing\/ticket` reads through `accessControl\/filters\/shopify\/ticket.gelly`/);
    assert.doesNotMatch(scoped, /no read grant|unused by merchant reads/);
  });

  it("distinguishes defaults, denials, unrestricted reads and unresolved filters", () => {
    assert.match(report(undefined, true), /default read/);
    assert.match(report(false, true), /no read grant/);
    assert.match(report(true), /unfiltered reads/);
    assert.match(report({ filter: null }), /no source path/);
    assert.match(report({ filter: "missing.gelly" }), /missing read filter `missing.gelly`/);
  });

  it("flags a missing Shopify role only for Shopify apps", () => {
    assert.match(inventory({}).stdout, /no `shopify-app-users` role/);
    assert.doesNotMatch(inventory({ "settings.gadget.ts": "export const settings = {};" }).stdout, /Merchant reads/);
  });
});

describe("inventory.ts reads the Shopify fields of a model", () => {
  it("counts fields listed as an object, leaving out the ones set to false", () => {
    const { stdout } = inventory({
      "api/models/shopifyProduct/schema.gadget.ts": `export const schema = { type: "gadget/model-schema/v1", storageKey: "DataModel-Shopify-Product", fields: {}, shopify: { fields: { title: true, handle: { filterIndex: false, searchIndex: false }, vendor: false } } };`,
    });
    assert.match(stdout, /backfill the 2 Shopify fields from Shopify/);
    assert.doesNotMatch(stdout, /undefined/);
  });

  it("keeps order history for models synced through an order, its line items, returns or edits", () => {
    const children = [
      "shopifyDuty", "shopifyExchangeLineItem", "shopifyPaymentSchedule", "shopifyPaymentTerms",
      "shopifyRequestedOrderEdit", "shopifyRequestedOrderEditLineItem", "shopifyShippingLine",
    ];
    const independent = ["shopifyFulfillmentService", "shopifyPaymentsAccount", "shopifyDraftOrderLineItem"];
    const files: Record<string, string> = {};
    for (const model of [...children, ...independent]) {
      files[`api/models/${model}/schema.gadget.ts`] =
        `export const schema = { type: "gadget/model-schema/v1", fields: {}, shopify: { fields: ["shop"] } };`;
    }
    const { stdout } = inventory(files);
    const row = (model: string) => stdout.split("\n").find((line) => line.startsWith("| `" + model + "` |")) ?? "";
    for (const model of children) assert.match(row(model), /export every field.*read_all_orders/, model);
    for (const model of independent) assert.match(row(model), /backfill .*nothing to export/, model);
  });

  it("drops a folder in parentheses from the model's name", () => {
    const { stdout } = inventory({ "api/models/(billing)/invoice/schema.gadget.ts": `export const schema = { type: "gadget/model-schema/v1", fields: { number: { type: "string" } } };` });
    assert.match(stdout, /\| `invoice` \| `invoice` \| custom \|/);
  });
});

describe("inventory.ts reports page sizes for review", () => {
  it("finds a literal limit in a helper and distinguishes an explicitly sorted paginated read", () => {
    const { status, stdout } = inventory({
      "api/models/product/utils.ts": `// api.tag.findMany({ first: 999 })
        const tags = await api.allowedTag.findMany({ first: 250 });
        let page = await api.internal.product.findMany({ first: 30, sort: { id: "Ascending" } });
        while (page.hasNextPage) page = await page.nextPage();`,
    });
    assert.equal(status, 0);
    const pages = section(stdout, "Query page sizes");
    assert.match(pages, /api\/models\/product\/utils\.ts:2.*api\.allowedTag\.findMany.*first: 250.*no explicit sort/);
    assert.match(pages, /utils\.ts:3.*api\.internal\.product\.findMany.*first: 30/);
    assert.doesNotMatch(pages, /999|first: 30.*no explicit sort/);
  });

  it("ignores nested values, spreads, strings and unrelated clients", () => {
    const { stdout } = inventory({
      "api/helper.ts": `api.x.findMany({ filter: { first: 3 } });
        api.y.findMany({ first: 2, ...options });
        const text = "api.x.findMany({ first: 100 })";
        other.model.findMany({ first: 25 });`,
    });
    assert.equal(section(stdout, "Query page sizes"), "");
  });
});

describe("inventory.ts finds api.enqueue calls", () => {
  it("in routes, shared code, and frontend files, with the file and line", () => {
    const call = "await api.enqueue(api.example, {});";
    const { stdout } = inventory({
      "api/actions/example.ts": action(call),
      "api/routes/POST-example.ts": `export default async ({ api }) => { ${call} };`,
      "api/services/example.ts": `import { api } from "gadget-server";\nexport async function later() {\n  ${call}\n}`,
      "api/models/widget/helper.ts": `export const later = async (api) => { ${call} };`,
      "web/routes/example.tsx": `import { api } from "../api";\nexport const later = async () => { ${call} };`,
      "lib/example.ts": `export const later = async (api) => { ${call} };`,
    });
    const jobs = section(stdout, "Background jobs");
    for (const place of ["api/actions/example.ts:2", "api/routes/POST-example.ts:1", "api/services/example.ts:3", "api/models/widget/helper.ts:1", "web/routes/example.tsx:2", "lib/example.ts:1"]) {
      assert.ok(jobs.includes(`- \`${place}\` enqueues \`api.example\` with default options`), place);
    }
  });

  it("written over two lines, with type arguments, through optional chaining, or destructured", () => {
    const { stdout } = inventory({
      "api/actions/example.ts": action(`
  await api
    .enqueue(api.newline, {});
  await api.enqueue<typeof api.generic>(api.generic, {});
  await api?.enqueue(api.optional, {});
  await api.actAsSession.enqueue(api.asSession, {});
  await (api as any).enqueue((api as any)["quoted"], {});
  const { enqueue } = api;
  await enqueue(api.destructured, {});`),
      "api/actions/renamed.ts": action("const { enqueue: later } = api;\nawait later(api.renamed, {});"),
    });
    for (const target of ["newline", "generic", "optional", "asSession", "quoted", "destructured", "renamed"]) assert.match(stdout, new RegExp(`enqueues \`api\\.${target}\` with default options`));
  });

  it("but not in comments, strings, or another library's queue", () => {
    const { stdout } = inventory({
      "api/actions/example.ts": action(`
  // await api.enqueue(api.commented, {});
  const help = "api.enqueue(api.quoted, {})";
  await queue.enqueue({ id: 1 });
  await enqueue(job);`),
    });
    assert.match(section(stdout, "Background jobs"), /none found/);
  });

  it("and reads their options", () => {
    const { stdout } = inventory({
      "api/actions/example.ts": action(`
  await api.enqueue(api.shorthand, {}, { queue, retries, id });
  await api.enqueue(api.variable, {}, options);
  await api.enqueue(api.spread, {}, { ...shared, priority: "high" });
  await api.enqueue(api.called, {}, getOptions());
  await api.enqueue(api.nested, {}, { id: \`a-\${{ queue: 1 }.queue}\` });
  await api.enqueue(api.named, {}, { queue: { name: "external", maxConcurrency: 2 } });
  await api.enqueue(api.shop, {}, { shopifyShop: "1" });
  await api.enqueue(api[task], {});`),
    });
    const jobs = section(stdout, "Background jobs");
    assert.match(jobs, /`api\.shorthand` with `queue`, `retries`, `id`/);
    assert.match(jobs, /`api\.variable` with options from `options`: check them by hand/);
    assert.match(jobs, /`api\.spread` with `priority` and options from `\.\.\.shared`: check them by hand/);
    assert.match(jobs, /`api\.called` with options from `getOptions\(\)`: check them by hand/);
    assert.match(jobs, /`api\.nested` with `id`\n/);
    assert.match(jobs, /`api\.named` with `queue`, `maxConcurrency` on queue `external`/);
    assert.match(jobs, /`api\.shop` with `shopifyShop`/);
    assert.match(jobs, /an action chosen while running, `api\[task\]`: check by hand/);
  });
});

describe("inventory.ts reads action options", () => {
  it("skips an empty or commented-out schedule, and follows a shared constant", () => {
    const { stdout } = inventory({
      "api/actions/empty.ts": action("", "export const options: ActionOptions = { triggers: { scheduler: [] } };"),
      "api/actions/commented.ts": action("", 'export const options: ActionOptions = {\n  triggers: {\n    api: true,\n    // scheduler: [{ every: "day", at: "10:00 UTC" }],\n  },\n};'),
      "api/actions/shared.ts": `const shared = { triggers: { scheduler: [{ cron: "0 1 * * *" }] } };\n${action("", "export const options: ActionOptions = shared;")}`,
      "api/actions/imported.ts": `import { nightly } from "../lib/schedules";\n${action("", "export const options: ActionOptions = { triggers: { scheduler: nightly } };")}`,
      "api/actions/unknown.ts": `import { shared } from "../lib/options";\n${action("", "export const options: ActionOptions = shared;")}`,
    });
    const scheduled = section(stdout, "Scheduled actions");
    assert.doesNotMatch(scheduled, /actions\/(empty|commented)/);
    assert.match(stdout, /`actions\/empty` \| its scheduler is empty/);
    assert.match(stdout, /`actions\/commented` \| API only/);
    assert.match(scheduled, /`actions\/shared`: `\[\{ cron: "0 1 \* \* \*" \}\]`/);
    assert.match(scheduled, /`actions\/imported`: set by `nightly`, so check the schedule by hand/);
    assert.match(stdout, /`actions\/unknown` \| \*\*check by hand\*\*: its options come from `shared`/);
  });

  it("reads topics in single quotes, BigCommerce topics, and the auth triggers", () => {
    const { stdout } = inventory({
      "api/actions/single.js": `export const run = async () => {};\nexport const options = { triggers: { shopify: { webhooks: ['products/create'] } } };`,
      "api/actions/store.ts": action("", 'export const options: ActionOptions = { triggers: { bigcommerce: { webhooks: ["store/product/created"] } } };'),
      "api/models/user/actions/signUp.ts": action("", "export const options: ActionOptions = { triggers: { googleOAuthSignUp: true, emailSignUp: true, emailSignIn: false } };"),
    });
    assert.match(section(stdout, "Actions triggered by Shopify webhooks"), /`actions\/single`: `products\/create`/);
    assert.match(section(stdout, "Actions triggered by BigCommerce webhooks"), /`actions\/store`: `store\/product\/created`/);
    assert.match(stdout, /`models\/user\/actions\/signUp` \| runs on `googleOAuthSignUp`, `emailSignUp` \|/);
  });

  it("works out a timeout written as a calculation", () => {
    const { stdout } = inventory({
      "api/actions/sum.ts": action("", "export const options: ActionOptions = { timeoutMS: 15 * 60 * 1000 };"),
      "api/actions/named.ts": action("", "export const options: ActionOptions = { timeoutMS: MAX_TIMEOUT };"),
    });
    assert.match(stdout, /`actions\/sum` \| timeoutMS 900000 \|/);
    assert.match(stdout, /`actions\/named` \| timeoutMS `MAX_TIMEOUT` \|/);
  });

  it("lists boot plugins, and paths with optional or hyphenated parameters", () => {
    const { stdout } = inventory({
      "api/boot/tracing.ts": "export default async (server) => {};",
      "api/routes/GET-[[page]].ts": "export default async () => {};",
      "api/routes/[shop-id]/GET.ts": "export default async () => {};",
    });
    assert.match(section(stdout, "Boot plugins"), /`api\/boot\/tracing\.ts`/);
    assert.match(stdout, /`GET \/:page\?` from/);
    assert.match(stdout, /`GET \/:shop-id` from/);
  });
});

describe("inventory.ts reads configuration", () => {
  it("reads single quotes and inline tables in shopify.app.toml, and ignores comments", () => {
    const { stdout } = inventory({
      "shopify.app.toml": `application_url = 'https://my-app.gadget.app'\n[access_scopes]\n# read_all_orders needs Shopify's approval\nscopes = 'read_orders'\n[webhooks]\napi_version = "2026-04"\nsubscriptions = [{ topics = ['orders/create'], uri = '/hooks' }]\n`,
      "api/models/shopifyOrder/schema.gadget.ts": `export const schema = { type: "gadget/model-schema/v1", storageKey: "DataModel-Shopify-Order", fields: {}, shopify: { fields: ["name"] } };`,
    });
    assert.match(stdout, /Webhook topics \(1\): `orders\/create`/);
    assert.match(stdout, /Webhook URIs to change at cutover: `\/hooks`/);
    assert.match(stdout, /Access scopes: `read_orders`/);
    // the scope is only in a comment, so a backfill still stops at 60 days
    assert.match(stdout, /\| `shopifyOrder` .* export every field: without `read_all_orders`/);
  });

  it("prints the Shopify scopes in settings.gadget.ts, and not Google's", () => {
    const { stdout } = inventory({
      "settings.gadget.ts": `export const settings = { frameworkVersion: 'v1.6.0', plugins: { connections: { shopify: { apiVersion: '2026-01', scopes: ['read_products', 'write_orders'] } }, authentications: { methods: { googleOAuth: { scopes: ["email", "profile"] } } } } };`,
    });
    assert.match(stdout, /Framework version: `v1\.6\.0`/);
    assert.match(stdout, /Shopify API version: `2026-01`/);
    assert.match(stdout, /Shopify access scopes in `settings\.gadget\.ts`: `read_products,write_orders`/);
    assert.doesNotMatch(stdout, /profile/);
  });

  it("finds every way of reading an environment variable", () => {
    const { stdout } = inventory({
      "api/actions/example.ts": action('const { A_KEY, B_KEY: b, C_KEY = "x" } = process.env;\nconst d = process.env["D_KEY"] ?? process.env.lowerKey ?? config.E_KEY;\nconst f = process.env[name];'),
      "web/main.tsx": "export const id = process.env.GADGET_PUBLIC_TRACKING_ID ?? process.env.GADGET_PUBLIC_APP_ENV;\nexport const dev = import.meta.env.DEV;",
      "vite.config.mts": "export default { base: process.env.CDN_URL };",
    });
    const env = section(stdout, "Environment variables");
    for (const name of ["A_KEY", "B_KEY", "C_KEY", "D_KEY", "E_KEY", "lowerKey", "CDN_URL"]) assert.match(env, new RegExp(`\`${name}\`: copy the value`));
    assert.match(env, /`GADGET_PUBLIC_APP_ENV`: set by Gadget/);
    assert.match(env, /`GADGET_PUBLIC_TRACKING_ID`: your own variable/);
    assert.match(env, /name is chosen while running[^\n]*`api\/actions\/example\.ts:4` \(`name`\)/);
    assert.doesNotMatch(env, /`DEV`/);
  });

  it("counts frontend files that import the client through an alias, and only real uses", () => {
    const { stdout } = inventory({
      "web/a.tsx": 'import { api } from "@/api";\nexport const load = () => api.widget.findMany({ live: true });',
      "web/b.tsx": 'import { SignedIn, useFindMany } from "@gadgetinc/react";\n// useFindMany({ live: true })\nexport default () => (\n  <SignedIn>\n    <p>Hi</p>\n  </SignedIn>\n);',
    });
    const frontend = section(stdout, "Frontend");
    assert.match(frontend, /2 files import the Gadget client/);
    assert.match(frontend, /`SignedIn`: 1 uses/);
    assert.match(frontend, /`live: true`: 1 live queries/);
    assert.doesNotMatch(frontend, /useFindMany/);
  });
});

describe("inventory.ts lists extensions", () => {
  const toml = "[[extensions]]\nname = 'Checkout'\ntype = 'ui_extension' # checkout\n";

  it("separates shared code, and names requests it can't place", () => {
    const { stdout } = inventory({
      "extensions/checkout/shopify.extension.toml": toml,
      "extensions/checkout/src/index.jsx": 'import { API_ROOT } from "../../shared/util";\nexport const load = () => fetch(`${API_ROOT}/api/graphql`);\nexport const shop = () => fetch("shopify:admin/api/graphql.json");',
      "extensions/checkout/dist/index.js": 'fetch("https://my-app.gadget.app/x");',
      "extensions/shared/util.ts": 'export const API_ROOT = "https://my-app.gadget.app";',
      "extensions/reviews/shopify.extension.toml": 'type = "theme"\n',
      "extensions/reviews/assets/reviews.js": 'fetch("/apps/reviews/list");',
    });
    const extensions = section(stdout, "Shopify extensions");
    assert.match(extensions, /`extensions\/checkout`: `ui_extension`\. Check by hand whether these requests go to the app: `extensions\/checkout\/src\/index\.jsx:2` \([^)]*\)\n/);
    assert.match(extensions, /`extensions\/reviews`: `theme`\. Calls an app proxy in `extensions\/reviews\/assets\/reviews\.js`/);
    assert.doesNotMatch(extensions, /extensions\/shared/);
    assert.match(section(stdout, "Other folders in `extensions`"), /`extensions\/shared`: [^\n]*Calls Gadget in `extensions\/shared\/util\.ts`/);
  });
});

describe("inventory.ts says when it is incomplete", () => {
  const model = 'export const schema = { type: "gadget/model-schema/v1", fields: { name: { type: "string" } } };';

  it("exits 0 and says so when every file loaded", () => {
    const { status, stdout, stderr } = inventory({ "api/models/widget/schema.gadget.ts": model });
    assert.equal(status, 0);
    assert.equal(stderr, "");
    assert.match(section(stdout, "Completeness"), /Every model and the permissions file loaded/);
  });

  it("exits 1 and names a model it could not load, before anything else", () => {
    const { status, stdout, stderr } = inventory({
      "api/models/shopifyOrder/schema.gadget.ts": "export const schema = { fields: { ;",
      "api/models/shopifyOrder/actions/create.ts": action(""),
    });
    assert.equal(status, 1);
    assert.match(section(stdout, "Completeness"), /This inventory is incomplete[\s\S]*`api\/models\/shopifyOrder\/schema\.gadget\.ts`: could not load the model/);
    assert.ok(stdout.indexOf("## Completeness") < stdout.indexOf("## App settings"));
    assert.match(stderr, /api\/models\/shopifyOrder\/schema\.gadget\.ts/);
    // whether Shopify runs this action depends on the schema
    assert.match(stdout, /`models\/shopifyOrder\/actions\/create` \| \*\*check by hand\*\*: its model could not be loaded/);
  });

  it("says roles are unknown when the permissions file is broken or missing", () => {
    const broken = inventory({ "accessControl/permissions.gadget.ts": "export const permissions = {" });
    const missing = run(write({ "settings.gadget.ts": SETTINGS, "api/models/widget/schema.gadget.ts": model }));
    for (const { status, stdout } of [broken, missing]) {
      assert.equal(status, 1);
      assert.match(stdout, /Roles unknown/);
      assert.match(stdout, /Custom roles[^\n]*unknown/);
      assert.doesNotMatch(stdout, /No custom roles found/);
    }
  });

  it("exits 1 when shopify.app.toml can't be read", () => {
    const { status, stdout } = inventory({ "shopify.app.toml": "scopes = \n" });
    assert.equal(status, 1);
    assert.match(section(stdout, "Completeness"), /`shopify\.app\.toml`: could not read the TOML/);
  });

  it("reads files with Windows line endings", () => {
    const { status, stdout } = inventory({
      "shopify.app.toml": '[webhooks]\r\napi_version = "2026-04"\r\n\r\n[[webhooks.subscriptions]]\r\ntopics = [ "orders/create" ]\r\nuri = "/hooks"\r\nfilter = "status:paid"\r\n',
      "api/actions/example.ts": action("  // a note\r\n  await api.enqueue(api.example, {});").replace(/\r?\n/g, "\r\n"),
    });
    assert.equal(status, 0);
    assert.match(stdout, /Webhook filter `status:paid`/);
    assert.match(stdout, /`api\/actions\/example\.ts:3` enqueues `api\.example`/);
  });

  it("reads an action or route folder named build or dist", () => {
    const { stdout } = inventory({
      "api/actions/build/start.ts": action("await api.enqueue(api.fromBuild, {});"),
      "api/routes/dist/GET-status.ts": "export default async () => {};",
      "build/server.js": "api.enqueue(api.compiled, {});",
      ".direnv/tool.js": "api.enqueue(api.fromTool, {});",
    });
    assert.match(stdout, /`api\.fromBuild`/);
    assert.match(stdout, /`GET \/dist\/status`/);
    assert.doesNotMatch(stdout, /compiled|fromTool/);
  });
});

describe("inventory.ts checks its arguments", () => {
  it("prints its usage with --help", () => {
    const { status, stdout } = run("--help");
    assert.equal(status, 0);
    assert.match(stdout, /^Usage: node inventory\.ts/);
  });

  it("exits 2 with nothing on stdout when it can't run", () => {
    const empty = write({ "package.json": "{}" });
    for (const [args, message] of [
      [["--json"], /Unknown option --json/],
      [[empty, empty], /Expected one directory, got 2/],
      [[join(empty, "missing")], /does not exist/],
      [[join(empty, "package.json")], /is not a directory/],
      [[empty], /isn't a Gadget app/],
    ] as [string[], RegExp][]) {
      const { status, stdout, stderr } = run(...args);
      assert.equal(status, 2, args.join(" "));
      assert.equal(stdout, "");
      assert.match(stderr, message);
    }
  });
});
