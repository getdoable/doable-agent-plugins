import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { maskSecrets } from "../plugins/doable-code-context/scripts/code-agent-page.mjs";
import { DIFFER_WORDS, addedSeatsOf, folderTrusted, importLine, seatItemStates, settingsCredentials } from "../plugins/doable-code-context/scripts/code-agent-seats.mjs";
import { ServiceHelper } from "../plugins/doable-code-context/scripts/code-agent-service-checks.mjs";
import { hasSignInCheck, signInOf } from "../plugins/doable-code-context/scripts/code-agent-usage.mjs";
import {
  ASKED_WAIT,
  DEFAULT_PAGE_PORT,
  addSeat,
  removeSeat,
  seatDifferKinds,
  seatMatchWays,
  seatsStatus,
  NEW_SESSION_AT_EFFORT,
  NEW_START_SCRIPT,
  PAGE_NOT_RUNNING,
  browser,
  checkPage,
  launchdPlist,
  limitedRun,
  outputAfter,
  parseArgs,
  remove,
  selfUpdate,
  service,
  serviceDir,
  sessionEffort,
  setup,
  takeUpdateLock,
  start,
  status,
  stop,
  updateRequest,
  writeStartScript,
} from "../plugins/doable-code-context/scripts/code-agent-service.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = join(root, "plugins", "doable-code-context");
const script = join(pluginRoot, "scripts", "code-agent-service.mjs");
const RELEASE = JSON.parse(readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8")).version;
// Built from parts, so that the release verifier's check for keys in the repository does not find a test key.
const PREFIX = ["sk", "doable", ""].join("-");
const KEY = `${PREFIX}test0123456789abcdefghijkl`;

// A value in single quotes, as the service script writes it into the start script (shellQuote).
const q = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
// The folder of the node that runs the tests: each PATH that a start script runs with holds it, because the start
// script runs this script's step after each session with the node of that PATH.
const NODE_DIR = dirname(process.execPath);
const NODE = join(NODE_DIR, "node");
// The PATH of the terminal that ran an older setup.
const SETUP_TERMINAL_PATH = `/srv/setup-terminal/bin:${NODE_DIR}:/usr/bin:/bin`;

// An entry of `claude plugin list --json`, as Claude Code 2.1.326 writes it, for the plugin installed at `installPath`.
const listEntry = (installPath, version = RELEASE) => ({
  id: "doable-code-context@doable",
  version,
  scope: "user",
  enabled: true,
  installPath,
  installedAt: "2026-11-25T10:00:00.000Z",
  lastUpdated: "2026-11-25T10:00:00.000Z",
});

// What `claude --help` of Claude Code 2.1.332 says of --effort, and the help of a Claude Code that has no --effort.
const HELP_WITH_EFFORT = `Options:
  --disallowedTools <tools...>          Comma or space-separated list of tool names to deny
  --effort <level>                      Effort level for the current session
                                        (low, medium, high, xhigh, max)
  -p, --print                           Print response and exit`;
const HELP_WITHOUT_EFFORT = `Options:
  --disallowedTools <tools...>          Comma or space-separated list of tool names to deny
  -p, --print                           Print response and exit (the effort level of a session is set with /effort)`;

// What `claude auth status --help` and `claude auth status` of Claude Code 2.1.351 print: its help, and its JSON for a
// folder with a sign-in (exit code 0) and for one with none (exit code 1).
const AUTH_STATUS_HELP = `Usage: claude auth status [options]

Show authentication status

Options:
  -h, --help  Display help for command
  --json      Output as JSON (default)
  --text      Output as plain text`;
const AUTH_SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }, null, 2);
const AUTH_NOT_SIGNED_IN = JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty", loginExpiresAt: null }, null, 2);

// A fake `claude` at `path`. `claude plugin list` runs the bash lines `list`, `claude plugin marketplace` the lines
// `marketplace`, `claude plugin update` the lines `update`, `claude --help` the lines `help` (by default, it prints the
// help of a Claude Code with --effort), `claude auth status --help` the lines `authHelp` (by default, the help of
// Claude Code 2.1.351), `claude auth status` the lines `auth` (by default, a sign-in), and any other call is the serving
// session, which runs the lines `session`. With `calls`, it writes the words of each plugin call to that file, and
// "session" for a session. It runs each command by its full path: start can run it from a shell with another PATH.
function fakeClaude(
  path,
  {
    list,
    marketplace = ":",
    update = ":",
    session = ":",
    help = `printf '%s\\n' ${q(HELP_WITH_EFFORT)}`,
    authHelp = `printf '%s\\n' ${q(AUTH_STATUS_HELP)}`,
    auth = `printf '%s\\n' ${q(AUTH_SIGNED_IN)}`,
    calls = null,
  },
) {
  mkdirSync(dirname(path), { recursive: true });
  const note = (words) => (calls === null ? "" : `printf '%s\\n' ${words} >> ${q(calls)}\n`);
  writeFileSync(
    path,
    `#!/bin/bash
if [ "$1" = --help ]; then
${help}
exit 0
fi
if [ "$1" = auth ] && [ "$2" = status ]; then
if [ "$3" = --help ]; then
${authHelp}
exit 0
fi
${auth}
exit 0
fi
if [ "$1" = plugin ]; then
${note('"$*"')}case "$2" in
list) ${list} ;;
marketplace) ${marketplace} ;;
update) ${update} ;;
esac
exit 0
fi
${note("session")}${session}
`,
    { mode: 0o700 },
  );
}

// A machine's home for the service, a folder with repositories, a fake `claude` that lists this checkout's plugin as
// installed (in a folder whose name holds a quote), and no launch: the tests write the files that setup writes and
// check them, and never start launchd or a session. The fakes `oldClaude` and `otherClaude` are the claude commands of
// the terminal that ran an older setup, and of another shell. PATH holds node: the start script's steps run it.
function machine() {
  const base = mkdtempSync(join(tmpdir(), "code-agent-service-"));
  const folder = join(base, "repos");
  mkdirSync(join(folder, ".doable"), { recursive: true });
  const prompt = join(base, "prompt.md");
  writeFileSync(prompt, "Serve Doable requests in this folder with the `doable-code-agent` skill.\n\nRules for this session:\n- Never write to production.\n");
  const listFile = join(base, "plugin-list.json");
  writeFileSync(listFile, JSON.stringify([listEntry(pluginRoot)]));
  const claude = join(base, "claude's bin", "claude");
  const oldClaude = join(base, "setup terminal's", "bin", "claude");
  const otherClaude = join(base, "other", "claude");
  for (const path of [claude, oldClaude, otherClaude]) fakeClaude(path, { list: `/bin/cat ${q(listFile)}` });
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    DOABLE_API_KEY: KEY,
    DOABLE_CODE_AGENT_HOME: join(base, "home"),
    DOABLE_CLAUDE_BIN: claude,
    DOABLE_CODE_AGENT_NO_LAUNCH: "1",
    // The helper of a start script that a test launches sends no report to Doable MCP.
    DOABLE_CODE_AGENT_NO_REPORT: "1",
    // No config file of Claude Code, so no chosen Chrome. Without it, the tests would read the developer's own file.
    CLAUDE_CONFIG_DIR: join(base, "claude-config"),
  };
  return { base, folder, prompt, env, claude, oldClaude, otherClaude, listFile };
}

// The environment of a start script that a test runs: the short PATH of launchd, and no report of the helper to Doable
// MCP (the start script runs the helper next to the session, also with the page off).
const RUN_ENV = { PATH: "/usr/bin:/bin", DOABLE_CODE_AGENT_NO_REPORT: "1" };
// A start script that setup or start launches gets the environment of this test's process (the launch passes none):
// with this, its helper sends no report to Doable MCP either.
process.env.DOABLE_CODE_AGENT_NO_REPORT = "1";

// service.log's lines with no time. With the page off, the start script still runs the helper, and writes when it
// starts and stops: a test of the start script reads the lines without them, and the helper's own test reads them
// (helperLogLines).
const noTime = (line) => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /, "");
const HELPER_LINE = /^the helper (?:starts, with the page off|\(process \d+\) stopped\.)$/;
const helperLogLines = (dir) => readFileSync(join(dir, "service.log"), "utf8").trim().split("\n").map(noTime);
const logLines = (dir) => helperLogLines(dir).filter((line) => !HELPER_LINE.test(line));
// The start script's line when the dispatcher ended with `code`, and the seconds until it starts again.
const dispatcherEnded = (code, pause = 300) => `the dispatcher ended with code ${code}; it starts again in ${pause} seconds`;

// A `node` at `path` for a start script that a test runs: the dispatch command runs the bash lines `dispatch` in place of
// the dispatcher, whose calls would reach the Doable MCP of the plugin's .mcp.json (in these lines, $4 is the machine's
// folder), and ends with code 0 unless they end it; each other command runs this test's node, by exec, or with `child`
// as its child, as a version manager's shim does (it passes no signal on).
function writeNode(path, dispatch, { child = false } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/bash\nif [ "\${2-}" = dispatch ]; then\n${dispatch}\nexit 0\nfi\n${child ? "" : "exec "}${q(NODE)} "$@"\n`, { mode: 0o700 });
}

// The environment of a setup whose start script a test runs: on its PATH, a `sleep` that writes each call to `calls`
// and does not wait, and a `node` that runs the bash lines `dispatch` in place of the dispatcher (writeNode).
function scriptEnv(m, calls, dispatch, { child = false } = {}) {
  const bin = join(m.base, "fake-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "sleep"), `#!/bin/bash\nprintf 'sleep %s\\n' "$1" >> ${q(calls)}\n`, { mode: 0o700 });
  writeNode(join(bin, "node"), dispatch, { child });
  return { ...m.env, PATH: `${bin}:${m.env.PATH}` };
}

// The bash lines of the fake dispatchers of scriptEnv: the n-th one runs the lines of the file `dispatch-<n>.sh` of
// `base` when there is one, and the dispatcher `last` ends the start script's loop (the stop file).
const dispatchersInTurn = (base, dir, last) => {
  const count = q(join(base, "dispatchers"));
  return `n=$(( $(/bin/cat ${count} 2>/dev/null || echo 0) + 1 )); echo $n > ${count}
if [ -f ${q(base)}/dispatch-$n.sh ]; then . ${q(base)}/dispatch-$n.sh; fi
if [ $n = ${last} ]; then /usr/bin/touch ${q(join(dir, "stopped"))}; fi`;
};

// A key of an MCP server in Claude Code's config file, next to the choice of the Chrome.
const CONFIG_SECRET = "mcp-server-secret";

// Claude Code's config file on the machine, with this choice of a Chrome (undefined: none).
function writeClaudeConfig(m, chromeExtension) {
  mkdirSync(m.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const config = { mcpServers: { tracker: { env: { TOKEN: CONFIG_SECRET } } }, chromeExtension, numStartups: 7 };
  writeFileSync(join(m.env.CLAUDE_CONFIG_DIR, ".claude.json"), JSON.stringify(config, null, 2));
}

const CHOSEN_CHROME = { pairedDeviceId: "0b6c2a4e-1111-4222-8333-944445555666", pairedDeviceName: "QA Mac" };

// The start script's line that runs the dispatcher with the node `node` of its PATH: with self-update on (`update`), it
// names the plugin that Claude Code installed in the user scope from the marketplace doable.
const dispatchLine = (node, update = true) =>
  `${q(node)} ${q(script)} dispatch --dir "$dir"${update ? " --plugin 'doable-code-context@doable' --scope 'user'" : ""} >> "$dir/service.log" 2>&1\n`;

// What the machine's config.json holds.
const configOf = (dir) => JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));

const NOT_STARTED = 'The context agent "mac-mini-1": not started (DOABLE_CODE_AGENT_NO_LAUNCH is set).';
// What setup, start and status say of the sessions of "mac-mini-1" with no --sessions (README, "Sessions").
const SESSIONS_LINE =
  'Sessions: 2 at the same time, all under the name "mac-mini-1" in Doable: the dispatcher starts one session for each request. Doable\'s Settings > Context agent can set the number for the organization, and it then wins over --sessions. With no number there, to change it, run stop, then start --machine mac-mini-1 --sessions <1 to 4> (README, "Sessions").';
const KEEP_CHROME_OPEN =
  "It uses Claude in Chrome: keep Chrome open on this machine with the Claude in Chrome extension connected.";
// The note of a machine on which the person chose no Chrome in Claude Code.
const CHOOSE_CHROME =
  "close Chrome on your other computers, run `claude --chrome`, then /chrome, \"Choose browser\", and choose this machine's Chrome. Then run stop and start.";
const CHROME_NOTE = `${KEEP_CHROME_OPEN} No Chrome is chosen in Claude Code on this machine, so it does not use the browser. To choose one, ${CHOOSE_CHROME}`;

// Nothing of an allow list or of plugin 0.6.0's permission mode is left in a start script of this release.
function assertNoAllowRules(run) {
  for (const old of ["--allowedTools", "dontAsk", "Bash(", "Skill(", "mcp__claude-in-chrome"]) {
    assert.ok(!run.includes(old), `${old} in the start script:\n${run}`);
  }
}

test("setup keeps the key only in a file that only its owner can read, and never prints it", () => {
  const m = machine();
  const printed = [];
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, (line) => printed.push(line));
  const dir = serviceDir(m.env, "mac-mini-1");
  const envFile = join(dir, "env");
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.match(readFileSync(envFile, "utf8"), new RegExp(`export DOABLE_API_KEY='${KEY}'`));
  assert.match(readFileSync(envFile, "utf8"), /export DOABLE_MACHINE_NAME='mac-mini-1'/);
  assert.ok(!printed.join("\n").includes(KEY), printed.join("\n"));
  assert.ok(!readFileSync(join(dir, "prompt.md"), "utf8").includes(PREFIX));
  assert.ok(!readFileSync(join(dir, "run.sh"), "utf8").includes(KEY));
});

test("the start script runs the dispatcher in a loop until the stop file, and no session of its own", () => {
  const m = machine();
  const printed = [];
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, (line) => printed.push(line));
  const dir = serviceDir(m.env, "mac-mini-1");
  const run = readFileSync(join(dir, "run.sh"), "utf8");
  assert.ok(run.includes(dispatchLine(NODE)), run);
  assert.match(run, /^while \[ ! -e "\$dir\/stopped" \]; do$/m);
  assert.ok(run.includes("pause=${DOABLE_CODE_AGENT_RESTART_WAIT_S:-300}\n"), run);
  // The dispatcher starts each session with the claude command of config.json: the start script runs none, and has no
  // loop for each session.
  assert.ok(!run.includes("--permission-mode") && !run.includes(m.claude) && !run.includes("loop.pid") && !run.includes("sessions="), run);
  assertNoAllowRules(run);
  assert.match(run, /unset ANTHROPIC_API_KEY/);
  assert.match(run, /^export MCP_CONNECTION_NONBLOCKING=false$/m);
  // The sessions' output can hold a test login's password: the files that the script makes are the owner's only.
  assert.match(run, /^umask 077$/m);
  assert.match(run, new RegExp(`cd '${m.folder.replaceAll("/", "\\/")}' \\|\\| exit 1`));
  // The script is valid bash.
  execFileSync("bash", ["-n", join(dir, "run.sh")]);
  // config.json keeps no allow list and no Chrome switch: every session allows every tool and has Chrome.
  const config = configOf(dir);
  assert.deepEqual(Object.keys(config).sort(), ["autoUpdate", "claude", "effort", "folder", "machine", "page", "pagePort", "path", "pluginDir", "wake"]);
  assert.equal(config.claude, m.claude);
  // Nobody answers the extension's prompt, and nothing but the rules keeps the session from production: setup says so.
  assert.ok(printed.includes(CHROME_NOTE), printed.join("\n"));
  assert.ok(printed.some((line) => line.startsWith("It runs in the bypass permission mode: ")), printed.join("\n"));
});

test("a session loop of plugin 0.7.0 that calls the start script with --session K after a self-update writes one line and ends with code 0; another argument ends it with code 2", () => {
  const m = machine();
  const dir = serviceDir(m.env, "mac-mini-1");
  // With the fake dispatcher of scriptEnv, which writes the file `calls` and ends the loop: none must start.
  const calls = join(m.base, "calls");
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, scriptEnv(m, calls, `/usr/bin/touch ${q(calls)} ${q(join(dir, "stopped"))}`), () => {});
  const run = (args) => spawnSync("/bin/bash", [join(dir, "run.sh"), ...args], { env: RUN_ENV, stdio: "pipe", timeout: 20000 }).status;
  assert.equal(run(["--session", "2"]), 0);
  assert.equal(run(["--session", "4"]), 0);
  const ends = (session) => `the loop of session ${session} of plugin 0.7.0 ends: the dispatcher serves the machine's sessions now`;
  assert.deepEqual(logLines(dir), [ends(2), ends(4)]);
  for (const args of [["--session", "1"], ["--session", "2", "x"], ["--sessions", "2"], ["x"]]) assert.equal(run(args), 2, args.join(" "));
  assert.deepEqual(logLines(dir).slice(2), Array(4).fill("the start script takes no argument"));
  // None of these calls started the page, the helper or the dispatcher.
  assert.equal(existsSync(join(dir, "page.pid")), false);
  assert.equal(existsSync(calls), false);
});

test("setup again with the saved prompt file keeps the prompt", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const savedPrompt = join(dir, "prompt.md");
  const prompt = readFileSync(savedPrompt, "utf8");
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: savedPrompt }, m.env, () => {});
  assert.equal(readFileSync(savedPrompt, "utf8"), prompt);
  assert.ok(readFileSync(join(dir, "run.sh"), "utf8").includes(dispatchLine(NODE)));
});

test("setup and start refuse --allow and --chrome: this release allows every tool and has Chrome on", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const before = readFileSync(join(dir, "run.sh"), "utf8");
  const run = (args) => {
    try {
      execFileSync(process.execPath, [script, ...args], { stdio: "pipe", env: m.env });
    } catch (error) {
      return error;
    }
    assert.fail(`${args.join(" ")} did not fail`);
  };
  for (const [args, option] of [
    [["setup", "--folder", m.folder, "--machine", "mac-mini-1", "--prompt-file", m.prompt, "--allow", "Bash(npm test *)"], "--allow"],
    [["setup", "--chrome", "--folder", m.folder, "--machine", "mac-mini-1", "--prompt-file", m.prompt], "--chrome"],
    [["start", "--machine", "mac-mini-1", "--chrome"], "--chrome"],
    [["start", "--allow", "Bash(npm test *)", "--machine", "mac-mini-1"], "--allow"],
  ]) {
    const failed = run(args);
    assert.equal(failed.status, 1, args.join(" "));
    assert.equal(failed.stderr.toString(), `${option} is not needed: this release allows every tool and has Chrome on.\n`);
  }
  // A refused command changes nothing.
  assert.equal(readFileSync(join(dir, "run.sh"), "utf8"), before);
  assert.throws(() => parseArgs(["setup", "--machine", "m", "--allow", "Bash(a *)"]), /^Error: --allow is not needed/);
  assert.throws(() => parseArgs(["setup", "--chrome"]), /^Error: --chrome is not needed/);
});

test("setup removes plugin 0.3.0's policy file from the folder", () => {
  const m = machine();
  const policy = join(m.folder, ".doable", ["code-agent", "md"].join("."));
  writeFileSync(policy, "# Doable code agent policy\n");
  const printed = [];
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, (line) => printed.push(line));
  assert.equal(existsSync(policy), false);
  assert.match(printed[0], /^Removed \.doable\/code-agent\.md: a session takes its rules from its prompt now\.$/);
});

test("setup refuses a personal key, a bad machine name, a relative folder and a prompt that holds a key", () => {
  const m = machine();
  const run = (options, env = m.env) => () => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, ...options }, env, () => {});
  assert.throws(run({}, { ...m.env, DOABLE_API_KEY: `${PREFIX}personal-0123456789abcdef` }), /not sk-doable-personal-/);
  assert.throws(run({}, { ...m.env, DOABLE_API_KEY: "" }), /Set DOABLE_API_KEY/);
  assert.throws(run({ machine: "mac mini" }), /--machine must be 1 to 64 characters/);
  assert.throws(run({ folder: "repos" }), /--folder must be the absolute path/);
  const withKey = join(m.base, "with-key.md");
  writeFileSync(withKey, `Rules\n${KEY}\n`);
  assert.throws(run({ promptFile: withKey }), /holds a Doable API key/);
});

test("stop writes the stop file that ends the restart loop, and remove deletes the files with the key", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  stop("mac-mini-1", m.env, () => {});
  assert.ok(existsSync(join(dir, "stopped")));
  const printed = [];
  remove("mac-mini-1", m.env, (line) => printed.push(line));
  assert.equal(existsSync(dir), false);
  assert.match(printed[0], /Revoke the key in Doable's Settings > API Keys/);
});

test("each command refuses the machine names '.' and '..', so that remove deletes neither the folder of all machines nor the one above it", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const home = m.env.DOABLE_CODE_AGENT_HOME;
  const beside = join(dirname(home), "beside.txt");
  writeFileSync(beside, "a file next to the folder of the machines\n");
  const refusal = /^Error: --machine must be 1 to 64 characters, each a letter, a digit, '\.', '_' or '-', and not '\.' or '\.\.'\.$/;
  for (const name of [".", ".."]) {
    assert.throws(() => remove(name, m.env, () => {}), refusal, name);
    for (const command of [stop, start, status]) assert.throws(() => command(name, m.env, () => {}), refusal, `${command.name} ${name}`);
    assert.throws(() => setup({ folder: m.folder, machine: name, promptFile: m.prompt }, m.env, () => {}), refusal);
  }
  assert.ok(existsSync(join(serviceDir(m.env, "mac-mini-1"), "env")));
  assert.equal(existsSync(join(home, "stopped")), false);
  assert.ok(existsSync(beside));

  // A name with dots in it is a machine's name.
  setup({ folder: m.folder, machine: "..qa.mac", promptFile: m.prompt }, m.env, () => {});
  remove("..qa.mac", m.env, () => {});
  assert.equal(existsSync(serviceDir(m.env, "..qa.mac")), false);
  assert.ok(existsSync(join(serviceDir(m.env, "mac-mini-1"), "env")));
});

// A start script that plugin 0.5.0 or 0.6.0 wrote, word for word: the dontAsk mode with `rules` in --allowedTools, and
// the PATH, the claude command and the development plugin folder of the terminal that ran setup. With no plugin
// folder at setup (the installed plugin), it has no --plugin-dir. With the installed plugin, start reads the installed
// plugins with that claude command (self-update): a test gives it a fake.
function olderRunScript({
  dir,
  folder,
  rules,
  pluginDir = "/srv/dev/doable-agent-plugins/plugins/doable-code-context",
  claude = "/srv/setup terminal's/bin/claude",
}) {
  const plugin = pluginDir ? `--plugin-dir '${pluginDir}' ` : "";
  return `#!/bin/bash
# Written by doable-code-context's code-agent-service.mjs. It serves Doable requests in ${folder}
# until \`code-agent-service.mjs stop\` writes the stop file. Do not edit it: setup writes it again.
set -u
# The session's output can hold a test login's password (in a command): its files are the owner's only.
umask 077
dir='${dir}'
. "$dir/env"
unset ANTHROPIC_API_KEY
export PATH=${q(SETUP_TERMINAL_PATH)}
# In print mode the MCP servers can connect after the first turn starts; the skill's first call needs Doable's tools.
export MCP_CONNECTION_NONBLOCKING=false
cd '${folder}' || exit 1
while [ ! -e "$dir/stopped" ]; do
  if [ -f "$dir/session.jsonl" ] && [ "$(wc -c < "$dir/session.jsonl")" -gt 20971520 ]; then
    mv -f "$dir/session.jsonl" "$dir/session.1.jsonl"
  fi
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the serving session starts" >> "$dir/service.log"
  /usr/bin/caffeinate -i -s ${q(claude)} -p ${plugin}--permission-mode dontAsk --output-format stream-json --verbose --allowedTools ${rules} < "$dir/prompt.md" >> "$dir/session.jsonl" 2>&1
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the serving session ended with code $?" >> "$dir/service.log"
  [ -e "$dir/stopped" ] && break
  sleep 300
done
`;
}

// Plugin 0.5.0's rules allow the whole Doable MCP server.
function plugin050RunScript({ dir, folder, pluginDir, claude }) {
  const rules = "'Skill(doable-code-context:doable-code-agent)' 'mcp__plugin_doable-code-context_doable' 'Bash(sleep 20)' 'Bash(npm test *)'";
  return olderRunScript({ dir, folder, rules, pluginDir, claude });
}

// Plugin 0.6.0's rules name only the wait and the update of a request.
function plugin060RunScript({ dir, folder, pluginDir, claude }) {
  const rules =
    "'Skill(doable-code-context:doable-code-agent)' 'mcp__plugin_doable-code-context_doable__wait_for_code_agent_request' " +
    "'mcp__plugin_doable-code-context_doable__update_code_agent_request' 'Bash(sleep 20)' 'Bash(npm test *)'";
  return olderRunScript({ dir, folder, rules, pluginDir, claude });
}

// A machine that plugin 0.5.0 set up: its config.json has only the folder, the machine and the person's rules.
function asPlugin050Setup(m, dir, runScriptText) {
  writeFileSync(join(dir, "config.json"), `${JSON.stringify({ folder: m.folder, machine: "mac-mini-1", allow: ["Bash(npm test *)"] })}\n`);
  writeFileSync(join(dir, "run.sh"), runScriptText);
}

const REMINDER = /prompt\.md has no exception for a new test login's password, add this sentence to it, then run stop and start again: "The one exception: the password of a new test login goes in that login of the result\."$/;

test("start writes the start script again with this release's command line, and keeps what this release's setup saved", () => {
  // A machine updates by a plugin update, then stop and start: the start script that an older setup wrote must not
  // keep its command line.
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const later = { ...m.env, DOABLE_CLAUDE_BIN: "/srv/other/claude" };

  // start keeps what setup saved, also when the environment of start differs, and has no reminder for 0.5.0's prompt.
  writeFileSync(join(dir, "run.sh"), "#!/bin/bash\n# an older start script\n");
  stop("mac-mini-1", m.env, () => {});
  const printed = [];
  start("mac-mini-1", later, (line) => printed.push(line));
  assert.ok(readFileSync(join(dir, "run.sh"), "utf8").includes(dispatchLine(NODE)));
  assert.equal(configOf(dir).claude, m.claude);
  execFileSync("bash", ["-n", join(dir, "run.sh")]);
  assert.deepEqual(printed, [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE]);
});

test("the update from plugin 0.6.0 (stop, plugin update, start) gives the session this release's command line, and does not use the allow list of 0.6.0's config.json", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  // config.json and run.sh of plugin 0.6.0, word for word: an allow list, no `chrome`, and a dontAsk start script with
  // the person's rules.
  const config060 = {
    folder: m.folder,
    machine: "mac-mini-1",
    allow: ["Bash(npm test *)"],
    claude: m.oldClaude,
    path: SETUP_TERMINAL_PATH,
    wake: true,
    pluginDir: null,
  };
  writeFileSync(join(dir, "config.json"), `${JSON.stringify(config060, null, 2)}\n`);
  writeFileSync(join(dir, "run.sh"), plugin060RunScript({ dir, folder: m.folder, pluginDir: null, claude: m.oldClaude }));
  const promptBefore = readFileSync(join(dir, "prompt.md"), "utf8");

  stop("mac-mini-1", m.env, () => {});
  const printed = [];
  start("mac-mini-1", m.env, (line) => printed.push(line));
  const run = readFileSync(join(dir, "run.sh"), "utf8");
  assert.equal(configOf(dir).claude, m.oldClaude);
  assertNoAllowRules(run);
  assert.ok(run.includes(`\nexport PATH=${q(SETUP_TERMINAL_PATH)}\n`), run);
  assert.ok(run.includes(dispatchLine(NODE)), run);
  execFileSync("bash", ["-n", join(dir, "run.sh")]);
  // The prompt does not change, and config.json of 0.6.0 holds the claude command: no reminder of the password sentence.
  assert.equal(readFileSync(join(dir, "prompt.md"), "utf8"), promptBefore);
  assert.deepEqual(printed, [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE]);
});

test("start on a machine that plugin 0.5.0 set up takes the PATH, the claude command and the plugin folder from its start script, and reminds of the prompt's password sentence", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  asPlugin050Setup(m, dir, plugin050RunScript({ dir, folder: m.folder }));
  // start runs from a shell that has no claude on its PATH and no plugin folder, for example over SSH.
  const { DOABLE_CLAUDE_BIN: _claude, ...withoutClaude } = m.env;
  const sshShell = { ...withoutClaude, PATH: "/srv/ssh-shell/bin" };

  stop("mac-mini-1", sshShell, () => {});
  const printed = [];
  start("mac-mini-1", sshShell, (line) => printed.push(line));
  const run = readFileSync(join(dir, "run.sh"), "utf8");
  assert.ok(run.includes(`\nexport PATH=${q(SETUP_TERMINAL_PATH)}\n`), run);
  // The development plugin folder: self-update is off, and the dispatcher passes the folder to each session.
  assert.ok(run.includes(dispatchLine(NODE, false)), run);
  assertNoAllowRules(run);
  assert.ok(!run.includes("'mcp__plugin_doable-code-context_doable' "), run);
  assert.match(run, new RegExp(`cd '${m.folder.replaceAll("/", "\\/")}' \\|\\| exit 1`));
  execFileSync("bash", ["-n", join(dir, "run.sh")]);
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  assert.equal(config.claude, "/srv/setup terminal's/bin/claude");
  assert.equal(config.path, SETUP_TERMINAL_PATH);
  assert.equal(config.pluginDir, "/srv/dev/doable-agent-plugins/plugins/doable-code-context");
  assert.equal(printed.length, 4, printed.join("\n"));
  assert.deepEqual(printed.slice(0, 3), [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE]);
  assert.ok(printed[3].startsWith(`If the secret rule in ${join(dir, "prompt.md")} `), printed[3]);
  assert.match(printed[3], REMINDER);

  // config.json now holds what the start script needs: the next start is not a 0.5.0 setup, and has no reminder.
  const again = [];
  start("mac-mini-1", sshShell, (line) => again.push(line));
  assert.deepEqual(again, [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE]);
});

test("start with a config.json that holds no claude command reads it and the plugin folder from a start script of 0.6.0", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  asPlugin050Setup(m, dir, plugin060RunScript({ dir, folder: m.folder }));
  const { DOABLE_CLAUDE_BIN: _claude, ...withoutClaude } = m.env;
  start("mac-mini-1", { ...withoutClaude, PATH: "/srv/ssh-shell/bin" }, () => {});
  const config = configOf(dir);
  assert.equal(config.claude, "/srv/setup terminal's/bin/claude");
  assert.equal(config.pluginDir, "/srv/dev/doable-agent-plugins/plugins/doable-code-context");
  assert.equal(config.path, SETUP_TERMINAL_PATH);
});

test("start on a machine that plugin 0.5.0 set up with the installed plugin takes no plugin folder from its environment", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  asPlugin050Setup(m, dir, plugin050RunScript({ dir, folder: m.folder, pluginDir: null, claude: m.oldClaude }));
  // The shell that runs start has a development plugin folder set, for example for work on another checkout.
  const devShell = { ...m.env, DOABLE_CODE_AGENT_PLUGIN_DIR: "/srv/dev/doable-agent-plugins/plugins/doable-code-context" };

  stop("mac-mini-1", devShell, () => {});
  start("mac-mini-1", devShell, () => {});
  // Self-update stays on: the start script names the installed plugin.
  assert.ok(readFileSync(join(dir, "run.sh"), "utf8").includes(dispatchLine(NODE)));
  assert.equal(configOf(dir).claude, m.oldClaude);
  assert.equal(configOf(dir).pluginDir, null);
});

test("start on a machine that plugin 0.5.0 set up takes from its environment what its start script does not hold", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  // A start script that a person changed by hand: no PATH line, and a claude command that is not quoted.
  asPlugin050Setup(m, dir, "#!/bin/bash\nclaude -p --permission-mode dontAsk --allowedTools 'mcp__plugin_doable-code-context_doable' 'Bash(sleep 20)'\n");
  const laterPath = `/srv/other/bin:${NODE_DIR}:/usr/bin`;
  const later = { ...m.env, DOABLE_CLAUDE_BIN: m.otherClaude, PATH: laterPath };

  stop("mac-mini-1", later, () => {});
  const printed = [];
  start("mac-mini-1", later, (line) => printed.push(line));
  const run = readFileSync(join(dir, "run.sh"), "utf8");
  assert.ok(run.includes(`\nexport PATH=${q(laterPath)}\n`), run);
  assertNoAllowRules(run);
  assert.equal(configOf(dir).claude, m.otherClaude);
  assert.match(printed[3], REMINDER);
});

test("the launchd job starts the start script at login, with no KeepAlive, so that a stop stays stopped", () => {
  const plist = launchdPlist({ machine: "mac-mini-1", dir: "/srv/agent/.doable/code-agent/mac-mini-1" });
  assert.match(plist, /<string>ai\.getdoable\.code-agent\.mac-mini-1<\/string>/);
  assert.match(plist, /<string>\/bin\/bash<\/string><string>\/srv\/agent\/\.doable\/code-agent\/mac-mini-1\/run\.sh<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.ok(!plist.includes("KeepAlive"));
});

// Lines of `claude -p --output-format stream-json`, as Claude Code 2.1.326 writes them. The init line names each tool
// and the permission mode. The line of a call comes before Claude Code checks its permission and before it runs; its
// result line says whether it ran (`is_error`).
const PLUGIN_WAIT = "mcp__plugin_doable-code-context_doable__wait_for_context_agent_request";
const PLUGIN_UPDATE = "mcp__plugin_doable-code-context_doable__update_context_agent_request";
const jsonLine = (event) => `${JSON.stringify(event)}\n`;
const initLine = (permissionMode = "bypassPermissions", tools = ["Bash", PLUGIN_WAIT, PLUGIN_UPDATE, "mcp__doable__update_context_agent_request"]) =>
  jsonLine({ type: "system", subtype: "init", permissionMode, tools });
const callLine = (id, name = PLUGIN_WAIT) =>
  jsonLine({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: { wait_seconds: 0 } }] } });
const resultLine = (id, { isError = false, text = '{"request":null,"capabilities_missing":false}' } = {}) =>
  jsonLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] } });

// The answer of Doable MCP's wait for a request when Doable has nothing for the machine.
const NO_REQUEST = { request: null, capabilities_missing: false, update: null, restart: null, service_work: null };

// A fake Doable MCP in a process of its own: setup and start wait with execFileSync, which blocks this test's process,
// so a server in this process would not answer. It prints its port. Each wait for a request gets the status and the body
// of its first argument (JSON), a services report no service to tell or check, and each other call (a hold) the state
// working. It writes the route, the body, the key and the machine name of each call to the file of its second argument,
// one JSON line each.
const FAKE_DOABLE = `
const { appendFileSync } = require("node:fs");
const { createServer } = require("node:http");
const wait = JSON.parse(process.argv[1]);
const calls = process.argv[2];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    appendFileSync(calls, JSON.stringify({ path: request.url, body, key: request.headers.authorization, machine: request.headers["x-doable-machine"] }) + "\\n");
    let status = 200;
    let json = { id: request.url.split("/")[3], status: "working", machine: "mac-mini-1", cancel_requested: false };
    if (request.url === "/context-agent/wait") ({ status, body: json } = wait);
    else if (request.url === "/context-agent/services") json = { told: [], check_now: [] };
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(json));
  });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

// Starts FAKE_DOABLE with `wait`, and ends it with the test. Returns its address and a function that reads its calls.
async function fakeDoable(t, base, wait) {
  const calls = join(base, "doable-calls.jsonl");
  writeFileSync(calls, "");
  const child = spawn(process.execPath, ["-e", FAKE_DOABLE, JSON.stringify(wait), calls], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  const port = await new Promise((done, failed) => {
    child.stdout.once("data", (chunk) => done(Number(String(chunk).trim())));
    child.once("exit", (code) => failed(new Error(`the fake Doable MCP ended with code ${code}`)));
  });
  const read = () =>
    readFileSync(calls, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { url: `http://127.0.0.1:${port}/mcp`, calls: read };
}

// A machine set up with no launch, whose `claude` is a fake: each session writes its words to the file `argv`, then
// `output` as its output, then stays on (`keepRunning`) or ends with the exit code `code`. Its environments name a
// development plugin folder whose .mcp.json names only a fake Doable MCP (fakeDoable) whose waits get `wait`, or, with
// `answers: false`, an address where nothing answers: the dispatcher of each start script that a test launches calls
// that address, never the Doable MCP of the plugin's own .mcp.json. `launching` is the environment of a real launch
// (launchingEnv), and `launched` runs setup or start (launcher). A test that launches a start script and does not test
// the page sets it up with `page: false`: else its page would listen on the default port of this computer.
async function servedMachine(t, { output = initLine(), keepRunning = true, code = 0, wait = { status: 200, body: NO_REQUEST }, answers = true, waitS = 30 } = {}) {
  const m = machine();
  const dir = serviceDir(m.env, "mac-mini-1");
  const doable = answers ? await fakeDoable(t, m.base, wait) : { url: `http://127.0.0.1:${await freePort()}/mcp`, calls: () => [] };
  const pluginDir = join(m.base, "dev-plugin");
  mkdirSync(pluginDir);
  writeFileSync(join(pluginDir, ".mcp.json"), JSON.stringify({ mcpServers: { doable: { type: "http", url: doable.url, headers: { "X-Doable-Plugin-Version": RELEASE } } } }));
  const outputFile = join(m.base, "output.jsonl");
  writeFileSync(outputFile, output);
  const claude = join(m.base, "fake-claude");
  const then = keepRunning ? "/bin/sleep 60" : `exit ${code}`;
  fakeClaude(claude, { list: `/bin/cat ${q(m.listFile)}`, session: `printf '%s\\n' "$@" > ${q(join(m.base, "argv"))}\n/bin/cat ${q(outputFile)}\n${then}` });
  const env = { ...m.env, DOABLE_CLAUDE_BIN: claude, DOABLE_CODE_AGENT_PLUGIN_DIR: pluginDir };
  return { ...m, dir, env, launching: launchingEnv(env, waitS), launched: launcher(t, dir), pluginDir, doable };
}

// `env` with a real launch: the start script runs in the background as on a machine without launchd, and setup and start
// wait `waitS` seconds at most for the dispatcher's first wait and the first session's start.
function launchingEnv(env, waitS) {
  const { DOABLE_CODE_AGENT_NO_LAUNCH: _noLaunch, ...withLaunch } = env;
  return { ...withLaunch, DOABLE_CODE_AGENT_NO_LAUNCHD: "1", DOABLE_CODE_AGENT_WAIT_S: String(waitS) };
}

// A function that runs setup or start (`command`) of the machine whose folder is `dir`, returns what it printed, and
// keeps the process of the start script that it launched: the test ends each one, with its group.
function launcher(t, dir) {
  const pids = new Set();
  t.after(() => {
    for (const pid of pids) endGroup(pid);
  });
  return (command) => {
    try {
      return printedBy(command);
    } finally {
      // The pid file can name this test's own process: a test writes it so.
      const pid = existsSync(join(dir, "pid")) ? readFileSync(join(dir, "pid"), "utf8").trim() : null;
      if (pid !== null && pid !== String(process.pid)) pids.add(pid);
    }
  };
}

function printedBy(command) {
  const printed = [];
  command((line) => printed.push(line));
  return printed;
}

// Ends a start script that a test launched, with the processes of its group.
function endGroup(pid) {
  try {
    process.kill(-Number(pid), "SIGTERM");
  } catch {
    // The script ended already.
  }
}

const STARTED = 'The context agent "mac-mini-1": started in the background; after a reboot, run `start` again.';
const CONNECTED = "It is connected: it waits for Doable's requests.";
const SUMMARY_FIRST = "It writes its capability summary first, then it waits for Doable's requests.";
const readLogs = (dir) => `Read ${join(dir, "session.jsonl")} and ${join(dir, "service.log")}.`;
const readDispatcherLogs = (dir) => `Read ${join(dir, "service.log")} and ${join(dir, "dispatcher.json")}.`;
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
// The session id in the dispatcher's marker line of the last session that started in slot 1.
const lastSessionId = (dir) =>
  readFileSync(join(dir, "session.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.includes('"doable_dispatch"'))
    .map((line) => JSON.parse(line).session_id)
    .at(-1);

test("setup and start say that the code agent is connected once the dispatcher's first wait got Doable's answer and the first session started; with one slot, that the capability summary comes first", async (t) => {
  const m = await servedMachine(t, { output: `Warning: a line of stderr\n${initLine()}` });
  // With one slot, the capability summary's session holds it until it ends, and no wait comes before.
  const atSetup = m.launched((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false, sessions: 1 }, m.launching, print));
  assert.equal(atSetup[atSetup.indexOf(CHROME_NOTE) + 1], SUMMARY_FIRST, atSetup.join("\n"));
  assert.ok(!atSetup.includes(CONNECTED), atSetup.join("\n"));
  stop("mac-mini-1", m.launching, () => {});
  assert.deepEqual(
    m.launched((print) => start("mac-mini-1", m.launching, print, { sessions: 2 })),
    [STARTED, CHROME_NOTE, CONNECTED, SESSIONS_LINE],
  );
  // The dispatcher called the fake Doable MCP of the development folder, with the machine's key and name, and its first
  // wait returns at once.
  const [first] = m.doable.calls().filter((call) => call.path === "/context-agent/wait");
  assert.deepEqual([first.key, first.machine, JSON.parse(first.body)], [`Bearer ${KEY}`, "mac-mini-1", { wait_seconds: 0 }]);
  // The first session's command line: the development folder, no permission check, Claude in Chrome, the effort, no
  // ask_context_agent and no wait for a request under either server name, and the session's id of the dispatcher's marker.
  assert.deepEqual(readFileSync(join(m.base, "argv"), "utf8").trim().split("\n"), [
    "-p",
    "--plugin-dir",
    m.pluginDir,
    "--permission-mode",
    "bypassPermissions",
    "--chrome",
    "--effort",
    "xhigh",
    "--disallowedTools",
    ...DISALLOWED,
    "--output-format",
    "stream-json",
    "--verbose",
    "--session-id",
    lastSessionId(m.dir),
  ]);
});

test("start counts only the wait of the dispatcher that it launched, and says how that first wait failed: Doable's status and code word, or no answer", async (t) => {
  const refused = await servedMachine(t, { wait: { status: 401, body: { detail: "doable_auth_error: The API key was revoked." } } });
  setup({ folder: refused.folder, machine: "mac-mini-1", promptFile: refused.prompt, page: false }, refused.env, () => {});
  // The file of an earlier dispatcher, whose last wait Doable answered and which then waited for a person: counted, it
  // would end start's wait at once.
  const earlier = { at: "2026-12-01T10:00:05.000Z", status: 200, code_word: null };
  writeFileSync(
    join(refused.dir, "dispatcher.json"),
    JSON.stringify({
      format: 1,
      plugin: RELEASE,
      pid: 1,
      started_at: "2026-12-01T10:00:00.000Z",
      state: "waits_for_person",
      state_since: earlier.at,
      state_detail: "session-effort failed",
      last_wait: earlier,
      requests: [],
      other_work: null,
    }),
  );
  assert.deepEqual(refused.launched((print) => start("mac-mini-1", refused.launching, print)), [
    STARTED,
    CHROME_NOTE,
    `Its first wait for a request failed: Doable answered 401 (doable_auth_error). ${readDispatcherLogs(refused.dir)}`,
    SESSIONS_LINE,
  ]);

  const silent = await servedMachine(t, { answers: false });
  setup({ folder: silent.folder, machine: "mac-mini-1", promptFile: silent.prompt, page: false }, silent.env, () => {});
  assert.deepEqual(silent.launched((print) => start("mac-mini-1", silent.launching, print)), [
    STARTED,
    CHROME_NOTE,
    `Its first wait for a request failed: Doable MCP gave no answer. ${readDispatcherLogs(silent.dir)}`,
    SESSIONS_LINE,
  ]);
});

test("setup says when the first session runs in another permission mode than the bypass mode, and start when it has no update_code_agent_request of the plugin's server", async (t) => {
  const otherMode =
    'It runs in the default permission mode, not in the bypass mode, so with nobody at the terminal it cannot do the work of a request. Settings of this machine can turn the bypass mode off (`disableBypassPermissionsMode`): read the README\'s "With nobody at the terminal".';
  // Settings that turn the bypass mode off: Claude Code goes on in the default mode. setup then does not say that it
  // runs in the bypass mode (the first test of this file has the contrast).
  const m = await servedMachine(t, { output: initLine("default") });
  const printed = m.launched((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.launching, print));
  const at = printed.indexOf(CONNECTED);
  assert.ok(at > 0, printed.join("\n"));
  assert.equal(printed[at + 1], otherMode, printed.join("\n"));
  assert.ok(printed[at + 2].startsWith("Its files are in "), printed.join("\n"));
  assert.ok(!printed.some((line) => line.startsWith("It runs in the bypass permission mode: ")), printed.join("\n"));

  // A Doable MCP server of the person's settings with the plugin server's address takes the place of the plugin's
  // server: the session has the tools under that server's name only.
  const other = await servedMachine(t, { output: initLine("bypassPermissions", ["Bash", "mcp__doable__wait_for_context_agent_request", "mcp__doable__update_context_agent_request"]) });
  setup({ folder: other.folder, machine: "mac-mini-1", promptFile: other.prompt, page: false }, other.env, () => {});
  assert.deepEqual(other.launched((print) => start("mac-mini-1", other.launching, print)), [
    STARTED,
    CHROME_NOTE,
    CONNECTED,
    'Its first session has no update_context_agent_request of the plugin\'s Doable MCP server, so a session cannot serve a request, and the dispatcher takes no new request: another Doable MCP server of your Claude Code settings has the plugin server\'s address. Remove that server (README, "With nobody at the terminal"), then run stop and start.',
    SESSIONS_LINE,
  ]);
});

test("start says nothing of a first session whose plugin server still connects at its start, and says when that server could not connect", async (t) => {
  // The init line of a session whose plugin server is not connected yet: none of its tools are there.
  const initWith = (status) =>
    jsonLine({ type: "system", subtype: "init", permissionMode: "bypassPermissions", tools: ["Bash"], mcp_servers: [{ name: "plugin:doable-code-context:doable", status, source: "plugin" }] });
  const pending = await servedMachine(t, { output: initWith("pending") });
  setup({ folder: pending.folder, machine: "mac-mini-1", promptFile: pending.prompt, page: false }, pending.env, () => {});
  assert.deepEqual(pending.launched((print) => start("mac-mini-1", pending.launching, print)), [STARTED, CHROME_NOTE, CONNECTED, SESSIONS_LINE]);

  const failed = await servedMachine(t, { output: initWith("failed") });
  setup({ folder: failed.folder, machine: "mac-mini-1", promptFile: failed.prompt, page: false }, failed.env, () => {});
  assert.deepEqual(failed.launched((print) => start("mac-mini-1", failed.launching, print)), [
    STARTED,
    CHROME_NOTE,
    CONNECTED,
    `Its first session could not connect to the plugin's Doable MCP server at its start, so it cannot call Doable. The dispatcher handles its end as the end of any other session. If ${join(failed.dir, "service.log")} says this of the next sessions too, check that this machine reaches Doable MCP.`,
    SESSIONS_LINE,
  ]);

  // The init line lists the plugin's server, but with no tool (here: it needs another sign-in): no other server took
  // its place, so the advice is about the key and the release, not about another server.
  const noTool = await servedMachine(t, { output: initWith("needs-auth") });
  setup({ folder: noTool.folder, machine: "mac-mini-1", promptFile: noTool.prompt, page: false }, noTool.env, () => {});
  assert.deepEqual(noTool.launched((print) => start("mac-mini-1", noTool.launching, print)), [
    STARTED,
    CHROME_NOTE,
    CONNECTED,
    `Its first session has no update_context_agent_request of the plugin's Doable MCP server, which its init line lists as "needs-auth", so a session cannot serve a request, and the dispatcher takes no new request. Check the key in the machine's env file and the plugin's release, then run stop and start.`,
    SESSIONS_LINE,
  ]);
});

test("the output that setup and start read after the launch is all of it when the dispatcher moved a large earlier output away", () => {
  const dir = mkdtempSync(join(tmpdir(), "code-agent-output-"));
  const log = join(dir, "session.jsonl");
  writeFileSync(log, "earlier\nnew\n");
  assert.equal(outputAfter(log, "earlier\n".length), "new\n");
  // The file is shorter than its size at the launch: the dispatcher moved the earlier output to session.1.jsonl.
  writeFileSync(log, "new\n");
  assert.equal(outputAfter(log, "earlier\nnew\n".length), "new\n");
  assert.equal(outputAfter(join(dir, "none.jsonl"), 10), "");
});

// The output of `claude -p --output-format stream-json --verbose` when Claude Code is not signed in (the Linux check of
// 2026-11-27): the turn ends at once with an error result, and the session ends with code 1.
const NOT_SIGNED_IN = "Not logged in · Please run /login";
const NOT_SIGNED_IN_OUTPUT =
  initLine() +
  jsonLine({ type: "assistant", message: { content: [{ type: "text", text: NOT_SIGNED_IN }] } }) +
  jsonLine({ type: "result", subtype: "success", is_error: true, result: NOT_SIGNED_IN });
// Claude Code's refusal of the bypass mode for root, on stderr before any event (the same check).
const ROOT_REFUSAL = "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";

test("setup and start say when the first session ended with an error code, with why its output says: Claude Code's error when Claude Code is not signed in, masked", async (t) => {
  // A line of stderr before the events: the result's text comes first.
  const m = await servedMachine(t, { output: `Warning: a line of stderr\n${NOT_SIGNED_IN_OUTPUT}`, keepRunning: false, code: 1 });
  const ended = `The first session ended with code 1. Claude Code's error: "${NOT_SIGNED_IN}". ${readLogs(m.dir)}`;
  const atSetup = m.launched((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.launching, print, maskSecrets));
  assert.deepEqual(atSetup.slice(atSetup.indexOf(CHROME_NOTE) + 1, atSetup.indexOf(CHROME_NOTE) + 3), [CONNECTED, ended], atSetup.join("\n"));

  // A proxy's address with a password, and a Doable key, in Claude Code's error; and contrast: a first session that
  // ended with code 0 after its init line (the capability summary's, which wrote no summary here) says nothing.
  const error = `API Error: no connection through https://qa-bot:hunter2-secret@proxy.example.com/v1 with the key ${KEY}`;
  for (const code of [1, 0]) {
    const other = await servedMachine(t, { output: `${initLine()}${jsonLine({ type: "result", subtype: "success", is_error: true, result: error })}`, keepRunning: false, code });
    setup({ folder: other.folder, machine: "mac-mini-1", promptFile: other.prompt, page: false }, other.env, () => {});
    const said =
      code === 0
        ? []
        : [`The first session ended with code 1. Claude Code's error: "API Error: no connection through https://qa-bot:****@proxy.example.com/v1 with the key sk-doable-****". ${readLogs(other.dir)}`];
    const printed = other.launched((print) => start("mac-mini-1", other.launching, print, {}, maskSecrets));
    assert.deepEqual(printed, [STARTED, CHROME_NOTE, CONNECTED, ...said, SESSIONS_LINE], `code ${code}`);
  }
});

test("when the first session's output has no init line, setup and start say why with its last three lines that are no event, masked: at its end, and after the wait while it runs", async (t) => {
  // Four lines of stderr, a half-written event, and a line with a URL's password and a Doable key.
  const stderr = [
    "Warning: an early line",
    "Fetching https://qa-bot:hunter2-secret@proxy.example.com/plugins",
    `\x1b[31mError: the key ${KEY} was not accepted\x1b[0m`,
    '{"type":"assistant","message":{"content":[',
    ROOT_REFUSAL,
  ].join("\n");
  const why = `The last lines of its output: "Fetching https://qa-bot:****@proxy.example.com/plugins | Error: the key sk-doable-**** was not accepted | ${ROOT_REFUSAL}".`;
  let m = await servedMachine(t, { output: `${stderr}\n`, keepRunning: false, code: 1 });
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.env, () => {});
  assert.deepEqual(m.launched((print) => start("mac-mini-1", m.launching, print, {}, maskSecrets)), [
    STARTED,
    CHROME_NOTE,
    CONNECTED,
    `The first session ended with code 1 before it started. ${why} ${readLogs(m.dir)}`,
    SESSIONS_LINE,
  ]);

  // The session runs, has written the same lines, and wrote no init line in the wait (8 seconds here).
  m = await servedMachine(t, { output: `${stderr}\n`, waitS: 8 });
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.env, () => {});
  const printed = m.launched((print) => start("mac-mini-1", m.launching, print, {}, maskSecrets));
  assert.deepEqual(printed, [STARTED, CHROME_NOTE, CONNECTED, `The first session did not start in 2 minutes. ${why} ${readLogs(m.dir)}`, SESSIONS_LINE]);
  assert.ok(!printed.join("\n").includes("hunter2") && !printed.join("\n").includes(KEY), printed.join("\n"));
});

// The error of setup or start (`command`) as root.
const refusal = (command) => ({
  message: `Run ${command} as a normal user, not as root and not with sudo. The session runs in the bypass permission mode, which Claude Code refuses for root, so the session would never start. Use the account that is signed in to Claude Code on the Claude plan.`,
});

test("setup and start refuse at once to run as root, say why, and change nothing; as another user they go on", () => {
  const m = machine();
  const dir = serviceDir(m.env, "mac-mini-1");
  assert.throws(() => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, uid: 0 }, m.env, () => {}), refusal("setup"));
  assert.equal(existsSync(dir), false);
  // Contrast: the same setup as another user.
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, uid: 501 }, m.env, () => {});
  assert.ok(existsSync(join(dir, "run.sh")));

  stop("mac-mini-1", m.env, () => {});
  const before = "#!/bin/bash\n# the start script before\n";
  writeFileSync(join(dir, "run.sh"), before);
  assert.throws(() => start("mac-mini-1", m.env, () => {}, { uid: 0 }), refusal("start"));
  assert.equal(readFileSync(join(dir, "run.sh"), "utf8"), before);
  assert.ok(existsSync(join(dir, "stopped")));
  // Contrast: start as another user writes the start script again.
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print, { uid: 501 })), [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE]);
  assert.ok(readFileSync(join(dir, "run.sh"), "utf8").includes(dispatchLine(NODE)));
});

test("on a machine without launchd, setup and start let root through in Claude Code's sandbox: IS_SANDBOX=1, or a CLAUDE_CODE_BUBBLEWRAP that is not empty", () => {
  // The start script gets the environment of setup and start there, so Claude Code sees the same values.
  for (const sandbox of [{ IS_SANDBOX: "1" }, { CLAUDE_CODE_BUBBLEWRAP: "1" }]) {
    const m = machine();
    const env = { ...m.env, DOABLE_CODE_AGENT_NO_LAUNCHD: "1", ...sandbox };
    const dir = serviceDir(env, "mac-mini-1");
    setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, uid: 0 }, env, () => {});
    assert.ok(readFileSync(join(dir, "run.sh"), "utf8").includes(dispatchLine(NODE)));
    assert.deepEqual(printedBy((print) => start("mac-mini-1", env, print, { uid: 0 })), [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE]);
  }
  // Contrast: values that Claude Code does not take as a sandbox.
  for (const other of [{ IS_SANDBOX: "true" }, { CLAUDE_CODE_BUBBLEWRAP: "" }]) {
    const m = machine();
    const env = { ...m.env, DOABLE_CODE_AGENT_NO_LAUNCHD: "1", ...other };
    assert.throws(() => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, uid: 0 }, env, () => {}), refusal("setup"));
    assert.equal(existsSync(serviceDir(env, "mac-mini-1")), false);
    assert.throws(() => start("mac-mini-1", env, () => {}, { uid: 0 }), refusal("start"));
  }
});

test(
  "on a Mac under launchd, setup and start refuse root also in Claude Code's sandbox: the launchd job does not get their environment",
  { skip: process.platform !== "darwin" && "launchd runs only on a Mac" },
  () => {
    const m = machine();
    // No key and no machine set up: if root were let through, setup and start would stop at their next check, before a
    // launch by launchd.
    const { DOABLE_CODE_AGENT_NO_LAUNCH: _noLaunch, DOABLE_API_KEY: _key, ...underLaunchd } = m.env;
    for (const sandbox of [{ IS_SANDBOX: "1" }, { CLAUDE_CODE_BUBBLEWRAP: "1" }]) {
      const env = { ...underLaunchd, ...sandbox };
      assert.throws(() => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, uid: 0 }, env, () => {}), refusal("setup"));
      assert.throws(() => start("mac-mini-1", env, () => {}, { uid: 0 }), refusal("start"));
      // Contrast: the same sandbox as on a machine without launchd lets root through to those checks.
      const withoutLaunchd = { ...env, DOABLE_CODE_AGENT_NO_LAUNCHD: "1" };
      assert.throws(() => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, uid: 0 }, withoutLaunchd, () => {}), {
        message: "Set DOABLE_API_KEY to an organization API key from Doable's Settings > API Keys (it starts with sk-doable-, not sk-doable-personal-).",
      });
      assert.throws(() => start("mac-mini-1", withoutLaunchd, () => {}, { uid: 0 }), {
        message: 'No context agent "mac-mini-1" is set up on this machine: run setup first.',
      });
    }
    assert.equal(existsSync(serviceDir(m.env, "mac-mini-1")), false);
  },
);

test("on a machine without launchd, setup and start refuse while the start script runs, but not after stop", async (t) => {
  const m = await servedMachine(t);
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.env, () => {});
  assert.deepEqual(m.launched((print) => start("mac-mini-1", m.launching, print)), [STARTED, CHROME_NOTE, CONNECTED, SESSIONS_LINE]);
  const pid = readFileSync(join(m.dir, "pid"), "utf8").trim();
  const refusal = new RegExp(`^Error: The context agent "mac-mini-1" runs \\(process ${pid}\\)\\. Run stop first: stop --machine mac-mini-1$`);
  const run = readFileSync(join(m.dir, "run.sh"), "utf8");
  assert.throws(() => m.launched(() => start("mac-mini-1", m.launching, () => {})), refusal);
  assert.throws(() => m.launched(() => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.launching, () => {})), refusal);
  // A refused command launches nothing and changes nothing.
  assert.equal(readFileSync(join(m.dir, "pid"), "utf8").trim(), pid);
  assert.equal(readFileSync(join(m.dir, "run.sh"), "utf8"), run);
  // stop ends the start script with its dispatcher and its sessions, and start goes on.
  stop("mac-mini-1", m.launching, () => {});
  assert.deepEqual(m.launched((print) => start("mac-mini-1", m.launching, print)), [STARTED, CHROME_NOTE, CONNECTED, SESSIONS_LINE]);
  assert.notEqual(readFileSync(join(m.dir, "pid"), "utf8").trim(), pid);
});

test("on a machine without launchd, start goes on when another process has the pid of the ended start script", async (t) => {
  // After a reboot, another process can have the pid that the `pid` file names.
  const m = await servedMachine(t);
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.env, () => {});
  writeFileSync(join(m.dir, "pid"), `${process.pid}\n`);
  assert.deepEqual(m.launched((print) => start("mac-mini-1", m.launching, print)), [STARTED, CHROME_NOTE, CONNECTED, SESSIONS_LINE]);
});

test("setup and start say which Chrome the person chose in Claude Code, and when none is chosen", () => {
  const m = machine();
  writeClaudeConfig(m, CHOSEN_CHROME);
  const chosenNote = `${KEEP_CHROME_OPEN} It uses only the Chrome that you chose in Claude Code, "QA Mac". If that can be the Chrome of another computer, ${CHOOSE_CHROME}`;
  const atSetup = printedBy((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, print));
  assert.ok(atSetup.includes(chosenNote), atSetup.join("\n"));
  stop("mac-mini-1", m.env, () => {});
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print)), [NOT_STARTED, chosenNote, SESSIONS_LINE]);
  assert.ok(!atSetup.join("\n").includes(CONFIG_SECRET), atSetup.join("\n"));

  // Contrast: the same config file with no choice, also after the person started Claude Code many times.
  writeClaudeConfig(m, undefined);
  stop("mac-mini-1", m.env, () => {});
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print)), [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE]);
});

test("the browser command prints the deviceId of the Chrome that the person chose in Claude Code, and nothing else of its config file", () => {
  const m = machine();
  const run = () => execFileSync(process.execPath, [script, "browser"], { env: m.env, stdio: "pipe" }).toString();
  assert.equal(run(), "No Chrome is chosen in Claude Code on this machine.\n");
  for (const none of [undefined, {}]) {
    writeClaudeConfig(m, none);
    assert.equal(run(), "No Chrome is chosen in Claude Code on this machine.\n");
  }
  writeClaudeConfig(m, CHOSEN_CHROME);
  assert.equal(run(), `The chosen Chrome: deviceId ${CHOSEN_CHROME.pairedDeviceId}, name "QA Mac".\n`);
  // Without CLAUDE_CONFIG_DIR, Claude Code keeps the file in the home folder.
  const { CLAUDE_CONFIG_DIR: home, ...env } = m.env;
  const inHome = execFileSync(process.execPath, [script, "browser"], { env: { ...env, HOME: home }, stdio: "pipe" }).toString();
  assert.equal(inHome, `The chosen Chrome: deviceId ${CHOSEN_CHROME.pairedDeviceId}, name "QA Mac".\n`);
  // The session names the script by a path that can hold a link (a linked ~/.claude).
  const link = join(m.base, "linked-scripts");
  symlinkSync(dirname(script), link);
  const linked = execFileSync(process.execPath, [join(link, "code-agent-service.mjs"), "browser"], { env: m.env, stdio: "pipe" }).toString();
  assert.equal(linked, `The chosen Chrome: deviceId ${CHOSEN_CHROME.pairedDeviceId}, name "QA Mac".\n`);
});

test("a config file of Claude Code that is not valid JSON stops the browser command, setup and start before they change anything, and none of its text is printed", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  stop("mac-mini-1", m.env, () => {});
  mkdirSync(m.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const file = join(m.env.CLAUDE_CONFIG_DIR, ".claude.json");
  // The error of JSON.parse would quote the text at the place that it could not read.
  writeFileSync(file, CONFIG_SECRET);
  const refusal = { message: `${file}, the config file of Claude Code, is not valid JSON.` };
  assert.throws(() => browser(m.env, () => {}), refusal);

  const dir = serviceDir(m.env, "mac-mini-1");
  writeFileSync(join(dir, "run.sh"), "#!/bin/bash\n# the start script before\n");
  assert.throws(() => start("mac-mini-1", m.env, () => {}), refusal);
  const otherPrompt = join(m.base, "other-prompt.md");
  writeFileSync(otherPrompt, "Another prompt.\n");
  assert.throws(() => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: otherPrompt }, m.env, () => {}), refusal);
  assert.equal(readFileSync(join(dir, "run.sh"), "utf8"), "#!/bin/bash\n# the start script before\n");
  assert.ok(!readFileSync(join(dir, "prompt.md"), "utf8").includes("Another prompt."));
  assert.ok(existsSync(join(dir, "stopped")));
});

test("start refuses a wait time that is not a whole number of seconds, and launches nothing", async (t) => {
  // "2s" is not a number: with it, start waited for ever for a session that never waits. The command runs in its own
  // process with a time limit, so that a start that waits for ever fails the test and does not stop it.
  const m = await servedMachine(t);
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.env, () => {});
  let failed;
  try {
    execFileSync(process.execPath, [script, "start", "--machine", "mac-mini-1"], {
      stdio: "pipe",
      env: { ...m.launching, DOABLE_CODE_AGENT_WAIT_S: "2s" },
      timeout: 20000,
    });
  } catch (error) {
    failed = error;
  }
  assert.ok(failed, "start did not fail");
  assert.equal(failed.status, 1, `status ${failed.status}, signal ${failed.signal}`);
  assert.equal(failed.stderr.toString(), "DOABLE_CODE_AGENT_WAIT_S must be a whole number of seconds.\n");
  assert.equal(existsSync(join(m.dir, "pid")), false);
});

test("on a machine without launchd, status says on while the start script runs, and not running when the pid file names another process", async (t) => {
  // After a reboot, no stop file is there, and another process can have the pid that the `pid` file names.
  const m = await servedMachine(t);
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.env, () => {});
  m.launched((print) => start("mac-mini-1", m.launching, print));
  assert.equal(printedBy((print) => status("mac-mini-1", m.launching, print))[0], 'Context agent "mac-mini-1": on.');
  writeFileSync(join(m.dir, "pid"), `${process.pid}\n`);
  assert.equal(printedBy((print) => status("mac-mini-1", m.launching, print))[0], 'Context agent "mac-mini-1": not running.');
});

test("the command line takes the folder, the machine and the prompt file, and refuses an unknown option", () => {
  assert.deepEqual(parseArgs(["setup", "--machine", "m", "--folder", "/srv/repos", "--prompt-file", "/srv/p.md"]).options, {
    machine: "m",
    folder: "/srv/repos",
    promptFile: "/srv/p.md",
  });
  assert.throws(() => parseArgs(["setup", "--key", "x"]), /Unknown option --key/);
  // A failed command prints its reason and exits with 1, with no stack trace.
  let failed;
  try {
    execFileSync(process.execPath, [script, "setup", "--machine", "bad name"], { stdio: "pipe", env: { PATH: "/usr/bin:/bin" } });
  } catch (error) {
    failed = error;
  }
  assert.equal(failed.status, 1);
  assert.match(failed.stderr.toString(), /^--machine must be 1 to 64 characters/);
});

// What setup, start (with --auto-update) and status say about self-update.
const SELF_UPDATE_ON =
  "Self-update is on: when Doable asks for a newer release of the plugin, the dispatcher takes no new request, and when no session runs it updates the plugin with Claude Code's own commands and the start script starts the new release. It updates at no other time. To turn it off, run stop, then start --machine mac-mini-1 --auto-update off.";
const SELF_UPDATE_OFF =
  'Self-update is off: when Doable asks for a newer release of the plugin, the dispatcher takes no new request until a person updates the plugin (README, "Self-update"). To turn it on, run stop, then start --machine mac-mini-1 --auto-update on.';
const SELF_UPDATE_DEV =
  "Self-update is off: the sessions load the plugin from a development folder (DOABLE_CODE_AGENT_PLUGIN_DIR at setup). When Doable asks for a newer release, the dispatcher takes no new request until a person updates that folder.";

test("setup turns self-update on and says how to turn it off, start keeps or changes the choice, and status shows it", () => {
  const m = machine();
  const atSetup = printedBy((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, print));
  assert.ok(atSetup.includes(SELF_UPDATE_ON), atSetup.join("\n"));
  const dir = serviceDir(m.env, "mac-mini-1");
  const run = () => readFileSync(join(dir, "run.sh"), "utf8");
  const saved = () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).autoUpdate;
  assert.equal(saved(), true);
  // The dispatcher gets the installed plugin that it updates, and only the dispatcher runs the update.
  assert.ok(run().includes(dispatchLine(NODE)), run());
  assert.ok(!run().includes("update-request"), run());
  execFileSync("bash", ["-n", join(dir, "run.sh")]);
  assert.equal(printedBy((print) => status("mac-mini-1", m.env, print))[1], SELF_UPDATE_ON);

  // start --auto-update off: kept in config.json, and the start script names no plugin to update.
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print, { autoUpdate: false })), [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE, SELF_UPDATE_OFF]);
  assert.equal(saved(), false);
  assert.ok(run().includes(dispatchLine(NODE, false)) && !run().includes("--scope"), run());
  execFileSync("bash", ["-n", join(dir, "run.sh")]);
  // start without the option keeps the choice, and says nothing of it.
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print)), [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE]);
  assert.equal(saved(), false);
  assert.ok(run().includes(dispatchLine(NODE, false)), run());
  assert.equal(printedBy((print) => status("mac-mini-1", m.env, print))[1], SELF_UPDATE_OFF);
  start("mac-mini-1", m.env, () => {}, { autoUpdate: true });
  assert.equal(saved(), true);
  assert.ok(run().includes(dispatchLine(NODE)), run());

  // setup with --auto-update off.
  const other = machine();
  const off = printedBy((print) => setup({ folder: other.folder, machine: "mac-mini-1", promptFile: other.prompt, autoUpdate: false }, other.env, print));
  assert.ok(off.includes(SELF_UPDATE_OFF), off.join("\n"));
  assert.equal(JSON.parse(readFileSync(join(serviceDir(other.env, "mac-mini-1"), "config.json"), "utf8")).autoUpdate, false);

  // The command line takes on or off, and nothing else.
  assert.equal(parseArgs(["start", "--machine", "m", "--auto-update", "off"]).options.autoUpdate, false);
  assert.equal(parseArgs(["setup", "--auto-update", "on"]).options.autoUpdate, true);
  assert.throws(() => parseArgs(["start", "--auto-update", "yes"]), /^Error: --auto-update must be on or off\.$/);
});

test("a development plugin folder has no self-update, and setup reads no installed plugin for it", () => {
  const m = machine();
  const calls = join(m.base, "calls");
  fakeClaude(m.claude, { list: `/bin/cat ${q(m.listFile)}`, calls });
  const dev = { ...m.env, DOABLE_CODE_AGENT_PLUGIN_DIR: "/srv/dev/doable-agent-plugins/plugins/doable-code-context" };
  const printed = printedBy((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, dev, print));
  assert.ok(printed.includes(SELF_UPDATE_DEV), printed.join("\n"));
  const dir = serviceDir(m.env, "mac-mini-1");
  const run = readFileSync(join(dir, "run.sh"), "utf8");
  assert.ok(run.includes(dispatchLine(NODE, false)) && !run.includes("--scope"), run);
  assert.equal(existsSync(calls), false);
  assert.equal(printedBy((print) => status("mac-mini-1", m.env, print))[1], SELF_UPDATE_DEV);
});

test("with self-update on, setup and start refuse, and change nothing, when Claude Code lists no install of this release or cannot list", () => {
  const m = machine();
  // Claude Code lists the plugin in another folder: this script runs from a checkout, not from its installPath.
  writeFileSync(m.listFile, JSON.stringify([listEntry(join(m.base, "plugins", "cache", "doable", "doable-code-context", RELEASE))]));
  const refusal =
    /^Error: Self-update updates the plugin that Claude Code installed, and `claude plugin list --json` names no install of it in this folder \(.+\)\. Run this script from the installPath that `claude plugin list --json` names for doable-code-context, or turn self-update off with --auto-update off\.$/;
  assert.throws(() => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {}), refusal);
  const dir = serviceDir(m.env, "mac-mini-1");
  assert.equal(existsSync(dir), false);

  // With self-update off, setup reads no list; start that turns it on refuses as setup did.
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, autoUpdate: false }, m.env, () => {});
  const before = readFileSync(join(dir, "run.sh"), "utf8");
  assert.throws(() => start("mac-mini-1", m.env, () => {}, { autoUpdate: true }), refusal);
  assert.equal(readFileSync(join(dir, "run.sh"), "utf8"), before);
  assert.equal(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).autoUpdate, false);

  // A list command that fails: its reason, with no secret of its output.
  fakeClaude(m.claude, { list: `echo "fatal: could not read https://qa-bot:hunter2-secret@git.example.com/x.git" >&2; exit 1` });
  assert.throws(
    () => start("mac-mini-1", m.env, () => {}, { autoUpdate: true }),
    (error) => {
      assert.equal(
        error.message,
        "`claude plugin list --json` ended with code 1; its last lines: fatal: could not read https://qa-bot:****@git.example.com/x.git. Self-update reads it to find the installed plugin; to start with no self-update, use --auto-update off.",
      );
      return true;
    },
  );
  assert.equal(readFileSync(join(dir, "run.sh"), "utf8"), before);
});

// Doable MCP's words when Doable needs a newer release. A client that passes only the text of the wait's answer gives
// the session these words alone.
const askText = (version) =>
  `Doable needs the plugin ${version} on this machine. End the session now, and call no other tool. An Always on service updates the plugin and starts the session again; in a session that a person started, the person updates the plugin and starts the session again.`;
// The same answer as Claude Code gives it to the session and writes it in the session's output: Doable MCP's structured
// content as compact JSON, with no request and the words in `update`.
const askAnswer = (version) => JSON.stringify({ request: null, capabilities_missing: false, update: askText(version) });
// A normal answer that holds a request whose text quotes those words: the asker's words, not Doable's ask.
const QUOTING_ANSWER = JSON.stringify({
  request: { id: "CA-ABC123", request: `Why does service.log say "${askText("9.9.9")}"? Explain it to me.` },
  capabilities_missing: false,
});
// That answer with Doable's words in `update` too: an answer that holds a request is never the ask, whatever it holds.
const REQUEST_WITH_UPDATE = JSON.stringify({ ...JSON.parse(QUOTING_ANSWER), update: askText("9.9.9") });
// The output of a session whose first wait got `text`.
const waitedWith = (id, text) => `${initLine()}${callLine(id)}${resultLine(id, { text })}`;
// The run of a start script with fakes: the session's `claude` and `sleep`, which write each call to `calls` and do not
// wait. The start script finds `sleep` first on its PATH (setup's PATH).
function withFakeSleep(m, calls) {
  const bin = join(m.base, "fake-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "sleep"), `#!/bin/bash\nprintf 'sleep %s\\n' "$1" >> ${q(calls)}\n`, { mode: 0o700 });
  return { ...m.env, PATH: `${bin}:${m.env.PATH}` };
}
test("when the dispatcher ends with code 3 after a self-update, the start script goes on at once in the start script that the new release wrote; one that is not valid bash waits 30 minutes, and the dispatcher starts again", (t) => {
  const m = machine();
  const calls = join(m.base, "calls");
  const dir = serviceDir(m.env, "mac-mini-1");
  t.after(() => endPagesOf(dir, join(m.base, "no-looks")));
  // The new start scripts, which each dispatcher puts in place of run.sh by a rename, as a self-update does: the first
  // one is not valid bash; the second one writes its words and stops the helper, as each start script does at its start.
  const broken = join(m.base, "broken.sh");
  writeFileSync(broken, "if then\n");
  const next = join(m.base, "next.sh");
  writeFileSync(next, `#!/bin/bash\nprintf 'new start script %s\\n' "$*" >> ${q(calls)}\n${q(NODE)} ${q(script)} stop-page --dir ${q(dir)} > /dev/null\n`);
  for (const [n, file] of [
    [1, broken],
    [2, next],
  ]) {
    writeFileSync(
      join(m.base, `dispatch-${n}.sh`),
      `printf 'dispatch %s\\n' "$4" >> ${q(calls)}\n/bin/cp ${q(file)} ${q(join(dir, "run.sh.next"))}\n/bin/mv -f ${q(join(dir, "run.sh.next"))} ${q(join(dir, "run.sh"))}\nexit 3\n`,
    );
  }
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, scriptEnv(m, calls, dispatchersInTurn(m.base, dir, 99)), () => {});
  writeFileSync(calls, "");
  execFileSync("/bin/bash", [join(dir, "run.sh")], { env: RUN_ENV, stdio: "pipe", timeout: 60000 });
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [`dispatch ${dir}`, "sleep 1800", `dispatch ${dir}`, "new start script"]);
  assert.deepEqual(logLines(dir), ["self-update: the new release's start script is not valid bash; the dispatcher starts again in 1800 seconds"]);
});

test("service.log holds the exit code of each dispatcher, not the code of the command that writes the time, and the start script starts it again in 5 minutes after a run under a minute, else in 5 seconds", () => {
  const m = machine();
  const calls = join(m.base, "calls");
  const dir = serviceDir(m.env, "mac-mini-1");
  // The first dispatcher ends at once with code 7; the second one ends with code 0 after 60 seconds of a `date` whose
  // seconds (date +%s) are the number in the file `clock`; the third one stops the loop.
  const clock = join(m.base, "clock");
  writeFileSync(clock, "1000\n");
  writeFileSync(join(m.base, "dispatch-1.sh"), "exit 7\n");
  writeFileSync(join(m.base, "dispatch-2.sh"), `echo 1060 > ${q(clock)}\n`);
  const env = scriptEnv(m, calls, dispatchersInTurn(m.base, dir, 3));
  writeFileSync(join(m.base, "fake-bin", "date"), `#!/bin/bash\nif [ "$1" = +%s ]; then /bin/cat ${q(clock)}; else exec /bin/date "$@"; fi\n`, { mode: 0o700 });
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, env, () => {});
  writeFileSync(calls, "");
  execFileSync("/bin/bash", [join(dir, "run.sh")], { env: RUN_ENV, stdio: "pipe", timeout: 60000 });
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), ["sleep 300", "sleep 5"]);
  assert.deepEqual(logLines(dir), [dispatcherEnded(7), dispatcherEnded(0, 5)]);
});

test("a self-update step that fails says how it failed, with no secret, writes no start script, and the start script waits 30 minutes", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const calls = join(m.base, "calls");
  const noTime = (line) => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /, "");
  const step = (options = {}) => {
    const printed = [];
    writeFileSync(calls, "");
    const updated = selfUpdate({ dir, plugin: "doable-code-context@doable", scope: "user", ...options }, { PATH: m.env.PATH }, (line) => printed.push(line), maskSecrets);
    return { updated, lines: printed.map(noTime), calls: readFileSync(calls, "utf8").trim().split("\n") };
  };
  const ran = (args) => `self-update: \`claude plugin ${args}\` ended with no error.`;
  const run = readFileSync(join(dir, "run.sh"), "utf8");

  // The marketplace update fails, with a URL's password and a Doable key in its output: no plugin update follows.
  fakeClaude(m.claude, {
    list: `/bin/cat ${q(m.listFile)}`,
    marketplace: `echo "Fetching https://qa-bot:hunter2-secret@git.example.com/x.git"; echo "fatal: could not read ${KEY}" >&2; exit 1`,
    calls,
  });
  const marketplaceFailed =
    "self-update: `claude plugin marketplace update doable` ended with code 1; its last lines: Fetching https://qa-bot:****@git.example.com/x.git | fatal: could not read sk-doable-****.";
  let result = step();
  assert.equal(result.updated, false);
  assert.deepEqual(result.lines, [marketplaceFailed]);
  assert.deepEqual(result.calls, ["plugin marketplace update doable"]);
  // After a session that Doable asked: the same failure, then the line that a person must act, and the code of the
  // start script's wait of 30 minutes.
  writeFileSync(join(dir, "session.jsonl"), waitedWith("toolu_1", askAnswer("9.9.9")));
  const printed = [];
  const code = updateRequest({ dir, from: 0, ranAt: "xhigh", plugin: "doable-code-context@doable", scope: "user" }, { PATH: m.env.PATH }, (line) => printed.push(line), maskSecrets);
  assert.equal(code, ASKED_WAIT);
  assert.deepEqual(printed.map(noTime), [
    `Doable asked for the plugin 9.9.9; this release is ${RELEASE}.`,
    marketplaceFailed,
    `self-update: this release (${RELEASE}) is still lower than 9.9.9, which Doable asked for: a person must act (README, "Self-update"). The next session starts in 30 minutes.`,
  ]);
  assert.equal(readFileSync(join(dir, "update-asked"), "utf8"), "9.9.9\n");

  // Claude Code lists no such plugin in that scope, or prints no JSON: the list's text is not shown.
  for (const [list, problem] of [
    ["echo '[]'", "`claude plugin list --json` names no doable-code-context@doable in the user scope"],
    [`echo "not json ${KEY}"`, "`claude plugin list --json` did not print JSON"],
  ]) {
    fakeClaude(m.claude, { list, calls });
    result = step();
    assert.equal(result.updated, false);
    assert.deepEqual(result.lines, [ran("marketplace update doable"), ran("update doable-code-context@doable --scope user"), `self-update: ${problem}.`]);
  }

  // The new release cannot write its start script: its folder holds no script, then a script that fails. The start
  // script stays.
  const broken = join(m.base, "plugins", "cache", "doable", "doable-code-context", "9.9.9");
  const brokenScript = join(broken, "scripts", "code-agent-service.mjs");
  mkdirSync(dirname(brokenScript), { recursive: true });
  const brokenList = join(m.base, "broken-list.json");
  writeFileSync(brokenList, JSON.stringify([listEntry(broken, "9.9.9")]));
  fakeClaude(m.claude, { list: `/bin/cat ${q(brokenList)}`, calls });
  const wentTo = `self-update: doable-code-context@doable went from ${RELEASE} to 9.9.9: the new release writes the start script again.`;
  result = step();
  assert.equal(result.updated, false);
  assert.deepEqual(result.lines.slice(2), [wentTo, `self-update: 9.9.9 has no ${brokenScript}.`]);
  writeFileSync(brokenScript, 'console.error("Unknown command write-start-script");\nprocess.exit(2);\n');
  result = step();
  assert.equal(result.updated, false);
  assert.deepEqual(result.lines.slice(2), [wentTo, "self-update: `write-start-script` of 9.9.9 ended with code 2; its last lines: Unknown command write-start-script."]);
  assert.equal(readFileSync(join(dir, "run.sh"), "utf8"), run);

  // A start script with an option of another form fails, and runs no command.
  assert.throws(() => step({ scope: "everywhere" }), /^Error: --scope must be one of user, project, local, managed\.$/);
  assert.throws(() => step({ plugin: "other-plugin@doable" }), /^Error: --plugin must be doable-code-context@<marketplace>\.$/);
  assert.equal(NEW_START_SCRIPT, 3);
});

test("each command of the self-update has a time limit: a command that hangs is killed, also when it ignores SIGTERM", () => {
  const begun = Date.now();
  const hung = limitedRun("/bin/bash", ["-c", "trap '' TERM; /bin/sleep 30"], { cwd: tmpdir(), seconds: 1, env: { PATH: "/usr/bin:/bin" } });
  assert.equal(hung.error?.code, "ETIMEDOUT");
  assert.equal(hung.signal, "SIGKILL");
  assert.ok(Date.now() - begun < 10000, `${Date.now() - begun} ms`);
  // Contrast: a command that ends in time.
  const quick = limitedRun("/bin/echo", ["done"], { cwd: tmpdir(), seconds: 5, env: { PATH: "/usr/bin:/bin" } });
  assert.equal(quick.status, 0);
  assert.equal(quick.stdout, "done\n");
});

test("with self-update off, the step of plugin 0.7.0's session loops says that Doable asked for a newer plugin and that a person must update it; only Doable's own answer counts", () => {
  const asked = `Doable asked for the plugin 9.9.9; this release is ${RELEASE}.`;
  const needs = (why) =>
    `${why}: a person must update the plugin to 9.9.9, then run stop and start (README, "Self-update"). Until then, each session ends at its first wait for a request, and the next session starts in 30 minutes.`;
  const m = machine();
  setup({ sessions: 1, folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, autoUpdate: false, page: false }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const step = (from) => {
    const printed = [];
    const code = updateRequest({ dir, from, ranAt: "xhigh" }, { PATH: m.env.PATH }, (line) => printed.push(line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /, "")), maskSecrets);
    return { code, printed };
  };
  const log = join(dir, "session.jsonl");
  // The ask in the other forms: a JSON record with no `request` field, and the words alone (a client that passes only
  // the answer's text), as a list of text parts, after a blank line.
  for (const content of [JSON.stringify({ update: askText("9.9.9") }), [{ type: "text", text: `\n${askText("9.9.9")}` }]]) {
    writeFileSync(log, `${callLine("toolu_2")}${jsonLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_2", content }] } })}`);
    assert.deepEqual(step(0), { code: ASKED_WAIT, printed: [asked, needs("Self-update is off")] });
  }
  // A session of a release before 0.10.0 called the wait by its old name, under either server name: the ask counts.
  for (const name of ["mcp__plugin_doable-code-context_doable__wait_for_code_agent_request", "mcp__doable__wait_for_code_agent_request"]) {
    writeFileSync(log, `${callLine("toolu_2", name)}${resultLine("toolu_2", { text: askAnswer("9.9.9") })}`);
    assert.deepEqual(step(0), { code: ASKED_WAIT, printed: [asked, needs("Self-update is off")] });
  }
  assert.equal(readFileSync(join(dir, "update-asked"), "utf8"), "9.9.9\n");
  // Contrasts: the ask before the session's start (before `from`); an answer that holds a request whose text quotes
  // the words; that answer with the words in `update` too; a text that has the words after other words; a record with
  // no request whose `update` has the words after other words, or is not a text; the answer of a call that failed; and
  // the answer of another tool.
  const earlier = waitedWith("toolu_3", askAnswer("9.9.9"));
  writeFileSync(
    log,
    earlier +
      callLine("toolu_4") +
      resultLine("toolu_4", { text: QUOTING_ANSWER }) +
      callLine("toolu_5") +
      resultLine("toolu_5", { text: REQUEST_WITH_UPDATE }) +
      callLine("toolu_6") +
      resultLine("toolu_6", { text: `Note: ${askText("9.9.9")}` }) +
      callLine("toolu_7") +
      resultLine("toolu_7", { text: JSON.stringify({ request: null, capabilities_missing: false, update: `Note: ${askText("9.9.9")}` }) }) +
      callLine("toolu_8") +
      resultLine("toolu_8", { text: JSON.stringify({ request: null, capabilities_missing: false, update: [askText("9.9.9")] }) }) +
      callLine("toolu_9") +
      resultLine("toolu_9", { isError: true, text: askAnswer("9.9.9") }) +
      jsonLine({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_10", name: "Bash", input: { command: "cat notes" } }] } }) +
      resultLine("toolu_10", { text: askAnswer("9.9.9") }),
  );
  assert.deepEqual(step(Buffer.byteLength(earlier)), { code: 0, printed: [] });
  assert.deepEqual(step(0), { code: ASKED_WAIT, printed: [asked, needs("Self-update is off")] });
  // An ask for a release that is not above this one: the line, and no wait of 30 minutes.
  rmSync(join(dir, "update-asked"));
  writeFileSync(log, waitedWith("toolu_11", askAnswer(RELEASE)));
  assert.deepEqual(step(0), { code: 0, printed: [`Doable asked for the plugin ${RELEASE}; this release is ${RELEASE}.`] });
  assert.equal(existsSync(join(dir, "update-asked")), false);

  // A development plugin folder says so.
  const dev = machine();
  setup({ sessions: 1, folder: dev.folder, machine: "mac-mini-1", promptFile: dev.prompt }, { ...dev.env, DOABLE_CODE_AGENT_PLUGIN_DIR: "/srv/dev/plugin" }, () => {});
  const devDir = serviceDir(dev.env, "mac-mini-1");
  writeFileSync(join(devDir, "session.jsonl"), waitedWith("toolu_1", askAnswer("9.9.9")));
  const printed = [];
  assert.equal(updateRequest({ dir: devDir, from: 0, ranAt: "xhigh" }, { PATH: dev.env.PATH }, (line) => printed.push(line.replace(/^\S+ /, "")), maskSecrets), ASKED_WAIT);
  assert.deepEqual(printed, [asked, needs("The session loads the plugin from a development folder")]);
});

// The bash lines of a fake dispatcher for a start script that runs the installed plugin, whose .mcp.json names Doable
// MCP itself: it writes what the dispatcher writes when its first wait got Doable's ask for the plugin 9.0.0 and its
// first session started (the files that setup and start read), then stays on.
function askedDispatcher(base) {
  const file = join(base, "asked-dispatcher.cjs");
  const output = `${JSON.stringify({ type: "doable_dispatch", session: 1, work: "capability_summary" })}\n${initLine()}`;
  writeFileSync(
    file,
    `const { appendFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.argv[2];
const now = new Date().toISOString();
appendFileSync(join(dir, "session.jsonl"), ${JSON.stringify(output)});
writeFileSync(join(dir, "update-asked"), "9.0.0\\n");
const wait = { at: now, status: 200, code_word: null };
writeFileSync(join(dir, "dispatcher.json"), JSON.stringify({ format: 1, plugin: ${JSON.stringify(RELEASE)}, pid: process.pid, started_at: now, state: "drains_for_update", state_since: now, state_detail: "9.0.0", last_wait: wait, requests: [], other_work: null }));
`,
  );
  return `${q(NODE)} ${q(file)} "$4"\n/bin/sleep 60`;
}

test("setup and start say that Doable needs a newer plugin, so the dispatcher takes no new request, and what comes next with self-update on, off, or a development folder", async (t) => {
  const asks = (next) => `Doable needs the plugin 9.0.0 on this machine, so the dispatcher takes no new request. ${next}`;
  // A development folder: the dispatcher's first wait gets Doable's ask.
  const dev = await servedMachine(t, { wait: { status: 200, body: { ...NO_REQUEST, update: { version: "9.0.0" } } } });
  setup({ folder: dev.folder, machine: "mac-mini-1", promptFile: dev.prompt, page: false }, dev.env, () => {});
  assert.deepEqual(dev.launched((print) => start("mac-mini-1", dev.launching, print)), [
    STARTED,
    CHROME_NOTE,
    asks("The sessions load the plugin from a development folder: update that folder, then run stop and start."),
    SESSIONS_LINE,
  ]);
  assert.equal(readFileSync(join(dev.dir, "update-asked"), "utf8"), "9.0.0\n");

  for (const [autoUpdate, next] of [
    [true, "The dispatcher updates the plugin now and the start script starts the new release; service.log says how each step went."],
    [false, 'Self-update is off: update the plugin by hand, then run stop and start (README, "Self-update"). Until then, the dispatcher takes no new request.'],
  ]) {
    const m = machine();
    const env = launchingEnv(scriptEnv(m, join(m.base, "calls"), askedDispatcher(m.base)), 30);
    const printed = launcher(t, serviceDir(m.env, "mac-mini-1"))((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false, autoUpdate }, env, print));
    assert.ok(printed.includes(asks(next)), printed.join("\n"));
    assert.ok(!printed.includes(CONNECTED), printed.join("\n"));
  }
});

test("setup and start find node on the start script's PATH as that PATH names it, and refuse, with no change, when it holds none", () => {
  const m = machine();
  // A link to node, as a package manager keeps one (for example /opt/homebrew/bin/node): the start script names the
  // link, which still works after the package manager moves node to the folder of a new version.
  const linkBin = join(m.base, "link-bin");
  mkdirSync(linkBin);
  symlinkSync(process.execPath, join(linkBin, "node"));
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, { ...m.env, PATH: `${linkBin}:/usr/bin:/bin` }, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const run = readFileSync(join(dir, "run.sh"), "utf8");
  assert.ok(run.includes(dispatchLine(join(linkBin, "node"))), run);

  // No node on that PATH.
  const empty = join(m.base, "empty-bin");
  mkdirSync(empty);
  const refusal = { message: `Node.js (\`node\`) is not on the PATH that the start script runs with (${empty}). Run setup again from a shell whose PATH holds node and claude.` };
  const other = machine();
  assert.throws(() => setup({ folder: other.folder, machine: "mac-mini-1", promptFile: other.prompt }, { ...other.env, PATH: empty }, () => {}), refusal);
  assert.equal(existsSync(serviceDir(other.env, "mac-mini-1")), false);
  // start reads the PATH of config.json.
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ ...config, path: empty }));
  stop("mac-mini-1", m.env, () => {});
  assert.throws(() => start("mac-mini-1", m.env, () => {}, { autoUpdate: false }), refusal);
  assert.equal(readFileSync(join(dir, "run.sh"), "utf8"), run);
  assert.equal(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).autoUpdate, true);
});

test("with self-update on, setup takes only an install of the plugin that applies in the folder of the repositories", () => {
  const m = machine();
  const otherFolder = join(m.base, "other-repos");
  mkdirSync(otherFolder);
  const local = (projectPath) => ({ ...listEntry(pluginRoot), scope: "local", projectPath });
  // Claude Code lists every folder's local install: here only one of another folder, which a session here does not load.
  writeFileSync(m.listFile, JSON.stringify([local(otherFolder)]));
  assert.throws(() => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {}), /names no install of it in this folder/);
  // Contrast: a local install of the folder of the repositories, beside the one of the other folder.
  writeFileSync(m.listFile, JSON.stringify([local(otherFolder), local(m.folder)]));
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  assert.ok(readFileSync(join(serviceDir(m.env, "mac-mini-1"), "run.sh"), "utf8").includes("--plugin 'doable-code-context@doable' --scope 'local'"));
});

test("status shows the version that Doable asked for while update-asked names one, and a release at or above it removes the file", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const file = join(dir, "update-asked");
  const askedLines = () => printedBy((print) => status("mac-mini-1", m.env, print)).filter((line) => line.startsWith("Doable asked"));
  assert.deepEqual(askedLines(), []);
  writeFileSync(file, "9.9.9\n");
  assert.deepEqual(askedLines(), [`Doable asked for the plugin 9.9.9 at ${statSync(file).mtime.toISOString()}: service.log says what the dispatcher did.`]);
  // start of this release, which is lower than the asked one, keeps the file; at the asked version, start removes it.
  stop("mac-mini-1", m.env, () => {});
  start("mac-mini-1", m.env, () => {});
  assert.equal(readFileSync(file, "utf8"), "9.9.9\n");
  writeFileSync(file, `${RELEASE}\n`);
  start("mac-mini-1", m.env, () => {});
  assert.equal(existsSync(file), false);
  assert.deepEqual(askedLines(), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// The effort of the sessions, which Doable chooses
// ---------------------------------------------------------------------------------------------------------------------

// Doable MCP's words when Doable asks for a new session at `effort`. A client that passes only the text of the wait's
// answer gives the session these words alone.
const restartText = (effort) =>
  `Doable asks for a new session at the effort ${effort}. End the session now, and call no other tool. An Always on service starts the session again at that effort; in a session that a person started, the person starts the session again.`;
// The same answer as Claude Code gives it to the session and writes it in the session's output: Doable MCP's structured
// content as compact JSON, with no request and the words in `restart`.
const restartAnswer = (effort) => JSON.stringify({ request: null, capabilities_missing: false, restart: restartText(effort) });
// service.log's line when the step after a session took Doable's ask.
const restartTaken = (effort) => `Doable asked for a new session at the effort ${effort}: the next session runs at ${effort}.`;
// service.log's line when the step took Doable's ask less than 10 minutes after the last new session that it started: a
// pattern whose groups are the time of that session and the time 10 minutes after it, until which the step waits.
const waitingLine = (effort) =>
  new RegExp(
    `^Doable asked for a new session at the effort ${effort}, less than 10 minutes after the last new session that it asked for \\((\\S+)\\): the next session runs at ${effort}, and this step waits until (\\S+), 10 minutes after that session, to start it\\. Until then, no session serves requests \\(README, "Effort"\\)\\.$`,
  );
// service.log's line when the step got Doable's ask for a new session at an effort that this plugin does not know.
const unknownEffortLine = (effort) =>
  `Doable asked for a new session at the effort ${effort}, which this plugin (${RELEASE}) does not know: update the plugin (README, "Self-update"). This step does not take the ask, and the next session starts in 30 minutes, at the same effort; Doable asks again then (README, "Effort").`;
const writeEffort = (dir, effort) => writeFileSync(join(dir, "config.json"), JSON.stringify({ ...configOf(dir), effort }));
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// What `status` says of the effort.
const effortStatus = (which) =>
  `Effort: ${which}. Doable's feature admins choose it in Doable's Settings > Context agent; when they change it, Doable asks for it at the dispatcher's next wait for a request and the next sessions run at it, and service.log names the effort of each session (README, "Effort").`;

test("config.json's effort: setup writes xhigh and keeps a saved one, start keeps it, none means xhigh, status shows it, and each command refuses a value outside the six", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const effort = () => sessionEffort({ dir }, m.env, () => {}, maskSecrets);
  const statusLine = () => printedBy((print) => status("mac-mini-1", m.env, print)).find((line) => line.startsWith("Effort"));
  assert.equal(configOf(dir).effort, "xhigh");
  assert.equal(statusLine(), effortStatus("xhigh"));

  // The step after a session wrote Doable's choice: setup again and start keep it, and the next session runs at it.
  writeEffort(dir, "max");
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: join(dir, "prompt.md") }, m.env, () => {});
  assert.equal(configOf(dir).effort, "max");
  start("mac-mini-1", m.env, () => {});
  assert.equal(configOf(dir).effort, "max");
  assert.equal(effort(), "max");
  writeEffort(dir, "claude_code");
  assert.equal(statusLine(), effortStatus("claude_code, the machine's own Claude Code setting (no --effort)"));

  // A config.json of plugin 0.6.4 holds no effort: xhigh, and start adds none.
  const { effort: _effort, ...config064 } = configOf(dir);
  writeFileSync(join(dir, "config.json"), JSON.stringify(config064));
  assert.equal(effort(), "xhigh");
  start("mac-mini-1", m.env, () => {});
  assert.equal(Object.hasOwn(configOf(dir), "effort"), false);
  assert.equal(statusLine(), effortStatus("xhigh"));

  // A value outside the six: each command refuses it, and changes nothing.
  for (const bad of ["ultra", "XHIGH", "", null]) {
    writeEffort(dir, bad);
    const before = [readFileSync(join(dir, "run.sh"), "utf8"), readFileSync(join(dir, "config.json"), "utf8")];
    const refusal = new RegExp(
      `^Error: config\\.json holds the effort ${escaped(JSON.stringify(bad))}, which is not one of low, medium, high, xhigh, max, claude_code\\. Remove its "effort" key: the sessions then run at xhigh, and Doable asks for its organization's effort at the dispatcher's first wait for a request`,
    );
    assert.throws(effort, refusal, String(bad));
    assert.throws(() => start("mac-mini-1", m.env, () => {}), refusal, String(bad));
    assert.throws(() => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: join(dir, "prompt.md") }, m.env, () => {}), refusal, String(bad));
    assert.throws(() => status("mac-mini-1", m.env, () => {}), refusal, String(bad));
    assert.deepEqual([readFileSync(join(dir, "run.sh"), "utf8"), readFileSync(join(dir, "config.json"), "utf8")], before);
  }
});

test("session-effort prints the level when claude --help lists --effort, claude_code with no look at Claude Code, and unsupported with one line for service.log otherwise; a help that fails stops it", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  // As the start script runs it: its value alone on stdout, and its lines for service.log on stderr.
  const run = () => {
    const ran = spawnSync(process.execPath, [script, "session-effort", "--dir", dir], { encoding: "utf8", env: m.env });
    return [ran.status, ran.stdout, ran.stderr];
  };
  const list = `/bin/cat ${q(m.listFile)}`;
  writeEffort(dir, "high");
  assert.deepEqual(run(), [0, "high\n", ""]);

  // A Claude Code whose help does not list --effort (it names the effort in other words).
  fakeClaude(m.claude, { list, help: `printf '%s\\n' ${q(HELP_WITHOUT_EFFORT)}` });
  const [code, stdout, stderr] = run();
  assert.deepEqual([code, stdout], [0, "unsupported\n"]);
  assert.match(
    stderr,
    new RegExp(
      `^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ session-effort: Claude Code \\(${escaped(m.claude)}\\) does not list --effort in \`claude --help\`, so the session runs at Claude Code's own effort setting, not at high, and Doable gets no effort and asks for none\\. Update Claude Code \\(README, "Effort"\\)\\.\\n$`,
    ),
  );

  // claude_code needs no --effort: the step does not run Claude Code's help, which fails here.
  fakeClaude(m.claude, { list, help: `echo "fatal: could not read ${KEY}" >&2; exit 2` });
  writeEffort(dir, "claude_code");
  assert.deepEqual(run(), [0, "claude_code\n", ""]);
  // Contrast: at a level, the help that fails stops the step, with its last lines masked.
  writeEffort(dir, "low");
  assert.deepEqual(run(), [1, "", "`claude --help` ended with code 2; its last lines: fatal: could not read sk-doable-****: it says whether Claude Code takes --effort.\n"]);

  assert.deepEqual(parseArgs(["session-effort", "--dir", dir]).options, { dir });
  assert.throws(() => parseArgs(["session-effort", "--dir", dir, "--machine", "m"]), /^Error: session-effort does not take --machine: it takes --dir\.$/);
});

test("only Doable's own ask for a new session counts: the answer of a wait that returned, with no request, and its first sentence whole", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, autoUpdate: false }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const step = (output, from = 0) => {
    writeFileSync(join(dir, "session.jsonl"), output);
    rmSync(join(dir, "effort-restart"), { force: true });
    writeEffort(dir, "xhigh");
    const printed = [];
    const code = updateRequest({ dir, from, ranAt: "xhigh" }, { PATH: m.env.PATH }, (line) => printed.push(noTime(line)), maskSecrets);
    return { code, printed, effort: configOf(dir).effort };
  };
  const taken = (effort) => ({ code: NEW_SESSION_AT_EFFORT, printed: [restartTaken(effort)], effort });
  const notTaken = { code: 0, printed: [], effort: "xhigh" };
  const answer = (restart) => JSON.stringify({ request: null, capabilities_missing: false, restart });

  // The structured content, the words alone, the words as a list of text parts after a blank line, and a record with no
  // `request` field.
  assert.deepEqual(step(waitedWith("toolu_1", restartAnswer("high"))), taken("high"));
  assert.deepEqual(step(waitedWith("toolu_1", restartText("claude_code"))), taken("claude_code"));
  const parts = [{ type: "text", text: `\n${restartText("low")}` }];
  assert.deepEqual(step(`${callLine("toolu_1")}${jsonLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: parts }] } })}`), taken("low"));
  assert.deepEqual(step(waitedWith("toolu_1", JSON.stringify({ restart: restartText("max") }))), taken("max"));

  // Contrasts: the words in the result of another tool (a text that a file or a page holds); an answer that holds a
  // request whose text quotes them, also with them in `restart`; a first sentence with no period, a wrong one, and one
  // after other words; an effort in capitals, which is no effort word of Doable; a `restart` that is not a text; and the
  // answer of a wait that failed.
  const quoting = { request: { id: "CA-ABC123", request: `What does "${restartText("high")}" mean?` }, capabilities_missing: false };
  for (const output of [
    `${initLine()}${jsonLine({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "cat notes" } }] } })}${resultLine("toolu_2", { text: restartAnswer("high") })}`,
    waitedWith("toolu_1", JSON.stringify(quoting)),
    waitedWith("toolu_1", JSON.stringify({ ...quoting, restart: restartText("high") })),
    waitedWith("toolu_1", answer("Doable asks for a new session at the effort high")),
    waitedWith("toolu_1", answer("Doable asks for a new session at effort high. End the session now.")),
    waitedWith("toolu_1", answer(`Note: ${restartText("high")}`)),
    waitedWith("toolu_1", `Note: ${restartText("high")}`),
    waitedWith("toolu_1", restartAnswer("HIGH")),
    waitedWith("toolu_1", JSON.stringify({ request: null, capabilities_missing: false, restart: [restartText("high")] })),
    `${initLine()}${callLine("toolu_1")}${resultLine("toolu_1", { isError: true, text: restartAnswer("high") })}`,
  ]) {
    assert.deepEqual(step(output), notTaken, output);
  }
  // The ask before the session's start (before `from`) is an earlier session's.
  const earlier = waitedWith("toolu_1", restartAnswer("high"));
  assert.deepEqual(step(`${earlier}${callLine("toolu_2")}${resultLine("toolu_2")}`, Buffer.byteLength(earlier)), notTaken);
});

test("the step after a session does not take an ask for the effort that the session ran at (a 30-minute wait); it takes one less than 10 minutes after the last new session that it started, and waits until 10 minutes after that session", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const file = join(dir, "effort-restart");
  const calls = join(m.base, "calls");
  // The step waits with the `sleep` of its PATH: here a fake that writes its call to `calls` and does not wait.
  const { PATH } = withFakeSleep(m, calls);
  writeFileSync(join(dir, "session.jsonl"), waitedWith("toolu_1", restartAnswer("high")));
  const step = (ranAt, path = PATH) => {
    writeFileSync(calls, "");
    const printed = [];
    const code = updateRequest({ dir, from: 0, ranAt, plugin: "doable-code-context@doable", scope: "user" }, { PATH: path }, (line) => printed.push(noTime(line)), maskSecrets);
    return { code, printed, effort: configOf(dir).effort, slept: readFileSync(calls, "utf8").trim() };
  };
  const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const takenAtOnce = { code: NEW_SESSION_AT_EFFORT, printed: [restartTaken("high")], effort: "high", slept: "" };
  const recent = () => Date.now() - Date.parse(readFileSync(file, "utf8").trim()) < 60000;

  // Doable asks for the effort that the session ran at: a fault.
  writeEffort(dir, "high");
  assert.deepEqual(step("high"), {
    code: ASKED_WAIT,
    printed: [
      'Doable asked for a new session at the effort high, but the session ran at that effort: this step does not take the ask, and the next session starts in 30 minutes, at the same effort. If service.log says this again, tell the Doable team (README, "Effort").',
    ],
    effort: "high",
    slept: "",
  });
  assert.equal(existsSync(file), false);

  // Contrast: a session at another effort. The step takes the ask at once and keeps the new session's time.
  writeEffort(dir, "xhigh");
  assert.deepEqual(step("xhigh"), takenAtOnce);
  assert.ok(recent());

  // The last new session started 5 or 9.9 minutes ago: the step takes the ask, writes the effort, and waits until 10
  // minutes after that session (about 300 and 6 seconds), then keeps the time of the new session. 11 minutes ago, or at
  // a time later than now (the clock went back): at once.
  for (const [minutes, seconds] of [
    [5, 300],
    [9.9, 6],
    [11, null],
    [-60, null],
  ]) {
    writeEffort(dir, "xhigh");
    const at = minutesAgo(minutes);
    writeFileSync(file, `${at}\n`);
    const { slept, ...result } = step("xhigh");
    if (seconds === null) assert.deepEqual({ ...result, slept }, takenAtOnce, at);
    else {
      const until = new Date(Date.parse(at) + 10 * 60000).toISOString();
      assert.deepEqual(result, { code: NEW_SESSION_AT_EFFORT, printed: [result.printed[0]], effort: "high" }, at);
      assert.deepEqual(waitingLine("high").exec(result.printed[0])?.slice(1), [at, until], result.printed[0]);
      const waited = Number(/^sleep (\d+)$/.exec(slept)?.[1]);
      assert.ok(waited > seconds - 5 && waited <= seconds, `${at}: ${slept}`);
    }
    assert.ok(recent(), at);
  }

  // A wait that fails stops the step: config.json already holds the asked effort, and the time stays.
  const failing = join(m.base, "failing-bin");
  mkdirSync(failing);
  writeFileSync(join(failing, "sleep"), "#!/bin/bash\nexit 1\n", { mode: 0o700 });
  writeEffort(dir, "xhigh");
  const at = minutesAgo(5);
  writeFileSync(file, `${at}\n`);
  assert.throws(() => step("xhigh", `${failing}:${m.env.PATH}`), /^Error: `sleep \d+` ended with code 1, with no output\.$/);
  assert.equal(configOf(dir).effort, "high");
  assert.equal(readFileSync(file, "utf8"), `${at}\n`);

  // A file that holds no time, and a --ran-at that session-effort never prints, stop the step.
  writeFileSync(file, "soon\n");
  assert.throws(() => step("xhigh"), new RegExp(`^Error: ${escaped(file)} does not hold a time \\(YYYY-MM-DDTHH:MM:SSZ\\): "soon"\\.$`));
  assert.throws(() => step("ultra"), /^Error: --ran-at must be what session-effort printed for the session: one of low, medium, high, xhigh, max, claude_code, unsupported\.$/);
  assert.equal(parseArgs(["update-request", "--dir", dir, "--from", "0", "--ran-at", "high"]).options.ranAt, "high");
});

test("an ask for a new session at an effort that this plugin does not know waits 30 minutes, says in service.log to update the plugin, and changes neither config.json nor the time of the last new session", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, autoUpdate: false }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const file = join(dir, "effort-restart");
  const at = new Date(Date.now() - 60 * 60000).toISOString();
  writeFileSync(file, `${at}\n`);
  const step = (output) => {
    writeFileSync(join(dir, "session.jsonl"), output);
    const before = readFileSync(join(dir, "config.json"), "utf8");
    const printed = [];
    const code = updateRequest({ dir, from: 0, ranAt: "xhigh" }, { PATH: m.env.PATH }, (line) => printed.push(noTime(line)), maskSecrets);
    assert.equal(readFileSync(join(dir, "config.json"), "utf8"), before);
    assert.equal(readFileSync(file, "utf8"), `${at}\n`);
    return { code, printed };
  };
  // The structured content, and the words alone.
  for (const [text, effort] of [
    [restartAnswer("ultra"), "ultra"],
    [restartText("extra_high"), "extra_high"],
  ]) {
    assert.deepEqual(step(waitedWith("toolu_1", text)), { code: ASKED_WAIT, printed: [unknownEffortLine(effort)] }, text);
  }
  assert.equal(configOf(dir).effort, "xhigh");
  // Contrast: an effort of the six, in the same answer, is taken at once.
  writeFileSync(join(dir, "session.jsonl"), waitedWith("toolu_1", restartAnswer("max")));
  assert.equal(updateRequest({ dir, from: 0, ranAt: "xhigh" }, { PATH: m.env.PATH }, () => {}, maskSecrets), NEW_SESSION_AT_EFFORT);
  assert.equal(configOf(dir).effort, "max");
});

test("an ask for a newer plugin wins over an ask for a new session, in one answer or in two", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, autoUpdate: false }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const asked = [
    `Doable asked for the plugin 9.9.9; this release is ${RELEASE}.`,
    'Self-update is off: a person must update the plugin to 9.9.9, then run stop and start (README, "Self-update"). Until then, each session ends at its first wait for a request, and the next session starts in 30 minutes.',
  ];
  for (const output of [
    waitedWith("toolu_1", JSON.stringify({ request: null, capabilities_missing: false, update: askText("9.9.9"), restart: restartText("high") })),
    `${waitedWith("toolu_1", restartAnswer("high"))}${callLine("toolu_2")}${resultLine("toolu_2", { text: askAnswer("9.9.9") })}`,
    `${waitedWith("toolu_1", askAnswer("9.9.9"))}${callLine("toolu_2")}${resultLine("toolu_2", { text: restartAnswer("high") })}`,
  ]) {
    writeFileSync(join(dir, "session.jsonl"), output);
    const printed = [];
    assert.equal(updateRequest({ dir, from: 0, ranAt: "xhigh" }, { PATH: m.env.PATH }, (line) => printed.push(noTime(line)), maskSecrets), ASKED_WAIT);
    assert.deepEqual(printed, asked);
    assert.equal(configOf(dir).effort, "xhigh");
    assert.equal(existsSync(join(dir, "effort-restart")), false);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The page that the start script runs next to the serving session
// ---------------------------------------------------------------------------------------------------------------------

const pageAddress = (port) => `http://127.0.0.1:${port}/`;
// What setup, and start with --page or --page-port, say about the page.
const pageOn = (port) =>
  `The page: ${pageAddress(port)}. It runs while the context agent runs, and stops with it (README, "The context agent's page"). Other computers cannot open it, but any account or program on this computer can, not only you. To turn it off, run stop, then start --machine mac-mini-1 --page off.`;
const PAGE_OFF = `The page is off. To turn it on, run stop, then start --machine mac-mini-1 --page on. To run it by hand until Ctrl-C: node ${script} page --machine mac-mini-1`;
// The start script's line that starts the page of this release, with the node of its PATH: `port` is the page's port,
// or `off` for the helper alone. The page finds the folder of all machines in the start script's export of
// DOABLE_CODE_AGENT_HOME (launchd's environment does not hold it), which the serving session gets too.
const pageStartLine = (dir, port) =>
  `  ${q(NODE)} ${q(script)} page --machine 'mac-mini-1' --port ${port} --pid-file "$dir/page.pid" >> "$dir/page.log" 2>&1 &\n`;
const homeExport = (dir) => `. "$dir/env"\nexport DOABLE_CODE_AGENT_HOME=${q(dirname(dir))}\n`;
const CHECK_PAGE = `  ${q(NODE)} ${q(script)} check-page --dir "$dir" >> "$dir/service.log" 2>&1\n  [ $? = 5 ] && start_page\n`;
const STOP_PAGE = `${q(NODE)} ${q(script)} stop-page --dir "$dir" >> "$dir/service.log" 2>&1\n`;
// The page's command line, as ps shows the page that a start script of this release started.
const pageCommand = (dir, port) => `${NODE} ${script} page --machine mac-mini-1 --port ${port} --pid-file ${join(dir, "page.pid")}`;
const notRunning = (port) =>
  `the page at ${pageAddress(port)} does not run (README, "The context agent's page"); the start script starts it again.`;
// What the page that the start script runs writes to page.log when its port is in use: the service's own steps.
const portInUse = (port) =>
  `Port ${port} is in use on this computer. Run stop, then start --machine mac-mini-1 --page-port <number>, or stop the program that uses the port.`;
// What status says of a page that is on and does not run while the code agent is stopped or not running.
const ONLY_WHILE_ON = (port) => `The page: on, at ${pageAddress(port)}; it runs only while the context agent runs.`;

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

// Lines of a fake dispatcher (dispatchersInTurn) that write to `seen` what it sees of the page: the process id in
// page.pid, the HTTP status of the page's address, and the command line of that process.
const lookAtPage = (dir, port, seen) => `pid=$(/bin/cat ${q(join(dir, "page.pid"))})
code=$(/usr/bin/curl -s -o /dev/null -w '%{http_code}' ${pageAddress(port)})
printf '%s\\t%s\\t%s\\n' "$pid" "$code" "$(/bin/ps -ww -o command= -p "$pid")" >> ${q(seen)}
`;

// Lines of a fake dispatcher that wait, up to 10 seconds, until the page answers 200. The start script waits for its
// first page to listen or end (check-page), but not for a page that it starts again right before a dispatcher.
const waitForPage = (port) => `i=0
while [ "$(/usr/bin/curl -s -o /dev/null -w '%{http_code}' ${pageAddress(port)})" != 200 ] && [ $i -lt 100 ]; do /bin/sleep 0.1; i=$((i + 1)); done
`;

// Lines of a fake dispatcher that wait, up to 10 seconds, until the process of page.pid no longer runs a page.
const waitForPageEnd = (dir) => `i=0
while /bin/ps -ww -o command= -p "$(/bin/cat ${q(join(dir, "page.pid"))})" | /usr/bin/grep -q 'code-agent-service.mjs page' && [ $i -lt 100 ]; do /bin/sleep 0.1; i=$((i + 1)); done
`;

function looks(seen) {
  return readFileSync(seen, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const [pid, code, command] = line.split("\t");
      return { pid, code, command };
    });
}

// The state and the full command line (-ww: Linux's ps cuts it to COLUMNS) of the process `pid` as ps shows them, or
// null when no process has the pid. A process that ended and whose parent has not read its end yet (a zombie) has a
// state that starts with Z, and ps shows its command line as `<defunct>` on macOS and as `[node] <defunct>` on Linux.
function processRow(pid) {
  let row;
  try {
    row = execFileSync("ps", ["-ww", "-o", "stat=", "-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (error) {
    if (error.status === 1) return null;
    throw error;
  }
  const [, state, command] = /^(\S+)\s*(.*)$/.exec(row);
  return { state, command };
}

// The command line of a process while it runs, else null: no process has the pid, or it ended and waits for its parent
// to read its end (a zombie). This test process reads the end of its own children only when its event loop runs, so a
// child of the test that a stop ended stays a zombie until the test's next await. On Linux, a process that is ending
// can show a state that is not Z yet (R, for example) with only its name in brackets as its command line (`[node]`):
// this waits for it, up to 5 seconds and with no await, until its state is Z or no process has the pid.
function commandOf(pid) {
  const until = Date.now() + 5000;
  let row = processRow(pid);
  while (row !== null && !row.state.startsWith("Z") && /^\[[^\]]*\]$/.test(row.command) && Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    row = processRow(pid);
  }
  return row === null || row.state.startsWith("Z") ? null : row.command;
}

// Waits, with no await (at an await, this test process reads the end of its children), until the process `pid` of a
// child of this test has ended and waits for the test to read its end.
function untilZombie(pid) {
  const until = Date.now() + 10000;
  while (!processRow(pid)?.state.startsWith("Z")) {
    if (Date.now() > until) assert.fail(`process ${pid} did not end in 10 seconds`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

// Ends each page of these process ids that still runs, so that a failed assertion leaves no page on this computer.
function endPages(pids) {
  for (const pid of pids) {
    if (commandOf(pid)?.includes("code-agent-service.mjs page")) process.kill(Number(pid), "SIGKILL");
  }
}

function endPagesOf(dir, seen) {
  const pids = existsSync(seen) ? looks(seen).map((look) => look.pid) : [];
  if (existsSync(join(dir, "page.pid"))) pids.push(readFileSync(join(dir, "page.pid"), "utf8").trim());
  endPages(pids);
}

// A process whose command line is the page command of `machineName`, as ps shows it: node, waiting, with the words of
// the page command as its arguments. It serves nothing: only its command line counts.
function processWithCommand(t, machineName) {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)", "/srv/plugin/scripts/code-agent-service.mjs", "page", "--machine", machineName, "--port", "47615"],
    { stdio: "ignore" },
  );
  t.after(() => child.kill("SIGKILL"));
  return child;
}

// Waits until the page at `port` answers 200.
async function answered(port) {
  const until = Date.now() + 10000;
  for (;;) {
    const code = await new Promise((done) => {
      const sent = httpRequest({ host: "127.0.0.1", port, path: "/" }, (response) => {
        response.resume();
        done(response.statusCode);
      });
      sent.on("error", () => done(null));
      sent.end();
    });
    if (code === 200) return;
    if (Date.now() > until) assert.fail(`nothing answered 200 at port ${port}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

test("setup turns the page on at port 47615 and says its address, who can open it and how to turn it off; start keeps or changes the choice; status shows it", () => {
  const m = machine();
  const atSetup = printedBy((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, print));
  assert.ok(atSetup.includes(pageOn(47615)), atSetup.join("\n"));
  assert.equal(DEFAULT_PAGE_PORT, 47615);
  const dir = serviceDir(m.env, "mac-mini-1");
  const run = () => readFileSync(join(dir, "run.sh"), "utf8");
  const saved = () => {
    const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    return [config.page, config.pagePort];
  };
  assert.deepEqual(saved(), [true, 47615]);
  // Before the loop it stops a page that an earlier start script started, then starts its own; it checks the page
  // before each start of the dispatcher; and after the loop it stops the page.
  assert.ok(run().includes(pageStartLine(dir, 47615)), run());
  assert.ok(run().includes(homeExport(dir)), run());
  // The page's process id goes in place of page.pid by a rename: check-page and stop never read an emptied file.
  assert.ok(run().includes(`${pageStartLine(dir, 47615)}  echo $! > "$dir/page.pid.start"\n  mv -f "$dir/page.pid.start" "$dir/page.pid"\n`), run());
  assert.ok(run().includes(`${STOP_PAGE}[ -e "$dir/stopped" ] || start_page\n`), run());
  assert.ok(run().indexOf("|| start_page\n") < run().indexOf('while [ ! -e "$dir/stopped" ]; do\n'), run());
  assert.ok(run().includes(CHECK_PAGE), run());
  assert.ok(run().indexOf(CHECK_PAGE) < run().indexOf(" dispatch --dir "), run());
  assert.ok(run().endsWith(`done\n${STOP_PAGE}`), run());
  execFileSync("bash", ["-n", join(dir, "run.sh")]);
  const pageLine = () => printedBy((print) => status("mac-mini-1", m.env, print)).find((line) => line.startsWith("The page"));
  // Nothing was launched: the code agent does not run.
  assert.equal(pageLine(), ONLY_WHILE_ON(47615));

  // start --page off: kept in config.json and said. The start script runs the helper with no page (--port off), checks
  // it before each start of the dispatcher as it checks the page, and first stops a page that an earlier start script
  // started.
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print, { page: false })), [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE, PAGE_OFF]);
  assert.deepEqual(saved(), [false, 47615]);
  assert.ok(run().includes(pageStartLine(dir, "off")) && !run().includes("--port 47615"), run());
  assert.ok(run().includes('echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the helper starts, with the page off" >> "$dir/service.log"\n'), run());
  assert.ok(run().includes(CHECK_PAGE) && run().indexOf(CHECK_PAGE) < run().indexOf(" dispatch --dir "), run());
  assert.ok(run().includes(homeExport(dir)), run());
  assert.ok(run().includes(`${STOP_PAGE}[ -e "$dir/stopped" ] || start_page\n`) && run().endsWith(`done\n${STOP_PAGE}`), run());
  execFileSync("bash", ["-n", join(dir, "run.sh")]);
  assert.equal(pageLine(), "The page: off. To turn it on, run stop, then start --machine mac-mini-1 --page on.");
  // start without the options keeps the choice, and says nothing of it.
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print)), [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE]);
  assert.deepEqual(saved(), [false, 47615]);
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print, { page: true, pagePort: 48001 })), [NOT_STARTED, CHROME_NOTE, SESSIONS_LINE, pageOn(48001)]);
  assert.deepEqual(saved(), [true, 48001]);
  assert.ok(run().includes(pageStartLine(dir, 48001)), run());
  start("mac-mini-1", m.env, () => {});
  assert.deepEqual(saved(), [true, 48001]);

  // A config.json of plugin 0.6.3 has no page keys: write-start-script, which 0.6.3's self-update runs from this
  // release's folder, writes a start script with the page on at 47615.
  const { page: _page, pagePort: _pagePort, ...config063 } = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  writeFileSync(join(dir, "config.json"), JSON.stringify(config063));
  writeStartScript({ dir }, m.env);
  assert.ok(run().includes(pageStartLine(dir, 47615)) && run().includes(CHECK_PAGE), run());

  // setup with --page off.
  const other = machine();
  const off = printedBy((print) => setup({ folder: other.folder, machine: "mac-mini-1", promptFile: other.prompt, page: false }, other.env, print));
  assert.ok(off.includes(PAGE_OFF), off.join("\n"));
  assert.ok(!off.includes(pageOn(47615)), off.join("\n"));

  // The command line takes on or off, and a port from 1 to 65535.
  assert.deepEqual(parseArgs(["start", "--machine", "m", "--page", "off", "--page-port", "48001"]).options, { machine: "m", page: false, pagePort: 48001 });
  assert.throws(() => parseArgs(["start", "--page", "no"]), /^Error: --page must be on or off\.$/);
  assert.throws(() => parseArgs(["setup", "--page-port", "0"]), /^Error: --page-port must be a whole number from 1 to 65535\.$/);
});

test("the start script runs the page of its release next to the dispatcher, starts it again when it ended, and stops it when its loop ends", { timeout: 60000 }, async (t) => {
  const m = machine();
  const port = await freePort();
  const dir = serviceDir(m.env, "mac-mini-1");
  const calls = join(m.base, "calls");
  const seen = join(m.base, "seen");
  t.after(() => endPagesOf(dir, seen));
  // The first dispatcher looks at the page and kills it, as a crash would; the second one looks at it again, once it
  // answers.
  writeFileSync(join(m.base, "dispatch-1.sh"), `${lookAtPage(dir, port, seen)}kill -9 "$pid"\n`);
  writeFileSync(join(m.base, "dispatch-2.sh"), `${waitForPage(port)}${lookAtPage(dir, port, seen)}`);
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, pagePort: port }, scriptEnv(m, calls, dispatchersInTurn(m.base, dir, 2)), () => {});
  writeFileSync(calls, "");
  execFileSync("/bin/bash", [join(dir, "run.sh")], { env: RUN_ENV, stdio: "pipe", timeout: 60000 });

  const [first, second] = looks(seen);
  assert.deepEqual([first.code, first.command], ["200", pageCommand(dir, port)]);
  assert.deepEqual([second.code, second.command], ["200", pageCommand(dir, port)]);
  assert.notEqual(second.pid, first.pid);
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), ["sleep 300"]);
  const started = `the page starts at ${pageAddress(port)}`;
  const logged = logLines(dir);
  assert.deepEqual(logged.slice(0, 2), [started, dispatcherEnded(0)]);
  // The page's own lines are the last lines of its page.log: it was killed, and wrote no error.
  const ended = `${notRunning(port)} The last lines of page.log: The page of the context agent "mac-mini-1": ${pageAddress(port)} | Other computers cannot open it`;
  assert.ok(logged[2].startsWith(ended), logged[2]);
  assert.deepEqual(logged.slice(3), [started, `the page (process ${second.pid}) stopped.`]);
  // After the loop, no page runs.
  assert.equal(existsSync(join(dir, "page.pid")), false);
  assert.deepEqual([commandOf(first.pid), commandOf(second.pid)], [null, null]);
});

test("with the page off, the start script runs the helper alone, checks it before each start of the dispatcher, and stops it at the end; the dispatcher's environment finds the services, and the helper reports them with the machine's key", { timeout: 60000 }, async (t) => {
  const m = machine();
  const dir = serviceDir(m.env, "mac-mini-1");
  const calls = join(m.base, "calls");
  const seen = join(m.base, "seen");
  t.after(() => endPagesOf(dir, join(m.base, "no-looks")));
  // A fake Doable MCP, in the .mcp.json of a development folder (config.json's pluginDir): it keeps each report, and
  // writes the file `reported` at the first one.
  const reports = [];
  const reported = join(m.base, "reported");
  const doable = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => {
      reports.push({ path: request.url, headers: request.headers, body: JSON.parse(text) });
      writeFileSync(reported, "");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ told: [], check_now: [] }));
    });
  });
  await new Promise((done) => doable.listen(0, "127.0.0.1", done));
  t.after(() => doable.close());
  const pluginDir = join(m.base, "dev-plugin");
  mkdirSync(pluginDir);
  writeFileSync(
    join(pluginDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { doable: { type: "http", url: `http://127.0.0.1:${doable.address().port}/mcp`, headers: { "X-Doable-Plugin-Version": RELEASE } } } }),
  );
  // The dispatcher (whose environment the sessions get) writes the folder of all machines that it got, the services that
  // `service list` finds with no --machine, and, once Doable has a report, the helper's command line.
  writeFileSync(
    join(m.base, "dispatch-1.sh"),
    `printf 'home=%s\\n' "$DOABLE_CODE_AGENT_HOME" >> ${q(seen)}
${q(NODE)} ${q(script)} service list >> ${q(seen)} 2>&1
i=0
while [ ! -f ${q(reported)} ] && [ $i -lt 100 ]; do /bin/sleep 0.1; i=$((i + 1)); done
/bin/ps -ww -o command= -p "$(/bin/cat ${q(join(dir, "page.pid"))})" >> ${q(seen)}
`,
  );
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, scriptEnv(m, calls, dispatchersInTurn(m.base, dir, 1)), () => {});
  await service("save", { machine: "mac-mini-1", id: "vpn", label: "Office VPN", kind: "script", command: "exit 0" }, m.env, () => {});
  writeFileSync(join(dir, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "config.json"), "utf8")), pluginDir }));
  writeFileSync(calls, "");
  // In the background, so that this process's fake Doable MCP answers while the start script runs. Its helper reports.
  const startedAt = Date.now();
  const run = spawn("/bin/bash", [join(dir, "run.sh")], { env: { PATH: "/usr/bin:/bin" }, stdio: "ignore" });
  const code = await new Promise((done) => run.on("exit", done));
  assert.equal(code, 0);
  // check-page took the helper's line in page.log at once: it waits up to 10 seconds for a helper that wrote none.
  assert.ok(Date.now() - startedAt < 8000, `the start script ran for ${Date.now() - startedAt} ms`);

  const [home, listed, command] = readFileSync(seen, "utf8").trim().split("\n");
  assert.equal(home, `home=${dirname(dir)}`);
  assert.match(listed, /^vpn: Office VPN \(script check\); /);
  assert.equal(command, `${NODE} ${script} page --machine mac-mini-1 --port off --pid-file ${join(dir, "page.pid")}`);
  assert.equal(readFileSync(join(dir, "page.log"), "utf8"), 'The helper of the context agent "mac-mini-1" runs, with the page off.\n');
  const logged = helperLogLines(dir);
  assert.equal(logged[0], "the helper starts, with the page off");
  assert.match(logged.at(-1), /^the helper \(process \d+\) stopped\.$/);
  assert.equal(logged.length, 2, logged.join("\n"));
  assert.equal(existsSync(join(dir, "page.pid")), false);
  // The report: to the development folder's Doable MCP, with the key of the machine's env file and its name.
  assert.ok(reports.length >= 1);
  assert.equal(reports[0].path, "/context-agent/services");
  assert.equal(reports[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual([reports[0].headers["x-doable-machine"], reports[0].headers["x-doable-plugin-version"]], ["mac-mini-1", RELEASE]);
  assert.deepEqual(reports[0].body.services.map((one) => [one.id, one.kind]), [["vpn", "script"]]);
});

test("status says whether the helper runs and lists the services with their states, and names a start script that runs no helper", async () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const lines = () => printedBy((print) => status("mac-mini-1", m.env, print));
  const helperLine = (words) => `The helper (it checks the services of this machine and reports them to Doable): ${words}`;
  assert.ok(lines().includes(helperLine("it runs only while the context agent runs.")), lines().join("\n"));
  assert.ok(lines().includes("Services: none is recorded."), lines().join("\n"));
  await service("save", { machine: "mac-mini-1", id: "vpn", label: "Office VPN", kind: "script", command: "exit 0" }, m.env, () => {});
  await service("save", { machine: "mac-mini-1", id: "crm", label: "CRM", kind: "none" }, m.env, () => {});
  // The seat lines after them have a test of their own.
  assert.deepEqual(lines().slice(lines().indexOf("Services:")).filter((line) => !line.startsWith("Seat ")), [
    "Services:",
    "  vpn: Office VPN (script check); not checked yet, no check yet",
    "  crm: CRM (not on this machine); not here",
    effortStatus("xhigh"),
    SESSIONS_LINE,
    `The dispatcher: it has not started yet (no ${join(dir, "dispatcher.json")}).`,
  ]);
  // After the helper's round, its states.
  const helper = new ServiceHelper({ dir, machine: "mac-mini-1", env: m.env, mask: (text) => maskSecrets(text) });
  await helper.round();
  const [vpn] = lines().filter((line) => line.startsWith("  vpn:"));
  assert.match(vpn, /^ {2}vpn: Office VPN \(script check\); OK since \S+Z, last check \S+Z$/);
  // A services.json that a person broke: status says why in place of the services, and goes on to its next lines.
  const file = join(dir, "services.json");
  const good = readFileSync(file, "utf8");
  writeFileSync(file, good.replace('"none"', '"web"'));
  const broken = lines();
  const why = `Services: ${file} holds a service that is not valid: The kind must be script, agent or none. Only the service command writes it: save that service again with it.`;
  assert.ok(broken.includes(why), broken.join("\n"));
  assert.equal(broken[broken.indexOf(why) + 1], effortStatus("xhigh"));
  writeFileSync(file, good);
  // A start script of 0.6.5 or older runs no helper.
  writeFileSync(join(dir, "run.sh"), readFileSync(join(dir, "run.sh"), "utf8").replace(/^export DOABLE_CODE_AGENT_HOME=.*\n/m, ""));
  assert.ok(
    lines().includes(helperLine("the start script of this machine is from an older release, which runs no helper. Run stop, then start --machine mac-mini-1 (a self-update starts it too).")),
    lines().join("\n"),
  );
});

test("a page whose port is in use never keeps the dispatcher from its start: service.log says why before each start", { timeout: 60000 }, async (t) => {
  const m = machine();
  const taken = createServer();
  await new Promise((done) => taken.listen(0, "127.0.0.1", done));
  t.after(() => taken.close());
  const port = taken.address().port;
  const dir = serviceDir(m.env, "mac-mini-1");
  const calls = join(m.base, "calls");
  t.after(() => endPagesOf(dir, join(m.base, "seen")));
  // The last dispatcher waits until the page that the start script started again before it has ended, so that the
  // loop's end finds no page to stop.
  writeFileSync(join(m.base, "dispatch-2.sh"), waitForPageEnd(dir));
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, pagePort: port }, scriptEnv(m, calls, dispatchersInTurn(m.base, dir, 2)), () => {});
  writeFileSync(calls, "");
  execFileSync("/bin/bash", [join(dir, "run.sh")], { env: RUN_ENV, stdio: "pipe", timeout: 60000 });

  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), ["sleep 300"]);
  const started = `the page starts at ${pageAddress(port)}`;
  // The page's words name the service's option (--page-port of start), not the page command's --port.
  const inUse = `${notRunning(port)} The last lines of page.log: ${portInUse(port)}`;
  // The page that could not start is said before the first dispatcher too: check-page waits for a page that has just
  // started to listen or to end.
  assert.deepEqual(logLines(dir), [started, inUse, started, dispatcherEnded(0), inUse, started]);
  assert.equal(existsSync(join(dir, "page.pid")), false);
});

test("a new start script, as after a self-update's exec, stops the page that an earlier one started from another release's folder, and starts its own", { timeout: 60000 }, async (t) => {
  const m = machine();
  const port = await freePort();
  const dir = serviceDir(m.env, "mac-mini-1");
  const calls = join(m.base, "calls");
  const seen = join(m.base, "seen");
  t.after(() => endPagesOf(dir, seen));
  writeFileSync(join(m.base, "dispatch-1.sh"), lookAtPage(dir, port, seen));
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, pagePort: port }, scriptEnv(m, calls, dispatchersInTurn(m.base, dir, 1)), () => {});
  // The page that the start script of an older release started: from that release's folder, on the same port, with its
  // process id in page.pid.
  const older = join(m.base, "plugins", "cache", "doable", "doable-code-context", "0.6.3");
  cpSync(pluginRoot, older, { recursive: true });
  const earlier = spawn(process.execPath, [join(older, "scripts", "code-agent-service.mjs"), "page", "--machine", "mac-mini-1", "--port", String(port)], {
    env: m.env,
    stdio: "ignore",
  });
  t.after(() => earlier.kill("SIGKILL"));
  writeFileSync(join(dir, "page.pid"), `${earlier.pid}\n`);
  await answered(port);
  assert.ok(commandOf(earlier.pid).includes(join(older, "scripts", "code-agent-service.mjs")));
  execFileSync("/bin/bash", [join(dir, "run.sh")], { env: RUN_ENV, stdio: "pipe", timeout: 60000 });

  const [look] = looks(seen);
  assert.equal(commandOf(earlier.pid), null);
  assert.deepEqual([look.code, look.command], ["200", pageCommand(dir, port)]);
  assert.notEqual(look.pid, String(earlier.pid));
  assert.deepEqual(logLines(dir), [`the page (process ${earlier.pid}) stopped.`, `the page starts at ${pageAddress(port)}`, `the page (process ${look.pid}) stopped.`]);
});

test("stop and remove stop the page of page.pid only when its process runs this machine's page command, and status says whether it runs", (t) => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const pageLine = () => printedBy((print) => status("mac-mini-1", m.env, print)).find((line) => line.startsWith("The page"));
  const notNow = ONLY_WHILE_ON(47615);
  // The page of another machine whose name starts with this one's: the process id of page.pid can be reused.
  const other = processWithCommand(t, "mac-mini-10");
  writeFileSync(join(dir, "page.pid"), `${other.pid}\n`);
  assert.equal(pageLine(), notNow);
  stop("mac-mini-1", m.env, () => {});
  assert.match(commandOf(other.pid), / page --machine mac-mini-10 --port 47615$/);
  assert.equal(existsSync(join(dir, "page.pid")), false);

  // This machine's page: status says that it runs, and stop ends it.
  const own = processWithCommand(t, "mac-mini-1");
  writeFileSync(join(dir, "page.pid"), `${own.pid}\n`);
  assert.equal(pageLine(), `The page: on, at ${pageAddress(47615)}; it runs now.`);
  stop("mac-mini-1", m.env, () => {});
  assert.equal(commandOf(own.pid), null);
  assert.equal(pageLine(), notNow);

  // remove ends it too.
  start("mac-mini-1", m.env, () => {});
  const again = processWithCommand(t, "mac-mini-1");
  writeFileSync(join(dir, "page.pid"), `${again.pid}\n`);
  remove("mac-mini-1", m.env, () => {});
  assert.equal(commandOf(again.pid), null);
  assert.equal(existsSync(dir), false);
  assert.notEqual(commandOf(other.pid), null);
});

test("check-page says in one masked line that the page does not run, with the end of page.log, and says nothing while it runs", (t) => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const check = () => {
    const printed = [];
    const code = checkPage({ dir }, (line) => printed.push(line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /, "")), maskSecrets);
    return { code, printed };
  };
  // page.pid names a process that is not a page (this test's), and page.log ends with an error that holds a URL's
  // password and a Doable key.
  writeFileSync(join(dir, "page.pid"), `${process.pid}\n`);
  writeFileSync(
    join(dir, "page.log"),
    `The page of the context agent "mac-mini-1": ${pageAddress(47615)}\nError: could not read https://qa-bot:hunter2-secret@git.example.com/x.git\n    at read (${KEY})\n`,
  );
  assert.deepEqual(check(), {
    code: PAGE_NOT_RUNNING,
    printed: [
      `${notRunning(47615)} The last lines of page.log: The page of the context agent "mac-mini-1": ${pageAddress(47615)} | Error: could not read https://qa-bot:****@git.example.com/x.git | at read (sk-doable-****)`,
    ],
  });
  rmSync(join(dir, "page.log"));
  assert.deepEqual(check(), { code: PAGE_NOT_RUNNING, printed: [`${notRunning(47615)} Its page.log is empty.`] });

  // Contrast: a process that runs this machine's page command, whose page.log has the page's address line.
  const own = processWithCommand(t, "mac-mini-1");
  writeFileSync(join(dir, "page.pid"), `${own.pid}\n`);
  writeFileSync(join(dir, "page.log"), `The page of the context agent "mac-mini-1": ${pageAddress(47615)}\n`);
  assert.deepEqual(check(), { code: 0, printed: [] });
  // The address line of a page of a release before 0.10.0, and the line of its helper with the page off, say "code
  // agent": check-page reads them too, and does not wait for a line of this release (up to 10 seconds).
  for (const line of [
    `The page of the code agent "mac-mini-1": ${pageAddress(47615)}`,
    'The helper of the code agent "mac-mini-1" runs, with the page off.',
  ]) {
    writeFileSync(join(dir, "page.log"), `${line}\n`);
    const began = Date.now();
    assert.deepEqual(check(), { code: 0, printed: [] });
    assert.ok(Date.now() - began < 5000, `check-page waited for another line than: ${line}`);
  }
});

// What setup and start say of a page that does not run after the launch.
const pageNotRunning = (port, why) =>
  `The page at ${pageAddress(port)} does not run now. ${why} The context agent serves all the same, and its start script starts the page again before each session (README, "The context agent's page"). Other computers cannot open it, but any account or program on this computer can, not only you. To turn it off, run stop, then start --machine mac-mini-1 --page off.`;

// The processes that run the page command of mac-mini-1 at `port`: node, or a program that runs node.
function pageProcesses(port) {
  return execFileSync("ps", ["-A", "-ww", "-o", "pid=", "-o", "command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s(.*)$/.exec(line))
    .filter((row) => row !== null && row[2].includes(`code-agent-service.mjs page --machine mac-mini-1 --port ${port} `))
    .map((row) => ({ pid: row[1], command: row[2] }));
}

// The child of `pid` once its command line holds `text` (a child of bash runs bash's command line until its exec).
async function childOf(pid, text) {
  const until = Date.now() + 10000;
  for (;;) {
    const row = execFileSync("ps", ["-A", "-ww", "-o", "pid=", "-o", "ppid=", "-o", "command="], { encoding: "utf8" })
      .split("\n")
      .map((line) => /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line))
      .find((one) => one !== null && one[2] === String(pid) && one[3].includes(text));
    if (row !== undefined) return Number(row[1]);
    if (Date.now() > until) assert.fail(`process ${pid} has no child that runs ${text}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

// A version manager's shim at `path`: a program named node that runs node as its child (no exec), and passes no signal
// on to it.
function writeShim(path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/bash\n${q(NODE)} "$@"\n`, { mode: 0o700 });
}

test("setup and start refuse the page command's --port and name --page-port, and each command refuses an option of another command", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, pagePort: 48001 }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const files = () => ["config.json", "run.sh"].map((name) => readFileSync(join(dir, name), "utf8"));
  const before = files();
  const refused = (args) => {
    try {
      execFileSync(process.execPath, [script, ...args], { stdio: "pipe", env: m.env });
    } catch (error) {
      return { status: error.status, stderr: error.stderr.toString() };
    }
    assert.fail(`${args.join(" ")} did not fail`);
  };
  // The words of a page whose port is in use named --port: start took it with no error and kept the page's port.
  assert.deepEqual(refused(["start", "--machine", "mac-mini-1", "--port", "47700"]), {
    status: 1,
    stderr: "start does not take --port: it takes --machine, --auto-update, --page, --page-port, --sessions. The page's port is --page-port <number>.\n",
  });
  assert.deepEqual(refused(["setup", "--folder", m.folder, "--machine", "mac-mini-1", "--prompt-file", m.prompt, "--port", "47700"]), {
    status: 1,
    stderr: "setup does not take --port: it takes --folder, --machine, --prompt-file, --auto-update, --page, --page-port, --sessions. The page's port is --page-port <number>.\n",
  });
  assert.deepEqual(files(), before);
  assert.throws(() => parseArgs(["page", "--machine", "m", "--page-port", "47700"]), /^Error: page does not take --page-port: it takes --machine, --port, --pid-file\.$/);
  assert.throws(() => parseArgs(["status", "--machine", "m", "--page", "off"]), /^Error: status does not take --page: it takes --machine\.$/);
  assert.throws(() => parseArgs(["browser", "--machine", "m"]), /^Error: browser does not take --machine: it takes no option\.$/);
  // Contrast: each command takes its own options.
  assert.deepEqual(parseArgs(["start", "--machine", "m", "--page-port", "47700"]).options, { machine: "m", pagePort: 47700 });
  assert.deepEqual(parseArgs(["page", "--machine", "m", "--port", "47700", "--pid-file", "/srv/m/page.pid"]).options, {
    machine: "m",
    port: 47700,
    pidFile: "/srv/m/page.pid",
  });
  assert.deepEqual(parseArgs(["stop-page", "--dir", "/srv/m"]).options, { dir: "/srv/m" });
});

test("setup and start look at the page after the launch, and say why it does not run, with the service's option to move it", { timeout: 90000 }, async (t) => {
  const m = await servedMachine(t);
  const taken = createServer();
  await new Promise((done) => taken.listen(0, "127.0.0.1", done));
  const port = taken.address().port;
  t.after(() => {
    if (taken.listening) taken.close();
    endPages(pageProcesses(port).map((row) => row.pid));
  });
  const inUse = pageNotRunning(port, `The last lines of page.log: ${portInUse(port)}`);
  const atSetup = m.launched((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, pagePort: port }, m.launching, print));
  assert.ok(atSetup.includes(inUse), atSetup.join("\n"));
  assert.ok(!atSetup.includes(pageOn(port)), atSetup.join("\n"));
  // start says it with no option too.
  stop("mac-mini-1", m.launching, () => {});
  assert.deepEqual(m.launched((print) => start("mac-mini-1", m.launching, print)), [STARTED, CHROME_NOTE, CONNECTED, SESSIONS_LINE, inUse]);

  // Contrast: with the port free, start says nothing of the page, and status says that it runs.
  stop("mac-mini-1", m.launching, () => {});
  await new Promise((done) => taken.close(done));
  assert.deepEqual(m.launched((print) => start("mac-mini-1", m.launching, print)), [STARTED, CHROME_NOTE, CONNECTED, SESSIONS_LINE]);
  const pageLine = printedBy((print) => status("mac-mini-1", m.launching, print)).find((line) => line.startsWith("The page"));
  assert.equal(pageLine, `The page: on, at ${pageAddress(port)}; it runs now.`);
  stop("mac-mini-1", m.launching, () => {});
});

test("a start script that starts after stop, as launchd runs it at each login, starts no page and keeps page.log", { timeout: 60000 }, async (t) => {
  const m = machine();
  const port = await freePort();
  const dir = serviceDir(m.env, "mac-mini-1");
  t.after(() => endPages(pageProcesses(port).map((row) => row.pid)));
  // With the fake dispatcher of scriptEnv: the start script must start none.
  const calls = join(m.base, "calls");
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, pagePort: port }, scriptEnv(m, calls, `/usr/bin/touch ${q(calls)}.dispatched`), () => {});
  stop("mac-mini-1", m.env, () => {});
  // The reason why the page of the last run ended, which check-page had not read yet.
  writeFileSync(join(dir, "page.log"), "Error: the reason of the last run\n");
  execFileSync("/bin/bash", [join(dir, "run.sh")], { env: RUN_ENV, stdio: "pipe", timeout: 60000 });
  assert.equal(readFileSync(join(dir, "service.log"), "utf8"), "");
  assert.equal(readFileSync(join(dir, "page.log"), "utf8"), "Error: the reason of the last run\n");
  assert.equal(existsSync(join(dir, "page.pid")), false);
  assert.equal(existsSync(`${calls}.dispatched`), false);
});

test("status says why the page does not run: the code agent is stopped or not running, the logs while it is on, or a start script of an older release", (t) => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const lines = () => printedBy((print) => status("mac-mini-1", m.env, print)).filter((line) => /^(Context agent|The page)/.test(line));
  // Nothing was launched, then stop: neither log says why, because the page runs only while the code agent runs.
  assert.deepEqual(lines(), ['Context agent "mac-mini-1": not running.', ONLY_WHILE_ON(47615)]);
  stop("mac-mini-1", m.env, () => {});
  assert.deepEqual(lines(), ['Context agent "mac-mini-1": stopped.', ONLY_WHILE_ON(47615)]);

  // The code agent is on (the pid file names a process of its start script), and its page does not run.
  rmSync(join(dir, "stopped"));
  const running = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", join(dir, "run.sh")], { stdio: "ignore" });
  t.after(() => running.kill("SIGKILL"));
  writeFileSync(join(dir, "pid"), `${running.pid}\n`);
  assert.deepEqual(lines(), [
    'Context agent "mac-mini-1": on.',
    `The page: on, at ${pageAddress(47615)}; it does not run now (service.log and ${join(dir, "page.log")} say why).`,
  ]);

  // A person updated the plugin by hand and did not run stop and start: the start script of the older release runs no
  // page, while its config.json, with no page keys, means on.
  writeFileSync(join(dir, "run.sh"), plugin060RunScript({ dir, folder: m.folder, claude: m.claude }));
  const { page: _page, pagePort: _pagePort, ...older } = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  writeFileSync(join(dir, "config.json"), JSON.stringify(older));
  assert.deepEqual(lines(), [
    'Context agent "mac-mini-1": on.',
    `The page: on, at ${pageAddress(47615)}, but the start script of this machine is from an older release, which runs no page. To start the page, run stop, then start --machine mac-mini-1 (a self-update starts it too).`,
  ]);
});

test("setup again keeps the page's choice of config.json unless an option changes it", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false, pagePort: 48001 }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const saved = () => {
    const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    return [config.page, config.pagePort];
  };
  assert.deepEqual(saved(), [false, 48001]);
  // The README's way to change the folder or the key: stop, then the setup again with the saved prompt, and no option
  // of the page.
  stop("mac-mini-1", m.env, () => {});
  const again = printedBy((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: join(dir, "prompt.md") }, m.env, print));
  assert.deepEqual(saved(), [false, 48001]);
  assert.ok(again.includes(PAGE_OFF), again.join("\n"));
  // The page stays off: the start script runs the helper alone.
  assert.ok(readFileSync(join(dir, "run.sh"), "utf8").includes(pageStartLine(dir, "off")));
  // An option changes the choice, and the port stays.
  const on = printedBy((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: join(dir, "prompt.md"), page: true }, m.env, print));
  assert.deepEqual(saved(), [true, 48001]);
  assert.ok(on.includes(pageOn(48001)), on.join("\n"));
});

test("with a node on the start script's PATH that runs node as its child, page.pid names the page that listens, and the stop at the loop's end ends it", { timeout: 60000 }, async (t) => {
  const m = machine();
  const port = await freePort();
  const dir = serviceDir(m.env, "mac-mini-1");
  const calls = join(m.base, "calls");
  const seen = join(m.base, "seen");
  t.after(() => endPages(pageProcesses(port).map((row) => row.pid)));
  writeFileSync(join(m.base, "dispatch-1.sh"), lookAtPage(dir, port, seen));
  setup(
    { folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, pagePort: port },
    scriptEnv(m, calls, dispatchersInTurn(m.base, dir, 1), { child: true }),
    () => {},
  );
  assert.ok(readFileSync(join(dir, "run.sh"), "utf8").includes(`${q(join(m.base, "fake-bin", "node"))} ${q(script)} page --machine`));
  execFileSync("/bin/bash", [join(dir, "run.sh")], { env: RUN_ENV, stdio: "pipe", timeout: 60000 });

  // The dispatcher saw node itself in page.pid, not the shim: the page wrote its own process id.
  const [look] = looks(seen);
  assert.deepEqual([look.code, look.command], ["200", pageCommand(dir, port)]);
  // After the loop, no process runs the page: neither node nor the shim, which ends after its child.
  const until = Date.now() + 5000;
  while (pageProcesses(port).length > 0 && Date.now() < until) await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual(pageProcesses(port), []);
});

test("stop also ends the page that a program in page.pid runs as its child, when that program passes no signal on", async (t) => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const shim = join(m.base, "shim", "node");
  writeShim(shim);
  // page.pid names the shim when the start script's write of `$!` comes after the page's own write.
  const args = ["-e", "setInterval(() => {}, 1000)", "/srv/plugin/scripts/code-agent-service.mjs", "page", "--machine", "mac-mini-1", "--port", "47615"];
  const wrapper = spawn(shim, args, { stdio: "ignore" });
  const child = await childOf(wrapper.pid, "page --machine mac-mini-1 --port 47615");
  t.after(() => endPages([wrapper.pid, child]));
  writeFileSync(join(dir, "page.pid"), `${wrapper.pid}\n`);
  stop("mac-mini-1", m.env, () => {});
  assert.deepEqual([commandOf(wrapper.pid), commandOf(child)], [null, null]);
});

test("with COLUMNS in the environment, whose width Linux's ps cuts a command line to, status, check-page and stop-page still find the start script and the page that run", async (t) => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const narrow = { ...m.env, COLUMNS: "40" };
  // The code agent is on: the pid file names a process of its start script.
  const startScript = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", join(dir, "run.sh")], { stdio: "ignore" });
  t.after(() => startScript.kill("SIGKILL"));
  writeFileSync(join(dir, "pid"), `${startScript.pid}\n`);
  // page.pid names a program that runs the page as its child (a version manager's shim), and the page listens.
  const shim = join(m.base, "shim", "node");
  writeShim(shim);
  const args = ["-e", "setInterval(() => {}, 1000)", "/srv/plugin/scripts/code-agent-service.mjs", "page", "--machine", "mac-mini-1", "--port", "47615"];
  const wrapper = spawn(shim, args, { stdio: "ignore" });
  const child = await childOf(wrapper.pid, "page --machine mac-mini-1 --port 47615");
  t.after(() => endPages([wrapper.pid, child]));
  writeFileSync(join(dir, "page.pid"), `${wrapper.pid}\n`);
  writeFileSync(join(dir, "page.log"), `The page of the context agent "mac-mini-1": ${pageAddress(47615)}\n`);
  // Contrast: on Linux, ps without -ww cuts each of their command lines to 40 characters, also into a pipe, and so cuts
  // off the words by which the service knows them. macOS's ps prints the full line into a pipe whatever COLUMNS says,
  // so on macOS this test passes with or without -ww, and only its run on Linux proves the fix.
  if (process.platform === "linux") {
    const cut = (pid) => execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", env: narrow }).trimEnd();
    assert.deepEqual(
      [cut(startScript.pid), cut(wrapper.pid), cut(child)].map((line) => [line.length, line.includes("run.sh") || line.includes(" page --machine ")]),
      [[40, false], [40, false], [40, false]],
    );
  }

  const run = (words) => spawnSync(process.execPath, [script, ...words], { encoding: "utf8", env: narrow });
  const said = run(["status", "--machine", "mac-mini-1"]).stdout.split("\n").filter((line) => /^(Context agent|The page)/.test(line));
  assert.deepEqual(said, ['Context agent "mac-mini-1": on.', `The page: on, at ${pageAddress(47615)}; it runs now.`]);
  const checked = run(["check-page", "--dir", dir]);
  assert.deepEqual([checked.status, checked.stdout], [0, ""]);
  // stop-page ends the program of page.pid and its child, the page (pageChildren).
  const stopped = run(["stop-page", "--dir", dir]);
  assert.match(stopped.stdout, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ the page \\(processes ${wrapper.pid} and ${child}\\) stopped\\.\\n$`));
  assert.deepEqual([commandOf(wrapper.pid), commandOf(child)], [null, null]);
});

test("a start script and a page that ended, and whose parent has not read their end yet (a zombie), do not run for status, check-page and stop-page", (t) => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const lines = () => printedBy((print) => status("mac-mini-1", m.env, print)).filter((line) => /^(Context agent|The page)/.test(line));
  // This test process is the parent of both, and it has no await: it does not read their end.
  const startScript = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", join(dir, "run.sh")], { stdio: "ignore" });
  t.after(() => startScript.kill("SIGKILL"));
  writeFileSync(join(dir, "pid"), `${startScript.pid}\n`);
  const page = processWithCommand(t, "mac-mini-1");
  writeFileSync(join(dir, "page.pid"), `${page.pid}\n`);
  writeFileSync(join(dir, "page.log"), `The page of the context agent "mac-mini-1": ${pageAddress(47615)}\n`);
  // Contrast: while they run, the code agent is on and its page runs.
  assert.deepEqual(lines(), ['Context agent "mac-mini-1": on.', `The page: on, at ${pageAddress(47615)}; it runs now.`]);
  assert.equal(checkPage({ dir }, () => {}, maskSecrets), 0);

  startScript.kill("SIGKILL");
  page.kill("SIGKILL");
  untilZombie(startScript.pid);
  untilZombie(page.pid);
  assert.deepEqual(lines(), ['Context agent "mac-mini-1": not running.', ONLY_WHILE_ON(47615)]);
  assert.equal(checkPage({ dir }, () => {}, maskSecrets), PAGE_NOT_RUNNING);
  // stop-page finds no page to stop: it prints no line and does not wait.
  assert.equal(execFileSync(process.execPath, [script, "stop-page", "--dir", dir], { encoding: "utf8", env: m.env }), "");
  assert.equal(existsSync(join(dir, "page.pid")), false);
  // Both stayed zombies through each look.
  assert.deepEqual([processRow(startScript.pid)?.state[0], processRow(page.pid)?.state[0]], ["Z", "Z"]);
});

// The command line of the page that the start script of 0.6.4 starts, word for word but for its node and its folders.
// After a self-update's exec, the start script of each later release must stop such a page: keep this text as it is.
const PAGE_OF_0_6_4 = [
  "/x/plugins/cache/doable/doable-code-context/0.6.4/scripts/code-agent-service.mjs",
  "page",
  "--machine",
  "mac-mini-1",
  "--port",
  "47615",
  "--pid-file",
  "/x/home/mac-mini-1/page.pid",
];

test("the stop-page step of this release ends a page whose command line is the one that 0.6.4's start script gave it", (t) => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const older = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", ...PAGE_OF_0_6_4], { stdio: "ignore" });
  t.after(() => older.kill("SIGKILL"));
  writeFileSync(join(dir, "page.pid"), `${older.pid}\n`);
  const printed = execFileSync(process.execPath, [script, "stop-page", "--dir", dir], { encoding: "utf8", env: m.env });
  assert.match(printed, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ the page \\(process ${older.pid}\\) stopped\\.\\n$`));
  assert.equal(commandOf(older.pid), null);
  assert.equal(existsSync(join(dir, "page.pid")), false);
});

// ---------------------------------------------------------------------------------------------------------------------
// Sessions (README, "Sessions")
// ---------------------------------------------------------------------------------------------------------------------

const sessionsLine = (which) =>
  `Sessions: ${which}, all under the name "mac-mini-1" in Doable: the dispatcher starts one session for each request. Doable's Settings > Context agent can set the number for the organization, and it then wins over --sessions. With no number there, to change it, run stop, then start --machine mac-mini-1 --sessions <1 to 4> (README, "Sessions").`;

test("with no --sessions the dispatcher runs up to 2 sessions at the same time, all under the machine's name; setup and start take 1 to 4, and status shows the last activity of each slot", () => {
  const m = machine();
  const dir = serviceDir(m.env, "mac-mini-1");
  const atSetup = printedBy((print) => setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, print));
  assert.ok(atSetup.includes(SESSIONS_LINE), atSetup.join("\n"));
  assert.equal(SESSIONS_LINE, sessionsLine("2 at the same time"));
  // config.json holds no value: the default of each later release applies.
  assert.equal(Object.hasOwn(configOf(dir), "sessions"), false);
  const run = () => readFileSync(join(dir, "run.sh"), "utf8");
  const three = sessionsLine("3 at the same time");
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print, { sessions: 3 })), [NOT_STARTED, CHROME_NOTE, three]);
  assert.equal(configOf(dir).sessions, 3);
  // The dispatcher reads the count from config.json: the start script holds none.
  assert.doesNotMatch(run(), /^sessions=/m);
  execFileSync("bash", ["-n", join(dir, "run.sh")]);
  // start with no option keeps the choice; status says it, and the last activity of each slot that wrote output.
  start("mac-mini-1", m.env, () => {});
  assert.equal(configOf(dir).sessions, 3);
  mkdirSync(join(dir, "sessions", "2"), { recursive: true });
  writeFileSync(join(dir, "sessions", "2", "session.jsonl"), "{}\n");
  writeFileSync(join(dir, "session.jsonl"), "{}\n");
  const lines = printedBy((print) => status("mac-mini-1", m.env, print));
  assert.ok(lines.includes(three), lines.join("\n"));
  assert.deepEqual(
    lines.filter((line) => line.startsWith("Last activity")).map((line) => line.replace(/: \S+ \(/, ": TIME (")),
    [`Last activity of slot 1: TIME (${join(dir, "session.jsonl")}).`, `Last activity of slot 2: TIME (${join(dir, "sessions", "2", "session.jsonl")}).`],
  );
  // One session at a time: status names no slot in its last activity.
  assert.deepEqual(printedBy((print) => start("mac-mini-1", m.env, print, { sessions: 1 })), [NOT_STARTED, CHROME_NOTE, sessionsLine("1 at a time")]);
  assert.ok(printedBy((print) => status("mac-mini-1", m.env, print)).some((line) => line.startsWith("Last activity: ")));
  // The command line takes a whole number from 1 to 4.
  assert.equal(parseArgs(["start", "--machine", "m", "--sessions", "4"]).options.sessions, 4);
  for (const value of ["0", "5", "x", "2.0", "-1"]) {
    assert.throws(() => parseArgs(["start", "--machine", "m", "--sessions", value]), /^Error: --sessions must be a whole number from 1 to 4\.$/, value);
  }
  // A value in config.json that a person wrote by hand: start refuses it, and writes no start script.
  writeFileSync(join(dir, "config.json"), JSON.stringify({ ...configOf(dir), sessions: 9 }));
  const before = run();
  assert.throws(() => start("mac-mini-1", m.env, () => {}), /config\.json holds the sessions 9, which is not a whole number from 1 to 4/);
  assert.equal(run(), before);
});

test("Doable's number of sessions: start prints the number that the dispatcher's first wait got, and status shows a session that still runs in a slot above the number", async (t) => {
  const m = await servedMachine(t, { wait: { status: 200, body: { ...NO_REQUEST, sessions: 3 } } });
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.env, () => {});
  const atStart = m.launched((print) => start("mac-mini-1", m.launching, print, { sessions: 4 }));
  assert.equal(atStart.at(-1), sessionsLine("3 at the same time"), atStart.join("\n"));
  stop("mac-mini-1", m.launching, () => {});
  // Doable then set 1 while the session in slot 2 works.
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...configOf(m.dir), sessions: 1 }));
  const entry = { request_id: "ca-1", session: 2, state: "running", starts: 1, claimed_at: "2026-12-09T09:58:00.000Z", session_started_at: "2026-12-09T09:58:01.000Z" };
  writeFileSync(join(m.dir, "dispatcher.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(m.dir, "dispatcher.json"), "utf8")), requests: [entry], other_work: null }));
  const lines = printedBy((print) => status("mac-mini-1", m.env, print));
  assert.ok(lines.includes(sessionsLine("1 at a time")), lines.join("\n"));
  assert.deepEqual(
    lines.filter((line) => line.startsWith("Slot ")),
    ["Slot 1: free.", "Slot 2: the session of ca-1 (start 1 of 3, running since 2026-12-09T09:58:01.000Z)."],
  );
});

test("a machine name of 64 characters is set up with the default sessions: all sessions serve under the machine's name", () => {
  const m = machine();
  const long = "m".repeat(64);
  setup({ folder: m.folder, machine: long, promptFile: m.prompt }, m.env, () => {});
  assert.ok(readFileSync(join(serviceDir(m.env, long), "run.sh"), "utf8").includes(" dispatch --dir "));
  // Contrast: one character more is no machine name.
  assert.throws(() => setup({ folder: m.folder, machine: `${long}m`, promptFile: m.prompt }, m.env, () => {}), /^Error: --machine must be 1 to 64 characters/);
});

test("a machine name that ends with .session- and a number, plugin 0.7.0's name of another machine's session, is refused, so that no machine serves the requests of another machine's session", () => {
  const m = machine();
  for (const name of ["build.session-2", "build.session-12"]) {
    assert.throws(
      () => setup({ folder: m.folder, machine: name, promptFile: m.prompt }, m.env, () => {}),
      /^Error: --machine must not end with "\.session-" and a number: plugin 0\.7\.0 named a machine's other sessions so, and Doable counts such a name as a session of another machine \(README, "Sessions"\)\.$/,
      name,
    );
    assert.equal(existsSync(serviceDir(m.env, name)), false, name);
  }
  // Contrast: the names that a person gives a second computer, and .session- with no number.
  for (const name of ["build-2", "build.session", "build.session-x"]) {
    setup({ folder: m.folder, machine: name, promptFile: m.prompt }, m.env, () => {});
    assert.ok(existsSync(join(serviceDir(m.env, name), "run.sh")), name);
  }
});

test("status shows the dispatcher's state, its last wait, what each slot runs and the requests that it holds, from dispatcher.json; and names a start script with no dispatcher", (t) => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const lines = () => printedBy((print) => status("mac-mini-1", m.env, print)).filter((line) => /^(The dispatcher|Its last wait|Slot |Requests that)/.test(line));
  // The process of dispatcher.json ended: it does not run now.
  const ended = Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
  const saved = {
    plugin: RELEASE,
    pid: ended,
    state: "waits_for_person",
    state_since: "2026-12-09T10:00:00.000Z",
    state_detail: "Doable refused the machine's key",
    last_wait: { at: "2026-12-09T10:00:05.000Z", status: 401, code_word: "doable_auth_error" },
    requests: [
      { request_id: "ca-1", session: 1, state: "running", starts: 1, claimed_at: "2026-12-09T09:58:00.000Z", session_started_at: "2026-12-09T09:58:01.000Z" },
      { request_id: "ca-2", session: null, state: "waits_for_slot", starts: 0, claimed_at: "2026-12-09T09:59:00.000Z", session_started_at: null },
    ],
    other_work: { work: "capability_summary", session: 2 },
  };
  writeFileSync(join(dir, "dispatcher.json"), JSON.stringify(saved));
  assert.deepEqual(lines(), [
    `The dispatcher (plugin ${RELEASE}, process ${ended}, does not run now): waits_for_person since 2026-12-09T10:00:00.000Z (Doable refused the machine's key).`,
    "Its last wait for a request: 2026-12-09T10:00:05.000Z, Doable answered 401 (doable_auth_error).",
    "Slot 1: the session of ca-1 (start 1 of 3, running since 2026-12-09T09:58:01.000Z).",
    "Slot 2: the capability summary session.",
    "Requests that it holds with no session: ca-2 (waits_for_slot).",
  ]);
  // A process whose command line is this machine's dispatcher runs now; no answer of Doable MCP, and both slots free.
  const running = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", script, "dispatch", "--dir", dir], { stdio: "ignore" });
  t.after(() => running.kill("SIGKILL"));
  writeFileSync(
    join(dir, "dispatcher.json"),
    JSON.stringify({
      ...saved,
      pid: running.pid,
      state: "waits_for_requests",
      state_detail: null,
      last_wait: { at: "2026-12-09T10:01:00.000Z", status: null, code_word: null },
      requests: [],
      other_work: null,
    }),
  );
  assert.deepEqual(lines(), [
    `The dispatcher (plugin ${RELEASE}, process ${running.pid}, runs now): waits_for_requests since 2026-12-09T10:00:00.000Z.`,
    "Its last wait for a request: 2026-12-09T10:01:00.000Z, Doable MCP gave no answer.",
    "Slot 1: free.",
    "Slot 2: free.",
  ]);
  // A person updated the plugin by hand and did not run stop and start: the start script of plugin 0.7.0 runs no
  // dispatcher.
  writeFileSync(join(dir, "run.sh"), "#!/bin/bash\n# the start script of plugin 0.7.0\n");
  assert.deepEqual(lines(), [
    "The dispatcher: the start script of this machine is from an older release, which runs no dispatcher. Run stop, then start --machine mac-mini-1 (a self-update writes the new start script too).",
  ]);
});

test("one self-update at a time: a step waits while another session's step holds the lock, and takes over the lock of a step that ended", () => {
  const dir = mkdtempSync(join(tmpdir(), "code-agent-lock-"));
  const lock = join(dir, "update.lock");
  const said = [];
  const take = () => takeUpdateLock(dir, (line) => said.push(line), { waitS: 0.3, pauseMs: 100 });
  assert.equal(take(), true);
  assert.equal(readFileSync(join(lock, "pid"), "utf8"), `${process.pid}\n`);
  // Held by a process that runs (this one): the step says once that it waits, then does not update.
  assert.equal(take(), false);
  assert.deepEqual(said, [
    `the step of another session (process ${process.pid}) updates the plugin: this step waits for it.`,
    `the step of another session (process ${process.pid}) still updates the plugin after 0.3 s: this step does not update.`,
  ]);
  // Held by a process that ended (a stop ended its step): taken at once.
  const ended = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  writeFileSync(join(lock, "pid"), `${ended}\n`);
  said.length = 0;
  assert.equal(take(), true);
  assert.deepEqual(said, []);
  // No process id yet: a step waits for a lock of the last minute, and takes over an older one.
  rmSync(join(lock, "pid"));
  assert.equal(take(), false);
  assert.match(said[0], /\(process not known yet\) updates the plugin/);
  const old = new Date(Date.now() - 2 * 60000);
  utimesSync(lock, old, old);
  assert.equal(take(), true);
});

test("update-request --session reads the output of that session's folder, and keeps that session's last new session at another effort there", () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, autoUpdate: false }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  const second = join(dir, "sessions", "2");
  mkdirSync(second, { recursive: true });
  // The first session's output asks for nothing; the second's asks for a new session at max.
  writeFileSync(join(dir, "session.jsonl"), waitedWith("toolu_1", '{"request":null,"capabilities_missing":false}'));
  writeFileSync(join(second, "session.jsonl"), waitedWith("toolu_1", restartAnswer("max")));
  assert.equal(updateRequest({ dir, session: 2, from: 0, ranAt: "xhigh" }, { PATH: m.env.PATH }, () => {}, maskSecrets), NEW_SESSION_AT_EFFORT);
  assert.equal(configOf(dir).effort, "max");
  assert.equal(existsSync(join(second, "effort-restart")), true);
  assert.equal(existsSync(join(dir, "effort-restart")), false);
  // Contrast: the first session's step reads only its own output.
  assert.equal(updateRequest({ dir, from: 0, ranAt: "max" }, { PATH: m.env.PATH }, () => {}, maskSecrets), 0);
  assert.equal(parseArgs(["update-request", "--dir", dir, "--session", "2", "--from", "0", "--ran-at", "high"]).options.session, 2);
  assert.throws(() => parseArgs(["update-request", "--dir", dir, "--session", "10", "--from", "0", "--ran-at", "high"]), /^Error: --session must be a whole number from 1 to 9\.$/);
});

test("the service command of a session after the first finds the machine in DOABLE_CODE_AGENT_MACHINE, not in its own name", async () => {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  await service("save", { machine: "mac-mini-1", id: "vpn", label: "Office VPN", kind: "none" }, m.env, () => {});
  const second = { ...m.env, DOABLE_MACHINE_NAME: "mac-mini-1.session-2", DOABLE_CODE_AGENT_MACHINE: "mac-mini-1" };
  const listed = [];
  await service("list", {}, second, (line) => listed.push(line));
  assert.ok(listed.some((line) => line.includes("vpn")), listed.join("\n"));
  // Contrast: with its own name only, the command refuses it, as a session's name is no machine's.
  await assert.rejects(service("list", {}, { ...m.env, DOABLE_MACHINE_NAME: "mac-mini-1.session-2" }, () => {}), /must not end with "\.session-" and a number/);
});

// ---------------------------------------------------------------------------------------------------------------------
// Seats (README, "Seats")
// ---------------------------------------------------------------------------------------------------------------------

// The answer of `claude -p /usage --output-format json`, as Claude Code 2.1.345 gives it: no turn and no cost.
const USAGE_ANSWER = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 0,
  total_cost_usd: 0,
  result:
    "Current session: 12% used · 29m of 5h · resets Dec 21 at 4pm (America/Los_Angeles)\nCurrent week (all models): 40% used · day 2 of 7 · resets Dec 24 at 8am (America/Los_Angeles)",
});

// A Claude config folder of a seat at `base`/`name`, with its .claude.json: a sign-in of `account` (none when null), a
// chosen Chrome (`chrome`) and the user MCP servers `servers`. With `text`, the file holds that text.
function seatFolder(base, name, { account = `account-${name}`, chrome, servers = [], text } = {}) {
  const folder = join(base, `seat-${name}`);
  mkdirSync(folder, { recursive: true });
  const config = { numStartups: 3, mcpServers: Object.fromEntries(servers.map((server) => [server, { env: { TOKEN: CONFIG_SECRET } }])), chromeExtension: chrome };
  if (account !== null) config.oauthAccount = { accountUuid: account, emailAddress: `${name}@example.com` };
  writeFileSync(join(folder, ".claude.json"), text ?? JSON.stringify(config));
  return folder;
}

// A refusal of the service script (its `fail`), not a bug such as a TypeError.
const seatRefusal = (error) => error.constructor === Error;

// A machine set up for the seat tests: its default login (CLAUDE_CONFIG_DIR) is signed in as `account-default`, with the
// user MCP servers tracker and wiki and a settings.json; its `claude` writes, for each call that is not a plugin's, the
// folder of its login, whether it got a credential variable, and its words: a run of `claude auth status` to
// `signInChecks`, after which it runs the lines `auth` (by default, a sign-in), and any other call to `reads`, after which
// it runs the lines `session` (by default, it gives USAGE_ANSWER). `fake` writes the fake again with other lines, and
// `authHelp` for the help of `claude auth status`.
function seatMachine() {
  const m = machine();
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  const dir = serviceDir(m.env, "mac-mini-1");
  mkdirSync(m.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const servers = { tracker: { env: { TOKEN: CONFIG_SECRET } }, wiki: { url: "https://wiki.example.com/mcp" } };
  writeFileSync(join(m.env.CLAUDE_CONFIG_DIR, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "account-default" }, mcpServers: servers }));
  writeFileSync(join(m.env.CLAUDE_CONFIG_DIR, "settings.json"), "{}\n");
  const calls = join(m.base, "claude-calls");
  const checks = join(m.base, "sign-in-checks");
  const log = (file) => `printf '%s|%s|%s|%s\\n' "$CLAUDE_CONFIG_DIR" "\${ANTHROPIC_API_KEY-none}" "\${CLAUDE_CODE_OAUTH_TOKEN-none}" "$*" >> ${q(file)}\n`;
  const fake = ({ auth = `printf '%s\\n' ${q(AUTH_SIGNED_IN)}`, authHelp, session = `printf '%s' ${q(USAGE_ANSWER)}` } = {}) =>
    fakeClaude(m.claude, { list: `/bin/cat ${q(m.listFile)}`, session: `${log(calls)}${session}`, auth: `${log(checks)}${auth}`, authHelp });
  fake();
  // The person's terminal: credential variables that the read on an added seat must not get.
  const env = { ...m.env, ANTHROPIC_API_KEY: "sk-ant-api-test", CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-test" };
  const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
  return { ...m, dir, env, fake, reads: () => lines(calls), signInChecks: () => lines(checks) };
}

test("add-seat refuses a name that is not a seat's, a folder that is not one, a folder with no Claude sign-in and one whose account is another seat's, and changes nothing then", async () => {
  const m = seatMachine();
  const before = readFileSync(join(m.dir, "config.json"), "utf8");
  const add = (name, configDir) => addSeat({ machine: "mac-mini-1", name, configDir }, m.env, () => {});
  const good = seatFolder(m.base, "good");
  const refusals = [
    ["default", good],
    ["has space", good],
    ["x".repeat(33), good],
    [undefined, good],
    ["b", undefined],
    ["b", "relative/folder"],
    ["b", `${good}/`],
    ["b", join(m.base, "no-such-folder")],
    // No sign-in: no .claude.json, or one with no account.
    ["b", join(m.base, "empty-folder")],
    ["b", seatFolder(m.base, "signed-out", { account: null })],
    // The default login's account: two seats of one account share one limit.
    ["b", seatFolder(m.base, "same-as-default", { account: "account-default" })],
  ];
  mkdirSync(join(m.base, "empty-folder"));
  for (const [name, configDir] of refusals) await assert.rejects(add(name, configDir), seatRefusal, `${name} ${configDir}`);
  // The default login's own folder, as typed or through a link: add-seat would make its files links to themselves. With
  // no CLAUDE_CONFIG_DIR, the default login's account is in ~/.claude.json, out of that folder, so the folder can hold
  // a sign-in of another account: only the check of the folder refuses it. ~ is a folder of the test (HOME).
  const home = join(m.base, "home-folder");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "account-of-the-folder" } }));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "account-default" } }));
  writeFileSync(join(home, ".claude", "settings.json"), "{}\n");
  symlinkSync(join(home, ".claude"), join(m.base, "link-to-default"));
  const noConfigDir = { ...m.env };
  delete noConfigDir.CLAUDE_CONFIG_DIR;
  const homeBefore = process.env.HOME;
  process.env.HOME = home;
  try {
    for (const configDir of [join(home, ".claude"), join(m.base, "link-to-default")]) {
      await assert.rejects(addSeat({ machine: "mac-mini-1", name: "b", configDir }, noConfigDir, () => {}), seatRefusal, configDir);
    }
  } finally {
    process.env.HOME = homeBefore;
  }
  assert.deepEqual(readdirSync(join(home, ".claude")).sort(), [".claude.json", "settings.json"]);
  // A folder with a "/" at its end: Claude Code keeps a sign-in under the path as typed, so the refusal gives the sign-in
  // command with the path without it.
  await assert.rejects(add("b", `${good}//`), (error) => seatRefusal(error) && error.message.includes(`CLAUDE_CONFIG_DIR=${q(good)} claude auth login`));
  // A relative folder: the refusal gives the sign-in command with the absolute path that the folder has from here.
  const absolute = resolve("relative/folder");
  await assert.rejects(add("b", "relative/folder"), (error) => seatRefusal(error) && error.message.includes(`CLAUDE_CONFIG_DIR=${q(absolute)} claude auth login`));
  // A config file that is not valid JSON is refused with no word of its text (it can hold keys of MCP servers).
  const broken = seatFolder(m.base, "broken", { text: `{"mcpServers": {"tracker": {"env": {"TOKEN": "${CONFIG_SECRET}"` });
  await assert.rejects(add("b", broken), (error) => seatRefusal(error) && !error.message.includes(CONFIG_SECRET));
  assert.equal(readFileSync(join(m.dir, "config.json"), "utf8"), before);
  assert.deepEqual(m.reads(), []);
  assert.deepEqual(m.signInChecks(), []);

  // A seat of its own; then its name, its folder and its account are taken.
  await add("b", seatFolder(m.base, "b"));
  const taken = [
    ["b", seatFolder(m.base, "other")],
    ["c", join(m.base, "seat-b")],
    ["c", seatFolder(m.base, "same-as-b", { account: "account-b" })],
  ];
  for (const [name, configDir] of taken) await assert.rejects(add(name, configDir), seatRefusal, `${name} ${configDir}`);
  assert.deepEqual(configOf(m.dir).seats, [{ name: "b", configDir: join(m.base, "seat-b") }]);
  // 8 added seats are the most: a 9th is refused before any read.
  const full = configOf(m.dir);
  full.seats = Array.from({ length: 8 }, (_, i) => ({ name: `s${i}`, configDir: join(m.base, `full-${i}`) }));
  writeFileSync(join(m.dir, "config.json"), JSON.stringify(full));
  const readsBefore = m.reads().length;
  await assert.rejects(add("ninth", seatFolder(m.base, "ninth")), seatRefusal);
  assert.equal(m.reads().length, readsBefore);
  assert.equal(configOf(m.dir).seats.length, 8);
});

// Every file and folder under `folder` (links not followed), each with its kind and its content or target (for a link
// that leads nowhere, its own target): a snapshot to tell whether anything in it changed.
function treeOf(folder) {
  const entries = {};
  const walk = (path, name) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) entries[name] = existsSync(path) ? `link ${realpathSync(path)}` : `link to nothing at ${readlinkSync(path)}`;
    else if (stat.isDirectory()) {
      entries[name] = `folder ${stat.mode}`;
      for (const child of readdirSync(path)) walk(join(path, child), `${name}/${child}`);
    } else entries[name] = `file ${stat.mode} ${readFileSync(path, "utf8")}`;
  };
  walk(folder, ".");
  return entries;
}

test("add-seat checks the seat's sign-in and reads its plan usage on its own login with no credential variable, says what it lacks next to the default login, makes its files match the default login's, and adds it with every other key kept; remove-seat takes it out, and setup keeps the seats", async () => {
  const m = seatMachine();
  const defaultDir = m.env.CLAUDE_CONFIG_DIR;
  // The default login's items besides settings.json: a CLAUDE.md, a skills folder and a projects folder (no rules,
  // agents, commands, output styles or plugins). Its Claude Code trusts the workspace folder.
  writeFileSync(join(defaultDir, "CLAUDE.md"), "Rules of the default login.\n");
  mkdirSync(join(defaultDir, "skills", "review"), { recursive: true });
  writeFileSync(join(defaultDir, "skills", "review", "SKILL.md"), "A skill.\n");
  mkdirSync(join(defaultDir, "projects"));
  // The workspace folder of config.json is a link, so that its real path differs from it on every system.
  const workspace = join(m.base, "workspace-link");
  symlinkSync(m.folder, workspace);
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...configOf(m.dir), folder: workspace }));
  const defaultConfig = JSON.parse(readFileSync(join(defaultDir, ".claude.json"), "utf8"));
  writeFileSync(join(defaultDir, ".claude.json"), JSON.stringify({ ...defaultConfig, projects: { [workspace]: { hasTrustDialogAccepted: true } } }));
  const defaultBefore = treeOf(defaultDir);
  const folder = seatFolder(m.base, "b", { servers: ["tracker"] });
  const before = configOf(m.dir);
  const printed = [];
  await addSeat({ machine: "mac-mini-1", name: "b", configDir: folder }, m.env, (line) => printed.push(line));
  // One /usage read on the seat's folder, without the credentials of the person's terminal; the same for the check of
  // its sign-in, before the read and again before the write.
  assert.equal(m.reads().length, 1);
  const [loginFolder, apiKey, oauthToken, words] = m.reads()[0].split("|");
  assert.deepEqual([loginFolder, apiKey, oauthToken], [folder, "none", "none"]);
  assert.ok(words.startsWith("-p /usage --output-format json"), words);
  assert.deepEqual(
    m.signInChecks().map((line) => line.split("|")),
    [
      [folder, "none", "none", "auth status"],
      [folder, "none", "none", "auth status"],
    ],
  );
  const output = printed.join("\n");
  // Its windows, and what it lacks: a chosen Chrome, the MCP server wiki (not tracker, which it has).
  assert.ok(output.includes("12% used") && output.includes("40% used"), output);
  const serversLine = printed.find((line) => line.includes("wiki"));
  assert.ok(serversLine !== undefined && !serversLine.includes("tracker"), output);
  assert.ok(serversLine.includes(`CLAUDE_CONFIG_DIR=${q(folder)} claude mcp add-json --scope user`), serversLine);
  // Its files now match the default login's: CLAUDE.md is the one import line, only for the seat's user, and
  // settings.json, skills and projects are links to the default login's; nothing for the items that the default login
  // lacks. One line lists what it linked; the default login's folder is as it was.
  assert.equal(readFileSync(join(folder, "CLAUDE.md"), "utf8"), `@${join(defaultDir, "CLAUDE.md")}\n`);
  assert.equal(statSync(join(folder, "CLAUDE.md")).mode & 0o777, 0o600);
  for (const item of ["settings.json", "skills", "projects"]) {
    assert.ok(lstatSync(join(folder, item)).isSymbolicLink(), item);
    assert.equal(realpathSync(join(folder, item)), realpathSync(join(defaultDir, item)), item);
  }
  for (const item of ["rules", "agents", "commands", "output-styles", "plugins"]) assert.equal(existsSync(join(folder, item)), false, item);
  const linkedLine = printed.find((line) => line.includes("skills"));
  assert.ok(linkedLine !== undefined && ["settings.json", "projects"].every((item) => linkedLine.includes(item)), output);
  assert.deepEqual(treeOf(defaultDir), defaultBefore);
  // The trust of the workspace folder: the default login's Claude Code trusts it and the seat's does not, so one line
  // gives the command to run in it (the Chrome line gives another --chrome command, with no folder).
  const trustLine = printed.find((line) => line.includes(workspace));
  assert.ok(trustLine !== undefined && trustLine.includes(`CLAUDE_CONFIG_DIR=${q(folder)} claude --chrome`), output);
  // Nothing of the accounts or of the config files' keys.
  for (const secret of ["account-b", "account-default", "b@example.com", CONFIG_SECRET]) assert.ok(!output.includes(secret), secret);
  assert.deepEqual(configOf(m.dir), { ...before, seats: [{ name: "b", configDir: folder }] });

  // Contrast: a seat with a chosen Chrome, the default login's servers, a trust of the workspace folder under its real
  // path, and items of its own (a settings.json whose first new name is taken, a CLAUDE.md, a skills folder, and a link
  // to another projects folder) is told none of the first three, and its own items move aside, each with one line.
  const full = seatFolder(m.base, "c", { chrome: CHOSEN_CHROME, servers: ["tracker", "wiki"] });
  const fullConfig = JSON.parse(readFileSync(join(full, ".claude.json"), "utf8"));
  writeFileSync(join(full, ".claude.json"), JSON.stringify({ ...fullConfig, projects: { [realpathSync(workspace)]: { hasTrustDialogAccepted: true } } }));
  writeFileSync(join(full, "settings.json"), '{"model": "own"}\n');
  writeFileSync(join(full, "settings.json.before-seat"), "taken\n");
  writeFileSync(join(full, "CLAUDE.md"), "Rules of the seat.\n");
  mkdirSync(join(full, "skills"));
  mkdirSync(join(m.base, "other-projects"));
  symlinkSync(join(m.base, "other-projects"), join(full, "projects"));
  const told = [];
  await addSeat({ machine: "mac-mini-1", name: "c", configDir: full }, m.env, (line) => told.push(line));
  assert.ok(!told.some((line) => line.includes("claude --chrome") || line.includes("wiki")), told.join("\n"));
  assert.equal(readFileSync(join(full, "settings.json.before-seat"), "utf8"), "taken\n");
  assert.equal(readFileSync(join(full, "settings.json.before-seat-2"), "utf8"), '{"model": "own"}\n');
  assert.equal(readFileSync(join(full, "CLAUDE.md.before-seat"), "utf8"), "Rules of the seat.\n");
  assert.ok(statSync(join(full, "skills.before-seat")).isDirectory());
  assert.equal(realpathSync(join(full, "projects.before-seat")), realpathSync(join(m.base, "other-projects")));
  const moved = ["settings.json.before-seat-2", "CLAUDE.md.before-seat", "skills.before-seat", "projects.before-seat"];
  for (const name of moved) assert.equal(told.filter((line) => line.includes(join(full, name))).length, 1, `${name}: ${told.join("\n")}`);
  assert.equal(readFileSync(join(full, "CLAUDE.md"), "utf8"), `@${join(defaultDir, "CLAUDE.md")}\n`);
  for (const item of ["settings.json", "skills", "projects"]) assert.equal(realpathSync(join(full, item)), realpathSync(join(defaultDir, item)), item);
  assert.deepEqual(treeOf(defaultDir), defaultBefore);
  assert.deepEqual(configOf(m.dir).seats.map((seat) => seat.name), ["b", "c"]);

  // A second add-seat of the same seat (remove-seat, then add-seat) changes nothing in its folder, and moves nothing.
  const matched = treeOf(full);
  removeSeat({ machine: "mac-mini-1", name: "c" }, m.env, () => {});
  const again = [];
  await addSeat({ machine: "mac-mini-1", name: "c", configDir: full }, m.env, (line) => again.push(line));
  assert.deepEqual(treeOf(full), matched);
  assert.ok(!again.some((line) => line.includes(".before-seat")), again.join("\n"));
  assert.deepEqual(treeOf(defaultDir), defaultBefore);

  // setup again keeps the seats, as it keeps the sessions.
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt }, m.env, () => {});
  assert.deepEqual(configOf(m.dir).seats.map((seat) => seat.name), ["b", "c"]);

  const remove = (name) => removeSeat({ machine: "mac-mini-1", name }, m.env, () => {});
  assert.throws(() => remove("default"), seatRefusal);
  assert.throws(() => remove("nobody"), seatRefusal);
  remove("b");
  assert.deepEqual(configOf(m.dir).seats, [{ name: "c", configDir: full }]);
  remove("c");
  assert.equal(Object.hasOwn(configOf(m.dir), "seats"), false);
  assert.deepEqual(configOf(m.dir), { ...before, ...configOf(m.dir) });
  // remove-seat leaves the folder as it is.
  assert.deepEqual(treeOf(full), matched);
});

test("add-seat makes nothing when the default login has none of the items, and says nothing of the trust when the default login does not trust the workspace folder either", async () => {
  const m = seatMachine();
  rmSync(join(m.env.CLAUDE_CONFIG_DIR, "settings.json"));
  const folder = seatFolder(m.base, "b", { chrome: CHOSEN_CHROME, servers: ["tracker", "wiki"] });
  const before = treeOf(folder);
  const printed = [];
  await addSeat({ machine: "mac-mini-1", name: "b", configDir: folder }, m.env, (line) => printed.push(line));
  assert.deepEqual(treeOf(folder), before);
  assert.ok(!printed.some((line) => line.includes(m.folder) || line.includes("claude --chrome")), printed.join("\n"));
  assert.deepEqual(configOf(m.dir).seats, [{ name: "b", configDir: folder }]);
});

test("add-seat leaves the seat's items that the default login's are links to or into, and a default login's link that leads nowhere: the default login reads all as before, only the item that it links into differs, and a second add-seat changes nothing", async () => {
  const m = seatMachine();
  const defaultDir = m.env.CLAUDE_CONFIG_DIR;
  const folder = seatFolder(m.base, "b");
  // The default login reads these from the seat's folder: its CLAUDE.md, settings.json and skills are links to the
  // seat's own, and its agents is a link to a folder inside the seat's agents.
  writeFileSync(join(folder, "CLAUDE.md"), "Rules of both.\n");
  symlinkSync(join(folder, "CLAUDE.md"), join(defaultDir, "CLAUDE.md"));
  rmSync(join(defaultDir, "settings.json"));
  writeFileSync(join(folder, "settings.json"), '{"model": "opus"}\n');
  symlinkSync(join(folder, "settings.json"), join(defaultDir, "settings.json"));
  mkdirSync(join(folder, "skills", "review"), { recursive: true });
  symlinkSync(join(folder, "skills"), join(defaultDir, "skills"));
  mkdirSync(join(folder, "agents", "team"), { recursive: true });
  writeFileSync(join(folder, "agents", "team", "reviewer.md"), "An agent.\n");
  symlinkSync(join(folder, "agents", "team"), join(defaultDir, "agents"));
  // The default login's rules is a link whose target is gone, and the seat's a link to it, as an earlier add-seat made.
  symlinkSync(join(m.base, "gone"), join(defaultDir, "rules"));
  symlinkSync(join(defaultDir, "rules"), join(folder, "rules"));
  assert.deepEqual(Object.fromEntries(seatItemStates(defaultDir, folder).map(({ item, state }) => [item, state])), {
    "CLAUDE.md": "shared",
    rules: "absent",
    "settings.json": "shared",
    skills: "shared",
    agents: "inside",
    commands: "absent",
    "output-styles": "absent",
    plugins: "absent",
    projects: "absent",
  });
  const defaultBefore = treeOf(defaultDir);
  const seatBefore = treeOf(folder);
  const reads = () => [readFileSync(join(defaultDir, "CLAUDE.md"), "utf8"), readFileSync(join(defaultDir, "settings.json"), "utf8"), readdirSync(join(defaultDir, "skills")), readdirSync(join(defaultDir, "agents"))];
  const readBefore = reads();
  const printed = [];
  await addSeat({ machine: "mac-mini-1", name: "b", configDir: folder }, m.env, (line) => printed.push(line));
  assert.deepEqual(treeOf(defaultDir), defaultBefore);
  assert.deepEqual(treeOf(folder), seatBefore);
  assert.deepEqual(reads(), readBefore);
  // One line for each item that stays, which names it in the seat's folder.
  for (const item of ["CLAUDE.md", "settings.json", "skills", "agents"]) assert.equal(printed.filter((line) => line.includes(join(folder, item))).length, 1, `${item}: ${printed.join("\n")}`);
  assert.deepEqual(seatDifferKinds("mac-mini-1", m.env), [{ name: "b", differs: ["agents"] }]);

  removeSeat({ machine: "mac-mini-1", name: "b" }, m.env, () => {});
  await addSeat({ machine: "mac-mini-1", name: "b", configDir: folder }, m.env, () => {});
  assert.deepEqual(treeOf(defaultDir), defaultBefore);
  assert.deepEqual(treeOf(folder), seatBefore);
});

test("add-seat refuses a folder inside the default login's folder and one that holds it, and changes nothing then", async () => {
  const m = seatMachine();
  const defaultDir = m.env.CLAUDE_CONFIG_DIR;
  writeFileSync(join(defaultDir, "CLAUDE.md"), "Rules of the default login.\n");
  // A folder inside the default login's, signed in as an account of its own.
  const inside = join(defaultDir, "seat-inside");
  mkdirSync(inside);
  writeFileSync(join(inside, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "account-inside" } }));
  // A default login whose folder is inside the seat's: the seat's items would be next to it.
  const outer = join(m.base, "outer");
  const nested = join(outer, "default-login");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "account-default" } }));
  writeFileSync(join(nested, "settings.json"), "{}\n");
  writeFileSync(join(outer, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "account-outer" } }));
  const before = readFileSync(join(m.dir, "config.json"), "utf8");
  const trees = () => [treeOf(defaultDir), treeOf(outer)];
  const treesBefore = trees();
  await assert.rejects(addSeat({ machine: "mac-mini-1", name: "b", configDir: inside }, m.env, () => {}), seatRefusal);
  await assert.rejects(addSeat({ machine: "mac-mini-1", name: "b", configDir: outer }, { ...m.env, CLAUDE_CONFIG_DIR: nested }, () => {}), seatRefusal);
  assert.deepEqual(trees(), treesBefore);
  assert.equal(readFileSync(join(m.dir, "config.json"), "utf8"), before);
  assert.deepEqual(m.reads(), []);
  // Contrast: a folder next to the default login's is added.
  await addSeat({ machine: "mac-mini-1", name: "b", configDir: seatFolder(m.base, "b") }, m.env, () => {});
  assert.deepEqual(configOf(m.dir).seats, [{ name: "b", configDir: join(m.base, "seat-b") }]);
});

test("on a file system that ignores case, add-seat refuses the default login's own folder in another case, and its files stay; each of its items is the same as the seat's", async (t) => {
  // With no CLAUDE_CONFIG_DIR, the default login's account is in ~/.claude.json, out of its folder, so the folder can
  // hold a sign-in of another account: only the check of the folder refuses it. ~ is a folder of the test (HOME).
  const m = seatMachine();
  const home = join(m.base, "home-folder");
  const defaultDir = join(home, ".claude");
  mkdirSync(join(defaultDir, "skills"), { recursive: true });
  writeFileSync(join(defaultDir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "account-of-the-folder" } }));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "account-default" } }));
  // Its settings.json is a link to a file of its own elsewhere, with a credential: no add-seat may take that link away.
  mkdirSync(join(home, "dotfiles"));
  writeFileSync(join(home, "dotfiles", "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" } }));
  symlinkSync(join(home, "dotfiles", "settings.json"), join(defaultDir, "settings.json"));
  writeFileSync(join(defaultDir, "CLAUDE.md"), "Rules of the default login.\n");
  const otherCase = join(home, ".CLAUDE");
  if (!existsSync(otherCase)) {
    t.skip("this file system tells cases apart");
    return;
  }
  const noConfigDir = { ...m.env };
  delete noConfigDir.CLAUDE_CONFIG_DIR;
  const defaultBefore = treeOf(defaultDir);
  const homeBefore = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.deepEqual(
      seatItemStates(defaultDir, otherCase)
        .filter(({ state }) => state !== "absent")
        .map(({ item, state }) => [item, state]),
      [
        ["CLAUDE.md", "shared"],
        ["settings.json", "shared"],
        ["skills", "shared"],
      ],
    );
    await assert.rejects(addSeat({ machine: "mac-mini-1", name: "b", configDir: otherCase }, noConfigDir, () => {}), seatRefusal);
  } finally {
    process.env.HOME = homeBefore;
  }
  assert.deepEqual(treeOf(defaultDir), defaultBefore);
  assert.deepEqual(m.reads(), []);
  // Another pair of folders: the default login's agents is a link to the seat's own agents, by a path in another case.
  const otherDefault = join(m.base, "default-two");
  const seat = join(m.base, "seat-two");
  mkdirSync(join(seat, "agents"), { recursive: true });
  mkdirSync(otherDefault);
  symlinkSync(join(m.base, "SEAT-TWO", "agents"), join(otherDefault, "agents"));
  assert.deepEqual(seatItemStates(otherDefault, seat).find(({ item }) => item === "agents").state, "shared");
});

test("the Claude credential of the default login's settings.json: each credential variable of its env and its apiKeyHelper, with a value, by name only; none for a file that is not a JSON object", () => {
  const dir = mkdtempSync(join(tmpdir(), "code-agent-settings-"));
  const of = (text) => {
    writeFileSync(join(dir, "settings.json"), text);
    return settingsCredentials(dir);
  };
  assert.deepEqual(of(JSON.stringify({ apiKeyHelper: "/bin/key", env: { OTHER: "o", CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k" } })), [
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "apiKeyHelper",
  ]);
  // Contrast: no value, or only other variables.
  assert.deepEqual(of(JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "", OTHER: "o" }, apiKeyHelper: null, model: "opus" })), []);
  for (const text of ["{not json", "[]", "null", '"x"']) assert.deepEqual(of(text), [], text);
  rmSync(join(dir, "settings.json"));
  assert.deepEqual(settingsCredentials(dir), []);
});

test("add-seat links no default settings.json that gives a Claude credential: the seat keeps its own or none, an earlier link goes, its other items link, and status and Doable show its settings as different; once the credential is out, it links", async () => {
  const m = seatMachine();
  const defaultDir = m.env.CLAUDE_CONFIG_DIR;
  const token = "oauth-token-in-settings";
  writeFileSync(join(defaultDir, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: token, OTHER: "x" }, model: "opus" }));
  mkdirSync(join(defaultDir, "skills"));
  const none = seatFolder(m.base, "none");
  const own = seatFolder(m.base, "own");
  writeFileSync(join(own, "settings.json"), '{"model": "own"}\n');
  const linked = seatFolder(m.base, "linked");
  symlinkSync(join(defaultDir, "settings.json"), join(linked, "settings.json"));
  const defaultBefore = treeOf(defaultDir);
  const printed = [];
  for (const [name, folder] of [
    ["none", none],
    ["own", own],
    ["linked", linked],
  ]) {
    await addSeat({ machine: "mac-mini-1", name, configDir: folder }, m.env, (line) => printed.push(line));
  }
  const entry = (folder) => lstatSync(join(folder, "settings.json"), { throwIfNoEntry: false });
  assert.equal(entry(none), undefined);
  assert.equal(entry(linked), undefined);
  assert.equal(readFileSync(join(own, "settings.json"), "utf8"), '{"model": "own"}\n');
  assert.equal(existsSync(join(own, "settings.json.before-seat")), false);
  for (const folder of [none, own, linked]) assert.equal(realpathSync(join(folder, "skills")), realpathSync(join(defaultDir, "skills")), folder);
  assert.deepEqual(treeOf(defaultDir), defaultBefore);
  // The words name the variable, never its value.
  assert.equal(printed.filter((line) => line.includes("CLAUDE_CODE_OAUTH_TOKEN")).length, 3, printed.join("\n"));
  assert.ok(!printed.some((line) => line.includes(token)), printed.join("\n"));
  assert.deepEqual(seatDifferKinds("mac-mini-1", m.env), [
    { name: "none", differs: ["settings"] },
    { name: "own", differs: ["settings"] },
    { name: "linked", differs: ["settings"] },
  ]);
  const lines = printedBy((print) => status("mac-mini-1", m.env, print));
  for (const name of ["none", "own", "linked"]) {
    const [line] = differLines(lines, name);
    assert.ok(line.includes("CLAUDE_CODE_OAUTH_TOKEN") && line.includes("remove-seat") && !line.includes(token), line);
  }

  // Contrast: once the default login's settings.json gives no credential, add-seat links it.
  writeFileSync(join(defaultDir, "settings.json"), JSON.stringify({ env: { OTHER: "x" }, model: "opus" }));
  removeSeat({ machine: "mac-mini-1", name: "none" }, m.env, () => {});
  await addSeat({ machine: "mac-mini-1", name: "none", configDir: none }, m.env, () => {});
  assert.equal(realpathSync(join(none, "settings.json")), realpathSync(join(defaultDir, "settings.json")));
  assert.deepEqual(seatDifferKinds("mac-mini-1", m.env)[0], { name: "own", differs: ["settings"] });
  assert.deepEqual(seatDifferKinds("mac-mini-1", m.env).at(-1), { name: "none", differs: [] });
});

test("a seat folder that cannot be read (a file in its place, or a folder with no search permission) shows each item of the default login as missing, and stops neither status nor the page's data", (t) => {
  const m = seatMachine();
  const file = join(m.base, "seat-file");
  writeFileSync(file, "not a folder\n");
  const locked = seatFolder(m.base, "locked");
  chmodSync(locked, 0);
  t.after(() => chmodSync(locked, 0o700));
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...configOf(m.dir), seats: [{ name: "file", configDir: file }, { name: "locked", configDir: locked }] }));
  assert.deepEqual(seatDifferKinds("mac-mini-1", m.env), [
    { name: "file", differs: ["settings"] },
    { name: "locked", differs: ["settings"] },
  ]);
  const lines = printedBy((print) => status("mac-mini-1", m.env, print));
  for (const name of ["file", "locked"]) assert.equal(differLines(lines, name).length, 1, lines.join("\n"));
});

test("a file that cannot be read counts as one with nothing in it: a seat's CLAUDE.md as its own, the default settings.json as one with no credential, a .claude.json as one with no trust; status and the page's data go on, and add-seat only moves the CLAUDE.md aside", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root reads a file with no read permission");
    return;
  }
  const m = seatMachine();
  const defaultDir = m.env.CLAUDE_CONFIG_DIR;
  const workspace = { projects: { [m.folder]: { hasTrustDialogAccepted: true } } };
  const defaultConfig = JSON.parse(readFileSync(join(defaultDir, ".claude.json"), "utf8"));
  writeFileSync(join(defaultDir, ".claude.json"), JSON.stringify({ ...defaultConfig, ...workspace }));
  writeFileSync(join(defaultDir, "CLAUDE.md"), "Rules of the default login.\n");
  writeFileSync(join(defaultDir, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" } }));
  // A seat that matches in each file while each can be read: the import line, a link to default's settings.json and a
  // trust of the workspace folder.
  const folder = seatFolder(m.base, "locked", { text: JSON.stringify({ oauthAccount: { accountUuid: "account-locked" }, ...workspace }) });
  writeFileSync(join(folder, "CLAUDE.md"), `${importLine(defaultDir)}\n`);
  symlinkSync(join(defaultDir, "settings.json"), join(folder, "settings.json"));
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...configOf(m.dir), seats: [{ name: "locked", configDir: folder }] }));
  const locked = [join(folder, "CLAUDE.md"), join(defaultDir, "settings.json"), join(folder, ".claude.json")];
  const lock = (mode) => {
    for (const file of locked) chmodSync(file, mode);
  };
  lock(0);
  t.after(() => lock(0o600));
  assert.deepEqual(seatDifferKinds("mac-mini-1", m.env), [{ name: "locked", differs: ["instructions", "folder_trust"] }]);
  assert.equal(differLines(printedBy((print) => status("mac-mini-1", m.env, print)), "locked").length, 1);
  // Contrast: each file read again. CLAUDE.md and the trust match, and default's settings.json gives a credential.
  lock(0o600);
  assert.deepEqual(seatDifferKinds("mac-mini-1", m.env), [{ name: "locked", differs: ["settings"] }]);

  // add-seat moves the CLAUDE.md that it cannot read aside, in the seat's folder, and deletes nothing. Default's
  // settings.json gives no credential now, so the seat's link to it stays.
  removeSeat({ machine: "mac-mini-1", name: "locked" }, m.env, () => {});
  writeFileSync(join(defaultDir, "settings.json"), "{}\n");
  chmodSync(join(folder, "CLAUDE.md"), 0);
  const defaultBefore = treeOf(defaultDir);
  await addSeat({ machine: "mac-mini-1", name: "locked", configDir: folder }, m.env, () => {});
  chmodSync(join(folder, "CLAUDE.md.before-seat"), 0o600);
  assert.equal(readFileSync(join(folder, "CLAUDE.md.before-seat"), "utf8"), `${importLine(defaultDir)}\n`);
  assert.equal(readFileSync(join(folder, "CLAUDE.md"), "utf8"), `${importLine(defaultDir)}\n`);
  assert.deepEqual(treeOf(defaultDir), defaultBefore);
  assert.deepEqual(readdirSync(folder).sort(), [".claude.json", "CLAUDE.md", "CLAUDE.md.before-seat", "settings.json"]);
  assert.equal(realpathSync(join(folder, "settings.json")), realpathSync(join(defaultDir, "settings.json")));
});

test("a seat's item that is a link to the default login's folder, or into it, is the seat's own; one that the default login's item links into is `inside`", () => {
  const base = mkdtempSync(join(tmpdir(), "code-agent-items-"));
  const defaultDir = join(base, "default");
  const seat = join(base, "seat");
  mkdirSync(join(defaultDir, "plugins"), { recursive: true });
  mkdirSync(join(seat, "agents", "team"), { recursive: true });
  // The seat's plugins leads to the default login's folder itself, which holds the default login's plugins.
  symlinkSync(defaultDir, join(seat, "plugins"));
  // The default login's agents leads into the seat's own agents.
  symlinkSync(join(seat, "agents", "team"), join(defaultDir, "agents"));
  const states = Object.fromEntries(seatItemStates(defaultDir, seat).map(({ item, state }) => [item, state]));
  assert.deepEqual([states.plugins, states.agents], ["own", "inside"]);
});

test("a login trusts the workspace folder when its .claude.json trusts the folder or a folder above it, by its path or its real path, but not by the home folder, whose trust Claude Code keeps for one session only", () => {
  const base = mkdtempSync(join(tmpdir(), "code-agent-trust-"));
  // The home folder is a link, so that each path under it has a real path of its own on every system.
  const realHome = join(base, "real-home");
  const home = join(base, "home");
  mkdirSync(join(realHome, "code", "repos"), { recursive: true });
  symlinkSync(realHome, home);
  const folder = join(home, "code", "repos");
  const file = join(base, ".claude.json");
  const trusted = { hasTrustDialogAccepted: true };
  const trusts = (projects) => {
    writeFileSync(file, JSON.stringify({ projects }));
    return folderTrusted(file, folder);
  };
  const homeBefore = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.equal(trusts({ [folder]: trusted }), true);
    // A folder above it, also when the folder's own record is not a trust: Claude Code asks nothing there, and writes
    // no trust of the folder's own.
    assert.equal(trusts({ [join(home, "code")]: trusted, [folder]: { hasTrustDialogAccepted: false } }), true);
    // The real path of a folder above it.
    assert.notEqual(realpathSync(join(home, "code")), join(home, "code"));
    assert.equal(trusts({ [realpathSync(join(home, "code"))]: trusted }), true);
    // Contrast: the home folder, by its path or its real path, a folder inside the workspace folder, a folder next to
    // it, a record that is not true, and none.
    for (const projects of [
      { [home]: trusted },
      { [realpathSync(home)]: trusted },
      { [join(folder, "app")]: trusted },
      { [join(home, "code", "other")]: trusted },
      { [folder]: { hasTrustDialogAccepted: "yes" } },
      {},
    ]) {
      assert.equal(trusts(projects), false, JSON.stringify(projects));
    }
  } finally {
    process.env.HOME = homeBefore;
  }
});

// The words of a printed line, split at spaces and punctuation: to find a line by a name that it holds.
const wordsOf = (line) => line.split(/[\s(),;:.]+/);

// The lines of `status` (`lines`) that say what differs for the seat `name`: they name the seat and a kind in its
// words.
const differLines = (lines, name) => lines.filter((line) => wordsOf(line).includes(name) && Object.values(DIFFER_WORDS).some((words) => line.includes(`${words}: `)));

// A dispatcher.json whose `seats` are `seats` and whose other keys are those of a dispatcher that waits for requests.
function writeDispatcherSeats(dir, seats) {
  writeFileSync(
    join(dir, "dispatcher.json"),
    JSON.stringify({
      format: 1,
      plugin: RELEASE,
      pid: 1,
      started_at: "2026-12-21T10:00:00.000Z",
      state: "waits_for_requests",
      state_since: "2026-12-21T11:00:00.000Z",
      state_detail: null,
      last_wait: null,
      requests: [],
      other_work: null,
      seats,
      takes_plan_limit: true,
    }),
  );
}

test("status gives each added seat that differs one line with its ways: add-seat again while its files differ, the trust command while only its trust differs, and the account or the model only once both match and its last session started after its files last changed", () => {
  const m = seatMachine();
  const defaultDir = m.env.CLAUDE_CONFIG_DIR;
  const trusted = { hasTrustDialogAccepted: true };
  const defaultConfig = JSON.parse(readFileSync(join(defaultDir, ".claude.json"), "utf8"));
  writeFileSync(join(defaultDir, ".claude.json"), JSON.stringify({ ...defaultConfig, projects: { [m.folder]: trusted } }));
  const initAt = Date.parse("2026-12-21T11:00:00.000Z");
  const hour = 3600_000;
  // Each seat: whether it links the default login's settings.json (and when that link was made), and whether its Claude
  // Code trusts the workspace folder.
  const seats = {
    bee: { linkedAt: initAt - hour, trusts: true },
    stale: { linkedAt: initAt + hour, trusts: true },
    cee: { linkedAt: null, trusts: true },
    dee: { linkedAt: initAt - hour, trusts: false },
  };
  const folders = {};
  for (const [name, { linkedAt, trusts }] of Object.entries(seats)) {
    const folder = seatFolder(m.base, name);
    folders[name] = folder;
    const config = JSON.parse(readFileSync(join(folder, ".claude.json"), "utf8"));
    if (trusts) writeFileSync(join(folder, ".claude.json"), JSON.stringify({ ...config, projects: { [m.folder]: trusted } }));
    if (linkedAt !== null) {
      symlinkSync(join(defaultDir, "settings.json"), join(folder, "settings.json"));
      lutimesSync(join(folder, "settings.json"), new Date(linkedAt), new Date(linkedAt));
    }
  }
  writeFileSync(join(m.dir, "config.json"), JSON.stringify({ ...configOf(m.dir), seats: Object.keys(seats).map((name) => ({ name, configDir: folders[name] })) }));
  // The last sessions' init lines: each added seat lacks default's skill and runs another model.
  const digest = (fields) => ({ mcp_servers: [], plugins: [], skills: [], agents: [], output_style: null, model: null, browser: false, ...fields });
  const seat = (name, fields) => ({ name, plan_limit_until: null, plan_limit_type: null, sign_in_until: null, init: { at: new Date(initAt).toISOString(), digest: digest(fields) } });
  writeDispatcherSeats(m.dir, [seat("default", { skills: ["review"], model: "opus" }), ...Object.keys(seats).map((name) => seat(name, { model: "sonnet" }))]);
  const lines = printedBy((print) => status("mac-mini-1", m.env, print));
  const differs = (name) => {
    const found = differLines(lines, name);
    assert.equal(found.length, 1, `${name}: ${lines.join("\n")}`);
    return found[0];
  };
  // bee: its files and its trust match, and its last session started after its link: the account's skills and plugins
  // on claude.ai, and the model in the default login's settings.json.
  assert.ok(differs("bee").includes("claude.ai") && differs("bee").includes("settings.json") && !differs("bee").includes("remove-seat"), differs("bee"));
  // stale: the same, but its link is newer than its last session's start: neither the account nor the model yet.
  assert.ok(!differs("stale").includes("claude.ai") && !differs("stale").includes("settings.json") && !differs("stale").includes("remove-seat"), differs("stale"));
  // cee: add-seat again first; nothing of the account yet.
  assert.ok(differs("cee").includes("remove-seat") && !differs("cee").includes("claude.ai"), differs("cee"));
  // dee: only its trust differs: the trust command in the workspace folder; nothing of the account, no add-seat again.
  assert.ok(differs("dee").includes(`in ${m.folder}, run CLAUDE_CONFIG_DIR=${q(folders.dee)} claude --chrome`), differs("dee"));
  assert.ok(!differs("dee").includes("claude.ai") && !differs("dee").includes("remove-seat"), differs("dee"));
});

test("the ways to make a seat match: one for each cause, in a fixed order, and the account only once the files and the trust match and the last session started after the files changed", () => {
  const files = (items, trust = { default: true, seat: true }) => ({ items, trust });
  const linked = { item: "settings.json", state: "matches" };
  const ways = (kinds, checks, initBeforeFiles = false) => seatMatchWays(kinds, checks, initBeforeFiles);
  // Files and trust match: the account for skills and plugins, then the model, then the MCP servers and the browser.
  assert.deepEqual(ways(["mcp_servers", "plugins", "skills", "model", "browser"], files([linked])), [
    { way: "account", kinds: ["plugins", "skills"] },
    { way: "model" },
    { way: "mcp" },
    { way: "browser" },
  ]);
  // The last session started before the files changed: the next session, in place of the account and the model.
  assert.deepEqual(ways(["skills", "model"], files([linked]), true), [{ way: "next_session", kinds: ["skills", "model"] }]);
  // A default login's item that links into the seat's: that first, then add-seat again; no account.
  assert.deepEqual(ways(["agents", "skills"], files([linked, { item: "agents", state: "inside" }])), [{ way: "inside", items: ["agents"] }, { way: "add_again" }]);
  // A settings.json that the seat cannot link: the credential first, then add-seat again.
  const credential = { item: "settings.json", state: "credential", credentials: ["CLAUDE_CODE_OAUTH_TOKEN"], linked: false };
  assert.deepEqual(ways(["settings"], files([credential])), [{ way: "credential", credentials: ["CLAUDE_CODE_OAUTH_TOKEN"] }, { way: "add_again" }]);
  // Only the trust differs: its command, and no account and no add-seat again.
  assert.deepEqual(ways(["skills", "folder_trust"], files([linked], { default: true, seat: false })), [{ way: "trust" }]);
});

test("add-seat refuses a folder whose .claude.json names an account but where claude auth status finds no sign-in (a sign-in under another spelling of the path), before any read of the plan usage, and changes nothing", async () => {
  for (const answer of [
    // Claude Code 2.1.351's JSON, and its text form.
    `printf '%s\\n' ${q(AUTH_NOT_SIGNED_IN)}\nexit 1`,
    `printf '%s\\n' 'Not logged in. Run claude auth login to authenticate.'\nexit 1`,
  ]) {
    const m = seatMachine();
    m.fake({ auth: answer });
    const folder = seatFolder(m.base, "b");
    const before = readFileSync(join(m.dir, "config.json"), "utf8");
    await assert.rejects(
      addSeat({ machine: "mac-mini-1", name: "b", configDir: folder }, m.env, () => {}),
      (error) => seatRefusal(error) && error.message.includes(`CLAUDE_CONFIG_DIR=${q(folder)} claude auth login`),
    );
    assert.equal(readFileSync(join(m.dir, "config.json"), "utf8"), before);
    assert.deepEqual(m.reads(), []);
    assert.deepEqual(
      m.signInChecks().map((line) => line.split("|")),
      [[folder, "none", "none", "auth status"]],
    );
  }
});

test("the check of a seat's sign-in reads claude auth status's JSON and its text form, and finds the command only in its own help", () => {
  assert.deepEqual(signInOf(AUTH_SIGNED_IN), { signedIn: true });
  assert.deepEqual(signInOf(AUTH_NOT_SIGNED_IN), { signedIn: false });
  assert.deepEqual(signInOf("Login method: Claude Max account\n"), { signedIn: true });
  assert.deepEqual(signInOf("Not logged in. Run claude auth login to authenticate.\n"), { signedIn: false });
  for (const other of ["", "something else", JSON.stringify({ loggedIn: "yes" }), "null", "[]"]) assert.equal(typeof signInOf(other).problem, "string", other);
  assert.equal(hasSignInCheck(AUTH_STATUS_HELP), true);
  // The help of `claude`, and that of a `claude auth` with no `status`.
  assert.equal(hasSignInCheck(HELP_WITH_EFFORT), false);
  assert.equal(hasSignInCheck("Usage: claude auth [options] [command]\n\nCommands:\n  login\n  logout"), false);
});

test("add-seat adds the seat when its sign-in cannot be checked: an older Claude Code with no claude auth status (which it never runs then) or an answer that is not the command's", async () => {
  for (const [what, lines] of [
    // The help of `claude`, as an older Claude Code prints it for `claude auth status --help`: `auth status` would be a
    // prompt for a model.
    ["older Claude Code", { authHelp: `printf '%s\\n' ${q(HELP_WITH_EFFORT)}`, auth: `printf '%s\\n' ${q(AUTH_NOT_SIGNED_IN)}\nexit 1` }],
    ["another answer", { auth: "printf '%s\\n' 'something else'\nexit 3" }],
  ]) {
    const m = seatMachine();
    m.fake(lines);
    const folder = seatFolder(m.base, "b");
    const printed = [];
    await addSeat({ machine: "mac-mini-1", name: "b", configDir: folder }, m.env, (line) => printed.push(line));
    assert.deepEqual(configOf(m.dir).seats, [{ name: "b", configDir: folder }], what);
    assert.equal(m.reads().length, 1, what);
    // It gives the sign-in command with the folder as typed.
    assert.ok(printed.some((line) => line.includes(`CLAUDE_CONFIG_DIR=${q(folder)} claude auth login`)), `${what}: ${printed.join("\n")}`);
    assert.equal(m.signInChecks().length, what === "older Claude Code" ? 0 : 2, what);
  }
});

test("add-seat checks the sign-in again right before its write: a sign-in that went during the read of the plan usage refuses the seat", async () => {
  const m = seatMachine();
  const gone = join(m.base, "sign-in-gone");
  // The read of the plan usage: while it runs, the seat's sign-in goes.
  m.fake({
    auth: `if [ -e ${q(gone)} ]; then printf '%s\\n' ${q(AUTH_NOT_SIGNED_IN)}; exit 1; fi\nprintf '%s\\n' ${q(AUTH_SIGNED_IN)}`,
    session: `: > ${q(gone)}\nprintf '%s' ${q(USAGE_ANSWER)}`,
  });
  const before = readFileSync(join(m.dir, "config.json"), "utf8");
  await assert.rejects(addSeat({ machine: "mac-mini-1", name: "b", configDir: seatFolder(m.base, "b") }, m.env, () => {}), seatRefusal);
  assert.equal(readFileSync(join(m.dir, "config.json"), "utf8"), before);
  assert.equal(m.signInChecks().length, 2);
});

test("add-seat checks the seat again right before its write: another add-seat that took the same name or the same account during the read of the plan usage keeps its seat, and this one is refused", async () => {
  for (const other of [
    // Another run added a seat of the same name, with another folder.
    (m) => ({ name: "b", configDir: seatFolder(m.base, "other-b") }),
    // Another run added a seat of the same account, with another name.
    (m) => ({ name: "x", configDir: seatFolder(m.base, "same-account", { account: "account-b" }) }),
  ]) {
    const m = seatMachine();
    const theirs = other(m);
    const written = join(m.base, "config-of-the-other-run.json");
    writeFileSync(written, JSON.stringify({ ...configOf(m.dir), seats: [theirs] }));
    // The read of the plan usage: while it runs, the other add-seat writes config.json.
    fakeClaude(m.claude, { list: `/bin/cat ${q(m.listFile)}`, session: `/bin/cp ${q(written)} ${q(join(m.dir, "config.json"))}\nprintf '%s' ${q(USAGE_ANSWER)}` });
    await assert.rejects(addSeat({ machine: "mac-mini-1", name: "b", configDir: seatFolder(m.base, "b") }, m.env, () => {}), seatRefusal, theirs.name);
    assert.deepEqual(configOf(m.dir).seats, [theirs]);
  }
});

test("add-seat and remove-seat take only their own options", () => {
  assert.deepEqual(parseArgs(["add-seat", "--machine", "m", "--name", "b", "--config-dir", "/srv/seat-b"]), {
    command: "add-seat",
    options: { machine: "m", name: "b", configDir: "/srv/seat-b" },
  });
  assert.deepEqual(parseArgs(["remove-seat", "--machine", "m", "--name", "b"]), { command: "remove-seat", options: { machine: "m", name: "b" } });
  assert.throws(() => parseArgs(["remove-seat", "--machine", "m", "--config-dir", "/srv/seat-b"]), /^Error: remove-seat does not take --config-dir/);
  assert.throws(() => parseArgs(["status", "--machine", "m", "--name", "b"]), /^Error: status does not take --name/);
});

test("status gives each seat its folder, its Chrome, its state from dispatcher.json (a time that passed is none) and the sessions that run on it, and the slots name the seat of their session", () => {
  const m = seatMachine();
  const b = seatFolder(m.base, "b", { chrome: CHOSEN_CHROME });
  const c = seatFolder(m.base, "c");
  const config = { ...configOf(m.dir), seats: [{ name: "b", configDir: b }, { name: "c", configDir: c }, { name: "default", configDir: "/srv/x" }] };
  writeFileSync(join(m.dir, "config.json"), JSON.stringify(config));
  // Times around this computer's clock: `status` reads dispatcher.json at its own time.
  const now = Date.now();
  const later = new Date(now + 4 * 3600_000).toISOString();
  const passed = new Date(now - 3600_000).toISOString();
  writeFileSync(
    join(m.dir, "dispatcher.json"),
    JSON.stringify({
      format: 1,
      plugin: RELEASE,
      pid: 1,
      started_at: "2026-12-21T10:00:00.000Z",
      state: "all_slots_busy",
      state_since: "2026-12-21T11:00:00.000Z",
      state_detail: null,
      last_wait: null,
      requests: [
        // A session that plugin 0.8.6 started, with no seat: it ran on default.
        { request_id: "CA-AAAAAA", session: 1, state: "running", starts: 1, claimed_at: "2026-12-21T11:00:00.000Z", session_started_at: "2026-12-21T11:00:01.000Z" },
        { request_id: "CA-BBBBBB", session: 2, state: "running", seat: "b", starts: 2, claimed_at: "2026-12-21T11:10:00.000Z", session_started_at: "2026-12-21T11:10:01.000Z" },
        { request_id: "CA-CCCCCC", session: null, state: "waits_for_slot", seat: null, starts: 1, claimed_at: "2026-12-21T11:20:00.000Z", session_started_at: null },
      ],
      other_work: null,
      seats: [
        { name: "default", plan_limit_until: later, plan_limit_type: "five_hour", sign_in_until: null },
        { name: "b", plan_limit_until: passed, plan_limit_type: "seven_day", sign_in_until: null },
        { name: "c", plan_limit_until: null, plan_limit_type: null, sign_in_until: later },
      ],
      takes_plan_limit: true,
    }),
  );
  assert.deepEqual(seatsStatus(m.dir, configOf(m.dir), m.env, now), [
    { name: "default", configDir: null, browser: false, planLimitUntil: Date.parse(later), planLimitType: "five_hour", signInUntil: null, sessions: 1 },
    { name: "b", configDir: b, browser: true, planLimitUntil: null, planLimitType: null, signInUntil: null, sessions: 1 },
    { name: "c", configDir: c, browser: false, planLimitUntil: null, planLimitType: null, signInUntil: Date.parse(later), sessions: 0 },
  ]);
  const lines = printedBy((print) => status("mac-mini-1", m.env, print));
  // One line for each seat, default first, and one for the entry of config.json that is not a seat.
  const local = new Date(later).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
  const seatLines = [
    `Seat default (the machine's own Claude login, no browser): at its plan limit until ${local} (5 hours); 1 session runs on it.`,
    `Seat b (${b}): has room; 1 session runs on it.`,
    `Seat c (${c}, no browser): needs a sign-in, tried again at ${local}; no session runs on it.`,
  ];
  const at = seatLines.map((line) => lines.indexOf(line));
  assert.ok(at.every((index, i) => index >= 0 && (i === 0 || index === at[i - 1] + 1)), lines.join("\n"));
  // The entry of config.json that is not a seat: one line, with its problem.
  const { problems } = addedSeatsOf(config);
  assert.equal(problems.length, 1);
  assert.equal(lines.filter((line) => line.includes(problems[0])).length, 1, lines.join("\n"));
  // Seats b and c lack the default login's settings.json: one more line each, which names it; none for default.
  assert.deepEqual(seatDifferKinds("mac-mini-1", m.env), [
    { name: "b", differs: ["settings"] },
    { name: "c", differs: ["settings"] },
  ]);
  for (const name of ["b", "c"]) {
    const differs = differLines(lines, name);
    assert.equal(differs.length, 1, lines.join("\n"));
    assert.ok(differs[0].includes("settings.json"), differs[0]);
  }
  // The slots name the seat of their session: the one of 0.8.6 ran on default.
  const slots = lines.filter((line) => line.startsWith("Slot "));
  assert.ok(slots[0].includes("CA-AAAAAA") && slots[0].includes("default"), slots.join("\n"));
  assert.ok(slots[1].includes("CA-BBBBBB") && / b\)\.$/.test(slots[1]), slots.join("\n"));
});

test("setup and start say when every seat is at its plan limit, at once, with the time when the first one has room again, and say nothing of a first session", async (t) => {
  const m = await servedMachine(t);
  setup({ folder: m.folder, machine: "mac-mini-1", promptFile: m.prompt, page: false }, m.env, () => {});
  // The dispatcher before this one wrote that default is at its plan limit for 2 hours.
  const until = new Date(Math.ceil((Date.now() + 2 * 3600_000) / 1000) * 1000).toISOString();
  writeFileSync(
    join(m.dir, "dispatcher.json"),
    JSON.stringify({
      format: 1,
      plugin: RELEASE,
      pid: 1,
      started_at: "2026-12-21T10:00:00.000Z",
      state: "plan_limit",
      state_since: "2026-12-21T10:00:00.000Z",
      state_detail: `until ${until}`,
      last_wait: null,
      requests: [],
      other_work: null,
      seats: [{ name: "default", plan_limit_until: until, plan_limit_type: "five_hour", sign_in_until: null }],
      takes_plan_limit: true,
    }),
  );
  const startedAt = Date.now();
  const printed = m.launched((print) => start("mac-mini-1", m.launching, print));
  assert.ok(Date.now() - startedAt < 20_000, `start waited ${Date.now() - startedAt} ms`);
  assert.equal(printed[0], STARTED, printed.join("\n"));
  const limitLine = printed[printed.indexOf(CHROME_NOTE) + 1];
  const local = new Date(until).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
  assert.ok(limitLine.includes(local), printed.join("\n"));
  assert.ok(!printed.includes(CONNECTED), printed.join("\n"));
  assert.ok(!printed.some((line) => line.startsWith("The first session")), printed.join("\n"));
  // No session started: the capability summary waits for default's room.
  assert.equal(existsSync(join(m.base, "argv")), false);
});
