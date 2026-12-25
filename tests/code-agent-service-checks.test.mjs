import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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

// A fake Doable MCP: its /context-agent/services keeps each request (its method, path, headers and body) and answers with
// `answer(body, n)` (n from 1 for the first request): { status, json }, by default 200 with no tell taken. An answer of
// null closes the connection with no answer: a network error for the helper.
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
      const reply = answer(JSON.parse(text), requests.length);
      if (reply === null) {
        request.socket.destroy();
        return;
      }
      const { status, json } = reply;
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

// The blocked files that `service result --failed --request` wrote and the helper has not taken yet, by their names.
function blockedFiles(m) {
  const folder = join(m.dir, "service-blocked");
  if (!existsSync(folder)) return {};
  return Object.fromEntries(readdirSync(folder).map((name) => [name, JSON.parse(readFileSync(join(folder, name), "utf8"))]));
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
  await assert.rejects(service("list", {}, { ...m.env, DOABLE_MACHINE_NAME: "mac-mini-2" }, () => {}), /^Error: No context agent "mac-mini-2" is set up on this machine: run setup first\.$/);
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

test("service result --failed --request keeps the id of the request that the failed service blocked; --request is refused with --ok and for a value that is not a request's id", async (t) => {
  const m = machine(t);
  const run = (options) => printedBy((print) => service("result", { machine: "mac-mini-1", id: "bmc", ...options }, m.env, print));
  const saved = () => JSON.parse(readFileSync(join(m.dir, "service-results", "bmc.json"), "utf8"));
  saveService(m.dir, { id: "bmc", label: "BMC test2", kind: "agent", look: "Open BMC test2 in Chrome: OK when it shows the dashboard." });
  assert.deepEqual(parseArgs(["service", "result", "--id", "bmc", "--failed", "--request", "CA-7K2M9Q", "--note", "a sign-in page"]).options, {
    id: "bmc",
    ok: false,
    request: "CA-7K2M9Q",
    note: "a sign-in page",
  });
  assert.deepEqual(await run({ ok: false, note: "A sign-in page.", request: "CA-7K2M9Q" }), [
    "Saved the result of bmc (failed; it blocked the request CA-7K2M9Q). The helper takes it at its next round, in 30 seconds or less.",
  ]);
  assert.deepEqual([saved().ok, saved().note, saved().request], [false, "A sign-in page.", "CA-7K2M9Q"]);
  // The request also gets a file of its own, which the next result of the service does not replace.
  const [[name, blocked]] = Object.entries(blockedFiles(m));
  assert.match(name, /^bmc-CA-7K2M9Q-\d+\.json$/);
  assert.deepEqual(blocked, { id: "bmc", at: saved().at, request: "CA-7K2M9Q" });
  assert.equal(statSync(join(m.dir, "service-blocked", name)).mode & 0o777, 0o600);
  // With no --request (a check that Doable asked, or a failure met with no request): null, and no blocked file.
  await run({ ok: false, note: "A sign-in page." });
  assert.equal(saved().request, null);
  assert.deepEqual(Object.keys(blockedFiles(m)), [name]);

  await assert.rejects(run({ ok: true, request: "CA-7K2M9Q" }), /^Error: Give --request only with --failed: it names the request that the failed service blocked\.$/);
  for (const request of ["CA-7K2M9I", "ca-7k2m9q", "CA-7K2M9QX", "7K2M9Q", ""]) {
    await assert.rejects(run({ ok: false, request }), /^Error: --request must be the id of the request that you serve, for example CA-7K2M9Q\.$/, request);
  }
  assert.equal(saved().request, null, "a refused result writes nothing");
  assert.deepEqual(Object.keys(blockedFiles(m)), [name], "a refused result writes no blocked file");
  assert.throws(() => parseArgs(["service", "save", "--id", "bmc", "--request", "CA-7K2M9Q"]), /^Error: service save does not take --request/);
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

test("a failed result that names the request it blocked adds a blocked tell, also when the service is failed already, one for each result; a result with no request, also a 0.8.3 file, adds none", async (t) => {
  const m = machine(t);
  saveService(m.dir, { id: "bmc", label: "BMC test2", kind: "agent", look: "Open BMC test2." }, T0);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  const helper = helperOf(m, { noReport: true });
  const blocked = (state) => state.blocked_tells.map((tell) => [tell.id, tell.event, tell.at, tell.request]);
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-7K2M9Q" }, T0);
  let state = await roundAt(m, helper, 0);
  assert.deepEqual(blocked(state), [["bmc", "blocked", at(T0), "CA-7K2M9Q"]]);
  // The change to failed gives its failed tell as before; the blocked tells are a list of their own, which a helper of
  // 0.8.3 keeps in the file and never sends.
  assert.deepEqual(state.tells, [{ id: "bmc", event: "failed", at: at(T0) }]);
  // The same result at the next round adds nothing.
  state = await roundAt(m, helper, 30 * 1000);
  assert.equal(state.blocked_tells.length, 1);

  // Another request finds the service still down: a second blocked tell, and no second failed tell.
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-3HXW8P" }, T0 + MINUTE);
  saveResult(m.dir, { id: "wiki", ok: false, note: "A 502 page.", request: "CA-9TQ4ZD" }, T0 + MINUTE);
  state = await roundAt(m, helper, MINUTE);
  assert.deepEqual(blocked(state), [
    ["bmc", "blocked", at(T0), "CA-7K2M9Q"],
    ["bmc", "blocked", at(T0 + MINUTE), "CA-3HXW8P"],
    ["wiki", "blocked", at(T0 + MINUTE), "CA-9TQ4ZD"],
  ]);
  assert.deepEqual(state.tells.map((tell) => [tell.id, tell.event]), [["bmc", "failed"], ["wiki", "failed"]]);

  // A failed result with no request (Doable's check), and one that the service command of 0.8.3 wrote (no `request`):
  // applied, and no blocked tell.
  saveResult(m.dir, { id: "bmc", ok: false, note: "Still a sign-in page." }, T0 + 2 * MINUTE);
  state = await roundAt(m, helper, 2 * MINUTE);
  writeFileSync(join(m.dir, "service-results", "bmc.json"), JSON.stringify({ ok: false, note: "Signed out.", at: at(T0 + 3 * MINUTE) }));
  state = await roundAt(m, helper, 3 * MINUTE);
  assert.deepEqual([state.services.bmc.note, state.services.bmc.result_at], ["Signed out.", at(T0 + 3 * MINUTE)]);
  assert.equal(state.blocked_tells.length, 3);

  // A removed service's blocked tells leave with it.
  removeService(m.dir, "wiki");
  state = await roundAt(m, helper, 4 * MINUTE);
  assert.deepEqual(blocked(state).map(([id]) => id), ["bmc", "bmc"]);

  // A result file with a request that no service command writes stops the round.
  for (const result of [
    { ok: true, note: null, at: at(T0 + 5 * MINUTE), request: "CA-7K2M9Q" },
    { ok: false, note: null, at: at(T0 + 5 * MINUTE), request: "CA-NOPE" },
  ]) {
    writeFileSync(join(m.dir, "service-results", "bmc.json"), JSON.stringify(result));
    await assert.rejects(roundAt(m, helper, 5 * MINUTE), /bmc\.json is not a result that the service command wrote: write the result again with service result\.$/);
  }
});

test("results of one service that land within one round of the helper each keep their blocked tell: two requests' results, and a request's result before a result with no request; the round removes the blocked files only after it saved the state", async (t) => {
  const m = machine(t);
  saveService(m.dir, { id: "bmc", label: "BMC test2", kind: "agent", look: "Open BMC test2." }, T0);
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0);
  saveService(m.dir, { id: "crm", label: "CRM", kind: "agent", look: "Open the CRM." }, T0);
  saveService(m.dir, { id: "vpn", label: "Office VPN", kind: "agent", look: "Open an internal site." }, T0);
  const helper = helperOf(m, { noReport: true });
  const requests = (state) => state.blocked_tells.map((tell) => [tell.id, tell.at, tell.request]);
  await roundAt(m, helper, 0);

  // The sessions of two slots serve two chats, and each finds BMC signed out, 10 seconds apart.
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-AAAAAA" }, T0 + 5 * 1000);
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-BBBBBB" }, T0 + 15 * 1000);
  let state = await roundAt(m, helper, 30 * 1000);
  assert.deepEqual(requests(state), [
    ["bmc", at(T0 + 5 * 1000), "CA-AAAAAA"],
    ["bmc", at(T0 + 15 * 1000), "CA-BBBBBB"],
  ]);
  assert.deepEqual([state.services.bmc.state, state.tells.length], ["failed", 1]);
  assert.deepEqual(blockedFiles(m), {});

  // A request's failed result, then Doable's check (no request) of the same service in the same round.
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-CCCCCC" }, T0 + 40 * 1000);
  saveResult(m.dir, { id: "bmc", ok: false, note: "Still a sign-in page." }, T0 + 45 * 1000);
  state = await roundAt(m, helper, 60 * 1000);
  assert.deepEqual(requests(state).map(([, , request]) => request), ["CA-AAAAAA", "CA-BBBBBB", "CA-CCCCCC"]);
  assert.equal(state.services.bmc.note, "Still a sign-in page.");

  // The helper ended after it saved the state and before it removed a file: the file gives no second tell.
  mkdirSync(join(m.dir, "service-blocked"), { recursive: true });
  writeFileSync(join(m.dir, "service-blocked", "bmc-CA-CCCCCC-1.json"), JSON.stringify({ id: "bmc", at: at(T0 + 40 * 1000), request: "CA-CCCCCC" }));
  state = await roundAt(m, helper, 90 * 1000);
  assert.equal(state.blocked_tells.length, 3);
  assert.deepEqual(blockedFiles(m), {});

  // A round that fails keeps the blocked file, and the next round that works takes it.
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-DDDDDD" }, T0 + 100 * 1000);
  writeFileSync(join(m.dir, "service-results", "bmc.json"), "{}");
  await assert.rejects(roundAt(m, helper, 2 * MINUTE), /bmc\.json is not a result that the service command wrote/);
  assert.equal(Object.keys(blockedFiles(m)).length, 1);
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page." }, T0 + 130 * 1000);
  state = await roundAt(m, helper, 150 * 1000);
  assert.deepEqual(requests(state).at(-1), ["bmc", at(T0 + 100 * 1000), "CA-DDDDDD"]);
  assert.deepEqual(blockedFiles(m), {});

  // A blocked file of a service that the session removed, recorded again since, or saved again as not on this machine
  // gives no tell, and the round removes it.
  saveResult(m.dir, { id: "vpn", ok: false, note: null, request: "CA-EEEEEE" }, T0 + 3 * MINUTE);
  saveResult(m.dir, { id: "wiki", ok: false, note: null, request: "CA-FFFFFF" }, T0 + 3 * MINUTE);
  saveResult(m.dir, { id: "crm", ok: false, note: null, request: "CA-GGGGGG" }, T0 + 3 * MINUTE);
  removeService(m.dir, "vpn");
  removeService(m.dir, "wiki");
  saveService(m.dir, { id: "wiki", label: "Team wiki", kind: "agent", look: "Open the wiki." }, T0 + 3 * MINUTE + 1000);
  saveService(m.dir, { id: "crm", label: "CRM", kind: "none" }, T0 + 3 * MINUTE + 1000);
  state = await roundAt(m, helper, 3 * MINUTE + 30 * 1000);
  assert.deepEqual(requests(state).map(([id]) => id), ["bmc", "bmc", "bmc", "bmc"]);
  assert.deepEqual(blockedFiles(m), {});

  // A service saved again as not on this machine loses its blocked tells.
  saveService(m.dir, { id: "bmc", label: "BMC test2", kind: "none" }, T0 + 4 * MINUTE);
  state = await roundAt(m, helper, 4 * MINUTE + 30 * 1000);
  assert.deepEqual(state.blocked_tells, []);
});

test("a blocked tell that Doable has not taken 1 hour after its time is dropped; the other tells stay", async (t) => {
  const m = machine(t);
  saveService(m.dir, { id: "bmc", label: "BMC test2", kind: "agent", look: "Open BMC test2." }, T0);
  const helper = helperOf(m, { noReport: true });
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-7K2M9Q" }, T0);
  await roundAt(m, helper, 0);
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-3HXW8P" }, T0 + 10 * MINUTE);
  let state = await roundAt(m, helper, HOUR - 1000);
  assert.deepEqual(state.blocked_tells.map((tell) => tell.request), ["CA-7K2M9Q", "CA-3HXW8P"]);
  state = await roundAt(m, helper, HOUR);
  assert.deepEqual(state.blocked_tells.map((tell) => tell.request), ["CA-3HXW8P"]);
  assert.deepEqual(state.tells, [{ id: "bmc", event: "failed", at: at(T0) }]);
  state = await roundAt(m, helper, HOUR + 10 * MINUTE);
  assert.deepEqual([state.blocked_tells, state.tells.length], [[], 1]);
});

test("while Doable takes blocked tells, one that its answers leave out of told goes in each report until 1 hour after its time, then is dropped; a younger one stays", async (t) => {
  // Doable takes each tell but the blocked ones: its post to the Doable team did not go, or it still loads its chats.
  // The helper sends such a tell again only for 1 hour: a later post comes too late to help the chat.
  const doable = await fakeDoable(t, (body) => ({
    status: 200,
    json: { told: body.tell.filter((tell) => tell.event !== "blocked").map((tell) => `${tell.id}:${tell.event}:${tell.at}`), check_now: [], takes_blocked: true },
  }));
  const m = machine(t, doable.url);
  saveService(m.dir, { id: "bmc", label: "BMC test2", kind: "agent", look: "Open BMC test2." }, T0);
  const helper = helperOf(m);
  const sentBlocked = (request) => request.body.tell.filter((tell) => tell.event === "blocked").map((tell) => tell.request);
  await roundAt(m, helper, 0);
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-7K2M9Q" }, T0 + 10 * 1000);
  await roundAt(m, helper, 30 * 1000);
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-3HXW8P" }, T0 + 30 * MINUTE);
  await roundAt(m, helper, 30 * MINUTE + 30 * 1000);
  await roundAt(m, helper, HOUR);
  // The first tell's hour ends at HOUR + 10 s: the round drops it, and its report goes at once for that change.
  const state = await roundAt(m, helper, HOUR + 10 * 1000);
  assert.deepEqual(doable.requests.map(sentBlocked), [[], ["CA-7K2M9Q"], ["CA-7K2M9Q", "CA-3HXW8P"], ["CA-7K2M9Q", "CA-3HXW8P"], ["CA-3HXW8P"]]);
  assert.deepEqual([state.takes_blocked, state.blocked_tells.map((tell) => tell.request)], [true, ["CA-3HXW8P"]]);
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
  assert.deepEqual([sent.method, sent.path], ["POST", "/context-agent/services"]);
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

test("a report holds the blocked tells, first and with their request's id, only while Doable's last answer took them; told drops a blocked tell by its key", async (t) => {
  // Each answer: the tells that the test names in `told`, and `takes_blocked` as the test sets it (undefined: the
  // answer of an older Doable, which has no such key).
  let takes;
  let told = [];
  const doable = await fakeDoable(t, () => ({ status: 200, json: { told, check_now: [], ...(takes === undefined ? {} : { takes_blocked: takes }) } }));
  const m = machine(t, doable.url);
  saveService(m.dir, { id: "bmc", label: "BMC test2", kind: "agent", look: "Open BMC test2." }, T0);
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-7K2M9Q" }, T0);
  const helper = helperOf(m);
  const failed = { id: "bmc", event: "failed", at: at(T0) };
  const blocked = { id: "bmc", event: "blocked", at: at(T0), request: "CA-7K2M9Q" };
  // No answer said yet that Doable takes blocked tells, and an older Doable's answer does not say it.
  await roundAt(m, helper, 0);
  await roundAt(m, helper, MINUTE);
  assert.deepEqual(doable.requests.map((request) => request.body.tell), [[failed], [failed]]);
  assert.equal(readServiceState(m.dir).takes_blocked, false);
  // This Doable takes them: the report after its answer holds the blocked tell before the others, each in its own form.
  takes = true;
  await roundAt(m, helper, 2 * MINUTE);
  assert.equal(readServiceState(m.dir).takes_blocked, true);
  told = [`bmc:blocked:${at(T0)}`];
  await roundAt(m, helper, 3 * MINUTE);
  assert.deepEqual(doable.requests[3].body.tell, [blocked, failed]);
  assert.deepEqual([readServiceState(m.dir).blocked_tells, readServiceState(m.dir).tells], [[], [failed]]);
  told = [];
  await roundAt(m, helper, 4 * MINUTE);
  assert.deepEqual(doable.requests[4].body.tell, [failed]);
  // Doable is rolled back to a build that does not say it: the helper keeps the next blocked tell.
  takes = undefined;
  await roundAt(m, helper, 5 * MINUTE);
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-3HXW8P" }, T0 + 5 * MINUTE);
  await roundAt(m, helper, 5 * MINUTE + 30 * 1000);
  assert.deepEqual(doable.requests[6].body.tell, [failed]);
  assert.deepEqual(readServiceState(m.dir).blocked_tells.map((tell) => tell.request), ["CA-3HXW8P"]);
});

test("a report that Doable refuses with 422 makes the helper send no blocked tell until an answer takes them again; a refusal with another status does not", async (t) => {
  let status = 200;
  let takes = true;
  const doable = await fakeDoable(t, () => (status === 200 ? { status, json: { told: [], check_now: [], takes_blocked: takes } } : { status, json: { detail: "refused" } }));
  const m = machine(t, doable.url);
  saveService(m.dir, { id: "bmc", label: "BMC test2", kind: "agent", look: "Open BMC test2." }, T0);
  const helper = helperOf(m);
  await roundAt(m, helper, 0);
  assert.equal(readServiceState(m.dir).takes_blocked, true);
  const sentBlocked = (n) => doable.requests[n].body.tell.filter((tell) => tell.event === "blocked").map((tell) => tell.request);
  saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-7K2M9Q" }, T0 + 10 * 1000);
  // Contrast: a 500 changes nothing; the next report sends the blocked tell again.
  status = 500;
  await roundAt(m, helper, 30 * 1000);
  status = 422;
  await roundAt(m, helper, 60 * 1000);
  assert.deepEqual([sentBlocked(1), sentBlocked(2)], [["CA-7K2M9Q"], ["CA-7K2M9Q"]]);
  assert.equal(readServiceState(m.dir).takes_blocked, false);
  // An older Doable takes the report without the blocked tell; the tell waits.
  status = 200;
  takes = false;
  await roundAt(m, helper, 90 * 1000);
  assert.deepEqual([sentBlocked(3), doable.requests[3].body.tell.map((tell) => tell.event)], [[], ["failed"]]);
  assert.equal(readServiceState(m.dir).blocked_tells.length, 1);
  // An answer whose takes_blocked is not a boolean is not a report's answer.
  takes = "yes";
  await roundAt(m, helper, 150 * 1000);
  assert.match(readServiceState(m.dir).report_problem.words, /^Doable's answer \(200\) is not the answer of a report$/);
  takes = true;
  await roundAt(m, helper, 180 * 1000);
  await roundAt(m, helper, 240 * 1000);
  assert.deepEqual([sentBlocked(5), sentBlocked(6)], [[], ["CA-7K2M9Q"]]);
});

// The failures of a report that do not say that Doable refused the report's form (only a 422 says it). null: Doable MCP
// closes the connection with no answer.
for (const [failure, reply] of [
  ["a 403", { status: 403, json: { detail: "Not an organization API key." } }],
  ["a 413", { status: 413, json: { detail: "Request Entity Too Large" } }],
  ["a 502", { status: 502, json: { detail: "doable_unreachable" } }],
  ["a network error", null],
  ["a 200 answer that is not a report's", { status: 200, json: { detail: "ok" } }],
]) {
  test(`a report that fails with ${failure} leaves takes_blocked as it was: true, the next report sends the blocked tell again; false, the tell still waits`, async (t) => {
    let answer;
    const doable = await fakeDoable(t, () => answer);
    const m = machine(t, doable.url);
    saveService(m.dir, { id: "bmc", label: "BMC test2", kind: "agent", look: "Open BMC test2." }, T0);
    saveResult(m.dir, { id: "bmc", ok: false, note: "A sign-in page.", request: "CA-7K2M9Q" }, T0);
    const helper = helperOf(m);
    const takes = (value) => ({ status: 200, json: { told: [], check_now: [], takes_blocked: value } });
    answer = takes(true);
    await roundAt(m, helper, 0);
    answer = reply;
    let state = await roundAt(m, helper, MINUTE);
    assert.deepEqual([state.report_problem !== null, state.takes_blocked], [true, true]);
    answer = takes(false);
    await roundAt(m, helper, 2 * MINUTE);
    answer = reply;
    state = await roundAt(m, helper, 3 * MINUTE);
    assert.deepEqual([state.report_problem !== null, state.takes_blocked], [true, false]);
    answer = takes(true);
    await roundAt(m, helper, 4 * MINUTE);
    const sentBlocked = (request) => request.body.tell.filter((tell) => tell.event === "blocked").map((tell) => tell.request);
    assert.deepEqual(doable.requests.map(sentBlocked), [[], ["CA-7K2M9Q"], ["CA-7K2M9Q"], [], []]);
  });
}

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
    new RegExp(`the service report to Doable failed: http://127\\.0\\.0\\.1:${port}/context-agent/services could not be reached \\(ECONNREFUSED\\)\\.`),
  );
  assert.match(readServiceState(offline.dir).report_problem.words, /could not be reached/);
});

// ---------------------------------------------------------------------------------------------------------------------
// The Claude plan usage and the tokens
// ---------------------------------------------------------------------------------------------------------------------

const WEEK_RESET = "Dec 19 at 8am (America/Los_Angeles)";
// The text of Claude Code's `/usage`: the windows of the plan, then a part about the person that never leaves the
// machine, with lines that look almost like a window's.
const USAGE_TEXT = `You are currently using your subscription to power your Claude Code usage

Current session: 12% used · 29m of 5h · resets Dec 15 at 4pm (America/Los_Angeles)
Current week (all models): 85% used · day 4 of 7 · resets ${WEEK_RESET}
Current week (Fable): 29% used · resets ${WEEK_RESET}

What's contributing to your limits usage?
  /acme-payroll-fix: 40% used · resets never
  Current week (acme-agent): 9% used by acme-agent · 3 sessions
  Current week (\`acme-code\`): 8% used
  Current session: 7% used · resets acme never
  Current session acme-habit: 31% used`;
const LIMITS = [
  { window: "five_hours", model: null, used_percent: 12, resets: "Dec 15 at 4pm (America/Los_Angeles)" },
  { window: "week", model: null, used_percent: 85, resets: WEEK_RESET },
  { window: "week", model: "Fable", used_percent: 29, resets: WEEK_RESET },
];
const NO_TOKENS = { sessions: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 };

// A fake `claude` of the machine `m`: it writes its arguments, environment and standard input to the folder `calls`,
// then gives `answer` (its JSON) and ends with `code`. `read(helper)` waits until the helper's read ended.
function fakeClaude(m) {
  const calls = join(m.base, "calls");
  mkdirSync(calls);
  const claude = join(m.base, "claude");
  const file = (name) => join(calls, name);
  writeFileSync(
    claude,
    `#!/bin/sh\ncd '${calls}'\necho run >> runs\nfor one in "$@"; do echo "[$one]"; done > args\nenv > env\ncat > stdin\necho "acme-stderr" >&2\ncat answer\nexit "$(cat code)"\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(m.dir, "config.json"), "utf8")), claude, path: "/usr/bin:/bin:/sessions/bin" }));
  const fake = {
    runs: () => (existsSync(file("runs")) ? readFileSync(file("runs"), "utf8").trim().split("\n").length : 0),
    wrote: (name) => readFileSync(file(name), "utf8"),
    answer(json, code = 0) {
      writeFileSync(file("answer"), JSON.stringify(json));
      writeFileSync(file("code"), `${code}`);
    },
  };
  fake.answer({ type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, result: USAGE_TEXT });
  return fake;
}

// A round, and the end of the read of the Claude plan's usage that it started, if it started one.
async function roundAndRead(m, helper, ms) {
  await roundAt(m, helper, ms);
  await helper.planReading;
}

test("while Doable takes it, each report has the windows of the Claude plan and the tokens of the sessions: only the percent lines of Claude Code's answer leave the machine, read every 10 minutes with the sessions' login", async (t) => {
  let takes;
  const doable = await fakeDoable(t, () => ({ status: 200, json: { told: [], check_now: [], ...(takes === undefined ? {} : { takes_claude_usage: takes }) } }));
  const m = machine(t, doable.url);
  m.env = { ...m.env, HOME: join(m.base, "login"), ANTHROPIC_API_KEY: "anthropic-key-not-used" };
  const claude = fakeClaude(m);
  const ended = (hours, input) => `${JSON.stringify({ at: at(T0 - hours * HOUR), session_id: `s-${hours}`, input, output: 2, cache_read: 3000, cache_write: 400 })}\n`;
  writeFileSync(join(m.dir, "usage.jsonl"), `${ended(8 * 24 - 1, 1000)}${ended(6 * 24, 100)}${ended(23, 10)}${ended(1, 1)}`);
  const helper = helperOf(m);
  // An older Doable: no read, and no key in the report.
  await roundAndRead(m, helper, 0);
  takes = true;
  await roundAndRead(m, helper, MINUTE);
  assert.equal(claude.runs(), 1);
  assert.ok(doable.requests.every((request) => !("claude_usage" in request.body)));
  // The read ended: the next round reports it, with no wait for the report of each minute.
  await roundAndRead(m, helper, MINUTE + 30 * 1000);
  assert.deepEqual(doable.requests[2].body, {
    services: [],
    tell: [],
    claude_usage: {
      limits: LIMITS,
      limits_read_at: at(T0 + MINUTE),
      tokens: {
        last_24_hours: { sessions: 2, input: 11, output: 4, cache_read: 6000, cache_write: 800 },
        last_7_days: { sessions: 3, input: 111, output: 6, cache_read: 9000, cache_write: 1200 },
      },
    },
  });
  // The command, with an empty standard input, the sessions' PATH and login, and no API key.
  assert.equal(claude.wrote("args"), ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""].map((one) => `[${one}]\n`).join(""));
  assert.equal(claude.wrote("stdin"), "");
  const env = claude.wrote("env");
  assert.ok(env.includes(`HOME=${join(m.base, "login")}\n`) && env.includes("PATH=/usr/bin:/bin:/sessions/bin\n"), env);
  assert.ok(!/ANTHROPIC_API_KEY|DOABLE_API_KEY/.test(env), env);
  // The next read is 10 minutes after the last one.
  await roundAndRead(m, helper, 10 * MINUTE + 30 * 1000);
  assert.equal(claude.runs(), 1);
  await roundAndRead(m, helper, 11 * MINUTE);
  assert.equal(claude.runs(), 2);
  // The rest of the answer is in no report and in no file of the machine.
  await roundAndRead(m, helper, 12 * MINUTE);
  const kept = readdirSync(m.dir).map((name) => join(m.dir, name)).filter((file) => statSync(file).isFile()).map((file) => readFileSync(file, "utf8"));
  for (const text of [...doable.requests.map((request) => request.text), ...kept]) assert.ok(!/acme|contributing|subscription/.test(text), text);
});

test("a report with the Claude plan usage that Doable refuses with 422 turns it off, and its reads too, until an answer takes it again", async (t) => {
  let status = 200;
  let takes = true;
  const doable = await fakeDoable(t, () => (status === 200 ? { status, json: { told: [], check_now: [], takes_claude_usage: takes } } : { status, json: { detail: "refused" } }));
  const m = machine(t, doable.url);
  const claude = fakeClaude(m);
  const helper = helperOf(m);
  await roundAndRead(m, helper, 0);
  status = 422;
  await roundAndRead(m, helper, MINUTE);
  // Doable was rolled back: it takes the next report, which has no such key, and its answer does not say that it takes it.
  [status, takes] = [200, undefined];
  await roundAndRead(m, helper, 2 * MINUTE);
  await roundAndRead(m, helper, 12 * MINUTE);
  assert.equal(claude.runs(), 1);
  takes = true;
  await roundAndRead(m, helper, 13 * MINUTE);
  assert.equal(claude.runs(), 2);
  await roundAndRead(m, helper, 14 * MINUTE);
  assert.deepEqual(doable.requests.map((request) => "claude_usage" in request.body), [false, true, false, false, false, true]);
});

test("a read of the Claude plan's usage that fails keeps the last one with its time; an answer with a turn or a cost ends the reads until the helper's next start; service.log says each once", async (t) => {
  const doable = await fakeDoable(t, () => ({ status: 200, json: { told: [], check_now: [], takes_claude_usage: true } }));
  const m = machine(t, doable.url);
  const claude = fakeClaude(m);
  const helper = helperOf(m);
  const reported = () => doable.requests.at(-1).body.claude_usage;
  const log = () => (existsSync(join(m.dir, "service.log")) ? readFileSync(join(m.dir, "service.log"), "utf8").trim().split("\n") : []);
  await roundAndRead(m, helper, 0);
  for (const minutes of [10, 20]) {
    claude.answer({ is_error: true, num_turns: 0, total_cost_usd: 0, result: "acme is not signed in" }, 1);
    await roundAndRead(m, helper, minutes * MINUTE);
    await roundAndRead(m, helper, (minutes + 1) * MINUTE);
    assert.deepEqual(reported(), { limits: LIMITS, limits_read_at: at(T0), tokens: { last_24_hours: NO_TOKENS, last_7_days: NO_TOKENS } });
  }
  assert.equal(claude.runs(), 3);
  const failed = "2026-12-01T10:10:00Z the read of the Claude plan's usage failed: exit code 1. The helper reads it again every 10 minutes (README, \"Claude plan usage and tokens\").";
  assert.deepEqual(log(), [failed]);
  // A Claude Code that takes "/usage" as a prompt: its answer is no read of the plan, also with a percent line in it.
  // With verbose output on, Claude Code gives the list of all events.
  claude.answer([{ type: "system", subtype: "init" }, { type: "result", is_error: false, num_turns: 1, total_cost_usd: 0.02, result: USAGE_TEXT.replaceAll("85%", "99%") }]);
  await roundAndRead(m, helper, 30 * MINUTE);
  await roundAndRead(m, helper, 41 * MINUTE);
  await roundAndRead(m, helper, 52 * MINUTE);
  assert.equal(claude.runs(), 4);
  assert.deepEqual(reported().limits, LIMITS);
  assert.equal(log().length, 2);
  assert.match(log()[1], /^2026-12-01T10:30:00Z this Claude Code \(.*\/claude\) sends "\/usage" to a model: the helper does not read the Claude plan's usage again until its next start\./);
  await roundAndRead(m, helperOf(m), 53 * MINUTE);
  assert.equal(claude.runs(), 5);
});

// A fake `claude` of the machine `m` for its seats `seats` (config.json gets them): it writes, for each run, the folder
// of its login ("default" for the machine's own) and two credential variables (or "none") to the file that `runs()`
// reads, then gives the answer of `/usage` with `percent` used of the 5 hours for that login (`percents`, by folder).
// The machine's own login gets a config folder of its own (CLAUDE_CONFIG_DIR, in `m.env`): the helper compares each
// added seat's files with it, never with the files of the person who runs the tests.
function seatClaude(m, seats, percents) {
  const calls = join(m.base, "seat-calls");
  const claude = join(m.base, "claude");
  const own = join(m.base, "claude-default");
  mkdirSync(own, { recursive: true });
  m.env = { ...m.env, CLAUDE_CONFIG_DIR: own };
  writeFileSync(
    claude,
    `#!/bin/sh\nlogin="\${CLAUDE_CONFIG_DIR:-default}"\n[ "$login" = '${own}' ] && login=default\necho "$login|\${CLAUDE_CODE_OAUTH_TOKEN:-none}|\${ANTHROPIC_AUTH_TOKEN:-none}" >> '${calls}'\ncat "${join(m.base, "answers")}/$(echo "$login" | tr / _).json"\n`,
    { mode: 0o755 },
  );
  mkdirSync(join(m.base, "answers"));
  for (const [login, percent] of Object.entries(percents)) {
    const result = `Current session: ${percent}% used · resets Dec 15 at 4pm (America/Los_Angeles)`;
    writeFileSync(join(m.base, "answers", `${login.replaceAll("/", "_")}.json`), JSON.stringify({ type: "result", is_error: false, num_turns: 0, total_cost_usd: 0, result }));
  }
  const config = JSON.parse(readFileSync(join(m.dir, "config.json"), "utf8"));
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...config, claude, path: "/usr/bin:/bin", seats }));
  return { runs: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []) };
}

// The windows of the fake's answer with `percent` used.
const sessionWindow = (percent) => [{ window: "five_hours", model: null, used_percent: percent, resets: "Dec 15 at 4pm (America/Los_Angeles)" }];

// dispatcher.json with these states of the seats.
function writeSeatStates(m, seats) {
  writeFileSync(join(m.dir, "dispatcher.json"), JSON.stringify({ format: 1, state: "waits_for_requests", requests: [], other_work: null, seats, takes_plan_limit: true }));
}

test("with added seats, the helper reads each seat's plan usage on its own login, one after the other and each every 10 minutes; while Doable takes them, the report has each seat's windows, its plan limit and its sign-in, default first", async (t) => {
  let takesSeats = true;
  const doable = await fakeDoable(t, () => ({ status: 200, json: { told: [], check_now: [], takes_claude_usage: true, ...(takesSeats === undefined ? {} : { takes_claude_usage_seats: takesSeats }) } }));
  const m = machine(t, doable.url);
  // Credential variables of the start script's environment: they win over a folder's own sign-in.
  m.env = { ...m.env, CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-test", ANTHROPIC_AUTH_TOKEN: "auth-token-test" };
  const b = join(m.base, "seat-b");
  const c = join(m.base, "seat-c");
  const claude = seatClaude(m, [{ name: "b", configDir: b }, { name: "c", configDir: c }], { default: 10, [b]: 50, [c]: 70 });
  const helper = helperOf(m);
  // The first answer says that Doable takes the usage and the seats: the reads start after it.
  await roundAndRead(m, helper, 0);
  assert.deepEqual(claude.runs(), ["default|oauth-token-test|auth-token-test", `${b}|none|none`, `${c}|none|none`]);
  writeSeatStates(m, [
    { name: "default", plan_limit_until: null, plan_limit_type: null, sign_in_until: null },
    { name: "b", plan_limit_until: at(T0 + 2 * HOUR), plan_limit_type: "five_hour", sign_in_until: null },
    // A sign-in hold that ended counts as none.
    { name: "c", plan_limit_until: null, plan_limit_type: null, sign_in_until: at(T0 + 10 * MINUTE) },
  ]);
  await roundAndRead(m, helper, 30 * 1000);
  const usage = doable.requests.at(-1).body.claude_usage;
  assert.deepEqual(usage.limits, sessionWindow(10));
  assert.deepEqual(usage.seats, [
    { name: "default", limits: sessionWindow(10), limits_read_at: at(T0), plan_limit_until: null, needs_sign_in: false, differs: [] },
    { name: "b", limits: sessionWindow(50), limits_read_at: at(T0), plan_limit_until: at(T0 + 2 * HOUR), needs_sign_in: false, differs: [] },
    { name: "c", limits: sessionWindow(70), limits_read_at: at(T0), plan_limit_until: null, needs_sign_in: true, differs: [] },
  ]);
  assert.deepEqual(readServiceState(m.dir).plan_limits_by_seat, { b: { limits: sessionWindow(50), read_at: at(T0) }, c: { limits: sessionWindow(70), read_at: at(T0) } });
  // Each seat again 10 minutes after its last read.
  await roundAndRead(m, helper, 9 * MINUTE);
  assert.equal(claude.runs().length, 3);
  await roundAndRead(m, helper, 10 * MINUTE);
  assert.equal(claude.runs().length, 6);
  await roundAndRead(m, helper, 10 * MINUTE + 30 * 1000);
  assert.deepEqual(doable.requests.at(-1).body.claude_usage.seats.map((seat) => [seat.name, seat.limits_read_at, seat.needs_sign_in]), [
    ["default", at(T0 + 10 * MINUTE), false],
    ["b", at(T0 + 10 * MINUTE), false],
    ["c", at(T0 + 10 * MINUTE), false],
  ]);

  // remove-seat took c out: its windows leave the state and the report, and it is read no more.
  const config = JSON.parse(readFileSync(join(m.dir, "config.json"), "utf8"));
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...config, seats: [{ name: "b", configDir: b }] }));
  await roundAndRead(m, helper, 11 * MINUTE);
  assert.deepEqual(Object.keys(readServiceState(m.dir).plan_limits_by_seat), ["b"]);
  assert.deepEqual(doable.requests.at(-1).body.claude_usage.seats.map((seat) => seat.name), ["default", "b"]);
  await roundAndRead(m, helper, 20 * MINUTE);
  assert.deepEqual(claude.runs().slice(6), ["default|oauth-token-test|auth-token-test", `${b}|none|none`]);

  // A Doable that does not say that it takes the seats: no `seats` in the report, and each seat is still read (the
  // dispatcher chooses the seat of each session by the reads).
  takesSeats = undefined;
  await roundAndRead(m, helper, 21 * MINUTE);
  await roundAndRead(m, helper, 22 * MINUTE);
  assert.equal(Object.hasOwn(doable.requests.at(-1).body.claude_usage, "seats"), false);
  await roundAndRead(m, helper, 30 * MINUTE);
  assert.deepEqual(claude.runs().slice(8), ["default|oauth-token-test|auth-token-test", `${b}|none|none`]);

  // Contrast: a Doable that takes the seats, on a machine with no added seat, gets no `seats`.
  takesSeats = true;
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...config, seats: [] }));
  await roundAndRead(m, helper, 31 * MINUTE);
  await roundAndRead(m, helper, 32 * MINUTE);
  assert.equal(Object.hasOwn(doable.requests.at(-1).body.claude_usage, "seats"), false);
  assert.deepEqual(readServiceState(m.dir).plan_limits_by_seat, {});
});

test("a report with the seats that Doable refuses with 422 turns them off, until an answer takes them again; service.log names the seat whose read failed", async (t) => {
  let status = 200;
  const doable = await fakeDoable(t, () => (status === 200 ? { status, json: { told: [], check_now: [], takes_blocked: true, takes_claude_usage: true, takes_claude_usage_seats: true } } : { status, json: { detail: "refused" } }));
  const m = machine(t, doable.url);
  const b = join(m.base, "seat-b");
  // No answer for b: its read fails.
  seatClaude(m, [{ name: "b", configDir: b }], { default: 10 });
  const helper = helperOf(m);
  await roundAndRead(m, helper, 0);
  await roundAndRead(m, helper, 30 * 1000);
  assert.ok(Object.hasOwn(doable.requests.at(-1).body.claude_usage, "seats"));
  // The default seat's read keeps its line; the line of b's read names b.
  const log = readFileSync(join(m.dir, "service.log"), "utf8").trim().split("\n");
  assert.equal(log.length, 1);
  assert.ok(log[0].includes('"b"'), log[0]);
  status = 422;
  await roundAndRead(m, helper, 2 * MINUTE);
  // Only the seats go: a Doable from before them takes the usage and the blocked tells.
  const kept = readServiceState(m.dir);
  assert.deepEqual([kept.takes_blocked, kept.takes_claude_usage, kept.takes_claude_usage_seats], [true, true, false]);
  // Doable takes the next report, which has the usage without the seats, and its answer says that it takes them again.
  status = 200;
  await roundAndRead(m, helper, 2 * MINUTE + 30 * 1000);
  assert.ok(Object.hasOwn(doable.requests.at(-1).body, "claude_usage"));
  assert.equal(Object.hasOwn(doable.requests.at(-1).body.claude_usage, "seats"), false);
  await roundAndRead(m, helper, 3 * MINUTE + 30 * 1000);
  assert.ok(Object.hasOwn(doable.requests.at(-1).body.claude_usage, "seats"));
});

test("the report's differs holds only the kinds in which an added seat differs from default (its files now, and its last session's init line against default's): never a name, a path or a value; default's is empty", async (t) => {
  const doable = await fakeDoable(t, () => ({ status: 200, json: { told: [], check_now: [], takes_claude_usage: true, takes_claude_usage_seats: true } }));
  const m = machine(t, doable.url);
  const b = join(m.base, "seat-b");
  const c = join(m.base, "seat-c");
  seatClaude(m, [{ name: "b", configDir: b }, { name: "c", configDir: c }], { default: 10, [b]: 20, [c]: 30 });
  const own = m.env.CLAUDE_CONFIG_DIR;
  // The default login: a settings.json, a skills folder, and the trust of the workspace folder.
  writeFileSync(join(own, "settings.json"), "{}\n");
  mkdirSync(join(own, "skills"));
  writeFileSync(join(own, ".claude.json"), JSON.stringify({ projects: { [m.folder]: { hasTrustDialogAccepted: true } } }));
  // b: a settings.json of its own and no skills, no trust; c: links to default's and the trust.
  mkdirSync(b);
  writeFileSync(join(b, "settings.json"), "{}\n");
  mkdirSync(c);
  symlinkSync(join(own, "settings.json"), join(c, "settings.json"));
  symlinkSync(join(own, "skills"), join(c, "skills"));
  writeFileSync(join(c, ".claude.json"), JSON.stringify({ projects: { [m.folder]: { hasTrustDialogAccepted: true } } }));
  // The init lines of the last sessions: b lacks the MCP server tracker and has a skill that default lacks.
  const digest = (fields) => ({ mcp_servers: [], plugins: [], skills: [], agents: [], output_style: null, model: null, browser: true, ...fields });
  const init = (fields) => ({ at: at(T0), digest: digest(fields) });
  const seat = (name, fields) => ({ name, plan_limit_until: null, plan_limit_type: null, sign_in_until: null, init: init(fields) });
  writeSeatStates(m, [seat("default", { mcp_servers: [{ name: "tracker", status: "connected" }] }), seat("b", { skills: ["release-notes"] }), seat("c", { mcp_servers: [{ name: "tracker", status: "connected" }] })]);
  const helper = helperOf(m);
  await roundAndRead(m, helper, 0);
  await roundAndRead(m, helper, 30 * 1000);
  const body = doable.requests.at(-1).body;
  assert.deepEqual(
    body.claude_usage.seats.map((one) => [one.name, one.differs]),
    [
      ["default", []],
      ["b", ["settings", "mcp_servers", "skills", "folder_trust"]],
      ["c", []],
    ],
  );
  const text = JSON.stringify(body);
  for (const word of ["tracker", "release-notes", "settings.json", b, own, m.folder]) assert.ok(!text.includes(word), word);
  // Contrast: with no init line of default's, only the files count.
  writeSeatStates(m, [seat("b", { skills: ["release-notes"] })]);
  await roundAndRead(m, helper, 90 * 1000);
  assert.deepEqual(doable.requests.at(-1).body.claude_usage.seats[1].differs, ["settings", "skills", "folder_trust"]);
});

test("a report with no seats that Doable refuses with 422 still turns off the blocked tells, the Claude plan usage and the seats", async (t) => {
  let status = 200;
  const doable = await fakeDoable(t, () => (status === 200 ? { status, json: { told: [], check_now: [], takes_blocked: true, takes_claude_usage: true, takes_claude_usage_seats: true } } : { status, json: { detail: "refused" } }));
  const m = machine(t, doable.url);
  fakeClaude(m);
  const helper = helperOf(m);
  await roundAndRead(m, helper, 0);
  await roundAndRead(m, helper, 30 * 1000);
  assert.equal(Object.hasOwn(doable.requests.at(-1).body.claude_usage, "seats"), false);
  status = 422;
  await roundAndRead(m, helper, 2 * MINUTE);
  const kept = readServiceState(m.dir);
  assert.deepEqual([kept.takes_blocked, kept.takes_claude_usage, kept.takes_claude_usage_seats], [false, false, false]);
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

test("on a machine with more sessions the helper reports under the machine's name only, also when the page passes plugin 0.7.0's names of the other sessions", async (t) => {
  // All the sessions serve under the machine's one name: a report under a `.session-K` name would make Doable count one
  // more machine. The page of this release still passes those names (`others`).
  const doable = await fakeDoable(t);
  const m = machine(t, doable.url);
  const vpn = countedScript(m);
  vpn.exitWith(7);
  const helper = new ServiceHelper({ dir: m.dir, machine: "mac-mini-1", others: ["mac-mini-1.session-2"], env: m.env, mask: (text) => maskSecrets(text), now: () => m.clock.now });
  await roundAt(m, helper, 0);
  await roundAt(m, helper, 5 * MINUTE);
  assert.deepEqual(
    doable.requests.map((request) => request.headers["x-doable-machine"]),
    ["mac-mini-1", "mac-mini-1"],
  );
  // The vpn failed two times in a row at 5 minutes: its tell goes under the machine's name.
  assert.deepEqual(doable.requests[1].body.tell.map((tell) => tell.event), ["failed"]);
});
