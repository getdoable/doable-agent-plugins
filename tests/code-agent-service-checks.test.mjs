import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { maskSecrets } from "../plugins/doable-code-context/scripts/code-agent-page.mjs";
import {
  ServiceHelper,
  readServiceState,
  readServices,
  removeService,
  saveResult,
  saveService,
} from "../plugins/doable-code-context/scripts/code-agent-service-checks.mjs";
import { parseArgs, service, serviceDir } from "../plugins/doable-code-context/scripts/code-agent-service.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "plugins", "doable-code-context", "scripts", "code-agent-service.mjs");
// Built from parts, so that the release verifier's check for keys in the repository does not find a test key.
const KEY = ["sk", "doable", "checks0123456789abcdefghij"].join("-");
// The version of the test plugin folder's .mcp.json: the helper sends it, as the serving session does.
const VERSION = "9.8.7";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (ms) => new Date(ms).toISOString();

// A machine that setup set up (its config.json), with a folder of repositories and a plugin folder of its own (a setup
// with DOABLE_CODE_AGENT_PLUGIN_DIR) whose .mcp.json names Doable MCP at `mcpUrl`. Its clock starts at T0. `env` is the
// helper's environment as the start script gives it: the machine's key and the folder of all machines.
function machine(t, mcpUrl = "http://127.0.0.1:9/mcp") {
  const base = mkdtempSync(join(tmpdir(), "code-agent-checks-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const folder = join(base, "repos");
  mkdirSync(folder);
  const pluginDir = join(base, "plugin");
  mkdirSync(pluginDir);
  const mcp = { type: "http", url: mcpUrl, headers: { Authorization: "Bearer ${DOABLE_API_KEY}", "X-Doable-Plugin-Version": VERSION } };
  writeFileSync(join(pluginDir, ".mcp.json"), JSON.stringify({ mcpServers: { doable: mcp } }));
  const env = { PATH: "/usr/bin:/bin", DOABLE_CODE_AGENT_HOME: join(base, "home"), DOABLE_API_KEY: KEY };
  const dir = serviceDir(env, "mac-mini-1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ folder, machine: "mac-mini-1", pluginDir }));
  const clock = { now: T0 };
  return { base, folder, env, dir, clock };
}

// The helper of the machine, on the machine's clock, with the page's mask. `noReport` keeps it from sending the report
// (the tells then stay in service-state.json).
function helperOf(m, { noReport = false, checkLimitMs } = {}) {
  const env = noReport ? { ...m.env, DOABLE_CODE_AGENT_NO_REPORT: "1" } : m.env;
  return new ServiceHelper({ dir: m.dir, machine: "mac-mini-1", env, mask: (text) => maskSecrets(text), now: () => m.clock.now, checkLimitMs });
}

// A round of the helper at `ms` after T0.
async function roundAt(m, helper, ms) {
  m.clock.now = T0 + ms;
  await helper.round();
  return readServiceState(m.dir);
}

// A fake Doable MCP: its /code-agent/services keeps each request (its method, path, headers and body) and answers with
// `answer(body, n)` (n from 1 for the first request): { status, json }, by default 200 with no tell taken.
async function fakeDoable(t, answer = () => ({ status: 200, json: { told: [], check_now: [] } })) {
  const requests = [];
  const server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => {
      requests.push({ method: request.method, path: request.url, headers: request.headers, text, body: JSON.parse(text) });
      const { status, json } = answer(JSON.parse(text), requests.length);
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(json));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { requests, url: `http://127.0.0.1:${server.address().port}/mcp` };
}

// A script service whose check ends with the code in the file `code` (0 when it is not there), and writes one line to
// the file `runs` for each run.
function countedScript(m, id = "vpn") {
  const code = join(m.base, `${id}-code`);
  const runs = join(m.base, `${id}-runs`);
  saveService(m.dir, { id, label: "Office VPN", kind: "script", description: "The VPN to the internal sites.", command: `echo run >> '${runs}'; exit "$(cat '${code}' 2>/dev/null || echo 0)"` }, T0);
  return {
    runs: () => (existsSync(runs) ? readFileSync(runs, "utf8").split("\n").filter(Boolean).length : 0),
    exitWith: (value) => writeFileSync(code, `${value}\n`),
  };
}

function printedBy(command) {
  const printed = [];
  return Promise.resolve(command((line) => printed.push(line))).then(() => printed);
}

// ---------------------------------------------------------------------------------------------------------------------
// The service command
// ---------------------------------------------------------------------------------------------------------------------

test("service save records a service in services.json, readable only by its owner, and replaces the one with the same id in its place", async (t) => {
  const m = machine(t);
  const save = (options) => printedBy((print) => service("save", { machine: "mac-mini-1", ...options }, m.env, print));
  assert.deepEqual(await save({ id: "vpn", label: " Office VPN ", kind: "script", description: "The VPN to the internal sites.", command: "curl -sf https://intranet.example/health" }), [
    "Saved the service vpn (script). The helper of the Always on service takes it at its next round, in 30 seconds or less.",
  ]);
  await save({ id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki's home page in Chrome: OK when it shows the page list, a failure when it shows a sign-in page." });
  await save({ id: "crm", label: "CRM", kind: "none" });
  const file = join(m.dir, "services.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(file, "utf8")).services;
  assert.deepEqual(saved.map(({ saved_at: _at, ...entry }) => entry), [
    { id: "vpn", label: "Office VPN", description: "The VPN to the internal sites.", kind: "script", command: "curl -sf https://intranet.example/health" },
    { id: "wiki", label: "Team wiki", description: "", kind: "agent", look: "Open the wiki's home page in Chrome: OK when it shows the page list, a failure when it shows a sign-in page." },
    { id: "crm", label: "CRM", description: "", kind: "none" },
  ]);
  assert.ok(saved.every((entry) => !Number.isNaN(Date.parse(entry.saved_at))));
  // The same id again: the new record takes the old one's place, also with another kind.
  await save({ id: "vpn", label: "VPN", kind: "agent", look: "Open an internal site: OK when it loads." });
  assert.deepEqual(readServices(m.dir).map((entry) => [entry.id, entry.kind, entry.label]), [
    ["vpn", "agent", "VPN"],
    ["wiki", "agent", "Team wiki"],
    ["crm", "none", "CRM"],
  ]);
});

test("service save refuses a value outside Doable's limits, a kind without its command or look words, a Doable API key, and a 51st service", async (t) => {
  const m = machine(t);
  const save = (options) => service("save", { machine: "mac-mini-1", id: "vpn", label: "Office VPN", kind: "script", command: "exit 0", ...options }, m.env, () => {});
  const refusals = [
    [{ id: "Office_VPN" }, /^Error: The id must be 1 to 40 characters, each a lowercase letter, a digit or '-', and start with a letter or a digit\.$/],
    [{ id: "-vpn" }, /^Error: The id must be/],
    [{ id: "v".repeat(41) }, /^Error: The id must be/],
    [{ label: "L".repeat(61) }, /^Error: The label must be 1 to 60 characters, on one line\.$/],
    [{ label: "Office\nVPN" }, /^Error: The label must be/],
    [{ label: "  " }, /^Error: The label must be/],
    [{ description: "d".repeat(301) }, /^Error: The description must be 300 characters or fewer\.$/],
    [{ kind: "web" }, /^Error: The kind must be script, agent or none\.$/],
    [{ command: undefined }, /^Error: A script service needs a command/],
    [{ look: "Open it." }, /^Error: A script service needs a command \(a shell command that ends with code 0 when the service works\), and takes no look words\.$/],
    [{ kind: "agent", command: undefined }, /^Error: An agent service needs look words/],
    [{ kind: "agent", look: "Open it." }, /^Error: An agent service needs look words \(what to open or call, what OK looks like, what a failure looks like\), and takes no command\.$/],
    [{ kind: "none" }, /^Error: A service of the kind none \(a service that this machine cannot reach\) takes no command and no look words\.$/],
    [{ command: `curl -H "Authorization: Bearer ${KEY}" https://intranet.example` }, /^Error: The command holds a Doable API key: take it out\.$/],
    [{ kind: "agent", command: undefined, look: `Sign in with ${KEY}.` }, /^Error: The look words hold a Doable API key: take it out\.$/],
    [{ description: `Uses ${KEY}` }, /^Error: The description holds a Doable API key: take it out\.$/],
  ];
  for (const [options, refusal] of refusals) await assert.rejects(save(options), refusal, JSON.stringify(options));
  assert.equal(existsSync(join(m.dir, "services.json")), false);
  // Contrast: the limits themselves are taken.
  await save({ id: `v${"p".repeat(39)}`, label: "L".repeat(60), description: "d".repeat(300) });
  assert.equal(readServices(m.dir).length, 1);

  // 50 services and no more; a new record of a recorded id is still taken.
  for (let n = 2; n <= 50; n += 1) saveService(m.dir, { id: `svc-${n}`, label: `Service ${n}`, kind: "script", command: "exit 0" });
  await assert.rejects(save({ id: "one-more" }), /^Error: This machine records 50 services or fewer: remove one first \(service remove\)\.$/);
  await save({ id: "svc-2", label: "Service two" });
  assert.equal(readServices(m.dir).length, 50);
});

test("the service command takes the machine from --machine, else from DOABLE_MACHINE_NAME, and fails for a machine that is not set up", async (t) => {
  const m = machine(t);
  const options = { id: "vpn", label: "Office VPN", kind: "script", command: "exit 0" };
  await service("save", options, { ...m.env, DOABLE_MACHINE_NAME: "mac-mini-1" }, () => {});
  assert.deepEqual(readServices(m.dir).map((entry) => entry.id), ["vpn"]);
  await assert.rejects(service("save", options, m.env, () => {}), /^Error: Give the machine's name with --machine, or in DOABLE_MACHINE_NAME\.$/);
  await assert.rejects(service("list", {}, { ...m.env, DOABLE_MACHINE_NAME: "mac-mini-2" }, () => {}), /^Error: No code agent "mac-mini-2" is set up on this machine: run setup first\.$/);
  await assert.rejects(service("list", { machine: ".." }, m.env, () => {}), /^Error: --machine must be 1 to 64 characters/);

  // The command line: `service` and its action, the action's own options, and --ok or --failed with no value.
  assert.deepEqual(parseArgs(["service", "save", "--id", "vpn", "--label", "Office VPN", "--kind", "script", "--command", "exit 0"]), {
    command: "service",
    action: "save",
    options: { id: "vpn", label: "Office VPN", kind: "script", command: "exit 0" },
  });
  assert.deepEqual(parseArgs(["service", "result", "--id", "vpn", "--failed", "--note", "a sign-in page"]).options, { id: "vpn", ok: false, note: "a sign-in page" });
  assert.deepEqual(parseArgs(["service", "result", "--ok", "--id", "vpn"]).options, { id: "vpn", ok: true });
  assert.throws(() => parseArgs(["service", "result", "--id", "vpn", "--ok", "--failed"]), /^Error: Give --ok or --failed, not both\.$/);
  assert.throws(() => parseArgs(["service", "list", "--id", "vpn"]), /^Error: service list does not take --id: it takes --machine\.$/);
  assert.throws(() => parseArgs(["service", "edit"]), /^Error: Use service save, remove, list, show, check, result\.$/);
  assert.deepEqual(parseArgs(["page", "--machine", "m", "--port", "off"]).options, { machine: "m", port: "off" });
  assert.throws(() => parseArgs(["page", "--port", "on"]), /^Error: --port must be a whole number from 1 to 65535\.$/);

  // The serving session runs the command with the start script's environment: the machine's name, and the folder of all
  // machines.
  const shown = execFileSync(process.execPath, [script, "service", "show", "--id", "vpn"], { env: { ...m.env, DOABLE_MACHINE_NAME: "mac-mini-1" }, encoding: "utf8" });
  assert.match(shown, /^id: vpn\nlabel: Office VPN\nkind: script\ndescription: \ncommand: exit 0\nsaved at: \S+ \(its first save as a script service\)\nstate: not checked yet, no check yet\n$/);
});

test("service remove, list, show and result: a result goes to its own file, and only for a recorded script or agent service", async (t) => {
  const m = machine(t);
  const run = (action, options) => printedBy((print) => service(action, { machine: "mac-mini-1", ...options }, m.env, print));
  assert.deepEqual(await run("list", {}), ["No service is recorded on this machine."]);
  saveService(m.dir, { id: "vpn", label: "Office VPN", kind: "script", command: "exit 0" });
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki: OK when it shows the page list." });
  saveService(m.dir, { id: "crm", label: "CRM", kind: "none" });
  assert.deepEqual(await run("list", {}), [
    "vpn: Office VPN (script check); not checked yet, no check yet",
    "wiki: Team wiki (agent check); not checked yet, no check yet",
    "crm: CRM (not on this machine); not here",
  ]);
  assert.ok((await run("show", { id: "wiki" })).includes("look: Open the wiki: OK when it shows the page list."));

  assert.deepEqual(await run("result", { id: "wiki", ok: false, note: " A sign-in page. " }), [
    "Saved the result of wiki (failed). The helper takes it at its next round, in 30 seconds or less.",
  ]);
  const file = join(m.dir, "service-results", "wiki.json");
  const result = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual({ ok: result.ok, note: result.note }, { ok: false, note: "A sign-in page." });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  await run("result", { id: "vpn", ok: true });
  assert.deepEqual(JSON.parse(readFileSync(join(m.dir, "service-results", "vpn.json"), "utf8")).note, null);
  await assert.rejects(run("result", { id: "crm", ok: false }), /^Error: crm is of the kind none: this machine cannot reach it, and it has no result\.$/);
  await assert.rejects(run("result", { id: "mail", ok: true }), /^Error: No service "mail" is recorded on this machine \(service list shows them\)\.$/);
  await assert.rejects(run("result", { id: "vpn" }), /^Error: Give --ok or --failed\.$/);
  await assert.rejects(run("result", { id: "vpn", ok: false, note: "n".repeat(201) }), /^Error: The note must be 200 characters or fewer, on one line\.$/);
  await assert.rejects(run("result", { id: "vpn", ok: false, note: "two\nlines" }), /^Error: The note must be/);
  await assert.rejects(run("result", { id: "vpn", ok: false, note: `key ${KEY}` }), /^Error: The note holds a Doable API key: take it out\.$/);

  assert.deepEqual(await run("remove", { id: "vpn" }), ["Removed the service vpn."]);
  assert.deepEqual(readServices(m.dir).map((entry) => entry.id), ["wiki", "crm"]);
  await assert.rejects(run("remove", { id: "vpn" }), /^Error: No service "vpn" is recorded/);
});

test("service check runs one script check now in the folder of the repositories, prints OK or why not with the end of its output masked, and changes no state", async (t) => {
  const m = machine(t);
  saveService(m.dir, { id: "vpn", label: "Office VPN", kind: "script", command: 'pwd; echo "password=hunter2-x"; exit 3' });
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." });
  const lines = await printedBy((print) => service("check", { machine: "mac-mini-1", id: "vpn" }, m.env, print, (text) => maskSecrets(text)));
  assert.deepEqual(lines, [
    "vpn: failed (exit code 3).",
    `The end of its output: ${realFolder(m)}\npassword=****`,
    "This check changes no state: the helper of the Always on service checks it every 5 minutes.",
  ]);
  assert.equal(existsSync(join(m.dir, "service-state.json")), false);
  await assert.rejects(service("check", { machine: "mac-mini-1", id: "wiki" }, m.env, () => {}), /^Error: wiki is not a script service \(its kind is agent\): only a script check runs with no model\.$/);
});

// The folder of the repositories as `pwd` prints it (macOS's temporary folder is a link).
function realFolder(m) {
  return execFileSync("/bin/sh", ["-c", "pwd -P"], { cwd: m.folder, encoding: "utf8" }).trim();
}

// ---------------------------------------------------------------------------------------------------------------------
// The helper: script checks, results and tells
// ---------------------------------------------------------------------------------------------------------------------

test("the helper runs a script check at once for a new service, then each 5 minutes, and never an agent or a none service's", async (t) => {
  const m = machine(t);
  const vpn = countedScript(m);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  saveService(m.dir, { id: "crm", label: "CRM", kind: "none" }, T0);
  const helper = helperOf(m, { noReport: true });
  const first = await roundAt(m, helper, 0);
  assert.equal(vpn.runs(), 1);
  assert.deepEqual(
    Object.entries(first.services).map(([id, entry]) => [id, entry.state, entry.checked_at]),
    [
      ["vpn", "ok", at(T0)],
      ["wiki", "unknown", null],
      ["crm", "not_here", null],
    ],
  );
  for (const ms of [30 * 1000, 4 * MINUTE + 59 * 1000]) {
    await roundAt(m, helper, ms);
    assert.equal(vpn.runs(), 1, `no check ${ms} ms after the last one`);
  }
  const later = await roundAt(m, helper, 5 * MINUTE);
  assert.equal(vpn.runs(), 2);
  assert.equal(later.services.vpn.checked_at, at(T0 + 5 * MINUTE));
  assert.deepEqual([later.services.wiki.checked_at, later.services.crm.checked_at], [null, null]);
});

test("a script service fails after two failed checks in a row, with a failed tell and the exit code as its note, and is OK again after one passed check, with a recovered tell", async (t) => {
  const m = machine(t);
  const vpn = countedScript(m);
  const helper = helperOf(m, { noReport: true });
  const stateAt = async (minutes) => (await roundAt(m, helper, minutes * MINUTE)).services.vpn;
  assert.equal((await stateAt(0)).state, "ok");
  // One failed check between passed ones does not fail the service.
  vpn.exitWith(7);
  assert.deepEqual(pick(await stateAt(5)), { state: "ok", since: at(T0), note: null, fails_in_a_row: 1 });
  vpn.exitWith(0);
  assert.deepEqual(pick(await stateAt(10)), { state: "ok", since: at(T0), note: null, fails_in_a_row: 0 });
  vpn.exitWith(7);
  await stateAt(15);
  assert.deepEqual(pick(await stateAt(20)), { state: "failed", since: at(T0 + 20 * MINUTE), note: "exit code 7", fails_in_a_row: 2 });
  assert.deepEqual(pick(await stateAt(25)), { state: "failed", since: at(T0 + 20 * MINUTE), note: "exit code 7", fails_in_a_row: 3 });
  vpn.exitWith(0);
  assert.deepEqual(pick(await stateAt(30)), { state: "ok", since: at(T0 + 30 * MINUTE), note: null, fails_in_a_row: 0 });
  assert.deepEqual(readServiceState(m.dir).tells, [
    { id: "vpn", event: "failed", at: at(T0 + 20 * MINUTE) },
    { id: "vpn", event: "recovered", at: at(T0 + 30 * MINUTE) },
  ]);
  assert.equal(vpn.runs(), 7);
});

function pick(entry) {
  return { state: entry.state, since: entry.since, note: entry.note, fails_in_a_row: entry.fails_in_a_row };
}

test("a failed service gets a still_failed tell each 24 hours while it stays failed, and none after it works again", async (t) => {
  const m = machine(t);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  const helper = helperOf(m, { noReport: true });
  saveResult(m.dir, { id: "wiki", ok: false, note: "A sign-in page." }, T0);
  await roundAt(m, helper, 0);
  const events = () => readServiceState(m.dir).tells.map((tell) => [tell.event, tell.at]);
  assert.deepEqual(events(), [["failed", at(T0)]]);
  await roundAt(m, helper, 24 * HOUR - 1000);
  assert.deepEqual(events(), [["failed", at(T0)]]);
  await roundAt(m, helper, 24 * HOUR);
  await roundAt(m, helper, 24 * HOUR + 30 * 1000);
  await roundAt(m, helper, 48 * HOUR - 1000);
  assert.deepEqual(events(), [
    ["failed", at(T0)],
    ["still_failed", at(T0 + 24 * HOUR)],
  ]);
  await roundAt(m, helper, 48 * HOUR);
  assert.equal(readServiceState(m.dir).services.wiki.last_still_failed_at, at(T0 + 48 * HOUR));
  saveResult(m.dir, { id: "wiki", ok: true, note: null }, T0 + 50 * HOUR);
  await roundAt(m, helper, 50 * HOUR);
  await roundAt(m, helper, 80 * HOUR);
  assert.deepEqual(events(), [
    ["failed", at(T0)],
    ["still_failed", at(T0 + 24 * HOUR)],
    ["still_failed", at(T0 + 48 * HOUR)],
    ["recovered", at(T0 + 50 * HOUR)],
  ]);
});

test("the session's results: an agent service takes each result at once, a failed result fails a script service at once, a result counts once, and one older than the service's record does not count", async (t) => {
  const m = machine(t);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  const vpn = countedScript(m);
  const helper = helperOf(m, { noReport: true });
  saveResult(m.dir, { id: "wiki", ok: true, note: "The page list shows." }, T0);
  let state = await roundAt(m, helper, 0);
  assert.deepEqual([state.services.wiki.state, state.services.wiki.note, state.services.wiki.checked_at], ["ok", "The page list shows.", at(T0)]);
  assert.equal(state.services.vpn.state, "ok");

  // The session met the VPN down in real work: the script service fails with no second check.
  saveResult(m.dir, { id: "vpn", ok: false, note: "The internal site did not answer." }, T0 + MINUTE);
  saveResult(m.dir, { id: "wiki", ok: false, note: "A sign-in page." }, T0 + MINUTE);
  state = await roundAt(m, helper, 2 * MINUTE);
  assert.deepEqual(pick(state.services.vpn), { state: "failed", since: at(T0 + MINUTE), note: "The internal site did not answer.", fails_in_a_row: 1 });
  assert.deepEqual([state.services.wiki.state, state.services.wiki.since], ["failed", at(T0 + MINUTE)]);
  assert.equal(vpn.runs(), 1);
  // The same results at the next rounds count no more: no second tell, and no more failed checks in a row.
  await roundAt(m, helper, 3 * MINUTE);
  const counted = await roundAt(m, helper, 4 * MINUTE);
  assert.deepEqual([counted.services.vpn.fails_in_a_row, counted.services.wiki.fails_in_a_row], [1, 1]);
  // The tells come in the order of services.json.
  assert.deepEqual(
    readServiceState(m.dir).tells.map((tell) => [tell.id, tell.event]),
    [
      ["wiki", "failed"],
      ["vpn", "failed"],
    ],
  );

  // The wiki is recorded again as a script service: the agent's results of its earlier record do not count, and its
  // passed script check ends its failure.
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "script", command: "exit 0" }, T0 + 5 * MINUTE);
  m.clock.now = T0 + 5 * MINUTE;
  const before = readServiceState(m.dir);
  assert.equal(before.services.wiki.kind, "agent");
  saveResult(m.dir, { id: "vpn", ok: true, note: null }, T0 + 5 * MINUTE);
  state = await roundAt(m, helper, 5 * MINUTE);
  assert.deepEqual([state.services.wiki.kind, state.services.wiki.state, state.services.wiki.note], ["script", "ok", null]);
  assert.equal(state.services.wiki.result_at, null);
  assert.equal(state.services.vpn.state, "ok");
  assert.deepEqual(
    state.tells.map((tell) => [tell.id, tell.event]),
    [
      ["wiki", "failed"],
      ["vpn", "failed"],
      ["vpn", "recovered"],
      ["wiki", "recovered"],
    ],
  );
});

test("a failed service whose check moves between an agent and a script check stays failed: its 24-hour tell goes on, and its first passed check gives the recovered tell; an OK service whose kind changes starts unknown", async (t) => {
  const m = machine(t);
  const code = join(m.base, "wiki-code");
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  saveService(m.dir, { id: "vpn", label: "Office VPN", kind: "script", command: "exit 0" }, T0);
  saveResult(m.dir, { id: "wiki", ok: false, note: "A sign-in page." }, T0);
  const helper = helperOf(m, { noReport: true });
  await roundAt(m, helper, 0);
  // The session finds a shell command that shows the wiki's state and records the wiki again as a script service, whose
  // check still fails; and it records the VPN, which works, again as an agent service.
  writeFileSync(code, "7\n");
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "script", command: `exit "$(cat '${code}')"` }, T0 + HOUR);
  saveService(m.dir, { id: "vpn", label: "Office VPN", kind: "agent", look: "Open an internal site." }, T0 + HOUR);
  let state = await roundAt(m, helper, HOUR);
  assert.deepEqual([state.services.wiki.kind, state.services.wiki.checked_at], ["script", at(T0 + HOUR)]);
  assert.deepEqual(pick(state.services.wiki), { state: "failed", since: at(T0), note: "A sign-in page.", fails_in_a_row: 1 });
  assert.deepEqual([state.services.vpn.kind, state.services.vpn.state, state.services.vpn.since, state.services.vpn.checked_at], ["agent", "unknown", at(T0 + HOUR), null]);
  await roundAt(m, helper, 24 * HOUR);
  writeFileSync(code, "0\n");
  state = await roundAt(m, helper, 24 * HOUR + 5 * MINUTE);
  assert.deepEqual(pick(state.services.wiki), { state: "ok", since: at(T0 + 24 * HOUR + 5 * MINUTE), note: null, fails_in_a_row: 0 });
  assert.deepEqual(
    state.tells.map((tell) => [tell.id, tell.event, tell.at]),
    [
      ["wiki", "failed", at(T0)],
      ["wiki", "still_failed", at(T0 + 24 * HOUR)],
      ["wiki", "recovered", at(T0 + 24 * HOUR + 5 * MINUTE)],
    ],
  );
});

test("a result that the session wrote before it saved the same service again with the same kind still counts; the result of a removed record does not count for a new one", async (t) => {
  const m = machine(t);
  const wiki = { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki's home page." };
  saveService(m.dir, { ...wiki, label: "Wiki" }, T0);
  const helper = helperOf(m, { noReport: true });
  await roundAt(m, helper, 0);
  // The session meets the wiki down, then gives it a better label, both before the helper's next round.
  saveResult(m.dir, { id: "wiki", ok: false, note: "A sign-in page." }, T0 + 10 * 1000);
  saveService(m.dir, wiki, T0 + 20 * 1000);
  assert.deepEqual([readServices(m.dir)[0].label, readServices(m.dir)[0].saved_at], ["Team wiki", at(T0)]);
  let state = await roundAt(m, helper, 30 * 1000);
  assert.deepEqual([state.services.wiki.state, state.services.wiki.note], ["failed", "A sign-in page."]);
  assert.deepEqual(state.tells.map((tell) => [tell.id, tell.event]), [["wiki", "failed"]]);

  // Contrast: the session removes the wiki and records it again: its new record starts with no result.
  removeService(m.dir, "wiki");
  await roundAt(m, helper, 60 * 1000);
  saveService(m.dir, wiki, T0 + 90 * 1000);
  assert.equal(readServices(m.dir)[0].saved_at, at(T0 + 90 * 1000));
  state = await roundAt(m, helper, 2 * MINUTE);
  assert.deepEqual([state.services.wiki.state, state.services.wiki.result_at, state.tells], ["unknown", null, []]);
});

test("a script check with no answer in its limit is killed with what it started, fails with that note, runs with no DOABLE_API_KEY, and checks.log keeps the end of its output masked", async (t) => {
  const m = machine(t);
  // A sleep of 30 seconds and a fraction that names this test, so that ps finds only this one.
  const marker = `30.${process.pid}${Date.now() % 1000}`;
  saveService(m.dir, { id: "slow", label: "Slow site", kind: "script", command: `/bin/sleep ${marker} & wait` }, T0);
  saveService(m.dir, { id: "quick", label: "Quick site", kind: "script", command: 'echo "key:${DOABLE_API_KEY:-none} password=hunter2-x"; exit 1' }, T0);
  const helper = helperOf(m, { noReport: true, checkLimitMs: 300 });
  await roundAt(m, helper, 0);
  const state = await roundAt(m, helper, 5 * MINUTE);
  assert.deepEqual(pick(state.services.slow), { state: "failed", since: at(T0 + 5 * MINUTE), note: "no answer in 0.3 s", fails_in_a_row: 2 });
  assert.deepEqual(pick(state.services.quick), { state: "failed", since: at(T0 + 5 * MINUTE), note: "exit code 1", fails_in_a_row: 2 });
  const processes = execFileSync("ps", ["-A", "-ww", "-o", "command="], { encoding: "utf8" });
  assert.ok(!processes.includes(`sleep ${marker}`), "the check's sleep still runs");
  const log = readFileSync(join(m.dir, "checks.log"), "utf8");
  assert.match(log, /^2026-12-01T10:00:00Z slow: no answer in 0\.3 s\. Its output: none$/m);
  assert.match(log, /^2026-12-01T10:05:00Z quick: exit code 1\. Its output: key:none password=\*\*\*\*$/m);
  assert.ok(!log.includes("hunter2-x") && !log.includes(KEY));
  assert.equal(statSync(join(m.dir, "checks.log")).mode & 0o777, 0o600);

  // Each start of the helper empties checks.log.
  const idle = machine(t);
  writeFileSync(join(idle.dir, "checks.log"), "2026-11-30T10:00:00Z vpn: OK. Its output: none\n");
  const started = helperOf(idle, { noReport: true });
  started.start();
  started.stop();
  assert.equal(readFileSync(join(idle.dir, "checks.log"), "utf8"), "");
});

// ---------------------------------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------------------------------

test("the report goes to the origin of .mcp.json with the machine's key, name and plugin version, and holds each service's state and the tells: never a command, look words or a check's output", async (t) => {
  const doable = await fakeDoable(t);
  const m = machine(t, doable.url);
  saveService(m.dir, { id: "vpn", label: "Office VPN", kind: "script", description: "The VPN to the internal sites.", command: "echo vpn-check-output-55; exit 4" }, T0);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open https://wiki.internal.example and read its title." }, T0);
  saveService(m.dir, { id: "crm", label: "CRM", kind: "none" }, T0);
  saveResult(m.dir, { id: "wiki", ok: false, note: "A sign-in page." }, T0);
  const helper = helperOf(m);
  await roundAt(m, helper, 0);
  assert.equal(doable.requests.length, 1);
  const [sent] = doable.requests;
  assert.deepEqual([sent.method, sent.path], ["POST", "/code-agent/services"]);
  assert.equal(sent.headers.authorization, `Bearer ${KEY}`);
  assert.equal(sent.headers["x-doable-machine"], "mac-mini-1");
  assert.equal(sent.headers["x-doable-plugin-version"], VERSION);
  assert.equal(sent.headers["content-type"], "application/json");
  assert.deepEqual(sent.body, {
    services: [
      { id: "vpn", label: "Office VPN", description: "The VPN to the internal sites.", kind: "script", state: "unknown", since: at(T0), checked_at: at(T0), note: null },
      { id: "wiki", label: "Team wiki", description: "", kind: "agent", state: "failed", since: at(T0), checked_at: at(T0), note: "A sign-in page." },
      { id: "crm", label: "CRM", description: "", kind: "none", state: "not_here", since: at(T0), checked_at: null, note: null },
    ],
    tell: [{ id: "wiki", event: "failed", at: at(T0) }],
  });
  for (const local of ["echo vpn-check-output-55", "vpn-check-output-55", "wiki.internal.example", "read its title"]) assert.ok(!sent.text.includes(local), local);

  // A machine with no service sends a report too: it tells Doable that its helper runs.
  const empty = machine(t, doable.url);
  await roundAt(empty, helperOf(empty), 0);
  assert.deepEqual(doable.requests[1].body, { services: [], tell: [] });
});

test("a report goes out each 60 seconds, and at once after a change; the answer's told drops exactly those tells, and the others go again", async (t) => {
  const doable = await fakeDoable(t, (body, n) => ({
    status: 200,
    // The first answer takes the vpn's tell and names the wiki's with another time: only the vpn's is dropped.
    json: { told: n === 1 ? body.tell.filter((tell) => tell.id === "vpn").map((tell) => `${tell.id}:${tell.event}:${tell.at}`).concat(["wiki:failed:2026-12-01T09:00:00.000Z"]) : [], check_now: [] },
  }));
  const m = machine(t, doable.url);
  saveService(m.dir, { id: "vpn", label: "Office VPN", kind: "agent", look: "Open an internal site." }, T0);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  saveResult(m.dir, { id: "vpn", ok: false, note: null }, T0);
  saveResult(m.dir, { id: "wiki", ok: false, note: null }, T0);
  const helper = helperOf(m);
  await roundAt(m, helper, 0);
  assert.deepEqual(doable.requests[0].body.tell.map((tell) => tell.id), ["vpn", "wiki"]);
  assert.deepEqual(readServiceState(m.dir).tells, [{ id: "wiki", event: "failed", at: at(T0) }]);
  assert.equal(readServiceState(m.dir).reported_at, at(T0));
  // No change: no report 30 seconds later, one 60 seconds after the last one, with the tell that Doable did not take.
  await roundAt(m, helper, 30 * 1000);
  assert.equal(doable.requests.length, 1);
  await roundAt(m, helper, 60 * 1000);
  assert.equal(doable.requests.length, 2);
  assert.deepEqual(doable.requests[1].body.tell, [{ id: "wiki", event: "failed", at: at(T0) }]);
  // A change (a new result): a report at once.
  saveResult(m.dir, { id: "vpn", ok: true, note: null }, T0 + 70 * 1000);
  await roundAt(m, helper, 90 * 1000);
  assert.equal(doable.requests.length, 3);
  assert.deepEqual(doable.requests[2].body.tell.map((tell) => [tell.id, tell.event]), [
    ["wiki", "failed"],
    ["vpn", "recovered"],
  ]);
});

test("the script checks of the answer's check_now run at once and the helper reports again; an agent service in check_now does not run", async (t) => {
  let checkNow = [];
  const doable = await fakeDoable(t, () => ({ status: 200, json: { told: [], check_now: checkNow } }));
  const m = machine(t, doable.url);
  const vpn = countedScript(m);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  const helper = helperOf(m);
  await roundAt(m, helper, 0);
  assert.deepEqual([vpn.runs(), doable.requests.length], [1, 1]);
  // A person clicked "Check again": the next report's answer names the vpn (and the wiki, which only the session checks).
  checkNow = ["vpn", "wiki"];
  await roundAt(m, helper, 60 * 1000);
  assert.equal(vpn.runs(), 2);
  assert.equal(doable.requests.length, 3);
  assert.equal(doable.requests[2].body.services.find((one) => one.id === "vpn").checked_at, at(T0 + 60 * 1000));
  assert.equal(readServiceState(m.dir).services.wiki.checked_at, null);
  // Contrast: with no check_now, the vpn is not checked before its 5 minutes.
  checkNow = [];
  await roundAt(m, helper, 2 * MINUTE);
  assert.equal(vpn.runs(), 2);
});

test("a report that fails writes one line to service.log at most once in 10 minutes, with Doable's words and never the key, and the next round sends it again", async (t) => {
  let status = 500;
  const doable = await fakeDoable(t, () => (status === 200 ? { status, json: { told: [], check_now: [] } } : { status, json: { detail: `the report failed for ${KEY}` } }));
  const m = machine(t, doable.url);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  const helper = helperOf(m);
  const log = () => (existsSync(join(m.dir, "service.log")) ? readFileSync(join(m.dir, "service.log"), "utf8").trim().split("\n") : []);
  await roundAt(m, helper, 0);
  const line = "the service report to Doable failed: Doable answered 500: the report failed for sk-doable-****. The helper sends it again at its next round, in 30 seconds (README, \"Services\").";
  assert.deepEqual(log(), [`2026-12-01T10:00:00Z ${line}`]);
  assert.deepEqual(readServiceState(m.dir).report_problem, { at: at(T0), words: "Doable answered 500: the report failed for sk-doable-****" });
  // The next round sends it again, with no change, and writes no line before 10 minutes.
  await roundAt(m, helper, 30 * 1000);
  await roundAt(m, helper, 9 * MINUTE);
  assert.equal(doable.requests.length, 3);
  assert.equal(log().length, 1);
  await roundAt(m, helper, 10 * MINUTE);
  assert.deepEqual(log(), [`2026-12-01T10:00:00Z ${line}`, `2026-12-01T10:10:00Z ${line}`]);
  // Doable takes it again: the problem goes.
  status = 200;
  const state = await roundAt(m, helper, 10 * MINUTE + 30 * 1000);
  assert.deepEqual([state.report_problem, state.reported_at], [null, at(T0 + 10 * MINUTE + 30 * 1000)]);
  assert.ok(!readFileSync(join(m.dir, "service.log"), "utf8").includes(KEY));

  // A network error: nothing listens at the address.
  const port = await closedPort();
  const offline = machine(t, `http://127.0.0.1:${port}/mcp`);
  await roundAt(offline, helperOf(offline), 0);
  assert.match(
    readFileSync(join(offline.dir, "service.log"), "utf8"),
    new RegExp(`the service report to Doable failed: http://127\\.0\\.0\\.1:${port}/code-agent/services could not be reached \\(ECONNREFUSED\\)\\.`),
  );
  assert.match(readServiceState(offline.dir).report_problem.words, /could not be reached/);
});

// A port of this computer on which nothing listens.
async function closedPort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

test("a round that fails on a services.json that a person broke writes why to service.log, and the next round works again", async (t) => {
  const doable = await fakeDoable(t);
  const m = machine(t, doable.url);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  const file = join(m.dir, "services.json");
  const good = readFileSync(file, "utf8");
  writeFileSync(file, good.replace('"agent"', '"web"'));
  const helper = helperOf(m);
  t.mock.method(console, "error", () => {});
  m.clock.now = T0;
  await helper.tick();
  helper.stop();
  assert.equal(doable.requests.length, 0);
  assert.match(readFileSync(join(m.dir, "service.log"), "utf8"), /^2026-12-01T10:00:00Z a round of the service checks failed: .*services\.json holds a service that is not valid: The kind must be script, agent or none\./);
  writeFileSync(file, good);
  await roundAt(m, helper, 30 * 1000);
  assert.deepEqual(doable.requests.map((request) => request.body.services.map((one) => one.id)), [["wiki"]]);
});

test("a round that keeps failing writes its traceback to page.log, masked, only with its service.log line: at most once in 10 minutes", async (t) => {
  const m = machine(t);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  // A result file that is not JSON: the error of JSON.parse quotes its text.
  mkdirSync(join(m.dir, "service-results"));
  writeFileSync(join(m.dir, "service-results", "wiki.json"), "password=hunter2-x");
  const traces = t.mock.method(console, "error", () => {});
  const helper = helperOf(m, { noReport: true });
  // Stopped first, so that no tick starts the timer of the next round: the test runs each round itself.
  helper.stop();
  const tickAt = async (ms) => {
    m.clock.now = T0 + ms;
    await helper.tick();
  };
  await tickAt(0);
  await tickAt(30 * 1000);
  await tickAt(10 * MINUTE - 1000);
  assert.equal(traces.mock.callCount(), 1);
  await tickAt(10 * MINUTE);
  assert.equal(traces.mock.callCount(), 2);
  const [trace] = traces.mock.calls[0].arguments;
  assert.equal(typeof trace, "string");
  assert.match(trace, /^SyntaxError: Unexpected token 'p', "password=\*\*\*\*/);
  assert.match(trace, /\n\s+at readResult /);
  assert.ok(!trace.includes("hunter2-x"), trace);
  const lines = readFileSync(join(m.dir, "service.log"), "utf8").trim().split("\n");
  assert.deepEqual(lines.map((line) => line.slice(0, 20)), ["2026-12-01T10:00:00Z", "2026-12-01T10:10:00Z"]);
  assert.ok(lines.every((line) => line.includes("a round of the service checks failed: Unexpected token") && !line.includes("hunter2-x")));
});

test("on a machine with more sessions the helper reports the services under each session's name too, with the tells only under the machine's, and runs the checks that either answer asks for", async (t) => {
  // The answers in turn: round 0 under the two names, then round 1 under the two names, whose second asks for the vpn.
  const doable = await fakeDoable(t, (body, n) => ({ status: 200, json: { told: [], check_now: n === 4 ? ["vpn"] : [] } }));
  const m = machine(t, doable.url);
  const vpn = countedScript(m);
  vpn.exitWith(7);
  const helper = new ServiceHelper({ dir: m.dir, machine: "mac-mini-1", others: ["mac-mini-1.session-2"], env: m.env, mask: (text) => maskSecrets(text), now: () => m.clock.now });
  await roundAt(m, helper, 0);
  await roundAt(m, helper, 5 * MINUTE);
  // The vpn failed two times in a row at 5 minutes: a tell, sent only under the machine's name, so that Doable tells once.
  const machines = doable.requests.map((request) => request.headers["x-doable-machine"]);
  assert.deepEqual(machines.slice(0, 4), ["mac-mini-1", "mac-mini-1.session-2", "mac-mini-1", "mac-mini-1.session-2"]);
  assert.deepEqual(doable.requests[2].body.tell.map((tell) => tell.event), ["failed"]);
  assert.deepEqual(doable.requests[3].body.tell, []);
  assert.deepEqual(doable.requests[3].body.services, doable.requests[2].body.services);
  // The second name's answer asked for the vpn: it ran at once, and the helper reported again under both names.
  assert.equal(vpn.runs(), 3);
  assert.deepEqual(machines.slice(4), ["mac-mini-1", "mac-mini-1.session-2"]);
});

test("a report under another session's name that fails writes its line to service.log and sends again at the next round, and the machine's report counts as sent", async (t) => {
  const doable = await fakeDoable(t, (body, n) => (n === 2 ? { status: 503, json: { detail: "down" } } : { status: 200, json: { told: [], check_now: [] } }));
  const m = machine(t, doable.url);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  const helper = new ServiceHelper({ dir: m.dir, machine: "mac-mini-1", others: ["mac-mini-1.session-2"], env: m.env, mask: (text) => maskSecrets(text), now: () => m.clock.now });
  const state = await roundAt(m, helper, 0);
  assert.equal(state.report_problem, null);
  assert.deepEqual(readFileSync(join(m.dir, "service.log"), "utf8").trim().split("\n"), [
    '2026-12-01T10:00:00Z the service report to Doable under mac-mini-1.session-2 failed: Doable answered 503: down. The helper sends it again at its next round, in 30 seconds (README, "Sessions").',
  ]);
  await roundAt(m, helper, 30 * 1000);
  assert.deepEqual(
    doable.requests.map((request) => request.headers["x-doable-machine"]),
    ["mac-mini-1", "mac-mini-1.session-2", "mac-mini-1", "mac-mini-1.session-2"],
  );
});
