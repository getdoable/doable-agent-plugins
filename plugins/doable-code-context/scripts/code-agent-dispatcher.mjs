// The dispatcher of an Always on code agent (plugin 0.8.0 and later): one process per computer, which the start script
// runs (`code-agent-service.mjs dispatch --dir DIR [--plugin P --scope S]`) and starts again when it ends. It waits for
// Doable's requests under the machine's one name, starts one `claude -p` session for each request, holds the request's
// lease from code while that session's process runs, and starts a new session from the request's notes file when a
// session ends with no result. So a request does not depend on a session that waits, and a computer that sleeps loses
// no request: when it wakes, the dispatcher holds each request at once, which takes it back at Doable.
//
// It calls three plain routes of Doable MCP, on the origin of the address in the plugin's .mcp.json (the development
// folder's for a setup with DOABLE_CODE_AGENT_PLUGIN_DIR): POST /context-agent/wait (one wait for a request, up to 50
// seconds), POST /context-agent/requests/<id>/hold (the session's process still runs: a fresh lease, no other change) and
// POST /context-agent/requests/<id>/failed (it ends a request whose sessions ended with no result). A hold answers the
// request's state: its id, its status, the machine that holds it and whether a person cancelled it. The request's text
// never reaches the dispatcher: each session reads it with update_context_agent_request.
//
// The seats (code-agent-seats.mjs, README "Seats"): each session runs on one Claude login of the plan, spread over the
// seats with room (chooseSeat): a seat that the helper's last read of its usage (service-state.json) shows used up
// comes after the others; then the seat with the fewest sessions that run now, then the one with the most room left by
// that read, then the one with the longest time since a session last started on it (so the seats take turns), then the
// first in the order `default`, then the added seats of config.json. A session that ends at its seat's plan limit marks
// that seat until its reset and does not count as one of its request's starts; the request gets another seat with room.
// While no seat has room and one is at its plan limit, no session starts and no request is taken, and the waits and the
// holds of the requests that wait for a seat tell Doable until when (when Doable says that it takes it; while that is
// not known, one wait carries the time and its answer says). When a seat has room again before that time, one wait with
// no time tells Doable.
//
// The files in the machine's folder:
// - dispatcher.json: what the dispatcher does now, for `status`, setup, start and the page, and for the next dispatcher
//   (it takes over the sessions that still run). Format 1, written by a rename, readable only by its owner. It never
//   holds a request's text or the key. For each seat, it also keeps the digest of the init line of the seat's last
//   session (initDigest), which `status`, the page and the helper compare with `default`'s.
// - requests/<id>/notes.md: written by the sessions of the request; the next session of the request reads it. The
//   dispatcher makes the folder and deletes it when the request leaves dispatcher.json.
// - service-work.json: Doable's service work, as it came, for the service session.
// - capabilities.txt: the capability summary that a session writes; the dispatcher sends it to Doable.
// - usage.jsonl: the tokens of each session that ended, one line for each (code-agent-usage.mjs); the helper reports
//   their sums to Doable.
// - The slot folders, as plugin 0.7.0's session folders: the machine's folder for slot 1, sessions/K/ for slot K. Each
//   holds session.jsonl (the output of its sessions, with one marker line before each start) and service.log (the lines
//   of its sessions).
//
// `runDispatcher` takes its boundaries as parameters, so that the tests need no network and no real time: `doable` (the
// three routes), `startSession` (how a session's process runs) and `clock` (the time, and the wait between two ticks).

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { logTime, reportTarget } from "./code-agent-service-checks.mjs";
import { maskSecrets } from "./code-agent-page.mjs";
import {
  CODE_AGENT_EFFORTS,
  LOG_MAX_BYTES,
  MACHINE_OWN_EFFORT,
  MAX_SESSIONS,
  NEW_START_SCRIPT,
  NO_EFFORT_OPTION,
  PLUGIN_SERVER,
  PLUGIN_TOOLS,
  PS_FULL_WIDTH,
  SESSION_DISALLOWED_TOOLS,
  UPDATE_ASKED,
  compareVersions,
  machineConfig,
  outputAfter,
  ownVersion,
  pluginServerState,
  selfUpdate,
  selfUpdateOf,
  sessionDir,
  sessionEffort,
  sessionsOf,
  writeConfig,
} from "./code-agent-service.mjs";
import { DEFAULT_SEAT, DIFFER_WORDS, addedSeatsOf, chooseSeat, initDifferences, initDigest, mergedDifferences, seatEnv, seatUse, windowWords } from "./code-agent-seats.mjs";
import { USAGE_FILE, sessionEndOf, sessionTokens, usageWith } from "./code-agent-usage.mjs";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The times of the dispatcher, in milliseconds.
// It looks at its sessions, its requests and its wait every 5 seconds.
const TICK_MS = 5 * 1000;
// One wait at Doable lasts up to 50 seconds; the first one after a start returns at once.
const WAIT_SECONDS = 50;
// A request with a running session, or one that waits for a slot, is held every 4 minutes: its lease is 10 minutes.
const HOLD_EVERY_MS = 240 * 1000;
// A request whose session asked a question is held every 30 seconds, so that its answer starts a session soon.
const ANSWER_HOLD_EVERY_MS = 30 * 1000;
// The sessions that one request gets; after the last one ends with no result, the dispatcher ends the request as failed.
const MAX_STARTS = 3;
// A session that ran less than this and left its request working is a failed start (it could not work).
const FAILED_START_MS = 60 * 1000;
// After a failed start, no wait and no session start for 5 minutes; 30 minutes after a request failed on three.
const FAILED_START_PAUSE_MS = 300 * 1000;
const THREE_FAILED_STARTS_PAUSE_MS = 1800 * 1000;
// A session whose output did not grow for 60 minutes (time awake) is stopped.
const NO_OUTPUT_MS = 60 * 60 * 1000;
// A session whose request is not this machine's any more gets 10 minutes to end by itself, then SIGTERM, then SIGKILL.
const STOPPING_MS = 600 * 1000;
const KILL_AFTER_MS = 30 * 1000;
// The session that writes the capability summary gets 10 minutes.
const SUMMARY_LIMIT_MS = 600 * 1000;
// After a failed call to Doable, the next try comes after 5, 10, 20, 40, then 60 seconds each.
const RETRY_MS = [5, 10, 20, 40, 60].map((seconds) => seconds * 1000);
// A state that a person must change (a refused key, an update that did not happen, a session whose init line shows that
// it cannot get the plugin's update_context_agent_request: readInit), and an ask that this release cannot follow: the next
// try comes after 30 minutes.
const PERSON_WAIT_MS = 1800 * 1000;
// A tick that comes more than 30 seconds late means that the computer slept: no new wait opens for 45 seconds, so that a
// short dark wake takes no new request.
const LATE_TICK_MS = 30 * 1000;
const AWAKE_BEFORE_WAIT_MS = 45 * 1000;
// The time limits of the calls to Doable MCP: the wait lasts up to 50 seconds at Doable.
const WAIT_LIMIT_MS = 75 * 1000;
const CALL_LIMIT_MS = 30 * 1000;
// The length of a capability summary that Doable takes.
const CAPABILITIES_CHARS = 600;
// How much of a session's output the dispatcher reads for its init line.
const INIT_READ_BYTES = 1024 * 1024;
// How much of the end of an ended session's output the dispatcher reads for its newest result event.
const TOKENS_READ_BYTES = 4 * 1024 * 1024;
// A seat whose session ended at its plan limit gets no session until the reset and one minute more (Claude Code rounds
// the reset to the minute), or for one hour when the end gave no reset in the future.
const RESET_MARGIN_MS = 60 * 1000;
const UNKNOWN_RESET_MS = 3600 * 1000;
// A reset more than 8 days ahead (longer than the longest window, a week) is not one in epoch seconds: no reset.
const MAX_RESET_AHEAD_MS = 8 * 24 * 3600 * 1000;
// A seat whose sign-in does not work gets no session for 30 minutes (only on a machine with added seats).
const SIGN_IN_HOLD_MS = 1800 * 1000;
// While every seat is at its plan limit and Doable takes the plan-limit time, a wait opens at most every 30 seconds.
const PLAN_LIMIT_WAIT_EVERY_MS = 30 * 1000;
// After a 422 to a call that carried the plan-limit time, the next wait that carries it goes 30 minutes later.
const PLAN_LIMIT_TRY_AGAIN_MS = 1800 * 1000;
// A sign-in failure's text in service.log: at most this many characters.
const END_TEXT_CHARS = 200;

// A request id as Doable gives it: it names a folder of the machine.
const REQUEST_ID = /^CA-[0-9A-HJKMNP-TV-Z]{6}$/;
// The tool that a session needs from the plugin's Doable MCP server: it reads the request and reports on it.
const PLUGIN_UPDATE_TOOL = `${PLUGIN_TOOLS}update_context_agent_request`;
const FORMAT = 1;
const DISPATCHER_FILE = "dispatcher.json";
// The helper's file (code-agent-service-checks.mjs): its last read of each seat's plan usage.
const SERVICE_STATE_FILE = "service-state.json";
const CAPABILITIES_FILE = "capabilities.txt";
const SERVICE_WORK_FILE = "service-work.json";
const REQUESTS_DIR = "requests";
// The levels of `claude --effort`: the efforts that Doable asks for, less the machine's own setting.
const EFFORT_LEVELS = CODE_AGENT_EFFORTS.filter((effort) => effort !== MACHINE_OWN_EFFORT);

// What the session prompt says of why the session starts now.
const WHY_WORDS = {
  new: () => "The dispatcher took it now. No session worked on it before.",
  answered: () => "An earlier session of this machine asked the asker a question and ended. The answer is there now.",
  again: (start) =>
    `An earlier session of this machine worked on it and ended with no result. Read the notes file and the request: the request can hold the answer to a question that the earlier session asked. This is start ${start} of ${MAX_STARTS}; after start ${MAX_STARTS} the dispatcher ends the request as failed.`,
};

// The second part of each session prompt: the owner's standing message (prompt.md) follows it.
const STANDING_MESSAGE =
  "The message below is the standing message of this machine's owner for its context agent sessions. Its rules are your rules. Where it tells a session to wait for requests, to serve until it is stopped, or to send a capability summary, the dispatcher does that part.";

// The summary of the `failed` call for a request whose sessions all ended with no result.
function failedSummary(machine, starts) {
  return `The context agent on ${machine} started a session for this request ${starts} times. Each session ended with no result, so the context agent's service on ${machine} ended the request. Some of the work can be done, also in the app's data. The sessions' output is on ${machine}, in the context agent's folder.`;
}

function fail(message) {
  throw new Error(message);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

// Writes `text` to `file` by a rename, readable only by its owner: a reader never finds it half written.
function writeAtomic(file, text) {
  const next = `${file}.${process.pid}.next`;
  writeFileSync(next, text, { mode: 0o600 });
  renameSync(next, file);
}

function sizeOf(file) {
  return existsSync(file) ? statSync(file).size : 0;
}

// The command line of the process `pid` (ps), or null when no process has it.
function commandOf(pid) {
  try {
    return execFileSync("ps", [PS_FULL_WIDTH, "-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // ps exits with 1 when no process has the pid.
    if (error.status === 1) return null;
    throw error;
  }
}

// Whether the process `pid` runs the session `sessionId`: a pid can be reused, and a session that ended and whose parent
// has not read its end (a zombie) shows no command line.
function runsSession(pid, sessionId) {
  return commandOf(pid)?.includes(`--session-id ${sessionId}`) ?? false;
}

// The process that runs the session `sessionId`, or null: a dispatcher that ended between a session's start and the
// write of its pid left only the session's id.
function findSession(sessionId) {
  const table = execFileSync("ps", ["-A", PS_FULL_WIDTH, "-o", "pid=", "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  for (const line of table.split("\n")) {
    const row = /^\s*(\d+)\s(.*)$/.exec(line);
    if (row !== null && row[2].includes(`--session-id ${sessionId}`)) return Number(row[1]);
  }
  return null;
}

// The code word of Doable's error (its `detail` is "<code word>: <reason>", or the code word alone), or null.
function codeWordOf(json) {
  const detail = json?.detail;
  if (typeof detail !== "string") return null;
  return /^([A-Za-z0-9_]+)(?::|$)/.exec(detail)?.[1] ?? null;
}

// Whether a 422 refuses the plan-limit time: Doable MCP's own refusal of the header (its code word plan_limit_invalid),
// or a Doable from before the time, which refuses the field plan_limit_until that Doable MCP sends it. A 422 for another
// reason, such as the refusal of a capability summary that went in the same wait, is not one.
function planLimitRefused(json) {
  return codeWordOf(json) === "plan_limit_invalid" || (typeof json?.detail === "string" && json.detail.includes("plan_limit_until"));
}

function detailOf(json) {
  const detail = json?.detail;
  if (typeof detail !== "string") return "no reason";
  return detail.length > 300 ? `${detail.slice(0, 300)}…` : detail;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    // Not JSON: for example a proxy's page, or the plain 404 of a Doable MCP that has no such route.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The real boundaries
// ---------------------------------------------------------------------------------------------------------------------

// The real clock: the time, the time awake, and the wait between two ticks. The time awake is a monotonic clock. It
// stops while Linux sleeps. On macOS it goes on during a sleep (Node's libuv reads mach_continuous_time), so there the
// time asleep stays 0 and only a late tick shows a sleep.
export const realClock = {
  now: () => Date.now(),
  awake: () => performance.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

// The real calls to Doable MCP for the machine of `dir`, with the organization API key of `env` (the start script reads
// it from the env file). Each call returns { status, json, why }: the HTTP status and the answer's JSON (null when it is
// not JSON), or status null and why when Doable MCP gave no answer. The effort header is sent only with an effort (a
// Claude Code with no --effort sends none), the sessions header only by a wait, and the plan-limit header (the time
// until which every seat of the machine is at its plan limit, ISO 8601 in UTC) only by a wait or a hold that gets one.
export function doableClient({ dir, env }) {
  const config = machineConfig(dir);
  const target = reportTarget(config.pluginDir || PLUGIN_ROOT);
  const origin = new URL(target.url).origin;
  const key = env.DOABLE_API_KEY;
  if (!key) fail("DOABLE_API_KEY is not set in the dispatcher's environment: the start script reads it from the machine's env file.");
  async function post(path, body, limitMs, effort, sessions = null, planLimitUntil = null) {
    const headers = { Authorization: `Bearer ${key}`, "X-Doable-Machine": config.machine, "X-Doable-Plugin-Version": target.version };
    if (effort) headers["X-Doable-Context-Agent-Effort"] = effort;
    if (sessions !== null) headers["X-Doable-Context-Agent-Sessions"] = String(sessions);
    if (planLimitUntil !== null) headers["X-Doable-Context-Agent-Plan-Limit-Until"] = planLimitUntil;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response;
    let text;
    try {
      response = await fetch(`${origin}${path}`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(limitMs),
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      text = await response.text();
    } catch (error) {
      // fetch fails with a TypeError on a network error or a redirect, and with a TimeoutError at its limit: Doable MCP
      // gave no answer, a failed call that the dispatcher tries again.
      if (!(error instanceof TypeError) && error?.name !== "TimeoutError") throw error;
      const why = error.name === "TimeoutError" ? `no answer in ${limitMs / 1000} s` : (error.cause?.code ?? error.cause?.message ?? error.message);
      return { status: null, json: null, why: String(why) };
    }
    return { status: response.status, json: parseJson(text), why: null };
  }
  return {
    wait: ({ waitSeconds, capabilities, effort, sessions, planLimitUntil = null }) =>
      post("/context-agent/wait", capabilities ? { wait_seconds: waitSeconds, capabilities } : { wait_seconds: waitSeconds }, WAIT_LIMIT_MS, effort, sessions, planLimitUntil),
    hold: (requestId, { effort, planLimitUntil = null }) => post(`/context-agent/requests/${requestId}/hold`, undefined, CALL_LIMIT_MS, effort, null, planLimitUntil),
    failed: (requestId, summary, { effort }) => post(`/context-agent/requests/${requestId}/failed`, { summary }, CALL_LIMIT_MS, effort),
  };
}

// Starts one session's process: `command` with `args` in `cwd` and `env`. Its standard input is `promptFile`, which this
// writes with `prompt` first, and its standard output and standard error are the open file of `logFile`, not a pipe
// through the dispatcher: so the session goes on, and keeps its output, when the dispatcher ends, and the next
// dispatcher takes it over. The process is not detached: `stop` ends the start script's process group, the session too.
// Returns { pid, ended, kill }: `ended` resolves with { code, signal } when the process ends, or with the error code when
// it could not start (pid null).
export function startSession({ command, args, env, cwd, prompt, promptFile, logFile }) {
  writeAtomic(promptFile, prompt);
  const input = openSync(promptFile, "r");
  const output = openSync(logFile, "a", 0o600);
  let child;
  try {
    child = spawn(command, args, { cwd, env, stdio: [input, output, output] });
  } finally {
    // The child has its own copies of both.
    closeSync(input);
    closeSync(output);
  }
  // The dispatcher's ticks keep its process alive; a session alone must not, so that the dispatcher can end.
  child.unref();
  const ended = new Promise((done) => {
    child.once("exit", (code, signal) => done({ code, signal, error: null }));
    child.once("error", (error) => done({ code: null, signal: null, error: error.code ?? error.message }));
  });
  return { pid: child.pid ?? null, ended, kill: (signal) => child.kill(signal) };
}

// ---------------------------------------------------------------------------------------------------------------------
// The dispatcher
// ---------------------------------------------------------------------------------------------------------------------

// Runs the dispatcher of the machine whose folder is `dir` until it ends, and returns its exit code: NEW_START_SCRIPT
// when a self-update wrote a new start script (the start script then runs it), else 0 after `stopSignal` (the dispatch
// command aborts it on SIGTERM). `env` is the start script's environment (with the machine's env file); `update` names
// the installed plugin to update ({ plugin, scope }), or is null with self-update off.
export async function runDispatcher({ dir, env, doable, startSession: start, clock, update = null, stopSignal = null }) {
  return new Dispatcher({ dir, env, doable, start, clock, update, stopSignal }).run();
}

class Dispatcher {
  constructor({ dir, env, doable, start, clock, update, stopSignal }) {
    this.dir = dir;
    this.env = env;
    this.doable = doable;
    this.start = start;
    this.clock = clock;
    this.update = update;
    this.stopSignal = stopSignal;
    this.config = machineConfig(dir);
    this.machine = this.config.machine;
    this.slots = sessionsOf(this.config);
    // Doable's last number of sessions that this release does not know, as service.log has it.
    this.unknownSessions = null;
    this.version = ownVersion();
    // The requests of dispatcher.json, by id, in the order that the dispatcher took them, and the session of other work.
    this.entries = new Map();
    this.other = null;
    this.tickNo = 0;
    this.startedAt = null;
    this.state = null;
    this.stateSince = null;
    this.stateDetail = null;
    this.lastWait = null;
    // The open wait, and its answer once it came (the next tick takes it).
    this.waitOpen = false;
    this.waitAnswer = null;
    this.waitError = null;
    this.firstWait = true;
    this.nextWaitAt = 0;
    // The failed calls in a row, the time before which no call goes out, and what the last one answered.
    this.failures = 0;
    this.callsBlockedUntil = 0;
    this.failDetail = null;
    // A state that a person must change: { until, detail, blocksCalls }.
    this.person = null;
    // The version of Doable's ask for a newer plugin while the dispatcher drains for it.
    this.draining = null;
    this.failedStartUntil = 0;
    this.sleepPauseUntil = 0;
    // The capability summary: whether its session must start, whether the next wait sends it, and whether Doable
    // refused it.
    this.summaryPending = false;
    this.sendCapabilities = false;
    // The effort of config.json, and what session-effort made of it (a level, the machine's own setting, or a Claude
    // Code with no --effort).
    this.effortCache = null;
    // Each seat's state, by its name: { planLimitUntil, planLimitType, signInUntil } (times in ms, or null), `init`,
    // the digest of the init line of its last session with its time ({ at, digest }, or null), and `lastStartAt`, the
    // time of the last session start on it since this dispatcher's start (ms, or null; kept in memory only, for the
    // seat choice's turns). Only the seats of config.json keep one.
    this.seatStates = new Map();
    // What differs between the init line of each added seat's last session and `default`'s, by the seat's name, as
    // service.log said it last (the words, "" when nothing differs).
    this.initDiffers = new Map();
    // Whether service.log said that service-state.json is not valid JSON, since its last read that worked.
    this.useProblem = false;
    // The words of the seats of config.json that the dispatcher leaves out, as service.log has them.
    this.seatProblems = "";
    // Whether Doable takes the plan-limit time: true or false as its last wait answer said, or null while that is not
    // known (no answer yet, or a 422 to a call that carried the time since). While it is not known, a wait at a plan
    // limit carries the time to find out: at once, and 30 minutes after a 422 (`planLimitTryAt`, 0 when no 422 came).
    this.takesPlanLimit = null;
    this.planLimitTryAt = 0;
    // The plan-limit time (ms) that Doable holds for the machine: the time that the last wait or hold that carried one
    // gave it, with a 200. A wait with no time clears it at Doable, and a hold does not (DESIGN 1.5): so while it is
    // ahead and a seat has room, one wait goes, also with no free slot.
    this.planLimitAtDoable = null;
    this.exitCode = null;
    this.written = null;
  }

  now() {
    return this.clock.now();
  }

  async run() {
    this.startUp();
    for (;;) {
      // A sleep shows two ways: the wait between two ticks ends late (also when the process was stopped), or the time
      // grew more than the time awake (also when the computer slept while the tick waited for a call to Doable; on
      // Linux only, see realClock).
      const asleepBefore = this.timeAsleep();
      await this.tick();
      if (this.exitCode !== null) break;
      const asleepAt = this.now();
      if (await this.sleepOrStop()) {
        this.line("the dispatcher ends (SIGTERM); the sessions that run are not stopped by it.");
        this.exitCode = 0;
        break;
      }
      const late = Math.max(this.now() - asleepAt - TICK_MS, this.timeAsleep() - asleepBefore);
      if (late > LATE_TICK_MS) this.woke(late);
    }
    this.writeFile();
    return this.exitCode;
  }

  // The time minus the time awake: it grows only while the computer sleeps.
  timeAsleep() {
    return this.now() - this.clock.awake();
  }

  // Waits one tick, or until the stop signal; returns whether the signal came.
  async sleepOrStop() {
    if (this.stopSignal === null) {
      await this.clock.sleep(TICK_MS);
      return false;
    }
    if (this.stopSignal.aborted) return true;
    let onAbort;
    const aborted = new Promise((done) => {
      onAbort = () => done(true);
      this.stopSignal.addEventListener("abort", onAbort, { once: true });
    });
    const stopped = await Promise.race([this.clock.sleep(TICK_MS).then(() => false), aborted]);
    this.stopSignal.removeEventListener("abort", onAbort);
    return stopped;
  }

  // ---- Lines of service.log ----

  // One line of the dispatcher in the machine's service.log, masked.
  line(words) {
    appendFileSync(join(this.dir, "service.log"), `${logTime(this.now())} ${maskSecrets(words)}\n`, { mode: 0o600 });
  }

  // One line of a session in its slot's service.log, as the 0.7.0 start script wrote it.
  slotLine(slot, words) {
    appendFileSync(join(this.slotDir(slot), "service.log"), `${logTime(this.now())} ${words}\n`, { mode: 0o600 });
  }

  slotDir(slot) {
    const folder = sessionDir(this.dir, slot);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return folder;
  }

  // ---- The start (take over the sessions that still run) ----

  startUp() {
    this.startedAt = this.now();
    this.line(`the dispatcher starts (plugin ${this.version}, process ${process.pid}, ${this.slots} slot${this.slots === 1 ? "" : "s"}).`);
    const saved = this.readFile();
    // The seats' states first: an end found below can only make a seat's mark later.
    this.restoreSeats(saved?.seats ?? []);
    // What differs from `default` in the restored init lines was said already: service.log says only a change.
    this.initDiffersChanged({ quiet: true });
    // A dispatcher.json of plugin 0.8.6, or none, does not say whether Doable takes the plan-limit time: not known.
    const takes = saved?.takes_plan_limit;
    this.takesPlanLimit = typeof takes === "boolean" ? takes : null;
    // Doable can still hold a plan-limit time that the dispatcher before this one sent: the latest of the seats'.
    const limits = [...this.seatStates.values()].map((state) => state.planLimitUntil ?? 0).filter((until) => until > this.now());
    if (this.takesPlanLimit === true && limits.length > 0) this.planLimitAtDoable = Math.max(...limits);
    for (const record of saved?.requests ?? []) {
      if (!REQUEST_ID.test(record.request_id)) fail(`${join(this.dir, DISPATCHER_FILE)} holds a request id that is not Doable's: ${JSON.stringify(String(record.request_id).slice(0, 40))}.`);
      const withSession = ["starting", "running", "stopping"].includes(record.state);
      const entry = {
        request_id: record.request_id,
        state: record.state,
        session: record.session,
        session_id: record.session_id,
        // An entry of plugin 0.8.6 has no seat: its session ran on the machine's own login.
        seat: record.seat ?? (withSession ? DEFAULT_SEAT : null),
        pid: record.pid,
        starts: record.starts,
        why: record.why,
        claimed_at: record.claimed_at,
        session_started_at: record.session_started_at,
        last_hold_at: record.last_hold_at,
        ...this.freshEntryState(),
      };
      this.entries.set(entry.request_id, entry);
      if (withSession && entry.session_id) {
        const pid = entry.pid !== null && runsSession(entry.pid, entry.session_id) ? entry.pid : findSession(entry.session_id);
        if (pid !== null) {
          this.adopt(entry, pid);
          if (entry.state === "starting") {
            entry.state = "running";
            entry.starts += 1;
            entry.session_started_at = iso(this.now());
          }
          if (entry.state === "stopping") entry.stoppingSince = this.now();
        } else {
          // Its session ended while no dispatcher ran (or never started): handled as an end, with no exit code.
          const { uncounted } = this.endOnSeat(entry.seat, this.sessionOver(entry));
          if (entry.state === "stopping") this.removeEntry(entry);
          else {
            if (entry.state === "running") this.slotLine(entry.session, "the serving session ended, exit code not known");
            this.sessionEnded(entry, { failedStart: false, uncounted });
          }
        }
      } else if (withSession) {
        this.sessionEnded(entry, { failedStart: false });
      } else if (entry.state === "waits_for_slot" && entry.starts >= MAX_STARTS) {
        // Its last session ended, and the dispatcher before this one ended before Doable took the failed call (for
        // example while calls to Doable failed): the next hold that says working ends it as failed, with no new start.
        entry.ended = { failedStart: false };
      }
    }
    const other = saved?.other_work ?? null;
    if (other !== null && other.session_id) {
      const pid = other.pid !== null && runsSession(other.pid, other.session_id) ? other.pid : findSession(other.session_id);
      const seat = other.seat ?? DEFAULT_SEAT;
      if (pid !== null) {
        this.other = { work: other.work, session: other.session, session_id: other.session_id, pid, seat, ...this.freshSessionState(), handle: { pid, adopted: true, sessionId: other.session_id } };
      } else {
        const { held } = this.endOnSeat(seat, this.sessionOver({ ...other, seat, ...this.freshSessionState() }));
        // A summary session that its seat's limit or sign-in ended starts again below, once `default` has room.
        if (other.work === "capability_summary" && !held) this.summaryEnded();
      }
    }
    this.removeLeftNotes();
    this.summaryPending = !existsSync(join(this.dir, CAPABILITIES_FILE)) && this.other?.work !== "capability_summary";
    this.sendCapabilities = this.capabilitiesText() !== null;
    // Each request is held in the first tick: a qa-backend that started again gave it a fresh lease, and a request
    // whose session ended needs Doable's state.
    for (const entry of this.entries.values()) entry.nextHoldAt = this.now();
    this.effortNow();
    this.writeFile();
  }

  readFile() {
    const file = join(this.dir, DISPATCHER_FILE);
    if (!existsSync(file)) return null;
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved?.format !== FORMAT) fail(`${file} is not of format ${FORMAT}: remove it while the context agent is stopped.`);
    return saved;
  }

  // The parts of an entry that only this process knows.
  freshEntryState() {
    return {
      handle: null,
      nextHoldAt: 0,
      stoppingSince: null,
      ended: null,
      failing: false,
      failedStarts: 0,
      workingTick: -1,
      ...this.freshSessionState(),
    };
  }

  freshSessionState() {
    return { startedMs: this.now(), limitFrom: this.now(), lastOutputSize: -1, lastOutputAt: this.now(), outputFrom: 0, initSeen: false, termAt: null, killAt: null };
  }

  // Takes over the session that runs as the process `pid` (rule of the dispatcher's start): its exit code is not known.
  adopt(entry, pid) {
    entry.pid = pid;
    entry.handle = { pid, adopted: true, sessionId: entry.session_id };
    entry.lastOutputSize = sizeOf(join(this.slotDir(entry.session), "session.jsonl"));
    entry.lastOutputAt = this.now();
    entry.initSeen = true;
    entry.startedMs = entry.session_started_at ? Date.parse(entry.session_started_at) : this.now();
  }

  // Deletes the notes folder of each request that is not in dispatcher.json any more.
  removeLeftNotes() {
    const folder = join(this.dir, REQUESTS_DIR);
    if (!existsSync(folder)) return;
    for (const name of readdirSync(folder)) {
      if (!this.entries.has(name)) rmSync(join(folder, name), { recursive: true, force: true });
    }
  }

  // ---- One tick ----

  async tick() {
    this.tickNo += 1;
    if (this.waitError !== null) throw this.waitError;
    if (this.waitAnswer !== null) {
      const answer = this.waitAnswer;
      this.waitAnswer = null;
      this.waitOpen = false;
      await this.waitAnswered(answer);
    }
    if (this.person !== null && this.now() >= this.person.until) this.person = null;
    this.endedSessions();
    this.lookAtSessions();
    await this.holdsDue();
    await this.failsDue();
    if (this.draining !== null && this.exitCode === null) this.drainStep();
    if (this.exitCode === null) {
      await this.startWaiting();
      this.startSummary();
      if (this.mayOpenWait()) this.openWait();
    }
    this.computeState();
    this.writeFile();
  }

  // The sessions whose process ended since the last tick.
  endedSessions() {
    for (const entry of [...this.entries.values()]) {
      const handle = entry.handle;
      if (handle === null || !this.processEnded(handle)) continue;
      this.slotLine(entry.session, this.endWords(handle));
      const { uncounted } = this.endOnSeat(entry.seat, this.sessionOver(entry));
      if (entry.state === "stopping") {
        this.removeEntry(entry);
        continue;
      }
      this.sessionEnded(entry, { failedStart: this.now() - entry.startedMs < FAILED_START_MS, uncounted });
    }
    if (this.other !== null && this.processEnded(this.other.handle)) {
      this.slotLine(this.other.session, this.endWords(this.other.handle));
      const { held } = this.endOnSeat(this.other.seat, this.sessionOver(this.other));
      const work = this.other.work;
      this.other = null;
      // A summary session that its seat's limit or sign-in ended starts again once `default` has room.
      if (work === "capability_summary" && held && this.capabilitiesText() === null) this.summaryPending = true;
      else if (work === "capability_summary") this.summaryEnded();
    }
  }

  // A session ended (a request's or other work's): the line of usage.jsonl with the tokens that its own output gives,
  // and how it ended (sessionEndOf). A session that gave no count, for example one that was stopped, adds no line. Only
  // the end of the output is read: its newest result event is there, and Node cannot hold an output of more than 512 MB
  // as one text.
  sessionOver({ session, session_id, outputFrom, seat }) {
    const log = join(this.slotDir(session), "session.jsonl");
    const output = outputAfter(log, Math.max(outputFrom, sizeOf(log) - TOKENS_READ_BYTES));
    const tokens = sessionTokens(output, session_id);
    if (tokens !== null) writeAtomic(join(this.dir, USAGE_FILE), usageWith(this.dir, session_id, tokens, this.now(), seat));
    return sessionEndOf(output, session_id);
  }

  processEnded(handle) {
    return handle.adopted ? !runsSession(handle.pid, handle.sessionId) : handle.done !== null;
  }

  endWords(handle) {
    if (handle.adopted || handle.done.error !== null) return "the serving session ended, exit code not known";
    // A session that a signal ended: its code as a shell gives it, 128 and the signal's number.
    const code = handle.done.code ?? 128 + constants.signals[handle.done.signal];
    return `the serving session ended with code ${code}`;
  }

  // A request's session ended (or never started): the request waits for a slot, and the next hold says what follows. An
  // end that does not count (`uncounted`: the seat's plan limit, or a sign-in that does not work while another seat can
  // take the request) gives back its start at once, in the same write of dispatcher.json. A session that the dispatcher
  // found still `starting` was not counted.
  sessionEnded(entry, { failedStart, uncounted = false }) {
    const counted = entry.state !== "starting";
    entry.handle = null;
    entry.pid = null;
    entry.session = null;
    entry.session_id = null;
    entry.seat = null;
    entry.state = "waits_for_slot";
    if (entry.starts >= 1) entry.why = "again";
    if (uncounted && counted) entry.starts = Math.max(0, entry.starts - 1);
    entry.ended = uncounted ? { uncounted: true } : { failedStart };
    entry.nextHoldAt = this.now();
  }

  // The checks of each running session: its init line, its output, and its time limits.
  lookAtSessions() {
    for (const entry of this.entries.values()) {
      if (entry.handle === null) continue;
      this.lookAtSession(entry, `the session of ${entry.request_id}`);
      if (entry.state === "stopping" && this.now() - entry.stoppingSince >= STOPPING_MS) this.stopProcess(entry, `${entry.request_id} is not this machine's any more, and its session did not end in 10 minutes: the dispatcher stops it.`);
    }
    if (this.other !== null) {
      this.lookAtSession(this.other, this.other.work === "capability_summary" ? "the capability summary session" : "the service work session");
      if (this.other.work === "capability_summary" && this.now() - this.other.limitFrom >= SUMMARY_LIMIT_MS) {
        this.stopProcess(this.other, "the capability summary session did not end in 10 minutes: the dispatcher stops it.");
      }
    }
  }

  lookAtSession(session, name) {
    const log = join(this.slotDir(session.session), "session.jsonl");
    if (!session.initSeen) this.readInit(session, log, name);
    const size = sizeOf(log);
    if (size !== session.lastOutputSize) {
      session.lastOutputSize = size;
      session.lastOutputAt = this.now();
    }
    if (this.now() - session.lastOutputAt >= NO_OUTPUT_MS) this.stopProcess(session, `${name} wrote no output for 60 minutes: the dispatcher stops it.`);
    if (session.killAt !== null && this.now() >= session.killAt) {
      session.killAt = null;
      this.signal(session.handle, "SIGKILL");
    }
  }

  // Reads the session's init line, once it is there, for the state of the plugin's Doable MCP server
  // (pluginServerState). A session without the plugin's own update_context_agent_request cannot serve a request. Only a
  // state that a person must change makes the dispatcher take no new request: the init line does not list the server
  // (another Doable MCP server of the person's settings took its place), or lists it with no such tool. A server that
  // still connects ("pending", as after a wake from a sleep) changes nothing: the session loads the tool a few seconds
  // later. A server that could not connect ("failed") gets one line: the session cannot call Doable, and its end goes
  // the way of each session's end (for a request: a new session, and a failed start when it ran less than a minute).
  readInit(session, log, name) {
    const output = outputAfter(log, session.outputFrom).slice(0, INIT_READ_BYTES);
    for (const line of output.split("\n")) {
      if (!line.startsWith("{")) continue;
      const event = parseJson(line);
      if (event?.type !== "system" || event.subtype !== "init") continue;
      session.initSeen = true;
      this.keepInit(session.seat, event);
      const state = pluginServerState(event);
      if (state === "failed") {
        this.line(`${name} in slot ${session.session} could not connect to the plugin's Doable MCP server at its start, so it cannot call Doable. The dispatcher handles its end as the end of any other session.`);
      } else if (state === "not_usable") {
        const status = Array.isArray(event.mcp_servers) ? event.mcp_servers.find((server) => server?.name === PLUGIN_SERVER)?.status : undefined;
        // Not listed: another server took the plugin server's place. Listed with no tool (for example needs-auth): the
        // key or the plugin's release is wrong.
        const why =
          status === undefined
            ? `its init line does not list that server. Remove a Doable MCP server of your Claude Code settings that has the plugin server's address (README, "With nobody at the terminal")`
            : `its init line lists that server as ${JSON.stringify(String(status).slice(0, 40))}. Check the key in the machine's env file and the plugin's release`;
        this.personWait(
          `the session in slot ${session.session} has no ${PLUGIN_UPDATE_TOOL}`,
          `the session in slot ${session.session} has no update_context_agent_request of the plugin's Doable MCP server, so it cannot serve a request: the dispatcher takes no new request. ${why}, then run stop and start. The next try is in 30 minutes.`,
        );
      }
      return;
    }
  }

  // SIGTERM to a session, and SIGKILL 30 seconds later when it still runs.
  stopProcess(session, words) {
    if (session.termAt !== null) return;
    this.line(words);
    session.termAt = this.now();
    session.killAt = this.now() + KILL_AFTER_MS;
    this.signal(session.handle, "SIGTERM");
  }

  signal(handle, signal) {
    if (!handle.adopted) {
      handle.kill(signal);
      return;
    }
    if (!runsSession(handle.pid, handle.sessionId)) return;
    try {
      process.kill(handle.pid, signal);
    } catch (error) {
      // The session ended after ps looked.
      if (error.code !== "ESRCH") throw error;
    }
  }

  // ---- Holds ----

  async holdsDue() {
    for (const entry of [...this.entries.values()]) {
      if (!this.entries.has(entry.request_id) || entry.state === "stopping" || entry.failing) continue;
      if (this.now() < entry.nextHoldAt) continue;
      await this.hold(entry);
    }
  }

  holdInterval(entry) {
    return entry.state === "waits_for_answer" ? ANSWER_HOLD_EVERY_MS : HOLD_EVERY_MS;
  }

  // One hold of the request, and what its answer means (one table for each state of the request): working and not
  // cancelled, go on; needs_answer, the request waits for its answer (while no session runs); cancelled or a 409, it is
  // not this machine's any more; a 404, Doable holds it no more. A failed call changes nothing: the hold comes again
  // when calls go out again.
  // A 404 is final at once. While a Doable server that just started loads its chats, it answers 503 for a request that no
  // loaded chat holds (a failed call here), so a 404 comes only once it has loaded them: a direct request is gone after
  // a restart, and a chat's request whose chat did not load comes back to the queue when its lease runs out, for this
  // machine's next wait. Holding it longer keeps its slot, and no wait opens meanwhile: Doable then sees no session of
  // the organization and refuses each new direct ask (409 no_session): 8 minutes of refused asks on 2026-12-16.
  // The hold of a request that waits for a slot carries the plan-limit time while no seat has room; a hold of a request
  // whose session runs never carries it.
  async hold(entry) {
    const planLimit = entry.state === "waits_for_slot" ? this.planLimitToSend({ forWait: false }) : null;
    const planLimitUntil = planLimit === null ? null : logTime(planLimit);
    const answer = await this.call(() => this.doable.hold(entry.request_id, { effort: this.headerEffort(), planLimitUntil }), { withPlanLimit: planLimitUntil !== null });
    if (answer.kind === "blocked" || answer.kind === "failed" || answer.kind === "refused") return;
    if (answer.kind === "ok" && planLimit !== null) this.planLimitAtDoable = planLimit;
    entry.last_hold_at = iso(this.now());
    if (answer.kind === "not_found") {
      await this.notHeld(entry, `Doable does not hold it any more (${detailOf(answer.json)})`);
      return;
    }
    if (answer.kind === "conflict") {
      await this.notHeld(entry, `Doable says: ${detailOf(answer.json)}`);
      return;
    }
    const request = answer.json;
    if (request.cancel_requested === true) {
      await this.notHeld(entry, "a person cancelled it in Doable");
      return;
    }
    if (request.status === "needs_answer") {
      if (entry.handle === null) {
        entry.state = "waits_for_answer";
        entry.ended = null;
      }
      entry.nextHoldAt = this.now() + this.holdInterval(entry);
      return;
    }
    if (request.status !== "working") {
      await this.notHeld(entry, `Doable says that it is ${String(request.status).slice(0, 40)}`);
      return;
    }
    entry.workingTick = this.tickNo;
    if (entry.state === "waits_for_answer") {
      entry.starts = 0;
      entry.why = "answered";
      entry.state = "waits_for_slot";
    }
    entry.nextHoldAt = this.now() + this.holdInterval(entry);
    if (entry.ended !== null) await this.endJudged(entry);
  }

  // A session of the request ended, and Doable says that the request is still working: the request gets a new session,
  // or after its last start it ends as failed. A session that ran less than a minute is a failed start: no wait and no
  // session start for 5 minutes (30 after a request failed on three). An end that does not count (sessionEnded) is
  // neither: the request waits for another seat with room.
  async endJudged(entry) {
    const { failedStart, uncounted = false } = entry.ended;
    entry.ended = null;
    if (uncounted) return;
    if (failedStart) entry.failedStarts += 1;
    if (entry.starts >= MAX_STARTS) {
      if (failedStart) this.pauseAfterFailedStart(entry.failedStarts >= MAX_STARTS ? THREE_FAILED_STARTS_PAUSE_MS : FAILED_START_PAUSE_MS);
      entry.failing = true;
      await this.sendFailed(entry);
    } else if (failedStart) this.pauseAfterFailedStart(FAILED_START_PAUSE_MS);
  }

  pauseAfterFailedStart(ms) {
    this.failedStartUntil = Math.max(this.failedStartUntil, this.now() + ms);
    this.line(`a session ended in less than a minute and left its request working: no session starts and no wait opens for ${ms / 60000} minutes.`);
  }

  // The request is not this machine's any more: its running session stops (it learns it at its next call to Doable, and
  // gets 10 minutes), else the request leaves dispatcher.json. A reason that ends with its own full stop (Doable's
  // sentence, for example "CA-7K2M9Q is claimed by another machine.") gets no second one.
  async notHeld(entry, reason) {
    const sentence = reason.endsWith(".") ? reason : `${reason}.`;
    this.line(`${entry.request_id}: ${sentence}${entry.handle !== null ? " Its session stops." : ""}`);
    if (entry.handle !== null) {
      entry.state = "stopping";
      entry.stoppingSince = this.now();
      return;
    }
    this.removeEntry(entry);
  }

  removeEntry(entry) {
    this.entries.delete(entry.request_id);
    rmSync(join(this.dir, REQUESTS_DIR, entry.request_id), { recursive: true, force: true });
  }

  async failsDue() {
    for (const entry of [...this.entries.values()]) {
      if (entry.failing && this.entries.has(entry.request_id)) await this.sendFailed(entry);
    }
  }

  // Ends the request as failed at Doable with the fixed summary; a failed call is tried again at a later tick.
  async sendFailed(entry) {
    const summary = failedSummary(this.machine, entry.starts);
    const answer = await this.call(() => this.doable.failed(entry.request_id, summary, { effort: this.headerEffort() }));
    if (answer.kind === "blocked" || answer.kind === "failed" || answer.kind === "refused") return;
    const how = answer.kind === "ok" ? "the dispatcher ended it as failed" : `Doable did not take the end (${detailOf(answer.json)})`;
    this.line(`${entry.request_id}: ${entry.starts} sessions ended with no result: ${how}.`);
    this.removeEntry(entry);
  }

  // ---- Calls to Doable ----

  // One call, and what its answer is: ok (200), conflict (409), not_found (a 404 with Doable's detail), refused (401,
  // 403, 422: a person must act), failed (no answer, or another status: tried again after 5, 10, 20, 40, then 60 s), or
  // blocked (no call went out). For the wait (`isWait`), only 200 is an answer, and a 422 to a wait that carried the
  // capability summary (`withCapabilities`) is Doable's refusal of that summary (capabilities_refused). A 422 to a call
  // that carried the plan-limit time (`withPlanLimit`) and refuses that time (planLimitRefused) is a Doable that does not
  // take it (an older one, or one rolled back): the holds go without it from now, one wait carries it again 30 minutes
  // later, and this call goes again 5 seconds later without it. It does not count as a failed call: Doable answered,
  // and the state stays the plan limit.
  async call(run, { isWait = false, withCapabilities = false, withPlanLimit = false } = {}) {
    if (this.now() < this.callsBlockedUntil || (this.person?.blocksCalls && this.now() < this.person.until)) return { kind: "blocked" };
    const result = await run();
    const { status, json } = result;
    if (status === 200 && json !== null && typeof json === "object") return this.answered({ kind: "ok", json });
    if (!isWait && status === 409) return this.answered({ kind: "conflict", json });
    if (!isWait && status === 404 && typeof json?.detail === "string") return this.answered({ kind: "not_found", json });
    if (withPlanLimit && status === 422 && planLimitRefused(json)) {
      if (this.planLimitTryAt === 0) {
        this.line(`Doable did not take the plan-limit time (422 ${codeWordOf(json) ?? "with no code word"}): the holds go without it, and one wait carries it again in 30 minutes.`);
      }
      this.takesPlanLimit = null;
      this.planLimitTryAt = this.now() + PLAN_LIMIT_TRY_AGAIN_MS;
      this.callsBlockedUntil = this.now() + RETRY_MS[0];
      return { kind: "failed", status, json };
    }
    if (isWait && withCapabilities && status === 422) return this.answered({ kind: "capabilities_refused", status, json });
    if ([401, 403, 422].includes(status)) {
      this.answered(null);
      const detail = `${status} ${codeWordOf(json) ?? "with no code word"}`;
      this.personWait(
        detail,
        `Doable refused a call of the dispatcher (${detail}: ${detailOf(json)}): a person must act. Check the key in the machine's env file and the plugin release. The next try is in 30 minutes.`,
        { blocksCalls: true },
      );
      return { kind: "refused", status, json };
    }
    return this.failedCall(result);
  }

  // A failed call: the next call goes after 5, 10, 20, 40, then each 60 seconds.
  failedCall({ status, json, why }) {
    this.failures += 1;
    this.callsBlockedUntil = this.now() + RETRY_MS[Math.min(this.failures, RETRY_MS.length) - 1];
    const detail = status === null ? `no answer (${why})` : `${status} ${codeWordOf(json) ?? (status === 200 ? "not an answer of Doable" : "with no code word")}`;
    if (this.failures === 1) this.line(`Doable calls fail (${detail}): the dispatcher tries again after 5, 10, 20, 40, then each 60 seconds; the sessions go on.`);
    this.failDetail = detail;
    return { kind: "failed", status, json };
  }

  // Doable answered: calls that failed work again.
  answered(answer) {
    if (this.failures > 0) this.line("Doable calls work again.");
    this.failures = 0;
    this.callsBlockedUntil = 0;
    this.failDetail = null;
    return answer;
  }

  // A state that a person must change: no wait and no session start for 30 minutes, then a new try. With `blocksCalls`
  // (Doable refused the key or the call), no call to Doable either.
  personWait(detail, words, { blocksCalls = false } = {}) {
    if (this.person?.detail === detail) return;
    this.line(words);
    this.person = { until: this.now() + PERSON_WAIT_MS, detail, blocksCalls };
  }

  // ---- The wait for requests ----

  // Whether a wait opens now. While a seat has room: with a free slot and no request that waits for one; and also with
  // none while Doable holds a plan-limit time for the machine that is still ahead (an added seat, or a sign-in hold that
  // ended, gave a seat room before it): that wait clears it. While no seat has room: at a plan limit, when Doable takes
  // the plan-limit time (its wait then claims no request and keeps the machine connected), and once while that is not
  // known (30 minutes after a 422); while every seat waits for a sign-in, none.
  mayOpenWait() {
    const now = this.now();
    const mayCall =
      !this.waitOpen &&
      this.person === null &&
      this.draining === null &&
      now >= this.callsBlockedUntil &&
      now >= this.failedStartUntil &&
      now >= this.sleepPauseUntil &&
      now >= this.nextWaitAt;
    if (!mayCall) return false;
    if (!this.seatHasRoom()) return this.planLimitToSend({ forWait: true }) !== null;
    if (this.clearsPlanLimit()) return true;
    return this.freeSlot() !== null && ![...this.entries.values()].some((entry) => entry.state === "waits_for_slot");
  }

  // Whether Doable holds a plan-limit time for the machine that is still ahead.
  clearsPlanLimit() {
    return this.planLimitAtDoable !== null && this.planLimitAtDoable > this.now();
  }

  // A wait that carries the plan-limit time, and a wait that clears Doable's plan-limit time, last 0 seconds: a Doable
  // that takes the time answers such a wait at once anyway, and an older Doable (or an older Doable MCP, which drops the
  // header) can give it a request, which then waits for a seat or a slot: a wait of 0 seconds gives only a request that
  // was there already.
  openWait() {
    const effort = this.effortNow();
    if (effort === null) return;
    const capabilities = this.sendCapabilities ? this.capabilitiesText() : null;
    const planLimit = this.planLimitToSend({ forWait: true });
    const planLimitUntil = planLimit === null ? null : logTime(planLimit);
    const carried = { capabilities, effort: this.headerEffort(), planLimit };
    const clears = planLimit === null && this.clearsPlanLimit();
    const waitSeconds = this.firstWait || planLimit !== null || clears ? 0 : WAIT_SECONDS;
    this.firstWait = false;
    this.waitOpen = true;
    if (planLimitUntil !== null) this.nextWaitAt = Math.max(this.nextWaitAt, this.now() + PLAN_LIMIT_WAIT_EVERY_MS);
    const wait = () => this.doable.wait({ waitSeconds, capabilities, effort: carried.effort, sessions: this.slots, planLimitUntil });
    this.call(wait, { isWait: true, withCapabilities: capabilities !== null, withPlanLimit: planLimitUntil !== null }).then(
      (answer) => {
        this.waitAnswer = { answer, carried };
      },
      (error) => {
        this.waitError = error;
      },
    );
  }

  // What a wait's answer asks for: another number of sessions at the same time, a request (rule: hold it when the
  // dispatcher has it, else take it; at a plan limit it waits for a seat), a newer plugin, a new effort, service work,
  // and the capability summary again; and whether Doable takes the plan-limit time (an answer that does not say so, as
  // an older Doable's, does not). A wait that carried the time, to a Doable that takes it, gave Doable that time; a wait
  // with no time cleared Doable's.
  async waitAnswered({ answer, carried }) {
    if (answer.kind === "blocked") return;
    const json = answer.json;
    this.lastWait = { at: iso(this.now()), status: answer.kind === "ok" ? 200 : (answer.status ?? null), code_word: answer.kind === "ok" ? null : codeWordOf(json) };
    if (answer.kind === "capabilities_refused") {
      // Doable refuses a summary that holds a key or code: the summary does not count, and the next wait goes without
      // it. The next start of the dispatcher writes a new one.
      this.sendCapabilities = false;
      rmSync(join(this.dir, CAPABILITIES_FILE), { force: true });
      this.line(`Doable refused the capability summary (422 ${codeWordOf(json) ?? "with no code word"}: ${detailOf(json)}): the dispatcher waits for requests without it, and its next start writes a new one.`);
      return;
    }
    if (answer.kind !== "ok") return;
    this.takesPlanLimit = json.takes_plan_limit === true;
    this.planLimitTryAt = 0;
    if (carried.planLimit === null) this.planLimitAtDoable = null;
    else if (this.takesPlanLimit) this.planLimitAtDoable = carried.planLimit;
    if (carried.capabilities !== null) this.sendCapabilities = false;
    if (json.capabilities_missing === true) this.sendCapabilities = this.capabilitiesText() !== null;
    if (json.sessions !== null && json.sessions !== undefined) this.sessionsAsked(json.sessions);
    if (json.request !== null && json.request !== undefined) this.takeRequest(json.request);
    if (json.update !== null && json.update !== undefined) this.updateAsked(json.update.version);
    else if (json.restart !== null && json.restart !== undefined) this.restartAsked(json.restart.effort, carried.effort);
    if (json.service_work !== null && json.service_work !== undefined) this.serviceWork(json.service_work);
  }

  takeRequest(request) {
    const id = request.id;
    if (typeof id !== "string" || !REQUEST_ID.test(id)) {
      this.line(`Doable gave a request whose id is not of Doable's form (${JSON.stringify(String(id).slice(0, 40))}): the dispatcher does not take it.`);
      return;
    }
    const known = this.entries.get(id);
    if (known !== undefined) {
      // A wait answer that came again (its first answer was lost): hold it, and start nothing.
      known.nextHoldAt = this.now();
      return;
    }
    const entry = {
      request_id: id,
      state: "waits_for_slot",
      session: null,
      session_id: null,
      seat: null,
      pid: null,
      starts: 0,
      why: "new",
      claimed_at: iso(this.now()),
      session_started_at: null,
      last_hold_at: null,
      ...this.freshEntryState(),
    };
    this.entries.set(id, entry);
    mkdirSync(join(this.dir, REQUESTS_DIR, id), { recursive: true, mode: 0o700 });
    this.line(`${id}: Doable gave it to this machine.`);
  }

  // Doable needs a newer plugin: no new wait; the requests that the dispatcher holds are served to their end or to a
  // question; then the self-update (drainStep). An ask for a release at or below this one changes nothing.
  updateAsked(version) {
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
      this.line(`Doable asked for a newer plugin with a version that is not MAJOR.MINOR.PATCH: the next wait for requests is in 30 minutes.`);
      this.nextWaitAt = this.now() + PERSON_WAIT_MS;
      return;
    }
    this.line(`Doable asked for the plugin ${version}; this release is ${this.version}.`);
    if (compareVersions(version, this.version) <= 0) return;
    writeFileSync(join(this.dir, UPDATE_ASKED), `${version}\n`, { mode: 0o600 });
    if (this.draining === null) this.line("The dispatcher takes no new request; when no session runs and no request waits for a slot, it updates the plugin or says that a person must.");
    this.draining = version;
  }

  // At a plan limit, a request that waits for a seat does not hold back the update: the next dispatcher keeps it.
  drainStep() {
    const atPlanLimit = this.planLimitUntil() !== null;
    const running = [...this.entries.values()].some((entry) => entry.handle !== null || (entry.state === "waits_for_slot" && !atPlanLimit)) || this.other !== null;
    if (running) return;
    const asked = this.draining;
    this.draining = null;
    if (this.update !== null) {
      const updated = selfUpdate({ dir: this.dir, plugin: this.update.plugin, scope: this.update.scope }, this.env, (words) => this.rawLine(words), (text) => maskSecrets(text));
      if (updated) {
        this.line("the dispatcher ends: the new release's start script starts the new dispatcher.");
        this.exitCode = NEW_START_SCRIPT;
        return;
      }
      this.personWait(
        `a person must update the plugin to ${asked}`,
        `self-update: this release (${this.version}) is still lower than ${asked}, which Doable asked for: a person must act (README, "Self-update"). The next wait for requests is in 30 minutes.`,
      );
      return;
    }
    const why = selfUpdateOf(this.config) === "development folder" ? "The session loads the plugin from a development folder" : "Self-update is off";
    this.personWait(
      `a person must update the plugin to ${asked}`,
      `${why}: a person must update the plugin to ${asked}, then run stop and start (README, "Self-update"). Until then, the context agent takes no new request; the next wait for requests is in 30 minutes.`,
    );
  }

  // A line of selfUpdate, which writes its own time.
  rawLine(words) {
    appendFileSync(join(this.dir, "service.log"), `${maskSecrets(words)}\n`, { mode: 0o600 });
  }

  // Doable asks for another effort: config.json gets it, no session ends, and the next sessions and waits use it. An
  // ask for the effort that the wait carried is a fault: a person must act. An effort that this release does not know
  // (a newer Doable's) cannot be followed: the next wait comes in 30 minutes.
  restartAsked(effort, carriedEffort) {
    if (!CODE_AGENT_EFFORTS.includes(effort)) {
      this.line(`Doable asked for the effort ${String(effort).slice(0, 40)}, which this plugin (${this.version}) does not know: update the plugin (README, "Self-update"). The next wait for requests is in 30 minutes.`);
      this.nextWaitAt = this.now() + PERSON_WAIT_MS;
      return;
    }
    if (effort === carriedEffort) {
      this.personWait(
        `Doable asked again for the effort ${effort}`,
        `Doable asked again for the effort ${effort}, at which the dispatcher already runs: the next wait for requests is in 30 minutes. If service.log says this again, tell the Doable team (README, "Effort").`,
      );
      return;
    }
    writeConfig(this.dir, { ...machineConfig(this.dir), effort });
    this.line(`Doable asked for the effort ${effort}: the next sessions run at it.`);
    this.effortNow();
  }

  // The organization's number of sessions at the same time (Doable's Settings > Context agent), which Doable gives when it
  // is not the number that the wait sent: config.json gets it, and the slots are that many from now. No session ends:
  // with fewer slots than sessions that run, no new one starts until fewer run (freeSlot). With a number that this
  // release does not know, the dispatcher keeps its own number and goes on, and service.log says so once.
  sessionsAsked(sessions) {
    if (sessions === this.slots) return;
    if (!Number.isInteger(sessions) || sessions < 1 || sessions > MAX_SESSIONS) {
      const asked = String(sessions).slice(0, 40);
      if (asked === this.unknownSessions) return;
      this.unknownSessions = asked;
      this.line(`Doable asked for ${asked} sessions at the same time, which this plugin (${this.version}) does not know: the dispatcher goes on with ${this.slots}. Update the plugin (README, "Self-update").`);
      return;
    }
    writeConfig(this.dir, { ...machineConfig(this.dir), sessions });
    this.line(`Doable asked for ${sessions} session${sessions === 1 ? "" : "s"} at the same time (Settings > Context agent) in place of ${this.slots}: the dispatcher runs up to ${sessions} from now, and no session ends.`);
    this.slots = sessions;
  }

  // Doable asks for service work: one service session in a free slot, on the seat `default`, when no other work runs and
  // `default` has room; else Doable asks again. (An added seat can lack the machine's own MCP servers and settings, so
  // a check there could report a key service as failed when it works.)
  serviceWork(work) {
    if (this.other !== null || this.exitCode !== null || !this.hasRoom(DEFAULT_SEAT)) return;
    const slot = this.freeSlot();
    if (slot === null) return;
    const effort = this.effortNow();
    if (effort === null) return;
    writeAtomic(join(this.dir, SERVICE_WORK_FILE), `${JSON.stringify(work, null, 2)}\n`);
    this.startOther("service_work", slot, effort);
  }

  // ---- Sessions ----

  // Requests that wait for a slot get the free slots, before any new wait: a hold first (unless one said working in
  // this tick), then the session, on the seat that seatForSession chooses.
  async startWaiting() {
    for (const entry of [...this.entries.values()]) {
      if (!this.mayStartSessions()) return;
      if (!this.entries.has(entry.request_id) || entry.state !== "waits_for_slot" || entry.ended !== null || entry.failing) continue;
      if (this.freeSlot() === null) return;
      if (entry.workingTick !== this.tickNo) await this.hold(entry);
      if (!this.entries.has(entry.request_id) || entry.state !== "waits_for_slot" || entry.workingTick !== this.tickNo || entry.ended !== null || entry.failing) continue;
      if (!this.mayStartSessions()) return;
      const effort = this.effortNow();
      if (effort === null) return;
      const slot = this.freeSlot();
      if (slot === null) return;
      // config.json is read again: a remove-seat since mayStartSessions can have taken out the seat with room.
      const seat = this.seatForSession();
      if (seat === null) return;
      this.startRequest(entry, slot, effort, seat);
    }
  }

  // Whether a session may start now: no pause, no person to wait for, and a seat with room.
  mayStartSessions() {
    const now = this.now();
    return this.exitCode === null && this.person === null && now >= this.failedStartUntil && now >= this.sleepPauseUntil && this.seatHasRoom();
  }

  // The capability summary session, when capabilities.txt was missing at the dispatcher's start: in a free slot, at the
  // same time as the first wait, on the seat `default` once it has room (as service work: serviceWork).
  startSummary() {
    if (!this.summaryPending || this.other !== null || !this.mayStartSessions() || !this.hasRoom(DEFAULT_SEAT)) return;
    const slot = this.freeSlot();
    if (slot === null) return;
    const effort = this.effortNow();
    if (effort === null) return;
    this.summaryPending = false;
    this.startOther("capability_summary", slot, effort);
  }

  summaryEnded() {
    if (this.capabilitiesText() !== null) {
      this.sendCapabilities = true;
      return;
    }
    this.line(`the capability summary session ended with no usable ${CAPABILITIES_FILE} (1 to ${CAPABILITIES_CHARS} characters): Doable gets no summary until the dispatcher's next start.`);
  }

  // The capability summary to send, or null when the file is missing or not 1 to 600 characters.
  capabilitiesText() {
    const file = join(this.dir, CAPABILITIES_FILE);
    if (!existsSync(file)) return null;
    const text = readFileSync(file, "utf8").trim();
    return text.length >= 1 && text.length <= CAPABILITIES_CHARS ? text : null;
  }

  // The lowest slot with no session, or null. While as many sessions run as there are slots, none is free, also when
  // one of them runs in a slot above the number (sessionsAsked). A slot is also busy while sessions/K/loop.pid names a
  // loop of plugin 0.7.0 that still serves (`run.sh --session K`): it serves under its own name until Doable asks it to
  // update.
  freeSlot() {
    const busy = new Set([...this.entries.values()].filter((entry) => entry.handle !== null || entry.state === "starting").map((entry) => entry.session));
    if (this.other !== null) busy.add(this.other.session);
    if (busy.size >= this.slots) return null;
    for (let slot = 1; slot <= this.slots; slot += 1) {
      if (!busy.has(slot) && !this.olderLoopRuns(slot)) return slot;
    }
    return null;
  }

  olderLoopRuns(slot) {
    if (slot === 1) return false;
    const file = join(sessionDir(this.dir, slot), "loop.pid");
    if (!existsSync(file)) return false;
    const pid = readFileSync(file, "utf8").trim();
    if (/^\d+$/.test(pid) && (commandOf(pid)?.includes(`${join(this.dir, "run.sh")} --session ${slot}`) ?? false)) return true;
    // That loop ended: the file names no loop any more.
    rmSync(file, { force: true });
    return false;
  }

  startRequest(entry, slot, effort, seat) {
    const start = entry.starts + 1;
    const why = entry.why;
    const sessionId = randomUUID();
    // The session's id and seat go to dispatcher.json before the start: a dispatcher that ends then finds the session by
    // its id, and knows its seat.
    entry.state = "starting";
    entry.session = slot;
    entry.session_id = sessionId;
    entry.seat = seat.name;
    entry.pid = null;
    this.writeFile();
    const prompt = this.requestPrompt(entry.request_id, why, start);
    const handle = this.startProcess({ slot, sessionId, effort, prompt, seat, marker: { work: "request", request_id: entry.request_id, why, start } });
    Object.assign(entry, this.freshSessionState(), { outputFrom: handle.outputFrom, lastOutputSize: handle.outputFrom });
    entry.handle = handle;
    entry.pid = handle.pid;
    entry.state = "running";
    entry.starts = start;
    entry.session_started_at = iso(this.now());
    entry.startedMs = this.now();
    entry.nextHoldAt = this.now() + HOLD_EVERY_MS;
    this.writeFile();
  }

  // Other work (the capability summary, service work) runs on the seat `default`.
  startOther(work, slot, effort) {
    const sessionId = randomUUID();
    const seat = this.seatList()[0];
    this.other = { work, session: slot, session_id: sessionId, pid: null, seat: seat.name, ...this.freshSessionState(), handle: null };
    this.writeFile();
    const prompt = work === "capability_summary" ? this.summaryPrompt() : this.serviceWorkPrompt();
    const handle = this.startProcess({ slot, sessionId, effort, prompt, seat, marker: { work } });
    Object.assign(this.other, { pid: handle.pid, handle, outputFrom: handle.outputFrom, lastOutputSize: handle.outputFrom });
    this.writeFile();
  }

  // Starts one session in `slot` on `seat`: the 0.7.0 size rule of its session.jsonl, the marker line, the lines of
  // service.log, then the process with the session's command line and environment. Returns the session's handle, with
  // the size of session.jsonl after the marker (its output starts there). A session on an added seat loads this plugin
  // from the dispatcher's own folder: the seat's config folder can have plugins of its own. Where `add-seat` linked the
  // default login's plugins, the plugin of --plugin-dir takes the place of the installed one of the same name, so the
  // session loads it once. The start's time goes to the seat's state, for the seat choice's turns (seatForSession).
  startProcess({ slot, sessionId, effort, prompt, seat, marker }) {
    this.seatState(seat.name).lastStartAt = this.now();
    const folder = this.slotDir(slot);
    const log = join(folder, "session.jsonl");
    if (sizeOf(log) > LOG_MAX_BYTES) renameSync(log, join(folder, "session.1.jsonl"));
    appendFileSync(log, `${JSON.stringify({ type: "doable_dispatch", session: slot, session_id: sessionId, ...marker, seat: seat.name, at: iso(this.now()) })}\n`, { mode: 0o600 });
    this.slotLine(slot, "the serving session starts");
    this.slotLine(slot, `the session runs at the effort ${effort}`);
    const outputFrom = sizeOf(log);
    const pluginDir = this.config.pluginDir || (seat.configDir === null ? null : PLUGIN_ROOT);
    const started = this.start({
      command: this.config.claude,
      args: sessionArgs({ pluginDir, effort, sessionId }),
      env: this.sessionEnv(slot, effort, seat),
      cwd: this.config.folder,
      prompt,
      promptFile: join(folder, "session-prompt.md"),
      logFile: log,
    });
    const handle = { pid: started.pid, adopted: false, sessionId, kill: started.kill, done: null, outputFrom };
    started.ended.then((done) => {
      handle.done = done;
    });
    return handle;
  }

  // The session's environment: the start script's (with the machine's env file), the machine's one name, its folder,
  // its slot, the saved PATH, no ANTHROPIC_API_KEY (the session runs on the Claude plan), and the effort as 0.7.0 gave
  // it: a level goes to Doable MCP and the session runs without the machine's CLAUDE_CODE_EFFORT_LEVEL (it wins over
  // --effort); the machine's own setting keeps it; a Claude Code with no --effort sends Doable no effort. On an added
  // seat, its config folder and no Claude credential variable (seatEnv): such a variable would win over the seat's own
  // sign-in.
  sessionEnv(slot, effort, seat) {
    const env = seatEnv(
      {
        ...this.env,
        DOABLE_MACHINE_NAME: this.machine,
        DOABLE_CODE_AGENT_HOME: dirname(resolve(this.dir)),
        DOABLE_CODE_AGENT_MACHINE: this.machine,
        DOABLE_CODE_AGENT_SESSION: String(slot),
        MCP_CONNECTION_NONBLOCKING: "false",
        PATH: this.config.path,
      },
      seat,
    );
    delete env.ANTHROPIC_API_KEY;
    if (EFFORT_LEVELS.includes(effort)) {
      env.DOABLE_CODE_AGENT_EFFORT = effort;
      delete env.CLAUDE_CODE_EFFORT_LEVEL;
    } else if (effort === MACHINE_OWN_EFFORT) env.DOABLE_CODE_AGENT_EFFORT = MACHINE_OWN_EFFORT;
    else delete env.DOABLE_CODE_AGENT_EFFORT;
    return env;
  }

  // The session's effort (session-effort, once for each effort of config.json), or null when session-effort failed:
  // then no session starts and no wait opens for 30 minutes. A config.json with no effort (an older release's) has the
  // effort undefined, which is also what an empty cache would compare as: the cache counts only once it is there.
  effortNow() {
    const configured = machineConfig(this.dir).effort;
    if (this.effortCache !== null && this.effortCache.configured === configured) return this.effortCache.value;
    let value;
    try {
      value = sessionEffort({ dir: this.dir }, this.env, (words) => this.rawLine(words), (text) => maskSecrets(text));
    } catch (error) {
      // session-effort fails with its reason (an effort that config.json must not hold, or a `claude --help` that
      // failed): as with 0.7.0's start script, no session starts, and the next try is in 30 minutes.
      this.personWait(`session-effort failed`, `session-effort: the step failed (${error.message}): no session starts, and the next try is in 30 minutes.`);
      return null;
    }
    this.effortCache = { configured, value };
    return value;
  }

  // The effort that the calls send, or null with a Claude Code that has no --effort (or none known yet).
  headerEffort() {
    const value = this.effortCache?.value;
    return value === undefined || value === NO_EFFORT_OPTION ? null : value;
  }

  requestPrompt(id, why, start) {
    const part1 = [
      `The dispatcher of the context agent "${this.machine}" started this session for one Doable request.`,
      `Request: ${id}`,
      `Why now: ${WHY_WORDS[why](start)}`,
      `Notes file: ${join(this.dir, REQUESTS_DIR, id, "notes.md")}`,
      "Serve this request with the `doable-code-agent` skill, then end the session.",
    ].join("\n");
    return this.withStandingMessage(part1);
  }

  serviceWorkPrompt() {
    const part1 = [
      `The dispatcher of the context agent "${this.machine}" started this session for service work that Doable asked for.`,
      `Service work file: ${join(this.dir, SERVICE_WORK_FILE)}`,
      "Do this work with the `doable-code-agent` skill, then end the session.",
    ].join("\n");
    return this.withStandingMessage(part1);
  }

  summaryPrompt() {
    const part1 = [
      `The dispatcher of the context agent "${this.machine}" started this session to write this machine's capability summary.`,
      `Capability summary file: ${join(this.dir, CAPABILITIES_FILE)}`,
      "Write the summary with the `doable-code-agent` skill, then end the session.",
    ].join("\n");
    return this.withStandingMessage(part1);
  }

  withStandingMessage(part1) {
    return `${part1}\n\n${STANDING_MESSAGE}\n\n${readFileSync(join(this.dir, "prompt.md"), "utf8")}`;
  }

  // ---- Seats ----

  // The seats of config.json, `default` first, read at each call (as effortNow reads the effort): an add-seat or a
  // remove-seat counts from the next tick, also while every seat is at its limit. An entry that cannot be a seat is left
  // out, with one line in service.log. A seat that left config.json leaves its state.
  seatList() {
    const { seats, problems } = addedSeatsOf(machineConfig(this.dir));
    const words = problems.join("; ");
    if (words !== this.seatProblems) {
      this.seatProblems = words;
      if (words !== "") this.line(`config.json holds seats that the dispatcher leaves out (${words}): no session starts on them. Correct them in config.json, or remove them there (README, "Seats").`);
    }
    const list = [{ name: DEFAULT_SEAT, configDir: null }, ...seats];
    for (const name of this.seatStates.keys()) {
      if (!list.some((seat) => seat.name === name)) this.seatStates.delete(name);
    }
    return list;
  }

  seatState(name) {
    if (!this.seatStates.has(name)) this.seatStates.set(name, { planLimitUntil: null, planLimitType: null, signInUntil: null, init: null, lastStartAt: null });
    return this.seatStates.get(name);
  }

  // Whether the seat `name` has room: no plan limit and no sign-in hold in the future.
  hasRoom(name) {
    const state = this.seatStates.get(name);
    const now = this.now();
    return (state?.planLimitUntil ?? 0) <= now && (state?.signInUntil ?? 0) <= now;
  }

  // The seat of the next session (chooseSeat): among the seats with room, a seat that the helper's last read (30
  // minutes at most) shows used up comes after the others; then the one with the fewest sessions that run now, then the
  // one with the lowest use by that read, then the one with the longest time since a session last started on it (a seat
  // with no start since the dispatcher's start first), then the first in the order `default`, then the added seats of
  // config.json. So the sessions spread over the seats, and take turns while the use is the same or not known: each
  // seat's Chrome profile is signed in to the sites that they use. Null when no seat has room. The helper's file is
  // read only when more than one seat has room.
  seatForSession() {
    const seats = this.seatList().filter((seat) => this.hasRoom(seat.name));
    if (seats.length <= 1) return seats[0] ?? null;
    const state = this.serviceState();
    const now = this.now();
    return chooseSeat(seats, {
      hasRoom: () => true,
      sessions: (name) => this.sessionsOn(name),
      use: (name) => seatUse(state, name, now),
      lastStart: (name) => this.seatStates.get(name)?.lastStartAt ?? null,
    });
  }

  // Whether a seat of config.json has room.
  seatHasRoom() {
    return this.seatList().some((seat) => this.hasRoom(seat.name));
  }

  // How many sessions run on the seat `name` now: the requests' sessions that start, run or stop on it, and the other
  // work's.
  sessionsOn(name) {
    const requests = [...this.entries.values()].filter((entry) => ["starting", "running", "stopping"].includes(entry.state) && entry.seat === name).length;
    return requests + (this.other?.seat === name ? 1 : 0);
  }

  // The helper's service-state.json, as parsed, or null when there is none. The helper writes it by a rename; a file
  // that is not valid JSON (a person changed it by hand) gives no read of any seat, and service.log says so once: the
  // seat choice then goes by the sessions, the last starts and the order (README, "Seats").
  serviceState() {
    const file = join(this.dir, SERVICE_STATE_FILE);
    if (!existsSync(file)) return null;
    let state;
    try {
      state = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      // The seat choice's own degraded way: no use of any seat (chooseSeat). The error quotes the file's text: it goes
      // nowhere.
      if (!(error instanceof SyntaxError)) throw error;
      if (!this.useProblem) this.line(`${file} is not valid JSON: the dispatcher chooses each session's seat with no plan usage until the helper writes it again.`);
      this.useProblem = true;
      return null;
    }
    this.useProblem = false;
    return state;
  }

  // Keeps the digest of a session's init line (initDigest) for its seat `name`, when that seat is in config.json, and
  // says in service.log what differs from `default` now.
  keepInit(name, event) {
    if (!this.seatList().some((seat) => seat.name === name)) return;
    this.seatState(name).init = { at: iso(this.now()), digest: initDigest(event) };
    this.initDiffersChanged({ quiet: false });
  }

  // What differs between the init line of each added seat's last session and `default`'s, when both are known: one line
  // of service.log for each seat whose differences changed (unless `quiet`), with what differs and that the seat must
  // match (README, "Seats").
  initDiffersChanged({ quiet }) {
    const base = this.seatStates.get(DEFAULT_SEAT)?.init ?? null;
    for (const seat of this.seatList().slice(1)) {
      const own = this.seatStates.get(seat.name)?.init ?? null;
      if (base === null || own === null) continue;
      const differences = mergedDifferences(initDifferences(own.digest, base.digest));
      const words = differences.map((one) => `${DIFFER_WORDS[one.kind]}: ${one.words}`).join("; ");
      const before = this.initDiffers.get(seat.name);
      this.initDiffers.set(seat.name, words);
      if (quiet || words === (before ?? "")) continue;
      this.line(
        words === ""
          ? `The seat ${seat.name}: its last session started as default's last session did.`
          : `The seat ${seat.name} differs from default at its last session's start (${words}): make the seat match default (README, "Seats"). status shows what differs.`,
      );
    }
  }

  // The time (ms) until which no seat has room because of a plan limit: the earliest plan limit of the seats. Null while
  // a seat has room, and while every seat waits for a sign-in.
  planLimitUntil() {
    const seats = this.seatList();
    if (seats.some((seat) => this.hasRoom(seat.name))) return null;
    const now = this.now();
    const limits = seats.map((seat) => this.seatStates.get(seat.name)?.planLimitUntil ?? 0).filter((until) => until > now);
    return limits.length === 0 ? null : Math.min(...limits);
  }

  // The plan-limit time (ms) that a wait or a hold carries (its header holds it in ISO 8601, in UTC, in whole seconds),
  // or null: none while a seat has room, and none while Doable does not take it. While that is not known, a wait
  // carries it (its answer says whether Doable takes it), from `planLimitTryAt` on, and a hold does not.
  planLimitToSend({ forWait }) {
    const sends = this.takesPlanLimit === true || (forWait && this.takesPlanLimit === null && this.now() >= this.planLimitTryAt);
    return sends ? this.planLimitUntil() : null;
  }

  // A session on the seat `name` ended, as `end` says (sessionEndOf, or null). At the seat's plan limit, the seat gets
  // no session until its reset. On a sign-in that does not work (or an account that cannot run sessions), on a machine
  // with added seats, the seat gets no session for 30 minutes; with no added seat it is an ordinary end. Returns `held`
  // (the seat got a mark) and `uncounted` (the end does not count as a start of its request: the plan limit, or a
  // sign-in while another seat has no sign-in hold).
  endOnSeat(name, end) {
    if (end === null) return { held: false, uncounted: false };
    const seats = this.seatList();
    const listed = seats.some((seat) => seat.name === name);
    const now = this.now();
    if (end.kind === "plan_limit") {
      // A reset that is not in the future (a stale record), or that is more than 8 days ahead, counts as no reset.
      const reset = end.resetsAt === null ? null : end.resetsAt * 1000 + RESET_MARGIN_MS;
      const known = reset !== null && reset > now && reset <= now + MAX_RESET_AHEAD_MS;
      const until = Math.ceil((known ? reset : now + UNKNOWN_RESET_MS) / 1000) * 1000;
      if (listed) {
        const state = this.seatState(name);
        if (state.planLimitUntil === null || until >= state.planLimitUntil) Object.assign(state, { planLimitUntil: until, planLimitType: end.limitType });
        this.line(`The seat ${name} is at its Claude plan limit until ${logTime(state.planLimitUntil)} (${windowWords(state.planLimitType)}): no session starts on it until then.`);
      }
      return { held: listed, uncounted: true };
    }
    if (seats.length === 1) return { held: false, uncounted: false };
    if (listed) {
      this.seatState(name).signInUntil = now + SIGN_IN_HOLD_MS;
      const plain = end.text.replace(/\s+/g, " ").trim() || "no text";
      const text = plain.length > END_TEXT_CHARS ? `${plain.slice(0, END_TEXT_CHARS)}…` : plain;
      this.line(
        end.kind === "sign_in"
          ? `The seat ${name}: its Claude sign-in does not work (${text}): sign in again as that seat's account (README, "Seats"). No session starts on it for 30 minutes.`
          : `The seat ${name}: its Claude account cannot run sessions (${text}): a plan admin must act (README, "Seats"). No session starts on it for 30 minutes.`,
      );
    }
    const otherSeatCanTakeIt = seats.some((seat) => seat.name !== name && (this.seatStates.get(seat.name)?.signInUntil ?? 0) <= now);
    return { held: listed, uncounted: otherSeatCanTakeIt };
  }

  // The seats' states that the dispatcher before this one wrote (dispatcher.json `seats`), with the init digest of each
  // seat's last session. A time that is not one counts as none.
  restoreSeats(saved) {
    if (!Array.isArray(saved)) return;
    const time = (value) => {
      const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
      return Number.isFinite(ms) ? ms : null;
    };
    for (const seat of saved) {
      if (typeof seat?.name !== "string") continue;
      const planLimitUntil = time(seat.plan_limit_until);
      const planLimitType = planLimitUntil !== null && typeof seat.plan_limit_type === "string" ? seat.plan_limit_type : null;
      // An init digest of a dispatcher.json of 0.9.0 before the digests, or in another form, is none.
      const at = time(seat.init?.at);
      const init = at !== null && seat.init.digest !== null && typeof seat.init.digest === "object" ? { at: iso(at), digest: initDigest(seat.init.digest) } : null;
      this.seatStates.set(seat.name, { planLimitUntil, planLimitType, signInUntil: time(seat.sign_in_until), init, lastStartAt: null });
    }
  }

  // A seat's state as dispatcher.json has it: a time that passed is none; the init digest of its last session stays.
  seatRecord(name) {
    const now = this.now();
    const state = this.seatStates.get(name);
    const limit = (state?.planLimitUntil ?? 0) > now;
    const signIn = (state?.signInUntil ?? 0) > now;
    return {
      name,
      plan_limit_until: limit ? iso(state.planLimitUntil) : null,
      plan_limit_type: limit ? state.planLimitType : null,
      sign_in_until: signIn ? iso(state.signInUntil) : null,
      init: state?.init ?? null,
    };
  }

  // ---- Sleep ----

  // A tick came late: the computer slept. Each request is held at once (which takes it back at Doable), no new wait
  // opens for 45 seconds, and the time limits of the sessions start again from the wake.
  woke(lateMs) {
    const now = this.now();
    this.line(`the computer slept (the dispatcher's tick came ${Math.round(lateMs / 1000)} seconds late): the dispatcher holds each request now, and waits 45 seconds before it waits for requests.`);
    this.sleepPauseUntil = now + AWAKE_BEFORE_WAIT_MS;
    const sessions = [...this.entries.values()].filter((entry) => entry.handle !== null);
    if (this.other !== null) sessions.push(this.other);
    for (const entry of this.entries.values()) entry.nextHoldAt = now;
    for (const session of sessions) {
      session.lastOutputAt = now;
      session.limitFrom = now;
      if (session.stoppingSince !== null && session.stoppingSince !== undefined) session.stoppingSince = now;
      if (session.killAt !== null) session.killAt = now + KILL_AFTER_MS;
    }
  }

  // ---- dispatcher.json ----

  // The dispatcher's state, the first that holds: waits_for_person (also while every seat waits for a sign-in),
  // drains_for_update, doable_calls_fail, plan_limit (no seat has room until the detail's time),
  // paused_after_failed_start, paused_after_sleep, all_slots_busy, waits_for_requests.
  computeState() {
    const now = this.now();
    const planLimitUntil = this.planLimitUntil();
    let state;
    let detail = null;
    if (this.person !== null) {
      state = "waits_for_person";
      detail = this.person.detail;
    } else if (planLimitUntil === null && !this.seatHasRoom()) {
      // The first sign-in hold that ends gives a seat with room again.
      state = "waits_for_person";
      detail = "every seat needs a sign-in";
    } else if (this.draining !== null) {
      state = "drains_for_update";
      detail = `Doable asked for the plugin ${this.draining}`;
    } else if (this.failures > 0) {
      state = "doable_calls_fail";
      detail = this.failDetail;
    } else if (planLimitUntil !== null) {
      state = "plan_limit";
      detail = `until ${iso(planLimitUntil)}`;
    } else if (now < this.failedStartUntil) {
      state = "paused_after_failed_start";
      detail = `until ${iso(this.failedStartUntil)}`;
    } else if (now < this.sleepPauseUntil) {
      state = "paused_after_sleep";
      detail = `until ${iso(this.sleepPauseUntil)}`;
    } else if (this.freeSlot() === null) state = "all_slots_busy";
    else state = "waits_for_requests";
    if (state !== this.state || detail !== this.stateDetail) {
      if (state !== this.state) this.stateSince = iso(now);
      this.state = state;
      this.stateDetail = detail;
    }
  }

  writeFile() {
    if (this.state === null) this.computeState();
    const data = {
      format: FORMAT,
      plugin: this.version,
      pid: process.pid,
      started_at: iso(this.startedAt),
      state: this.state,
      state_since: this.stateSince,
      state_detail: this.stateDetail,
      last_wait: this.lastWait,
      requests: [...this.entries.values()].map((entry) => ({
        request_id: entry.request_id,
        state: entry.state,
        session: entry.session,
        session_id: entry.session_id,
        seat: entry.seat,
        pid: entry.pid,
        starts: entry.starts,
        why: entry.why,
        claimed_at: entry.claimed_at,
        session_started_at: entry.session_started_at,
        last_hold_at: entry.last_hold_at,
      })),
      other_work: this.other === null ? null : { work: this.other.work, session: this.other.session, session_id: this.other.session_id, pid: this.other.pid, seat: this.other.seat },
      // Each seat of config.json, `default` first (format 1: an older release does not read these keys).
      seats: this.seatList().map(({ name }) => this.seatRecord(name)),
      takes_plan_limit: this.takesPlanLimit,
    };
    const text = `${JSON.stringify(data, null, 2)}\n`;
    if (text === this.written) return;
    writeAtomic(join(this.dir, DISPATCHER_FILE), text);
    this.written = text;
  }
}

// The session's arguments after the claude command: plugin 0.7.0's line with --session-id, and no wait for a request
// (the dispatcher waits), with --effort for a level.
export function sessionArgs({ pluginDir, effort, sessionId }) {
  return [
    "-p",
    ...(pluginDir ? ["--plugin-dir", pluginDir] : []),
    "--permission-mode",
    "bypassPermissions",
    "--chrome",
    ...(EFFORT_LEVELS.includes(effort) ? ["--effort", effort] : []),
    "--disallowedTools",
    ...SESSION_DISALLOWED_TOOLS,
    "--output-format",
    "stream-json",
    "--verbose",
    "--session-id",
    sessionId,
  ];
}
