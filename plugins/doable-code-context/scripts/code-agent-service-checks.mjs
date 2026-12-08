// The services of an Always on code agent (README, "Services"): the systems that the serving session reaches for its
// work, for example a code host, a wiki, an issue tracker, an internal site, a VPN or a connector. The session records
// each one with the `service` command of code-agent-service.mjs. The helper process (the process of the `page` command
// that the start script runs, also with the page off) checks them and reports their states to Doable, which shows them
// in Settings > Code agent and tells the Doable team when a service that its feature admins watch fails.
//
// The files in the machine's folder:
// - services.json, the session's own record: {"services": [{"id", "label", "description", "kind", "command" (script
//   only), "look" (agent only), "saved_at"}]}. Only the `service` command writes it, after it checked each value, by a
//   rename, readable only by its owner. The command and the look words never leave this machine. `saved_at` is the
//   time of the service's first save with its kind: a new save of the same id and kind keeps it, so that the session's
//   results from that time on still count.
// - service-state.json, written only by the helper: each service's state, since when, its last check, its note and its
//   failed checks in a row; the tells that Doable has not taken yet; and the helper's last report.
// - service-results/<id>.json, written only by `service result` (the serving session), by a rename: {"ok", "note",
//   "at"}. The helper applies each new one.
// - checks.log, the helper's own log of its script checks: the end of each check's output, masked. Each start of the
//   helper empties it, and nothing sends it.
//
// The kinds: `script`, a shell command that the session wrote and tested, which the helper runs every 5 minutes with no
// model (exit code 0 is OK); `agent`, the look words that tell the session what to open or call and what OK looks like,
// which only the model can check, when Doable asks; and `none`, a service that Doable's feature admins named and that
// this machine cannot reach (state `not_here`), which is never checked and never told.
//
// The report: every 60 seconds, and at once after a change, the helper posts to Doable MCP's /code-agent/services (on
// the origin of the address in the plugin's .mcp.json) with the organization API key of the machine's env file. It
// holds each service's id, label, description, kind, state, since, last check and note, and the tells: never a
// command, the look words or a check's output. Doable's answer names the tells that it took (`told`) and the script
// checks that a person asked to run again (`check_now`).
//
// This module imports no other script of the plugin: code-agent-service.mjs and code-agent-page.mjs import it.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Any Doable API key: `status` and the page mask each one, and the `service` command refuses a text that holds one.
export const ANY_DOABLE_KEY = /sk-doable-[A-Za-z0-9_-]+/;

// The plugin's folder above scripts/: its .mcp.json names Doable MCP's address.
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The limits that Doable takes in a report.
const SERVICE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LABEL_CHARS = 60;
const DESCRIPTION_CHARS = 300;
const NOTE_CHARS = 200;
const SERVICE_LIMIT = 50;
const TELL_LIMIT = 50;
const KINDS = ["script", "agent", "none"];
// The keys of an entry of services.json.
const ENTRY_KEYS = new Set(["id", "label", "description", "kind", "command", "look", "saved_at"]);
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;

const SERVICES_FILE = "services.json";
const STATE_FILE = "service-state.json";
const RESULTS_DIR = "service-results";
const CHECKS_LOG = "checks.log";
const SERVICE_LOG = "service.log";

// The helper's times: a round every 30 seconds, a script check every 5 minutes with a limit of 20 seconds, a report
// every 60 seconds (or at once after a change) with a limit of 30 seconds, at most one line in service.log for its
// problems every 10 minutes, and a tell for a failed service every 24 hours.
const ROUND_MS = 30 * 1000;
const CHECK_EVERY_MS = 5 * 60 * 1000;
const CHECK_LIMIT_MS = 20 * 1000;
const REPORT_EVERY_MS = 60 * 1000;
const REPORT_LIMIT_MS = 30 * 1000;
const PROBLEM_LINE_EVERY_MS = 10 * 60 * 1000;
const STILL_FAILED_EVERY_MS = 24 * 60 * 60 * 1000;
// A script service fails after this many failed checks in a row; one passed check makes it OK.
const FAILS_TO_FAIL = 2;
// How much of a check's output checks.log keeps, and how large checks.log grows before the helper empties it.
const OUTPUT_CHARS = 300;
const CHECKS_LOG_MAX_BYTES = 1024 * 1024;

function fail(message) {
  throw new Error(message);
}

// A time as the start script writes it to service.log: UTC, in whole seconds.
export function logTime(ms = Date.now()) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function onOneLine(text) {
  return !/[\r\n\u2028\u2029]/.test(text);
}

function filled(text) {
  return typeof text === "string" && text.trim() !== "";
}

// Writes `value` as JSON to `file` by a rename, readable only by its owner: a reader never finds it half written. Each
// process writes its own draft: two sessions of the machine can write the same file at the same time.
function writeJson(file, value) {
  const next = `${file}.${process.pid}.next`;
  writeFileSync(next, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, file);
}

// ---------------------------------------------------------------------------------------------------------------------
// services.json
// ---------------------------------------------------------------------------------------------------------------------

// Why `entry` is not a valid service, or null when it is.
function serviceProblem(entry) {
  if (typeof entry.id !== "string" || !SERVICE_ID.test(entry.id)) {
    return "The id must be 1 to 40 characters, each a lowercase letter, a digit or '-', and start with a letter or a digit.";
  }
  if (typeof entry.label !== "string" || entry.label.length < 1 || entry.label.length > LABEL_CHARS || !onOneLine(entry.label)) {
    return `The label must be 1 to ${LABEL_CHARS} characters, on one line.`;
  }
  if (typeof entry.description !== "string" || entry.description.length > DESCRIPTION_CHARS) {
    return `The description must be ${DESCRIPTION_CHARS} characters or fewer.`;
  }
  if (!KINDS.includes(entry.kind)) return "The kind must be script, agent or none.";
  const hasCommand = Object.hasOwn(entry, "command");
  const hasLook = Object.hasOwn(entry, "look");
  if (entry.kind === "script" && (!filled(entry.command) || hasLook)) {
    return "A script service needs a command (a shell command that ends with code 0 when the service works), and takes no look words.";
  }
  if (entry.kind === "agent" && (!filled(entry.look) || hasCommand)) {
    return "An agent service needs look words (what to open or call, what OK looks like, what a failure looks like), and takes no command.";
  }
  if (entry.kind === "none" && (hasCommand || hasLook)) {
    return "A service of the kind none (a service that this machine cannot reach) takes no command and no look words.";
  }
  for (const [field, words] of [
    ["label", "The label holds"],
    ["description", "The description holds"],
    ["command", "The command holds"],
    ["look", "The look words hold"],
  ]) {
    if (typeof entry[field] === "string" && ANY_DOABLE_KEY.test(entry[field])) return `${words} a Doable API key: take it out.`;
  }
  return null;
}

// A services.json that is not a record that the `service` command wrote (a person or the session changed it by hand).
class ServicesFileNotValid extends Error {}

// The services that the session recorded, in their order: none when services.json is not there. A file that is not
// valid fails with ServicesFileNotValid, with the reason: only the `service` command writes it.
export function readServices(dir) {
  const file = join(dir, SERVICES_FILE);
  if (!existsSync(file)) return [];
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    // The error of JSON.parse quotes the text that it could not read, and a command can hold a secret.
    if (error instanceof SyntaxError) throw new ServicesFileNotValid(`${file} is not valid JSON. Only the service command writes it: remove it, and record the services again.`);
    throw error;
  }
  const services = data?.services;
  if (!Array.isArray(services)) throw new ServicesFileNotValid(`${file} has no list of services. Only the service command writes it: remove it, and record the services again.`);
  const ids = new Set();
  for (const entry of services) {
    const problem =
      entry === null || typeof entry !== "object" || Array.isArray(entry)
        ? "An entry is not a record."
        : Object.keys(entry).some((key) => !ENTRY_KEYS.has(key))
          ? "An entry has a key that the service command does not write."
          : typeof entry.saved_at !== "string" || !ISO_TIME.test(entry.saved_at)
            ? "An entry has no time when it was saved."
            : ids.has(entry.id)
              ? `The id ${entry.id} is there two times.`
              : serviceProblem(entry);
    if (problem !== null) throw new ServicesFileNotValid(`${file} holds a service that is not valid: ${problem} Only the service command writes it: save that service again with it.`);
    ids.add(entry.id);
  }
  if (services.length > SERVICE_LIMIT) throw new ServicesFileNotValid(`${file} holds more than ${SERVICE_LIMIT} services: remove some with the service command.`);
  return services;
}

// The recorded services and null, or no service and the reason why services.json is not valid. The page and `status`
// show that reason in place of the services, and their other parts stay.
function servicesOrProblem(dir) {
  try {
    return { services: readServices(dir), problem: null };
  } catch (error) {
    // Only a services.json that a person or the session changed by hand: one bad file must not stop the page's
    // other parts or the rest of `status`. The helper's rounds fail on it too, and service.log says why.
    if (!(error instanceof ServicesFileNotValid)) throw error;
    return { services: [], problem: error.message };
  }
}

function writeServices(dir, services) {
  writeJson(join(dir, SERVICES_FILE), { services });
}

function recorded(dir, id) {
  const service = readServices(dir).find((one) => one.id === id);
  if (service === undefined) fail(`No service ${JSON.stringify(id)} is recorded on this machine (service list shows them).`);
  return service;
}

// `service save`: records a service, or replaces the one with the same id in its place. `options` holds the values of
// --id, --label, --kind, --description, --command and --look; `now` is the time (ms).
export function saveService(dir, { id, label, kind, description = "", command, look }, now = Date.now()) {
  const entry = { id, label: label?.trim(), description: description.trim(), kind };
  if (command !== undefined) entry.command = command.trim();
  if (look !== undefined) entry.look = look.trim();
  entry.saved_at = iso(now);
  const problem = serviceProblem(entry);
  if (problem !== null) fail(problem);
  const services = readServices(dir);
  const at = services.findIndex((one) => one.id === id);
  // A new save of the same kind (for example a better label) keeps the time of the first one: a result that the session
  // wrote between the two saves still counts.
  if (at >= 0 && services[at].kind === kind) entry.saved_at = services[at].saved_at;
  if (at >= 0) services[at] = entry;
  else if (services.length >= SERVICE_LIMIT) fail(`This machine records ${SERVICE_LIMIT} services or fewer: remove one first (service remove).`);
  else services.push(entry);
  writeServices(dir, services);
  return entry;
}

// `service remove`: removes the service with the id `id`. Its state and its tells leave service-state.json at the
// helper's next round.
export function removeService(dir, id) {
  recorded(dir, id);
  writeServices(dir, readServices(dir).filter((one) => one.id !== id));
}

// ---------------------------------------------------------------------------------------------------------------------
// service-state.json and service-results/
// ---------------------------------------------------------------------------------------------------------------------

function emptyState() {
  return { services: {}, tells: [], reported_at: null, report_problem: null };
}

// What the helper wrote last: each service's state ({ kind, state, since, checked_at, note, fails_in_a_row,
// last_still_failed_at, result_at }), the tells that Doable has not taken yet ({ id, event, at }), the time of the last
// report that Doable took, and the last report's problem ({ at, words }) while the reports fail.
export function readServiceState(dir) {
  const file = join(dir, STATE_FILE);
  if (!existsSync(file)) return emptyState();
  return { ...emptyState(), ...JSON.parse(readFileSync(file, "utf8")) };
}

function writeServiceState(dir, state) {
  writeJson(join(dir, STATE_FILE), state);
}

// `service result`: the session's result of a check of the service `id` (its agent check, or a failure that it met in
// real work), as { ok, note }. The helper applies it at its next round.
export function saveResult(dir, { id, ok, note }, now = Date.now()) {
  const service = recorded(dir, id);
  if (service.kind === "none") fail(`${id} is of the kind none: this machine cannot reach it, and it has no result.`);
  if (typeof ok !== "boolean") fail("Give --ok or --failed.");
  const text = note === undefined || note === null || note.trim() === "" ? null : note.trim();
  if (text !== null && (text.length > NOTE_CHARS || !onOneLine(text))) fail(`The note must be ${NOTE_CHARS} characters or fewer, on one line.`);
  if (text !== null && ANY_DOABLE_KEY.test(text)) fail("The note holds a Doable API key: take it out.");
  const folder = join(dir, RESULTS_DIR);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const result = { ok, note: text, at: iso(now) };
  writeJson(join(folder, `${id}.json`), result);
  return result;
}

// The newest result that `service result` wrote for the service `id`, or null.
function readResult(dir, id) {
  const file = join(dir, RESULTS_DIR, `${id}.json`);
  if (!existsSync(file)) return null;
  const result = JSON.parse(readFileSync(file, "utf8"));
  if (typeof result?.ok !== "boolean" || !(result.note === null || typeof result.note === "string") || !ISO_TIME.test(result.at ?? "")) {
    fail(`${file} is not a result that the service command wrote: write the result again with service result.`);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// The states and the tells
// ---------------------------------------------------------------------------------------------------------------------

// The state of a service that the helper sees for the first time, or whose kind changed.
function newEntry(kind, now) {
  return {
    kind,
    state: kind === "none" ? "not_here" : "unknown",
    since: iso(now),
    checked_at: null,
    note: null,
    fails_in_a_row: 0,
    last_still_failed_at: null,
    result_at: null,
  };
}

// Makes the state follow services.json: a new service, or one whose kind changed, starts unknown (not_here for the kind
// none); a removed service leaves, with its tells, and so do the tells of a service of the kind none. A failed service
// whose check moves between a script and an agent check stays failed, since the same time, until a check passes: then
// Doable gets its `recovered` tell, and its `still_failed` tells go on meanwhile. Returns whether the state changed.
function follow(state, services, now) {
  let changed = false;
  const kinds = new Map(services.map((service) => [service.id, service.kind]));
  for (const id of Object.keys(state.services)) {
    if (!kinds.has(id)) {
      delete state.services[id];
      changed = true;
    }
  }
  for (const service of services) {
    const old = state.services[service.id];
    if (old?.kind === service.kind) continue;
    const entry = newEntry(service.kind, now);
    if (old?.state === "failed" && service.kind !== "none") {
      Object.assign(entry, { state: "failed", since: old.since, note: old.note, last_still_failed_at: old.last_still_failed_at });
    }
    state.services[service.id] = entry;
    changed = true;
  }
  const tells = state.tells.filter((tell) => kinds.has(tell.id) && kinds.get(tell.id) !== "none");
  if (tells.length !== state.tells.length) changed = true;
  state.tells = tells;
  return changed;
}

// One check of the service `id` at `at` (ISO): a passed check makes it OK at once. A failed script check of the helper
// counts only after FAILS_TO_FAIL in a row; a failed result of the session (`atOnce`) counts at once. A change to
// failed (from ok or unknown) adds a `failed` tell, and a change from failed to ok a `recovered` tell.
function record(state, id, { ok, note, at, atOnce }) {
  const entry = state.services[id];
  entry.checked_at = at;
  if (ok) {
    entry.fails_in_a_row = 0;
    entry.note = note;
    if (entry.state === "ok") return;
    if (entry.state === "failed") state.tells.push({ id, event: "recovered", at });
    Object.assign(entry, { state: "ok", since: at, last_still_failed_at: null });
    return;
  }
  entry.fails_in_a_row += 1;
  if (!atOnce && entry.fails_in_a_row < FAILS_TO_FAIL) return;
  entry.note = note;
  if (entry.state === "failed") return;
  state.tells.push({ id, event: "failed", at });
  Object.assign(entry, { state: "failed", since: at, last_still_failed_at: null });
}

// Applies each result of the session that is newer than the last one applied, and not older than the service's first
// save with its kind (a result of an earlier record with another kind, or of a record that the session removed, does
// not count). Returns whether the state changed.
function applyResults(dir, state, services) {
  let changed = false;
  for (const service of services) {
    if (service.kind === "none") continue;
    const result = readResult(dir, service.id);
    if (result === null || Date.parse(result.at) < Date.parse(service.saved_at)) continue;
    const entry = state.services[service.id];
    if (entry.result_at !== null && Date.parse(result.at) <= Date.parse(entry.result_at)) continue;
    entry.result_at = result.at;
    record(state, service.id, { ok: result.ok, note: result.note, at: result.at, atOnce: true });
    changed = true;
  }
  return changed;
}

// A `still_failed` tell for each service that failed 24 hours ago, or got its last such tell 24 hours ago. Returns
// whether the state changed.
function remind(state, now) {
  let changed = false;
  for (const [id, entry] of Object.entries(state.services)) {
    if (entry.state !== "failed" || now - Date.parse(entry.last_still_failed_at ?? entry.since) < STILL_FAILED_EVERY_MS) continue;
    entry.last_still_failed_at = iso(now);
    state.tells.push({ id, event: "still_failed", at: entry.last_still_failed_at });
    changed = true;
  }
  return changed;
}

function isDue(entry, now) {
  return entry.checked_at === null || now - Date.parse(entry.checked_at) >= CHECK_EVERY_MS;
}

// The key with which Doable's answer names a tell that it took: `at` exactly as the helper sent it.
function tellKey(tell) {
  return `${tell.id}:${tell.event}:${tell.at}`;
}

// The body of a report: each recorded service with its state, and the oldest TELL_LIMIT tells. Only these fields: never
// the command, the look words or a check's output.
export function reportBody(services, state) {
  return {
    services: services.map((service) => {
      const entry = state.services[service.id];
      return {
        id: service.id,
        label: service.label,
        description: service.description,
        kind: service.kind,
        state: entry.state,
        since: entry.since,
        checked_at: entry.checked_at,
        note: entry.note,
      };
    }),
    tell: state.tells.slice(0, TELL_LIMIT).map(({ id, event, at }) => ({ id, event, at })),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// A script check
// ---------------------------------------------------------------------------------------------------------------------

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    // The check and its children ended already.
    if (error.code !== "ESRCH") throw error;
  }
}

// Runs one script check: `/bin/sh -c <command>` in `folder`, with `env` less DOABLE_API_KEY, for at most `limitMs`. At
// the limit, its process group is killed, so that a command that hangs leaves nothing behind. Returns { ok, note,
// output }: the note is fixed words (`exit code <n>`, or `no answer in <n> s`), and the output is its last
// OUTPUT_CHARS characters, not masked. `running` holds the process ids of the checks that run, for the helper's stop.
export function runScriptCheck(command, { folder, env, limitMs = CHECK_LIMIT_MS, running = new Set() }) {
  const { DOABLE_API_KEY: _key, ...checkEnv } = env;
  return new Promise((done, failed) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd: folder, env: checkEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    let settled = false;
    const keep = (chunk) => {
      output = (output + chunk).slice(-4 * OUTPUT_CHARS);
    };
    child.stdout.setEncoding("utf8").on("data", keep);
    child.stderr.setEncoding("utf8").on("data", keep);
    running.add(child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, limitMs);
    const end = () => {
      settled = true;
      clearTimeout(timer);
      running.delete(child.pid);
    };
    child.once("error", (error) => {
      if (settled) return;
      end();
      failed(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      end();
      const tail = output.slice(-OUTPUT_CHARS);
      if (timedOut) done({ ok: false, note: `no answer in ${limitMs / 1000} s`, output: tail });
      else if (code === 0) done({ ok: true, note: null, output: tail });
      // A check that a signal ended: its code as a shell gives it, 128 and the signal's number.
      else done({ ok: false, note: `exit code ${code ?? 128 + constants.signals[signal]}`, output: tail });
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The helper
// ---------------------------------------------------------------------------------------------------------------------

// Where the helper sends its report: Doable MCP's /code-agent/services, on the origin of the address in the .mcp.json
// of `pluginRoot`, with the version that the serving session sends in its X-Doable-Plugin-Version header.
export function reportTarget(pluginRoot) {
  const file = join(pluginRoot, ".mcp.json");
  const server = JSON.parse(readFileSync(file, "utf8")).mcpServers?.doable;
  if (typeof server?.url !== "string" || typeof server.headers?.["X-Doable-Plugin-Version"] !== "string") {
    fail(`${file} names no Doable MCP server with an address and a plugin version.`);
  }
  return { url: new URL("/code-agent/services", server.url).href, version: server.headers["X-Doable-Plugin-Version"] };
}

// A report that Doable did not take: a network error, an answer that is not 2xx, or an answer that is not a report's.
class ReportFailed extends Error {}

// Doable's words in an answer that is not 2xx (FastAPI's `detail`), cut, or nothing.
function detailOf(text) {
  let detail = text.trim();
  try {
    const answer = JSON.parse(text);
    if (answer !== null && typeof answer === "object" && Object.hasOwn(answer, "detail")) {
      detail = typeof answer.detail === "string" ? answer.detail : JSON.stringify(answer.detail);
    }
  } catch (error) {
    // Not JSON: the text itself, for example a proxy's page.
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (detail === "") return "";
  return `: ${detail.length > 300 ? `${detail.slice(0, 300)}…` : detail}`;
}

// The answer of a report ({ told, check_now }, each a list of strings), or null for another answer.
function reportAnswer(text) {
  let answer;
  try {
    answer = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const strings = (list) => Array.isArray(list) && list.every((item) => typeof item === "string");
  return strings(answer?.told) && strings(answer?.check_now) ? { told: answer.told, check_now: answer.check_now } : null;
}

// The helper of one machine: every 30 seconds it reads services.json, applies the session's new results, runs the
// script checks that are due, adds the tells, and reports when 60 seconds passed or something changed (README,
// "Services"). `env` is its environment (the start script's, with the machine's env file: DOABLE_API_KEY); `mask` the
// page's mask, for checks.log and service.log; `now` the clock (ms); `checkLimitMs` the time limit of a script check.
// `others` are the names in Doable of the machine's other serving sessions (README, "Sessions"): for Doable each is one
// more machine, which would read as one with no helper. So the helper sends the same services under each of these names
// too, with no tell: Doable tells the Doable team of a change once, under the machine's name.
// For tests, DOABLE_CODE_AGENT_NO_REPORT in `env` keeps it from sending a report.
export class ServiceHelper {
  constructor({ dir, machine, others = [], env, mask, now = Date.now, checkLimitMs = CHECK_LIMIT_MS }) {
    this.dir = dir;
    this.machine = machine;
    this.others = others;
    this.env = env;
    this.mask = mask;
    this.now = now;
    this.checkLimitMs = checkLimitMs;
    // The folder of the repositories (the script checks run there), and the plugin's .mcp.json: the development
    // folder's, for a setup with DOABLE_CODE_AGENT_PLUGIN_DIR (config.json's pluginDir), as the serving session loads it.
    const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    this.folder = config.folder;
    this.target = reportTarget(config.pluginDir || PLUGIN_ROOT);
    this.running = new Set();
    this.lastReportAt = null;
    this.reportPending = false;
    this.lastProblemLineAt = null;
    this.timer = null;
    this.stopped = false;
  }

  // Empties checks.log and starts the rounds: the first one at once, then one 30 seconds after each round's end.
  start() {
    writeFileSync(join(this.dir, CHECKS_LOG), "", { mode: 0o600 });
    this.tick();
  }

  // Ends the rounds and each script check that runs.
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const pid of this.running) killGroup(pid);
  }

  async tick() {
    try {
      await this.round();
    } catch (error) {
      // The helper's loop outlives one round that fails (for example on a services.json that a person changed by hand):
      // service.log says why and page.log has the masked traceback, both at most once in 10 minutes (a failure that
      // stays must not fill page.log every 30 seconds), and the next round tries again. Until a round works, Doable
      // gets no report, and the Doable team gets its alert for a machine that is silent.
      if (this.problemLine(`a round of the service checks failed: ${error.message}`)) console.error(this.mask(String(error?.stack ?? error)));
    }
    if (!this.stopped) this.timer = setTimeout(() => this.tick(), ROUND_MS);
  }

  // One round. A report goes out when something changed, when the last one failed, or 60 seconds after the last one.
  async round() {
    const services = readServices(this.dir);
    const state = readServiceState(this.dir);
    const now = this.now();
    let changed = follow(state, services, now);
    changed = applyResults(this.dir, state, services) || changed;
    changed = (await this.runChecks(services.filter((service) => service.kind === "script" && isDue(state.services[service.id], now)), state)) || changed;
    changed = remind(state, this.now()) || changed;
    if (changed) writeServiceState(this.dir, state);
    if (changed || this.reportPending || this.lastReportAt === null || this.now() - this.lastReportAt >= REPORT_EVERY_MS) {
      await this.report(services, state, true);
    }
  }

  // Runs the script checks of `services` at the same time, and records each one. Returns whether any ran.
  async runChecks(services, state) {
    if (services.length === 0) return false;
    const runs = await Promise.all(
      services.map(async (service) => {
        const result = await runScriptCheck(service.command, { folder: this.folder, env: this.env, limitMs: this.checkLimitMs, running: this.running });
        return { service, result, at: this.now() };
      }),
    );
    for (const { service, result, at } of runs) {
      this.logCheck(service, result, at);
      record(state, service.id, { ok: result.ok, note: result.note, at: iso(at), atOnce: false });
    }
    return true;
  }

  // One line of checks.log for a check, with the end of its output, masked. The file never grows past 1 MB.
  logCheck(service, result, at) {
    const file = join(this.dir, CHECKS_LOG);
    if (existsSync(file) && statSync(file).size > CHECKS_LOG_MAX_BYTES) writeFileSync(file, "", { mode: 0o600 });
    const output = this.mask(result.output.replace(/\s+/g, " ").trim()) || "none";
    appendFileSync(file, `${logTime(at)} ${service.id}: ${result.ok ? "OK" : result.note}. Its output: ${output}\n`, { mode: 0o600 });
  }

  // Sends the report, under the machine's name and then under each other session's name (`others`). On Doable's answer
  // to the first: drops the tells that it took. When `withCheckNow`, runs the script checks that any answer names in
  // `check_now` (a person's "Check again" on any session's row) at once and reports again. A report that fails is tried
  // again at the next round, and service.log says why, at most once in 10 minutes.
  async report(services, state, withCheckNow) {
    this.lastReportAt = this.now();
    if (this.env.DOABLE_CODE_AGENT_NO_REPORT) return;
    let answer;
    try {
      answer = await this.send(reportBody(services, state), this.machine);
    } catch (error) {
      if (!(error instanceof ReportFailed)) throw error;
      this.reportPending = true;
      state.report_problem = { at: iso(this.now()), words: this.mask(error.message) };
      writeServiceState(this.dir, state);
      this.problemLine(`the service report to Doable failed: ${error.message}. The helper sends it again at its next round, in 30 seconds (README, "Services").`);
      return;
    }
    this.reportPending = false;
    const told = new Set(answer.told);
    state.tells = state.tells.filter((tell) => !told.has(tellKey(tell)));
    state.reported_at = iso(this.now());
    state.report_problem = null;
    writeServiceState(this.dir, state);
    const checkNow = new Set(answer.check_now);
    for (const name of this.others) {
      try {
        for (const id of (await this.send(reportBody(services, { ...state, tells: [] }), name)).check_now) checkNow.add(id);
      } catch (error) {
        if (!(error instanceof ReportFailed)) throw error;
        this.reportPending = true;
        this.problemLine(`the service report to Doable under ${name} failed: ${error.message}. The helper sends it again at its next round, in 30 seconds (README, "Sessions").`);
      }
    }
    if (!withCheckNow) return;
    const asked = services.filter((service) => service.kind === "script" && checkNow.has(service.id));
    if (await this.runChecks(asked, state)) {
      writeServiceState(this.dir, state);
      await this.report(services, state, false);
    }
  }

  // One POST of the report to Doable MCP under the name `name`, with the machine's organization API key. Returns
  // Doable's answer, or throws ReportFailed with words that never hold the key.
  async send(body, name) {
    const key = this.env.DOABLE_API_KEY;
    if (!key) throw new ReportFailed("DOABLE_API_KEY is not set in the helper's environment");
    let response;
    let text;
    try {
      response = await fetch(this.target.url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(REPORT_LIMIT_MS),
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "X-Doable-Machine": name,
          "X-Doable-Plugin-Version": this.target.version,
        },
        body: JSON.stringify(body),
      });
      text = await response.text();
    } catch (error) {
      // fetch fails with a TypeError on a network error or a redirect, and with a TimeoutError at its limit.
      if (!(error instanceof TypeError) && error?.name !== "TimeoutError") throw error;
      const why = error.name === "TimeoutError" ? `no answer in ${REPORT_LIMIT_MS / 1000} s` : (error.cause?.code ?? error.cause?.message ?? error.message);
      throw new ReportFailed(`${this.target.url} could not be reached (${why})`);
    }
    if (!response.ok) throw new ReportFailed(`Doable answered ${response.status}${detailOf(text)}`);
    const answer = reportAnswer(text);
    if (answer === null) throw new ReportFailed(`Doable's answer (${response.status}) is not the answer of a report`);
    return answer;
  }

  // One masked line in service.log, at most once in 10 minutes. Returns whether it wrote the line.
  problemLine(words) {
    const now = this.now();
    if (this.lastProblemLineAt !== null && now - this.lastProblemLineAt < PROBLEM_LINE_EVERY_MS) return false;
    this.lastProblemLineAt = now;
    appendFileSync(join(this.dir, SERVICE_LOG), `${logTime(now)} ${this.mask(words)}\n`);
    return true;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// What `service list`, `service show`, `status` and the page show
// ---------------------------------------------------------------------------------------------------------------------

const KIND_WORDS = { script: "script check", agent: "agent check", none: "not on this machine" };
const STATE_WORDS = { ok: "OK", failed: "failed", unknown: "not checked yet", not_here: "not here" };

// A service's state as the helper wrote it last, or `unknown` while the helper has not seen it.
function stateOf(state, service) {
  const entry = state.services[service.id];
  return entry?.kind === service.kind ? entry : { ...newEntry(service.kind, 0), since: null };
}

function stateWords(entry) {
  const since = entry.state === "ok" || entry.state === "failed" ? ` since ${entry.since}` : "";
  const parts = [`${STATE_WORDS[entry.state] ?? entry.state}${since}`];
  if (entry.state !== "not_here") parts.push(entry.checked_at === null ? "no check yet" : `last check ${entry.checked_at}`);
  if (entry.note) parts.push(`note: ${entry.note}`);
  return parts.join(", ");
}

// `service list`: one line for each service, with its id, label, kind and state.
export function serviceLines(dir) {
  const services = readServices(dir);
  if (services.length === 0) return ["No service is recorded on this machine."];
  const state = readServiceState(dir);
  return services.map((service) => `${service.id}: ${service.label} (${KIND_WORDS[service.kind]}); ${stateWords(stateOf(state, service))}`);
}

// `service show`: the service's record, with its command or its look words, and its state.
export function serviceShowLines(dir, id) {
  const service = recorded(dir, id);
  const lines = [`id: ${service.id}`, `label: ${service.label}`, `kind: ${service.kind}`, `description: ${service.description}`];
  if (service.kind === "script") lines.push(`command: ${service.command}`);
  if (service.kind === "agent") lines.push(`look: ${service.look}`);
  lines.push(`saved at: ${service.saved_at} (its first save as a ${service.kind} service)`, `state: ${stateWords(stateOf(readServiceState(dir), service))}`);
  return lines;
}

// `service check`: runs the script check of the service `id` once, now, in `folder`, and returns what to print: OK or
// the reason, and the end of its output masked with `mask`. It changes no state: the helper runs its own checks.
export async function checkServiceNow(dir, { id, folder, env, mask }) {
  const service = recorded(dir, id);
  if (service.kind !== "script") fail(`${id} is not a script service (its kind is ${service.kind}): only a script check runs with no model.`);
  const result = await runScriptCheck(service.command, { folder, env });
  const output = mask(result.output.trim());
  return [
    result.ok ? `${id}: OK.` : `${id}: failed (${result.note}).`,
    output === "" ? "It wrote no output." : `The end of its output: ${output}`,
    "This check changes no state: the helper of the Always on service checks it every 5 minutes.",
  ];
}

// What `status` says of the services: the last report to Doable, and one line for each service, or why services.json
// is not valid.
export function servicesStatusLines(dir) {
  const state = readServiceState(dir);
  const lines = [];
  if (state.report_problem !== null) lines.push(`The last service report to Doable failed at ${state.report_problem.at}: ${state.report_problem.words}`);
  else if (state.reported_at !== null) lines.push(`Last service report to Doable: ${state.reported_at}.`);
  const { services, problem } = servicesOrProblem(dir);
  if (problem !== null) lines.push(`Services: ${problem}`);
  else if (services.length === 0) lines.push("Services: none is recorded.");
  else lines.push("Services:", ...services.map((service) => `  ${service.id}: ${service.label} (${KIND_WORDS[service.kind]}); ${stateWords(stateOf(state, service))}`));
  return lines;
}

// What the page shows of the services: each one with its state, the helper's last report, and why services.json is
// not valid (`fileProblem`, else null).
export function servicesView(dir) {
  const state = readServiceState(dir);
  const { services, problem } = servicesOrProblem(dir);
  return {
    list: services.map((service) => {
      const entry = stateOf(state, service);
      return {
        id: service.id,
        label: service.label,
        description: service.description,
        kind: service.kind,
        state: entry.state,
        since: entry.since,
        checkedAt: entry.checked_at,
        note: entry.note,
      };
    }),
    reportedAt: state.reported_at,
    reportProblem: state.report_problem,
    fileProblem: problem,
  };
}

// A key that changes when services.json or service-state.json changes: the page builds its data again then.
export function servicesKey(dir) {
  return [SERVICES_FILE, STATE_FILE]
    .map((name) => {
      const file = join(dir, name);
      if (!existsSync(file)) return "none";
      const stat = statSync(file);
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    })
    .join("/");
}
