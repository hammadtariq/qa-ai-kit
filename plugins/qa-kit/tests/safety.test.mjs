// The kit's safety promises: the assertion lock, the TestRail approval gate and batch create, a digest that
// never shows a broken run as clean, scripts that run from any folder, and antd detection with other extras.
// Run: node --test 'plugins/qa-kit/tests/*.test.mjs'

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, cpSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { removedMatchers } from "../scripts/assertions.mjs";

const PLUGIN = resolve(import.meta.dirname, "..");
const SCRIPTS = join(PLUGIN, "templates", ".qa", "scripts");
const tmp = (name) => mkdtempSync(join(tmpdir(), `qa-kit-${name}-`));

// ---------------------------------------------------------------- assertion lock

const SPEC = `test('t', async ({ page }) => {
  await expect(page.getByText('Total')).toHaveText('Rs 5,000');
});`;

test("assertion lock: commenting an assertion out, or putting it behind if (false), counts as removing it", () => {
  assert.equal(removedMatchers(SPEC, SPEC.replace("  await expect", "  // await expect")).length, 1);
  assert.equal(removedMatchers(SPEC, SPEC.replace("  await expect", "  /* await expect").replace(");\n}", "); */\n}")).length, 1);
  assert.equal(removedMatchers(SPEC, SPEC.replace("  await expect", "  if (false) await expect")).length, 1);
  assert.equal(removedMatchers(SPEC, SPEC.replace("5,000", "4,000")).length, 1);
});

test("assertion lock: healing a locator, re-indenting or adding a comment is not a change", () => {
  assert.deepEqual(removedMatchers(SPEC, SPEC.replace("getByText('Total')", "getByTestId('total')")), []);
  assert.deepEqual(removedMatchers(SPEC, SPEC.replace("  await expect", "    // the order total\n    await expect")), []);
  // "//" inside a string is not a comment.
  const url = "await expect(page).toHaveURL('https://shop.test/orders');";
  assert.equal(removedMatchers(url, url.replace("orders", "cart")).length, 1);
  // "expect" inside a locator's text is not the start of the assertion.
  const wordy = `await expect(page.getByText("We expect delivery on Monday")).toBeVisible();`;
  assert.deepEqual(removedMatchers(wordy, wordy.replace(`getByText("We expect delivery on Monday")`, `getByRole("status")`)), []);
  // A return that was already there, and test.fixme (the healer's rules ask for it), are fine.
  const guarded = SPEC.replace("  await expect", "  if (!ready) return;\n  await expect");
  assert.deepEqual(removedMatchers(guarded, guarded.replace("getByText('Total')", "getByTestId('total')")), []);
  assert.deepEqual(removedMatchers(SPEC, SPEC.replace("  await expect", "  test.fixme(true, 'possible product bug');\n  await expect")), []);
});

test("assertion lock: an early return or test.skip added above an assertion counts as a change", () => {
  assert.deepEqual(removedMatchers(SPEC, SPEC.replace("  await expect", "  return;\n  await expect")), ["added: return;"]);
  assert.deepEqual(removedMatchers(SPEC, SPEC.replace("  await expect", "  return\n  await expect")), ["added: return;"]);
  assert.deepEqual(removedMatchers(SPEC, SPEC.replace("  await expect", "  test.skip();\n  await expect")), ["added: test.skip("]);
  assert.deepEqual(removedMatchers(SPEC, SPEC.replace("  await expect", "  // return;\n  await expect")), []);
});

// ---------------------------------------------------------------- TestRail server

// One tools/call against a fake TestRail that fails the `failAt`-th add_case. Returns the tool's text and the requests.
async function callTool(name, args, { config, failAt = 0 } = {}) {
  const requests = [];
  const http = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
      if (req.url.includes("add_case") && requests.length === failAt) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Field :title is too long" }));
      }
      res.end(JSON.stringify({ id: 100 + requests.length, ...(body ? JSON.parse(body) : {}) }));
    });
  }).listen(0, "127.0.0.1");
  await once(http, "listening");
  const dir = tmp("testrail");
  mkdirSync(join(dir, ".qa"));
  writeFileSync(join(dir, ".qa", "config.json"), JSON.stringify({ testrail: { projectId: 1, ...config } }));
  const server = spawn("node", [join(PLUGIN, "mcp", "testrail-server.mjs")], {
    env: { ...process.env, QA_PROJECT_DIR: dir, TESTRAIL_URL: `http://127.0.0.1:${http.address().port}`, TESTRAIL_USER: "u", TESTRAIL_API_KEY: "k" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n");
  const [line] = await once(server.stdout, "data");
  server.stdin.end();
  http.close();
  const { result } = JSON.parse(String(line));
  return { text: result.content[0].text, isError: !!result.isError, requests };
}

const REVIEW = { reviewField: { field: "custom_case_review_status", draft: 1, approved: 2 } };

test("testrail: approving a case is refused as a number, as text, and on new cases without a review field", async () => {
  for (const value of [2, "2", "Approved", " 2", 3]) {
    const res = await callTool("testrail_update_case", { case_id: "C5", fields: { custom_case_review_status: value } }, { config: REVIEW });
    assert.match(res.text, /^Refused/, `value ${JSON.stringify(value)}`);
    assert.equal(res.requests.length, 0);
  }
  const added = await callTool("testrail_add_cases", { section_id: 7, cases: [{ title: "z", fields: { custom_review_status: "2" } }] });
  assert.match(added.text, /^Refused/);
  assert.equal(added.requests.length, 0);
});

test("testrail: a batch that fails part-way reports what it created, so a retry doesn't duplicate", async () => {
  const cases = ["a", "b", "c", "d"].map((title) => ({ title }));
  const res = await callTool("testrail_add_cases", { section_id: 7, cases }, { config: REVIEW, failAt: 3 });
  const out = JSON.parse(res.text);
  assert.deepEqual(out.created.map((c) => c.title), ["a", "b"]);
  assert.equal(out.failed.title, "c");
  assert.deepEqual(out.failed.not_attempted, ["d"]);
  assert.equal(res.requests.length, 3);
  // Nothing created yet: a plain error, safe to retry as a whole.
  const first = await callTool("testrail_add_cases", { section_id: 7, cases }, { config: REVIEW, failAt: 1 });
  assert.equal(first.isError, true);
});

// ---------------------------------------------------------------- digest

function digest(report) {
  const dir = tmp("digest");
  if (report) {
    mkdirSync(join(dir, "reports"));
    writeFileSync(join(dir, "reports", "results.json"), JSON.stringify(report));
  }
  return spawnSync("node", [join(SCRIPTS, "summary.mjs"), "--print"], { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_TOKEN: "" } }).stdout;
}
const stats = (s) => ({ expected: 0, unexpected: 0, flaky: 0, skipped: 0, duration: 10, ...s });

test("digest: a run that crashed or left no report is red, never green", () => {
  assert.match(digest(null), /^:red_circle:[\s\S]*\*No test ran:\*/);
  assert.match(digest({ suites: [], stats: stats({ skipped: 12 }) }), /^:red_circle:[\s\S]*\*No test ran:\* every test was skipped/);
  // Tests ran and the report still lists an error: red, but not "did not complete".
  assert.match(digest({ suites: [], stats: stats({ expected: 40 }), errors: [{ message: "teardown failed" }] }), /^:red_circle:[\s\S]*\*The run reported an error:\* teardown failed/);
  const crashed = digest({ suites: [], stats: stats(), errors: [{ message: "Error: Process from config.webServer was not able to start.\n  at x" }] });
  assert.match(crashed, /^:red_circle:[\s\S]*did not complete:\* Error: Process from config\.webServer was not able to start\.\n/);
  assert.match(digest({ suites: [], stats: stats({ expected: 4 }) }), /^:large_green_circle:/);
  // The error is plain text in Slack: no login from a URL, no link or mention markup.
  const unsafe = digest({ suites: [], stats: stats(), errors: [{ message: "connect to https://qa:s3cret@db.test failed <!channel>" }] });
  assert.match(unsafe, /connect to \[address removed\] failed &lt;!channel&gt;/);
  assert.doesNotMatch(unsafe, /s3cret/);
  // A password with an @ in it, and a login that straddles the 300-character cut.
  const tricky = digest({ suites: [], stats: stats(), errors: [{ message: `${"x".repeat(285)} https://qa:p@ss@w0rd@db.test/app down` }] });
  assert.doesNotMatch(tricky, /p@ss|w0rd|qa:/);
  assert.match(tricky, /x \[address/);
  for (const password of ["a/b", "a#b", "a?b"]) {
    const out = digest({ suites: [], stats: stats(), errors: [{ message: `postgres://qa:${password}Zq9@db.test/app refused` }] });
    assert.match(out, /\* \[address removed\] refused/, password);
    assert.doesNotMatch(out, /Zq9|qa:/, password);
  }
  // An email in the path: the address goes whole, not cut down to a host that was never called.
  const email = digest({ suites: [], stats: stats(), errors: [{ message: "GET https://staging.shop.test/users/ali@example.test/orders returned 500" }] });
  assert.match(email, /\* GET \[address removed\] returned 500/);
});

// ---------------------------------------------------------------- scripts run from any folder

test("cases.mjs and mcp-guard.mjs run from a folder with # in its name and through a symlink", () => {
  const dir = join(tmp("paths"), "client #2");
  cpSync(SCRIPTS, join(dir, ".qa", "scripts"), { recursive: true });
  const run = (script, cwd = dir) => spawnSync("node", [script, "tracker"], { cwd, encoding: "utf8" });
  assert.equal(run(".qa/scripts/cases.mjs").stdout.trim(), "none");
  const link = join(tmp("paths"), "link");
  symlinkSync(dir, link);
  assert.equal(run(join(link, ".qa", "scripts", "cases.mjs")).stdout.trim(), "none");
  // The guard with no command prints its usage: proof that it ran.
  assert.match(run(".qa/scripts/mcp-guard.mjs").stderr, /usage: mcp-guard/);
});

test("hard-graders.mjs runs from a folder with a space in its name", () => {
  const dir = join(tmp("paths"), "my evals");
  mkdirSync(dir);
  cpSync(join(PLUGIN, "evals", "hard-graders.mjs"), join(dir, "hard-graders.mjs"));
  assert.match(spawnSync("node", [join(dir, "hard-graders.mjs")], { encoding: "utf8" }).stderr, /usage: hard-graders/);
});

// ---------------------------------------------------------------- installer

test("installer: antd is detected and added even when --with asks for other extras", () => {
  const dir = tmp("antd");
  writeFileSync(join(dir, "package.json"), '{"name":"shop","dependencies":{"antd":"^5.0.0"}}');
  const out = JSON.parse(execFileSync("node", [join(PLUGIN, "scripts", "install-templates.mjs"), PLUGIN, dir, "--with=a11y"], { encoding: "utf8" }));
  assert.deepEqual(out.detected.extras.sort(), ["a11y", "antd"]);
  assert.ok(existsSync(join(dir, "e2e", "support", "antd.ts")));
  assert.ok(existsSync(join(dir, "e2e", "support", "a11y.ts")));
});
