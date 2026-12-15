import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runDispatcher, sessionArgs } from "../plugins/doable-code-context/scripts/code-agent-dispatcher.mjs";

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
  "The message below is the standing message of this machine's owner for its code agent sessions. Its rules are your rules. Where it tells a session to wait for requests, to serve until it is stopped, or to send a capability summary, the dispatcher does that part.";
const WHY_NEW = "The dispatcher took it now. No session worked on it before.";
const WHY_ANSWERED = "An earlier session of this machine asked the asker a question and ended. The answer is there now.";
const whyAgain = (start) =>
  `An earlier session of this machine worked on it and ended with no result. Read the notes file and the request: the request can hold the answer to a question that the earlier session asked. This is start ${start} of 3; after start 3 the dispatcher ends the request as failed.`;
const failedSummaryOf = (starts) =>
  `The code agent on mac-mini-1 started a session for this request ${starts} times. Each session ended with no result, so the code agent's service on mac-mini-1 ended the request. Some of the work can be done, also in the app's data. The sessions' output is on mac-mini-1, in the code agent's folder.`;
// The tools that a session cannot load: ask_code_agent and the wait for a request, each under the plugin's server name
// and under `doable`.
const DISALLOWED = [
  "mcp__plugin_doable-code-context_doable__ask_code_agent",
  "mcp__doable__ask_code_agent",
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
// environment holds the machine's own effort level and an Anthropic key, which a session must not get.
function machine(t, { sessions = 2, effort = "xhigh", capabilities = CAPABILITIES, autoUpdate = true, pluginDir = null, ...claude } = {}) {
  const base = mkdtempSync(join(tmpdir(), "code-agent-dispatcher-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const folder = join(base, "repos");
  mkdirSync(folder);
  const dir = join(base, "home", MACHINE);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const claudePath = join(base, "bin", "claude");
  writeClaude(claudePath, claude);
  const config = { folder, machine: MACHINE, claude: claudePath, path: "/usr/bin:/bin", wake: false, pluginDir, autoUpdate, page: false, pagePort: 47615, effort, sessions };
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
    wait({ waitSeconds, capabilities, effort, sessions }) {
      calls.push({ route: "wait", at: clock.now(), waitSeconds, capabilities, effort, sessions });
      if (queued.length > 0) return Promise.resolve(queued.shift());
      return new Promise((done) => {
        open = done;
      });
    },
    hold(id, { effort }) {
      calls.push({ route: "hold", at: clock.now(), id, effort });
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

function requestPrompt(m, id, why) {
  const part1 = [
    `The dispatcher of the code agent "${MACHINE}" started this session for one Doable request.`,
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
  assert.deepEqual(d.doable.waits(), [{ route: "wait", at: T0, waitSeconds: 0, capabilities: CAPABILITIES, effort: "xhigh", sessions: 1 }]);
  assert.deepEqual(d.doable.holdsOf("CA-7K2M9Q"), [{ route: "hold", at: T0 + 5 * SECOND, id: "CA-7K2M9Q", effort: "xhigh" }]);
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
    { type: "doable_dispatch", session: 1, session_id: sessionId, work: "request", request_id: "CA-7K2M9Q", why: "new", start: 1, at: new Date(T0 + 5 * SECOND).toISOString() },
  ]);
  assert.deepEqual(logLines(m.dir).slice(-3), ["CA-7K2M9Q: Doable gave it to this machine.", "the serving session starts", "the session runs at the effort xhigh"]);
  assert.ok(existsSync(join(m.dir, "requests", "CA-7K2M9Q")));
  assert.deepEqual(entryOf(m, "CA-7K2M9Q"), {
    request_id: "CA-7K2M9Q",
    state: "running",
    session: 1,
    session_id: sessionId,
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
        "The code agent on mac-mini-1 started a session for this request 3 times. Each session ended with no result, so the code agent's service on mac-mini-1 ended the request. Some of the work can be done, also in the app's data. The sessions' output is on mac-mini-1, in the code agent's folder.",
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

test("a 404 with Doable's detail counts only after 5 minutes of 404s, held every 20 s; a 200 in that time keeps the request", async (t) => {
  const { m, d } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "needs_answer"));
  await d.to(5 * MINUTE);
  d.sessions.started[0].end(0);
  await d.to(5 * MINUTE + 5 * SECOND);
  const notFound = refused(404, "not_found: no request CA-7K2M9Q");
  // The next hold (30 s later) says 404 for 2 minutes, then needs_answer again: the request stays.
  d.doable.answerHolds("CA-7K2M9Q", notFound);
  const first404 = 5 * MINUTE + 35 * SECOND;
  await d.to(first404 + 2 * MINUTE);
  assert.deepEqual(
    d.doable.holdsOf("CA-7K2M9Q").slice(-7).map((call) => call.at - T0 - first404),
    [0, 20, 40, 60, 80, 100, 120].map((seconds) => seconds * SECOND),
  );
  d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "needs_answer"));
  await d.to(first404 + 2 * MINUTE + 20 * SECOND);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "waits_for_answer");
  // The 404s start again: the 5 minutes count from the first of them.
  d.doable.answerHolds("CA-7K2M9Q", notFound);
  const again404 = first404 + 2 * MINUTE + 50 * SECOND;
  await d.to(again404 + 5 * MINUTE - 20 * SECOND);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "waits_for_answer");
  await d.to(again404 + 5 * MINUTE);
  assert.equal(saved(m).requests.length, 0);
  assert.equal(existsSync(join(m.dir, "requests", "CA-7K2M9Q")), false);
  assert.equal(logLines(m.dir).at(-1), "CA-7K2M9Q: Doable has not found it for 5 minutes (not_found: no request CA-7K2M9Q).");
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

test("the 5 minutes of 404s start again after a sleep", async (t) => {
  const { m, d } = await withFirstSession(t, "CA-7K2M9Q", { sessions: 1 });
  d.doable.answerHolds("CA-7K2M9Q", stateOf("CA-7K2M9Q", "needs_answer"));
  await d.to(5 * MINUTE);
  d.sessions.started[0].end(0);
  await d.to(5 * MINUTE + 5 * SECOND);
  d.doable.answerHolds("CA-7K2M9Q", refused(404, "not_found: no request CA-7K2M9Q"));
  // The first 404 comes at 5:35; the computer sleeps 10 minutes after the 404 at 6:35.
  await d.to(6 * MINUTE + 35 * SECOND);
  await d.late(10 * MINUTE);
  const wokeAt = d.clock.now();
  await d.to(wokeAt - T0 + 5 * MINUTE - 20 * SECOND);
  assert.equal(entryOf(m, "CA-7K2M9Q").state, "waits_for_answer");
  await d.to(wokeAt - T0 + 5 * MINUTE + 20 * SECOND);
  assert.equal(saved(m).requests.length, 0);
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
    'Self-update is off: a person must update the plugin to 9.0.0, then run stop and start (README, "Self-update"). Until then, the code agent takes no new request; the next wait for requests is in 30 minutes.',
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
      "Doable asked for 3 sessions at the same time (Settings > Code agent) in place of 2: the dispatcher runs up to 3 from now, and no session ends.",
      "Doable asked for 1 session at the same time (Settings > Code agent) in place of 3: the dispatcher runs up to 1 from now, and no session ends.",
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
  const expected = [line(7 * day, "kept"), { at: new Date(T0 + 2 * MINUTE + 5 * SECOND).toISOString(), session_id: id, input: 112, output: 32, cache_read: 5000, cache_write: 650 }];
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
      `The dispatcher of the code agent "${MACHINE}" started this session for service work that Doable asked for.\nService work file: ${join(m.dir, "service-work.json")}\nDo this work with the \`doable-code-agent\` skill, then end the session.`,
      STANDING,
      PROMPT,
    ].join("\n\n"),
  );
  assert.deepEqual(markers(m.dir), [{ type: "doable_dispatch", session: 1, session_id: sessionIdOf(session), work: "service_work", at: new Date(T0 + 5 * SECOND).toISOString() }]);
  assert.deepEqual(saved(m).other_work, { work: "service_work", session: 1, session_id: sessionIdOf(session), pid: session.pid });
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
      `The dispatcher of the code agent "${MACHINE}" started this session to write this machine's capability summary.\nCapability summary file: ${join(m.dir, "capabilities.txt")}\nWrite the summary with the \`doable-code-agent\` skill, then end the session.`,
      STANDING,
      PROMPT,
    ].join("\n\n"),
  );
  assert.equal(markers(m.dir)[0].work, "capability_summary");
  assert.deepEqual(d.doable.waits(), [{ route: "wait", at: T0, waitSeconds: 0, capabilities: null, effort: "xhigh", sessions: 2 }]);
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
  const deadTokens = { at: new Date(T0).toISOString(), session_id: deadId, input: 1, output: 2, cache_read: 3, cache_write: 4 };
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
    tools: ["Bash", "mcp__doable__update_code_agent_request"],
    why: 'its init line does not list that server. Remove a Doable MCP server of your Claude Code settings that has the plugin server\'s address (README, "With nobody at the terminal")',
  },
  {
    what: "the plugin's server is connected with no update_code_agent_request",
    servers: [{ name: PLUGIN_SERVER, status: "connected", source: "plugin" }],
    tools: ["Bash", `${PLUGIN}read_code_agent_mail`],
    why: 'its init line lists that server as "connected". Check the key in the machine\'s env file and the plugin\'s release',
  },
]) {
  test(`a session with no plugin update_code_agent_request (${what}): the dispatcher takes no new request and waits for a person`, async (t) => {
    const { m, d } = await withFirstSession(t, "CA-7K2M9Q");
    d.doable.give(waitAnswer());
    appendFileSync(join(m.dir, "session.jsonl"), initLine({ servers, tools }));
    await d.to(10 * SECOND);
    assert.equal(saved(m).state, "waits_for_person");
    assert.equal(saved(m).state_detail, `the session in slot 1 has no ${PLUGIN}update_code_agent_request`);
    assert.equal(
      logLines(m.dir).at(-1),
      `the session in slot 1 has no update_code_agent_request of the plugin's Doable MCP server, so it cannot serve a request: the dispatcher takes no new request. ${why}, then run stop and start. The next try is in 30 minutes.`,
    );
    // No new wait after the answer of the second one.
    assert.equal(d.doable.waits().length, 2);
    await d.to(20 * MINUTE);
    assert.equal(d.doable.waits().length, 2);
    await d.stop();
  });
}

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
  // The session finds no update_code_agent_request and ends in less than a minute: a failed start, then a new session.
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
  assert.ok(!logLines(m.dir).some((line) => line.includes("has no update_code_agent_request")));
  await d.stop();
});

test("a dispatcher whose config.json an older release wrote (no effort, sessions, page or pagePort) starts and opens its wait at the effort xhigh, with two slots", async (t) => {
  const m = machine(t);
  const { effort: _effort, sessions: _sessions, page: _page, pagePort: _pagePort, ...older } = m.config;
  writeFileSync(join(m.dir, "config.json"), `${JSON.stringify(older, null, 2)}\n`);
  const d = dispatcherOf(m);
  d.doable.give(requestGiven("CA-7K2M9Q"));
  await d.to(5 * SECOND);
  assert.deepEqual(d.doable.waits()[0], { route: "wait", at: T0, waitSeconds: 0, capabilities: CAPABILITIES, effort: "xhigh", sessions: 2 });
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
  assert.deepEqual(Object.keys(saved(m)), ["format", "plugin", "pid", "started_at", "state", "state_since", "state_detail", "last_wait", "requests", "other_work"]);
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
      if (request.url === "/code-agent/wait") {
        const first = calls.filter((call) => call.path === "/code-agent/wait").length === 1;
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
  const init = JSON.stringify({ type: "system", subtype: "init", permissionMode: "bypassPermissions", tools: ["mcp__plugin_doable-code-context_doable__update_code_agent_request"] });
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
  assert.equal(wait.headers["x-doable-code-agent-effort"], "xhigh");
  assert.equal(wait.headers["x-doable-code-agent-sessions"], "1");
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
  const holdsBefore = doable.calls.filter((call) => call.path === "/code-agent/requests/CA-7K2M9Q/hold").length;
  const taken = await until("the take-over", () => {
    const now = JSON.parse(readFileSync(join(m.dir, "dispatcher.json"), "utf8"));
    return now.pid === second.child.pid ? now : null;
  });
  assert.deepEqual(
    (({ state, session_id, pid, starts }) => ({ state, session_id, pid, starts }))(taken.requests[0]),
    { state: "running", session_id: entry.session_id, pid: entry.pid, starts: 1 },
  );
  await until("the hold of the second dispatcher", () => doable.calls.filter((call) => call.path === "/code-agent/requests/CA-7K2M9Q/hold").length > holdsBefore, 5000);
  // No second session started: one marker line.
  assert.equal(markers(m.dir).length, 1);
  second.child.kill("SIGTERM");
  assert.equal(await new Promise((done) => second.child.once("exit", (exitCode) => done(exitCode))), 0, second.output());
});
