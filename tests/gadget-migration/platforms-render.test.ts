// Run with: node --test "tests/**/*.test.ts"
// The Render checks in scripts/checks/render.ts against fixtures/preflight/render-bad and render-good,
// and the Blueprint in references/platforms/render.md against the same checks.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { parseYaml } from "../../skills/gadget/gadget-migration/scripts/checks/read-config.ts";
import { preflight } from "../../skills/gadget/gadget-migration/scripts/preflight.ts";
import { block } from "./platform-blocks.ts";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/preflight/${name}`, import.meta.url));
const renderFindings = (dir: string) => preflight(dir, ["render"]).findings.filter((f) => f.id.startsWith("render/"));
const where = (f: { id: string; file?: string; line?: number }) => `${f.id} ${f.file}:${f.line}`;

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function copyOf(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "render-preflight-"));
  temps.push(dir);
  cpSync(fixture(name), dir, { recursive: true });
  return dir;
}

describe("Render checks on render-bad", () => {
  const findings = renderFindings(fixture("render-bad"));
  const expected: [string, "error" | "warning" | "manual", string, number][] = [
    ["render/keyvalue-eviction", "error", "render.yaml", 48],
    ["render/keyvalue-persistence", "error", "render.yaml", 51],
    // no dockerCommand: runs the Dockerfile's CMD, the web server
    ["render/worker-command", "error", "render.yaml", 27],
    // pnpm
    ["render/worker-command", "error", "render.yaml", 36],
    ["render/shutdown-delay", "error", "render.yaml", 31],
    ["render/shutdown-delay", "manual", "render.yaml", 32],
    ["render/migrate-on-start", "warning", "render.yaml", 41],
    ["render/no-migrations", "warning", "render.yaml", 8],
    ["render/prisma-generate", "error", "render.yaml", 8],
    ["render/health-check", "warning", "render.yaml", 3],
    ["render/single-instance", "warning", "render.yaml", 3],
    ["render/open-to-internet", "warning", "render.yaml", 56],
    ["render/open-to-internet", "warning", "render.yaml", 52],
    ["render/migrations-through-pool", "error", "render.yaml", 20],
    ["render/owner-skips-rls", "error", "prisma/migrations/20261101000000_init/migration.sql", 4],
    ["render/env-group-secret", "error", "render.yaml", 63],
    ["render/env-group-reference", "error", "render.yaml", 65],
    ["render/cron-job", "manual", "render.yaml", 42],
    ["render/free-plan", "warning", "render.yaml", 7],
    ["render/free-plan", "warning", "render.yaml", 58],
    ["render/region", "error", "render.yaml", 22],
    ["render/disk", "warning", "render.yaml", 9],
    ["render/workflows-start", "warning", "app/services/start-reconciliation.server.ts", 8],
  ];

  for (const [id, severity, file, line] of expected) {
    it(`reports ${id} at ${file}:${line}`, () => {
      const found = findings.find((f) => f.id === id && f.file === file && f.line === line);
      assert.ok(found, `missing ${id} at ${file}:${line}; got:\n${findings.map(where).join("\n")}`);
      assert.equal(found.severity, severity);
      assert.ok(found.fix.length > 0 && found.message.length > 0);
      assert.match(found.docs ?? "", /^https:\/\/docs\.gadget\.dev\/guides\/moving-to-another-platform/);
    });
  }

  it("reports nothing else", () => {
    assert.equal(findings.length, expected.length, findings.map(where).join("\n"));
  });

  it("retries pooled migrations on the direct URL without terminating other sessions", () => {
    const fix = findings.find((f) => f.id === "render/migrations-through-pool")!.fix;
    assert.match(fix, /idle pooled connection.*direct URL/);
    assert.doesNotMatch(fix, /pg_terminate_backend/);
  });

  it("fixes the RLS bypass without sharing the runtime URL with previews", () => {
    const fix = findings.find((f) => f.id === "render/owner-skips-rls")!.fix;
    assert.match(fix, /DATABASE_URL.*sync: false.*each service/);
    assert.match(fix, /DIRECT_DATABASE_URL.*migrations/);
    assert.match(fix, /preview/i);
    assert.doesNotMatch(fix, /in a dashboard environment group/);
  });

  it("gives the error text a reader will see", () => {
    const text = (id: string) => findings.find((f) => f.id === id)?.error;
    assert.equal(text("render/keyvalue-eviction"), 'IMPORTANT! Eviction policy is allkeys-lru. It should be "noeviction"');
    assert.match(text("render/migrations-through-pool") ?? "", /pg_advisory_lock\(72707369\)/);
    assert.equal(text("render/no-migrations"), "The table `public.Session` does not exist in the current database.");
    assert.equal(text("render/prisma-generate"), "@prisma/client did not initialize yet");
  });
});

describe("Render checks on render-good", () => {
  it("reports nothing", () => {
    const findings = renderFindings(fixture("render-good"));
    assert.deepEqual(findings.map(where), []);
  });
});

describe("native Node services with a SQL schema", () => {
  const blueprint = `services:
  - type: web
    name: test-web
    runtime: node
    healthCheckPath: /healthz
    preDeployCommand: node setup.js --schema-only
    startCommand: node server.js
    envVars:
      - key: DATABASE_URL
        sync: false
  - type: worker
    name: test-worker
    runtime: node
    buildCommand: npm ci
    startCommand: node worker.js
    maxShutdownDelaySeconds: 60
`;
  function check(yaml: string, files: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "render-sql-"));
    temps.push(dir);
    for (const [path, text] of Object.entries({
      "render.yaml": yaml,
      "schema.sql": "create table widget (id bigint primary key);",
      "package.json": JSON.stringify({ scripts: { migrate: "node setup.js --schema-only", worker: "node missing.js" } }),
      "setup.js": "",
      "server.js": "",
      "worker.js": "",
      ...files,
    })) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return renderFindings(dir);
  }

  it("checks the worker's literal entry point relative to its own rootDir", () => {
    assert.deepEqual(check(blueprint), []);
    const missing = check(blueprint.replace("node worker.js", "node ./no-such-file.js"));
    assert.deepEqual(missing.map(where), ["render/worker-entrypoint render.yaml:15"]);
    assert.equal(missing[0].severity, "error");
    assert.match(missing[0].message, /no-such-file\.js/);
    const nested = blueprint.replace("    buildCommand", "    rootDir: ./jobs\n    buildCommand");
    assert.deepEqual(check(nested).map(where), ["render/worker-entrypoint render.yaml:16"]);
    assert.deepEqual(check(nested, { "jobs/worker.js": "" }), []);
    const malformed = nested.replace("    healthCheckPath: /healthz\n", "");
    assert.deepEqual(check(malformed, { "jobs/package.json": "{" }).map((f) => f.id), ["render/health-check"]);
  });

  it("also checks a worker script without losing the package manager warning", () => {
    const yaml = blueprint.replace("node worker.js", "npm run worker");
    const found = check(yaml);
    assert.deepEqual(found.map((f) => f.id).sort(), ["render/worker-command", "render/worker-entrypoint"]);
    const generated = { scripts: { preworker: "node generate.js", worker: "node missing.js" } };
    assert.deepEqual(check(yaml, { "package.json": JSON.stringify(generated) }).map((f) => f.id), ["render/worker-command"]);
  });

  it("doesn't treat generated or dynamic paths as missing source files", () => {
    assert.deepEqual(check(blueprint.replace("npm ci", "npm ci && npm run build").replace("worker.js", "dist/jobs.js")), []);
    assert.deepEqual(check(blueprint.replace("worker.js", "$ENTRY.js")), []);
    assert.deepEqual(check(blueprint.replace("worker.js", "generated.js"), { "package.json": '{"scripts":{"postinstall":"node generate.js"}}' }), []);
  });

  const noMigration = blueprint.replace(/    preDeployCommand: .*\n/, "");
  it("uses a nested web service's own schema and package scripts", () => {
    const nested = noMigration.replace("    healthCheckPath", "    rootDir: ./app\n    healthCheckPath");
    assert.deepEqual(check(nested), []);
    const ddl = { "app/migrations/001.sql": "alter table widget add column sku text;" };
    assert.deepEqual(check(nested, ddl).map((f) => f.id), ["render/sql-migrations"]);
    const setup = nested.replace("    startCommand: node server.js", "    preDeployCommand: npm run setup\n    startCommand: node server.js");
    assert.deepEqual(check(setup, { ...ddl, "app/package.json": '{"scripts":{"setup":"psql -f migrations/001.sql"}}' }), []);
  });

  it("asks how the database gets its tables when the SQL step disappears", () => {
    const missing = check(noMigration);
    assert.deepEqual(missing.map(where), ["render/sql-migrations render.yaml:2"]);
    assert.equal(missing[0].severity, "manual");
    assert.match(missing[0].message, /schema\.sql/);
    assert.deepEqual(check(blueprint.replace("node setup.js --schema-only", "npm run migrate")), []);
    assert.deepEqual(check(noMigration.replace("node server.js", "npm run migrate && node server.js")), []);
  });

  it("ignores test fixtures, query files and unrelated services", () => {
    assert.deepEqual(check(noMigration, { "schema.sql": "select * from widget;", "tests/schema.sql": "create table dummy (id int);" }), []);
    assert.deepEqual(check(noMigration.replace("DATABASE_URL", "REDIS_URL")), []);
    assert.deepEqual(check(noMigration.replace("runtime: node", "runtime: static")), []);
  });
});

describe("the Blueprint in render.md", () => {
  it("isolates the runtime URLs and gives only the migrating web services direct access", () => {
    const { environments } = parseYaml(block("render.md", "render.yaml")).projects[0];
    assert.deepEqual(environments.map((env: any) => env.name), ["production", "staging"]);
    const urls = (node: any, key: string) => (node.envVars ?? []).filter((v: any) => v.key === key);
    for (const env of environments) {
      for (const group of env.envVarGroups) assert.deepEqual(urls(group, "DATABASE_URL"), []);
      const consumers = env.services.filter((s: any) => s.type === "web" || s.type === "worker");
      assert.deepEqual(consumers.map((s: any) => s.type).sort(), ["web", "worker"]);
      for (const service of consumers) {
        assert.deepEqual(urls(service, "DATABASE_URL"), [{ key: "DATABASE_URL", sync: false }], service.name);
        const direct = { key: "DIRECT_DATABASE_URL", fromDatabase: { name: env.databases[0].name, property: "connectionString" } };
        assert.deepEqual(urls(service, "DIRECT_DATABASE_URL"), service.type === "web" ? [direct] : [], service.name);
      }
    }
  });

  it("passes the Render checks, apart from the reminder about its cron job", () => {
    const dir = copyOf("render-good");
    writeFileSync(join(dir, "render.yaml"), block("render.md", "render.yaml"));
    const findings = renderFindings(dir);
    assert.deepEqual(findings.map((f) => `${f.severity} ${f.id}`), ["manual render/cron-job"]);
  });
});

describe("database URLs in Render environment groups", () => {
  function check({ linked = false, local = false, setting = "" } = {}) {
    const dir = copyOf("render-good");
    const yaml = `services:
  - type: web
    name: test-web
    runtime: docker
    healthCheckPath: /healthz
    dockerCommand: npm run start
    preDeployCommand: npx prisma migrate deploy
    envVars:
      - key: DIRECT_DATABASE_URL
        fromDatabase: { name: my-app-db, property: connectionString }
      - fromGroup: my-app-config
      ${linked ? "- fromGroup: my-app-secrets" : ""}
      ${local ? "- { key: DATABASE_URL, sync: false }" : ""}
envVarGroups:
  - name: my-app-config
    envVars:
      - { key: APP_ENV, value: test }
      ${setting ? "- { key: DATABASE_URL, " + setting + " }" : ""}
`;
    writeFileSync(join(dir, "render.yaml"), yaml);
    return renderFindings(dir);
  }

  it("asks for a dashboard check only when a linked group could supply a missing runtime URL", () => {
    const findings = check({ linked: true });
    assert.deepEqual(findings.map((f) => [f.id, f.severity]), [["render/shared-database-url", "manual"]]);
    assert.match(findings[0].message, /my-app-secrets/);
    assert.deepEqual(check({ linked: true, local: true }), []);
    assert.deepEqual(check(), []);
  });

  it("flags a visible shared URL without printing its value or recommending a shared secret", () => {
    for (const [setting, id] of [
      ["value: postgres://secret.example/test", "render/shared-database-url"],
      ["sync: false", "render/env-group-secret"],
      ["fromDatabase: { name: my-app-db, property: connectionString }", "render/env-group-reference"],
    ]) {
      const findings = check({ setting });
      assert.deepEqual(findings.map((f) => f.id), [id]);
      assert.match(findings[0].fix, /DATABASE_URL.*sync: false.*each service/);
      assert.doesNotMatch(JSON.stringify(findings), /secret\.example/);
    }
  });

  it("distinguishes a preview override from a copy of the same URL", () => {
    const setting = "value: postgres://db/live, previewValue: postgres://db/";
    assert.deepEqual(check({ setting: setting + "test" }), []);
    assert.deepEqual(check({ setting: setting + "live" }).map((f) => f.id), ["render/shared-database-url"]);
  });
});

describe("the Workflows start worker in render.md", () => {
  it("isn't reported for SIGTERM, because it returns the worker to the code that starts it", () => {
    const dir = copyOf("render-good");
    mkdirSync(join(dir, "app/jobs"), { recursive: true });
    writeFileSync(join(dir, "app/jobs/reconcile-all-shops.server.ts"), block("render.md", "app/jobs/reconcile-all-shops.server.ts"));
    const ids = preflight(dir, ["render"]).findings.map((f) => f.id);
    assert.ok(!ids.includes("common/worker-sigterm"), ids.join(", "));
    assert.ok(!ids.includes("render/workflows-start"), ids.join(", "));
  });
});

describe("a service with dockerfilePath", () => {
  const template = 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm run build\nCMD ["npm", "run", "docker-start"]\n';
  const withService = (dir: string, path: string) => {
    const yaml = readFileSync(join(dir, "render.yaml"), "utf8").replace("    dockerCommand: npm run start\n", `    dockerCommand: npm run start\n    dockerfilePath: ${path}\n`);
    writeFileSync(join(dir, "render.yaml"), yaml);
  };

  it("reads that Dockerfile for prisma generate, not the root one", () => {
    const dir = copyOf("render-good");
    writeFileSync(join(dir, "Dockerfile.render"), readFileSync(join(dir, "Dockerfile"), "utf8"));
    writeFileSync(join(dir, "Dockerfile"), template);
    withService(dir, "./Dockerfile.render");
    assert.deepEqual(renderFindings(dir).map(where), []);
  });

  it("reports prisma-generate when that Dockerfile skips it, even though the root one runs it", () => {
    const dir = copyOf("render-good");
    writeFileSync(join(dir, "Dockerfile.render"), template);
    withService(dir, "Dockerfile.render");
    const found = renderFindings(dir);
    assert.deepEqual(found.map(where), ["render/prisma-generate render.yaml:10"]);
    assert.match(found[0].message, /nothing in Dockerfile\.render runs prisma generate/);
  });
});

describe("render/workflows-start", () => {
  it("gives the start limits, and points at the queued worker in the reference", () => {
    const found = preflight(fixture("render-bad"), ["render"]).findings.find((f) => f.id === "render/workflows-start")!;
    assert.match(found.message, /50 a minute on Hobby and 150 a second on Pro or higher/);
    const heading = /"([^"]+)" in (references\/platforms\/render\.md)/.exec(found.fix)!;
    const reference = readFileSync(fileURLToPath(new URL(`../../skills/gadget/gadget-migration/${heading[2]}`, import.meta.url)), "utf8");
    assert.ok(reference.includes(`### ${heading[1]}\n`), heading[1]);
  });
});

describe("a render.yaml the script can't read", () => {
  it("asks for a check by hand instead of passing", () => {
    const dir = copyOf("render-good");
    writeFileSync(join(dir, "render.yaml"), "services:\n  - type: web\n   name: misaligned\n");
    const findings = renderFindings(dir);
    assert.deepEqual(findings.map((f) => `${f.severity} ${f.id}`), ["manual render/blueprint-unreadable"]);
  });
});
