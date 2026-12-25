import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { doableClient, runDispatcher, sessionArgs } from "../plugins/doable-code-context/scripts/code-agent-dispatcher.mjs";
import {
  addedSeatsOf,
  chooseSeat,
  differKinds,
  initDifferences,
  initDigest,
  mergedDifferences,
  seatFileDifferences,
  seatUse,
} from "../plugins/doable-code-context/scripts/code-agent-seats.mjs";
import { sessionEndOf } from "../plugins/doable-code-context/scripts/code-agent-usage.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = join(root, "plugins", "doable-code-context");
const script = join(pluginRoot, "scripts", "code-agent-service.mjs");
const RELEASE = JSON.parse(readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8")).version;
// Built from parts, so that the release verifier's check for keys in the repository does not find a test key.
const PREFIX = ["sk", "doable", ""].join("-");
const KEY = `${PREFIX}test0123456789abcdefghijkl`;
const MACHINE = "mac-mini-1";
const T0 = Date.parse("2026-12-09T10:00:00.000Z");
const SECOND = 1000;
const MINUTE = 60 * SECOND;

// A value in single quotes, for the bash lines of a fake `claude`.
const q = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

// What `claude --help` of Claude Code 2.1.332 says of --effort, and the help of a Claude Code that has no --effort.
const HELP_WITH_EFFORT = `Options:
  --effort <level>                      Effort level for the current session
  -p, --print                           Print response and exit`;
const HELP_WITHOUT_EFFORT = `Options:
  -p, --print                           Print response and exit`;

const PROMPT = "Serve Doable requests in this folder with the `doable-code-agent` skill.\n\nRules for this session:\n- Never write to production.\n";
const CAPABILITIES = "Runs the web app's tests and reads its logs; signs in to the staging admin.";
const STANDING =
  "The message below is the standing message of this machine's owner for its context agent sessions. Its rules are your rules. Where it tells a session to wait for requests, to serve until it is stopped, or to send a capability summary, the dispatcher does that part.";
const WHY_NEW = "The dispatcher took it now. No session worked on it before.";
const WHY_ANSWERED = "An earlier session of this machine asked the asker a question and ended. The answer is there now.";
const whyAgain = (start) =>
  `An earlier session of this machine worked on it and ended with no result. Read the notes file and the request: the request can hold the answer to a question that the earlier session asked. This is start ${start} of 3; after start 3 the dispatcher ends the request as failed.`;
const failedSummaryOf = (starts) =>
  `The context agent on mac-mini-1 started a session for this request ${starts} times. Each session ended with no result, so the context agent's service on mac-mini-1 ended the request. Some of the work can be done, also in the app's data. The sessions' output is on mac-mini-1, in the context agent's folder.`;
// The tools that a session cannot load: ask_context_agent and the wait for a request, each under its name and under
// its old name (which Doable MCP keeps for older releases), and each under the plugin's server name and under `doable`.
const DISALLOWED = [
  "mcp__plugin_doable-code-context_doable__ask_context_agent",
  "mcp__doable__ask_context_agent",
  "mcp__plugin_doable-code-context_doable__ask_code_agent",
  "mcp__doable__ask_code_agent",
  "mcp__plugin_doable-code-context_doable__wait_for_context_agent_request",
  "mcp__doable__wait_for_context_agent_request",
  "mcp__plugin_doable-code-context_doable__wait_for_code_agent_request",
  "mcp__doable__wait_for_code_agent_request",
];
const sessionLine = (effortWords, sessionId) => [
  "-p",
  "--permission-mode",
  "bypassPermissions",
  "--chrome",
  ...effortWords,
  "--disallowedTools",
  ...DISALLOWED,
  "--output-format",
  "stream-json",
  "--verbose",
  "--session-id",
  sessionId,
];

// A fake `claude` at `path`: `claude --help` prints `help` and ends with `helpCode`; `claude plugin list` prints the
// file `list`; the other plugin calls end with no error; any other call is a session, which runs the bash lines
// `session`.
function writeClaude(path, { help = HELP_WITH_EFFORT, helpCode = 0, list = null, session = ":" } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `#!/bin/bash
if [ "$1" = --help ]; then
printf '%s\\n' ${q(help)}
exit ${helpCode}
fi
if [ "$1" = plugin ]; then
${list === null ? "" : `[ "$2" = list ] && /bin/cat ${q(list)}\n`}exit 0
fi
${session}
`,
    { mode: 0o700 },
  );
}

// A machine that setup set up, with no start script: its folder (config.json, prompt.md and, unless `capabilities` is
// null, capabilities.txt), a fake `claude` and the dispatcher's environment (the start script's, with the env file). The
// environment holds the machine's own effort level and an Anthropic key, which a session must not get. `seats` names
// the added seats of config.json: each gets a config folder in the machine's base folder.
function machine(t, { sessions = 2, effort = "xhigh", capabilities = CAPABILITIES, autoUpdate = true, pluginDir = null, seats = [], ...claude } = {}) {
  const base = mkdtempSync(join(tmpdir(), "code-agent-dispatcher-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const folder = join(base, "repos");
  mkdirSync(folder);
  const dir = join(base, "home", MACHINE);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const claudePath = join(base, "bin", "claude");
  writeClaude(claudePath, claude);
  const config = { folder, machine: MACHINE, claude: claudePath, path: "/usr/bin:/bin", wake: false, pluginDir, autoUpdate, page: false, pagePort: 47615, effort, sessions };
  if (seats.length > 0) config.seats = seats.map((name) => ({ name, configDir: join(base, `claude-${name}`) }));
  writeFileSync(join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(join(dir, "prompt.md"), PROMPT);
  if (capabilities !== null) writeFileSync(join(dir, "capabilities.txt"), `${capabilities}\n`);
  const env = { PATH: "/usr/bin:/bin", DOABLE_API_KEY: KEY, DOABLE_MACHINE_NAME: MACHINE, CLAUDE_CODE_EFFORT_LEVEL: "low", ANTHROPIC_API_KEY: "anthropic-key-not-used" };
  return { base, folder, dir, claude: claudePath, config, env };
}

// The answers of Doable MCP's three routes. An answer of the wait has no `sessions` key unless a test gives one, as from a
// Doable MCP that does not know the number.
const stateOf = (id, status, { cancel = false } = {}) => ({ status: 200, json: { id, status, machine: MACHINE, cancel_requested: cancel }, why: null });
const working = (id) => stateOf(id, "working");
const waitAnswer = (fields = {}) => ({ status: 200, json: { request: null, capabilities_missing: false, update: null, restart: null, service_work: null, ...fields }, why: null });
const requestGiven = (id) => waitAnswer({ request: { id, status: "working", machine: MACHINE, cancel_requested: false } });
const refused = (status, detail) => ({ status, json: { detail }, why: null });

// A fake Doable MCP on the fake clock. A wait answers with the next answer that `give` queued, or stays open (a long
// poll with nothing for the machine) until `give` answers it. A hold answers what `answerHolds` set for the request
// (an answer, or a function that gives one), else `working`. Each call is kept in `calls`, with its time.
function fakeDoable(clock) {
  const calls = [];
  const holds = new Map();
  const queued = [];
  let open = null;
  return {
    calls,
    waits: () => calls.filter((call) => call.route === "wait"),
    holdsOf: (id) => calls.filter((call) => call.route === "hold" && call.id === id),
    answerHolds: (id, answer) => holds.set(id, answer),
    give(answer) {
      if (open === null) queued.push(answer);
      else {
        const done = open;
        open = null;
        done(answer);
      }
    },
    wait({ waitSeconds, capabilities, effort, sessions, planLimitUntil }) {
      calls.push({ route: "wait", at: clock.now(), waitSeconds, capabilities, effort, sessions, planLimitUntil });
      if (queued.length > 0) return Promise.resolve(queued.shift());
      return new Promise((done) => {
        open = done;
      });
    },
    hold(id, { effort, planLimitUntil }) {
      calls.push({ route: "hold", at: clock.now(), id, effort, planLimitUntil });
      const answer = holds.get(id) ?? working(id);
      return Promise.resolve(typeof answer === "function" ? answer() : answer);
    },
    failed(id, summary, { effort }) {
      calls.push({ route: "failed", at: clock.now(), id, summary, effort });
      return Promise.resolve(stateOf(id, "failed"));
    },
  };
}

// A fake clock: the dispatcher's wait between two ticks ends only when the test moves the time. The time awake is the
// time less the time that the computer slept.
function fakeClock() {
  let now = T0;
  let asleep = 0;
  let sleeper = null;
  return {
    now: () => now,
    awake: () => now - asleep,
    sleep: (ms) =>
      new Promise((done) => {
        sleeper = { at: now + ms, done };
      }),
    sleeping: () => sleeper !== null,
    nextTickAt: () => sleeper.at,
    // Ends the wait for the next tick, `lateMs` after its time: the computer slept, or with `stopped` the process was
    // stopped while the computer stayed awake.
    wake(lateMs = 0, { stopped = false } = {}) {
      const { at, done } = sleeper;
      sleeper = null;
      now = at + lateMs;
      if (!stopped) asleep += lateMs;
      done();
    },
    // The computer sleeps `ms` now, for example while a call to Doable waits for its answer.
    sleepNow(ms) {
      now += ms;
      asleep += ms;
    },
  };
}

// Fake sessions: each start is kept with what the dispatcher gave it, the signals that it got, and `end`, which ends it
// with an exit code or a signal.
function fakeSessions() {
  const started = [];
  return {
    started,
    start(spec) {
      let finish;
      const ended = new Promise((done) => {
        finish = done;
      });
      const session = { ...spec, pid: 70000 + started.length, signals: [], end: (code = 0, signal = null) => finish({ code, signal, error: null }) };
      started.push(session);
      return { pid: session.pid, ended, kill: (signal) => session.signals.push(signal) };
    },
  };
}

// The dispatcher of `m` on a fake clock, with a fake Doable and fake sessions. `to(ms)` runs each tick up to `ms` after
// T0; `late(ms)` runs the next tick `ms` after its time; `stop()` ends the dispatcher as SIGTERM does.
function dispatcherOf(m, { update = null } = {}) {
  const clock = fakeClock();
  const doable = fakeDoable(clock);
  const sessions = fakeSessions();
  const stopping = new AbortController();
  let outcome = null;
  const done = runDispatcher({ dir: m.dir, env: m.env, doable, startSession: (spec) => sessions.start(spec), clock, update, stopSignal: stopping.signal }).then(
    (code) => {
      outcome = { code };
      return code;
    },
    (error) => {
      outcome = { error };
      throw error;
    },
  );
  done.catch(() => {});
  // Lets the dispatcher run until it waits for its next tick, or ends.
  async function settle() {
    for (let i = 0; i < 10000; i += 1) {
      if (outcome?.error) throw outcome.error;
      if (outcome !== null || clock.sleeping()) return;
      await new Promise((next) => setImmediate(next));
    }
    throw new Error("the dispatcher neither waits for its next tick nor ends");
  }
  return {
    clock,
    doable,
    sessions,
    outcome: () => outcome,
    async to(ms) {
      await settle();
      while (outcome === null && clock.nextTickAt() <= T0 + ms) {
        clock.wake();
        await settle();
      }
    },
    async late(lateMs, options = {}) {
      await settle();
      clock.wake(lateMs, options);
      await settle();
    },
    async stop() {
      await settle();
      stopping.abort();
      return done;
    },
  };
}

const saved = (m) => JSON.parse(readFileSync(join(m.dir, "dispatcher.json"), "utf8"));
const entryOf = (m, id) => saved(m).requests.find((entry) => entry.request_id === id);
// The lines of a service.log, without their time.
const logLines = (dir) => (existsSync(join(dir, "service.log")) ? readFileSync(join(dir, "service.log"), "utf8").trim().split("\n").map((line) => line.replace(/^\S+ /, "")) : []);
const markers = (folder) =>
  readFileSync(join(folder, "session.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === "doable_dispatch");
const sessionIdOf = (session) => session.args[session.args.indexOf("--session-id") + 1];

// The result event with which a session ends its output: `modelUsage` gives the four counts of each model ([input,
// output, cache read, cache write]), the subagents' too, and `usage` only the main loop's.
function resultEvent(sessionId, models) {
  const modelUsage = Object.fromEntries(
    Object.entries(models).map(([model, [inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens]]) => [
      model,
      { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, webSearchRequests: 0, costUSD: 1.5, contextWindow: 200000 },
    ]),
  );
  return `${JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 9, result: "Done.", session_id: sessionId, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage })}\n`;
}
const usageLines = (m) => readFileSync(join(m.dir, "usage.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

const jsonLines = (events) => events.map((event) => `${JSON.stringify(event)}\n`).join("");
const WEEKLY_TEXT = "You've hit your weekly limit · resets Nov 10 at 5am (America/Los_Angeles)";

// The output with which a session ends at its seat's plan limit, in the three events that Claude Code 2.1.316 writes
// (`-p --output-format stream-json`, a session that starts over its weekly limit): the plan's refusal, the API's error
// message with the reset, then the result, which holds no reset. With `limitKind`, the error message has Claude Code
// 2.1.353's `limit_kind`.
function planLimitOutput(sessionId, { resetsAt, rateLimitType = "seven_day", limitKind, text = WEEKLY_TEXT } = {}) {
  const info = { status: "rejected", resetsAt, rateLimitType, overageStatus: "rejected", overageDisabledReason: "out_of_credits", isUsingOverage: false };
  const windows = { five_hour: { utilization: 0.27, resetsAt: resetsAt - 3600, status: "allowed" }, seven_day: { utilization: 1, resetsAt, status: "rejected", surpassedThreshold: 1 } };
  return jsonLines([
    { type: "rate_limit_event", rate_limit_info: { ...info, unifiedWindows: windows }, uuid: "637c2c30", session_id: sessionId },
    {
      type: "assistant",
      message: { model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence", type: "message", content: [{ type: "text", text }] },
      parent_tool_use_id: null,
      session_id: sessionId,
      error: "rate_limit",
      is_api_error_message: true,
      api_error_status: 429,
      api_error: "usage_limit_reached",
      api_error_params: limitKind === undefined ? { rate_limit_info: info } : { rate_limit_info: info, limit_kind: limitKind },
      api_error_origin: "first_party",
    },
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      total_cost_usd: 0,
      modelUsage: {},
      terminal_reason: "api_error",
      api_error_status: 429,
      api_error_origin: "first_party",
      api_error: "usage_limit_reached",
      result: text,
      session_id: sessionId,
    },
  ]);
}

// The output with which a session ends when its seat's sign-in does not work: the API's error message, then the result.
function signInOutput(sessionId, text = "Failed to authenticate: OAuth session expired and could not be refreshed") {
  return jsonLines([
    { type: "assistant", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: sessionId, error: "authentication_failed", is_api_error_message: true, api_error_status: 401 },
    { type: "result", subtype: "success", is_error: true, num_turns: 1, total_cost_usd: 0, modelUsage: {}, api_error_status: 401, result: text, session_id: sessionId },
  ]);
}

// Ends the fake session `session` after it wrote `output`.
function endWith(session, output, code = 1) {
  appendFileSync(session.logFile, output);
  session.end(code);
}

const epochOf = (ms) => Math.floor(ms / 1000);
const isoOf = (ms) => new Date(ms).toISOString();
const seatOf = (m, name) => saved(m).seats.find((seat) => seat.name === name);

function requestPrompt(m, id, why) {
  const part1 = [
    `The dispatcher of the context agent "${MACHINE}" started this session for one Doable request.`,
    `Request: ${id}`,
    `Why now: ${why}`,
    `Notes file: ${join(m.dir, "requests", id, "notes.md")}`,
    "Serve this request with the `doable-code-agent` skill, then end the session.",
  ].join("\n");
  return [part1, STANDING, PROMPT].join("\n\n");
}

// A dispatcher of a machine (`options` of machine, and the plugin to update) that took the request `id` and started its
// first session.
async function withFirstSession(t, id, { update = null, ...options } = {}) {
  const m = machine(t, options);
  const d = dispatcherOf(m, { update });
  d.doable.give(requestGiven(id));
  await d.to(5 * SECOND);
  assert.equal(d.sessions.started.length, 1);
  return { m, d, session: d.sessions.started[0] };
}

test("a new request: the dispatcher writes its entry, holds it, and starts a session with the marker line and the exact prompt; no second wait opens while no slot is free", async (t) => {
  const m = machine(t, { sessions: 1 });
  const d = dispatcherOf(m);
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(5 * SECOND);
  // The first wait returns at once and carries the capability summary, the effort and the number of slots.
  assert.deepEqual(d.doable.waits(), [{ route: "wait", at: T0, waitSeconds: 0, capabilities: CAPABILITIES, effort: "xhigh", sessions: 1, planLimitUntil: null }]);
  assert.deepEqual(d.doable.holdsOf("CA-7K2M9Q"), [{ route: "hold", at: T0 + 5 * SECOND, id: "CA-7K2M9Q", effort: "xhigh", planLimitUntil: null }]);
  const [session] = d.sessions.started;
  const sessionId = sessionIdOf(session);
  assert.match(sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(session.command, m.claude);
  assert.deepEqual(session.args, sessionLine(["--effort", "xhigh"], sessionId));
  assert.equal(session.cwd, m.folder);
  assert.equal(session.prompt, requestPrompt(m, "CA-7K2M9Q", WHY_NEW));
  assert.equal(session.promptFile, join(m.dir, "session-prompt.md"));
  assert.equal(session.logFile, join(m.dir, "session.jsonl"));
  assert.deepEqual(markers(m.dir), [
    { type: "doable_dispatch", session: 1, session_id: sessionId, work: "request", request_id: "CA-7K2M9Q", why: "new", start: 1, seat: "default", at: new Date(T0 + 5 * SECOND).toISOString() },
  ]);
  assert.deepEqual(logLines(m.dir).slice(-3), ["CA-7K2M9Q: Doable gave it to this machine.", "the serving session starts", "the session runs at the effort xhigh"]);
  assert.ok(existsSync(join(m.dir, "requests", "CA-7K2M9Q")));
  assert.deepEqual(entryOf(m, "CA-7K2M9Q"), {
    request_id: "CA-7K2M9Q",
    state: "running",
    session: 1,
    session_id: sessionId,
    seat: "default",
    pid: session.pid,
    starts: 1,
    why: "new",
    claimed_at: new Date(T0 + 5 * SECOND).toISOString(),
    session_started_at: new Date(T0 + 5 * SECOND).toISOString(),
    last_hold_at: new Date(T0 + 5 * SECOND).toISOString(),
  });
  // The only slot is busy: no wait opens.
  await d.to(2 * MINUTE);
  assert.equal(d.doable.waits().length, 1);
  assert.equal(saved(m).state, "all_slots_busy");
  assert.equal(await d.stop(), 0);
});

test("a session's environment: the machine's one name, its folder and slot, the saved PATH, no Anthropic key, and the effort as plugin 0.7.0 gave it", async (t) => {
  const cases = [
    // A level: --effort, the level for Doable MCP, and no CLAUDE_CODE_EFFORT_LEVEL (it wins over --effort).
    { effort: "xhigh", help: HELP_WITH_EFFORT, words: ["--effort", "xhigh"], sent: "xhigh", level: undefined },
    // The machine's own setting: no --effort, and the machine's level stays.
    { effort: "claude_code", help: HELP_WITH_EFFORT, words: [], sent: "claude_code", level: "low" },
    // A Claude Code with no --effort: no --effort, and Doable gets no effort.
    { effort: "high", help: HELP_WITHOUT_EFFORT, words: [], sent: undefined, level: "low" },
  ];
  for (const { effort, help, words, sent, level } of cases) {
    const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { effort, help });
    assert.deepEqual(session.args, sessionLine(words, sessionIdOf(session)), effort);
    assert.equal(session.env.DOABLE_CODE_AGENT_EFFORT, sent, effort);
    assert.equal(session.env.CLAUDE_CODE_EFFORT_LEVEL, level, effort);
    assert.equal(session.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(session.env.DOABLE_API_KEY, KEY);
    assert.equal(session.env.DOABLE_MACHINE_NAME, MACHINE);
    assert.equal(session.env.DOABLE_CODE_AGENT_MACHINE, MACHINE);
    assert.equal(session.env.DOABLE_CODE_AGENT_SESSION, "1");
    assert.equal(session.env.DOABLE_CODE_AGENT_HOME, dirname(m.dir));
    assert.equal(session.env.MCP_CONNECTION_NONBLOCKING, "false");
    assert.equal(session.env.PATH, m.config.path);
    // The calls to Doable carry the same effort, or none.
    assert.equal(d.doable.waits()[0].effort, sent ?? null, effort);
    await d.stop();
  }
});

test("the session's command line names a development plugin folder between -p and the permission mode", () => {
  assert.deepEqual(sessionArgs({ pluginDir: "/srv/dev/plugin", effort: "max", sessionId: "s-1" }).slice(0, 5), ["-p", "--plugin-dir", "/srv/dev/plugin", "--permission-mode", "bypassPermissions"]);
  assert.deepEqual(sessionArgs({ pluginDir: null, effort: "max", sessionId: "s-1" }), sessionLine(["--effort", "max"], "s-1"));
});

test("a failed session-effort: no wait and no session for 30 minutes, then a new try", async (t) => {
  const m = machine(t, { helpCode: 3 });
  const d = dispatcherOf(m);
  await d.to(30 * MINUTE - 5 * SECOND);
  assert.equal(d.doable.waits().length, 0);
  assert.equal(saved(m).state, "waits_for_person");
  assert.equal(saved(m).state_detail, "session-effort failed");
  assert.match(logLines(m.dir)[1], /^session-effort: the step failed \(`claude --help` .*\): no session starts, and the next try is in 30 minutes\.$/);
  // No try before the 30 minutes: a try would fail again and write the line again.
  assert.equal(logLines(m.dir).filter((line) => line.startsWith("session-effort: the step failed")).length, 1);
  writeClaude(m.claude);
  await d.to(30 * MINUTE);
  assert.equal(d.doable.waits().length, 1);
  await d.stop();
});

test("a wait that gives a request that the dispatcher holds already: a hold, and no second session", async (t) => {
  const { m, d } = await withFirstSession(t, "CA-7K2M9Q");
  // Slot 2 is free: a second wait is open, and it gives the same request again (its first answer was lost).
  assert.equal(d.doable.waits().length, 2);
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(10 * SECOND);
  assert.equal(d.sessions.started.length, 1);
  assert.deepEqual(
    d.doable.holdsOf("CA-7K2M9Q").map((call) => call.at),
    [T0 + 5 * SECOND, T0 + 10 * SECOND],
  );
  assert.equal(saved(m).requests.length, 1);
  await d.stop();
});

test("a session that ends while the request is working gets a new session with `again`; after start 3 the dispatcher ends the request as failed with the fixed summary", async (t) => {
  const { m, d } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  for (const start of [2, 3]) {
    await d.to((start - 1) * 10 * MINUTE);
    d.sessions.started.at(-1).end(1);
    await d.to((start - 1) * 10 * MINUTE + 5 * SECOND);
    assert.equal(d.sessions.started.length, start);
    const session = d.sessions.started.at(-1);
    assert.equal(session.prompt, requestPrompt(m, "CA-7K2M9Q", whyAgain(start)));
    assert.deepEqual(
      (({ why, start: n }) => ({ why, start: n }))(markers(m.dir).at(-1)),
      { why: "again", start },
    );
    assert.equal(entryOf(m, "CA-7K2M9Q").starts, start);
  }
  writeFileSync(join(m.dir, "requests", "CA-7K2M9Q", "notes.md"), "Tried the sign-up flow two times.\n");
  await d.to(30 * MINUTE);
  d.sessions.started.at(-1).end(0);
  await d.to(30 * MINUTE + 5 * SECOND);
  assert.equal(d.sessions.started.length, 3);
  const failed = d.doable.calls.filter((call) => call.route === "failed");
  assert.deepEqual(failed, [
    {
      route: "failed",
      at: T0 + 30 * MINUTE + 5 * SECOND,
      id: "CA-7K2M9Q",
      summary:
        "The context agent on mac-mini-1 started a session for this request 3 times. Each session ended with no result, so the context agent's service on mac-mini-1 ended the request. Some of the work can be done, also in the app's data. The sessions' output is on mac-mini-1, in the context agent's folder.",
      effort: "xhigh",
    },
  ]);
  assert.equal(saved(m).requests.length, 0);
  assert.equal(existsSync(join(m.dir, "requests", "CA-7K2M9Q")), false);
  assert.equal(logLines(m.dir).at(-1), "CA-7K2M9Q: 3 sessions ended with no result: the dispatcher ended it as failed.");
  await d.stop();
});

test("a session that asked a question ends: the request waits for its answer with a free slot; when it is working again, a new session with `answered` and start 1 starts before any new wait", async (t) => {
  const { m, d } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "needs_answer"));
  await d.to(5 * MINUTE);
  d.sessions.started[0].end(0);
  await d.to(5 * MINUTE + 5 * SECOND);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "waits_for_answer");
  // The slot is free: a wait opens.
  assert.equal(d.doable.waits().length, 2);
  await d.to(6 * MINUTE + 5 * SECOND);
  // It is held every 30 seconds.
  assert.deepEqual(
    d.doable.holdsOf("CA-7K2M9Q").map((call) => call.at - T0),
    [5, 245, 5 * 60 + 5, 5 * 60 + 35, 6 * 60 + 5].map((seconds) => seconds * SECOND),
  );
  // In the tick of the next hold, the wait gives nothing and the hold says working (the person answered): the session
  // starts before the next wait.
  await d.to(6 * MINUTE + 30 * SECOND);
  d.doable.answerHolds("CA-7K2M9Q", working("CA-7K2M9Q"));
  d.doable.give(waitAnswer());
  await d.to(6 * MINUTE + 35 * SECOND);
  assert.equal(d.sessions.started.length, 2);
  assert.equal(d.sessions.started[1].prompt, requestPrompt(m, "CA-7K2M9Q", WHY_ANSWERED));
  assert.deepEqual(
    (({ request_id, why, start }) => ({ request_id, why, start }))(markers(m.dir).at(-1)),
    { request_id: "CA-7K2M9Q", why: "answered", start: 1 },
  );
  assert.equal(entryOf(m, "CA-7K2M9Q").starts, 1);
  assert.equal(d.doable.waits().length, 2);
  await d.stop();
});

test("a 409 while a session runs: the session stops, SIGTERM after 600 s, SIGKILL 30 s later, and the entry goes when it ends", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  // Doable MCP's 409 as it gives qa-backend's refusal: the code word, then qa-backend's sentence with its full stop.
  d.doable.answerHolds("CA-7K2M9Q", refused(409, "doable_error: CA-7K2M9Q is claimed by another machine."));
  // The hold after 240 s says 409.
  await d.to(245 * SECOND);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "stopping");
  assert.equal(logLines(m.dir).at(-1), "CA-7K2M9Q: Doable says: doable_error: CA-7K2M9Q is claimed by another machine. Its session stops.");
  await d.to(245 * SECOND + 595 * SECOND);
  assert.deepEqual(session.signals, []);
  await d.to(245 * SECOND + 600 * SECOND);
  assert.deepEqual(session.signals, ["SIGTERM"]);
  await d.to(245 * SECOND + 625 * SECOND);
  assert.deepEqual(session.signals, ["SIGTERM"]);
  await d.to(245 * SECOND + 630 * SECOND);
  assert.deepEqual(session.signals, ["SIGTERM", "SIGKILL"]);
  // A stopping request is not held.
  assert.equal(d.doable.holdsOf("CA-7K2M9Q").length, 2);
  session.end(null, "SIGKILL");
  await d.to(245 * SECOND + 635 * SECOND);
  assert.equal(saved(m).requests.length, 0);
  assert.equal(existsSync(join(m.dir, "requests", "CA-7K2M9Q")), false);
  assert.equal(logLines(m.dir).at(-1), "the serving session ended with code 137");
  assert.equal(d.sessions.started.length, 1);
  await d.stop();
});

test("a cancel while a session runs stops it the same way, and no new session starts", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "working", { cancel: true }));
  await d.to(245 * SECOND);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "stopping");
  assert.equal(logLines(m.dir).at(-1), "CA-7K2M9Q: a person cancelled it in Doable. Its session stops.");
  // The session learns it at its next call to Doable and ends.
  session.end(0);
  await d.to(250 * SECOND);
  assert.equal(saved(m).requests.length, 0);
  await d.to(20 * MINUTE);
  assert.equal(d.sessions.started.length, 1);
  assert.deepEqual(session.signals, []);
  await d.stop();
});

test("a cancel while the request waits for its answer, and one while it waits for a slot: the entry and its notes go, and no session starts", async (t) => {
  {
    const { m, d } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
    d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "needs_answer"));
    await d.to(5 * MINUTE);
    d.sessions.started[0].end(0);
    await d.to(5 * MINUTE + 5 * SECOND);
    assert.equal(entryOf(m, "CA-7K2M9Q").state, "waits_for_answer");
    d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "needs_answer", { cancel: true }));
    await d.to(5 * MINUTE + 35 * SECOND);
    assert.equal(saved(m).requests.length, 0);
    assert.equal(existsSync(join(m.dir, "requests", "CA-7K2M9Q")), false);
    assert.equal(logLines(m.dir).at(-1), "CA-7K2M9Q: a person cancelled it in Doable.");
    await d.stop();
  }
  {
    // A failed start: the request waits for a slot during the pause, and it is held after 240 s.
    const { m, d } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
    await d.to(15 * SECOND);
    d.sessions.started[0].end(1);
    await d.to(20 * SECOND);
    assert.equal(entryOf(m, "CA-7K2M9Q").state, "waits_for_slot");
    d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "working", { cancel: true }));
    await d.to(20 * SECOND + 240 * SECOND);
    assert.equal(saved(m).requests.length, 0);
    assert.equal(existsSync(join(m.dir, "requests", "CA-7K2M9Q")), false);
    await d.to(10 * MINUTE);
    assert.equal(d.sessions.started.length, 1);
    await d.stop();
  }
});

test("a 404 with Doable's detail ends the request at once, also after 503s, and the next wait opens", async (t) => {
  const { m, d } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  // A Doable server that restarts answers 503 while it loads its chats: a failed call, the request stays and waits for its
  // slot, and no wait opens.
  d.doable.answerHolds("CA-7K2M9Q", refused(503, "doable_unavailable: Doable loads its chats"));
  await d.to(5 * MINUTE);
  d.sessions.started[0].end(0);
  await d.to(5 * MINUTE + 5 * SECOND);
  const waits = d.doable.waits().length;
  await d.to(7 * MINUTE);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "waits_for_slot");
  assert.equal(d.doable.waits().length, waits);
  // Then it has loaded them, and no chat holds the request: the first 404 ends it, and a wait opens.
  d.doable.answerHolds("CA-7K2M9Q", refused(404, "not_found: no request CA-7K2M9Q"));
  await d.to(8 * MINUTE + 30 * SECOND);
  assert.equal(d.doable.holdsOf("CA-7K2M9Q").filter((call) => call.at - T0 > 7 * MINUTE).length, 1);
  assert.equal(saved(m).requests.length, 0);
  assert.equal(existsSync(join(m.dir, "requests", "CA-7K2M9Q")), false);
  assert.equal(logLines(m.dir).filter((line) => line.startsWith("CA-7K2M9Q:")).at(-1), "CA-7K2M9Q: Doable does not hold it any more (not_found: no request CA-7K2M9Q).");
  assert.ok(d.doable.waits().length > waits);
  assert.equal(d.sessions.started.length, 1);
  await d.stop();
});

test("a 404 on a request whose session runs stops that session", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  d.doable.answerHolds("CA-7K2M9Q", refused(404, "not_found: no request CA-7K2M9Q"));
  await d.to(5 * MINUTE);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "stopping");
  assert.equal(logLines(m.dir).filter((line) => line.startsWith("CA-7K2M9Q:")).at(-1), "CA-7K2M9Q: Doable does not hold it any more (not_found: no request CA-7K2M9Q). Its session stops.");
  session.end(0);
  await d.to(5 * MINUTE + 10 * SECOND);
  assert.equal(saved(m).requests.length, 0);
  await d.stop();
});

test("a 404 with no JSON detail is a failed call: the request stays, and the dispatcher tries again", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  d.doable.answerHolds("CA-7K2M9Q", { status: 404, json: null, why: null });
  await d.to(30 * MINUTE);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "running");
  assert.equal(saved(m).state, "doable_calls_fail");
  assert.equal(saved(m).state_detail, "404 with no code word");
  assert.deepEqual(session.signals, []);
  await d.stop();
});

test("Doable calls that fail are tried again after 5, 10, 20, 40, then 60 s; the sessions go on, and the first call that works ends the state", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  d.doable.answerHolds("CA-7K2M9Q", refused(503, "doable_unavailable: qa-backend restarts"));
  const first = 245 * SECOND;
  await d.to(first + 200 * SECOND);
  assert.deepEqual(
    d.doable.holdsOf("CA-7K2M9Q").slice(1).map((call) => call.at - T0 - first),
    [0, 5, 15, 35, 75, 135, 195].map((seconds) => seconds * SECOND),
  );
  assert.equal(saved(m).state, "doable_calls_fail");
  assert.equal(saved(m).state_detail, "503 doable_unavailable");
  const failLines = logLines(m.dir).filter((line) => line.startsWith("Doable calls fail"));
  assert.deepEqual(failLines, ["Doable calls fail (503 doable_unavailable): the dispatcher tries again after 5, 10, 20, 40, then each 60 seconds; the sessions go on."]);
  assert.deepEqual(session.signals, []);
  d.doable.answerHolds("CA-7K2M9Q", working("CA-7K2M9Q"));
  await d.to(first + 255 * SECOND);
  assert.equal(saved(m).state, "all_slots_busy");
  assert.equal(logLines(m.dir).at(-1), "Doable calls work again.");
  await d.stop();
});

test("a 401, 403 or 422 waits for a person for 30 minutes with no call; a 422 to a wait that carried the capability summary only drops the summary", async (t) => {
  {
    const m = machine(t, { capabilities: null, sessions: 2 });
    const d = dispatcherOf(m);
    // No summary file yet: the first wait carries none.
    d.doable.give(refused(422, "invalid_wait: wait_seconds must be 0 to 60"));
    await d.to(30 * MINUTE - 5 * SECOND);
    assert.equal(saved(m).state, "waits_for_person");
    assert.equal(saved(m).state_detail, "422 invalid_wait");
    assert.equal(d.doable.waits().length, 1);
    assert.match(logLines(m.dir).at(-2) + logLines(m.dir).at(-1), /Doable refused a call of the dispatcher \(422 invalid_wait: invalid_wait: wait_seconds must be 0 to 60\): a person must act\./);
    await d.to(30 * MINUTE);
    assert.equal(d.doable.waits().length, 2);
    await d.stop();
  }
  {
    const m = machine(t, { sessions: 2 });
    const d = dispatcherOf(m);
    d.doable.give(refused(422, "capabilities_refused: the summary holds a key"));
    await d.to(5 * SECOND);
    assert.equal(existsSync(join(m.dir, "capabilities.txt")), false);
    assert.deepEqual(
      d.doable.waits().map((call) => call.capabilities),
      [CAPABILITIES, null],
    );
    assert.equal(saved(m).state, "waits_for_requests");
    assert.equal(
      logLines(m.dir).at(-1),
      "Doable refused the capability summary (422 capabilities_refused: capabilities_refused: the summary holds a key): the dispatcher waits for requests without it, and its next start writes a new one.",
    );
    await d.stop();
  }
});

test("a tick that comes more than 30 s late: each request is held at once, and no wait opens for 45 s", async (t) => {
  const { m, d } = await withFirstSession(t, "CA-7K2M9Q");
  // The open wait gives nothing while the process is stopped. Its time awake grows too, so only the late tick shows it.
  assert.equal(d.doable.waits().length, 2);
  d.doable.give(waitAnswer());
  await d.late(31 * SECOND, { stopped: true });
  const wokeAt = d.clock.now();
  assert.equal(wokeAt, T0 + 41 * SECOND);
  assert.deepEqual(
    d.doable.holdsOf("CA-7K2M9Q").map((call) => call.at),
    [T0 + 5 * SECOND, wokeAt],
  );
  assert.equal(saved(m).state, "paused_after_sleep");
  assert.equal(logLines(m.dir).at(-1), "the computer slept (the dispatcher's tick came 31 seconds late): the dispatcher holds each request now, and waits 45 seconds before it waits for requests.");
  await d.to(wokeAt - T0 + 40 * SECOND);
  assert.equal(d.doable.waits().length, 2);
  await d.to(wokeAt - T0 + 45 * SECOND);
  assert.equal(d.doable.waits().length, 3);
  await d.stop();
});

test("a tick that comes 61 minutes late stops no session: the no-output clock counts time awake only", async (t) => {
  const { d, session } = await withFirstSession(t, "CA-7K2M9Q");
  await d.late(61 * MINUTE);
  const wokeAt = d.clock.now();
  assert.deepEqual(session.signals, []);
  await d.to(wokeAt - T0 + 59 * MINUTE);
  assert.deepEqual(session.signals, []);
  await d.to(wokeAt - T0 + 60 * MINUTE);
  assert.deepEqual(session.signals, ["SIGTERM"]);
  await d.stop();
});

test("a sleep while a hold waits for Doable's answer is seen at the next tick: no session is stopped, and each request is held at once", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q");
  // The hold 240 s after the first one is in flight when the computer sleeps for 61 minutes. The tick after it comes on
  // time, so only the time awake shows the sleep.
  let slept = false;
  d.doable.answerHolds("CA-7K2M9Q", () => {
    if (!slept) {
      slept = true;
      d.clock.sleepNow(61 * MINUTE);
    }
    return working("CA-7K2M9Q");
  });
  await d.to(245 * SECOND + 61 * MINUTE + 5 * SECOND);
  const wokeAt = T0 + 245 * SECOND + 61 * MINUTE + 5 * SECOND;
  assert.equal(logLines(m.dir).at(-1), "the computer slept (the dispatcher's tick came 3660 seconds late): the dispatcher holds each request now, and waits 45 seconds before it waits for requests.");
  await d.to(wokeAt - T0 + 5 * SECOND);
  assert.deepEqual(session.signals, []);
  assert.equal(saved(m).state, "paused_after_sleep");
  assert.equal(d.doable.holdsOf("CA-7K2M9Q").filter((call) => call.at === wokeAt).length, 1);
  await d.stop();
});

for (const code of [1, 0]) {
  test(`a session that ends with code ${code} in less than a minute and leaves its request working is a failed start: no wait and no session start for 300 s`, async (t) => {
    const { m, d } = await withFirstSession(t, "CA-7K2M9Q");
    d.doable.give(waitAnswer());
    await d.to(15 * SECOND);
    const waits = d.doable.waits().length;
    d.sessions.started[0].end(code);
    await d.to(20 * SECOND);
    assert.equal(saved(m).state, "paused_after_failed_start");
    assert.equal(logLines(m.dir).at(-1), "a session ended in less than a minute and left its request working: no session starts and no wait opens for 5 minutes.");
    await d.to(20 * SECOND + 295 * SECOND);
    assert.equal(d.sessions.started.length, 1);
    assert.equal(d.doable.waits().length, waits);
    // After the pause, the request gets its slot before a new wait.
    await d.to(20 * SECOND + 300 * SECOND);
    assert.equal(d.sessions.started.length, 2);
    assert.deepEqual(
      (({ why, start }) => ({ why, start }))(markers(m.dir).at(-1)),
      { why: "again", start: 2 },
    );
    await d.stop();
  });
}

test("a session that ran a minute or more is no failed start", async (t) => {
  const { m, d } = await withFirstSession(t, "CA-7K2M9Q");
  await d.to(65 * SECOND);
  d.sessions.started[0].end(1);
  await d.to(70 * SECOND);
  assert.equal(d.sessions.started.length, 2);
  assert.notEqual(saved(m).state, "paused_after_failed_start");
  await d.stop();
});

// A newer release of the plugin that Claude Code installs: its service script's write-start-script writes a file that
// the test reads.
function newRelease(m) {
  const installPath = join(m.base, "cache", "doable-code-context", "9.0.0");
  mkdirSync(join(installPath, "scripts"), { recursive: true });
  writeFileSync(
    join(installPath, "scripts", "code-agent-service.mjs"),
    'import { writeFileSync } from "node:fs";\nwriteFileSync(`${process.argv[4]}/run.sh.written`, `${process.argv.slice(2).join(" ")}\\n`);\n',
  );
  const list = join(m.base, "plugin-list.json");
  writeFileSync(list, JSON.stringify([{ id: "doable-code-context@doable", version: "9.0.0", scope: "user", enabled: true, installPath }]));
  writeClaude(m.claude, { list });
}

test("Doable asks for a newer plugin: no new wait, the sessions go on, and when none runs the dispatcher updates the plugin and ends with code 3", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { update: { plugin: "doable-code-context@doable", scope: "user" } });
  newRelease(m);
  assert.equal(d.doable.waits().length, 2);
  d.doable.give(waitAnswer({ update: { version: "9.0.0" } }));
  await d.to(2 * MINUTE);
  assert.equal(saved(m).state, "drains_for_update");
  assert.equal(d.doable.waits().length, 2);
  assert.deepEqual(session.signals, []);
  assert.equal(readFileSync(join(m.dir, "update-asked"), "utf8"), "9.0.0\n");
  assert.deepEqual(logLines(m.dir).slice(-2), [
    `Doable asked for the plugin 9.0.0; this release is ${RELEASE}.`,
    "The dispatcher takes no new request; when no session runs and no request waits for a slot, it updates the plugin or says that a person must.",
  ]);
  d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "done"));
  session.end(0);
  await d.to(3 * MINUTE);
  assert.deepEqual(d.outcome(), { code: 3 });
  assert.equal(readFileSync(join(m.dir, "run.sh.written"), "utf8"), `write-start-script --dir ${m.dir}\n`);
  assert.equal(logLines(m.dir).at(-1), "the dispatcher ends: the new release's start script starts the new dispatcher.");
  assert.ok(logLines(m.dir).includes("self-update: doable-code-context@doable went from 0.7.0 to 9.0.0: the new release writes the start script again.".replace("0.7.0", RELEASE)));
  assert.equal(d.sessions.started.length, 1);
});

test("Doable asks for a newer plugin with self-update off: when no session runs, the line, the state waits_for_person, and the next wait after 30 minutes", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { autoUpdate: false });
  d.doable.give(waitAnswer({ update: { version: "9.0.0" } }));
  await d.to(15 * MINUTE);
  assert.equal(saved(m).state, "drains_for_update");
  d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "done"));
  session.end(0);
  const endedAt = 15 * MINUTE + 5 * SECOND;
  await d.to(endedAt);
  assert.equal(saved(m).state, "waits_for_person");
  assert.equal(saved(m).state_detail, "a person must update the plugin to 9.0.0");
  assert.equal(
    logLines(m.dir).at(-1),
    'Self-update is off: a person must update the plugin to 9.0.0, then run stop and start (README, "Self-update"). Until then, the context agent takes no new request; the next wait for requests is in 30 minutes.',
  );
  assert.equal(d.doable.waits().length, 2);
  await d.to(endedAt + 30 * MINUTE - 5 * SECOND);
  assert.equal(d.doable.waits().length, 2);
  await d.to(endedAt + 30 * MINUTE);
  assert.equal(d.doable.waits().length, 3);
  assert.equal(d.outcome(), null);
  await d.stop();
});

test("Doable asks for another effort: config.json gets it and the next session runs at it; the same ask again waits for a person", async (t) => {
  const m = machine(t);
  const d = dispatcherOf(m);
  d.doable.give(waitAnswer({ restart: { effort: "high" } }));
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(10 * SECOND);
  assert.equal(JSON.parse(readFileSync(join(m.dir, "config.json"), "utf8")).effort, "high");
  assert.deepEqual(
    d.doable.waits().map((call) => call.effort),
    ["xhigh", "high", "high"],
  );
  const [session] = d.sessions.started;
  assert.deepEqual(session.args, sessionLine(["--effort", "high"], sessionIdOf(session)));
  assert.equal(session.env.DOABLE_CODE_AGENT_EFFORT, "high");
  assert.ok(logLines(m.dir).includes("Doable asked for the effort high: the next sessions run at it."));
  assert.deepEqual(session.signals, []);
  d.doable.give(waitAnswer({ restart: { effort: "high" } }));
  await d.to(15 * SECOND);
  assert.equal(saved(m).state, "waits_for_person");
  assert.equal(
    logLines(m.dir).at(-1),
    'Doable asked again for the effort high, at which the dispatcher already runs: the next wait for requests is in 30 minutes. If service.log says this again, tell the Doable team (README, "Effort").',
  );
  await d.to(15 * SECOND + 30 * MINUTE - 5 * SECOND);
  assert.equal(d.doable.waits().length, 3);
  await d.to(15 * SECOND + 30 * MINUTE);
  assert.equal(d.doable.waits().length, 4);
  await d.stop();
});

test("Doable asks for 3 sessions in place of 2, then for 1: the next request gets a third session, no session ends, and no new one starts above the number", async (t) => {
  const [a, b, c] = ["CA-7K2M9Q", "CA-8K2M9Q", "CA-9K2M9Q"];
  const { m, d } = await withFirstSession(t, a);
  const sessionsOfConfig = () => JSON.parse(readFileSync(join(m.dir, "config.json"), "utf8")).sessions;
  const slots = () => d.sessions.started.map((session) => session.env.DOABLE_CODE_AGENT_SESSION);
  // Doable gives the new number next to a request: both sessions run, and a third slot is free for the next request.
  d.doable.give(waitAnswer({ sessions: 3, request: { id: b, status: "working", machine: MACHINE, cancel_requested: false } }));
  await d.to(10 * SECOND);
  assert.deepEqual(slots(), ["1", "2"]);
  assert.equal(sessionsOfConfig(), 3);
  assert.deepEqual(d.doable.waits().map((call) => call.sessions), [2, 2, 3]);
  d.doable.give(requestGiven(c));
  await d.to(15 * SECOND);
  assert.deepEqual(slots(), ["1", "2", "3"]);
  assert.deepEqual([a, b, c].map((id) => entryOf(m, id).state), ["running", "running", "running"]);

  // The first session asks a question and ends, so a wait opens: its answer asks for one session.
  d.doable.answerHolds(a, stateOf(a, "needs_answer"));
  d.sessions.started[0].end(0);
  await d.to(20 * SECOND);
  d.doable.give(waitAnswer({ sessions: 1 }));
  await d.to(25 * SECOND);
  assert.equal(sessionsOfConfig(), 1);
  assert.deepEqual([entryOf(m, b).state, entryOf(m, c).state, saved(m).state], ["running", "running", "all_slots_busy"]);
  // The question gets its answer: slot 1 has no session, but two run, then one: the request gets its session only when
  // none runs.
  d.doable.answerHolds(a, working(a));
  for (const [index, id] of [[1, b], [2, c]]) {
    await d.to((index + 1) * MINUTE);
    assert.equal(d.sessions.started.length, 3);
    assert.equal(entryOf(m, a).state, "waits_for_slot");
    d.doable.answerHolds(id, stateOf(id, "done"));
    d.sessions.started[index].end(0);
  }
  await d.to(3 * MINUTE + 5 * SECOND);
  assert.deepEqual(slots(), ["1", "2", "3", "1"]);
  assert.equal(d.doable.waits().length, 4);
  assert.deepEqual(d.sessions.started.flatMap((session) => session.signals), []);
  assert.deepEqual(
    logLines(m.dir).filter((line) => line.startsWith("Doable asked")),
    [
      "Doable asked for 3 sessions at the same time (Settings > Context agent) in place of 2: the dispatcher runs up to 3 from now, and no session ends.",
      "Doable asked for 1 session at the same time (Settings > Context agent) in place of 3: the dispatcher runs up to 1 from now, and no session ends.",
    ],
  );
  await d.stop();
});

test("a number of sessions that this release does not know: one line, the dispatcher keeps its own number and still takes requests; no number, or its own, changes nothing", async (t) => {
  const m = machine(t);
  const config = readFileSync(join(m.dir, "config.json"), "utf8");
  const d = dispatcherOf(m);
  // The answer of a Doable MCP that does not know the number, then this machine's own number.
  d.doable.give(waitAnswer());
  await d.to(5 * SECOND);
  d.doable.give(waitAnswer({ sessions: 2 }));
  await d.to(10 * SECOND);
  assert.ok(!logLines(m.dir).some((line) => line.startsWith("Doable asked")));
  d.doable.give(waitAnswer({ sessions: 8 }));
  await d.to(15 * SECOND);
  d.doable.give(waitAnswer({ sessions: 8, request: { id: "CA-7K2M9Q", status: "working", machine: MACHINE, cancel_requested: false } }));
  await d.to(20 * SECOND);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "running");
  assert.deepEqual(d.doable.waits().map((call) => call.sessions), [2, 2, 2, 2, 2]);
  assert.equal(readFileSync(join(m.dir, "config.json"), "utf8"), config);
  assert.deepEqual(
    logLines(m.dir).filter((line) => line.startsWith("Doable asked")),
    [`Doable asked for 8 sessions at the same time, which this plugin (${RELEASE}) does not know: the dispatcher goes on with 2. Update the plugin (README, "Self-update").`],
  );
  await d.stop();
});

test("the tokens of each session that ended go to usage.jsonl: the newest result event's, over all its models; a session with no result event adds no line, and lines older than 8 days go", async (t) => {
  const day = 24 * 60 * MINUTE;
  const line = (age, id) => ({ at: new Date(T0 - age).toISOString(), session_id: id, input: 1, output: 1, cache_read: 1, cache_write: 1 });
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q");
  writeFileSync(join(m.dir, "usage.jsonl"), [line(8 * day, "old"), line(7 * day, "kept")].map((one) => `${JSON.stringify(one)}\n`).join(""));
  const id = sessionIdOf(session);
  // Two turns of the session (the second count holds the first), then a tool's output that quotes another session's event.
  appendFileSync(session.logFile, resultEvent(id, { opus: [10, 20, 3000, 400] }));
  appendFileSync(session.logFile, resultEvent(id, { opus: [12, 25, 5000, 600], haiku: [100, 7, 0, 50] }));
  appendFileSync(session.logFile, `${JSON.stringify({ type: "user", session_id: id, tool_use_result: resultEvent("another", { opus: [9, 9, 9, 9] }) })}\n`);
  await d.to(2 * MINUTE);
  session.end(0);
  await d.to(2 * MINUTE + 5 * SECOND);
  const expected = [line(7 * day, "kept"), { at: new Date(T0 + 2 * MINUTE + 5 * SECOND).toISOString(), session_id: id, seat: "default", input: 112, output: 32, cache_read: 5000, cache_write: 650 }];
  assert.deepEqual(usageLines(m), expected);
  assert.equal(statSync(join(m.dir, "usage.jsonl")).mode & 0o777, 0o600);
  // The next session is stopped before its end: its output has no result event.
  const next = d.sessions.started.at(-1);
  assert.notEqual(sessionIdOf(next), id);
  appendFileSync(next.logFile, `${JSON.stringify({ type: "assistant", session_id: sessionIdOf(next) })}\n`);
  next.end(null, "SIGTERM");
  await d.to(4 * MINUTE);
  assert.match(logLines(m.dir).join("\n"), /the serving session ended with code 143/);
  assert.deepEqual(usageLines(m), expected);
  await d.stop();
});

test("service work: the file as it came and one service session; no second one while it runs", async (t) => {
  const m = machine(t);
  const d = dispatcherOf(m);
  const work = { services: [{ id: "vpn", label: "Office VPN" }], note: "Check the VPN, then report it." };
  d.doable.give(waitAnswer({ service_work: work }));
  await d.to(5 * SECOND);
  assert.equal(readFileSync(join(m.dir, "service-work.json"), "utf8"), `${JSON.stringify(work, null, 2)}\n`);
  assert.equal(d.sessions.started.length, 1);
  const [session] = d.sessions.started;
  assert.equal(
    session.prompt,
    [
      `The dispatcher of the context agent "${MACHINE}" started this session for service work that Doable asked for.\nService work file: ${join(m.dir, "service-work.json")}\nDo this work with the \`doable-code-agent\` skill, then end the session.`,
      STANDING,
      PROMPT,
    ].join("\n\n"),
  );
  assert.deepEqual(markers(m.dir), [{ type: "doable_dispatch", session: 1, session_id: sessionIdOf(session), work: "service_work", seat: "default", at: new Date(T0 + 5 * SECOND).toISOString() }]);
  assert.deepEqual(saved(m).other_work, { work: "service_work", session: 1, session_id: sessionIdOf(session), pid: session.pid, seat: "default" });
  d.doable.give(waitAnswer({ service_work: work }));
  await d.to(10 * SECOND);
  assert.equal(d.sessions.started.length, 1);
  session.end(0);
  await d.to(15 * SECOND);
  assert.equal(saved(m).other_work, null);
  await d.stop();
});

test("with no capability summary, a summary session starts with the first wait; the summary goes in one wait, and again after capabilities_missing", async (t) => {
  const m = machine(t, { capabilities: null });
  const d = dispatcherOf(m);
  await d.to(0);
  assert.equal(d.sessions.started.length, 1);
  const [session] = d.sessions.started;
  assert.equal(
    session.prompt,
    [
      `The dispatcher of the context agent "${MACHINE}" started this session to write this machine's capability summary.\nCapability summary file: ${join(m.dir, "capabilities.txt")}\nWrite the summary with the \`doable-code-agent\` skill, then end the session.`,
      STANDING,
      PROMPT,
    ].join("\n\n"),
  );
  assert.equal(markers(m.dir)[0].work, "capability_summary");
  // A work session has its slot too: the bundled .mcp.json sends it as X-Doable-Context-Agent-Session, and Doable MCP
  // gives such a session no asking tool and no wait.
  assert.equal(session.env.DOABLE_CODE_AGENT_SESSION, "1");
  assert.deepEqual(d.doable.waits(), [{ route: "wait", at: T0, waitSeconds: 0, capabilities: null, effort: "xhigh", sessions: 2, planLimitUntil: null }]);
  writeFileSync(join(m.dir, "capabilities.txt"), `${CAPABILITIES}\n`);
  session.end(0);
  await d.to(5 * SECOND);
  for (const answer of [waitAnswer(), waitAnswer(), waitAnswer({ capabilities_missing: true }), waitAnswer()]) {
    d.doable.give(answer);
    await d.to(d.clock.now() - T0 + 5 * SECOND);
  }
  // The wait after the summary session carries it, the next one does not, and the one after the answer that says that
  // Doable misses it carries it again.
  assert.deepEqual(
    d.doable.waits().map((call) => call.capabilities),
    [null, CAPABILITIES, null, CAPABILITIES, null],
  );
  await d.stop();
});

test("a summary session that writes no usable summary: one line, and no summary until the next start", async (t) => {
  const m = machine(t, { capabilities: null });
  const d = dispatcherOf(m);
  await d.to(0);
  writeFileSync(join(m.dir, "capabilities.txt"), `${"x".repeat(601)}\n`);
  d.sessions.started[0].end(0);
  await d.to(5 * SECOND);
  assert.equal(logLines(m.dir).at(-1), "the capability summary session ended with no usable capabilities.txt (1 to 600 characters): Doable gets no summary until the dispatcher's next start.");
  d.doable.give(waitAnswer({ capabilities_missing: true }));
  await d.to(10 * SECOND);
  assert.deepEqual(
    d.doable.waits().map((call) => call.capabilities),
    [null, null],
  );
  assert.equal(d.sessions.started.length, 1);
  await d.stop();
});

// A process whose command line holds `words`, as `ps -ww -o command=` shows it: a session that an earlier dispatcher
// started, or a loop of plugin 0.7.0. The test ends it.
function liveProcess(t, words) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...words], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return child;
}

async function ended(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((done) => child.once("exit", done));
}

test("a dispatcher's start takes over the sessions that still run, by pid or by session id, and handles a session that ended as ended", async (t) => {
  const m = machine(t, { sessions: 3 });
  const [liveId, deadId, startingId] = [randomUUID(), randomUUID(), randomUUID()];
  const live = liveProcess(t, ["--session-id", liveId]);
  const starting = liveProcess(t, ["--session-id", startingId]);
  const earlier = new Date(T0 - 10 * MINUTE).toISOString();
  const entry = (request_id, state, session, session_id, pid, starts) => ({
    request_id,
    state,
    session,
    session_id,
    pid,
    starts,
    why: "new",
    claimed_at: earlier,
    session_started_at: starts === 0 ? null : earlier,
    last_hold_at: earlier,
  });
  writeFileSync(
    join(m.dir, "dispatcher.json"),
    JSON.stringify({
      format: 1,
      plugin: RELEASE,
      pid: 1,
      started_at: earlier,
      state: "all_slots_busy",
      state_since: earlier,
      state_detail: null,
      last_wait: null,
      requests: [
        entry("CA-AAAAA1", "running", 1, liveId, live.pid, 1),
        // Its pid runs another program now (this test's).
        entry("CA-BBBBB2", "running", 2, deadId, process.pid, 1),
        // The dispatcher ended before it wrote the session's pid.
        entry("CA-CCCCC3", "starting", 3, startingId, null, 0),
      ],
      other_work: null,
    }),
  );
  mkdirSync(join(m.dir, "requests", "CA-BBBBB2"), { recursive: true });
  mkdirSync(join(m.dir, "requests", "CA-GONE99"), { recursive: true });
  // The ended session gave its tokens while no dispatcher ran. The log of the one that runs holds an earlier session's.
  writeFileSync(join(m.dir, "session.jsonl"), resultEvent(randomUUID(), { opus: [9, 9, 9, 9] }));
  // The ended one's output is larger than the longest text that Node can hold (a file with a hole, so it takes no space).
  mkdirSync(join(m.dir, "sessions", "2"), { recursive: true });
  const deadLog = join(m.dir, "sessions", "2", "session.jsonl");
  writeFileSync(deadLog, "");
  truncateSync(deadLog, 600 * 1024 * 1024);
  appendFileSync(deadLog, `\n${resultEvent(deadId, { opus: [1, 2, 3, 4] })}`);
  const d = dispatcherOf(m);
  await d.to(0);
  assert.deepEqual(
    (({ state, pid, starts }) => ({ state, pid, starts }))(entryOf(m, "CA-AAAAA1")),
    { state: "running", pid: live.pid, starts: 1 },
  );
  assert.deepEqual(
    (({ state, pid, starts }) => ({ state, pid, starts }))(entryOf(m, "CA-CCCCC3")),
    { state: "running", pid: starting.pid, starts: 1 },
  );
  // Each request is held at the first tick.
  for (const id of ["CA-AAAAA1", "CA-BBBBB2", "CA-CCCCC3"]) assert.equal(d.doable.holdsOf(id).length, 1, id);
  // The ended one gets a new session in its free slot, with `again`.
  assert.equal(d.sessions.started.length, 1);
  assert.deepEqual(logLines(join(m.dir, "sessions", "2"))[0], "the serving session ended, exit code not known");
  assert.equal(d.sessions.started[0].prompt, requestPrompt(m, "CA-BBBBB2", whyAgain(2)));
  assert.equal(entryOf(m, "CA-BBBBB2").session, 2);
  // The entries that plugin 0.8.6 wrote have no seat: their sessions ran on `default`.
  const deadTokens = { at: new Date(T0).toISOString(), session_id: deadId, seat: "default", input: 1, output: 2, cache_read: 3, cache_write: 4 };
  assert.deepEqual(usageLines(m), [deadTokens]);
  // A notes folder of a request that left dispatcher.json is deleted.
  assert.equal(existsSync(join(m.dir, "requests", "CA-GONE99")), false);
  assert.ok(existsSync(join(m.dir, "requests", "CA-BBBBB2")));
  // The session that the dispatcher took over ends: the dispatcher sees it by ps, with no exit code.
  live.kill("SIGTERM");
  await ended(live);
  await d.to(5 * SECOND);
  assert.equal(logLines(m.dir).at(-3), "the serving session ended, exit code not known");
  assert.equal(d.sessions.started.length, 2);
  assert.equal(d.sessions.started[1].prompt, requestPrompt(m, "CA-AAAAA1", whyAgain(2)));
  // It ended with no result event: the earlier session's tokens are not its own.
  assert.deepEqual(usageLines(m), [deadTokens]);
  await d.stop();
});

test("a dispatcher's start ends as failed a request that waits for a slot after its third start, and starts no fourth session", async (t) => {
  // The dispatcher before this one ended (a stop, a reboot) after the request's third session ended and before Doable
  // took the failed call, for example while calls to Doable failed. A request whose third session ended before a start
  // that is still in its first start is the contrast: it gets its second session.
  const m = machine(t, { sessions: 2 });
  const earlier = new Date(T0 - 10 * MINUTE).toISOString();
  const entry = (request_id, starts) => ({
    request_id,
    state: "waits_for_slot",
    session: null,
    session_id: null,
    pid: null,
    starts,
    why: "again",
    claimed_at: earlier,
    session_started_at: earlier,
    last_hold_at: earlier,
  });
  writeFileSync(
    join(m.dir, "dispatcher.json"),
    JSON.stringify({
      format: 1,
      plugin: RELEASE,
      pid: 1,
      started_at: earlier,
      state: "doable_calls_fail",
      state_since: earlier,
      state_detail: "no answer (ECONNREFUSED)",
      last_wait: null,
      requests: [entry("CA-AAAAA1", 3), entry("CA-BBBBB2", 1)],
      other_work: null,
    }),
  );
  mkdirSync(join(m.dir, "requests", "CA-AAAAA1"), { recursive: true });
  const d = dispatcherOf(m);
  await d.to(5 * SECOND);
  assert.deepEqual(
    d.doable.calls.filter((call) => call.route === "failed").map((call) => [call.id, call.summary]),
    [["CA-AAAAA1", failedSummaryOf(3)]],
  );
  assert.deepEqual(
    d.sessions.started.map((session) => session.prompt),
    [requestPrompt(m, "CA-BBBBB2", whyAgain(2))],
  );
  assert.equal(entryOf(m, "CA-AAAAA1"), undefined);
  assert.equal(existsSync(join(m.dir, "requests", "CA-AAAAA1")), false);
  await d.stop();
});

test("a session with no output for 60 minutes is stopped and handled as ended; output resets the clock", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  await d.to(5 * SECOND + 50 * MINUTE);
  appendFileSync(join(m.dir, "session.jsonl"), '{"type":"assistant"}\n');
  // The next tick sees the new output.
  const seenAt = 5 * SECOND + 50 * MINUTE + 5 * SECOND;
  await d.to(seenAt + 60 * MINUTE - 5 * SECOND);
  assert.deepEqual(session.signals, []);
  await d.to(seenAt + 60 * MINUTE);
  assert.deepEqual(session.signals, ["SIGTERM"]);
  assert.equal(logLines(m.dir).at(-1), "the session of CA-7K2M9Q wrote no output for 60 minutes: the dispatcher stops it.");
  session.end(null, "SIGTERM");
  await d.to(seenAt + 60 * MINUTE + 5 * SECOND);
  assert.equal(d.sessions.started.length, 2);
  assert.ok(logLines(m.dir).includes("the serving session ended with code 143"));
  assert.equal(d.sessions.started[1].prompt, requestPrompt(m, "CA-7K2M9Q", whyAgain(2)));
  await d.stop();
});

// A session's init line as Claude Code 2.1.345 writes it (`claude -p --output-format stream-json --verbose`), with only
// the parts that the dispatcher reads: its tools, and its MCP servers with their states. The plugin's server has the
// name `plugin:doable-code-context:doable`, also from a development folder (--plugin-dir).
const PLUGIN_SERVER = "plugin:doable-code-context:doable";
const PLUGIN = "mcp__plugin_doable-code-context_doable__";
const initLine = ({ servers, tools }) => `${JSON.stringify({ type: "system", subtype: "init", permissionMode: "bypassPermissions", tools, mcp_servers: servers })}\n`;

for (const { what, servers, tools, why } of [
  {
    what: "another Doable MCP server of the person's settings took the plugin server's place",
    servers: [{ name: "doable", status: "connected", source: "user" }],
    tools: ["Bash", "mcp__doable__update_context_agent_request"],
    why: 'its init line does not list that server. Remove a Doable MCP server of your Claude Code settings that has the plugin server\'s address (README, "With nobody at the terminal")',
  },
  {
    what: "the plugin's server is connected with no update_code_agent_request",
    servers: [{ name: PLUGIN_SERVER, status: "connected", source: "plugin" }],
    tools: ["Bash", `${PLUGIN}read_context_agent_mail`],
    why: 'its init line lists that server as "connected". Check the key in the machine\'s env file and the plugin\'s release',
  },
  {
    // A Doable MCP older than this release gives the tools only under their old names.
    what: "the plugin's server gives only the old name update_code_agent_request",
    servers: [{ name: PLUGIN_SERVER, status: "connected", source: "plugin" }],
    tools: ["Bash", `${PLUGIN}wait_for_code_agent_request`, `${PLUGIN}update_code_agent_request`],
    why: 'its init line lists that server as "connected". Check the key in the machine\'s env file and the plugin\'s release',
  },
]) {
  test(`a session with no plugin update_code_agent_request (${what}): the dispatcher takes no new request and waits for a person`, async (t) => {
    const { m, d } = await withFirstSession(t, "CA-7K2M9Q");
    d.doable.give(waitAnswer());
    appendFileSync(join(m.dir, "session.jsonl"), initLine({ servers, tools }));
    await d.to(10 * SECOND);
    assert.equal(saved(m).state, "waits_for_person");
    assert.equal(saved(m).state_detail, `the session in slot 1 has no ${PLUGIN}update_context_agent_request`);
    assert.equal(
      logLines(m.dir).at(-1),
      `the session in slot 1 has no update_context_agent_request of the plugin's Doable MCP server, so it cannot serve a request: the dispatcher takes no new request. ${why}, then run stop and start. The next try is in 30 minutes.`,
    );
    // No new wait after the answer of the second one.
    assert.equal(d.doable.waits().length, 2);
    await d.to(20 * MINUTE);
    assert.equal(d.doable.waits().length, 2);
    await d.stop();
  });
}

test("the dispatcher keeps the init line of each seat's last session in dispatcher.json, says in service.log once when an added seat's start differs from default's and once when it no longer does, and a new dispatcher restores it with no line", async (t) => {
  const m = machine(t, { sessions: 2, seats: ["bot2"] });
  const d = dispatcherOf(m);
  const plugin = { name: PLUGIN_SERVER, status: "connected", source: "plugin" };
  const wiki = { name: "wiki", status: "connected", source: "user" };
  const init = (servers, tools) => initLine({ servers, tools: ["Bash", `${PLUGIN}update_context_agent_request`, ...tools] });
  // The lines of service.log that name the seat bot2: only those of its init.
  const seatLines = () => logLines(m.dir).filter((line) => line.split(/[\s(),;:.]+/).includes("bot2"));
  d.doable.give(requestGiven("CA-AAAAA1"));
  await d.to(5 * SECOND);
  appendFileSync(d.sessions.started[0].logFile, init([plugin, wiki], ["mcp__claude-in-chrome__navigate"]));
  d.doable.give(requestGiven("CA-AAAAA2"));
  await d.to(10 * SECOND);
  assert.equal(entryOf(m, "CA-AAAAA2").seat, "bot2");
  // bot2's session starts with no server wiki and no Claude in Chrome.
  appendFileSync(d.sessions.started[1].logFile, init([plugin], []));
  await d.to(15 * SECOND);
  const inits = () => Object.fromEntries(saved(m).seats.map((seat) => [seat.name, seat.init]));
  assert.deepEqual(inits().default.digest.mcp_servers, [
    { name: PLUGIN_SERVER, status: "connected" },
    { name: "wiki", status: "connected" },
  ]);
  assert.deepEqual([inits().default.digest.browser, inits().bot2.digest.browser], [true, false]);
  assert.ok(Number.isFinite(Date.parse(inits().bot2.at)));
  assert.equal(seatLines().length, 1, logLines(m.dir).join("\n"));
  assert.ok(seatLines()[0].includes("wiki"), seatLines()[0]);

  // bot2's next session starts as default's did: one more line, which names nothing that differs.
  d.doable.answerHolds("CA-AAAAA2", stateOf("CA-AAAAA2", "done"));
  d.sessions.started[1].end(0);
  d.doable.give(requestGiven("CA-AAAAA3"));
  await d.to(60 * SECOND);
  assert.equal(entryOf(m, "CA-AAAAA3").seat, "bot2");
  appendFileSync(d.sessions.started[2].logFile, init([plugin, wiki], ["mcp__claude-in-chrome__navigate"]));
  await d.to(65 * SECOND);
  assert.equal(seatLines().length, 2, logLines(m.dir).join("\n"));
  assert.ok(!seatLines()[1].includes("wiki"), seatLines()[1]);
  const kept = inits();
  await d.stop();

  // A new dispatcher restores both digests, and says nothing again.
  const again = dispatcherOf(m);
  await again.to(5 * SECOND);
  assert.deepEqual(inits(), kept);
  assert.equal(seatLines().length, 2, logLines(m.dir).join("\n"));
  await again.stop();
});

test("a session whose plugin server still connects at its start (pending, as just after a wake from a sleep): no person wait, no line, and the dispatcher goes on waiting for requests", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q");
  d.doable.give(waitAnswer());
  const lines = logLines(m.dir).length;
  appendFileSync(join(m.dir, "session.jsonl"), initLine({ servers: [{ name: PLUGIN_SERVER, status: "pending", source: "plugin" }], tools: ["Bash", "Read"] }));
  await d.to(10 * SECOND);
  assert.equal(saved(m).state, "waits_for_requests");
  assert.equal(logLines(m.dir).length, lines);
  // A third wait opened after the answer of the second one, and the next answer opens a fourth.
  assert.equal(d.doable.waits().length, 3);
  d.doable.give(waitAnswer());
  await d.to(15 * SECOND);
  assert.equal(d.doable.waits().length, 4);
  assert.deepEqual(session.signals, []);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "running");
  await d.stop();
});

test("a session whose plugin server could not connect at its start (failed): one line, no person wait, and its end goes the way of each session's end", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q");
  d.doable.give(waitAnswer());
  appendFileSync(join(m.dir, "session.jsonl"), initLine({ servers: [{ name: PLUGIN_SERVER, status: "failed", source: "plugin" }], tools: ["Bash", "Read"] }));
  await d.to(10 * SECOND);
  assert.equal(saved(m).state, "waits_for_requests");
  assert.equal(
    logLines(m.dir).at(-1),
    "the session of CA-7K2M9Q in slot 1 could not connect to the plugin's Doable MCP server at its start, so it cannot call Doable. The dispatcher handles its end as the end of any other session.",
  );
  assert.equal(d.doable.waits().length, 3);
  // The session finds no update_context_agent_request and ends in less than a minute: a failed start, then a new session.
  await d.to(15 * SECOND);
  session.end(0);
  await d.to(20 * SECOND);
  assert.equal(saved(m).state, "paused_after_failed_start");
  await d.to(20 * SECOND + 300 * SECOND);
  assert.equal(d.sessions.started.length, 2);
  assert.deepEqual(
    (({ why, start }) => ({ why, start }))(markers(m.dir).at(-1)),
    { why: "again", start: 2 },
  );
  assert.equal(logLines(m.dir).filter((line) => line.includes("could not connect to the plugin's Doable MCP server")).length, 1);
  assert.ok(!logLines(m.dir).some((line) => line.includes("has no update_context_agent_request")));
  await d.stop();
});

test("a dispatcher whose config.json an older release wrote (no effort, sessions, page or pagePort) starts and opens its wait at the effort xhigh, with two slots", async (t) => {
  const m = machine(t);
  const { effort: _effort, sessions: _sessions, page: _page, pagePort: _pagePort, ...older } = m.config;
  writeFileSync(join(m.dir, "config.json"), `${JSON.stringify(older, null, 2)}\n`);
  const d = dispatcherOf(m);
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(5 * SECOND);
  assert.deepEqual(d.doable.waits()[0], { route: "wait", at: T0, waitSeconds: 0, capabilities: CAPABILITIES, effort: "xhigh", sessions: 2, planLimitUntil: null });
  const [session] = d.sessions.started;
  assert.deepEqual(session.args, sessionLine(["--effort", "xhigh"], sessionIdOf(session)));
  assert.equal(logLines(m.dir).at(-1), "the session runs at the effort xhigh");
  // The second slot is free: a second wait opens.
  assert.equal(d.doable.waits().length, 2);
  assert.equal(await d.stop(), 0);
});

test("dispatcher.json is readable only by its owner and holds no request text and no key", async (t) => {
  const m = machine(t);
  const d = dispatcherOf(m);
  d.doable.give(waitAnswer({ request: { id: "CA-7K2M9Q", status: "working", machine: MACHINE, cancel_requested: false, text: "Check the sign-up flow of build 512" } }));
  await d.to(5 * SECOND);
  assert.equal(statSync(join(m.dir, "dispatcher.json")).mode & 0o777, 0o600);
  const text = readFileSync(join(m.dir, "dispatcher.json"), "utf8");
  assert.ok(!text.includes("sign-up flow"), text);
  assert.ok(!text.includes(KEY), text);
  assert.deepEqual(Object.keys(saved(m)), ["format", "plugin", "pid", "started_at", "state", "state_since", "state_detail", "last_wait", "requests", "other_work", "seats", "takes_plan_limit"]);
  assert.deepEqual(saved(m).last_wait, { at: new Date(T0 + 5 * SECOND).toISOString(), status: 200, code_word: null });
  await d.stop();
});

test("a slot with a live session loop of plugin 0.7.0 is busy until that loop ends", async (t) => {
  const m = machine(t, { sessions: 2 });
  const slot2 = join(m.dir, "sessions", "2");
  mkdirSync(slot2, { recursive: true });
  const loop = liveProcess(t, [join(m.dir, "run.sh"), "--session", "2"]);
  writeFileSync(join(slot2, "loop.pid"), `${loop.pid}\n`);
  const d = dispatcherOf(m);
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(2 * MINUTE);
  assert.equal(d.sessions.started[0].env.DOABLE_CODE_AGENT_SESSION, "1");
  assert.equal(d.doable.waits().length, 1);
  assert.equal(saved(m).state, "all_slots_busy");
  loop.kill("SIGTERM");
  await ended(loop);
  await d.to(2 * MINUTE + 5 * SECOND);
  assert.equal(d.doable.waits().length, 2);
  assert.equal(existsSync(join(slot2, "loop.pid")), false);
  await d.stop();
});

// ---------------------------------------------------------------------------------------------------------------------
// How a session ended (sessionEndOf) and the seats of config.json
// ---------------------------------------------------------------------------------------------------------------------

const S = "c29c9b22-1120-4963-b777-c501ab1210e3";
const OTHER = "5f1d0e7a-2b8c-4d6e-9f30-a1b2c3d4e5f6";
const R1 = 1794315600;
const R2 = 1794733200;
// An event of the API's error message, as the main thread (or with `parent`, a subagent) of the session `id` writes it.
const apiError = (id, { text = WEEKLY_TEXT, parent = null, ...fields }) => ({
  type: "assistant",
  message: { model: "<synthetic>", content: [{ type: "text", text }] },
  parent_tool_use_id: parent,
  session_id: id,
  is_api_error_message: true,
  ...fields,
});
const limitInfo = (resetsAt, rateLimitType) => ({ status: "rejected", resetsAt, rateLimitType, overageStatus: "rejected" });
const errorResult = (id, text, fields = {}) => ({ type: "result", subtype: "success", is_error: true, num_turns: 1, result: text, session_id: id, ...fields });
const ordinary = (id) => ({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Working on it." }] }, parent_tool_use_id: null, session_id: id });

for (const { what, output, end } of [
  { what: "Claude Code's real end at the plan limit: the reset and the window of the API's error message", output: planLimitOutput(S, { resetsAt: R1 }), end: { kind: "plan_limit", resetsAt: R1, limitType: "seven_day" } },
  {
    what: "a subagent's limit message is not the session's: the main thread's reset and window",
    output: jsonLines([
      apiError(S, { parent: "toolu_01", api_error: "usage_limit_reached", api_error_params: { rate_limit_info: limitInfo(R2, "seven_day_sonnet") } }),
      apiError(S, { text: "You've hit your session limit · resets 4pm", api_error: "usage_limit_reached", api_error_params: { rate_limit_info: limitInfo(R1, "five_hour") } }),
      errorResult(S, "You've hit your session limit · resets 4pm", { api_error: "usage_limit_reached", api_error_status: 429 }),
    ]),
    end: { kind: "plan_limit", resetsAt: R1, limitType: "five_hour" },
  },
  {
    what: "a subagent at its limit while the main thread ends with its result: an ordinary end",
    output: jsonLines([apiError(S, { parent: "toolu_01", api_error: "usage_limit_reached", api_error_params: { rate_limit_info: limitInfo(R2, "seven_day_sonnet") } }), resultEvent(S, { opus: [1, 1, 1, 1] }).trim()].map((one) => (typeof one === "string" ? JSON.parse(one) : one))),
    end: null,
  },
  {
    what: "a session that was stopped while a subagent was at its limit: an ordinary end",
    output: jsonLines([ordinary(S), apiError(S, { parent: "toolu_01", api_error: "usage_limit_reached", api_error_params: { rate_limit_info: limitInfo(R2, "seven_day_sonnet") } })]),
    end: null,
  },
  { what: "another session's end at the limit in the same output", output: planLimitOutput(OTHER, { resetsAt: R1 }) + resultEvent(S, { opus: [1, 1, 1, 1] }), end: null },
  { what: "limit_kind of the seat's own window", output: planLimitOutput(S, { resetsAt: R1, limitKind: "weekly" }), end: { kind: "plan_limit", resetsAt: R1, limitType: "seven_day" } },
  { what: "limit_kind of an organization's spend cap", output: planLimitOutput(S, { resetsAt: R1, limitKind: "org_spend_cap" }), end: null },
  { what: "limit_kind of an organization's daily cap", output: planLimitOutput(S, { resetsAt: R1, limitKind: "daily_cap" }), end: null },
  { what: "limit_kind of a seat whose account cannot run sessions", output: planLimitOutput(S, { resetsAt: R1, limitKind: "member_disabled", text: "Your usage allocation has been disabled" }), end: { kind: "seat_needs_admin", text: "Your usage allocation has been disabled" } },
  { what: "an organization's text with no limit_kind", output: planLimitOutput(S, { resetsAt: R1, text: "You've hit your monthly spend limit · resets Jan 1" }), end: null },
  {
    what: "an older Claude Code's result with the reset in its text",
    output: jsonLines([{ type: "rate_limit_event", rate_limit_info: limitInfo(R2, "seven_day"), session_id: S }, errorResult(S, `Claude AI usage limit reached|${R1}`)]),
    end: { kind: "plan_limit", resetsAt: R1, limitType: "seven_day" },
  },
  {
    what: "a result with a seat's limit text and no api_error: the reset of the plan's refusal",
    output: jsonLines([{ type: "rate_limit_event", rate_limit_info: limitInfo(R1, "five_hour"), session_id: S }, errorResult(S, "You’ve hit your 5-hour limit · resets 4pm (America/Los_Angeles)")]),
    end: { kind: "plan_limit", resetsAt: R1, limitType: "five_hour" },
  },
  { what: "a result with an organization's limit text and no api_error", output: jsonLines([errorResult(S, "You've hit your team's shared budget")]), end: null },
  {
    what: "a 429 result with no api_error after the API's limit message",
    output: jsonLines([apiError(S, { api_error: "usage_limit_reached", api_error_params: { rate_limit_info: limitInfo(R1, "seven_day") } }), errorResult(S, WEEKLY_TEXT, { api_error_status: 429 })]),
    end: { kind: "plan_limit", resetsAt: R1, limitType: "seven_day" },
  },
  { what: "a session that was stopped after the API's limit message", output: jsonLines([apiError(S, { api_error: "usage_limit_reached", api_error_params: { rate_limit_info: limitInfo(R1, "seven_day") } })]), end: { kind: "plan_limit", resetsAt: R1, limitType: "seven_day" } },
  {
    what: "a session that was stopped after it went on past an error message of the API",
    output: jsonLines([apiError(S, { api_error: "usage_limit_reached", api_error_params: { rate_limit_info: limitInfo(R1, "seven_day") } }), ordinary(S)]),
    end: null,
  },
  { what: "an ordinary result after an earlier limit message", output: planLimitOutput(S, { resetsAt: R1 }) + resultEvent(S, { opus: [1, 1, 1, 1] }), end: null },
  {
    what: "an ordinary end whose plan events say rejected only for extra usage",
    output: jsonLines([{ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: R1, rateLimitType: "five_hour", overageStatus: "rejected" }, session_id: S }]) + resultEvent(S, { opus: [1, 1, 1, 1] }),
    end: null,
  },
  { what: "the API's sign-in error", output: signInOutput(S), end: { kind: "sign_in", text: "Failed to authenticate: OAuth session expired and could not be refreshed" } },
  ...["Not logged in · Please run /login", "Login reached its time limit · Please run /login", "Invalid API key · Please run /login"].map((text) => ({
    what: `a result that starts "${text.split(" ·")[0]}"`,
    output: jsonLines([errorResult(S, text)]),
    end: { kind: "sign_in", text },
  })),
]) {
  test(`sessionEndOf: ${what}`, () => {
    assert.deepEqual(sessionEndOf(output, S), end);
  });
}

test("the added seats of config.json: an entry that cannot be a seat is left out with its words, and the others keep their order, at most 8", () => {
  const seat = (name, configDir = `/var/qa/.claude-${name}`) => ({ name, configDir });
  const left = [seat("default"), seat("bad name"), seat("bot2", "/var/qa/.claude-again"), seat("rel", "claude-rel"), seat("slash", "/var/qa/.claude-slash/"), seat("same", "/var/qa/.claude-bot2"), "bot9", { name: "nodir" }];
  const kept = ["bot2", "bot3", "bot4", "bot5", "bot6", "bot7", "bot8", "bot9"].map((name) => seat(name));
  const { seats, problems } = addedSeatsOf({ seats: [kept[0], ...left, ...kept.slice(1), seat("bot10")] });
  assert.deepEqual(seats, kept);
  assert.equal(problems.length, left.length + 1);
  assert.deepEqual(addedSeatsOf({}), { seats: [], problems: [] });
  assert.deepEqual(addedSeatsOf({ seats: "bot2" }).seats, []);
});

const CHOICE_SEATS = ["default", "bot2", "bot3", "bot4"].map((name) => ({ name, configDir: name === "default" ? null : `/var/qa/.claude-${name}` }));
const chooseOf = ({ room = {}, sessions = {}, use = {}, started = {} }) =>
  chooseSeat(CHOICE_SEATS, {
    hasRoom: (name) => room[name] ?? true,
    sessions: (name) => sessions[name] ?? 0,
    use: (name) => use[name] ?? null,
    lastStart: (name) => started[name] ?? null,
  })?.name ?? null;

test("the seat of the next session: among the seats with room, the fewest sessions, then the lowest use, a seat with no use after each seat with one, then the order", () => {
  assert.equal(chooseOf({}), "default");
  assert.equal(chooseOf({ sessions: { default: 1, bot2: 1 } }), "bot3");
  // Fewer sessions win over a lower use.
  assert.equal(chooseOf({ sessions: { default: 1, bot2: 1, bot3: 1 }, use: { bot2: 5, bot4: 90 } }), "bot4");
  assert.equal(chooseOf({ use: { default: 70, bot2: 30, bot3: 30, bot4: 10 } }), "bot4");
  // Equal use: the order.
  assert.equal(chooseOf({ use: { default: 70, bot2: 30, bot3: 30 }, sessions: { bot4: 1 } }), "bot2");
  // A seat with no use comes after each seat with one, also after one at 99%.
  assert.equal(chooseOf({ use: { bot4: 99 } }), "bot4");
  // A seat with no room is never chosen, however few its sessions and its use.
  assert.equal(chooseOf({ room: { default: false }, use: { default: 0, bot2: 50, bot3: 60, bot4: 70 } }), "bot2");
  assert.equal(chooseOf({ room: { default: false, bot2: false, bot3: false, bot4: false } }), null);
});

test("the seat of the next session: a used-up seat comes after each seat below 100% or with no read, also with fewer sessions", () => {
  // bot2 runs no session, but its read shows a window at 100%: a session there would stop at the plan limit at once.
  assert.equal(chooseOf({ sessions: { default: 2, bot3: 1, bot4: 3 }, use: { default: 40, bot2: 100, bot3: 99.5 } }), "bot3");
  // A seat with no read also comes before it.
  assert.equal(chooseOf({ sessions: { default: 1, bot3: 1, bot4: 1 }, use: { default: 100, bot2: 120, bot3: 100 } }), "bot4");
  // Only used-up seats have room: the usual keys choose among them.
  assert.equal(chooseOf({ room: { default: false, bot4: false }, sessions: { bot2: 1 }, use: { bot2: 100, bot3: 100 } }), "bot3");
  assert.equal(chooseOf({ room: { default: false, bot4: false }, use: { bot2: 100, bot3: 130 } }), "bot2");
  // Below 100%, the sessions still come first: the contrast case.
  assert.equal(chooseOf({ sessions: { default: 2, bot3: 1, bot4: 3 }, use: { default: 40, bot2: 99.9, bot3: 10 } }), "bot2");
});

test("the seat of the next session: with the same sessions and use, the seat whose last start is oldest, a seat with no start first, then the order", () => {
  // Same use and sessions: the seat that waited longest since its last start.
  assert.equal(chooseOf({ use: { default: 20, bot2: 20, bot3: 20, bot4: 20 }, started: { default: 4000, bot2: 3000, bot3: 1000, bot4: 2000 } }), "bot3");
  // No read on any seat: the same.
  assert.equal(chooseOf({ started: { default: 4000, bot2: 3000, bot3: 1000, bot4: 2000 } }), "bot3");
  // A seat with no start since the dispatcher's start comes first, before an older start.
  assert.equal(chooseOf({ started: { default: 4000, bot2: 3000, bot3: 1000 } }), "bot4");
  // Several seats with no start: the order of config.json.
  assert.equal(chooseOf({ started: { default: 4000, bot4: 1000 } }), "bot2");
  // The start time decides only after the sessions and the use: a lower use wins over an older start.
  assert.equal(chooseOf({ use: { default: 30, bot2: 30, bot3: 50, bot4: 30 }, started: { default: 4000, bot2: 3000, bot3: 1000, bot4: 2000 } }), "bot4");
  assert.equal(chooseOf({ sessions: { bot3: 1 }, started: { default: 4000, bot2: 3000, bot3: 1000, bot4: 2000 } }), "bot4");
});

test("the use of a seat in service-state.json: the highest percent of the windows of all models of its last read, only for 30 minutes, and none for a part in another form", () => {
  const now = T0;
  const fresh = isoOf(now - 5 * MINUTE);
  const all = (used_percent) => ({ window: "week", model: null, used_percent, resets: null });
  const oneModel = (used_percent) => ({ window: "week", model: "Sonnet", used_percent, resets: null });
  const state = {
    plan_limits: [all(12), all(40), oneModel(100)],
    plan_limits_read_at: fresh,
    plan_limits_by_seat: {
      bot2: { limits: [oneModel(90), all(7)], read_at: fresh },
      old: { limits: [all(7)], read_at: isoOf(now - 31 * MINUTE) },
      edge: { limits: [all(3)], read_at: isoOf(now - 30 * MINUTE) },
      odd: { limits: "7", read_at: fresh },
      empty: { limits: [], read_at: fresh },
      text: { limits: [all("9")], read_at: fresh },
      nodate: { limits: [all(9)], read_at: "yesterday" },
      // A read with only a week of one model, and a window with no `model` (another form): no use.
      onemodel: { limits: [oneModel(100)], read_at: fresh },
      nomodel: { limits: [{ used_percent: 9 }, null], read_at: fresh },
    },
  };
  // A full week of one model does not make the seat used up: its windows of all models give the use.
  assert.equal(seatUse(state, "default", now), 40);
  assert.equal(seatUse(state, "bot2", now), 7);
  assert.equal(seatUse(state, "edge", now), 3);
  for (const name of ["old", "odd", "empty", "text", "nodate", "onemodel", "nomodel", "nobody"]) assert.equal(seatUse(state, name, now), null, name);
  for (const other of [null, [], "x", { plan_limits_by_seat: "x" }]) assert.equal(seatUse(other, "bot2", now), null, JSON.stringify(other));
});

test("the digest of a session's init line keeps the parts that a seat can change, at most 200 entries a list and 100 characters a name, and reads the same again", () => {
  const event = {
    type: "system",
    subtype: "init",
    mcp_servers: [{ name: "wiki", status: "failed", source: "user" }, { name: "tracker", status: "connected" }, 7, { status: "connected" }],
    plugins: [{ name: "lint", path: "/x" }, { name: "doable-code-context", version: "0.9.0" }],
    skills: ["review", { name: "deploy" }, null],
    agents: "all",
    output_style: "default",
    tools: ["Bash", "mcp__claude-in-chrome__navigate"],
    cwd: "/srv/repos",
  };
  const digest = initDigest(event);
  assert.deepEqual(digest, {
    mcp_servers: [
      { name: "tracker", status: "connected" },
      { name: "wiki", status: "failed" },
    ],
    plugins: [
      { name: "doable-code-context", version: "0.9.0" },
      { name: "lint", version: null },
    ],
    skills: ["deploy", "review"],
    agents: [],
    output_style: "default",
    model: null,
    browser: true,
  });
  assert.deepEqual(initDigest(digest), digest);
  assert.deepEqual(initDigest(JSON.parse(JSON.stringify(digest))), digest);
  assert.equal(initDigest({ tools: ["Bash"] }).browser, false);
  const long = initDigest({ skills: Array.from({ length: 250 }, (_, i) => `${"s".repeat(120)}${String(i).padStart(3, "0")}`) });
  assert.equal(long.skills.length, 200);
  assert.ok(long.skills.every((name) => name.length === 100));
  assert.deepEqual(initDigest(null), initDigest({}));
});

test("what differs between an added seat's init and default's, and between its files and the default login's: one entry for each kind, in the fixed order, and its kinds only for Doable", () => {
  const base = { mcp_servers: [{ name: "tracker", status: "connected" }, { name: "wiki", status: "connected" }], skills: ["review"], plugins: [{ name: "lint", version: "1" }], model: "opus", tools: ["mcp__claude-in-chrome__navigate"] };
  assert.deepEqual(initDifferences(base, base), []);
  const seat = { mcp_servers: [{ name: "tracker", status: "needs-auth" }, { name: "extra", status: "connected" }], skills: ["review"], plugins: [{ name: "lint", version: "2" }], model: "opus", tools: [] };
  const found = initDifferences(seat, base);
  assert.deepEqual(
    found.map((one) => one.kind),
    ["mcp_servers", "plugins", "browser"],
  );
  // The words name each server: the one with another state, the missing one, and the extra one.
  for (const name of ["tracker", "wiki", "extra"]) assert.ok(found[0].words.includes(name), found[0].words);
  assert.ok(found[1].words.includes("lint"), found[1].words);
  const files = seatFileDifferences({
    items: [
      { item: "CLAUDE.md", state: "own" },
      { item: "rules", state: "missing" },
      { item: "settings.json", state: "matches" },
      { item: "skills", state: "absent" },
      { item: "plugins", state: "own" },
      { item: "projects", state: "missing" },
      { item: "output-styles", state: "missing" },
    ],
    trust: { default: true, seat: false },
  });
  assert.deepEqual(
    files.map((one) => one.kind),
    ["instructions", "instructions", "plugins", "memory", "output_style", "folder_trust"],
  );
  assert.deepEqual(seatFileDifferences({ items: [], trust: { default: false, seat: false } }), []);
  assert.deepEqual(seatFileDifferences({ items: [], trust: { default: true, seat: true } }), []);
  // Merged: one entry a kind, in the fixed order; differKinds gives only the kinds.
  const merged = mergedDifferences([...files, ...found]);
  assert.deepEqual(
    merged.map((one) => one.kind),
    ["instructions", "memory", "mcp_servers", "plugins", "output_style", "browser", "folder_trust"],
  );
  assert.ok(merged[0].words.includes("CLAUDE.md") && merged[0].words.includes("rules"), merged[0].words);
  assert.deepEqual(differKinds([...found, ...files]), merged.map((one) => one.kind));
});

test("the init differences: lists with the same entries in another order differ in nothing, also past 200 entries; a server that still connects or could not connect at either start differs in no state", () => {
  const skills = Array.from({ length: 205 }, (_, i) => `s${String(i).padStart(3, "0")}`);
  assert.deepEqual(initDifferences({ skills: [...skills].reverse() }, { skills }), []);
  // Contrast: a skill that the seat lacks.
  assert.deepEqual(
    initDifferences({ skills: skills.slice(1).reverse() }, { skills }).map((one) => one.kind),
    ["skills"],
  );
  const servers = (status) => ({ mcp_servers: [{ name: "plugin", status }] });
  for (const [seat, base] of [
    ["connected", "pending"],
    ["pending", "needs-auth"],
    ["failed", "connected"],
    ["needs-auth", "failed"],
  ]) {
    assert.deepEqual(initDifferences(servers(seat), servers(base)), [], `${seat} ${base}`);
  }
  // Contrast: two states that say something of the seat, and a server that the seat lacks while default's could not
  // connect.
  for (const [seat, base] of [
    [servers("connected"), servers("needs-auth")],
    [servers("needs-auth"), servers("connected")],
    [{ mcp_servers: [] }, servers("pending")],
    [{ mcp_servers: [] }, servers("failed")],
  ]) {
    assert.deepEqual(
      initDifferences(seat, base).map((one) => one.kind),
      ["mcp_servers"],
      JSON.stringify([seat, base]),
    );
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Seats and the plan limit
// ---------------------------------------------------------------------------------------------------------------------

// The dispatcher.json of the dispatcher before this one, at a plan limit: `seats`, `takes_plan_limit` and `requests`.
function writeSaved(m, { seats = [], takes = false, requests = [] } = {}) {
  const earlier = isoOf(T0 - 10 * MINUTE);
  writeFileSync(
    join(m.dir, "dispatcher.json"),
    JSON.stringify({ format: 1, plugin: RELEASE, pid: 1, started_at: earlier, state: "plan_limit", state_since: earlier, state_detail: null, last_wait: null, requests, other_work: null, seats, takes_plan_limit: takes }),
  );
}
const limited = (name, until, type = "seven_day") => ({ name, plan_limit_until: isoOf(until), plan_limit_type: type, sign_in_until: null, init: null });
const picked = (object, keys) => Object.fromEntries(keys.map((key) => [key, object[key]]));

test("a session that ends at its seat's plan limit does not count as a start and pauses nothing: the seat waits until its reset and one minute, then the request gets a session", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  const reset = T0 + 10 * MINUTE;
  endWith(session, planLimitOutput(sessionIdOf(session), { resetsAt: epochOf(reset), rateLimitType: "five_hour" }));
  await d.to(10 * SECOND);
  const until = reset + MINUTE;
  assert.deepEqual(seatOf(m, "default"), { name: "default", plan_limit_until: isoOf(until), plan_limit_type: "five_hour", sign_in_until: null, init: null });
  assert.deepEqual([saved(m).state, saved(m).state_detail], ["plan_limit", `until ${isoOf(until)}`]);
  assert.deepEqual(picked(entryOf(m, "CA-7K2M9Q"), ["state", "starts", "why", "seat"]), { state: "waits_for_slot", starts: 0, why: "again", seat: null });
  // No Doable answer said that it takes the plan-limit time: no wait opens, and no hold carries it.
  await d.to(until - T0 - 5 * SECOND);
  assert.equal(d.sessions.started.length, 1);
  assert.equal(d.doable.waits().length, 1);
  assert.ok(d.doable.holdsOf("CA-7K2M9Q").length > 1);
  assert.ok(d.doable.holdsOf("CA-7K2M9Q").every((call) => call.planLimitUntil === null));
  await d.to(until - T0);
  assert.equal(d.sessions.started.length, 2);
  assert.deepEqual(picked(markers(m.dir).at(-1), ["why", "start", "seat"]), { why: "again", start: 1, seat: "default" });
  assert.equal(seatOf(m, "default").plan_limit_until, null);
  await d.stop();
});

test("while no seat has room and Doable takes the plan-limit time: a wait at most every 30 s with the time and 0 s, and each hold of a request that waits for a seat carries it; a hold of a request whose session runs does not", async (t) => {
  const m = machine(t, { sessions: 2 });
  const d = dispatcherOf(m);
  const [a, b] = ["CA-AAAAA1", "CA-BBBBB2"];
  const given = (id) => waitAnswer({ takes_plan_limit: true, request: { id, status: "working", machine: MACHINE, cancel_requested: false } });
  d.doable.give(given(a));
  await d.to(5 * SECOND);
  d.doable.give(given(b));
  await d.to(10 * SECOND);
  const [, sessionB] = d.sessions.started;
  endWith(sessionB, planLimitOutput(sessionIdOf(sessionB), { resetsAt: epochOf(T0 + 2 * 60 * MINUTE) }));
  // At a plan limit, Doable answers each wait at once.
  for (let i = 0; i < 10; i += 1) d.doable.give(waitAnswer({ takes_plan_limit: true }));
  await d.to(5 * MINUTE);
  const header = "2026-12-09T12:01:00Z";
  assert.equal(saved(m).state, "plan_limit");
  assert.equal(saved(m).takes_plan_limit, true);
  const waits = d.doable.waits().slice(2);
  assert.deepEqual(
    waits.map((call) => (call.at - T0) / SECOND),
    [15, 45, 75, 105, 135, 165, 195, 225, 255, 285],
  );
  assert.ok(waits.every((call) => call.waitSeconds === 0 && call.planLimitUntil === header));
  assert.deepEqual(
    d.doable.holdsOf(b).map((call) => [(call.at - T0) / SECOND, call.planLimitUntil]),
    [
      [10, null],
      [15, header],
      [255, header],
    ],
  );
  assert.deepEqual(
    d.doable.holdsOf(a).map((call) => [(call.at - T0) / SECOND, call.planLimitUntil]),
    [
      [5, null],
      [245, null],
    ],
  );
  assert.equal(d.sessions.started.length, 2);
  await d.stop();
});

test("a 422 that refuses the plan-limit time: the holds go without it, one wait carries it again 30 minutes later, and the call goes again after 5 seconds without counting as a failed call, with no wait for a person and no refusal of the capability summary", async (t) => {
  const until = T0 + 2 * 60 * MINUTE;
  const header = "2026-12-09T12:00:00Z";
  {
    // A start at a plan limit with no request: the first wait carries the capability summary and the time, and Doable
    // MCP refuses the time.
    const m = machine(t);
    writeSaved(m, { seats: [limited("default", until)], takes: true });
    const d = dispatcherOf(m);
    d.doable.give(refused(422, "plan_limit_invalid: not a time"));
    await d.to(5 * SECOND);
    assert.deepEqual(picked(d.doable.waits()[0], ["waitSeconds", "capabilities", "planLimitUntil"]), { waitSeconds: 0, capabilities: CAPABILITIES, planLimitUntil: header });
    assert.ok(existsSync(join(m.dir, "capabilities.txt")));
    assert.equal(saved(m).takes_plan_limit, null);
    // Doable answered: the state stays the plan limit, and no line says that calls fail.
    assert.deepEqual([saved(m).state, saved(m).state_detail], ["plan_limit", `until ${header.replace("Z", ".000Z")}`]);
    assert.equal(logLines(m.dir).some((line) => line.startsWith("Doable calls fail")), false);
    // No wait for 30 minutes; then one wait of 0 seconds carries the time again, with the summary: refused again, and
    // again 30 minutes later, when Doable takes it: the waits go every 30 seconds again, until the next refusal.
    d.doable.give(refused(422, "plan_limit_invalid: not a time"));
    d.doable.give(waitAnswer({ takes_plan_limit: true }));
    d.doable.give(refused(422, "plan_limit_invalid: not a time"));
    await d.to(30 * MINUTE - 5 * SECOND);
    assert.equal(d.doable.waits().length, 1);
    await d.to(60 * MINUTE + 5 * SECOND);
    assert.deepEqual([saved(m).takes_plan_limit, saved(m).state], [true, "plan_limit"]);
    await d.to(60 * MINUTE + 35 * SECOND);
    assert.deepEqual(
      d.doable.waits().map((call) => [(call.at - T0) / SECOND, call.waitSeconds, call.capabilities, call.planLimitUntil]),
      [
        [0, 0, CAPABILITIES, header],
        [1800, 0, CAPABILITIES, header],
        [3600, 0, CAPABILITIES, header],
        [3630, 0, null, header],
      ],
    );
    assert.equal(saved(m).takes_plan_limit, null);
    // One line for each series of refusals.
    assert.equal(logLines(m.dir).filter((line) => line.startsWith("Doable did not take the plan-limit time (422 plan_limit_invalid)")).length, 2);
    await d.stop();
  }
  {
    // A start at a plan limit with a request that waits for a seat: its holds carry the time until a hold gets the 422
    // of a Doable from before the time (Doable MCP gives its refusal of the field), and that hold goes again without it.
    const m = machine(t);
    const earlier = isoOf(T0 - 10 * MINUTE);
    const entry = { request_id: "CA-7K2M9Q", state: "waits_for_slot", session: null, session_id: null, seat: null, pid: null, starts: 1, why: "again", claimed_at: earlier, session_started_at: earlier, last_hold_at: earlier };
    writeSaved(m, { seats: [limited("default", until)], takes: true, requests: [entry] });
    const d = dispatcherOf(m);
    await d.to(0);
    const older = refused(422, "doable_error: plan_limit_until: Extra inputs are not permitted");
    d.doable.answerHolds("CA-7K2M9Q", () => (d.doable.holdsOf("CA-7K2M9Q").length === 2 ? older : working("CA-7K2M9Q")));
    await d.to(4 * MINUTE + 10 * SECOND);
    assert.deepEqual(
      d.doable.holdsOf("CA-7K2M9Q").map((call) => [(call.at - T0) / SECOND, call.planLimitUntil]),
      [
        [0, header],
        [240, header],
        [245, null],
      ],
    );
    assert.equal(saved(m).takes_plan_limit, null);
    assert.equal(saved(m).state, "plan_limit");
    assert.deepEqual(picked(entryOf(m, "CA-7K2M9Q"), ["state", "starts"]), { state: "waits_for_slot", starts: 1 });
    await d.stop();
  }
});

test("a 422 to a wait that carried the plan-limit time and the capability summary, for the summary: the summary is refused and the time is not", async (t) => {
  const m = machine(t);
  writeSaved(m, { seats: [limited("default", T0 + 2 * 60 * MINUTE)], takes: true });
  const d = dispatcherOf(m);
  d.doable.give(refused(422, "doable_error: capabilities: Value error, it holds a Doable API key: send it again without the key"));
  d.doable.give(waitAnswer({ takes_plan_limit: true }));
  await d.to(5 * SECOND);
  assert.equal(d.doable.waits()[0].capabilities, CAPABILITIES);
  assert.equal(existsSync(join(m.dir, "capabilities.txt")), false);
  assert.deepEqual([saved(m).takes_plan_limit, saved(m).state], [true, "plan_limit"]);
  // The next wait comes 30 seconds later, with the time and with no summary.
  await d.to(30 * SECOND);
  assert.deepEqual(picked(d.doable.waits()[1], ["at", "capabilities", "planLimitUntil"]), { at: T0 + 30 * SECOND, capabilities: null, planLimitUntil: "2026-12-09T12:00:00Z" });
  await d.stop();
});

test("while it is not known whether Doable takes the plan-limit time (a first start, or a dispatcher.json of plugin 0.8.6), a plan limit opens one wait of 0 seconds with the time; its answer says whether more follow", async (t) => {
  for (const { takes, waitsAfter } of [
    // Doable takes it: a wait every 30 seconds, with the time and 0 seconds.
    { takes: true, waitsAfter: [35, 65, 95] },
    // An older Doable: its answer does not say so, and no wait follows.
    { takes: undefined, waitsAfter: [] },
  ]) {
    // One slot: the capability summary session holds it, so no wait opened before the plan limit.
    const m = machine(t, { sessions: 1, capabilities: null });
    const d = dispatcherOf(m);
    for (let i = 0; i < 100; i += 1) d.doable.give(waitAnswer(takes === undefined ? {} : { takes_plan_limit: takes }));
    await d.to(0);
    assert.equal(d.doable.waits().length, 0);
    const [summary] = d.sessions.started;
    endWith(summary, planLimitOutput(sessionIdOf(summary), { resetsAt: epochOf(T0 + 3 * 24 * 60 * MINUTE) }), 0);
    await d.to(100 * SECOND);
    const header = "2026-12-12T10:01:00Z";
    assert.deepEqual(picked(d.doable.waits()[0], ["at", "waitSeconds", "planLimitUntil"]), { at: T0 + 5 * SECOND, waitSeconds: 0, planLimitUntil: header });
    assert.deepEqual(
      d.doable.waits().slice(1).map((call) => [(call.at - T0) / SECOND, call.waitSeconds, call.planLimitUntil]),
      waitsAfter.map((at) => [at, 0, header]),
    );
    assert.deepEqual([saved(m).takes_plan_limit, saved(m).state], [takes === true, "plan_limit"]);
    await d.to(30 * MINUTE);
    assert.equal(d.doable.waits().length, takes === true ? 60 : 1);
    await d.stop();
  }
});

test("an answer that does not say that Doable takes the plan-limit time, after one that did: no wait at the plan limit, and the holds go without the time", async (t) => {
  const m = machine(t);
  const earlier = isoOf(T0 - 10 * MINUTE);
  const entry = { request_id: "CA-7K2M9Q", state: "waits_for_slot", session: null, session_id: null, seat: null, pid: null, starts: 1, why: "again", claimed_at: earlier, session_started_at: earlier, last_hold_at: earlier };
  writeSaved(m, { seats: [limited("default", T0 + 2 * 60 * MINUTE)], takes: true, requests: [entry] });
  const d = dispatcherOf(m);
  // A Doable rolled back to a release from before the time: its answer has no takes_plan_limit. The one wait that
  // carried the time lasted 0 seconds, so an older Doable MCP, which drops the header, gave it only a request that was
  // queued already.
  d.doable.give(waitAnswer());
  await d.to(30 * MINUTE);
  assert.equal(d.doable.waits().length, 1);
  assert.deepEqual(picked(d.doable.waits()[0], ["waitSeconds", "planLimitUntil"]), { waitSeconds: 0, planLimitUntil: "2026-12-09T12:00:00Z" });
  assert.equal(saved(m).takes_plan_limit, false);
  assert.deepEqual(
    d.doable.holdsOf("CA-7K2M9Q").map((call) => call.planLimitUntil),
    ["2026-12-09T12:00:00Z", ...Array(7).fill(null)],
  );
  await d.stop();
});

test("a seat that has room before the plan-limit time that Doable holds (add-seat, a sign-in hold that ended, or a start that finds one): one wait of 0 seconds with no time clears it, also with no free slot", async (t) => {
  const earlier = isoOf(T0 - 10 * MINUTE);
  const entry = { request_id: "CA-7K2M9Q", state: "waits_for_slot", session: null, session_id: null, seat: null, pid: null, starts: 1, why: "again", claimed_at: earlier, session_started_at: earlier, last_hold_at: earlier };
  const weekly = T0 + 3 * 24 * 60 * MINUTE;
  const header = "2026-12-12T10:00:00Z";
  {
    // add-seat while every seat is at its plan limit, with one slot and a request that waits for a seat.
    const m = machine(t, { sessions: 1 });
    writeSaved(m, { seats: [limited("default", weekly)], takes: true, requests: [entry] });
    const d = dispatcherOf(m);
    for (let i = 0; i < 20; i += 1) d.doable.give(waitAnswer({ takes_plan_limit: true }));
    await d.to(2 * MINUTE);
    assert.deepEqual(
      d.doable.waits().map((call) => [(call.at - T0) / SECOND, call.planLimitUntil]),
      [0, 30, 60, 90, 120].map((at) => [at, header]),
    );
    const config = JSON.parse(readFileSync(join(m.dir, "config.json"), "utf8"));
    mkdirSync(join(m.base, "claude-bot2"));
    writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...config, seats: [{ name: "bot2", configDir: join(m.base, "claude-bot2") }] }));
    await d.to(60 * MINUTE);
    // The request starts on bot2 at the next tick, and fills the slot; the wait goes once the 30 seconds after the last
    // one passed.
    assert.deepEqual(picked(markers(m.dir).at(-1), ["seat", "at"]), { seat: "bot2", at: isoOf(T0 + 125 * SECOND) });
    assert.deepEqual(
      d.doable.waits().slice(5).map((call) => [(call.at - T0) / SECOND, call.waitSeconds, call.planLimitUntil]),
      [[150, 0, null]],
    );
    assert.ok(d.doable.holdsOf("CA-7K2M9Q").filter((call) => call.at > T0 + 2 * MINUTE).every((call) => call.planLimitUntil === null));
    await d.stop();
  }
  {
    // A sign-in hold that ends before the plan limit of the other seat.
    const m = machine(t, { sessions: 1, seats: ["bot2"] });
    const held = { name: "bot2", plan_limit_until: null, plan_limit_type: null, sign_in_until: isoOf(T0 + 10 * MINUTE) };
    writeSaved(m, { seats: [limited("default", weekly), held], takes: true, requests: [entry] });
    const d = dispatcherOf(m);
    for (let i = 0; i < 40; i += 1) d.doable.give(waitAnswer({ takes_plan_limit: true }));
    await d.to(60 * MINUTE);
    const after = d.doable.waits().filter((call) => call.at >= T0 + 10 * MINUTE);
    assert.deepEqual(
      after.map((call) => [(call.at - T0) / SECOND, call.waitSeconds, call.planLimitUntil]),
      [[600, 0, null]],
    );
    assert.equal(d.sessions.started.length, 1);
    await d.stop();
  }
  {
    // A start that finds a seat with room and default at its plan limit: the dispatcher before this one could have
    // sent default's time.
    const m = machine(t, { sessions: 1, seats: ["bot2"] });
    writeSaved(m, { seats: [limited("default", weekly)], takes: true, requests: [entry] });
    const d = dispatcherOf(m);
    for (let i = 0; i < 5; i += 1) d.doable.give(waitAnswer({ takes_plan_limit: true }));
    await d.to(30 * MINUTE);
    assert.deepEqual(
      d.doable.waits().map((call) => [(call.at - T0) / SECOND, call.waitSeconds, call.planLimitUntil]),
      [[0, 0, null]],
    );
    assert.equal(markers(m.dir).at(-1).seat, "bot2");
    await d.stop();
  }
});

test("with default at its plan limit, a session starts on a seat with room; on an added seat it runs in that seat's config folder, with no Claude credential variable, and loads the plugin from the dispatcher's folder", async (t) => {
  const m = machine(t, { sessions: 1, seats: ["bot2", "bot3"] });
  const credentials = {
    ANTHROPIC_AUTH_TOKEN: "auth-token-not-used",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-not-used",
    CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "refresh-token-not-used",
    CLAUDE_CODE_OAUTH_SCOPES: "user:inference",
    CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
  };
  const ownFolder = join(m.base, "claude-own");
  Object.assign(m.env, { CLAUDE_CONFIG_DIR: ownFolder, ...credentials });
  const d = dispatcherOf(m);
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(5 * SECOND);
  // `default`: the start script's environment, as with no seat.
  const [first] = d.sessions.started;
  assert.equal(first.env.CLAUDE_CONFIG_DIR, ownFolder);
  assert.equal(first.env.ANTHROPIC_AUTH_TOKEN, credentials.ANTHROPIC_AUTH_TOKEN);
  assert.deepEqual(first.args, sessionLine(["--effort", "xhigh"], sessionIdOf(first)));
  assert.equal(entryOf(m, "CA-7K2M9Q").seat, "default");
  endWith(first, planLimitOutput(sessionIdOf(first), { resetsAt: epochOf(T0 + 60 * MINUTE) }));
  await d.to(10 * SECOND);
  // `default` is at its limit: the request gets bot2 at once, as its start 1.
  assert.equal(d.sessions.started.length, 2);
  const second = d.sessions.started[1];
  assert.equal(second.env.CLAUDE_CONFIG_DIR, join(m.base, "claude-bot2"));
  for (const name of [...Object.keys(credentials), "ANTHROPIC_API_KEY"]) assert.equal(second.env[name], undefined, name);
  assert.equal(second.env.DOABLE_API_KEY, KEY);
  assert.equal(second.env.DOABLE_CODE_AGENT_SESSION, "1");
  assert.deepEqual(second.args, ["-p", "--plugin-dir", pluginRoot, ...sessionLine(["--effort", "xhigh"], sessionIdOf(second)).slice(1)]);
  assert.deepEqual(picked(markers(m.dir).at(-1), ["why", "start", "seat"]), { why: "again", start: 1, seat: "bot2" });
  assert.deepEqual(picked(entryOf(m, "CA-7K2M9Q"), ["state", "seat", "starts"]), { state: "running", seat: "bot2", starts: 1 });
  assert.deepEqual(
    saved(m).seats.map((seat) => [seat.name, seat.plan_limit_until]),
    [
      ["default", isoOf(T0 + 61 * MINUTE)],
      ["bot2", null],
      ["bot3", null],
    ],
  );
  // The session's tokens are counted for its seat.
  appendFileSync(second.logFile, resultEvent(sessionIdOf(second), { opus: [1, 2, 3, 4] }));
  d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "done"));
  second.end(0);
  await d.to(15 * SECOND);
  assert.deepEqual(
    usageLines(m).map((line) => [line.session_id, line.seat]),
    [[sessionIdOf(second), "bot2"]],
  );
  // A seat that leaves config.json leaves dispatcher.json at the next write.
  const config = JSON.parse(readFileSync(join(m.dir, "config.json"), "utf8"));
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...config, seats: config.seats.slice(0, 1) }));
  await d.to(20 * SECOND);
  assert.deepEqual(
    saved(m).seats.map((seat) => seat.name),
    ["default", "bot2"],
  );
  await d.stop();
});

test("the sessions spread over the seats with room: the seat with the fewest sessions, then the lowest plan usage that the helper read in the last 30 minutes (a seat with no such read after each seat with one), then the order of config.json", async (t) => {
  {
    // No plan usage: one session on each seat, in the order of config.json; a fourth request waits for a slot.
    const m = machine(t, { sessions: 3, seats: ["bot2", "bot3"] });
    const d = dispatcherOf(m);
    for (const [index, id] of ["CA-AAAAA1", "CA-AAAAA2", "CA-AAAAA3"].entries()) {
      d.doable.give(requestGiven(id));
      await d.to((index + 1) * 5 * SECOND);
    }
    assert.deepEqual(
      ["CA-AAAAA1", "CA-AAAAA2", "CA-AAAAA3"].map((id) => entryOf(m, id).seat),
      ["default", "bot2", "bot3"],
    );
    // The session on bot2 ends: the next request goes to bot2, the one seat with no session.
    d.doable.answerHolds("CA-AAAAA2", stateOf("CA-AAAAA2", "done"));
    d.sessions.started[1].end(0);
    d.doable.give(requestGiven("CA-AAAAA4"));
    await d.to(60 * SECOND);
    assert.equal(entryOf(m, "CA-AAAAA4").seat, "bot2");
    await d.stop();
  }
  const usage = (percents, readAt) => ({
    plan_limits: [{ window: "five_hours", model: null, used_percent: percents.default }],
    plan_limits_read_at: readAt.default,
    plan_limits_by_seat: {
      bot2: { limits: [{ window: "five_hours", model: null, used_percent: percents.bot2 }], read_at: readAt.bot2 },
      bot3: { limits: [{ window: "five_hours", model: null, used_percent: 1 }, { window: "week", model: null, used_percent: percents.bot3 }], read_at: readAt.bot3 },
    },
  });
  for (const [what, state, seat] of [
    // Each seat read 5 minutes ago: the lowest of each seat's highest window.
    ["lowest use", usage({ default: 80, bot2: 50, bot3: 20 }, { default: isoOf(T0 - 5 * MINUTE), bot2: isoOf(T0 - 5 * MINUTE), bot3: isoOf(T0 - 5 * MINUTE) }), "bot3"],
    // bot3's read is 31 minutes old: it comes after the seats with a read.
    ["an old read", usage({ default: 80, bot2: 50, bot3: 20 }, { default: isoOf(T0 - 5 * MINUTE), bot2: isoOf(T0 - 5 * MINUTE), bot3: isoOf(T0 - 31 * MINUTE) }), "bot2"],
    // Only default has a read: it goes before the seats with none, however high.
    ["one read", { plan_limits: [{ window: "five_hours", model: null, used_percent: 95 }], plan_limits_read_at: isoOf(T0 - MINUTE) }, "default"],
  ]) {
    const m = machine(t, { sessions: 1, seats: ["bot2", "bot3"] });
    writeFileSync(join(m.dir, "service-state.json"), JSON.stringify(state));
    const d = dispatcherOf(m);
    d.doable.give(requestGiven("CA-AAAAA1"));
    await d.to(5 * SECOND);
    assert.equal(entryOf(m, "CA-AAAAA1").seat, seat, what);
    await d.stop();
  }
  {
    // A service-state.json that is not valid JSON: no use for any seat, so the order; service.log says so once, with no
    // word of the file's text.
    const m = machine(t, { sessions: 2, seats: ["bot2"] });
    writeFileSync(join(m.dir, "service-state.json"), '{"plan_limits": "secret-text');
    const d = dispatcherOf(m);
    d.doable.give(requestGiven("CA-AAAAA1"));
    await d.to(5 * SECOND);
    d.doable.give(requestGiven("CA-AAAAA2"));
    await d.to(10 * SECOND);
    assert.deepEqual(
      ["CA-AAAAA1", "CA-AAAAA2"].map((id) => entryOf(m, id).seat),
      ["default", "bot2"],
    );
    const lines = logLines(m.dir).filter((line) => line.includes("service-state.json"));
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.ok(!lines[0].includes("secret-text"), lines[0]);
    await d.stop();
  }
});

test("sessions that start one after the other, each after the last one ended, take turns over the seats while their use is the same or not known", async (t) => {
  const sameUse = {
    plan_limits: [{ window: "five_hours", model: null, used_percent: 30 }],
    plan_limits_read_at: isoOf(T0 - 5 * MINUTE),
    plan_limits_by_seat: { bot2: { limits: [{ window: "five_hours", model: null, used_percent: 30 }], read_at: isoOf(T0 - 5 * MINUTE) } },
  };
  for (const [what, state] of [
    ["the same use", sameUse],
    ["no read", null],
  ]) {
    const m = machine(t, { sessions: 1, seats: ["bot2"] });
    if (state !== null) writeFileSync(join(m.dir, "service-state.json"), JSON.stringify(state));
    const d = dispatcherOf(m);
    const seats = [];
    for (const [index, id] of ["CA-AAAAA1", "CA-AAAAA2", "CA-AAAAA3"].entries()) {
      d.doable.give(requestGiven(id));
      await d.to((index + 1) * 20 * SECOND);
      seats.push(entryOf(m, id).seat);
      // The session ends before the next request comes, so no seat runs a session at the next choice.
      d.doable.answerHolds(id, stateOf(id, "done"));
      d.sessions.started[index].end(0);
    }
    assert.deepEqual(seats, ["default", "bot2", "default"], what);
    await d.stop();
  }
});

test("the capability summary and service work count as a session on default while they run, and their start counts for the turns", async (t) => {
  const work = { services: [{ id: "vpn", label: "Office VPN" }], note: "Check the VPN." };
  // Starts the other work `kind` on default in slot 1 at 5 s, and returns its session.
  const startWork = async (m, d, kind) => {
    if (kind === "service work") d.doable.give(waitAnswer({ service_work: work }));
    await d.to(5 * SECOND);
    const [session] = d.sessions.started;
    assert.deepEqual(picked(markers(m.dir)[0], ["work", "seat"]), { work: kind === "service work" ? "service_work" : "capability_summary", seat: "default" });
    return session;
  };
  for (const kind of ["the capability summary", "service work"]) {
    {
      // default's use is the lower one, but the work runs on it: the request goes to bot2, which runs no session.
      const m = machine(t, { sessions: 2, seats: ["bot2"], capabilities: kind === "service work" ? CAPABILITIES : null });
      writeFileSync(
        join(m.dir, "service-state.json"),
        JSON.stringify({
          plan_limits: [{ window: "five_hours", model: null, used_percent: 10 }],
          plan_limits_read_at: isoOf(T0 - 5 * MINUTE),
          plan_limits_by_seat: { bot2: { limits: [{ window: "five_hours", model: null, used_percent: 50 }], read_at: isoOf(T0 - 5 * MINUTE) } },
        }),
      );
      const d = dispatcherOf(m);
      await startWork(m, d, kind);
      d.doable.give(requestGiven("CA-AAAAA1"));
      await d.to(10 * SECOND);
      assert.equal(entryOf(m, "CA-AAAAA1").seat, "bot2", `${kind}, while it runs`);
      await d.stop();
    }
    {
      // No read of any seat: once the work ended, the request goes to bot2, whose turn it is since the work started on
      // default.
      const m = machine(t, { sessions: 2, seats: ["bot2"], capabilities: kind === "service work" ? CAPABILITIES : null });
      const d = dispatcherOf(m);
      const session = await startWork(m, d, kind);
      if (kind === "the capability summary") writeFileSync(join(m.dir, "capabilities.txt"), `${CAPABILITIES}\n`);
      session.end(0);
      await d.to(10 * SECOND);
      assert.equal(saved(m).other_work, null, kind);
      d.doable.give(requestGiven("CA-AAAAA1"));
      await d.to(15 * SECOND);
      assert.equal(entryOf(m, "CA-AAAAA1").seat, "bot2", `${kind}, after it ended`);
      await d.stop();
    }
  }
});

test("the plan-limit time that Doable holds comes from a hold that carried it, or from a wait that carried it: either one makes a seat that has room before it send one wait with no time", async (t) => {
  const addBot2 = (m) => {
    const config = JSON.parse(readFileSync(join(m.dir, "config.json"), "utf8"));
    writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...config, seats: [{ name: "bot2", configDir: join(m.base, "claude-bot2") }] }));
  };
  const header = "2026-12-12T10:01:00Z";
  const weekly = { resetsAt: epochOf(T0 + 3 * 24 * 60 * MINUTE) };
  {
    // Only a hold: the wait that carried the time got no answer.
    const m = machine(t, { sessions: 1 });
    const d = dispatcherOf(m);
    d.doable.give(waitAnswer({ takes_plan_limit: true, request: { id: "CA-7K2M9Q", status: "working", machine: MACHINE, cancel_requested: false } }));
    await d.to(5 * SECOND);
    endWith(d.sessions.started[0], planLimitOutput(sessionIdOf(d.sessions.started[0]), weekly));
    await d.to(10 * SECOND);
    assert.deepEqual(d.doable.holdsOf("CA-7K2M9Q").at(-1).planLimitUntil, header);
    assert.deepEqual(d.doable.waits().at(-1).planLimitUntil, header);
    addBot2(m);
    d.doable.give({ status: 502, json: null, why: null });
    await d.to(60 * SECOND);
    assert.equal(markers(m.dir).at(-1).seat, "bot2");
    assert.deepEqual(
      d.doable.waits().slice(2).map((call) => [(call.at - T0) / SECOND, call.waitSeconds, call.planLimitUntil]),
      [[40, 0, null]],
    );
    await d.stop();
  }
  {
    // Only a wait: the dispatcher.json of plugin 0.8.6 does not say whether Doable takes the time, so the hold of the
    // request that waits for a seat goes without it, and the wait that finds out carries it.
    const m = machine(t, { sessions: 1 });
    const earlier = isoOf(T0 - 10 * MINUTE);
    const entry = { request_id: "CA-7K2M9Q", state: "waits_for_slot", session: null, session_id: null, pid: null, starts: 1, why: "again", claimed_at: earlier, session_started_at: earlier, last_hold_at: earlier };
    writeFileSync(
      join(m.dir, "dispatcher.json"),
      JSON.stringify({ format: 1, plugin: "0.8.6", pid: 1, started_at: earlier, state: "all_slots_busy", state_since: earlier, state_detail: null, last_wait: null, requests: [entry], other_work: null }),
    );
    const d = dispatcherOf(m);
    for (let i = 0; i < 10; i += 1) d.doable.give(waitAnswer({ takes_plan_limit: true }));
    await d.to(0);
    endWith(d.sessions.started[0], planLimitOutput(sessionIdOf(d.sessions.started[0]), weekly));
    await d.to(20 * SECOND);
    assert.ok(d.doable.holdsOf("CA-7K2M9Q").every((call) => call.planLimitUntil === null));
    assert.deepEqual(
      d.doable.waits().map((call) => [(call.at - T0) / SECOND, call.waitSeconds, call.planLimitUntil]),
      [[5, 0, header]],
    );
    addBot2(m);
    await d.to(60 * SECOND);
    assert.equal(markers(m.dir).at(-1).seat, "bot2");
    assert.deepEqual(
      d.doable.waits().slice(1).map((call) => [(call.at - T0) / SECOND, call.waitSeconds, call.planLimitUntil]),
      [[35, 0, null]],
    );
    await d.stop();
  }
});

test("a remove-seat of the only seat with room just before a request's session starts: no session starts, and the dispatcher goes on", async (t) => {
  const m = machine(t, { sessions: 1, seats: ["bot2"] });
  writeSaved(m, { seats: [limited("default", T0 + 2 * 60 * MINUTE)] });
  const config = JSON.parse(readFileSync(join(m.dir, "config.json"), "utf8"));
  const removed = { ...config, effort: "high" };
  delete removed.seats;
  const without = join(m.base, "config-with-no-seat.json");
  writeFileSync(without, JSON.stringify(removed));
  // session-effort runs `claude --help` after the dispatcher found a seat with room, when the effort of config.json
  // changed: from its second run on, this one writes config.json with no seat, as a remove-seat at that moment does.
  const ran = join(m.base, "help-ran");
  writeFileSync(
    m.claude,
    `#!/bin/bash\nif [ "$1" = --help ]; then\n[ -e ${q(ran)} ] && /bin/cp ${q(without)} ${q(join(m.dir, "config.json"))}\n: > ${q(ran)}\nprintf '%s\\n' ${q(HELP_WITH_EFFORT)}\nexit 0\nfi\n`,
    { mode: 0o700 },
  );
  const d = dispatcherOf(m);
  await d.to(0);
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...config, effort: "high" }));
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(30 * SECOND);
  assert.equal(d.outcome(), null);
  assert.equal(d.sessions.started.length, 0);
  assert.deepEqual(picked(entryOf(m, "CA-7K2M9Q"), ["state", "seat"]), { state: "waits_for_slot", seat: null });
  assert.deepEqual([saved(m).state, saved(m).seats.map((seat) => seat.name)], ["plan_limit", ["default"]]);
  await d.stop();
});

test("a sign-in that does not work, on a machine with added seats: the seat gets no session for 30 minutes, and the end does not count while another seat has no sign-in hold; when every seat waits for a sign-in, it counts and the dispatcher waits for a person until the first hold ends", async (t) => {
  const m = machine(t, { sessions: 1, seats: ["bot2"] });
  const d = dispatcherOf(m);
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(5 * SECOND);
  const [first] = d.sessions.started;
  endWith(first, signInOutput(sessionIdOf(first)));
  await d.to(10 * SECOND);
  assert.equal(seatOf(m, "default").sign_in_until, isoOf(T0 + 10 * SECOND + 30 * MINUTE));
  assert.equal(d.sessions.started.length, 2);
  assert.deepEqual(picked(markers(m.dir).at(-1), ["why", "start", "seat"]), { why: "again", start: 1, seat: "bot2" });
  assert.equal(saved(m).state, "all_slots_busy");
  // bot2's sign-in does not work either: no other seat can take the request, so the end counts, as a failed start.
  const second = d.sessions.started[1];
  endWith(second, signInOutput(sessionIdOf(second), "Not logged in · Please run /login"));
  await d.to(15 * SECOND);
  assert.equal(seatOf(m, "bot2").sign_in_until, isoOf(T0 + 15 * SECOND + 30 * MINUTE));
  assert.equal(entryOf(m, "CA-7K2M9Q").starts, 1);
  assert.deepEqual([saved(m).state, saved(m).state_detail], ["waits_for_person", "every seat needs a sign-in"]);
  const waits = d.doable.waits().length;
  await d.to(10 * SECOND + 30 * MINUTE - 5 * SECOND);
  assert.equal(d.sessions.started.length, 2);
  assert.equal(d.doable.waits().length, waits);
  // `default`'s hold ends first: the request gets it, as its start 2.
  await d.to(10 * SECOND + 30 * MINUTE);
  assert.equal(d.sessions.started.length, 3);
  assert.deepEqual(picked(markers(m.dir).at(-1), ["why", "start", "seat"]), { why: "again", start: 2, seat: "default" });
  await d.stop();
});

for (const { what, seats, output } of [
  {
    what: "an organization's limit (its limit_kind)",
    seats: ["bot2"],
    output: (id) => planLimitOutput(id, { resetsAt: epochOf(T0 + 60 * MINUTE), limitKind: "org_spend_cap", text: "You've hit your monthly spend limit · resets Jan 1" }),
  },
  { what: "an organization's limit (its text)", seats: ["bot2"], output: (id) => planLimitOutput(id, { resetsAt: epochOf(T0 + 60 * MINUTE), text: "Your org is out of usage · resets Jan 1" }) },
  { what: "a sign-in that does not work, on a machine with no added seat", seats: [], output: (id) => signInOutput(id) },
]) {
  test(`${what} ends a session as any other end: it counts, a short one is a failed start, and no seat gets a mark`, async (t) => {
    const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1, seats });
    endWith(session, output(sessionIdOf(session)));
    await d.to(10 * SECOND);
    assert.equal(saved(m).state, "paused_after_failed_start");
    assert.equal(entryOf(m, "CA-7K2M9Q").starts, 1);
    assert.ok(saved(m).seats.every((seat) => seat.plan_limit_until === null && seat.sign_in_until === null));
    await d.stop();
  });
}

test("the capability summary and service work run only on the seat default: while it has no room, the summary waits and service work does not start, and requests go to the added seats", async (t) => {
  const m = machine(t, { capabilities: null, seats: ["bot2"] });
  writeSaved(m, { seats: [limited("default", T0 + 10 * MINUTE, "five_hour")] });
  const d = dispatcherOf(m);
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(5 * SECOND);
  d.doable.give(waitAnswer({ service_work: { services: [{ id: "vpn", label: "Office VPN" }], note: "Check the VPN." } }));
  await d.to(10 * MINUTE - 5 * SECOND);
  assert.deepEqual(
    markers(m.dir).map((marker) => [marker.work, marker.seat]),
    [["request", "bot2"]],
  );
  assert.equal(existsSync(join(m.dir, "service-work.json")), false);
  // `default` has room again: the summary starts on it, in the free slot.
  await d.to(10 * MINUTE);
  assert.deepEqual(
    markers(join(m.dir, "sessions", "2")).map((marker) => [marker.work, marker.seat]),
    [["capability_summary", "default"]],
  );
  assert.equal(saved(m).other_work.seat, "default");
  await d.stop();
});

test("a capability summary session that ends at the plan limit starts again once default has room", async (t) => {
  const m = machine(t, { capabilities: null });
  const d = dispatcherOf(m);
  await d.to(0);
  const [summary] = d.sessions.started;
  endWith(summary, planLimitOutput(sessionIdOf(summary), { resetsAt: epochOf(T0 + 10 * MINUTE) }), 0);
  const summaries = () => markers(m.dir).filter((marker) => marker.work === "capability_summary").length;
  await d.to(11 * MINUTE - 5 * SECOND);
  assert.equal(summaries(), 1);
  await d.to(11 * MINUTE);
  assert.equal(summaries(), 2);
  await d.stop();
});

test("at a plan limit, the self-update does not wait for the requests that wait for a seat", async (t) => {
  const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { autoUpdate: false });
  d.doable.give(waitAnswer({ takes_plan_limit: true, update: { version: "9.0.0" } }));
  await d.to(10 * SECOND);
  // While the request's session runs, the dispatcher drains.
  assert.equal(saved(m).state, "drains_for_update");
  endWith(session, planLimitOutput(sessionIdOf(session), { resetsAt: epochOf(T0 + 60 * MINUTE) }));
  await d.to(15 * SECOND);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "waits_for_slot");
  assert.deepEqual([saved(m).state, saved(m).state_detail], ["waits_for_person", "a person must update the plugin to 9.0.0"]);
  await d.stop();
});

test("a dispatcher's start restores the seats before it judges a session that ended while no dispatcher ran: its plan-limit end makes the seat's mark later, never earlier, and does not count; a session that was still starting gives back no start", async (t) => {
  const m = machine(t, { seats: ["bot2"] });
  const [sessionId, startingId] = [randomUUID(), randomUUID()];
  const earlier = isoOf(T0 - 10 * MINUTE);
  writeSaved(m, {
    seats: [limited("default", T0 + 5 * MINUTE, "five_hour"), { name: "bot2", plan_limit_until: null, plan_limit_type: null, sign_in_until: isoOf(T0 + 20 * MINUTE) }],
    takes: true,
    requests: [
      { request_id: "CA-7K2M9Q", state: "running", session: 1, session_id: sessionId, seat: "default", pid: null, starts: 1, why: "new", claimed_at: earlier, session_started_at: earlier, last_hold_at: earlier },
      // Its start 2 was not counted yet: the dispatcher before this one ended right after the session's start.
      { request_id: "CA-BBBBB2", state: "starting", session: 2, session_id: startingId, seat: "default", pid: null, starts: 1, why: "again", claimed_at: earlier, session_started_at: earlier, last_hold_at: earlier },
    ],
  });
  writeFileSync(join(m.dir, "session.jsonl"), planLimitOutput(sessionId, { resetsAt: epochOf(T0 + 30 * MINUTE) }));
  // The second end, judged after the first, gives an earlier reset: the mark stays the first one's.
  mkdirSync(join(m.dir, "sessions", "2"), { recursive: true });
  writeFileSync(join(m.dir, "sessions", "2", "session.jsonl"), planLimitOutput(startingId, { resetsAt: epochOf(T0 + 15 * MINUTE), rateLimitType: "five_hour" }));
  const d = dispatcherOf(m);
  await d.to(0);
  assert.deepEqual(seatOf(m, "default"), limited("default", T0 + 31 * MINUTE));
  assert.equal(seatOf(m, "bot2").sign_in_until, isoOf(T0 + 20 * MINUTE));
  assert.deepEqual(picked(entryOf(m, "CA-7K2M9Q"), ["state", "starts", "seat"]), { state: "waits_for_slot", starts: 0, seat: null });
  assert.deepEqual(picked(entryOf(m, "CA-BBBBB2"), ["state", "starts", "seat"]), { state: "waits_for_slot", starts: 1, seat: null });
  // No seat has room, and Doable takes the plan-limit time: the hold of the request carries `default`'s.
  assert.equal(saved(m).state, "plan_limit");
  assert.deepEqual(
    d.doable.holdsOf("CA-7K2M9Q").map((call) => call.planLimitUntil),
    ["2026-12-09T10:31:00Z"],
  );
  // bot2's sign-in hold ends first: the requests get bot2, as their starts 1 and 2.
  await d.to(20 * MINUTE - 5 * SECOND);
  assert.equal(d.sessions.started.length, 0);
  await d.to(20 * MINUTE);
  assert.deepEqual(
    markers(m.dir).concat(markers(join(m.dir, "sessions", "2"))).filter((marker) => marker.at === isoOf(T0 + 20 * MINUTE)).map((marker) => picked(marker, ["request_id", "start", "seat"])),
    [
      { request_id: "CA-7K2M9Q", start: 1, seat: "bot2" },
      { request_id: "CA-BBBBB2", start: 2, seat: "bot2" },
    ],
  );
  await d.stop();
});

for (const { what, resetsAt } of [
  { what: "a reset that passed", resetsAt: epochOf(T0 - 10 * MINUTE) },
  { what: "no reset", resetsAt: undefined },
  { what: "a reset in milliseconds", resetsAt: epochOf(T0 + 3 * 24 * 60 * MINUTE) * 1000 },
  { what: "a reset past the last time that a date can hold", resetsAt: 1e13 },
]) {
  test(`a plan-limit end with ${what}: the seat waits one hour from the end, and no session starts on it before`, async (t) => {
    const { m, d, session } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
    endWith(session, planLimitOutput(sessionIdOf(session), { resetsAt }));
    await d.to(10 * SECOND);
    assert.equal(seatOf(m, "default").plan_limit_until, isoOf(T0 + 10 * SECOND + 60 * MINUTE));
    assert.equal(entryOf(m, "CA-7K2M9Q").starts, 0);
    await d.to(10 * SECOND + 60 * MINUTE - 5 * SECOND);
    assert.equal(d.sessions.started.length, 1);
    await d.to(10 * SECOND + 60 * MINUTE);
    assert.equal(d.sessions.started.length, 2);
    await d.stop();
  });
}

test("Doable MCP's client sends the plan-limit time in its header only on a call that carries it", async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), "code-agent-dispatcher-plugin-"));
  t.after(() => rmSync(pluginDir, { recursive: true, force: true }));
  const doable = await httpDoable(t, "CA-7K2M9Q");
  writeFileSync(
    join(pluginDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { doable: { type: "http", url: doable.url, headers: { Authorization: "Bearer ${DOABLE_API_KEY}", "X-Doable-Plugin-Version": RELEASE } } } }),
  );
  const m = machine(t, { pluginDir });
  const client = doableClient({ dir: m.dir, env: m.env });
  const header = "2026-12-09T12:01:00Z";
  const hold = "/context-agent/requests/CA-7K2M9Q/hold";
  await client.wait({ waitSeconds: 0, capabilities: null, effort: "xhigh", sessions: 2, planLimitUntil: header });
  await client.hold("CA-7K2M9Q", { effort: "xhigh", planLimitUntil: header });
  await client.hold("CA-7K2M9Q", { effort: "xhigh" });
  await client.failed("CA-7K2M9Q", "Two sessions ended with no result.", { effort: "xhigh" });
  assert.deepEqual(
    doable.calls.map((call) => [call.path, call.headers["x-doable-context-agent-plan-limit-until"]]),
    [
      ["/context-agent/wait", header],
      [hold, header],
      [hold, undefined],
      ["/context-agent/requests/CA-7K2M9Q/failed", undefined],
    ],
  );
});

// ---------------------------------------------------------------------------------------------------------------------
// The real dispatcher command with real sessions
// ---------------------------------------------------------------------------------------------------------------------

// A fake Doable MCP over HTTP: the first wait gives the request `id`, later waits give nothing after a second, and each
// hold says working. It keeps each call's route and headers.
async function httpDoable(t, id) {
  const calls = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => {
      calls.push({ path: request.url, headers: request.headers, body: text });
      const answer = (json) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(json));
      };
      if (request.url === "/context-agent/wait") {
        const first = calls.filter((call) => call.path === "/context-agent/wait").length === 1;
        const json = waitAnswer(first ? { request: { id, status: "working", machine: MACHINE, cancel_requested: false } } : {}).json;
        if (first) answer(json);
        else setTimeout(() => answer(json), 1000);
      } else answer(working(request.url.split("/")[3]).json);
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { calls, url: `http://127.0.0.1:${server.address().port}/mcp` };
}

async function until(what, check, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

function dispatchCommand(m) {
  const child = spawn(process.execPath, [script, "dispatch", "--dir", m.dir], { env: m.env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  return { child, output: () => output };
}

test("the dispatch command starts a real session through the real startSession; the session goes on when the dispatcher ends, and the next dispatcher takes it over", async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), "code-agent-dispatcher-plugin-"));
  t.after(() => rmSync(pluginDir, { recursive: true, force: true }));
  const doable = await httpDoable(t, "CA-7K2M9Q");
  writeFileSync(
    join(pluginDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { doable: { type: "http", url: doable.url, headers: { Authorization: "Bearer ${DOABLE_API_KEY}", "X-Doable-Plugin-Version": RELEASE } } } }),
  );
  // The session: its init line, then one line every 200 ms until it is stopped.
  const init = JSON.stringify({ type: "system", subtype: "init", permissionMode: "bypassPermissions", tools: ["mcp__plugin_doable-code-context_doable__update_context_agent_request"] });
  const m = machine(t, { sessions: 1, pluginDir, session: `printf '%s\\n' ${q(init)}\nwhile true; do echo '{"type":"tick"}'; sleep 0.2; done` });
  const first = dispatchCommand(m);
  t.after(() => first.child.kill("SIGKILL"));
  const entry = await until("the first session", () => {
    const file = join(m.dir, "dispatcher.json");
    if (!existsSync(file)) return null;
    const found = JSON.parse(readFileSync(file, "utf8")).requests.find((one) => one.state === "running" && one.pid !== null);
    return found && readFileSync(join(m.dir, "session.jsonl"), "utf8").includes('{"type":"tick"}') ? found : null;
  });
  t.after(() => {
    // Each session of this test, found by its claude command (the machine's folder is gone by now): also a second one,
    // which a take-over that failed would start.
    const table = execFileSync("ps", ["-A", "-ww", "-o", "pid=", "-o", "command="], { encoding: "utf8" });
    for (const line of table.split("\n")) {
      const row = /^\s*(\d+)\s(.*)$/.exec(line);
      if (row === null || !row[2].includes(m.claude)) continue;
      try {
        process.kill(Number(row[1]), "SIGKILL");
      } catch {
        // The session ended already.
      }
    }
  });
  const wait = doable.calls[0];
  assert.equal(wait.headers.authorization, `Bearer ${KEY}`);
  assert.equal(wait.headers["x-doable-machine"], MACHINE);
  assert.equal(wait.headers["x-doable-plugin-version"], RELEASE);
  assert.equal(wait.headers["x-doable-context-agent-effort"], "xhigh");
  assert.equal(wait.headers["x-doable-context-agent-sessions"], "1");
  assert.deepEqual(JSON.parse(wait.body), { wait_seconds: 0, capabilities: CAPABILITIES });
  first.child.kill("SIGTERM");
  const code = await new Promise((done) => first.child.once("exit", (exitCode) => done(exitCode)));
  assert.equal(code, 0, first.output());
  // The session still runs and still writes to its file.
  const size = statSync(join(m.dir, "session.jsonl")).size;
  await until("more output of the session", () => statSync(join(m.dir, "session.jsonl")).size > size, 5000);
  process.kill(entry.pid, 0);
  const second = dispatchCommand(m);
  t.after(() => second.child.kill("SIGKILL"));
  const holdsBefore = doable.calls.filter((call) => call.path === "/context-agent/requests/CA-7K2M9Q/hold").length;
  const taken = await until("the take-over", () => {
    const now = JSON.parse(readFileSync(join(m.dir, "dispatcher.json"), "utf8"));
    return now.pid === second.child.pid ? now : null;
  });
  assert.deepEqual(
    (({ state, session_id, pid, starts }) => ({ state, session_id, pid, starts }))(taken.requests[0]),
    { state: "running", session_id: entry.session_id, pid: entry.pid, starts: 1 },
  );
  await until("the hold of the second dispatcher", () => doable.calls.filter((call) => call.path === "/context-agent/requests/CA-7K2M9Q/hold").length > holdsBefore, 5000);
  // No second session started: one marker line.
  assert.equal(markers(m.dir).length, 1);
  second.child.kill("SIGTERM");
  assert.equal(await new Promise((done) => second.child.once("exit", (exitCode) => done(exitCode))), 0, second.output());
});
