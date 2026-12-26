#!/usr/bin/env node
// Lists everything in a Gadget app that a move to another platform has to replace.
//
// Usage, from a directory created by `ggt pull` (Node 22.18+ or 23.6+, no dependencies):
//   node path/to/inventory.ts . > MIGRATION_INVENTORY.md
//
// Exits 1 when it could not read part of the app, and 2 when the directory holds no Gadget app. The
// report's "Completeness" section, and stderr, say what is missing.
//
// It reads files only. Model schemas are loaded by stripping their TypeScript types; action,
// route, and frontend files are scanned as text, so treat the counts as a checklist to confirm,
// not as a parse of your code.

import { readdir, readFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import { join, relative, sep } from "node:path";

const root = process.argv[2] ?? ".";
// stripTypeScriptTypes prints an ExperimentalWarning on every Node version that has it
process.removeAllListeners("warning");
const SKIP_DIRS = new Set(["node_modules", ".gadget", ".git", "build", "dist", ".react-router", ".cache"]);

// what the script could not read: a section it covers is unknown, not empty
const problems: string[] = [];
// what it read but could not work out from the text
const checkByHand: string[] = [];
const firstLine = (error: unknown) => (error as Error).message.split("\n")[0];

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    problems.push(`could not list \`${dir}\`: ${firstLine(error)}`);
    return [];
  });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) files.push(...(await walk(join(dir, entry.name))));
    } else {
      files.push(join(dir, entry.name));
    }
  }
  return files;
}

const files = (await walk(root)).map((file) => relative(root, file).split(sep).join("/"));
if (!files.some((file) => file.startsWith("api/"))) {
  console.error(`No Gadget app found in ${root}: it has no files under api/. ${problems.join("; ") || "Run this from the directory ggt pull created"}.`);
  process.exit(2);
}
const read = (file: string) => readFile(join(root, file), "utf8");
const isCode = (file: string) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file);
const isTest = (file: string) => /\.(test|spec)\./.test(file);

// Returns the text of the balanced (...) or {...} starting at `open`, ignoring brackets inside strings
// and comments. Regex literals aren't recognized, so a quote inside one can throw it off.
function balanced(text: string, open: number): string {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (pairs[char]) stack.push(pairs[char]);
    else if (char === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

// Splits the inside of a balanced (...), [...], or {...} at its top-level commas, without comments
function parts(group: string): string[] {
  const found: string[] = [];
  let current = "";
  for (let i = 1; i < group.length - 1; i++) {
    const char = group[i];
    if (char === "/" && (group[i + 1] === "/" || group[i + 1] === "*")) {
      const end = group[i + 1] === "/" ? group.indexOf("\n", i) : group.indexOf("*/", i + 2) + 1;
      i = end <= 0 ? group.length : end;
    } else if ("([{".includes(char)) {
      const inner = balanced(group, i);
      current += inner;
      i += inner.length - 1;
    } else if (char === '"' || char === "'" || char === "`") {
      const start = i++;
      while (i < group.length && group[i] !== char) i += group[i] === "\\" ? 2 : 1;
      current += group.slice(start, i + 1);
    } else if (char === ",") {
      found.push(current.trim());
      current = "";
    } else current += char;
  }
  return [...found, current.trim()].filter(Boolean);
}

// The keys an object literal sets, or null when something else, such as a variable or a spread, sets them
function literalKeys(source: string): string[] | null {
  if (!source.startsWith("{")) return null;
  const keys = parts(source).map((part) => /^["']?(\w+)["']?\s*(?:$|[:(])/.exec(part)?.[1]);
  return keys.every((key) => key !== undefined) ? (keys as string[]) : null;
}

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;
const isCommentedOut = (text: string, index: number) => /^\s*(\/\/|\/?\*)/.test(text.slice(text.lastIndexOf("\n", index - 1) + 1, index));

function objectAfter(text: string, pattern: RegExp): string | null {
  const match = pattern.exec(text);
  if (!match) return null;
  const open = text.indexOf("{", match.index + match[0].length - 1);
  return open === -1 ? null : balanced(text, open);
}

// Loads a metadata file such as schema.gadget.ts or permissions.gadget.ts and returns one export.
// These files normally import only types, which stripping removes. Any other import is dropped.
async function loadExport(file: string, name: string): Promise<any> {
  let source = await read(file);
  const strip = (nodeModule as any).stripTypeScriptTypes;
  if (file.endsWith(".ts") && typeof strip === "function") source = strip(source);
  else if (file.endsWith(".ts")) source = source.replace(/:\s*Gadget\w+\b/g, "");
  source = source.replace(/^\s*import\b[^"'`]*?\bfrom\s*["'][^"']+["'];?/gm, "").replace(/^\s*import\s*["'][^"']+["'];?/gm, "");
  const module = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  if (!module[name] || typeof module[name] !== "object") throw new Error(`no \`${name}\` export found`);
  return module[name];
}

const out: string[] = [];
const say = (line = "") => out.push(line);
const list = (items: string[]) => (items.length ? items.map((item) => `- ${item}`).forEach((line) => say(line)) : say("- none found"));

// ---------------------------------------------------------------- settings and Shopify config
const settingsFile = files.find((file) => /^settings\.gadget\.(ts|js)$/.test(file));
const settings = settingsFile ? await read(settingsFile) : "";
const tomlFiles = files.filter((file) => /^shopify\.app(\.[\w-]+)?\.toml$/.test(file));

say(`# Migration inventory`);
say();
say(`Generated from \`${root}\` by the gadget-migration skill. Each section names the reference that covers it.`);
say();
// the Completeness section goes here once every other section has run
const completenessAt = out.length;
say(`## App settings`);
say();
list(
  [
    settings.match(/frameworkVersion:\s*"([^"]+)"/)?.[1] && `Framework version: \`${settings.match(/frameworkVersion:\s*"([^"]+)"/)![1]}\``,
    settings.match(/apiVersion:\s*"([^"]+)"/)?.[1] &&
      `Shopify API version: \`${settings.match(/apiVersion:\s*"([^"]+)"/)![1]}\`. Set the new app's \`apiVersion\` and the \`[webhooks]\` \`api_version\` in its \`shopify.app.toml\` to the same version`,
    /shopify\s*:/.test(settings) && "Shopify connection (see references/shopify-tokens.md and references/shopify-webhooks.md)",
    /emailPassword/.test(settings) && "Email and password sign-in (see references/users-and-auth.md)",
    /google(OAuth)?\s*:/.test(settings) && "Google sign-in (see references/users-and-auth.md)",
    /bigcommerce\s*:/i.test(settings) && "BigCommerce connection (see references/bigcommerce.md)",
    /openai\s*:/i.test(settings) && "OpenAI connection (see references/other-connections.md)",
    /chatgpt\s*:/i.test(settings) && "ChatGPT connection: Gadget runs the OAuth server for it (see references/other-connections.md)",
    /sentry\s*:/i.test(settings) && "Sentry connection (see references/other-connections.md)",
    /customerAuthenticationEnabled\s*:\s*true/.test(settings) && "Shopify customer account sign-in is on: customers reach the app with Shopify session tokens (see references/shopify-signatures.md)",
    settings && !/shopify\s*:/.test(settings) && "No Shopify connection: start from references/non-shopify-apps.md",
    ...tomlFiles.map((file) => `Shopify app config: \`${file}\``),
  ].filter(Boolean) as string[]
);
say();

for (const file of tomlFiles) {
  const toml = await read(file);
  const topics = [...toml.matchAll(/(?<![\w])topics\s*=\s*\[([^\]]*)\]/g)].flatMap((match) => [...match[1].matchAll(/"([^"]+)"/g)].map((topic) => topic[1]));
  const compliance = [...toml.matchAll(/compliance_topics\s*=\s*\[([^\]]*)\]/g)].flatMap((match) => [...match[1].matchAll(/"([^"]+)"/g)].map((topic) => topic[1]));
  const uris = [...new Set([...toml.matchAll(/uri\s*=\s*"([^"]+)"/g)].map((match) => match[1]))];
  say(`### \`${file}\``);
  say();
  list(
    [
      `Webhook topics (${topics.length}): ${topics.map((topic) => `\`${topic}\``).join(", ") || "none"}`,
      compliance.length ? `Compliance topics: ${compliance.map((topic) => `\`${topic}\``).join(", ")}` : "",
      uris.length ? `Webhook URIs to change at cutover: ${uris.map((uri) => `\`${uri}\``).join(", ")}` : "",
      /include_fields/.test(toml) ? "Some subscriptions use `include_fields`: keep `updated_at` in each list" : "",
      ...[...toml.matchAll(/^\s*filter\s*=\s*"((?:[^"\\]|\\.)*)"/gm)].map((match) => `Webhook filter \`${match[1].replace(/\\"/g, '"')}\`: keep it on the new subscription`),
      /\[app_proxy\]/.test(toml) ? "App proxy configured: change its `url` at cutover (see references/shopify-signatures.md)" : "",
      toml.match(/application_url\s*=\s*"([^"]+)"/) ? `application_url: \`${toml.match(/application_url\s*=\s*"([^"]+)"/)![1]}\`` : "",
      toml.match(/scopes\s*=\s*"([^"]*)"/) ? `Access scopes: \`${toml.match(/scopes\s*=\s*"([^"]*)"/)![1]}\`` : "",
    ].filter(Boolean)
  );
  say();
}

// ---------------------------------------------------------------- models
const NEEDS_CARE: Record<string, string> = {
  password: "bcrypt hash: import into a sign-in provider (references/users-and-auth.md)",
  encryptedString: "decrypted on read: re-encrypt on the new platform (references/data-export.md)",
  computed: "Gelly: rewrite as a SQL view or query (references/schema-mapping.md)",
  vector: "pgvector column: check dimensions and indexes (references/schema-mapping.md)",
  roleList: "Data export writes role keys, the Internal API role names (references/data-export.md)",
  richText: "exported as `{ markdown }`: store the markdown string (references/schema-mapping.md)",
  money: "deprecated type, exported as `{ amount, currency }` (references/schema-mapping.md)",
  recordState: "deprecated type, exported as a state name or a nested object (references/schema-mapping.md)",
};
// relationship and computed fields have no column of their own to export
const NOT_STORED = new Set(["hasMany", "hasOne", "hasManyThrough", "computed"]);
// field types whose unique validation ignores case unless it sets caseSensitive
const CASE_INSENSITIVE_UNIQUE = new Set(["string", "email", "url", "richText"]);
// records Gadget writes for its own bookkeeping: they use Gadget ids, and Shopify can't backfill them
const GADGET_MANAGED: Record<string, string> = {
  shopifySync: "Gadget's sync history: export only if you want the history",
  shopifyGdprRequest: "Gadget's log of compliance webhooks: export it if you keep these as records",
};
// reserved words in Postgres that are common model names: `create table user` is a syntax error
const RESERVED_TABLE_NAMES = new Set(["user", "order", "group", "table", "column", "check", "limit", "offset", "grant"]);
const tableName = (model: string) => {
  const name = model
    .replace(/\//g, "_")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
  return RESERVED_TABLE_NAMES.has(name) ? `${name}s` : name;
};

const schemaFiles = files.filter((file) => /^api\/models\/.+\/schema\.gadget\.(ts|js)$/.test(file)).sort();
const modelNames: string[] = [];
const shopifyModels = new Set<string>();
const careLines: string[] = [];
const relationshipLines: string[] = [];

say(`## Models (${schemaFiles.length})`);
say();
say(
  `Each model becomes a table. See references/schema-mapping.md for column types and references/data-export.md for getting the records out. Every model also has \`id\`, \`createdAt\`, and \`updatedAt\` fields, which its schema file does not list.`
);
say();
say(`| Model | Suggested table | Kind | Fields your app defined | What to do |`);
say(`|---|---|---|---|---|`);
for (const file of schemaFiles) {
  // a namespaced model keeps its folders in the name, such as billing/invoice
  const model = file.replace(/^api\/models\//, "").replace(/\/schema\.gadget\.(ts|js)$/, "");
  modelNames.push(model);
  let schema: any;
  try {
    schema = await loadExport(file, "schema");
  } catch (error) {
    say(`| \`${model}\` | \`${tableName(model)}\` | ? | ? | could not load: ${firstLine(error)} |`);
    problems.push(`could not load \`${file}\`: ${firstLine(error)}. The model's fields, relationships, and export steps are missing`);
    continue;
  }
  const fields = Object.entries<any>(schema?.fields ?? {});
  // an array of names in gadget/model-schema/v1, and an object keyed by name in v2
  const declared = schema?.shopify?.fields ?? [];
  const shopifyFields: string[] = Array.isArray(declared) ? declared : Object.keys(declared);
  const baseName = model.split("/").pop()!;
  // a model from the Shopify connection, not a custom model whose name happens to start with "shopify"
  const fromConnection = /^shopify[A-Z]/.test(baseName) && (Boolean(schema?.shopify) || /^DataModel-Shopify-/.test(schema?.storageKey ?? ""));
  const isSession = baseName === "session";
  const isGadgetManaged = fromConnection && baseName in GADGET_MANAGED;
  if (fromConnection) shopifyModels.add(model);
  const counts = new Map<string, number>();
  const toExport: string[] = [];
  const metafields: string[] = [];
  for (const [name, field] of fields) {
    counts.set(field.type, (counts.get(field.type) ?? 0) + 1);
    if (field.shopifyMetafield) metafields.push(name);
    else if (!NOT_STORED.has(field.type)) toExport.push(name);
    if (NEEDS_CARE[field.type]) careLines.push(`\`${model}.${name}\` (${field.type}): ${NEEDS_CARE[field.type]}`);
    if (field.type === "file") {
      const urls = field.allowPublicAccess ? "these URLs are public, so replace any you stored elsewhere" : "private URLs expire after 3 hours";
      careLines.push(`\`${model}.${name}\` (file): take the files from Data export's uploads, or download each from its URL; ${urls} (references/data-export.md)`);
    }
    if (field.type === "belongsTo") relationshipLines.push(`\`${model}.${name}\` belongs to \`${field.parent?.model}\``);
    if (field.type === "hasManyThrough") relationshipLines.push(`\`${model}.${name}\` has many \`${field.sibling?.model}\` through \`${field.join?.model}\``);
    if (field.type === "enum" && field.acceptMultipleSelections) careLines.push(`\`${model}.${name}\` (enum, multiple values): use \`text[]\``);
    if (field.type === "enum" && field.acceptUnlistedOptions) careLines.push(`\`${model}.${name}\` (enum) accepts values outside its options: skip the \`check\` constraint`);
    if (field.type === "dateTime" && field.includeTime === false) careLines.push(`\`${model}.${name}\` (dateTime without a time): use \`date\``);
    if (field.shopifyMetafield) {
      const { namespace, key } = field.shopifyMetafield;
      careLines.push(`\`${model}.${name}\` holds the Shopify metafield \`${namespace ?? "?"}.${key ?? "?"}\`: backfill it from Shopify instead of exporting it (references/shopify-sync.md)`);
    }
    const unique = field.validations?.unique;
    if (unique) {
      const ignoresCase = CASE_INSENSITIVE_UNIQUE.has(field.type) && unique.caseSensitive !== true;
      const scope = unique.scopeByField ? ` per \`${unique.scopeByField}\`` : "";
      const index = ignoresCase ? ", ignoring case: add a unique index on `lower(...)`" : ": add a unique index";
      careLines.push(`\`${model}.${name}\` is unique${scope}${index} (references/schema-mapping.md)`);
    }
  }
  const summary = [...counts].map(([type, count]) => `${count} ${type}`).join(", ");
  let kind = "custom";
  let notes = "export from production";
  if (isSession) {
    kind = "session";
    notes = "don't export: your new sign-in sessions or Shopify session tokens replace these";
  } else if (isGadgetManaged) {
    kind = "Gadget-managed";
    notes = GADGET_MANAGED[baseName];
  } else if (fromConnection) {
    kind = "Shopify";
    const backfill = `backfill the ${shopifyFields.length} Shopify fields${metafields.length ? ` and ${metafields.length} metafield field${metafields.length === 1 ? "" : "s"}` : ""} from Shopify`;
    notes = toExport.length ? `${backfill}; export only ${toExport.map((name) => `\`${name}\``).join(", ")}, with \`id\`` : `${backfill}; nothing to export`;
    if (baseName === "shopifyShop") notes += ". Its access tokens move separately (references/shopify-tokens.md)";
  }
  say(`| \`${model}\` | \`${tableName(model)}\` | ${kind} | ${summary || "none"} | ${notes} |`);
}
say();
if (careLines.length) {
  say(`### Fields that need extra steps`);
  say();
  list(careLines);
  say();
}
if (relationshipLines.length) {
  say(`### Relationships (keep every record id so these keep pointing at the right rows, and index each of these columns: Gadget did, and Postgres doesn't index a foreign key)`);
  say();
  list(relationshipLines);
  say();
}

// computed views are saved Gelly queries, called as api.<name>() or through api.view("...")
const viewFiles = files.filter((file) => /^api\/(.+\/)?views\/.+\.gelly$/.test(file)).sort();
let inlineViews = 0;
for (const file of files.filter((file) => /^(api|web|frontend)\//.test(file) && isCode(file))) {
  inlineViews += ((await read(file)).match(/\bapi\.(\w+\.)*view\(/g) ?? []).length;
}
if (viewFiles.length || inlineViews) {
  say(`### Computed views (references/computed-views.md)`);
  say();
  list([
    ...viewFiles.map((file) => `\`${file}\`: rewrite as a SQL query or view`),
    ...(inlineViews ? [`${inlineViews} inline \`api.view(...)\` calls: rewrite each Gelly query as SQL`] : []),
  ]);
  say();
}

// ---------------------------------------------------------------- actions
const actionFiles = files.filter((file) => /^api\/(models\/.+\/actions|actions)\/.+\.(ts|js)$/.test(file) && !isTest(file)).sort();
const enqueueLines: string[] = [];
const scheduledLines: string[] = [];
const webhookActionLines: string[] = [];
const actionRows: string[] = [];

for (const file of actionFiles) {
  const text = await read(file);
  const name = file.replace(/^api\//, "").replace(/\.(ts|js)$/, "");
  const options = objectAfter(text, /export\s+const\s+options\b[^=]*=\s*/) ?? "";
  const triggers = objectAfter(options, /triggers\s*:\s*/) ?? "";
  const traits: string[] = [];

  if (/api\s*:\s*false/.test(triggers)) traits.push("not callable from the API");
  const schedulerMatch = /scheduler\s*:\s*([[{])/.exec(triggers);
  const schedule = schedulerMatch ? balanced(triggers, schedulerMatch.index + schedulerMatch[0].length - 1) : "";
  if (schedule && parts(schedule).length === 0) {
    traits.push("has an empty scheduler list, so no schedule runs it");
  } else if (schedule) {
    traits.push("scheduled");
    scheduledLines.push(`\`${name}\`: \`${schedule.replace(/\s+/g, " ")}\``);
  }
  const webhookTopics = [...(objectAfter(triggers, /shopify\s*:\s*/) ?? "").matchAll(/"([a-z_]+\/[a-z_]+)"/g)].map((match) => match[1]);
  const actionModel = file.match(/^api\/models\/(.+)\/actions\/(\w+)\.(ts|js)$/);
  const isShopifyRecordAction = Boolean(actionModel && shopifyModels.has(actionModel[1]) && ["create", "update", "delete"].includes(actionModel[2]));
  // before framework 1.7, and for models with metafield fields, a webhook filter lives in the trigger
  const shopifyFilter = /shopifyFilter\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`([^`]*)`)/.exec(triggers);
  const filterText = shopifyFilter ? (shopifyFilter[1] ?? shopifyFilter[2] ?? shopifyFilter[3]).replace(/\\(["'])/g, "$1") : "";
  const filterNote = filterText ? ` (shopifyFilter \`${filterText}\`: set it as the subscription's \`filter\`)` : "";
  if (webhookTopics.length) {
    traits.push(`webhooks: ${webhookTopics.join(", ")}`);
    webhookActionLines.push(`\`${name}\`: ${webhookTopics.map((topic) => `\`${topic}\``).join(", ")}${filterNote}`);
  } else if (/shopify\s*:/.test(triggers) || isShopifyRecordAction) {
    traits.push("runs for Shopify webhooks, syncs, and reconciliation");
    webhookActionLines.push(`\`${name}\`: topics come from \`shopify.app.toml\` or the Shopify connection settings${filterNote}`);
  }
  if (filterText) traits.push("filters webhooks with shopifyFilter");
  if (/transactional\s*:\s*false/.test(options)) traits.push("transactional: false");
  const timeout = options.match(/timeoutMS\s*:\s*([\d_]+)/);
  if (timeout) traits.push(`timeoutMS ${timeout[1]}`);
  if (/connections\.shopify/.test(text)) traits.push("calls Shopify");
  if (/\.changed\(/.test(text)) traits.push("checks record.changed");
  if (/preventCrossShopDataAccess/.test(text)) traits.push("shop tenancy check");
  if (/\btrigger\??\.type\b/.test(text)) traits.push("branches on trigger.type");
  if (/\bemails\.(sendMail|setTransport)/.test(text)) traits.push("sends email");
  if (/export\s+const\s+onSuccess\b/.test(text)) traits.push("has onSuccess");

  actionRows.push(`| \`${name}\` | ${traits.join("; ") || "API only"} |`);
}

// Any backend file can enqueue: services, routes, and server-side loaders as well as actions
const ENQUEUE_OPTIONS = ["queue", "maxConcurrency", "retries", "priority", "startAt", "id", "onDuplicateID"];
for (const file of files.filter((file) => /^(api|web|frontend)\//.test(file) && isCode(file) && !isTest(file)).sort()) {
  const text = await read(file);
  for (const match of text.matchAll(/\bapi\s*(?:as\s+\w+\s*\)\s*)?\.\s*enqueue\s*\(/g)) {
    if (isCommentedOut(text, match.index)) continue;
    // api.enqueue(action, input, options): an id in the input is the action's own, not a job id
    const [action = "", , options] = parts(balanced(text, match.index + match[0].length - 1)).map((part) => part.replace(/\s+/g, " "));
    const where = `\`${file}:${lineOf(text, match.index)}\``;
    // a cast such as (api as any).example doesn't change which action it is
    const uncast = action.replace(/^\((\w+) as [\w<>, ]+\)/, "$1").replace(/ as [\w<>, ]+$/, "");
    const target = /^[\w$]+(\.[\w$]+)+$/.test(uncast) ? uncast : null;
    const keys = options === undefined ? [] : literalKeys(options);
    const queue = options && keys?.includes("queue") ? parts(options).find((part) => /^["']?queue\b/.test(part)) : undefined;
    if (queue && /[{,]\s*["']?maxConcurrency\b/.test(queue)) keys!.push("maxConcurrency");
    const found = ENQUEUE_OPTIONS.filter((key) => keys?.includes(key));
    const withOptions = !keys ? `options the code builds: \`${options}\`` : found.length ? found.map((key) => `\`${key}\``).join(", ") : "default options";
    enqueueLines.push(`${where} enqueues ${target ? `\`${target}\`` : `an action chosen at run time, \`${action}\`,`} with ${withOptions}`);
    if (!target) checkByHand.push(`${where} picks the action to enqueue at run time: list every action \`${action}\` can be`);
    if (!keys) checkByHand.push(`${where} builds its enqueue options in code: check them for a job \`id\`, \`retries\`, and \`queue\``);
  }
}

say(`## Actions (${actionFiles.length})`);
say();
say(`Each action becomes a function. Database writes in \`run\` go in one transaction; work in \`onSuccess\` runs after it commits (references/actions-and-transactions.md).`);
say();
say(`| Action | What to carry over |`);
say(`|---|---|`);
actionRows.forEach((row) => say(row));
say();
say(`### Background jobs (references/background-jobs.md)`);
say();
list(enqueueLines);
say();
say(`### Scheduled actions (references/background-jobs.md)`);
say();
list(scheduledLines);
say();
say(`### Actions triggered by Shopify webhooks (references/shopify-webhooks.md)`);
say();
list(webhookActionLines);
say();

// ---------------------------------------------------------------- routes and access control
// file names follow Gadget's routing rules: GET.ts is the folder's root, GET-[id].ts captures a
// parameter, GET-[...].ts is a wildcard, and +scope.ts files are Fastify route plugins
const ROUTE_FILE = /^api\/routes\/((?:[^/]+\/)*)(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|ANY)(?:-([^/]+))?\.(ts|js)$/;
const routeFiles = files.filter((file) => ROUTE_FILE.test(file)).sort();
const routePlugins = files.filter((file) => /^api\/routes\/(.+\/)?\+[^/]+\.(ts|js)$/.test(file)).sort();
say(`## HTTP routes (${routeFiles.length})`);
say();
say(`Gadget route handlers are Fastify handlers, so on a Fastify server most of them move with small changes.`);
say();
list([
  ...routeFiles.map((file) => {
    const [, dirs, method, rest] = file.match(ROUTE_FILE)!;
    const path = `/${dirs}${rest ?? ""}`.replace(/\[\.\.\.\]/g, "*").replace(/\[(\w+)\]/g, ":$1").replace(/\/$/, "") || "/";
    return `\`${method} ${path}\` from \`${file}\``;
  }),
  ...routePlugins.map((file) => `Route plugin \`${file}\`: re-register its hooks or Fastify plugins on the new server`),
]);
say();

const permissionsFile = files.find((file) => /^accessControl\/permissions\.gadget\.(ts|js)$/.test(file));
const filterFiles = files.filter((file) => /^accessControl\/filters\/.+\.gelly$/.test(file)).sort();
say(`## Access control (references/shop-tenancy.md)`);
say();
if (permissionsFile) {
  let roleLine: string;
  try {
    const roles = Object.entries<any>((await loadExport(permissionsFile, "permissions")).roles ?? {});
    // Data export writes each role's key, which is its storageKey in this file
    const describe = ([name, role]: [string, any]) => (role?.storageKey && role.storageKey !== name ? `\`${name}\` (key \`${role.storageKey}\`)` : `\`${name}\``);
    roleLine = `Roles: ${roles.map(describe).join(", ") || "none found"}`;
  } catch (error) {
    roleLine = `Could not load \`${permissionsFile}\`: ${firstLine(error)}`;
    problems.push(`could not load \`${permissionsFile}\`: ${firstLine(error)}. The app's roles are unknown`);
  }
  list([roleLine, ...filterFiles.map((file) => `Gelly filter: \`${file}\``)]);
} else {
  list([]);
}
say();

// ---------------------------------------------------------------- frontend
const HOOKS = ["useFindMany", "useFindOne", "useFindFirst", "useFindBy", "useMaybeFindOne", "useMaybeFindFirst", "useGet", "useAction", "useGlobalAction", "useBulkAction", "useActionForm", "useList", "useTable", "useUser", "useSession", "useAuth", "useSignOut", "SignedIn", "SignedOut", "SignedInOrRedirect", "SignedOutOrRedirect", "AutoTable", "AutoForm", "AutoButton", "useEnqueue", "useView", "useQuery", "useMutation", "useFetch", "gadgetConfig"];
// apps created before the web/ layout keep their frontend in frontend/
const webFiles = files.filter((file) => (file.startsWith("web/") || file.startsWith("frontend/")) && isCode(file));
const hookCounts = new Map<string, number>();
let liveQueries = 0;
const clientFiles: string[] = [];
for (const file of webFiles) {
  const text = await read(file);
  if (!/@gadgetinc\/|@gadget-client\/|from\s+["'][./]*api["']/.test(text)) continue;
  clientFiles.push(file);
  const usage = text.replace(/import\s[^;]*?from\s*["'][^"']+["'];?/g, "");
  for (const hook of HOOKS) {
    const count = (usage.match(new RegExp(`\\b${hook}\\b`, "g")) ?? []).length;
    if (count) hookCounts.set(hook, (hookCounts.get(hook) ?? 0) + count);
  }
  liveQueries += (text.match(/live\s*:\s*true/g) ?? []).length;
}
say(`## Frontend (references/frontend.md)`);
say();
list([
  `${clientFiles.length} files import the Gadget client or \`@gadgetinc/*\` packages`,
  ...[...hookCounts].sort((a, b) => b[1] - a[1]).map(([hook, count]) => `\`${hook}\`: ${count} uses`),
  ...(liveQueries ? [`\`live: true\`: ${liveQueries} live queries`] : []),
]);
say();

// ---------------------------------------------------------------- extensions
// Every extension has to move, not only the ones that call Gadget: a deploy releases only the
// extensions in the project it runs from, so a Shopify Function left behind disappears from every store.
// The type is the `type` of each [[extensions]] block, or the top-level `type` in the older format
// that theme app extensions still use. A `type` under any other table, such as a setting, is ignored.
function extensionTypes(toml: string): string[] {
  const ownType = (block: string) => block.split(/^\s*\[/m)[0].match(/^\s*type\s*=\s*"([^"]+)"/m)?.[1];
  const types = [ownType(toml), ...toml.split(/^\s*\[\[extensions\]\]\s*$/m).slice(1).map(ownType)];
  return [...new Set(types.filter((type): type is string => !!type))];
}
// an extension calls the app if it names a gadget.app URL, the app's own host (a custom domain), or a Gadget package
const appHosts = new Set<string>();
for (const file of tomlFiles) {
  const url = (await read(file)).match(/application_url\s*=\s*"([^"]+)"/)?.[1];
  if (url && URL.canParse(url)) appHosts.add(new URL(url).host);
}
const callsGadget = new RegExp(
  [String.raw`\.gadget\.app\b`, "@gadgetinc/shopify-extensions", "@gadget-client/", ...[...appHosts].map((host) => host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))].join("|")
);
// A request whose address isn't written out in the file can still be a call to the app, such as one
// built from a generated config. A relative address reaches the app through its app proxy.
function requestsUnknownHost(text: string): boolean {
  return [...text.matchAll(/\b(?:fetch|axios(?:\.\w+)?)\s*\(/g)].some((match) => {
    if (isCommentedOut(text, match.index)) return false;
    const [address = ""] = parts(balanced(text, match.index + match[0].length - 1));
    return address !== "" && !/^["'`](https?:\/\/[^$/"'`]+[/"'`]|shopify:)/.test(address);
  });
}
const extensionDirs = [...new Set(files.filter((file) => /^extensions\/[^/]+\//.test(file)).map((file) => file.split("/").slice(0, 2).join("/")))].sort();
const extensionLines: string[] = [];
for (const dir of extensionDirs) {
  const tomlFile = `${dir}/shopify.extension.toml`;
  const types = files.includes(tomlFile) ? extensionTypes(await read(tomlFile)) : [];
  const typeText = types.length ? types.map((type) => `\`${type}\``).join(", ") : files.includes(tomlFile) ? "no `type` found" : "shared code, not an extension: it has no `shopify.extension.toml`";
  const callers: string[] = [];
  const possibleCallers: string[] = [];
  for (const file of files.filter((file) => file.startsWith(`${dir}/`) && /\.(ts|tsx|js|jsx|liquid|toml)$/.test(file))) {
    const text = await read(file);
    if (callsGadget.test(text)) callers.push(file);
    else if (!isTest(file) && requestsUnknownHost(text)) possibleCallers.push(file);
  }
  const names = (list: string[]) => list.map((file) => `\`${file}\``).join(", ");
  extensionLines.push(
    `\`${dir}\`: ${typeText}${callers.length ? `. Calls Gadget in ${names(callers)}` : ""}${possibleCallers.length ? `. May call Gadget in ${names(possibleCallers)}` : ""}`
  );
  for (const file of possibleCallers) checkByHand.push(`\`${file}\` sends a request to an address the file doesn't spell out: check whether it is the Gadget app`);
}
say(`## Shopify extensions (references/cutover.md)`);
say();
say(
  `Copy every one of these into the new project before its first \`shopify app deploy\`. A deploy releases only the extensions in the project it runs from, and the rest disappear from every store. Release the ones that call Gadget pointing at the new app before moving tokens (references/shopify-tokens.md).`
);
say();
list(extensionLines);
say();

// ---------------------------------------------------------------- environment variables
const envNames = new Set<string>();
for (const file of files.filter((file) => /^(api|web|frontend)\//.test(file) && isCode(file))) {
  const text = await read(file);
  for (const match of text.matchAll(/process\.env\.([A-Z0-9_]+)|process\.env\[["']([A-Z0-9_]+)["']\]|import\.meta\.env\.([A-Z0-9_]+)/g)) {
    envNames.add(match[1] ?? match[2] ?? match[3]);
  }
}
const gadgetSet = [...envNames].filter((name) => name.startsWith("GADGET_"));
say(`## Environment variables (${envNames.size})`);
say();
list([
  ...[...envNames].filter((name) => !name.startsWith("GADGET_")).sort().map((name) => `\`${name}\`: copy the value to the new host`),
  ...gadgetSet.sort().map((name) => `\`${name}\`: set by Gadget, replace the code that reads it`),
]);
say();

// ---------------------------------------------------------------- other Gadget features in use
// Text scans across action, route, frontend, and extension code. Each hit names the reference that
// covers the replacement. A pattern can match unrelated code, so confirm each line.
const FEATURES: { label: string; pattern: RegExp; reference: string }[] = [
  { label: "Full text search (`search` or `searchFields`)", pattern: /\bsearch(Fields)?\s*:/, reference: "references/search.md" },
  { label: "File uploads (`directUploadToken`, `copyURL`, or `base64`)", pattern: /\bgetDirectUploadToken\b|\bdirectUploadToken\b|\bcopyURL\s*:|\bbase64\s*:/, reference: "references/files-and-storage.md" },
  { label: "Vector similarity (`cosineSimilarity` or `l2Distance`)", pattern: /\b(cosineSimilarity|l2Distance)(To)?\b/, reference: "references/other-connections.md" },
  { label: "OpenAI connection (`connections.openai` or `openAIResponseStream`)", pattern: /\bconnections\.openai\b|\bopenAIResponseStream\b/, reference: "references/other-connections.md" },
  { label: "MCP server (`@modelcontextprotocol/sdk`)", pattern: /@modelcontextprotocol\/sdk/, reference: "references/other-connections.md" },
  { label: "Sentry SDK (`@sentry/node`)", pattern: /@sentry\/node/, reference: "references/other-connections.md" },
  { label: "BigCommerce connection (`connections.bigcommerce` or `@gadgetinc/react-bigcommerce`)", pattern: /\bconnections\.bigcommerce\b|@gadgetinc\/react-bigcommerce/, reference: "references/bigcommerce.md" },
  { label: "Server-side loaders that use Gadget's context (`context.api`, `context.session`, `context.gadgetConfig`)", pattern: /\bcontext\.(api|session|gadgetConfig)\b/, reference: "references/non-shopify-apps.md" },
  { label: "Clients that authenticate with an API key (`authenticationMode: { apiKey }`)", pattern: /authenticationMode\s*:\s*\{\s*apiKey\b/, reference: "references/external-api-clients.md" },
  { label: "Pages that load the Gadget client from `/api/client/web.min.js`", pattern: /\/api\/client\/web(\.min)?\.js/, reference: "references/external-api-clients.md" },
];
const featureHits = new Map<string, string[]>();
for (const file of files.filter((file) => /^(api|web|frontend|extensions)\//.test(file) && isCode(file))) {
  const text = await read(file);
  for (const feature of FEATURES) {
    if (feature.pattern.test(text)) featureHits.set(feature.label, [...(featureHits.get(feature.label) ?? []), file]);
  }
}
const describeFiles = (hits: string[]) => `${hits.length} file${hits.length === 1 ? "" : "s"}: ${hits.slice(0, 5).map((file) => `\`${file}\``).join(", ")}${hits.length > 5 ? ", and more" : ""}`;

say(`## Other Gadget features in use`);
say();
list([
  ...FEATURES.filter((feature) => featureHits.has(feature.label)).map((feature) => `${feature.label} in ${describeFiles(featureHits.get(feature.label)!)} (see ${feature.reference})`),
  ...(hookCounts.has("AutoTable") ? ["`AutoTable` has a built-in search box, so those pages use search (see references/search.md)"] : []),
]);
say();

// ---------------------------------------------------------------- callers outside the repository
// Nothing in the pulled files shows who calls the app from outside. These are the places they leave a trace.
const FRONTEND_ROLES = new Set(["unauthenticated", "signed-in", "shopify-app-users", "shopify-storefront-customers", "bigcommerce-app-users", "system-admin"]);
let outsideRoles: string[] | null = []; // null when the roles could not be read
if (permissionsFile) {
  try {
    const roles = (await loadExport(permissionsFile, "permissions")).roles ?? {};
    outsideRoles = Object.keys(roles).filter((role) => !FRONTEND_ROLES.has(role));
  } catch {
    outsideRoles = null; // already reported in the access control section
  }
}
say(`## Callers outside this repository (references/external-api-clients.md)`);
say();
say(`The pulled files can't show who calls the app from outside. Check each of these by hand:`);
say();
list([
  "API keys: list them in the production environment under Settings > API keys. Each key is at least one outside caller",
  !outsideRoles
    ? `Custom roles are unknown, because \`${permissionsFile}\` could not be loaded`
    : outsideRoles.length
      ? `Custom roles, which are often made for an API key: ${outsideRoles.map((role) => `\`${role}\``).join(", ")}`
      : "No custom roles found, so outside callers use a built-in role or an admin API key",
  `${routeFiles.length} HTTP routes: each is a URL something calls. Third-party webhook URLs are saved in that service's dashboard`,
  "Other repositories, mobile apps, storefront themes, and automation tools that use `@gadget-client/*`, the app's `/api/graphql` endpoint, or the `/api/client/web.min.js` script",
  "A `gadget.app` domain can't be repointed, so every outside caller needs the new URL. A custom domain can, which keeps route URLs working",
]);
say();

// ---------------------------------------------------------------- completeness
const section = [`## Completeness`, ``];
if (problems.length) {
  section.push(`**Incomplete.** The script could not read these, so what they hold is unknown, not absent. Fix each one and run it again before you plan from this report:`, ``);
  section.push(...problems.map((problem) => `- ${problem}`), ``);
} else {
  section.push(`Every file the script looks for was read. "none found" below means it looked and found nothing.`, ``);
}
if (checkByHand.length) section.push(`Check these by hand, because the code decides them when it runs:`, ``, ...checkByHand.map((item) => `- ${item}`), ``);
out.splice(completenessAt, 0, ...section);

console.log(out.join("\n"));
if (problems.length) {
  console.error(`Incomplete inventory:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
  process.exitCode = 1;
}
