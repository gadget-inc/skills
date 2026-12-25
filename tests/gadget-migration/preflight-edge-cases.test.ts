// Run with: node --test "tests/**/*.test.ts"
// Spellings and layouts scripts/preflight.ts once missed or misread, and how the command line ends when it
// can't check anything. Each platform's own checks are in platforms-<platform>.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { preflight } from "../../skills/gadget/gadget-migration/scripts/preflight.ts";
import { keyLine, parseYaml } from "../../skills/gadget/gadget-migration/scripts/checks/read-config.ts";
import * as scan from "../../skills/gadget/gadget-migration/scripts/checks/source-scan.ts";

const script = fileURLToPath(new URL("../../skills/gadget/gadget-migration/scripts/preflight.ts", import.meta.url));

function withApp<T>(files: Record<string, string>, test: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "preflight-edge-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return test(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const pkg = (dependencies: Record<string, string> = {}, rest: object = {}) => JSON.stringify({ dependencies, ...rest }, null, 2);
// "id file:line" for every finding whose id matches
const found = (files: Record<string, string>, id: RegExp, only?: string[]) =>
  withApp(files, (dir) => preflight(dir, only).findings.filter((f) => id.test(f.id)).map((f) => `${f.id} ${f.file ?? ""}${f.line ? `:${f.line}` : ""}`.trim()));

describe("environment variables read another way", () => {
  const slash = (code: string) => found({ "package.json": pkg(), "app/a.server.ts": code }, /^common\/(app-url-slash|gadget-variable)$/);

  it("reads brackets, optional chaining, and destructuring", () => {
    assert.deepEqual(slash('const url = `${process.env["GADGET_APP_URL"]}api/callback`;\n'), ["common/app-url-slash app/a.server.ts:1"]);
    assert.deepEqual(slash("const url = process.env?.GADGET_APP_URL + 'api/callback';\n"), ["common/app-url-slash app/a.server.ts:1"]);
    assert.deepEqual(slash("const url = process.env.GADGET_APP_URL! + 'api/callback';\n"), ["common/app-url-slash app/a.server.ts:1"]);
    assert.equal(scan.normalizeSource('if (process.env.A!=="1" || process.env.B! === "2") go();'), 'if (process.env.A!=="1" || process.env.B === "2") go();');
    assert.deepEqual(slash('\nconst {\n  PORT = "3000",\n  GADGET_ENV: environment,\n} = process.env;\nconst app = process.env.GADGET_APP;\n'), [
      "common/gadget-variable app/a.server.ts:4",
      "common/gadget-variable app/a.server.ts:6",
    ]);
  });

  it("keeps every line where it was", () => {
    for (const code of [
      'const {\n  A,\n  B: b,\n  C = "1",\n}\n  = process.env;\nlet x;\n',
      "const {\n  A,\n  ...rest\n} = process.env;\n",
      "const { A, B = make(1, 2) } = process.env;\n",
      "const w = new Worker<\n  Job,\n  () => void\n>(\n  'q',\n);\n",
      'process.env[\n  "A"\n];\n',
    ]) {
      const out = scan.normalizeSource(code);
      assert.equal(out.split("\n").length, code.split("\n").length, out);
    }
    // a rest element or a call as a default can't be split into one read per name
    for (const code of ["const { A, ...rest } = process.env;", "const { A, B = make(1, 2) } = process.env;", "const { A } = process.env.NESTED;"]) assert.equal(scan.normalizeSource(code), code);
    assert.equal(scan.normalizeSource('const { A, B: b, C = "1" } = process.env;'), 'const A = process.env.A, b = process.env.B, C = process.env.C ?? "1";');
  });

  it("reads files with Windows line endings and a byte order mark", () => {
    assert.deepEqual(slash("\uFEFFconst a = 1;\r\n\r\nconst env = process.env.GADGET_ENV;\r\n"), ["common/gadget-variable app/a.server.ts:3"]);
    // JSON.parse refuses the mark, and the package.json then looks empty
    assert.deepEqual(found({ "package.json": `\uFEFF${pkg({ bullmq: "5.58.0" })}` }, /redis-eviction/), ["common/redis-eviction"]);
    // "\\" and "\r\n" continue a line, so this CMD is on one line with its script
    const dockerfile = 'FROM node:22\r\nCOPY . .\r\nCMD npm run \\\r\n  docker-start\r\n';
    assert.deepEqual(found({ "package.json": pkg({}, { scripts: { "docker-start": "prisma migrate deploy && npm run start" } }), Dockerfile: dockerfile }, /migrate-on-start/), ["common/migrate-on-start Dockerfile:3"]);
  });
});

describe("queue workers and clients made another way", () => {
  const worker = (code: string) => found({ "package.json": pkg({ bullmq: "5.58.0", ioredis: "5.8.2" }), "app/worker.server.ts": code }, /worker-sigterm/);

  it("finds a BullMQ worker with type arguments, a namespace, require, or import()", () => {
    for (const code of [
      'import { Worker } from "bullmq";\nconst w = new Worker<Payload, Map<string, number>>("external", run);\n',
      'import * as bullmq from "bullmq";\nconst w = new bullmq.Worker("external", run);\n',
      'const { Worker } = require("bullmq");\nconst w = new Worker("external", run);\n',
      'const { Worker } = await import("bullmq");\nconst w = new Worker("external", run);\n',
    ]) {
      assert.deepEqual(worker(code), ["common/worker-sigterm app/worker.server.ts:2"], code);
    }
  });

  it("says nothing about a Worker from somewhere else", () => {
    assert.deepEqual(worker('import * as threads from "node:worker_threads";\nconst w = new threads.Worker("./hash.js");\n'), []);
    // not one of the packages the checks know, so its name stays
    assert.equal(scan.normalizeSource("new threads.Worker<Job>(file)"), "new threads.Worker(file)");
  });

  it("finds a pg pool from require and from the package's default export", () => {
    const pool = (code: string) => found({ "package.json": pkg({ pg: "8.23.1" }), "vercel.json": "{}", "app/db.server.ts": code }, /pg-pool/, ["vercel"]);
    assert.deepEqual(pool('const { Pool } = require("pg");\nconst pool = new Pool();\n'), ["vercel/pg-pool app/db.server.ts:2"]);
    assert.deepEqual(pool('import pg from "pg";\nconst pool = new pg.Pool();\n'), ["vercel/pg-pool app/db.server.ts:2"]);
  });

  it("finds an upload parser and Hookdeck's signature check that come from require", () => {
    const upload = 'const multer = require("multer");\n';
    assert.deepEqual(found({ "package.json": pkg({ multer: "2.0.2" }), "vercel.json": "{}", "app/upload.server.ts": upload }, /multipart-upload/, ["vercel"]), ["vercel/multipart-upload app/upload.server.ts:1"]);
    const route = 'const { checkHookdeck } = require("../hookdeck.server");\nexport const action = async ({ request }) => {\n  await checkHookdeck(request);\n  await authenticate.webhook(request);\n};\n';
    const hookdeck = { "package.json": pkg(), "app/routes/webhooks.ts": route, "shopify.app.toml": '[webhooks]\napi_version = "2026-10"\n[[webhooks.subscriptions]]\ntopics = ["orders/create"]\nuri = "https://hkdk.events/abc123"\n' };
    assert.deepEqual(found(hookdeck, /no-hookdeck-signature/, ["hookdeck"]).length, 1);
    assert.deepEqual(found({ ...hookdeck, "app/hookdeck.server.ts": 'exports.checkHookdeck = (request) => request.headers.get("x-hookdeck-signature");\n' }, /no-hookdeck-signature/, ["hookdeck"]), []);
  });

  it("finds the clients Workers can't use when they come from require", () => {
    const files = { "package.json": pkg({ "@prisma/client": "6.19.3", pg: "8.23.1" }), "wrangler.jsonc": "{}", "app/db.server.ts": 'const { PrismaClient } = require("@prisma/client");\nconst pg = require("pg");\nexport const pool = new pg.Pool();\n' };
    assert.deepEqual(found(files, /prisma-client|module-scope-client/, ["cloudflare"]), ["cloudflare/prisma-client app/db.server.ts:1", "cloudflare/module-scope-client app/db.server.ts:3"]);
  });
});

describe("Prisma schemas in other places", () => {
  const datasource = (provider: string) => `datasource db {\n  provider = "${provider}"\n  url      = env("DATABASE_URL")\n}\n`;
  const sqlite = 'CREATE TABLE "Session" ("expires" DATETIME);\n';
  const check = (files: Record<string, string>) => found({ "package.json": pkg(), ...files }, /sqlite/).sort();

  it('reads provider = "postgres", which Prisma accepts for postgresql', () => {
    assert.deepEqual(check({ "prisma/schema.prisma": datasource("postgres"), "prisma/migrations/1_init/migration.sql": sqlite }), ["common/sqlite-migration prisma/migrations/1_init/migration.sql:1"]);
  });

  it("finds the datasource of a schema split over several files", () => {
    const files = { "prisma/schema/db.prisma": datasource("postgresql"), "prisma/schema/session.prisma": "model Session {\n  id String @id\n}\n" };
    assert.deepEqual(check({ ...files, "prisma/schema/migrations/1_init/migration.sql": sqlite }), ["common/sqlite-migration prisma/schema/migrations/1_init/migration.sql:1"]);
    // where Prisma kept them before the folder became stable
    assert.deepEqual(check({ ...files, "prisma/migrations/1_init/migration.sql": sqlite }), ["common/sqlite-migration prisma/migrations/1_init/migration.sql:1"]);
    assert.deepEqual(check({ "prisma/schema/db.prisma": datasource("sqlite") }), ["common/prisma-sqlite prisma/schema/db.prisma:2"]);
  });

  it("reads the migrations folder from prisma.config.ts", () => {
    for (const path of ['"db/migrations"', 'path.join("db", "migrations")']) {
      const config = `import path from "node:path";\nexport default defineConfig({ schema: "prisma/schema.prisma", migrations: { path: ${path} } });\n`;
      const files = { "prisma/schema.prisma": datasource("postgresql"), "prisma.config.ts": config, "db/migrations/migration_lock.toml": 'provider = "sqlite"\n', "db/migrations/1_init/migration.sql": sqlite };
      assert.deepEqual(check(files), ["common/sqlite-migration db/migrations/1_init/migration.sql:1", "common/sqlite-migration-lock db/migrations/migration_lock.toml:1"]);
    }
  });

  it("ignores a provider in a comment", () => {
    assert.deepEqual(check({ "prisma/schema.prisma": '// provider = "sqlite"\ndatasource db {\n  // provider = "sqlite"\n  provider = "postgresql"\n}\n' }), []);
  });
});

describe("YAML anchors, aliases, and merge keys", () => {
  it("resolves them, and keeps the line each key came from", () => {
    const yaml = parseYaml(
      [
        "defaults: &web",
        "  type: web",
        "  region: &region virginia",
        "services:",
        "  - <<: *web",
        "    name: first",
        "  - &second",
        "    name: second",
        "    region: *region",
        "  - <<: [*second, *web]",
        "    name: third",
        "  - { <<: *web, name: fourth }",
        "ports: &ports [1, 2]",
        "again: *ports",
      ].join("\n")
    );
    assert.deepEqual(yaml.services, [
      { name: "first", type: "web", region: "virginia" },
      { name: "second", region: "virginia" },
      { name: "third", region: "virginia", type: "web" },
      { name: "fourth", type: "web", region: "virginia" },
    ]);
    assert.deepEqual(yaml.again, [1, 2]);
    assert.equal(keyLine(yaml.services[0], "type"), 2);
    assert.equal(keyLine(yaml.services[0], "name"), 6);
  });

  it("stops on what it can't resolve, instead of reading it as text", () => {
    for (const text of ["a: *missing", 'schedule: */5 * * * *', "a: [&x 1]", "- &x name: web", "a:\n  <<: text"]) assert.throws(() => parseYaml(text), Error, text);
  });

  it("checks a render.yaml that shares settings through an anchor", () => {
    const shared = "envVarGroups: []\nservices:\n  - &app\n    type: web\n    name: my-app-web\n    runtime: docker\n    dockerCommand: npm run docker-start\n    plan: starter\n  - <<: *app\n    type: worker\n    name: my-app-worker\n    dockerCommand: npm run worker\n";
    const files = { "package.json": pkg({}, { scripts: { "docker-start": "prisma migrate deploy && npm run start" } }), "render.yaml": shared };
    const all = found(files, /^render\//);
    assert.ok(all.includes("render/migrate-on-start render.yaml:7"), all.join("\n"));
    // the worker's own dockerCommand, over the one it merges in
    assert.ok(all.includes("render/worker-command render.yaml:12"), all.join("\n"));
  });

  it("asks for a check by hand when the anchor is missing, or the file is render.yml", () => {
    assert.deepEqual(found({ "package.json": pkg(), "render.yaml": "services:\n  - <<: *app\n    name: web\n" }, /^render\//), ["render/blueprint-unreadable render.yaml"]);
    assert.deepEqual(found({ "package.json": pkg(), "render.yml": "services: []\n" }, /^render\//), ["render/blueprint-unreadable render.yml"]);
  });
});

describe("Inngest functions without semicolons", () => {
  const body = (code: string) =>
    found(
      { "package.json": pkg({ inngest: "4.18.0" }), "app/inngest/client.ts": 'import { Inngest } from "inngest"\nexport const inngest = new Inngest({ id: "app" })\n', "app/inngest/functions.ts": `import { inngest } from "./client"\nexport const sync = inngest.createFunction({ id: "sync", triggers: [{ event: "a" }] }, async ({ step }) => {\n${code}\n})\n` },
      /work-outside-step/,
      ["inngest"]
    );

  it("doesn't read the line after an awaited step as what it awaits", () => {
    assert.deepEqual(body('  await step.run("one", () => first())\n  const next = 1\n  await step.sleep("wait", "1h")\n  return next'), []);
    assert.deepEqual(body('  await step.run("one", () => first())\n  await second()'), ["inngest/work-outside-step app/inngest/functions.ts:4"]);
  });
});

describe("the command line", () => {
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    return { status, stdout, stderr };
  };
  const app = { "package.json": pkg(), "render.yaml": "services: []\n" };

  it("prints its usage with --help", () => {
    const help = run("--help");
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^Usage: node scripts\/preflight\.ts/);
    assert.match(help.stdout, /trigger-dev/);
  });

  it("takes --platform=fly-io as well as --platform fly-io", () => {
    withApp(app, (dir) => {
      for (const args of [["--platform=fly-io"], ["--platform", "fly-io"]]) assert.deepEqual(JSON.parse(run(dir, "--json", ...args).stdout).platforms, ["common", "fly-io"]);
    });
  });

  it("exits 2 with a message when it can't tell what to check", () => {
    withApp({ ...app, "empty/notes.txt": "x" }, (dir) => {
      for (const [args, message] of [
        [[dir, "--platform"], /--platform needs a name/],
        [[dir, "--platform", "--json"], /--platform needs a name/],
        [[dir, "--platfrom", "render"], /unknown option: --platfrom/],
        [[dir, join(dir, "empty")], /one app directory at a time/],
        [[join(dir, "missing")], /missing is not a directory/],
        [[join(dir, "package.json")], /package\.json is not a directory/],
        [[join(dir, "empty")], /no package\.json and no platform config/],
      ] as [string[], RegExp][]) {
        const result = run(...args);
        assert.equal(result.status, 2, args.join(" "));
        assert.match(result.stderr, message);
        assert.equal(result.stdout, "");
      }
    });
  });

  it("runs through a symlink to the skill's folder", () => {
    withApp(app, (dir) => {
      symlinkSync(dirname(script), join(dir, "linked"));
      const result = spawnSync(process.execPath, [join(dir, "linked/preflight.ts"), dir, "--json"], { encoding: "utf8" });
      assert.deepEqual(JSON.parse(result.stdout).platforms, ["common", "render"]);
    });
  });
});
