#!/usr/bin/env node
// Lists everything in a Gadget app that a move to another platform has to replace.
//
// Usage, from a directory created by `ggt pull` (Node 22.18+ or 23.6+, no dependencies):
//   node path/to/inventory.ts . > MIGRATION_INVENTORY.md
//
// It changes nothing in the app. It runs two kinds of file to read what they export, after stripping
// their types and imports: each model's schema.gadget.ts and accessControl/permissions.gadget.ts. Run it
// only on an app whose code you trust. Action, route, extension, and frontend files are scanned as text, so
// treat the counts as a checklist to confirm, not as a parse of your code.
//
// Exit codes: 0 when every file loaded, 1 when the inventory is missing something (its Completeness
// section and stderr name each file), 2 when it could not run at all.

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import * as nodeModule from "node:module";
import { join, relative, sep } from "node:path";
import { GADGET_SET_VARS } from "./checks/common.ts";
import { arithmetic } from "./checks/railway.ts";
import { lineAt, parseToml } from "./checks/read-config.ts";
import { closing, mask, nextToken, props, skipString, skipTemplate } from "./checks/source-scan.ts";

const USAGE = `Usage: node inventory.ts [app directory] > MIGRATION_INVENTORY.md

Lists everything in a Gadget app that a move to another platform has to replace. The directory is the one
that \`ggt pull\` created, and defaults to the current one.`;

function stop(message: string): never {
  console.error(message);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
const unknownFlag = args.find((arg) => arg.startsWith("-"));
if (unknownFlag) stop(`Unknown option ${unknownFlag}\n\n${USAGE}`);
if (args.length > 1) stop(`Expected one directory, got ${args.length}: ${args.join(" ")}\n\n${USAGE}`);
const root = args[0] ?? ".";
const rootInfo = await stat(root).catch(() => null);
if (!rootInfo?.isDirectory()) stop(`${root} ${rootInfo ? "is not a directory" : "does not exist"}\n\n${USAGE}`);

// stripTypeScriptTypes prints an ExperimentalWarning on every Node version that has it
process.removeAllListeners("warning");

// What the inventory could not read. Anything here makes it incomplete, so it is printed first.
const problems: string[] = [];
const reason = (error: unknown) => (error as Error).message.split("\n")[0];

const SKIP_DIRS = new Set(["node_modules", ".gadget", ".git", ".react-router", ".cache", ".shopify"]);
// Build output sits at the top of the app or of an extension, and a tool's own folder, such as .direnv, at
// the top of the app. A route or model folder can have these names too, such as api/routes/build.
const BUILD_DIR = /^(extensions\/[^/]+\/)?(build|dist)$|^\.[^/]+$/;
const appPath = (path: string) => relative(root, path).split(sep).join("/");

async function walk(dir: string, parents: string[] = []): Promise<string[]> {
  const files: string[] = [];
  let entries;
  try {
    // a link back to a folder it is inside would never end
    const real = await realpath(dir);
    if (parents.includes(real)) return [];
    parents = [...parents, real];
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    problems.push(`\`${appPath(dir) || "."}\`: could not list the folder: ${reason(error)}`);
    return [];
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    const isDirectory = entry.isSymbolicLink() ? Boolean((await stat(path).catch(() => null))?.isDirectory()) : entry.isDirectory();
    if (!isDirectory) files.push(path);
    else if (!SKIP_DIRS.has(entry.name) && !BUILD_DIR.test(appPath(path))) files.push(...(await walk(path, parents)));
  }
  return files;
}

const files = (await walk(root)).map(appPath).sort();
if (!files.some((file) => /^(api\/|settings\.gadget\.(ts|js)$)/.test(file))) {
  stop(`${root} has no api folder and no settings.gadget.ts, so it isn't a Gadget app. Run \`ggt pull\` and pass the directory it created.`);
}

const isCode = (file: string) => /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(file) && !/\.d\.[mc]?ts$/.test(file);
const isTest = (file: string) => /\.(test|spec)\.\w+$|(^|\/)__tests__\/|^(tests?|spec)\//.test(file);

const contents = new Map<string, Promise<string>>();
// The text of a file, with a byte order mark removed and Windows line endings changed to "\n"
function read(file: string): Promise<string> {
  let text = contents.get(file);
  if (!text) {
    text = readFile(join(root, file), "utf8").then(
      (raw) => raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"),
      (error) => {
        problems.push(`\`${file}\`: could not read the file: ${reason(error)}`);
        return "";
      }
    );
    contents.set(file, text);
  }
  return text;
}

// A source file to scan. `plain` has comments replaced by spaces. `code` has the contents of strings
// replaced too, so a pattern can't match inside one. The same index is the same place in both.
interface Source {
  file: string;
  plain: string;
  code: string;
}
const sources = new Map<string, Source>();
async function source(file: string): Promise<Source> {
  let result = sources.get(file);
  if (!result) {
    // the "/" of a JSX closing tag, as in </AutoForm> or />, reads as the start of a regular expression,
    // and a closing tag isn't a second use of its component
    const text = (await read(file)).replace(/<\/[\w.]*\s*>|\/>/g, (tag) => tag.replace(/[^\n]/g, " "));
    result = { file, plain: mask(text, false), code: mask(text) };
    sources.set(file, result);
  }
  return result;
}
const at = (src: Source, index: number) => `\`${src.file}:${lineAt(src.plain, index)}\``;

// A value in a source file: `index` is where it starts, and `text` is the code without comments.
interface Value {
  text: string;
  index: number;
}

// The top-level properties of the object literal whose "{" is at `open`, by name. A spread is named "...".
function properties(src: Source, open: number): Map<string, Value> {
  const found = new Map<string, Value>();
  for (const prop of props(src.code, open)) {
    // the name of a quoted key is blanked in `code`
    const quoted = /^["']([^"']*)["']/.exec(src.plain.slice(prop.index));
    const shorthand = prop.valueIndex !== prop.index && !src.plain.slice(prop.index, prop.valueIndex).includes(":") && prop.key !== "...";
    const index = shorthand ? prop.index : prop.valueIndex;
    const text = shorthand ? prop.key : src.plain.slice(index, index + prop.value.length).trim();
    found.set(quoted ? quoted[1] : prop.key, { text, index });
  }
  return found;
}

// Follows a name to the constant it stands for in the same file, so `options = shared` reads `shared`.
// A name from another file comes back as it is.
function resolve(src: Source, value: Value, depth = 0): Value {
  const name = /^[A-Za-z_$][\w$]*(?=\s*(?:$|;|as\b|satisfies\b))/.exec(value.text)?.[0];
  if (!name || depth > 3) return value;
  const declared = new RegExp(`\\b(?:const|let|var)\\s+${name.replace(/\$/g, "\\$&")}\\b(?:\\s*:[^=]*)?\\s*=(?![=>])\\s*`).exec(src.code);
  if (!declared) return value;
  const index = declared.index + declared[0].length;
  return resolve(src, { text: valueText(src, index), index }, depth + 1);
}

// The text of the expression that starts at `index`: the whole bracketed part, or the rest of the line.
function valueText(src: Source, index: number): string {
  const end = "{[(".includes(src.code[index]) ? closing(src.code, index) + 1 : 0;
  if (end > 0) return src.plain.slice(index, end);
  return /^[^\n;]*/.exec(src.plain.slice(index))![0].trim();
}

const strings = (text: string) => [...text.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`([^`$]*)`/g)].map((match) => (match[1] ?? match[2] ?? match[3]).replace(/\\(["'`\\])/g, "$1"));
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const short = (text: string) => (oneLine(text).length > 80 ? `${oneLine(text).slice(0, 77)}...` : oneLine(text));
// text that has a backtick in it, such as a template literal, needs two around it in Markdown
const code = (text: string) => (text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``);
const cell = (text: string) => text.replace(/\|/g, "\\|");

// Loads a metadata file such as schema.gadget.ts or permissions.gadget.ts and returns one export.
// These files normally import only types, which stripping removes. Any other import is dropped.
async function loadExport(file: string, name: string): Promise<any> {
  let text = await read(file);
  const strip = (nodeModule as any).stripTypeScriptTypes;
  if (file.endsWith(".ts") && typeof strip === "function") text = strip(text);
  else if (file.endsWith(".ts")) text = text.replace(/:\s*Gadget\w+\b/g, "");
  text = text.replace(/^\s*import\b[^"'`]*?\bfrom\s*["'][^"']+["'];?/gm, "").replace(/^\s*import\s*["'][^"']+["'];?/gm, "");
  const module = await import(`data:text/javascript;base64,${Buffer.from(text).toString("base64")}`);
  if (!module[name] || typeof module[name] !== "object") throw new Error(`no \`${name}\` export found`);
  return module[name];
}

const out: string[] = [];
const say = (line = "") => out.push(line);
const list = (items: string[]) => (items.length ? items.map((item) => `- ${item}`).forEach((line) => say(line)) : say("- none found"));

// ---------------------------------------------------------------- settings and Shopify config
const settingsFile = files.find((file) => /^settings\.gadget\.(ts|js)$/.test(file));
const settings = settingsFile ? (await source(settingsFile)).plain : "";
if (!settingsFile) problems.push("`settings.gadget.ts`: not found, so connections, sign-in methods, and versions are missing from this inventory");
const setting = (name: string) => new RegExp(`\\b${name}\\s*:\\s*["'\`]([^"'\`]+)["'\`]`).exec(settings)?.[1];

const tomlFiles = files.filter((file) => /^shopify\.app(\.[\w-]+)?\.toml$/.test(file));
const tomls = new Map<string, any>();
for (const file of tomlFiles) {
  try {
    tomls.set(file, parseToml(await read(file)));
  } catch (error) {
    problems.push(`\`${file}\`: could not read the TOML: ${reason(error)}`);
  }
}
// Google's scopes are in the same file, and none of them look like read_products
const settingsScopes = [...settings.matchAll(/\bscopes\s*:\s*\[([^\]]*)\]/g)].map((match) => strings(match[1])).filter((scopes) => scopes.some((scope) => /^(read|write|unauthenticated|customer)_/.test(scope)));
// Config files describe requested scopes. Only each store's installation can confirm its grants.
// Include children synced through orders even when their names don't start with the parent's name.
const ORDER_MODEL = /^shopify(Order|Fulfillment(?!Service)|Refund|Return|Reverse)/;
const ORDER_CHILDREN = new Set([
  "shopifyDuty",
  "shopifyExchangeLineItem",
  "shopifyPaymentSchedule",
  "shopifyPaymentTerms",
  "shopifyRequestedOrderEdit",
  "shopifyRequestedOrderEditLineItem",
  "shopifyShippingLine",
]);

say(`## App settings`);
say();
list(
  [
    setting("frameworkVersion") && `Framework version: \`${setting("frameworkVersion")}\``,
    setting("apiVersion") &&
      `Shopify API version: \`${setting("apiVersion")}\`. Set the new app's \`apiVersion\` and the \`[webhooks]\` \`api_version\` in its \`shopify.app.toml\` to the same version`,
    /shopify\s*:/.test(settings) && "Shopify connection (see references/shopify-tokens.md and references/shopify-webhooks.md)",
    ...[...new Set(settingsScopes.map((scopes) => scopes.join(",")))].map((scopes) => `Shopify access scopes in \`${settingsFile}\`: \`${scopes}\``),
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
  say(`### \`${file}\``);
  say();
  const toml = tomls.get(file);
  if (!toml) {
    list(["could not read this file, so check its webhooks, scopes, and URLs by hand"]);
    say();
    continue;
  }
  const subscriptions: any[] = [toml.webhooks?.subscriptions ?? []].flat();
  const topics = subscriptions.flatMap((subscription) => subscription.topics ?? []);
  const compliance = subscriptions.flatMap((subscription) => subscription.compliance_topics ?? []);
  const uris = [...new Set<string>([...subscriptions.map((subscription) => subscription.uri), ...Object.values<any>(toml.webhooks?.privacy_compliance ?? {})].filter((uri) => typeof uri === "string"))];
  const scopes = toml.access_scopes?.scopes;
  const optionalScopes: string[] = toml.access_scopes?.optional_scopes ?? [];
  list(
    [
      `Webhook topics (${topics.length}): ${topics.map((topic) => `\`${topic}\``).join(", ") || "none"}`,
      compliance.length ? `Compliance topics: ${compliance.map((topic) => `\`${topic}\``).join(", ")}` : "",
      uris.length ? `Webhook URIs to change at cutover: ${uris.map((uri) => `\`${uri}\``).join(", ")}` : "",
      subscriptions.some((subscription) => subscription.include_fields) ? "Some subscriptions use `include_fields`: keep `updated_at` in each list" : "",
      ...subscriptions.filter((subscription) => subscription.filter).map((subscription) => `Webhook filter \`${subscription.filter}\`: keep it on the new subscription`),
      toml.app_proxy ? "App proxy configured: change its `url` at cutover (see references/shopify-signatures.md)" : "",
      toml.application_url ? `application_url: \`${toml.application_url}\`` : "",
      typeof scopes === "string" ? `Access scopes: \`${scopes}\`` : "",
      optionalScopes.length ? `Optional access scopes: \`${optionalScopes.join(",")}\`` : "",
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

const modelNames = new Set<string>();
const schemaFiles = files.filter((file) => /^api\/models\/.+\/schema\.gadget\.(ts|js)$/.test(file));
// folders of the models that came from the Shopify connection, and of the ones whose schema didn't load
const shopifyModels = new Set<string>();
const unloadedModels = new Set<string>();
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
  const folder = file.replace(/^api\/models\//, "").replace(/\/schema\.gadget\.(ts|js)$/, "");
  // a namespaced model keeps its folders in the name, such as billing/invoice. Gadget leaves a folder in
  // parentheses, such as (billing), out of the namespace
  const model = folder.split("/").filter((part) => !/^\(.*\)$/.test(part)).join("/");
  modelNames.add(model);
  let schema: any;
  try {
    schema = await loadExport(file, "schema");
  } catch (error) {
    unloadedModels.add(folder);
    problems.push(`\`${file}\`: could not load the model: ${reason(error)}`);
    say(`| \`${model}\` | \`${tableName(model)}\` | ? | ? | could not load, so list its fields by hand: ${cell(reason(error))} |`);
    continue;
  }
  const fields = Object.entries<any>(schema?.fields ?? {});
  // a list of names, or on newer frameworks an object that sets a field to false to leave it out
  const listed = schema?.shopify?.fields ?? [];
  const shopifyFields: string[] = Array.isArray(listed) ? listed : Object.keys(listed).filter((name) => listed[name] !== false);
  const baseName = model.split("/").pop()!;
  // a model from the Shopify connection, not a custom model whose name happens to start with "shopify"
  const fromConnection = /^shopify[A-Z]/.test(baseName) && (Boolean(schema?.shopify) || /^DataModel-Shopify-/.test(schema?.storageKey ?? ""));
  const isSession = baseName === "session";
  const isGadgetManaged = fromConnection && baseName in GADGET_MANAGED;
  if (fromConnection) shopifyModels.add(folder);
  const exportOrders = fromConnection && (ORDER_MODEL.test(baseName) || ORDER_CHILDREN.has(baseName));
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
      careLines.push(`\`${model}.${name}\` (file): export the files with Data export's uploaded files; ${urls} (references/data-export.md)`);
    }
    if (field.type === "belongsTo") relationshipLines.push(`\`${model}.${name}\` belongs to \`${field.parent?.model}\``);
    if (field.type === "hasManyThrough") relationshipLines.push(`\`${model}.${name}\` has many \`${field.sibling?.model}\` through \`${field.join?.model}\``);
    if (field.type === "enum" && field.acceptMultipleSelections) careLines.push(`\`${model}.${name}\` (enum, multiple values): use \`text[]\``);
    if (field.type === "enum" && field.acceptUnlistedOptions) careLines.push(`\`${model}.${name}\` (enum) accepts values outside its options: skip the \`check\` constraint`);
    if (field.type === "dateTime" && field.includeTime === false) careLines.push(`\`${model}.${name}\` (dateTime without a time): use \`date\``);
    if (field.shopifyMetafield) {
      const { namespace, key } = field.shopifyMetafield;
      careLines.push(`\`${model}.${name}\` holds the Shopify metafield \`${namespace ?? "?"}.${key ?? "?"}\`: ${exportOrders ? "export it with the rest of the order" : "backfill it from Shopify instead of exporting it"} (references/shopify-sync.md)`);
    }
    const unique = field.validations?.unique;
    if (unique) {
      const ignoresCase = CASE_INSENSITIVE_UNIQUE.has(field.type) && unique.caseSensitive !== true;
      const scope = unique.scopeByField ? ` per \`${unique.scopeByField}\`` : "";
      const comparison = ignoresCase ? ", ignoring case" : "";
      careLines.push(`\`${model}.${name}\` is unique${scope}${comparison}. For swaps use a deferrable unique constraint (references/schema-mapping.md)`);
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
    if (exportOrders) {
      notes = "export every field: without `read_all_orders`, a backfill from Shopify returns only the last 60 days of orders. Check each installation’s granted scopes before reducing the export (references/shopify-sync.md)";
    }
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
const viewFiles = files.filter((file) => /^api\/(.+\/)?views\/.+\.gelly$/.test(file));
const codeFiles = files.filter((file) => isCode(file) && !isTest(file));
let inlineViews = 0;
for (const file of codeFiles.filter((file) => !file.startsWith("extensions/"))) {
  inlineViews += ((await source(file)).code.match(/\bapi\s*\??\.\s*(\w+\s*\??\.\s*)*view\s*\(/g) ?? []).length;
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
const actionFiles = files.filter((file) => /^api\/(models\/.+\/actions|actions)\/.+\.(ts|js)$/.test(file) && isCode(file) && !/\.(test|spec)\./.test(file));
const scheduledLines: string[] = [];
const webhookActionLines: string[] = [];
const bigcommerceLines: string[] = [];
const actionRows: string[] = [];

// The action's exported options: the "{" of the object, or the text of what it is set to instead.
function actionOptions(src: Source): Value | null {
  const direct = /\bexport\s+(?:const|let|var)\s+options\b(?:\s*:[^=]*)?\s*=\s*/.exec(src.code);
  if (direct) {
    const index = direct.index + direct[0].length;
    return resolve(src, { text: valueText(src, index), index });
  }
  const named = /\bexport\s*\{[^}]*?(?:\b([\w$]+)\s+as\s+)?\boptions\b[^}]*\}/.exec(src.code);
  return named ? resolve(src, { text: named[1] ?? "options", index: named.index }) : null;
}

// The properties of a value that is an object literal, or null for anything else
function objectOf(src: Source, value: Value | undefined): Map<string, Value> | null {
  if (!value) return null;
  const target = resolve(src, value);
  return src.code[target.index] === "{" ? properties(src, target.index) : null;
}

for (const file of actionFiles) {
  const src = await source(file);
  const name = file.replace(/^api\//, "").replace(/\.(ts|js)$/, "");
  const traits: string[] = [];
  const byHand: string[] = [];

  const exported = actionOptions(src);
  const options = objectOf(src, exported ?? undefined) ?? new Map<string, Value>();
  if (exported && src.code[exported.index] !== "{") byHand.push(`its options come from ${code(short(exported.text))}`);
  if (options.has("...")) byHand.push(`its options include \`...${short(options.get("...")!.text)}\``);
  const triggersValue = options.get("triggers");
  const triggers = objectOf(src, triggersValue) ?? new Map<string, Value>();
  if (triggersValue && !objectOf(src, triggersValue)) byHand.push(`its triggers come from ${code(short(triggersValue.text))}`);
  if (triggers.has("...")) byHand.push(`its triggers include \`...${short(triggers.get("...")!.text)}\``);

  if (triggers.get("api")?.text === "false") traits.push("not callable from the API");

  const scheduler = triggers.get("scheduler");
  if (scheduler) {
    const schedule = resolve(src, scheduler);
    if (/^\[\s*,?\s*\]/.test(schedule.text)) traits.push("its scheduler is empty, so it never runs on a schedule");
    else {
      traits.push("scheduled");
      scheduledLines.push(src.code[schedule.index] === "[" ? `\`${name}\`: \`${oneLine(schedule.text)}\`` : `\`${name}\`: set by ${code(short(schedule.text))}, so check the schedule by hand`);
    }
  }

  const actionModel = file.match(/^api\/models\/(.+)\/actions\/(\w+)\.(ts|js)$/);
  const isRecordAction = Boolean(actionModel && ["create", "update", "delete"].includes(actionModel[2]));
  const isShopifyRecordAction = isRecordAction && shopifyModels.has(actionModel![1]);
  const shopify = triggers.get("shopify");
  const shopifyTrigger = objectOf(src, shopify);
  const hasShopifyTrigger = Boolean(shopify && shopify.text !== "false");
  if (hasShopifyTrigger && !shopifyTrigger) byHand.push(`its Shopify trigger comes from ${code(short(shopify!.text))}`);
  // before framework 1.7, and for models with metafield fields, a webhook filter lives in the trigger
  const shopifyFilter = shopifyTrigger?.get("shopifyFilter");
  const filterText = shopifyFilter ? (strings(resolve(src, shopifyFilter).text)[0] ?? "") : "";
  const filterNote = filterText
    ? ` (shopifyFilter \`${filterText}\`: set it as the subscription's \`filter\`)`
    : shopifyFilter
      ? ` (shopifyFilter is set by ${code(short(shopifyFilter.text))}: check it by hand)`
      : "";
  const topicsOf = (value: Value | undefined): string[] => {
    if (!value) return [];
    const topics = resolve(src, value);
    if (src.code[topics.index] === "[") return strings(topics.text);
    byHand.push(`its webhook topics come from ${code(short(value.text))}`);
    return [];
  };
  const webhookTopics = topicsOf(shopifyTrigger?.get("webhooks"));
  if (webhookTopics.length) {
    traits.push(`webhooks: ${webhookTopics.join(", ")}`);
    webhookActionLines.push(`\`${name}\`: ${webhookTopics.map((topic) => `\`${topic}\``).join(", ")}${filterNote}`);
  } else if (hasShopifyTrigger || isShopifyRecordAction) {
    traits.push("runs for Shopify webhooks, syncs, and reconciliation");
    webhookActionLines.push(`\`${name}\`: topics come from \`shopify.app.toml\` or the Shopify connection settings${filterNote}`);
  }
  if (filterNote) traits.push("filters webhooks with shopifyFilter");

  const bigcommerce = triggers.get("bigcommerce");
  if (bigcommerce && bigcommerce.text !== "false") {
    const trigger = objectOf(src, bigcommerce);
    if (!trigger) byHand.push(`its BigCommerce trigger comes from ${code(short(bigcommerce.text))}`);
    const topics = topicsOf(trigger?.get("webhooks"));
    traits.push(`BigCommerce webhooks: ${topics.join(", ") || "none listed"}`);
    bigcommerceLines.push(`\`${name}\`: ${topics.map((topic) => `\`${topic}\``).join(", ") || "no topics listed, so check its trigger by hand"}`);
  }
  // sign-up, sign-in, password, and email triggers, a connected database, and any trigger added since
  const otherTriggers = [...triggers].filter(([key, value]) => !["api", "scheduler", "shopify", "bigcommerce", "..."].includes(key) && value.text !== "false").map(([key]) => key);
  if (otherTriggers.length) traits.push(`runs on ${otherTriggers.map(code).join(", ")}`);

  if (options.get("transactional")?.text === "false") traits.push("transactional: false");
  const timeout = options.get("timeoutMS");
  if (timeout) {
    const text = resolve(src, timeout).text;
    traits.push(`timeoutMS ${arithmetic(text) ?? `${code(short(text))}`}`);
  }
  if (/\bconnections\s*\??\.\s*shopify\b|\bconnections\s*:\s*\{[^{}]*\bshopify\b|\{[^{}]*\bshopify\b[^{}]*\}\s*=\s*(?:\w+\.)*connections\b/.test(src.code)) traits.push("calls Shopify");
  if (/\.\s*changed\s*\(/.test(src.code)) traits.push("checks record.changed");
  if (/preventCrossShopDataAccess/.test(src.code)) traits.push("shop tenancy check");
  if (/\btrigger\s*\??\.\s*type\b/.test(src.code)) traits.push("branches on trigger.type");
  if (/\bemails\s*\??\.\s*(sendMail|setTransport)/.test(src.code)) traits.push("sends email");
  if (/\bexport\s+(const|(async\s+)?function)\s+onSuccess\b|\bexport\s*\{[^}]*\bonSuccess\b/.test(src.code)) traits.push("has onSuccess");
  if (isRecordAction && unloadedModels.has(actionModel![1])) byHand.push("its model could not be loaded, so this can't tell whether Shopify webhooks run it");
  if (byHand.length) traits.push(`**check by hand**: ${byHand.join("; ")}`);

  actionRows.push(`| \`${name}\` | ${cell(traits.join("; ")) || "API only"} |`);
}

// ---------------------------------------------------------------- background jobs
// api.enqueue is called from actions, routes, loaders, shared code, and the browser, so every file counts.

// The index just after a type argument list such as <JobData<string>> that starts at `i`, or `i`.
function skipTypeArguments(text: string, i: number): number {
  if (text[i] !== "<") return i;
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    if (text[j] === "<") depth++;
    else if (text[j] === ">" && text[j - 1] !== "=" && --depth === 0) return j + 1;
    else if (text[j] === ";") return i;
  }
  return i;
}

// The top-level arguments of the call whose "(" is at `open`.
function callArguments(src: Source, open: number): Value[] {
  const end = closing(src.code, open);
  if (end < 0) return [];
  const found: Value[] = [];
  const add = (from: number, to: number) => {
    const index = nextToken(src.code, from);
    if (index < to) found.push({ text: src.plain.slice(index, to).trim(), index });
  };
  let start = open + 1;
  for (let i = start; i < end; i++) {
    const char = src.code[i];
    if ("([{".includes(char)) i = closing(src.code, i);
    else if (char === '"' || char === "'") i = skipString(src.code, i);
    else if (char === "`") i = skipTemplate(src.code, i);
    else if (char === ",") {
      add(start, i);
      start = i + 1;
    }
    if (i < 0) return found;
  }
  add(start, end);
  return found;
}

// The action a call enqueues: api.widget.publish for `(api as any)["widget"]!.publish`, or null when the
// code picks it while running, as in api[name].
function enqueueTarget(text: string): string | null {
  const target = oneLine(text)
    .replace(/\(\s*([\w$.]+)\s+as\s+[^()]+\)/g, "$1")
    .replace(/\[\s*(["'`])([\w$]+)\1\s*\]/g, ".$2")
    .replace(/\s+as\s+.+$/, "")
    .replace(/[?!\s]/g, "");
  return /^[\w$]+(\.[\w$]+)+$/.test(target) ? target : null;
}

const JOB_OPTIONS = ["queue", "maxConcurrency", "retries", "priority", "startAt", "id", "onDuplicateID"];
function describeJobOptions(src: Source, value: Value | undefined): string {
  if (!value || /^(undefined|null)$/.test(value.text)) return "with default options";
  const options = objectOf(src, value);
  if (!options) return `with options from ${code(short(value.text))}: check them by hand`;
  const spread = options.get("...");
  const queue = objectOf(src, options.get("queue"));
  const names = new Set([...options.keys(), ...(queue?.has("maxConcurrency") ? ["maxConcurrency"] : [])]);
  names.delete("...");
  const found = [...JOB_OPTIONS.filter((key) => names.has(key)), ...[...names].filter((key) => !JOB_OPTIONS.includes(key))];
  const queueName = queue?.get("name") ?? (queue ? undefined : options.get("queue"));
  const named = queueName && (strings(queueName.text).length === 1 && /^["'`]/.test(queueName.text) ? strings(queueName.text)[0] : short(queueName.text));
  return [
    found.length ? `with ${found.map(code).join(", ")}` : spread ? "" : "with default options",
    named ? `on queue ${code(named)}` : "",
    spread ? `${found.length ? "and " : "with "}options from \`...${short(spread.text)}\`: check them by hand` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

const enqueueLines: string[] = [];
const pageLines: string[] = [];
for (const file of codeFiles) {
  const src = await source(file);
  // Helpers often fetch a single page before deciding whether to enqueue a job.
  // Only the caller can tell us whether that page is the entire input.
  for (const match of src.code.matchAll(/\bapi\s*\.\s*(?:internal\s*\.\s*)?[\w$]+\s*\.\s*findMany\s*\(/g)) {
    const options = objectOf(src, callArguments(src, match.index! + match[0].length - 1)[0]);
    if (!options || options.has("...")) continue;
    const first = options.get("first");
    if (!first) continue;
    const size = resolve(src, first).text;
    if (!/^\d+$/.test(size)) continue;
    const query = match[0].slice(0, -1).replace(/\s/g, "");
    pageLines.push(`${at(src, match.index!)} ${code(query)} requests ${code(`first: ${size}`)}${options.has("sort") ? "" : " with no explicit sort"}.`);
  }
  if (!src.code.includes("enqueue")) continue;
  // const { enqueue: later } = api, or const later = api.enqueue
  const names = new Set(["enqueue"]);
  for (const match of src.code.matchAll(/\benqueue\s*:\s*([\w$]+)[^{}()]*\}\s*=\s*[\w$.]*api\b|\b([\w$]+)\s*=\s*[\w$.]*\bapi\s*\.\s*enqueue\b(?!\s*[(<?])/g)) names.add(match[1] ?? match[2]);
  const takenFromApi = names.size > 1 || /\b(?:const|let|var)\s*\{[^{}]*\benqueue\b[^{}]*\}\s*=\s*[\w$.]*api\b/.test(src.code) || /\bapi\s*:\s*\{[^{}]*\benqueue\b/.test(src.code);
  for (const match of src.code.matchAll(new RegExp(`(?<![\\w$])(${[...names].map((name) => name.replace(/\$/g, "\\$&")).join("|")})(?![\\w$])`, "g"))) {
    let open = nextToken(src.code, match.index! + match[0].length);
    if (src.code.startsWith("?.", open)) open = nextToken(src.code, open + 2);
    open = nextToken(src.code, skipTypeArguments(src.code, open));
    if (src.code[open] !== "(") continue;
    const before = src.code.slice(Math.max(0, match.index! - 200), match.index!).trimEnd();
    // `function enqueue(` and a method `enqueue() {` define something else
    if (/\bfunction\s*\*?$/.test(before)) continue;
    const params = callArguments(src, open);
    const first = params[0]?.text ?? "";
    const receiver = /\??\.$/.test(before) ? before.replace(/\s*\??\.$/, "") : null;
    // another library's queue.enqueue(job) isn't Gadget's, unless what it is given is an action
    const root = receiver && /([\w$]+)(?:\s*\??\.\s*[\w$]+)*$/.exec(receiver)?.[1];
    const fromApi =
      receiver === null
        ? (match[1] !== "enqueue" || takenFromApi || /\bapi\b/.test(first)) && !/^\s*(?::[^{;]*)?\{/.test(src.code.slice(closing(src.code, open) + 1))
        : /(?:\bapi|\bactAs\w+|\bapi\s+as\s+[^()]+\))!?$/.test(receiver) || /\bapi\b/.test(first) || Boolean(root && first.startsWith(`${root}.`));
    if (!fromApi || !params.length) continue;
    const target = enqueueTarget(first);
    enqueueLines.push(`${at(src, match.index!)} enqueues ${target ? `\`${target}\`` : `an action chosen while running, ${code(short(first))}: check by hand.`} ${target ? "" : "It is called "}${describeJobOptions(src, params[2])}`);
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
if (pageLines.length) {
  say("### Query page sizes (references/actions-and-transactions.md)");
  say();
  say("Trace each caller to see whether it reads more pages. Compare the last record on page one and the first on page two, including their order and any jobs they trigger.");
  say();
  list(pageLines);
  say();
}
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
if (bigcommerceLines.length) {
  say(`### Actions triggered by BigCommerce webhooks (references/bigcommerce.md)`);
  say();
  list(bigcommerceLines);
  say();
}
const bootFiles = files.filter((file) => /^api\/boot\/.+\.(ts|js)$/.test(file) && isCode(file));
if (bootFiles.length) {
  say(`### Boot plugins (references/actions-and-transactions.md)`);
  say();
  list(bootFiles.map((file) => `\`${file}\`: runs when the server starts, so register it on the new server before any route`));
  say();
}

// ---------------------------------------------------------------- routes and access control
// file names follow Gadget's routing rules: GET.ts is the folder's root, GET-[id].ts captures a
// parameter, GET-[[id]].ts an optional one, GET-[...].ts is a wildcard, and +scope.ts files are Fastify
// route plugins
const ROUTE_FILE = /^api\/routes\/((?:[^/]+\/)*)(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|ANY)(?:-([^/]+))?\.(ts|js)$/;
const routeFiles = files.filter((file) => ROUTE_FILE.test(file));
const routePlugins = files.filter((file) => /^api\/routes\/(.+\/)?\+[^/]+\.(ts|js)$/.test(file));
say(`## HTTP routes (${routeFiles.length})`);
say();
say(`Gadget route handlers are Fastify handlers, so on a Fastify server most of them move with small changes.`);
say();
list([
  ...routeFiles.map((file) => {
    const [, dirs, method, rest] = file.match(ROUTE_FILE)!;
    const path = `/${dirs}${rest ?? ""}`.replace(/\[\.\.\.[^\]]*\]/g, "*").replace(/\[\[([^\]]+)\]\]/g, ":$1?").replace(/\[([^\]]+)\]/g, ":$1").replace(/\/$/, "") || "/";
    return `\`${method} ${path}\` from \`${file}\``;
  }),
  ...routePlugins.map((file) => `Route plugin \`${file}\`: re-register its hooks or Fastify plugins on the new server`),
]);
say();

const permissionsFile = files.find((file) => /^accessControl\/permissions\.gadget\.(ts|js)$/.test(file));
const filterFiles = files.filter((file) => /^accessControl\/filters\/.+\.gelly$/.test(file));
// null when the file is missing or didn't load: the app has roles either way
let roles: Record<string, any> | null = null;
let rolesLine: string;
if (permissionsFile) {
  try {
    roles = ((await loadExport(permissionsFile, "permissions")).roles ?? {}) as Record<string, any>;
    // Data export writes each role's key, which is its storageKey in this file
    const describe = ([name, role]: [string, any]) => (role?.storageKey && role.storageKey !== name ? `\`${name}\` (key \`${role.storageKey}\`)` : `\`${name}\``);
    rolesLine = `Roles: ${Object.entries(roles).map(describe).join(", ") || "none found"}`;
  } catch (error) {
    problems.push(`\`${permissionsFile}\`: could not load the roles: ${reason(error)}`);
    rolesLine = `Roles unknown: could not load \`${permissionsFile}\`: ${reason(error)}`;
  }
} else {
  problems.push("`accessControl/permissions.gadget.ts`: not found, so the app's roles are missing from this inventory");
  rolesLine = "Roles unknown: `accessControl/permissions.gadget.ts` was not found";
}
say(`## Access control (references/shop-tenancy.md)`);
say();
list([rolesLine, ...filterFiles.map((file) => `Gelly filter: \`${file}\``)]);
// A matching filename or an action filter doesn't give a merchant read access.
const merchant = roles?.["shopify-app-users"];
if (roles && (merchant || /shopify\s*:/.test(settings) || shopifyModels.size || tomlFiles.length)) {
  say();
  say("### Merchant reads as `shopify-app-users`");
  say();
  if (!merchant) {
    say("Review merchant access. The permissions file has no `shopify-app-users` role.");
  } else {
    const reads: string[] = [];
    const bound = new Set<string>();
    for (const model of modelNames) {
      const grant = merchant.models?.[model]?.read;
      const label = `\`${model}\``;
      if (grant === undefined && merchant.default?.read === true) {
        reads.push(`${label} uses the role's default read. Review store isolation.`);
      } else if (grant === undefined || grant === false) {
        reads.push(`${label} has no read grant. Check whether merchants need this model.`);
      } else if (grant === true) {
        reads.push(`${label} allows unfiltered reads. Review store isolation.`);
      } else if (!grant?.filter) {
        reads.push(`${label} has a read filter with no source path. Verify it in Gadget.`);
      } else {
        const path = grant.filter;
        bound.add(path);
        reads.push(
          files.includes(path)
            ? `${label} reads through \`${path}\`. Verify the predicate.`
            : `${label} references a missing read filter \`${path}\`.`
        );
      }
    }
    for (const file of filterFiles) {
      if (file.startsWith("accessControl/filters/shopify/") && !bound.has(file)) {
        reads.push(`\`${file}\` is unused by merchant reads. Check whether it belongs to an action or another role.`);
      }
    }
    list(reads);
  }
  say();
  say("Verify intended reads in the embedded app as a merchant and test denial from another store. Keep operator-only models private.");
}
say();

// ---------------------------------------------------------------- frontend
const HOOKS = ["useFindMany", "useFindOne", "useFindFirst", "useFindBy", "useMaybeFindOne", "useMaybeFindFirst", "useGet", "useAction", "useGlobalAction", "useBulkAction", "useActionForm", "useList", "useTable", "useUser", "useSession", "useAuth", "useSignOut", "SignedIn", "SignedOut", "SignedInOrRedirect", "SignedOutOrRedirect", "AutoTable", "AutoForm", "AutoButton", "useEnqueue", "useView", "useQuery", "useMutation", "useFetch", "gadgetConfig"];
// apps created before the web/ layout keep their frontend in frontend/
const webFiles = codeFiles.filter((file) => file.startsWith("web/") || file.startsWith("frontend/"));
// the app's own client module, as ./api, ../lib/api.ts, or an alias such as @/api or ~/api
const CLIENT_IMPORT = /@gadgetinc\/|@gadget-client\/|(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](?:[@~]\/|(?:\.{1,2}\/)+)(?:[\w-]+\/)*api(?:\.\w+)?["']/;
const hookCounts = new Map<string, number>();
let liveQueries = 0;
const clientFiles: string[] = [];
for (const file of webFiles) {
  const src = await source(file);
  if (!CLIENT_IMPORT.test(src.plain)) continue;
  clientFiles.push(file);
  const usage = src.code.replace(/\bimport\s[^;]*?\bfrom\s*["'][^"']*["'];?/g, "");
  for (const hook of HOOKS) {
    const count = (usage.match(new RegExp(`\\b${hook}\\b`, "g")) ?? []).length;
    if (count) hookCounts.set(hook, (hookCounts.get(hook) ?? 0) + count);
  }
  liveQueries += (src.code.match(/\blive\s*:\s*true\b/g) ?? []).length;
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
function extensionTypes(toml: any): string[] {
  const types = [toml.type, ...[toml.extensions ?? []].flat().map((extension: any) => extension?.type)];
  return [...new Set(types.filter((type): type is string => typeof type === "string"))];
}
// an extension calls the app if it names a gadget.app URL, the app's own host (a custom domain), or a Gadget package
const appHosts = new Set<string>();
for (const toml of tomls.values()) {
  const url = toml.application_url;
  if (typeof url === "string" && URL.canParse(url)) appHosts.add(new URL(url).host);
}
const callsGadget = new RegExp(
  [String.raw`\.gadget\.app\b`, "@gadgetinc/shopify-extensions", "@gadget-client/", ...[...appHosts].map((host) => host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))].join("|")
);
// the storefront paths Shopify can forward to an app proxy
const callsAppProxy = /["'`(](?:https?:\/\/[^\s"'`/]+)?\/(?:apps|a|community|tools)\/[\w-]+/;
const extensionTomls = files.filter((file) => /(^|\/)shopify\.extension\.toml$/.test(file));
// folders in extensions/, and any other folder the app's config takes extensions from
const extensionDirs = [
  ...new Set([...files.filter((file) => /^extensions\/[^/]+\//.test(file)).map((file) => file.split("/").slice(0, 2).join("/")), ...extensionTomls.map((file) => file.split("/").slice(0, -1).join("/"))]),
].sort();
const extensionLines: string[] = [];
const sharedLines: string[] = [];
for (const dir of extensionDirs) {
  const tomlFile = `${dir}/shopify.extension.toml`;
  const callers: string[] = [];
  const proxyCallers: string[] = [];
  const otherFetches: string[] = [];
  for (const file of files.filter((file) => file.startsWith(`${dir}/`) && (isCode(file) || /\.(liquid|html)$/.test(file)) && !isTest(file))) {
    const src = isCode(file) ? await source(file) : null;
    const text = src ? src.plain : await read(file);
    if (callsGadget.test(text)) callers.push(file);
    if (callsAppProxy.test(text)) proxyCallers.push(file);
    if (!src || callers.includes(file)) continue;
    // a request to a URL that is built while running, or to a host the script doesn't know, may be to the app
    for (const match of src.code.matchAll(/(?<![\w$])fetch\s*\(/g)) {
      const url = callArguments(src, match.index! + match[0].length - 1)[0];
      if (!url) continue;
      const value = resolve(src, url).text;
      const start = /^["'`]((?:[^"'`$]|\$(?!\{))*)/.exec(value)?.[1];
      if (start && (start.startsWith("shopify:") || callsAppProxy.test(value))) continue;
      otherFetches.push(`${at(src, match.index!)} (${code(short(url.text))})`);
    }
  }
  let typeText = "";
  if (files.includes(tomlFile)) {
    try {
      const toml = parseToml(await read(tomlFile));
      const types = extensionTypes(toml);
      typeText = types.map((type) => `\`${type}\``).join(", ") || "no `type` found";
      if (callsGadget.test(JSON.stringify(toml))) callers.push(tomlFile);
    } catch (error) {
      typeText = "type unknown";
      problems.push(`\`${tomlFile}\`: could not read the TOML: ${reason(error)}`);
    }
  }
  const line = [
    typeText ? `\`${dir}\`: ${typeText}` : `\`${dir}\`: no \`shopify.extension.toml\`, so it isn't an extension. Copy it if an extension imports from it`,
    callers.length ? `Calls Gadget in ${callers.map(code).join(", ")}` : "",
    proxyCallers.length ? `Calls an app proxy in ${proxyCallers.map(code).join(", ")}` : "",
    otherFetches.length ? `Check by hand whether these requests go to the app: ${otherFetches.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(". ");
  (typeText ? extensionLines : sharedLines).push(line);
}
say(`## Shopify extensions (references/cutover.md)`);
say();
say(
  `Copy every one of these into the new project before its first \`shopify app deploy\`. A deploy releases only the extensions in the project it runs from, and the rest disappear from every store. Release the ones that call Gadget pointing at the new app before moving tokens (references/shopify-tokens.md).`
);
say();
list(extensionLines);
say();
if (sharedLines.length) {
  say(`### Other folders in \`extensions\``);
  say();
  list(sharedLines);
  say();
}

// ---------------------------------------------------------------- environment variables
// Vite sets these itself
const VITE_VARS = new Set(["MODE", "DEV", "PROD", "SSR", "BASE_URL"]);
const envNames = new Set<string>();
const dynamicEnv: string[] = [];
// the names taken in `const { A, B: b, C = 1 } = ...`, from the text between the braces
const destructured = (text: string) => text.split(",").map((part) => /^\s*([A-Za-z_]\w*)/.exec(part)?.[1]).filter((name): name is string => !!name);
for (const file of codeFiles) {
  const src = await source(file);
  for (const match of src.code.matchAll(/\b(process|import\.meta)\s*\??\.\s*env\b\s*(?:(?:\?\.)?\s*(\[)|\??\.\s*([A-Za-z_]\w*))?/g)) {
    let name = match[3];
    if (match[2]) {
      const open = match.index! + match[0].length - 1;
      const key = src.plain.slice(open + 1, closing(src.code, open)).trim();
      name = /^(["'`])(\w+)\1$/.exec(key)?.[2] ?? "";
      if (!name) dynamicEnv.push(`${at(src, match.index!)} (${code(short(key))})`);
    }
    if (name && !(match[1] === "import.meta" && VITE_VARS.has(name))) envNames.add(name);
  }
  for (const match of src.code.matchAll(/\b(?:const|let|var)\s*\{([^{}]*)\}\s*(?::[^=;(){}]*)?=\s*(?:process|import\.meta)\s*\.\s*env\b/g)) destructured(match[1]).forEach((name) => envNames.add(name));
  // Gadget also passes the variables to actions and routes as `config`
  if (!file.startsWith("api/")) continue;
  for (const match of src.plain.matchAll(/\bconfig\s*(?:\??\.\s*([A-Z][A-Z0-9_]*)\b|(?:\?\.)?\[\s*["'`]([A-Z][A-Z0-9_]*)["'`]\s*\])/g)) {
    if (src.code[match.index!] === "c") envNames.add(match[1] ?? match[2]);
  }
  for (const match of src.code.matchAll(/\b(?:const|let|var)\s*\{([^{}]*)\}\s*(?::[^=;(){}]*)?=\s*(?:\w+\s*\.\s*)?config\b(?!\s*[.([])|\bconfig\s*:\s*\{([^{}]*)\}/g)) {
    destructured(match[1] ?? match[2]).filter((name) => /^[A-Z][A-Z0-9_]*$/.test(name)).forEach((name) => envNames.add(name));
  }
}
const describeEnv = (name: string) => {
  if (GADGET_SET_VARS.includes(name)) return `\`${name}\`: set by Gadget, replace the code that reads it`;
  if (name.startsWith("GADGET_PUBLIC")) return `\`${name}\`: your own variable, which Gadget passes to the frontend. Rename it with the new bundler's public prefix, such as \`VITE_\` (references/frontend.md)`;
  return `\`${name}\`: copy the value to the new host`;
};
const sortedEnv = [...envNames].sort();
say(`## Environment variables (${envNames.size})`);
say();
list([
  ...sortedEnv.filter((name) => !GADGET_SET_VARS.includes(name)).map(describeEnv),
  ...sortedEnv.filter((name) => GADGET_SET_VARS.includes(name)).map(describeEnv),
  ...(dynamicEnv.length ? [`Variables whose name is chosen while running, so check by hand which ones they read: ${dynamicEnv.join(", ")}`] : []),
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
for (const file of codeFiles) {
  const { plain } = await source(file);
  for (const feature of FEATURES) {
    if (feature.pattern.test(plain)) featureHits.set(feature.label, [...(featureHits.get(feature.label) ?? []), file]);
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
const outsideRoles = Object.keys(roles ?? {}).filter((role) => !FRONTEND_ROLES.has(role));
const outsideRolesLine = !roles
  ? "Custom roles, which are often made for an API key: unknown, because the permissions file could not be read. Check the app's roles by hand"
  : outsideRoles.length
    ? `Custom roles, which are often made for an API key: ${outsideRoles.map((role) => `\`${role}\``).join(", ")}`
    : "No custom roles found, so outside callers use a built-in role or an admin API key";
say(`## Callers outside this repository (references/external-api-clients.md)`);
say();
say(`The pulled files can't show who calls the app from outside. Check each of these by hand:`);
say();
list([
  "API keys: list them in the production environment under Settings > API keys. Each key is at least one outside caller",
  outsideRolesLine,
  `${routeFiles.length} HTTP routes: each is a URL something calls. Third-party webhook URLs are saved in that service's dashboard`,
  "Other repositories, mobile apps, storefront themes, and automation tools that use `@gadget-client/*`, the app's `/api/graphql` endpoint, or the `/api/client/web.min.js` script",
  "A `gadget.app` domain can't be repointed, so every outside caller needs the new URL. A custom domain can, which keeps route URLs working",
]);
say();

// ---------------------------------------------------------------- the report
const heading = [
  `# Migration inventory`,
  ``,
  `Generated from \`${root}\` by the gadget-migration skill. Each section names the reference that covers it.`,
  ``,
  `## Completeness`,
  ``,
  ...(problems.length
    ? [`**This inventory is incomplete.** The script could not read these, so what they hold is missing below. Fix each one and run it again, or list what it holds by hand:`, ``, ...problems.map((problem) => `- ${problem}`)]
    : [`Every model and the permissions file loaded. The other sections come from a text scan, so confirm them against the code.`]),
  ``,
];
console.log([...heading, ...out].join("\n"));
if (problems.length) {
  console.error("The inventory is incomplete. Could not read:");
  for (const problem of problems) console.error(`- ${problem.replace(/`/g, "")}`);
  process.exitCode = 1;
}
