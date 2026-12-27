// Runs the Internal API export script from references/data-export.md against a stand-in for the
// generated client (fixtures/fake-gadget-client), and checks that the skill sends records through
// Settings > Data export first. Run with: node --test "tests/**/*.test.ts"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { blocks } from "./integration/snippets.ts";

const fakeClient = fileURLToPath(new URL("./fixtures/fake-gadget-client", import.meta.url));
const script = blocks("data-export.md", "scripts/export-model.ts")[0];
const workDirs: string[] = [];

// A scratch project holding the script and the fake client under node_modules.
function project() {
  const dir = mkdtempSync(join(tmpdir(), "gadget-export-"));
  workDirs.push(dir);
  mkdirSync(join(dir, "node_modules", "@gadget-client"), { recursive: true });
  cpSync(fakeClient, join(dir, "node_modules", "@gadget-client", "my-app"), { recursive: true });
  writeFileSync(join(dir, "export-model.ts"), script);
  return dir;
}

function run(dir: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--import", join(fakeClient, "instant-timers.js"), "export-model.ts", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GADGET_EXPORT_API_KEY: "test-key", FAKE_CALL_LOG: join(dir, "calls.log"), FAKE_WAIT_LOG: join(dir, "waits.log"), ...env },
  });
}

const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);
const ids = (file: string) => lines(file).map((line) => Number(JSON.parse(line).id));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

after(() => workDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("the Internal API export script in data-export.md", () => {
  it("writes every record once, in id order, 250 per request", () => {
    const dir = project();
    const result = run(dir, ["widget"], { FAKE_TOTAL: "600" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /exported 600 records this run from widget/);
    assert.deepEqual(ids(join(dir, "widget.ndjson")), range(1, 600));
    const calls = lines(join(dir, "calls.log")).map((line) => JSON.parse(line));
    assert.deepEqual(calls, [{ model: "widget", first: 250 }, { model: "widget", first: 250, after: "250" }, { model: "widget", first: 250, after: "500" }]);
    // quotes, backslashes, and non-ASCII text survive as one JSON document per line
    assert.equal(JSON.parse(lines(join(dir, "widget.ndjson"))[0]).name, 'record "1" \\ ünï');
  });

  it("creates an empty file for a zero-row export or catch-up", () => {
    const dir = project();
    for (const args of [["widget"], ["widget", "2026-11-01T00:00:00Z"]]) {
      const result = run(dir, args, { FAKE_TOTAL: "0" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(join(dir, args.length === 1 ? "widget.ndjson" : "widget.changes.ndjson"), "utf8"), "");
    }
  });

  it("waits and retries when a request fails, with a longer wait each time", () => {
    const dir = project();
    const result = run(dir, ["widget"], { FAKE_TOTAL: "600", FAKE_FAIL_CALLS: "2,3,4" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(ids(join(dir, "widget.ndjson")), range(1, 600));
    assert.deepEqual(lines(join(dir, "waits.log")).map(Number), [2000, 4000, 8000]);
    assert.match(result.stderr, /GGT_TOO_MANY_REQUESTS/);
  });

  it("stops after 8 failed attempts and continues from the saved cursor on the next run", () => {
    const dir = project();
    const failed = run(dir, ["widget"], { FAKE_TOTAL: "600", FAKE_FAIL_CALLS: "2,3,4,5,6,7,8,9" });
    assert.notEqual(failed.status, 0);
    assert.deepEqual(ids(join(dir, "widget.ndjson")), range(1, 250));
    assert.equal(JSON.parse(readFileSync(join(dir, "widget.cursor"), "utf8")).cursor, "250");
    // no wait is longer than a minute
    assert.equal(Math.max(...lines(join(dir, "waits.log")).map(Number)), 60_000);

    const resumed = run(dir, ["widget"], { FAKE_TOTAL: "600" });
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.deepEqual(ids(join(dir, "widget.ndjson")), range(1, 600));
    assert.equal(existsSync(join(dir, "widget.cursor")), false);
  });

  it("cannot silently skip the first page after losing or truncating the output or changing the filter", () => {
    const dir = project();
    const args = ["widget", "2026-11-01T00:00:00Z"];
    assert.notEqual(run(dir, args, { FAKE_TOTAL: "600", FAKE_FAIL_CALLS: "2,3,4,5,6,7,8,9" }).status, 0);
    const file = join(dir, "widget.changes.ndjson");
    const rejectResume = (query: string[]) => {
      const result = run(dir, query, { FAKE_TOTAL: "600" });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Checkpoint does not match/);
    };
    rejectResume(["widget", "2026-11-02T00:00:00Z"]);
    writeFileSync(file, lines(file)[0] + "\n");
    rejectResume(args);
    rmSync(file);
    rejectResume(args);
    assert.equal(existsSync(file), false);
  });

  it("refuses to append a new snapshot to a completed one", () => {
    const dir = project();
    assert.equal(run(dir, ["widget"], { FAKE_TOTAL: "5" }).status, 0);
    const result = run(dir, ["widget"], { FAKE_TOTAL: "3" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Existing output without a checkpoint/);
    assert.deepEqual(ids(join(dir, "widget.ndjson")), range(1, 5));
  });

  for (const partial of [false, true]) {
    it(`resumes a ${partial ? "partial" : "complete"} page written before the cursor was saved`, () => {
      const dir = project();
      const output = join(dir, "widget.ndjson");
      const died = run(dir, ["widget"], { FAKE_TOTAL: "600", FAKE_DIE_AFTER_PAGE: "2" });
      assert.equal(died.status, 1);
      assert.deepEqual(ids(output), range(1, 500));
      const checkpoint = JSON.parse(readFileSync(join(dir, "widget.cursor"), "utf8"));
      assert.equal(checkpoint.cursor, "250");
      if (partial) writeFileSync(output, readFileSync(output).subarray(0, checkpoint.bytes + 10));

      const resumed = run(dir, ["widget"], { FAKE_TOTAL: "600" });
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.deepEqual(ids(output), range(1, 600));
      assert.equal(existsSync(join(dir, "widget.cursor")), false);
    });
  }

  it("reaches a namespaced model and names its files after it", () => {
    const dir = project();
    const result = run(dir, ["billing/invoice"], { FAKE_TOTAL: "3" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(ids(join(dir, "billing.invoice.ndjson")), [1, 2, 3]);
    assert.equal(JSON.parse(lines(join(dir, "calls.log"))[0]).model, "billing/invoice");
  });

  it("exports only changed records to a separate file when given a time", () => {
    const dir = project();
    const result = run(dir, ["widget", "2026-11-01T00:00:00Z"], { FAKE_TOTAL: "2" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(lines(join(dir, "calls.log"))[0]).filter, { updatedAt: { greaterThanOrEqual: "2026-11-01T00:00:00Z" } });
    assert.deepEqual(ids(join(dir, "widget.changes.ndjson")), [1, 2]);
    assert.equal(existsSync(join(dir, "widget.ndjson")), false);
  });

  it("starts the second catch-up from the first page, because a finished run deletes its checkpoint", () => {
    const dir = project();
    const since = "2026-11-01T00:00:00Z";
    const first = run(dir, ["widget", since], { FAKE_TOTAL: "600" });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(existsSync(join(dir, "widget.changes.cursor")), false);

    // Each new catch-up needs a clean output path.
    renameSync(join(dir, "widget.changes.ndjson"), join(dir, "widget.changes.first.ndjson"));
    rmSync(join(dir, "calls.log"));
    const second = run(dir, ["widget", since], { FAKE_TOTAL: "600" });
    assert.equal(second.status, 0, second.stderr);
    // with the checkpoint left behind, this run would resume after id 500 and skip changes to ids 1 to 500
    assert.equal(JSON.parse(lines(join(dir, "calls.log"))[0]).after, undefined);
    assert.deepEqual(ids(join(dir, "widget.changes.ndjson")), range(1, 600));
  });

  it("fails with the model's name when the model doesn't exist", () => {
    const dir = project();
    const result = run(dir, ["wigdet"], { FAKE_TOTAL: "2" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no model named wigdet/);
  });
});

describe("the data step", () => {
  const skillDir = fileURLToPath(new URL("../../skills/gadget/gadget-migration/", import.meta.url));
  const read = (path: string) => readFileSync(join(skillDir, path), "utf8");

  it("starts with Data export and keeps the Internal API script as the fallback", () => {
    const reference = read("references/data-export.md");
    const dataExport = reference.indexOf("## Export with Data export");
    const internalApi = reference.indexOf("## Export with the Internal API");
    assert.ok(dataExport > 0 && internalApi > dataExport, "Data export comes before the Internal API script");
    assert.match(read("SKILL.md"), /Order of work[\s\S]*\*\*Map the schema and export data\*\* with \*\*Settings\*\* > \*\*Data export\*\*/);
  });

  it("sends no one to the CSV export or says there is no full export", () => {
    const files = readdirSync(skillDir, { recursive: true, encoding: "utf8" }).filter((file) => /\.(md|ts)$/.test(file));
    for (const file of files) {
      assert.doesNotMatch(read(file), /CSV export|no (full|bulk) (database )?(export|file download)/i, file);
    }
  });
});
