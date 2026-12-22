// The services of an Always on code agent (README, "Services"): the systems that the serving session reaches for its
// work, for example a code host, a wiki, an issue tracker, an internal site, a VPN or a connector. The session records
// each one with the `service` command of code-agent-service.mjs. The helper process (the process of the `page` command
// that the start script runs, also with the page off) checks them and reports their states to Doable, which shows them
// in Settings > Context agent. When a chat's request finds a key service down (one that Doable's feature admins watch),
// Doable tells the Doable team that the chat is blocked.
//
// The files in the machine's folder:
// - services.json, the session's own record: {"services": [{"id", "label", "description", "kind", "command" (script
//   only), "look" (agent only), "saved_at"}]}. Only the `service` command writes it, after it checked each value, by a
//   rename, readable only by its owner. The command and the look words never leave this machine. `saved_at` is the
//   time of the service's first save with its kind: a new save of the same id and kind keeps it, so that the session's
//   results from that time on still count.
// - service-state.json, written only by the helper: each service's state, since when, its last check, its note and its
//   failed checks in a row; the tells that Doable has not taken yet, with the blocked tells in a list of their own
//   (`blocked_tells`: a plugin of 0.8.3 or older keeps that list and never sends it); whether Doable's last answer took
//   blocked tells (`takes_blocked`), the Claude plan usage (`takes_claude_usage`) and each seat's part of it
//   (`takes_claude_usage_seats`); the last read of the Claude plan's usage of the seat `default` (`plan_limits`,
//   `plan_limits_read_at`) and of each added seat (`plan_limits_by_seat`: {"<name>": {"limits", "read_at"}}); and the
//   helper's last report.
// - service-results/<id>.json, written only by `service result` (the serving session), by a rename: {"ok", "note",
//   "at", "request"}. `request` is the id of the request that a failed service blocked, else null (a file of 0.8.3 or
//   older has no `request`: it reads as null). It holds only the service's newest result, and the helper applies each
//   new one.
// - service-blocked/<id>-<request>-<ms>.json, written only by `service result --failed --request`, by a rename, after
//   the result file: {"id", "at", "request"}, one file for each such result. The helper turns each one into a blocked
//   tell and removes it. A file of its own for each one: two sessions of the machine can write results of the same
//   service within one round of the helper, and the result file keeps only the newer one.
// - checks.log, the helper's own log of its script checks: the end of each check's output, masked. Each start of the
//   helper empties it, and nothing sends it.
//
// The kinds: `script`, a shell command that the session wrote and tested, which the helper runs every 5 minutes with no
// model (exit code 0 is OK); `agent`, the look words that tell the session what to open or call and what OK looks like,
// which only the model can check, when Doable asks; and `none`, a service that Doable's feature admins named and that
// this machine cannot reach (state `not_here`), which is never checked and never told.
//
// The tells: `failed`, `still_failed` (each 24 hours while failed) and `recovered` for a change of a service's state;
// and `blocked`, for each failed result that names the request that it blocked (`service result --failed --request`),
// also when the service was failed already. A blocked tell also holds the request's id: from it, Doable finds the chat
// that needs the service. An older Doable (or one rolled back) refuses a whole report with 422 for a tell that it does
// not know, so the helper sends blocked tells only while Doable's last answer said `takes_blocked: true`, and a report
// that Doable refuses with 422 makes it false. A blocked tell helps the chat only soon after it: the helper drops one
// that Doable has not taken 1 hour after its time.
//
// The report: every 60 seconds, and at once after a change, the helper posts to Doable MCP's /context-agent/services (on
// the origin of the address in the plugin's .mcp.json) with the organization API key of the machine's env file. It
// holds each service's id, label, description, kind, state, since, last check and note, and the tells: never a
// command, the look words or a check's output. Doable's answer names the tells that it took (`told`), the script checks
// that a person asked to run again (`check_now`), and whether it takes blocked tells (`takes_blocked`), the Claude
// plan usage (`takes_claude_usage`) and its seats (`takes_claude_usage_seats`); an older Doable does not send these.
//
// The Claude plan usage and the tokens (code-agent-usage.mjs): while Doable's last answer said `takes_claude_usage:
// true`, the helper reads the plan's usage from the machine's Claude Code at its start and every 10 minutes, beside its
// rounds, and each report has `claude_usage`: the last read with its time, and the tokens of the code agent's own
// sessions. An older Doable refuses a whole report with that key (422): the helper then leaves it out, as it does with
// the blocked tells.
//
// The seats (code-agent-seats.mjs, README "Seats"): a machine whose config.json adds seats runs its sessions on more
// than one Claude login of the plan. While Doable's last answer said `takes_claude_usage: true`, the helper reads the
// usage of each seat, one read at a time, each one every 10 minutes, with the seats of config.json at each round: the
// dispatcher chooses the seat of each session by them. While Doable's last answer said
// `takes_claude_usage_seats: true`, `claude_usage` also gets `seats`: for each seat, `default` first, its name, its
// windows and their read time, from dispatcher.json until when it is at its plan limit and whether it needs a sign-in,
// and the kinds in which an added seat differs from `default` (`differs`: its files now, and the init line of its last
// session against `default`'s; seatDifferences). Never its account, its email, a name, a path or a value.
//
// Of the plugin's scripts, this module imports only code-agent-usage.mjs and code-agent-seats.mjs:
// code-agent-service.mjs and code-agent-page.mjs import this one.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_SEAT,
  differKinds,
  folderTrusted,
  initDifferences,
  initDigest,
  mergedDifferences,
  seatClaudeFile,
  seatEnv,
  seatFileChecks,
  seatFileDifferences,
  seatsOf,
} from "./code-agent-seats.mjs";
import { hasSignInCheck, PLAN_USAGE_ARGS, planUsage, SIGN_IN_ARGS, SIGN_IN_HELP_ARGS, signInOf, tokensByTime } from "./code-agent-usage.mjs";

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
// A request's id as Doable gives it: "CA-" and six characters of Crockford's base32 (no I, L, O, U).
const REQUEST_ID = /^CA-[0-9A-HJKMNP-TV-Z]{6}$/;

const SERVICES_FILE = "services.json";
const STATE_FILE = "service-state.json";
// The dispatcher's file (code-agent-dispatcher.mjs): each seat's plan limit and sign-in hold.
const DISPATCHER_FILE = "dispatcher.json";
const RESULTS_DIR = "service-results";
const BLOCKED_DIR = "service-blocked";
const CHECKS_LOG = "checks.log";
const SERVICE_LOG = "service.log";

// The helper's times: a round every 30 seconds, a script check every 5 minutes with a limit of 20 seconds, a report
// every 60 seconds (or at once after a change) with a limit of 30 seconds, at most one line in service.log for its
// problems every 10 minutes, a tell for a failed service every 24 hours, and a blocked tell that Doable has not taken
// dropped 1 hour after its time.
const ROUND_MS = 30 * 1000;
const CHECK_EVERY_MS = 5 * 60 * 1000;
const CHECK_LIMIT_MS = 20 * 1000;
const REPORT_EVERY_MS = 60 * 1000;
const REPORT_LIMIT_MS = 30 * 1000;
const PROBLEM_LINE_EVERY_MS = 10 * 60 * 1000;
const STILL_FAILED_EVERY_MS = 24 * 60 * 60 * 1000;
const BLOCKED_TELL_FOR_MS = 60 * 60 * 1000;
// A read of the Claude plan's usage every 10 minutes, for at most 90 seconds, and how much of its output the helper
// reads (a longer output is cut, and then it is no JSON).
const PLAN_READ_EVERY_MS = 10 * 60 * 1000;
const PLAN_READ_LIMIT_MS = 90 * 1000;
const PLAN_OUTPUT_CHARS = 1024 * 1024;
// Each step of the check of a seat's sign-in (readSignIn) runs for at most 30 seconds; its output is short.
const SIGN_IN_LIMIT_MS = 30 * 1000;
const SIGN_IN_OUTPUT_CHARS = 64 * 1024;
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
  return {
    services: {},
    tells: [],
    blocked_tells: [],
    takes_blocked: false,
    takes_claude_usage: false,
    takes_claude_usage_seats: false,
    plan_limits: [],
    plan_limits_read_at: null,
    plan_limits_by_seat: {},
    reported_at: null,
    report_problem: null,
  };
}

// What the helper wrote last: each service's state ({ kind, state, since, checked_at, note, fails_in_a_row,
// last_still_failed_at, result_at }), the tells that Doable has not taken yet ({ id, event, at }), the blocked tells
// that Doable has not taken yet ({ id, event: "blocked", at, request }), whether Doable's last answer took blocked
// tells, the Claude plan usage and each seat's part of it, the last read of that usage (of `default`, and of each added
// seat), the time of the last report that Doable took, and the last report's problem ({ at, words }) while the reports
// fail. A file of an older release lacks the keys that came after it: they read as none, and as a Doable that takes
// none of them.
export function readServiceState(dir) {
  const file = join(dir, STATE_FILE);
  if (!existsSync(file)) return emptyState();
  return { ...emptyState(), ...JSON.parse(readFileSync(file, "utf8")) };
}

function writeServiceState(dir, state) {
  writeJson(join(dir, STATE_FILE), state);
}

// `service result`: the session's result of a check of the service `id` (its agent check, or a failure that it met in
// real work), as { ok, note, request }. `request` is the id of the request that a failed service blocked (only with a
// failed result), else null; such a result also gets its own file in service-blocked/. The helper applies both at its
// next round.
export function saveResult(dir, { id, ok, note, request = null }, now = Date.now()) {
  const service = recorded(dir, id);
  if (service.kind === "none") fail(`${id} is of the kind none: this machine cannot reach it, and it has no result.`);
  if (typeof ok !== "boolean") fail("Give --ok or --failed.");
  if (request !== null && ok) fail("Give --request only with --failed: it names the request that the failed service blocked.");
  if (request !== null && !REQUEST_ID.test(request)) fail("--request must be the id of the request that you serve, for example CA-7K2M9Q.");
  const text = note === undefined || note === null || note.trim() === "" ? null : note.trim();
  if (text !== null && (text.length > NOTE_CHARS || !onOneLine(text))) fail(`The note must be ${NOTE_CHARS} characters or fewer, on one line.`);
  if (text !== null && ANY_DOABLE_KEY.test(text)) fail("The note holds a Doable API key: take it out.");
  const folder = join(dir, RESULTS_DIR);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const result = { ok, note: text, at: iso(now), request };
  writeJson(join(folder, `${id}.json`), result);
  // After the result file: a round of the helper that finds the blocked file finds its result too, so the report that
  // holds the blocked tell shows the service failed (or a newer result).
  if (request !== null) {
    const blocked = join(dir, BLOCKED_DIR);
    mkdirSync(blocked, { recursive: true, mode: 0o700 });
    writeJson(join(blocked, `${id}-${request}-${now}.json`), { id, at: result.at, request });
  }
  return result;
}

// The blocked files that `service result --failed --request` wrote and the helper has not taken yet, oldest first, as
// { file, id, at, request }.
function readBlocked(dir) {
  const folder = join(dir, BLOCKED_DIR);
  if (!existsSync(folder)) return [];
  // Only the finished files: a draft of writeJson ends in `.next`.
  const names = readdirSync(folder).filter((name) => name.endsWith(".json"));
  const found = names.map((name) => {
    const file = join(folder, name);
    const blocked = JSON.parse(readFileSync(file, "utf8"));
    if (
      typeof blocked?.id !== "string" ||
      !SERVICE_ID.test(blocked.id) ||
      !ISO_TIME.test(blocked.at ?? "") ||
      typeof blocked.request !== "string" ||
      !REQUEST_ID.test(blocked.request)
    ) {
      fail(`${file} is not a blocked request that the service command wrote: remove it.`);
    }
    return { file, id: blocked.id, at: blocked.at, request: blocked.request };
  });
  return found.sort((one, other) => Date.parse(one.at) - Date.parse(other.at) || one.file.localeCompare(other.file));
}

// The newest result that `service result` wrote for the service `id`, or null. A result of 0.8.3 or older has no
// `request`: it reads as null.
function readResult(dir, id) {
  const file = join(dir, RESULTS_DIR, `${id}.json`);
  if (!existsSync(file)) return null;
  const result = JSON.parse(readFileSync(file, "utf8"));
  const request = result !== null && typeof result === "object" && Object.hasOwn(result, "request") ? result.request : null;
  if (
    typeof result?.ok !== "boolean" ||
    !(result.note === null || typeof result.note === "string") ||
    !ISO_TIME.test(result.at ?? "") ||
    !(request === null || (typeof request === "string" && REQUEST_ID.test(request) && !result.ok))
  ) {
    fail(`${file} is not a result that the service command wrote: write the result again with service result.`);
  }
  return { ...result, request };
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
// none); a removed service leaves, with its tells and its blocked tells, and so do those of a service of the kind none.
// A failed service whose check moves between a script and an agent check stays failed, since the same time, until a
// check passes: then Doable gets its `recovered` tell, and its `still_failed` tells go on meanwhile. Returns whether the
// state changed.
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
  for (const list of ["tells", "blocked_tells"]) {
    const kept = state[list].filter((tell) => kinds.has(tell.id) && kinds.get(tell.id) !== "none");
    if (kept.length !== state[list].length) changed = true;
    state[list] = kept;
  }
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

// A blocked tell for each blocked file (readBlocked), also when the service was failed already: each one is a request
// that waits for the service. A file of a service that is not recorded, or older than the service's first save with
// its kind, gives none, as its result counts for nothing. (A service of the kind none has no newer file: `service
// result` refuses it, and its save as none is its kind's first.) The round removes the files after it saved the state;
// a tell that the state holds already (the helper ended before it removed its file) is not added again. Returns whether
// the state changed.
function addBlocked(state, services, blocked) {
  let changed = false;
  const byId = new Map(services.map((service) => [service.id, service]));
  for (const { id, at, request } of blocked) {
    const service = byId.get(id);
    if (service === undefined || Date.parse(at) < Date.parse(service.saved_at)) continue;
    const tell = { id, event: "blocked", at, request };
    if (state.blocked_tells.some((one) => tellKey(one) === tellKey(tell))) continue;
    state.blocked_tells.push(tell);
    changed = true;
  }
  return changed;
}

// Drops each blocked tell that Doable has not taken 1 hour after its time: a post to the Doable team that late comes
// too late to help the chat. Returns whether the state changed.
function dropLateBlocked(state, now) {
  const kept = state.blocked_tells.filter((tell) => now - Date.parse(tell.at) < BLOCKED_TELL_FOR_MS);
  if (kept.length === state.blocked_tells.length) return false;
  state.blocked_tells = kept;
  return true;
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

// The body of a report: each recorded service with its state, and TELL_LIMIT tells at most: first the blocked tells,
// while Doable's last answer took them (a chat waits on each, and each counts only for 1 hour), then the oldest other
// tells. Only these fields: never the command, the look words or a check's output. A blocked tell holds the request's
// id too; every other tell is { id, event, at }.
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
    tell: [...(state.takes_blocked ? state.blocked_tells : []), ...state.tells]
      .slice(0, TELL_LIMIT)
      .map(({ id, event, at, request }) => (event === "blocked" ? { id, event, at, request } : { id, event, at })),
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

// Runs `command` with `args` in `folder` and with `env`, with an empty standard input, for at most `limitMs`. At the
// limit, its process group is killed, so that a command that hangs leaves nothing behind. Returns { note, output }: the
// note is null for exit code 0, else fixed words (`exit code <n>`, or `no answer in <n> s`); the output is its last
// `keepChars` characters, with its standard error only when `errors`. `running` holds the process ids of the commands
// that run, for the helper's stop.
function runLimited(command, args, { folder, env, limitMs, running, keepChars, errors }) {
  return new Promise((done, failed) => {
    const child = spawn(command, args, { cwd: folder, env, detached: true, stdio: ["ignore", "pipe", errors ? "pipe" : "ignore"] });
    let output = "";
    let timedOut = false;
    let settled = false;
    const keep = (chunk) => {
      output = (output + chunk).slice(-keepChars);
    };
    child.stdout.setEncoding("utf8").on("data", keep);
    child.stderr?.setEncoding("utf8").on("data", keep);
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
      if (timedOut) done({ note: `no answer in ${limitMs / 1000} s`, output });
      else if (code === 0) done({ note: null, output });
      // A command that a signal ended: its code as a shell gives it, 128 and the signal's number.
      else done({ note: `exit code ${code ?? 128 + constants.signals[signal]}`, output });
    });
  });
}

// Runs one script check: `/bin/sh -c <command>` in `folder`, with `env` less DOABLE_API_KEY, for at most `limitMs`
// (runLimited). Returns { ok, note, output }: the output is its last OUTPUT_CHARS characters, not masked.
export async function runScriptCheck(command, { folder, env, limitMs = CHECK_LIMIT_MS, running = new Set() }) {
  const { DOABLE_API_KEY: _key, ...checkEnv } = env;
  const { note, output } = await runLimited("/bin/sh", ["-c", command], { folder, env: checkEnv, limitMs, running, keepChars: OUTPUT_CHARS, errors: true });
  return { ok: note === null, note, output };
}

// One read of the Claude plan's usage with the machine's `claude`, in the folder and with the environment of its
// sessions on `seat` (code-agent-seats.mjs; `default` when none is given), so with the same Claude login. As a session,
// it gets no ANTHROPIC_API_KEY, and it needs no DOABLE_API_KEY; on an added seat, it gets no credential variable.
// Returns what planUsage returns; a run that failed is a problem too.
export async function readPlanUsage({ claude, folder, env, running = new Set(), seat = { name: DEFAULT_SEAT, configDir: null } }) {
  const { DOABLE_API_KEY: _key, ANTHROPIC_API_KEY: _anthropicKey, ...readEnv } = seatEnv(env, seat);
  let run;
  try {
    run = await runLimited(claude, PLAN_USAGE_ARGS, { folder, env: readEnv, limitMs: PLAN_READ_LIMIT_MS, running, keepChars: PLAN_OUTPUT_CHARS, errors: false });
  } catch (error) {
    // The command could not start (for example its file is gone): a failed read, as one with no answer.
    return { problem: `claude could not start (${error.code ?? error.message})` };
  }
  const read = planUsage(run.output);
  // A run that failed can have gone to a model too.
  return run.note === null || read.sentToModel ? read : { problem: run.note };
}

// Whether the machine's `claude` finds a Claude sign-in on `seat` (add-seat, README "Seats"), in the folder and with the
// environment of its sessions there: Claude Code's local command `auth status` (SIGN_IN_ARGS), which reads only this
// computer's keychain or the seat folder's credentials file. Claude Code keeps a sign-in under the folder's path exactly
// as typed, so this check finds no sign-in made with another spelling of the path, which the seat's .claude.json does
// not show. It runs the command only when its help (SIGN_IN_HELP_ARGS) shows that this Claude Code has it. Returns
// { signedIn } (true or false), or { problem } (fixed words) when it cannot say: a Claude Code with no
// `claude auth status`, a run that could not start, gave no answer in time, or gave an answer that is not the
// command's.
export async function readSignIn({ claude, folder, env, running = new Set(), seat }) {
  const { DOABLE_API_KEY: _key, ANTHROPIC_API_KEY: _anthropicKey, ...readEnv } = seatEnv(env, seat);
  const run = (args) => runLimited(claude, args, { folder, env: readEnv, limitMs: SIGN_IN_LIMIT_MS, running, keepChars: SIGN_IN_OUTPUT_CHARS, errors: false });
  let help;
  let status;
  try {
    help = await run(SIGN_IN_HELP_ARGS);
    if (!hasSignInCheck(help.output)) return { problem: help.note ?? `this Claude Code (${claude}) has no "claude auth status"` };
    status = await run(SIGN_IN_ARGS);
  } catch (error) {
    // The command could not start (for example its file is gone): the check cannot say.
    return { problem: `claude could not start (${error.code ?? error.message})` };
  }
  const read = signInOf(status.output);
  // Exit code 1 is the answer for a folder with no sign-in, so only an answer that is not the command's takes the note.
  return read.problem === undefined ? read : { problem: status.note ?? read.problem };
}

// Each seat's state as the dispatcher wrote it last (dispatcher.json `seats`), by name: { planLimitUntil, planLimitType,
// signInUntil } (ms or null), `init`, the digest of the init line of the seat's last session (initDigest), or null, and
// `initAt`, the time (ms) of that init, or null.
// A time that passed at `now`, or that is not one, is none. No file, or a file of an older dispatcher (no `seats`): no
// state, so each seat has room.
export function seatStates(dir, now) {
  const states = new Map();
  const file = join(dir, DISPATCHER_FILE);
  if (!existsSync(file)) return states;
  const saved = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(saved.seats)) return states;
  const future = (value) => {
    const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
    return Number.isFinite(ms) && ms > now ? ms : null;
  };
  for (const seat of saved.seats) {
    if (typeof seat?.name !== "string") continue;
    const planLimitUntil = future(seat.plan_limit_until);
    states.set(seat.name, {
      planLimitUntil,
      planLimitType: planLimitUntil !== null && typeof seat.plan_limit_type === "string" ? seat.plan_limit_type : null,
      signInUntil: future(seat.sign_in_until),
      init: seat.init?.digest !== null && typeof seat.init?.digest === "object" ? initDigest(seat.init.digest) : null,
      initAt: typeof seat.init?.at === "string" && Number.isFinite(Date.parse(seat.init.at)) ? Date.parse(seat.init.at) : null,
    });
  }
  return states;
}

// What differs between each added seat of `seats` (seatsOf) and `default` (README, "Seats"), by the seat's name, as
// [{ kind, words }] with one entry for each kind (mergedDifferences): its files now, against the default login of
// `env`, for the workspace folder `folder` (seatFileChecks); and, when dispatcher.json keeps the init line of the last
// session of both, what differs there. The words name items of this machine: they stay on it. The default login's
// trust of the folder is read once for all seats.
export function seatDifferences(dir, seats, env, folder, now = Date.now()) {
  const states = seatStates(dir, now);
  const base = states.get(DEFAULT_SEAT)?.init ?? null;
  const found = new Map();
  let defaultTrust = null;
  for (const seat of seats) {
    if (seat.configDir === null) continue;
    defaultTrust ??= folderTrusted(seatClaudeFile(null, env), folder);
    const own = states.get(seat.name)?.init ?? null;
    const init = base !== null && own !== null ? initDifferences(own, base) : [];
    found.set(seat.name, mergedDifferences([...seatFileDifferences(seatFileChecks(seat, env, folder, defaultTrust)), ...init]));
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------------
// The helper
// ---------------------------------------------------------------------------------------------------------------------

// Where the helper sends its report: Doable MCP's /context-agent/services, on the origin of the address in the .mcp.json
// of `pluginRoot`, with the version that the serving session sends in its X-Doable-Plugin-Version header.
export function reportTarget(pluginRoot) {
  const file = join(pluginRoot, ".mcp.json");
  const server = JSON.parse(readFileSync(file, "utf8")).mcpServers?.doable;
  if (typeof server?.url !== "string" || typeof server.headers?.["X-Doable-Plugin-Version"] !== "string") {
    fail(`${file} names no Doable MCP server with an address and a plugin version.`);
  }
  return { url: new URL("/context-agent/services", server.url).href, version: server.headers["X-Doable-Plugin-Version"] };
}

// A report that Doable did not take: a network error, an answer that is not 2xx (its `status`), or an answer that is
// not a report's (`status` null, as for a network error).
class ReportFailed extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}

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

// The answer of a report ({ told, check_now, takes_blocked, takes_claude_usage, takes_claude_usage_seats }: two lists of
// strings, and three booleans that an older Doable does not send, read as false), or null for another answer.
function reportAnswer(text) {
  let answer;
  try {
    answer = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const strings = (list) => Array.isArray(list) && list.every((item) => typeof item === "string");
  if (!strings(answer?.told) || !strings(answer?.check_now)) return null;
  const { told, check_now, takes_blocked = false, takes_claude_usage = false, takes_claude_usage_seats = false } = answer;
  if (typeof takes_blocked !== "boolean" || typeof takes_claude_usage !== "boolean" || typeof takes_claude_usage_seats !== "boolean") return null;
  return { told, check_now, takes_blocked, takes_claude_usage, takes_claude_usage_seats };
}

// The helper of one machine: every 30 seconds it reads services.json, applies the session's new results, runs the
// script checks that are due, adds the tells, and reports when 60 seconds passed or something changed (README,
// "Services"). `env` is its environment (the start script's, with the machine's env file: DOABLE_API_KEY); `mask` the
// page's mask, for checks.log and service.log; `now` the clock (ms); `checkLimitMs` the time limit of a script check.
// It reports under the machine's name only: all the machine's sessions serve under that one name in Doable (README,
// "Sessions"). For tests, DOABLE_CODE_AGENT_NO_REPORT in `env` keeps it from sending a report.
export class ServiceHelper {
  constructor({ dir, machine, env, mask, now = Date.now, checkLimitMs = CHECK_LIMIT_MS }) {
    this.dir = dir;
    this.machine = machine;
    this.env = env;
    this.mask = mask;
    this.now = now;
    this.checkLimitMs = checkLimitMs;
    // The folder of the repositories (the script checks run there), and the plugin's .mcp.json: the development
    // folder's, for a setup with DOABLE_CODE_AGENT_PLUGIN_DIR (config.json's pluginDir), as the serving session loads it.
    const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    this.folder = config.folder;
    this.target = reportTarget(config.pluginDir || PLUGIN_ROOT);
    // The claude command and the PATH of the machine's sessions.
    this.claude = config.claude;
    this.path = config.path;
    this.running = new Set();
    // The reads of the Claude plan's usage, of each seat (code-agent-seats.mjs), one at a time: when each seat's last
    // read started (by name), the reads that run now (a promise) or null, what the reads gave until the next round
    // takes it (by name: { limits, read_at }), why each seat's last read failed (by name), and whether they are off
    // because this Claude Code sent "/usage" to a model.
    this.planReadAt = new Map();
    this.planReading = null;
    this.planRead = new Map();
    this.planProblem = new Map();
    this.planReadsOff = false;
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

  // Ends the rounds, each script check that runs, and the read of the Claude plan's usage.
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
      // gets no report, and Settings > Context agent says that the machine sends none (in an organization with key
      // services).
      if (this.problemLine(`a round of the service checks failed: ${error.message}`)) console.error(this.mask(String(error?.stack ?? error)));
    }
    if (!this.stopped) this.timer = setTimeout(() => this.tick(), ROUND_MS);
  }

  // One round. A report goes out when something changed, when the last one failed, or 60 seconds after the last one.
  async round() {
    const services = readServices(this.dir);
    const state = readServiceState(this.dir);
    // The seats of config.json now: `add-seat` and `remove-seat` change them while the helper runs.
    const seats = seatsOf(JSON.parse(readFileSync(join(this.dir, "config.json"), "utf8")));
    // The blocked files before the results: `service result` writes a blocked file after its result file, so each
    // blocked file read here has its result (or a newer one) applied in this round.
    const blocked = readBlocked(this.dir);
    const now = this.now();
    let changed = follow(state, services, now);
    changed = applyResults(this.dir, state, services) || changed;
    changed = addBlocked(state, services, blocked) || changed;
    changed = (await this.runChecks(services.filter((service) => service.kind === "script" && isDue(state.services[service.id], now)), state)) || changed;
    changed = remind(state, this.now()) || changed;
    changed = dropLateBlocked(state, this.now()) || changed;
    changed = this.takePlanReads(state, seats) || changed;
    if (changed) writeServiceState(this.dir, state);
    // Only after the state holds their tells: a round that fails before this point leaves the files for the next one.
    for (const { file } of blocked) rmSync(file);
    if (changed || this.reportPending || this.lastReportAt === null || this.now() - this.lastReportAt >= REPORT_EVERY_MS) {
      await this.report(services, state, true, seats);
    }
    // Each seat is read while Doable takes the plan usage, also when it does not take the seats: the dispatcher chooses
    // the seat of each session by these reads.
    if (state.takes_claude_usage) this.startPlanReads(seats);
  }

  // Puts what the reads gave into `state`: the windows of `default` at the top, those of an added seat in
  // `plan_limits_by_seat`; and drops the windows of a seat that config.json does not have any more. Returns whether the
  // state changed.
  takePlanReads(state, seats) {
    let changed = false;
    for (const [name, read] of this.planRead) {
      if (name === DEFAULT_SEAT) Object.assign(state, { plan_limits: read.limits, plan_limits_read_at: read.read_at });
      else state.plan_limits_by_seat[name] = read;
      changed = true;
    }
    this.planRead.clear();
    const names = new Set(seats.map((seat) => seat.name));
    for (const name of Object.keys(state.plan_limits_by_seat)) {
      if (names.has(name)) continue;
      delete state.plan_limits_by_seat[name];
      changed = true;
    }
    // A seat added again later is read at once.
    for (const map of [this.planReadAt, this.planProblem]) {
      for (const name of map.keys()) if (!names.has(name)) map.delete(name);
    }
    return changed;
  }

  // Starts the reads of the Claude plan's usage of the seats of `seats` whose last read started 10 minutes ago or more,
  // one after the other, `default` first, when no read runs. The round does not wait for them.
  startPlanReads(seats) {
    if (this.planReadsOff || this.planReading !== null) return;
    const due = seats.filter((seat) => !this.planReadAt.has(seat.name) || this.now() - this.planReadAt.get(seat.name) >= PLAN_READ_EVERY_MS);
    if (due.length === 0) return;
    this.planReading = (async () => {
      for (const seat of due) {
        if (this.stopped || this.planReadsOff) return;
        this.planReadAt.set(seat.name, this.now());
        await this.readPlan(seat);
      }
    })().finally(() => {
      this.planReading = null;
    });
  }

  // One read of the Claude plan's usage on `seat`. The next round takes the windows that it gave, and reports them.
  // After a read that failed, the seat's last one stays, with its time, and service.log says why, once while the reason
  // stays the same. A Claude Code that sent "/usage" to a model gets no more reads until the helper's next start. No line
  // of service.log holds a text of the answer.
  async readPlan(seat) {
    const read = await readPlanUsage({ claude: this.claude, folder: this.folder, env: { ...this.env, PATH: this.path }, running: this.running, seat });
    if (this.stopped) return;
    const problem = read.problem ?? null;
    if (read.limits !== undefined) this.planRead.set(seat.name, { limits: read.limits, read_at: iso(this.now()) });
    else if (read.sentToModel) {
      this.planReadsOff = true;
      this.logLine(`this Claude Code (${this.claude}) sends "/usage" to a model: the helper does not read the Claude plan's usage again until its next start. Update Claude Code, then run stop and start (README, "Claude plan usage and tokens").`);
    } else if (problem !== (this.planProblem.get(seat.name) ?? null)) {
      const whose = seat.name === DEFAULT_SEAT ? "" : ` of the seat "${seat.name}"`;
      this.logLine(`the read of the Claude plan's usage${whose} failed: ${problem}. The helper reads it again every 10 minutes (README, "Claude plan usage and tokens").`);
    }
    this.planProblem.set(seat.name, problem);
  }

  // The report's `claude_usage.seats` (README, "Seats"): each seat of `seats`, `default` first, with its windows (those
  // of `default` are the report's own), from dispatcher.json until when it is at its plan limit and whether it needs a
  // sign-in, and the kinds in which it differs from `default` (`differs`, empty for `default`: differKinds of
  // seatDifferences). Never its account, its email, or a name, a path or a value of what differs.
  seatsUsage(state, seats) {
    const states = seatStates(this.dir, this.now());
    const differences = seatDifferences(this.dir, seats, this.env, this.folder, this.now());
    return seats.map(({ name }) => {
      const read = name === DEFAULT_SEAT ? { limits: state.plan_limits, read_at: state.plan_limits_read_at } : state.plan_limits_by_seat[name];
      const planLimitUntil = states.get(name)?.planLimitUntil ?? null;
      return {
        name,
        limits: read?.limits ?? [],
        limits_read_at: read?.read_at ?? null,
        plan_limit_until: planLimitUntil === null ? null : iso(planLimitUntil),
        needs_sign_in: (states.get(name)?.signInUntil ?? null) !== null,
        differs: differKinds(differences.get(name) ?? []),
      };
    });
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

  // Sends the report under the machine's name, with the Claude plan usage and the tokens while Doable's last answer took
  // them, and each seat's usage (of `seats`, the seats of config.json) when the machine has added seats and Doable's
  // last answer took them. On Doable's answer: drops the tells that it took, and keeps whether it takes blocked tells,
  // that usage and the seats. When `withCheckNow`, runs the script checks that the answer names in `check_now` (a
  // person's "Check again") at once and reports again. A report that fails is tried again at the next round, and
  // service.log says why, at most once in 10 minutes.
  async report(services, state, withCheckNow, seats) {
    this.lastReportAt = this.now();
    if (this.env.DOABLE_CODE_AGENT_NO_REPORT) return;
    const body = reportBody(services, state);
    if (state.takes_claude_usage) {
      body.claude_usage = { limits: state.plan_limits, limits_read_at: state.plan_limits_read_at, tokens: tokensByTime(this.dir, this.now()) };
      if (state.takes_claude_usage_seats && seats.length > 1) body.claude_usage.seats = this.seatsUsage(state, seats);
    }
    let answer;
    try {
      answer = await this.send(body, this.machine);
    } catch (error) {
      if (!(error instanceof ReportFailed)) throw error;
      this.reportPending = true;
      // Doable refused the report's form: an older Doable, or one rolled back, refuses a blocked tell, the Claude plan
      // usage and the seats so. The next report goes without them, until an answer says that Doable takes them again. A
      // refused report with seats drops only the seats first: a Doable from before them takes the rest.
      if (error.status === 422 && body.claude_usage?.seats !== undefined) state.takes_claude_usage_seats = false;
      else if (error.status === 422) Object.assign(state, { takes_blocked: false, takes_claude_usage: false, takes_claude_usage_seats: false });
      state.report_problem = { at: iso(this.now()), words: this.mask(error.message) };
      writeServiceState(this.dir, state);
      this.problemLine(`the service report to Doable failed: ${error.message}. The helper sends it again at its next round, in 30 seconds (README, "Services").`);
      return;
    }
    this.reportPending = false;
    const told = new Set(answer.told);
    state.tells = state.tells.filter((tell) => !told.has(tellKey(tell)));
    state.blocked_tells = state.blocked_tells.filter((tell) => !told.has(tellKey(tell)));
    state.takes_blocked = answer.takes_blocked;
    state.takes_claude_usage = answer.takes_claude_usage;
    state.takes_claude_usage_seats = answer.takes_claude_usage_seats;
    state.reported_at = iso(this.now());
    state.report_problem = null;
    writeServiceState(this.dir, state);
    const checkNow = new Set(answer.check_now);
    if (!withCheckNow) return;
    const asked = services.filter((service) => service.kind === "script" && checkNow.has(service.id));
    if (await this.runChecks(asked, state)) {
      writeServiceState(this.dir, state);
      await this.report(services, state, false, seats);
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
    if (!response.ok) throw new ReportFailed(`Doable answered ${response.status}${detailOf(text)}`, response.status);
    const answer = reportAnswer(text);
    if (answer === null) throw new ReportFailed(`Doable's answer (${response.status}) is not the answer of a report`);
    return answer;
  }

  // One masked line in service.log, at most once in 10 minutes. Returns whether it wrote the line.
  problemLine(words) {
    const now = this.now();
    if (this.lastProblemLineAt !== null && now - this.lastProblemLineAt < PROBLEM_LINE_EVERY_MS) return false;
    this.lastProblemLineAt = now;
    this.logLine(words);
    return true;
  }

  // One masked line in service.log.
  logLine(words) {
    appendFileSync(join(this.dir, SERVICE_LOG), `${logTime(this.now())} ${this.mask(words)}\n`);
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
