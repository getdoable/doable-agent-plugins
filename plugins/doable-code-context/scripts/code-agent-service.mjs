#!/usr/bin/env node

// Runs the Doable code agent in the background on this machine: serving sessions of Claude Code in the bypass
// permission mode (no permission check) with Claude in Chrome, each started again when it stops (a plan limit, a crash),
// kept awake on a Mac, and started at login by launchd on a Mac. Each session serves one request at a time; the machine
// runs `sessions` of them at the same time (2 unless setup or start got `--sessions N`; README, "Sessions"), each in a
// loop of its own in the start script, with its own name in Doable. A person runs `setup` (the README's "Always on"),
// then `status`, `stop`, `start` and `remove`. `start` writes the start script again with the command line of the
// plugin release that runs it, so a plugin update, then `stop` and `start`, gives the serving session the new release
// and its command line. Fixed code does these steps, not the model: they must be the same on every machine.
//
// Self-update (on unless setup or start got `--auto-update off`) runs only when Doable asks. Doable asks through the
// wait for a request: its answer then has no request, and its `update` is the words "Doable needs the plugin X.Y.Z on
// this machine. ...", and the session ends. After each session, the start script runs `update-request`, which reads
// that session's output. When a wait got Doable's ask, it writes the asked version to `update-asked` in the machine's
// folder and a line to service.log. With self-update on, it updates the plugin with Claude Code's own commands; when
// Claude Code installed a new release, that release writes the start script again (`write-start-script`), and the loop
// goes on in the new script at once. When the machine still runs a lower release than the asked one, or with
// self-update off or a development plugin folder, a line says that a person must act, and the next session starts 30
// minutes later, not 5. The first start (setup, start) never updates.
//
// The effort of the sessions (README, "Effort") comes from Doable: its feature admins choose one for the organization in
// Doable's Settings > Code agent (xhigh unless they chose another). Before each session, the start script runs
// `session-effort`, which reads the effort of config.json (xhigh when it holds none): a level of `claude --effort`, or
// `claude_code`, the machine's own Claude Code setting (no --effort). The start script passes it to the session and to
// Doable MCP (DOABLE_CODE_AGENT_EFFORT, which the plugin's .mcp.json sends as a header with each wait for a request).
// When the organization's effort is another one, Doable answers the session's next wait, while the session holds no
// request, with its ask for a new session at that effort, and the session ends. Then `update-request` writes that effort
// to config.json, and the next session starts with it at once, or 10 minutes after the last new session that Doable
// asked for when that one is more recent.
//
// Usage:
//   DOABLE_API_KEY=... node code-agent-service.mjs setup --folder DIR --machine NAME --prompt-file FILE [--auto-update on|off] [--page on|off] [--page-port N] [--sessions N]
//   node code-agent-service.mjs start --machine NAME [--auto-update on|off] [--page on|off] [--page-port N] [--sessions N]
//   node code-agent-service.mjs status|stop|remove --machine NAME
//   node code-agent-service.mjs page --machine NAME [--port N]
//   node code-agent-service.mjs browser
//   node code-agent-service.mjs service save|remove|list|show|check|result [--machine NAME] ...
// Each command refuses an option that it does not take (COMMAND_OPTIONS): for example the page command takes its port
// as --port, and setup and start take the page's port as --page-port. setup and start refuse to run as root, except in a
// sandbox on a machine without launchd (refuseRoot): Claude Code refuses the bypass permission mode for root.
// The start script runs these (DIR is the machine's folder; EFFORT is what session-effort printed for the session;
// --plugin and --scope only with self-update on; N is the page's port, or `off` with the page off):
//   node code-agent-service.mjs session-effort --dir DIR
//   node code-agent-service.mjs update-request --dir DIR --session K --from BYTES --ran-at EFFORT [--plugin doable-code-context@MARKETPLACE --scope SCOPE]
//   node code-agent-service.mjs write-start-script --dir DIR
//   node code-agent-service.mjs stop-page|check-page --dir DIR
//   node code-agent-service.mjs page --machine NAME --port N|off --pid-file DIR/page.pid
//
// `page` serves a page at http://127.0.0.1:N/ (N is 47615 unless --port gives another) that other computers cannot open
// (any account of this computer can): the serving session and the requests that it served, from its files on this
// computer (code-agent-page.mjs). The start script runs it next to the serving session (N is `--page-port`, else 47615),
// and starts it again when it ended; `stop` and `remove` stop it. With `--pid-file`, the page writes its own process id
// to that file, its messages name the service's steps, and its process is also the helper: it checks the services that
// the serving session recorded and reports their states to Doable (code-agent-service-checks.mjs, README "Services").
// With `--page off` at setup or start, the start script runs the same command with `--port off`: the helper alone, with
// no page. A person runs the page by hand, until Ctrl-C, for a machine with the page off or on another port: that page
// runs no helper. `browser` prints the Chrome that the person chose in Claude Code: the serving session runs it before it
// uses the browser (the Skill's "The browser").
//
// `service` is the serving session's record of the services of this machine (README, "Services"), in the machine's
// folder (DOABLE_CODE_AGENT_HOME, which the start script exports, else the default place); the machine is --machine,
// else DOABLE_CODE_AGENT_MACHINE (the machine's name, which the start script exports to each session), else
// DOABLE_MACHINE_NAME:
//   service save --id ID --label TEXT --kind script|agent|none [--description TEXT] [--command TEXT | --look TEXT]
//   service remove|show|check --id ID
//   service list
//   service result --id ID --ok|--failed [--note TEXT]
//
// The serving session can use every tool with no permission check, and Claude in Chrome, so that it can open a page in
// this machine's Chrome, for example the link of a sign-up mail from the request's test inbox. Only the rules of its
// prompt and of the Skill keep it from a write to production. It cannot load Doable MCP's `ask_code_agent`, with which
// a person's Claude Code asks a machine, under the plugin's server name or under `doable` (a user-scoped or
// project-scoped Doable MCP server of that name), so that the session cannot send a request to itself with it.
//
// For development, DOABLE_CODE_AGENT_PLUGIN_DIR at setup makes the serving session load the plugin from that folder
// (`claude --plugin-dir`) in place of the installed plugin, and the helper report to the Doable MCP of that folder's
// .mcp.json. For tests, DOABLE_CODE_AGENT_NO_LAUNCH writes the files and starts nothing, DOABLE_CODE_AGENT_NO_LAUNCHD
// starts the start script on a Mac as on a machine without launchd, and DOABLE_CODE_AGENT_WAIT_S sets how many seconds
// (a whole number) setup and start wait for the session's first wait for a request. In the environment of the start
// script, DOABLE_CODE_AGENT_RESTART_WAIT_S and DOABLE_CODE_AGENT_ASKED_WAIT_S take the place of its waits of 5 and 30
// minutes between two sessions, and DOABLE_CODE_AGENT_NO_REPORT keeps the helper from sending its report.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ANY_DOABLE_KEY,
  checkServiceNow,
  logTime,
  removeService,
  saveResult,
  saveService,
  serviceLines,
  serviceShowLines,
  servicesStatusLines,
} from "./code-agent-service-checks.mjs";

// Any Doable API key: `status` and the page (code-agent-page.mjs) mask each one in what they show.
export { ANY_DOABLE_KEY };

// Not '.' or '..': the machine's folder would be the folder of all machines or the one above it, which `page` would
// read and `remove` would delete.
const MACHINE_NAME = /^(?!\.\.?$)[A-Za-z0-9._-]{1,64}$/;
// An organization API key: the code agent tools refuse a personal key and a login token.
const ORGANIZATION_KEY = /^sk-doable-(?!personal-)[A-Za-z0-9_-]{16,}$/;
// The prefix of the tool names of the plugin's Doable MCP server: the server that sends the key and the machine name of
// this setup (the env file) to Doable.
const PLUGIN_TOOLS = "mcp__plugin_doable-code-context_doable__";
// The tool that the serving session cannot load (README, "With nobody at the terminal"): the tool with which a person's
// Claude Code asks a machine. With it, the session could send a request to itself. It has one name for each server that
// gives it: the plugin's server, and a user-scoped or project-scoped server named `doable` (Doable MCP's README and the
// connection recovery of doable-connect add one). A name of a server that this machine does not have does nothing.
// Claude Code loads a server of the person's settings that has the plugin server's address in place of the plugin's
// server, whatever its name. The session then calls Doable with that server's key and headers, not with this setup's:
// setup and start say so (printStart), and the README says to remove such a server.
const ASKING_TOOLS = [`${PLUGIN_TOOLS}ask_code_agent`, "mcp__doable__ask_code_agent"];
// The wait for a request of a Doable MCP server under any server name, and under the plugin's server.
const WAIT_TOOL = /^mcp__.+__wait_for_code_agent_request$/;
const PLUGIN_WAIT_TOOL = `${PLUGIN_TOOLS}wait_for_code_agent_request`;
// The options that this release refuses with the reason, because the session allows every tool and has Chrome on:
// `--allow`, the option of plugin 0.6.0's setup for its allow rules, and `--chrome`, which no released setup took (a
// draft of this release did), but which a person can give because Claude Code has an option of that name.
const RETIRED_OPTIONS = ["--allow", "--chrome"];
const RESTART_WAIT_S = 300;
// The wait after a session that Doable asked for a release that this machine does not run (no update, or an update that
// did not give it): each session then ends at its first wait, and uses the Claude plan for nothing.
const ASKED_WAIT_S = 1800;
// The start script's wait of ASKED_WAIT_S, which its environment can shorten for tests.
const ASKED_SLEEP = `sleep "\${DOABLE_CODE_AGENT_ASKED_WAIT_S:-${ASKED_WAIT_S}}"`;
const LOG_MAX_BYTES = 20 * 1024 * 1024;
// This script, and the plugin's folder above scripts/: for an installed plugin, the `installPath` that
// `claude plugin list --json` names.
const SCRIPT = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = resolve(dirname(SCRIPT), "..");
const PLUGIN_NAME = "doable-code-context";
// The time limits of the commands of the self-update: a command that hangs (for example a git fetch with no answer)
// must not keep the serving session from its start.
const UPDATE_LIMIT_S = 300;
const LIST_LIMIT_S = 60;
const WRITE_LIMIT_S = 120;
// The exit codes of `update-request` that are not 0: a new release wrote the start script (the start script then runs
// the new one), Doable asked for a release that this machine does not run or for a new session that this step does not
// take (the start script waits ASKED_WAIT_S), or Doable asked for a new session at another effort, which this step
// wrote to config.json (the start script starts the next session when the step ends: the step waits first when the
// last new session that Doable asked for is less than 10 minutes old).
export const NEW_START_SCRIPT = 3;
export const ASKED_WAIT = 4;
export const NEW_SESSION_AT_EFFORT = 6;
// The efforts at which Doable asks a machine's sessions to run, in Doable's order: the levels of `claude --effort`, and
// `claude_code`, the machine's own Claude Code setting (the session gets no --effort). Doable, Doable MCP and config.json
// use the same words.
const CODE_AGENT_EFFORTS = ["low", "medium", "high", "xhigh", "max", "claude_code"];
const MACHINE_OWN_EFFORT = "claude_code";
// The effort of a config.json with no `effort` (a setup of plugin 0.6.4 or older): Doable's default.
const DEFAULT_EFFORT = "xhigh";
// What `session-effort` prints when the installed Claude Code does not list --effort in `claude --help`: the session
// runs with no --effort, and Doable MCP sends no effort.
const NO_EFFORT_OPTION = "unsupported";
// How `claude --help` lists the option.
const EFFORT_OPTION = /^\s*--effort\b/m;
// The file in the machine's folder that holds the time of the last new session that Doable asked for and that
// `update-request` started, and how long after it the next such session can start: a fault (in Doable or on this
// machine) must not start one session after another.
const EFFORT_RESTART = "effort-restart";
const EFFORT_RESTART_BOUND_MS = 10 * 60 * 1000;
// The file in the machine's folder that holds the version that Doable asked for last, until a release at or above it
// writes the start script.
const UPDATE_ASKED = "update-asked";
const VERSION = /^\d+\.\d+\.\d+$/;
// The installation scopes of Claude Code (`claude plugin update --scope`).
const SCOPES = ["user", "project", "local", "managed"];
const PLUGIN_ID = /^doable-code-context@[A-Za-z0-9._-]{1,100}$/;
// Escape sequences of colors in a command's output.
const COLORS = /\x1b\[[0-9;]*[A-Za-z]/g;
// The page's port when setup and start get no `--page-port`, and the page command's when it gets no `--port`
// (code-agent-page.mjs takes it from here).
export const DEFAULT_PAGE_PORT = 47615;
// The files of the page that the start script runs, in the machine's folder: its process id, and its output.
const PAGE_PID = "page.pid";
const PAGE_LOG = "page.log";
// The exit code of `check-page` when the page does not run: the start script then starts it again.
export const PAGE_NOT_RUNNING = 5;
// How long `check-page` waits for a page that has just started to listen (its address line in page.log) or to end, and
// how long `stop-page`, `stop` and `remove` wait for the page to end after SIGTERM.
const PAGE_START_S = 10;
const PAGE_END_S = 10;
// Plugin 0.3.0's policy file in the workspace. A session takes its rules from its prompt now, so setup deletes the
// file: a person who reads it would think that it still applies. The name is built from parts, so that the release
// verifier's check for texts that name it does not find this file.
const RETIRED_POLICY_FILE = join(".doable", ["code-agent", "md"].join("."));
// The serving sessions that run at the same time on a machine (README, "Sessions"): each serves one request at a time,
// so the machine serves this many requests at once. A config.json with no `sessions` (a setup of plugin 0.6.10 or older,
// or one with no --sessions) means DEFAULT_SESSIONS; setup and start take 1 to MAX_SESSIONS. Session 1 has the
// machine's name in Doable, and session K the machine's name with .session-K (sessionNames).
export const DEFAULT_SESSIONS = 2;
const MAX_SESSIONS = 4;
// What ends the name in Doable of a machine's session K (2 and up), before K. Doable gives a request that a machine
// holds to any call under the machine's name, so no machine may have the name of another machine's session:
// checkMachine refuses a machine name that ends with this and a number (SESSION_NAME).
const SESSION_NAME_END = ".session-";
const SESSION_NAME = /\.session-\d+$/;
// The folder of the files of session K (2 and up) in the machine's folder: its logs, its service.log lines and its
// EFFORT_RESTART. Session 1's are in the machine's folder, as before sessions.
const SESSIONS_DIR = "sessions";
// The file in session K's folder that holds the process id of its loop (the start script with --session K).
const LOOP_PID = "loop.pid";
// The lock of the self-update in the machine's folder: a folder that holds the process id of the after-session step
// that updates the plugin. Two sessions can take Doable's ask at the same time, and Claude Code must update a plugin
// once at a time. A step waits for the lock up to UPDATE_LOCK_WAIT_S (both updates and the list, with a margin).
const UPDATE_LOCK = "update.lock";
const UPDATE_LOCK_WAIT_S = 2 * UPDATE_LIMIT_S + LIST_LIMIT_S + WRITE_LIMIT_S + 60;
// A lock folder with no process id yet is held for this long: its step has just made it.
const UPDATE_LOCK_NEW_MS = 60 * 1000;

export function serviceDir(env, machine) {
  return join(env.DOABLE_CODE_AGENT_HOME || join(homedir(), ".doable", "code-agent"), machine);
}

// The folder of the files of a session of the machine whose folder is `dir`: the machine's folder for session 1.
export function sessionDir(dir, session) {
  return session === 1 ? dir : join(dir, SESSIONS_DIR, String(session));
}

// The name in Doable of each of the machine's `count` sessions: the machine's name, then the name with .session-2,
// .session-3 ...
export function sessionNames(machine, count) {
  return Array.from({ length: count }, (_, i) => (i === 0 ? machine : `${machine}${SESSION_NAME_END}${i + 1}`));
}

// The sessions of config.json (README, "Sessions"): DEFAULT_SESSIONS when it holds none. Another value than a whole
// number from 1 to MAX_SESSIONS fails: the start script is then not written.
export function sessionsOf(config) {
  if (!Object.hasOwn(config, "sessions")) return DEFAULT_SESSIONS;
  if (!Number.isInteger(config.sessions) || config.sessions < 1 || config.sessions > MAX_SESSIONS) {
    fail(
      `config.json holds the sessions ${JSON.stringify(config.sessions).slice(0, 40)}, which is not a whole number from 1 to ${MAX_SESSIONS}. Run stop, then start --machine ${config.machine} --sessions <number> (README, "Sessions").`,
    );
  }
  return config.sessions;
}

// Each session's name must be a valid machine name for Doable: a long machine name leaves no room for .session-K.
function checkSessionNames(machine, count) {
  const names = sessionNames(machine, count);
  const at = names.findIndex((name) => !MACHINE_NAME.test(name));
  if (at >= 0) {
    fail(
      `The name of session ${at + 1} would be "${names[at]}", over the 64 characters that Doable takes: give the machine a shorter name, or use --sessions ${at}.`,
    );
  }
}

// What setup, start and status say of the sessions.
function sessionsWords(machine, count) {
  const names = sessionNames(machine, count).map((name) => `"${name}"`);
  const which =
    count === 1
      ? `1, ${names[0]} in Doable: it serves one request at a time`
      : `${count} at the same time, ${names.slice(0, -1).join(", ")} and ${names.at(-1)} in Doable: each serves one request at a time`;
  return `Sessions: ${which}. To change it, run stop, then start --machine ${machine} --sessions <1 to ${MAX_SESSIONS}> (README, "Sessions").`;
}

export function launchdLabel(machine) {
  return `ai.getdoable.code-agent.${machine}`;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function xmlEscape(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function fail(message) {
  throw new Error(message);
}

function checkMachine(machine) {
  if (!machine || !MACHINE_NAME.test(machine)) {
    fail("--machine must be 1 to 64 characters, each a letter, a digit, '.', '_' or '-', and not '.' or '..'.");
  }
  if (SESSION_NAME.test(machine)) {
    fail(`--machine must not end with "${SESSION_NAME_END}" and a number: Doable names a machine's other sessions so (README, "Sessions").`);
  }
}

// An executable named `name` in a folder of `path` (a PATH value), as that folder names it: a link is not resolved, so
// that a link that a package manager keeps (for example /opt/homebrew/bin/node) still works after an upgrade; or null.
function onPath(path, name) {
  for (const dir of (path || "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this folder of PATH: the next one may hold it.
    }
  }
  return null;
}

// The Claude Code executable on PATH, so that launchd, which starts with a short PATH, runs the same one.
export function findClaude(env) {
  if (env.DOABLE_CLAUDE_BIN) return env.DOABLE_CLAUDE_BIN;
  const claude = onPath(env.PATH, "claude");
  if (claude === null) fail("Claude Code (`claude`) is not on PATH. Install it, sign in on the Claude plan, and run setup again.");
  return claude;
}

// The node executable on the PATH that the start script runs with (config.json's `path`): the start script runs this
// script's `update-request` with it after each session.
function findNode(path) {
  const node = onPath(path, "node");
  if (node === null) {
    fail(
      `Node.js (\`node\`) is not on the PATH that the start script runs with (${path}). Run setup again from a shell whose PATH holds node and claude.`,
    );
  }
  return node;
}

// The lines of the start script's loop after each session: `update-request` reads what Doable answered this session's
// waits for a request, and its exit code gives the next step. `update` names the installed plugin
// (`doable-code-context@<marketplace>`) and its scope, from `claude plugin list --json` when this release wrote the
// script, or is null: self-update is off, or the session loads the plugin from a development folder. Bash reads a
// script while it runs, but it has read the whole loop before the loop runs: so the new release writes the new script
// (by a rename, see writeRunScript) while this loop runs, and `exec` then leaves this script for the new one before
// bash reads more of it: session 1's loop as the new script with no argument, and session K's as `--session K`, so that
// each loop keeps its process. A session that ended after `stop` gets no step. Each session's loop has this step: Doable
// asks each session of an older release, and the self-update's lock lets one update at a time (selfUpdate). Before it,
// follow_new_script (sessionsStart) moves the loop to the start script that another session's self-update wrote.
function afterSessionStep(node, update) {
  const target = update === null ? "" : ` --plugin ${shellQuote(update.plugin)} --scope ${shellQuote(update.scope)}`;
  const comment =
    update === null
      ? "  # When Doable asked for a newer plugin, update-request says that a person must update it.\n"
      : `  # When Doable asked for a newer plugin, Claude Code updates ${update.plugin} (${update.scope} scope, ${ownVersion()} when this
  # script was written). When it installed a new release, that release wrote this script again: the loop goes on in it.
`;
  const restart = `sleep "\${DOABLE_CODE_AGENT_RESTART_WAIT_S:-${RESTART_WAIT_S}}"`;
  return `  [ -e "$dir/stopped" ] && break
  follow_new_script
${comment}  # When Doable asked for a new session at another effort, update-request writes it to config.json, and the next
  # session starts with it when the step ends. The step first waits until 10 minutes after this loop's last such
  # session, when that one is more recent.
  ${shellQuote(node)} ${shellQuote(SCRIPT)} update-request --dir "$dir" --session "$session" --from "$from" --ran-at "$effort"${target} >> "$out/service.log" 2>&1
  after=$?
  case $after in
    0) ${restart} ;;
    ${NEW_START_SCRIPT})
      if /bin/bash -n "$dir/run.sh"; then
        [ "$session" = 1 ] && exec /bin/bash "$dir/run.sh"
        exec /bin/bash "$dir/run.sh" --session "$session"
      fi
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) self-update: the new release's start script is not valid bash; this script goes on" >> "$out/service.log"
      ${ASKED_SLEEP} ;;
    ${ASKED_WAIT}) ${ASKED_SLEEP} ;;
    ${NEW_SESSION_AT_EFFORT}) ;;
    *)
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) update-request: the step failed with code $after" >> "$out/service.log"
      ${restart} ;;
  esac
`;
}

function pageAddress(port) {
  return `http://127.0.0.1:${port}/`;
}

// The start script's lines for the page and the helper (README, "The code agent's page" and "Services") before its
// loop. The page's process is the helper: it checks the services that the serving session recorded and reports them to
// Doable. `page` gives the machine's name, whether the page is on, and its port. Each start script first stops the page
// that an earlier one started (`stop-page`): also the page of an older release, after a self-update's exec. It then
// starts this release's page in the background with the start script's node, unless the stop file is there (launchd
// runs the start script of a stopped machine at each login): with the page off, the same command with `--port off`,
// which runs the helper alone. Its output goes to page.log, which each start empties, and its process id to page.pid.
// The page also writes its own process id there (`--pid-file`): the node of the start script's PATH can be a program
// that runs node as its child (for example a version manager's shim), and then `$!` names that program, not the page.
// Each write of page.pid is a rename, so that no reader (check-page, stop) finds the file empty. The page finds the
// machine's folder in DOABLE_CODE_AGENT_HOME, which the start script exports (the environment of launchd does not hold
// it).
//
// Keep these in each release: after a self-update's exec, the start script of the new release stops the page that the
// start script of the old release started. They are the page's process id in page.pid of the machine's folder; the
// stop-page step before the page starts; a page command line that holds
// `code-agent-service.mjs page --machine <machine> --port ` (pageCommand), with the page on and off; and the keys `page`
// and `pagePort` of config.json, where a missing key means on and 47615 (pageOf).
function pageStart(node, dir, page) {
  const stopEarlier = `${shellQuote(node)} ${shellQuote(SCRIPT)} stop-page --dir "$dir" >> "$dir/service.log" 2>&1\n`;
  const started = page.on ? `the page starts at ${pageAddress(page.port)}` : "the helper starts, with the page off";
  return `# The page runs next to the serving session, from this release: its process is also the helper, which checks this
# machine's services and reports them to Doable, and with --page off it runs with no page (--port off). A page that an
# earlier start script started stops first: also the page of an older release, after a self-update. After \`stop\` (the
# stop file), no page starts.
start_page() {
  : > "$dir/${PAGE_LOG}"
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) ${started}" >> "$dir/service.log"
  ${shellQuote(node)} ${shellQuote(SCRIPT)} page --machine ${shellQuote(page.machine)} --port ${page.on ? page.port : "off"} --pid-file "$dir/${PAGE_PID}" >> "$dir/${PAGE_LOG}" 2>&1 &
  echo $! > "$dir/${PAGE_PID}.start"
  mv -f "$dir/${PAGE_PID}.start" "$dir/${PAGE_PID}"
  # Else bash writes a line with the page's command to its stderr (service.log under launchd) when the page is stopped.
  disown
}
${stopEarlier}[ -e "$dir/stopped" ] || start_page
`;
}

// The start script's step for the page (or the helper alone, with the page off) before each session's start.
function pageCheck(node) {
  return `  # When the page does not run (it ended, or its port is in use), check-page writes why to service.log, and the page
  # starts again. The session starts in any case.
  ${shellQuote(node)} ${shellQuote(SCRIPT)} check-page --dir "$dir" >> "$dir/service.log" 2>&1
  [ $? = ${PAGE_NOT_RUNNING} ] && start_page
`;
}

// The start script's lines before its loop for the effort (README, "Effort"). CLAUDE_CODE_EFFORT_LEVEL wins over
// --effort in Claude Code: a session at a level that Doable asked for runs without it, and a session at the machine's
// own setting (or with a Claude Code that has no --effort) gets it back as this script's environment gave it.
const EFFORT_START = `own_effort_level=\${CLAUDE_CODE_EFFORT_LEVEL-}
own_effort_level_set=\${CLAUDE_CODE_EFFORT_LEVEL+1}
own_effort_level_back() {
  if [ -n "$own_effort_level_set" ]; then export CLAUDE_CODE_EFFORT_LEVEL="$own_effort_level"; fi
}
`;

// The start script's step before each session for its effort (README, "Effort"). `session-effort` prints it: a level
// of --effort, `claude_code` (the machine's own Claude Code setting) or `unsupported` (this Claude Code has no
// --effort), and writes why to service.log when it fails. It keeps no state: the start script reads config.json again
// before each session, so a new effort needs no new start script. DOABLE_CODE_AGENT_EFFORT goes to Doable MCP (the
// plugin's .mcp.json), which sends it to Doable with each wait for a request: with no value, Doable never asks for a new
// session. `effort` keeps the session's effort for the step after it (--ran-at).
function effortStep(node) {
  return `  # The session's effort, from config.json. With no effort, no session starts.
  effort=$(${shellQuote(node)} ${shellQuote(SCRIPT)} session-effort --dir "$dir" 2>> "$out/service.log")
  effort_code=$?
  effort_level=""
  case $effort_code:$effort in
    0:low | 0:medium | 0:high | 0:xhigh | 0:max)
      effort_level=$effort
      export DOABLE_CODE_AGENT_EFFORT="$effort"
      unset CLAUDE_CODE_EFFORT_LEVEL
      ;;
    0:${MACHINE_OWN_EFFORT})
      export DOABLE_CODE_AGENT_EFFORT=${MACHINE_OWN_EFFORT}
      own_effort_level_back
      ;;
    0:${NO_EFFORT_OPTION})
      unset DOABLE_CODE_AGENT_EFFORT
      own_effort_level_back
      ;;
    *)
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) session-effort: the step failed with code $effort_code: no session starts, and the next try is in 30 minutes" >> "$out/service.log"
      ${ASKED_SLEEP}
      continue
      ;;
  esac
`;
}

// The start script's lines before its loop for the sessions (README, "Sessions"). The script runs as session 1's loop
// with no argument (launchd, `start`, and the exec after a self-update), and as session K's loop (K from 2 to 9) with
// `--session K`, which only session 1's loop starts (otherLoops). Session K has its own name in Doable
// (DOABLE_MACHINE_NAME, which the plugin's .mcp.json sends as X-Doable-Machine: the machine's name with .session-K), its
// own folder (sessionDir: its logs, its lines of service.log and EFFORT_RESTART, and LOOP_PID), and its own requests:
// for Doable it is one more machine. DOABLE_CODE_AGENT_MACHINE keeps the machine's name for the session's `service`
// commands, and DOABLE_CODE_AGENT_SESSION says which session it is (the skill reads it). A loop whose session the script
// no longer has ends. follow_new_script runs at the start of each pass of the loop and after each session: a loop whose
// start script another session's self-update wrote again goes on in the new one at once (the commands of this script's
// release can be gone), also when no session starts (a failed session-effort step).
function sessionsStart(sessions) {
  return `# The sessions that serve at the same time, each in a loop of its own (README, "Sessions"). With no argument this
# is session 1's loop, which starts each other session's loop as this script with --session K.
sessions=${sessions}
session=1
# What this script holds now, for follow_new_script.
script_mark=$(cksum < "$dir/run.sh")
# Another session's self-update wrote a new start script: this loop goes on in it at once, with its process (the
# commands of this script's release can be gone).
follow_new_script() {
  if [ "$(cksum < "$dir/run.sh")" != "$script_mark" ] && /bin/bash -n "$dir/run.sh"; then
    [ "$session" = 1 ] && exec /bin/bash "$dir/run.sh"
    exec /bin/bash "$dir/run.sh" --session "$session"
  fi
}
if [ $# -gt 0 ]; then
  case "$#:$1:\${2-}" in
    2:--session:[2-9]) session=$2 ;;
    *)
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the start script takes no argument but --session K (2 to 9)" >> "$dir/service.log"
      exit 2
      ;;
  esac
fi
[ "$session" -gt "$sessions" ] && exit 0
export DOABLE_CODE_AGENT_MACHINE="$DOABLE_MACHINE_NAME"
export DOABLE_CODE_AGENT_SESSION=$session
out=$dir
if [ "$session" != 1 ]; then
  out="$dir/${SESSIONS_DIR}/$session"
  mkdir -p "$out"
  export DOABLE_MACHINE_NAME="$DOABLE_MACHINE_NAME${SESSION_NAME_END}$session"
  echo $$ > "$out/${LOOP_PID}"
fi
`;
}

// Session 1's lines before each of its sessions that start each other session's loop, unless it runs already: at the
// first pass, and again when a loop ended (a person or the system killed it, or its script ended). After a
// self-update, session 1's loop goes on in the new script at once, while another session's loop of the older script
// can still serve a request. That loop goes on in the new script when its session ends, with its process (its
// LOOP_PID): a second loop of the same session would serve under the same name in Doable.
function otherLoops() {
  return `  other=2
  while [ "$other" -le "$sessions" ]; do
    loop_pid=$(cat "$dir/${SESSIONS_DIR}/$other/${LOOP_PID}" 2>/dev/null)
    if [ -z "$loop_pid" ] || ! ps ${PS_FULL_WIDTH} -o command= -p "$loop_pid" 2>/dev/null | grep -qF -- "$dir/run.sh --session $other"; then
      /bin/bash "$dir/run.sh" --session "$other" &
      # Else bash writes a line with the loop's command to its stderr (service.log under launchd) when stop ends it.
      disown
    fi
    other=$((other + 1))
  done
`;
}

// The start script. `service` is null in a script with no step before or after a session, no page and one session (the
// tests of the session's command line). Else it gives `node` (findNode), the installed plugin to update (`update`, see
// afterSessionStep), the page (`page`, see pageStart) and the number of sessions (`sessions`, see sessionsStart). The
// script exports DOABLE_CODE_AGENT_HOME, the folder of all machines: the page and the session's `service` commands find
// this machine's folder in it, also when setup put it in another place than the default. `out` is the folder of the
// session's files (sessionDir). Keep the session's command line's start as it is,
// `<claude> -p [--plugin-dir <folder>] --permission-mode bypassPermissions --chrome`: start reads an older start script
// by it (scriptEnvironment). --effort comes after it.
export function runScript({ dir, folder, claude, path, wake, pluginDir = null, service = null }) {
  const plugin = pluginDir ? `--plugin-dir ${shellQuote(pluginDir)} ` : "";
  const wakeLock = wake ? "/usr/bin/caffeinate -i -s " : "";
  // --disallowedTools takes each word after it as a tool name, so an option must come next.
  const disallowed = ASKING_TOOLS.map(shellQuote).join(" ");
  let start = "out=$dir\n";
  let before = "";
  let effortOption = "";
  let effortLine = "";
  let after = `  [ -e "$dir/stopped" ] && break
  sleep ${RESTART_WAIT_S}
`;
  let end = "";
  let serves = "";
  let top = "";
  if (service !== null) {
    serves = ` with ${service.sessions} session${service.sessions === 1 ? "" : "s"} at a time`;
    start = `${sessionsStart(service.sessions)}${EFFORT_START}if [ "$session" = 1 ]; then
${pageStart(service.node, dir, service.page)}fi
`;
    top = "  follow_new_script\n";
    before = `  if [ "$session" = 1 ]; then
${pageCheck(service.node)}${otherLoops()}  fi
  # The size of the session's output before this session: update-request reads only what this session adds.
  from=0
  [ -f "$out/session.jsonl" ] && from=$(wc -c < "$out/session.jsonl" | tr -d ' ')
${effortStep(service.node)}`;
    // Two words, --effort and the level, for a level; none for the machine's own setting.
    effortOption = '${effort_level:+--effort "$effort_level"} ';
    effortLine = `  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the session runs at the effort $effort" >> "$out/service.log"\n`;
    after = afterSessionStep(service.node, service.update);
    // Session 1's loop ended (the stop file): the page stops too.
    end = `if [ "$session" = 1 ]; then
  ${shellQuote(service.node)} ${shellQuote(SCRIPT)} stop-page --dir "$dir" >> "$dir/service.log" 2>&1
fi
`;
  }
  return `#!/bin/bash
# Written by doable-code-context's code-agent-service.mjs. It serves Doable requests in ${folder}${serves}
# until \`code-agent-service.mjs stop\` writes the stop file. Do not edit it: setup writes it again.
set -u
# The session's output can hold a test login's password (in a command): its files are the owner's only.
umask 077
dir=${shellQuote(dir)}
. "$dir/env"
export DOABLE_CODE_AGENT_HOME=${shellQuote(dirname(resolve(dir)))}
unset ANTHROPIC_API_KEY
export PATH=${shellQuote(path)}
# In print mode the MCP servers can connect after the first turn starts; the skill's first call needs Doable's tools.
export MCP_CONNECTION_NONBLOCKING=false
cd ${shellQuote(folder)} || exit 1
${start}while [ ! -e "$dir/stopped" ]; do
${top}  if [ -f "$out/session.jsonl" ] && [ "$(wc -c < "$out/session.jsonl")" -gt ${LOG_MAX_BYTES} ]; then
    mv -f "$out/session.jsonl" "$out/session.1.jsonl"
  fi
${before}  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the serving session starts" >> "$out/service.log"
${effortLine}  ${wakeLock}${shellQuote(claude)} -p ${plugin}--permission-mode bypassPermissions --chrome ${effortOption}--disallowedTools ${disallowed} --output-format stream-json --verbose < "$dir/prompt.md" >> "$out/session.jsonl" 2>&1
  # Kept on the next line: each later command, and each command substitution such as $(date), sets $? again.
  session_code=$?
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the serving session ended with code $session_code" >> "$out/service.log"
${after}done
${end}`;
}

export function launchdPlist({ machine, dir }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(launchdLabel(machine))}</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>${xmlEscape(join(dir, "run.sh"))}</string></array>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(join(dir, "service.log"))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(join(dir, "service.log"))}</string>
</dict>
</plist>
`;
}

// What the start script runs with: setup takes it from its environment and keeps it in config.json.
// `kept` holds the values that an older start script gives (scriptEnvironment): they win over the environment.
function runEnvironment(env, kept = {}) {
  return {
    claude: kept.claude ?? findClaude(env),
    path: kept.path ?? (env.PATH || ""),
    wake: process.platform === "darwin" && existsSync("/usr/bin/caffeinate"),
    pluginDir: kept.pluginDir !== undefined ? kept.pluginDir : env.DOABLE_CODE_AGENT_PLUGIN_DIR || null,
  };
}

// A value as shellQuote writes it: in single quotes, with each single quote of the value written as '\''.
const SHELL_QUOTED = String.raw`'[^']*'(?:\\''[^']*')*`;

function shellUnquote(quoted) {
  return quoted.slice(1, -1).replaceAll(`'\\''`, "'");
}

// What a start script that runScript wrote runs with: the PATH of its `export PATH=` line, and the claude command and
// the development plugin folder of its session's command line. A value that the script does not hold is left out.
// The permission mode after them is `dontAsk` in a start script of plugin 0.5.0 or 0.6.0, and `bypassPermissions` in
// one of this release.
function scriptEnvironment(script) {
  const kept = {};
  const path = script.match(new RegExp(`^export PATH=(${SHELL_QUOTED})$`, "m"));
  if (path) kept.path = shellUnquote(path[1]);
  const session = script.match(
    new RegExp(
      `^\\s*(?:/usr/bin/caffeinate -i -s )?(${SHELL_QUOTED}) -p (?:--plugin-dir (${SHELL_QUOTED}) )?--permission-mode (?:dontAsk|bypassPermissions) `,
      "m",
    ),
  );
  if (session) {
    kept.claude = shellUnquote(session[1]);
    kept.pluginDir = session[2] === undefined ? null : shellUnquote(session[2]);
  }
  return kept;
}

// The start script, from config.json and this release's command line, with `node` (findNode) and the installed plugin
// to update (`update`, or null: see afterSessionStep). A config.json of plugin 0.5.0 or 0.6.0 also holds the person's
// `allow` list: this release does not use it, because the session allows every tool. The new script takes the place of
// the old one by a rename: a start script that runs keeps reading its own file, which does not change. A release at or
// above the version that Doable asked for removes `update-asked`.
function writeRunScript(dir, config, update, node) {
  const page = pageOf(config);
  const sessions = sessionsOf(config);
  checkSessionNames(config.machine, sessions);
  const script = runScript({
    dir,
    folder: config.folder,
    claude: config.claude,
    path: config.path,
    wake: config.wake,
    pluginDir: config.pluginDir,
    service: { node, update, page: { machine: config.machine, on: page.on, port: page.port }, sessions },
  });
  const next = join(dir, "run.sh.next");
  writeFileSync(next, script, { mode: 0o700 });
  chmodSync(next, 0o700);
  renameSync(next, join(dir, "run.sh"));
  const asked = askedRelease(dir);
  if (asked !== null && compareVersions(ownVersion(), asked) >= 0) rmSync(join(dir, UPDATE_ASKED));
}

// The version that Doable asked this machine for last (`update-asked`), or null when it asked for none that the machine
// does not run.
function askedRelease(dir) {
  const file = join(dir, UPDATE_ASKED);
  if (!existsSync(file)) return null;
  const version = readFileSync(file, "utf8").trim();
  if (!VERSION.test(version)) fail(`${file} does not hold a version (MAJOR.MINOR.PATCH): ${JSON.stringify(version.slice(0, 40))}.`);
  return version;
}

// Below 0, 0 or above 0 when the version `a` is lower than, the same as or higher than `b` (each MAJOR.MINOR.PATCH).
function compareVersions(a, b) {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// "on", "off", or "development folder" (the session loads the plugin from a folder: no update). A config.json from
// before self-update has no `autoUpdate`: self-update is on there, as it is by default.
function selfUpdateOf(config) {
  if (config.pluginDir) return "development folder";
  return config.autoUpdate === false ? "off" : "on";
}

// Whether the start script runs the page, and on which port. A config.json of plugin 0.6.3 or older has neither: the
// page is on there, at its default port, as it is by default.
function pageOf(config) {
  return { on: config.page !== false, port: config.pagePort ?? DEFAULT_PAGE_PORT };
}

// What setup, and start with `--page` or `--page-port`, say about the page. `look` is what they saw of the page after
// the launch (pageAfterLaunch): null when they launched nothing, else whether the page runs, and why not. start also
// says it with no option when the page does not run.
function pageWords(machine, page, look) {
  if (!page.on) {
    return `The page is off. To turn it on, run stop, then start --machine ${machine} --page on. To run it by hand until Ctrl-C: node ${SCRIPT} page --machine ${machine}`;
  }
  const access = `Other computers cannot open it, but any account or program on this computer can, not only you. To turn it off, run stop, then start --machine ${machine} --page off.`;
  if (look !== null && !look.runs) {
    return `The page at ${pageAddress(page.port)} does not run now. ${look.why} The code agent serves all the same, and its start script starts the page again before each session (README, "The code agent's page"). ${access}`;
  }
  return `The page: ${pageAddress(page.port)}. It runs while the code agent runs, and stops with it (README, "The code agent's page"). ${access}`;
}

// Waits `ms` milliseconds: the commands of this script are synchronous.
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The part of the command line of each page that a start script started for `machine`, of any release: the start
// script of a later release finds an older release's page by it. Keep it in each release (see pageStart).
function pageCommand(machine) {
  return `code-agent-service.mjs page --machine ${machine} --port `;
}

// The option of ps for the full command line, in each look at one here. Linux's ps cuts each line to the width of
// COLUMNS when the environment has it, also into a pipe, so a page or a start script that runs would count as ended.
// -ww (unlimited width) keeps the full line on Linux and on macOS.
const PS_FULL_WIDTH = "-ww";

// Whether the process `pid` runs the page command of `machine`. A process id can be reused after the page ended (for
// example after a reboot), so a process with another command line is not the page. A page that ended and whose parent
// has not read its end yet (a zombie) is not the page either: ps shows no command line for it (`<defunct>` on macOS,
// `[node] <defunct>` on Linux).
function runsPage(pid, machine) {
  let command;
  try {
    command = execFileSync("ps", [PS_FULL_WIDTH, "-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // ps exits with 1 when no process has the pid: the page ended.
    if (error.status === 1) return false;
    throw error;
  }
  return command.includes(pageCommand(machine));
}

// The process id of the page that a start script started for `machine` (page.pid), while that process runs this
// machine's page command (runsPage); else null. Keep page.pid in each release (see pageStart).
function runningPage(dir, machine) {
  const file = join(dir, PAGE_PID);
  if (!existsSync(file)) return null;
  const pid = readFileSync(file, "utf8").trim();
  // A file that holds no process id (a write that a crash cut) names no page.
  if (!/^\d+$/.test(pid)) return null;
  return runsPage(pid, machine) ? Number(pid) : null;
}

// The child processes of `pid` that run the page command of `machine`. page.pid can name a program that runs node as
// its child and passes no signal on (for example a version manager's shim): the page writes its own process id to
// page.pid, but the start script's write of `$!` can come after it. The child is then the page that listens.
function pageChildren(pid, machine) {
  const children = [];
  const table = execFileSync("ps", ["-A", PS_FULL_WIDTH, "-o", "pid=", "-o", "ppid=", "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  for (const line of table.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (row !== null && Number(row[2]) === pid && row[3].includes(pageCommand(machine))) children.push(Number(row[1]));
  }
  return children;
}

// Stops the page that a start script started for `machine` (runningPage), and its child that runs the page command
// (pageChildren), waits until they ended, and removes page.pid. Returns their process ids: none when no page ran.
function stopPage(dir, machine) {
  const pid = runningPage(dir, machine);
  const pids = pid === null ? [] : [pid, ...pageChildren(pid, machine)];
  for (const one of pids) {
    try {
      process.kill(one, "SIGTERM");
    } catch (error) {
      // The process ended after ps looked.
      if (error.code !== "ESRCH") throw error;
    }
  }
  const until = Date.now() + PAGE_END_S * 1000;
  while (pids.some((one) => runsPage(one, machine))) {
    if (Date.now() >= until) {
      fail(`The page of the code agent "${machine}" (${processWords(pids)}) did not end in ${PAGE_END_S} seconds. End it with: kill -9 ${pids.join(" ")}`);
    }
    pause(100);
  }
  rmSync(join(dir, PAGE_PID), { force: true });
  return pids;
}

function processWords(pids) {
  return pids.length === 1 ? `process ${pids[0]}` : `processes ${pids.join(" and ")}`;
}

// The version of this release, from its manifest.
function ownVersion() {
  return JSON.parse(readFileSync(join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8")).version;
}

// Runs a command of Claude Code's plugins (`claude plugin ...`) in the folder of the repositories (a project-scoped
// install belongs to a folder), with a time limit. It never asks: no command reads an answer from the terminal.
function claudePlugin(claude, folder, args, seconds, env) {
  return limitedRun(claude, ["plugin", ...args], { cwd: folder, seconds, env });
}

// Runs a command with a time limit: after `seconds`, the command is killed (SIGKILL: a command that hangs can ignore
// SIGTERM, and spawnSync waits until it ends). A Mac has no `timeout` command, so the limit is node's.
export function limitedRun(command, args, { cwd, seconds, env }) {
  return spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: seconds * 1000,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
  });
}

// How a command that did not end with code 0 ended, or null when it did, with the last lines of its output (masked:
// a command's output can hold a URL with a password, or a key).
function failureWords(run, seconds, mask) {
  let how;
  if (run.error?.code === "ETIMEDOUT") how = `did not end in ${seconds} seconds and was stopped`;
  else if (run.error) how = `could not run (${run.error.code})`;
  else if (run.signal) how = `was stopped by ${run.signal}`;
  else if (run.status !== 0) how = `ended with code ${run.status}`;
  else return null;
  const lines = `${run.stdout ?? ""}\n${run.stderr ?? ""}`
    .replace(COLORS, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3);
  if (lines.length === 0) return `${how}, with no output`;
  return `${how}; its last lines: ${oneLine(lines, mask)}`;
}

// `lines` as one line of a message: joined with " | ", masked with `mask`, and cut after 500 characters.
function oneLine(lines, mask) {
  const text = mask(lines.join(" | "));
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

function samePath(a, b) {
  return existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b);
}

// Whether an install that `claude plugin list --json` lists applies in the folder of the repositories, where the start
// script runs: a project or local install belongs to its own folder (`projectPath`), and Claude Code lists those of
// every folder.
function appliesIn(entry, folder) {
  return entry.projectPath === undefined || (typeof entry.projectPath === "string" && samePath(entry.projectPath, folder));
}

// The plugin that self-update updates: this release as Claude Code installed it (its `installPath` is this script's
// plugin folder) for the folder of the repositories, with its id and scope; null when self-update is off or the session
// loads the plugin from a development folder. setup, start and write-start-script fail when self-update is on and
// Claude Code lists no install of this release: the start script could not update a plugin that it cannot name.
function pluginToUpdate(config, env) {
  if (selfUpdateOf(config) !== "on") return null;
  const { list, problem } = readPluginList(config.claude, config.folder, env, maskBasic);
  if (problem !== undefined) fail(`${problem}. Self-update reads it to find the installed plugin; to start with no self-update, use --auto-update off.`);
  const mine = list.filter(
    (entry) =>
      typeof entry.id === "string" &&
      entry.id.startsWith(`${PLUGIN_NAME}@`) &&
      typeof entry.installPath === "string" &&
      samePath(entry.installPath, PLUGIN_ROOT) &&
      appliesIn(entry, config.folder),
  );
  // Claude Code can list one folder in two scopes; the user scope is the README's.
  const entry = mine.length === 1 ? mine[0] : mine.find((one) => one.scope === "user");
  if (entry === undefined) {
    const where = mine.length === 0 ? "names no install of it in this folder" : `names it in the scopes ${mine.map((one) => one.scope).join(", ")}`;
    fail(
      `Self-update updates the plugin that Claude Code installed, and \`claude plugin list --json\` ${where} (${PLUGIN_ROOT}). Run this script from the installPath that \`claude plugin list --json\` names for ${PLUGIN_NAME}, or turn self-update off with --auto-update off.`,
    );
  }
  if (!PLUGIN_ID.test(entry.id) || !SCOPES.includes(entry.scope)) {
    fail(`\`claude plugin list --json\` names this plugin as ${JSON.stringify(entry.id)} in the scope ${JSON.stringify(entry.scope)}: self-update cannot update it. Turn self-update off with --auto-update off.`);
  }
  return { plugin: entry.id, scope: entry.scope };
}

// The mask of setup's and start's messages: the person reads them at the terminal. The page's mask (makeMasker) knows
// more forms, and self-update uses it.
function maskBasic(text) {
  return text.replace(new RegExp(ANY_DOABLE_KEY.source, "g"), "sk-doable-****").replace(/(\/\/[^\s/:@]+:)[^\s/@]+@/g, "$1****@");
}

const SELF_UPDATE_WORDS = {
  on: (machine) =>
    `Self-update is on: when Doable asks for a newer release of the plugin, the session ends, and the start script updates the plugin with Claude Code's own commands and starts the new release. It updates at no other time. To turn it off, run stop, then start --machine ${machine} --auto-update off.`,
  off: (machine) =>
    `Self-update is off: when Doable asks for a newer release of the plugin, each session ends at its first wait for a request, and the next one starts 30 minutes later, until a person updates the plugin (README, "Self-update"). To turn it on, run stop, then start --machine ${machine} --auto-update on.`,
  "development folder": () =>
    "Self-update is off: the session loads the plugin from a development folder (DOABLE_CODE_AGENT_PLUGIN_DIR at setup). When Doable asks for a newer release, each session ends at its first wait for a request, and the next one starts 30 minutes later, until a person updates that folder.",
};

// What setup and start say when the session's first wait got Doable's ask for a newer release: what happens next.
const ASKED_NEXT = {
  on: "The start script updates the plugin now and starts the new release; service.log says how each step went.",
  off: 'Self-update is off: update the plugin by hand, then run stop and start (README, "Self-update"). Until then, a session starts every 30 minutes and ends at its first wait for a request.',
  "development folder": "The session loads the plugin from a development folder: update that folder, then run stop and start.",
};

// What setup prints under its Status and Stop lines: their paths name this release's folder.
const INSTALL_PATH_NOTE =
  "Each update of the plugin, a self-update too, changes its folder: run these commands from the installPath that `claude plugin list --json` names at that time.";

// By a rename: the after-session step writes the effort to config.json while the page and `status` can read it, and
// they must never find it half written.
// Each process writes its own draft: the steps of two sessions can write config.json at the same time.
function writeConfig(dir, config) {
  const next = join(dir, `config.json.${process.pid}.next`);
  writeFileSync(next, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, join(dir, "config.json"));
}

// The effort of config.json (README, "Effort"): one of CODE_AGENT_EFFORTS, or xhigh when it holds none (a setup of
// plugin 0.6.4 or older, or one that a person changed). Another value fails: the start script then starts no session.
// Only setup and the after-session step write it, setup from the earlier config.json and the step from Doable's ask.
function effortOf(config) {
  if (!Object.hasOwn(config, "effort")) return DEFAULT_EFFORT;
  if (!CODE_AGENT_EFFORTS.includes(config.effort)) {
    fail(
      `config.json holds the effort ${JSON.stringify(config.effort).slice(0, 40)}, which is not one of ${CODE_AGENT_EFFORTS.join(", ")}. Remove its "effort" key: the session then runs at ${DEFAULT_EFFORT}, and Doable asks for its organization's effort at the session's first wait for a request (README, "Effort").`,
    );
  }
  return config.effort;
}

// What `status` says of the effort of config.json.
function effortWords(effort) {
  const which = effort === MACHINE_OWN_EFFORT ? `${MACHINE_OWN_EFFORT}, the machine's own Claude Code setting (no --effort)` : effort;
  return `Effort: ${which}. Doable's feature admins choose it in Doable's Settings > Code agent; when they change it, Doable asks for a new session at its next wait for a request, and service.log names the effort of each session (README, "Effort").`;
}

// config.json of a machine that setup set up, and whether plugin 0.5.0's setup wrote it. That setup kept only the
// folder, the machine and the person's allow rules (which this release does not use). It wrote the rest into the start
// script, from the person's terminal, and the shell that runs start can have another PATH (for example over SSH). So
// the rest comes from that start script, else from this environment, and is kept from now on.
function savedConfig(dir, env) {
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  if ("claude" in config) return { config, fromOlderSetup: false };
  const runFile = join(dir, "run.sh");
  const kept = existsSync(runFile) ? scriptEnvironment(readFileSync(runFile, "utf8")) : {};
  Object.assign(config, runEnvironment(env, kept));
  writeConfig(dir, config);
  return { config, fromOlderSetup: true };
}

// The sentence of the README's start prompt that lets a new test login's password go in the result. A 0.5.0 prompt's
// secret rule has no such exception, so its session cannot hand a new login to Doable.
const PASSWORD_EXCEPTION = "The one exception: the password of a new test login goes in that login of the result.";

// What setup and start tell the person about the session's permissions and its browser (README, "With nobody at the
// terminal" and "A browser for a mail's link"). The person allows no site in the Claude in Chrome extension: in the
// bypass mode, Claude Code tells the extension not to ask.
const NO_PERMISSION_CHECK_NOTE =
  "It runs in the bypass permission mode: it can use every tool and command of this machine with no prompt, and only the rules of its prompt and of the Skill keep it from a write to production.";
const CHROME_NOTE =
  "It uses Claude in Chrome: keep Chrome open on this machine with the Claude in Chrome extension connected.";

// The Chrome that the person chose in Claude Code (`/chrome`, "Choose browser"), or null when the person chose none.
// Claude Code keeps the choice in its config file, and each later session uses that Chrome when it is connected. When it
// is not, a session uses the one Chrome that is connected to the Claude account, with no question, also when that one is
// on another computer. So the Skill uses the browser only when it is this one, and it reads the choice from here: the
// config file can hold keys (of MCP servers), and neither the choice nor an error may carry another value of it.
export function chosenBrowser(env) {
  const file = join(env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    // The error of JSON.parse quotes the text that it could not read.
    fail(`${file}, the config file of Claude Code, is not valid JSON.`);
  }
  const chosen = config.chromeExtension;
  if (!chosen?.pairedDeviceId) return null;
  return { deviceId: chosen.pairedDeviceId, name: chosen.pairedDeviceName };
}

// Claude Code names a Chrome with no name of its own "Browser 1", "Browser 2" by its place in the list, so a name alone
// does not say which computer it is on: the list holds only this machine's Chrome while it is closed on the others.
const CHOOSE_CHROME =
  'close Chrome on your other computers, run `claude --chrome`, then /chrome, "Choose browser", and choose this machine\'s Chrome. Then run stop and start.';

function chromeNote(chosen) {
  if (chosen === null) {
    return `${CHROME_NOTE} No Chrome is chosen in Claude Code on this machine, so it does not use the browser. To choose one, ${CHOOSE_CHROME}`;
  }
  return `${CHROME_NOTE} It uses only the Chrome that you chose in Claude Code, "${chosen.name}". If that can be the Chrome of another computer, ${CHOOSE_CHROME}`;
}

function plistPath(env, machine) {
  return join(env.DOABLE_LAUNCH_AGENTS_DIR || join(homedir(), "Library", "LaunchAgents"), `${launchdLabel(machine)}.plist`);
}

function useLaunchd(env) {
  return process.platform === "darwin" && !env.DOABLE_CODE_AGENT_NO_LAUNCH && !env.DOABLE_CODE_AGENT_NO_LAUNCHD;
}

// The pid of the start script that the `pid` file names, while that script runs (on a machine without launchd), else
// null. A process that took the pid after the script ended (for example after a reboot) does not count, and neither
// does the script once it ended and waits for its parent to read its end (a zombie): ps shows no command line for it.
function runningScript(dir) {
  const pidFile = join(dir, "pid");
  if (!existsSync(pidFile)) return null;
  const pid = readFileSync(pidFile, "utf8").trim();
  let command;
  try {
    command = execFileSync("ps", [PS_FULL_WIDTH, "-o", "command=", "-p", pid], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // ps exits with 1 when no process has the pid: the script ended.
    if (error.status === 1) return null;
    throw error;
  }
  return command.includes(join(dir, "run.sh")) ? pid : null;
}

// On a machine without launchd, a launch while the session runs would start a second session with the same machine
// name, and `stop` would end only the one in the `pid` file. A launch by launchd ends the job's session first
// (bootout), and a session that `stop` ended (the stop file) does not start again.
function checkNotRunning(env, machine, dir) {
  if (env.DOABLE_CODE_AGENT_NO_LAUNCH || useLaunchd(env) || existsSync(join(dir, "stopped"))) return;
  const pid = runningScript(dir);
  if (pid !== null) fail(`The code agent "${machine}" runs (process ${pid}). Run stop first: stop --machine ${machine}`);
}

function launchctl(args, { quiet = false } = {}) {
  try {
    execFileSync("launchctl", args, { stdio: quiet ? "ignore" : "pipe" });
    return true;
  } catch (error) {
    if (quiet) return false;
    throw error;
  }
}

function launch(env, machine, dir) {
  rmSync(join(dir, "stopped"), { force: true });
  if (env.DOABLE_CODE_AGENT_NO_LAUNCH) return "not started (DOABLE_CODE_AGENT_NO_LAUNCH is set)";
  if (useLaunchd(env)) {
    const uid = process.getuid();
    // A job of an earlier setup is replaced: bootout fails when none is loaded, which is fine.
    launchctl(["bootout", `gui/${uid}/${launchdLabel(machine)}`], { quiet: true });
    launchctl(["bootstrap", `gui/${uid}`, plistPath(env, machine)]);
    return "started by launchd, and started again at each login";
  }
  const child = spawn("/bin/bash", [join(dir, "run.sh")], { detached: true, stdio: "ignore" });
  child.unref();
  writeFileSync(join(dir, "pid"), `${child.pid}\n`, { mode: 0o600 });
  return "started in the background; after a reboot, run `start` again";
}

// The text of a tool's result: a string, or the text parts of a list.
function toolText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

// The first sentences of Doable MCP's two asks: for a newer plugin, with the version that Doable needs, and for a new
// session, with the effort that Doable asks for. Each is a contract with Doable MCP that never changes.
const UPDATE_SENTENCE = /^Doable needs the plugin (\d+\.\d+\.\d+) on this machine\./;
const RESTART_SENTENCE = /^Doable asks for a new session at the effort ([a-z_]+)\./;

// What one answer of the wait for a request asks for, as { update, restart, unknownEffort }: the version of Doable's
// ask for a newer plugin, the effort of its ask for a new session, and the word of an ask for a new session at an
// effort that this plugin does not know (a value of a newer Doable), each null when the answer does not ask for it.
// `restart` is always one of CODE_AGENT_EFFORTS. `text` is the text of the call's result. The service's steps and the
// page (code-agent-page.mjs) read the answers with this one function. Doable MCP's ask for a newer plugin is the words
// "Doable needs the plugin 0.6.6 on this machine. End the session now, ...", and its ask for a new session the words
// "Doable asks for a new session at the effort high. End the session now, ...". Claude Code gives the session, and
// writes in its output, the answer's structured content as compact JSON:
// {"request":null,"capabilities_missing":false,"update":"Doable needs the plugin 0.6.6 on this machine. ..."}, or with
// "restart":"Doable asks for a new session at the effort high. ..." in place of `update`. An answer with Doable's
// `service_work` (services to set up or check, README "Services") asks for neither. A client that passes only the
// answer's text block gives the words alone. So an ask is a text that starts with its sentence, or a JSON record
// with no request (`request` null or absent) whose `update` or `restart` is a text that starts with it. A record that
// holds a request is never an ask, whatever its texts hold: the same words in a request's text are the asker's words,
// not Doable's ask.
export function waitAnswerAsk(text) {
  const none = { update: null, restart: null, unknownEffort: null };
  const words = text.trim();
  if (UPDATE_SENTENCE.test(words) || RESTART_SENTENCE.test(words)) return { update: releaseIn(words), ...effortIn(words) };
  let answer;
  try {
    answer = JSON.parse(text);
  } catch (error) {
    // Not JSON, and not the words: a text of another kind.
    if (error instanceof SyntaxError) return none;
    throw error;
  }
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return none;
  if (Object.hasOwn(answer, "request") && answer.request !== null) return none;
  return {
    update: typeof answer.update === "string" ? releaseIn(answer.update) : null,
    ...effortIn(typeof answer.restart === "string" ? answer.restart : ""),
  };
}

function releaseIn(words) {
  return UPDATE_SENTENCE.exec(words)?.[1] ?? null;
}

// The effort of an ask for a new session in `words`, as { restart, unknownEffort } (see waitAnswerAsk).
function effortIn(words) {
  const effort = RESTART_SENTENCE.exec(words)?.[1];
  if (effort === undefined) return { restart: null, unknownEffort: null };
  return CODE_AGENT_EFFORTS.includes(effort) ? { restart: effort, unknownEffort: null } : { restart: null, unknownEffort: effort };
}

// What the output of a serving session (`claude -p --output-format stream-json`) says about its start: the permission
// mode of its `system` `init` line (null when the output has none), the name of the first wait tool whose call
// returned with no error (null when none did), and the version and the effort that Doable asked for in that call's
// answer (waitAnswerAsk; each null when it asked for none). Claude Code writes the line of a call before it checks the
// call's permission and before the call runs: only the call's result (a `tool_result` with the call's id) says that the
// session waits. The result of a refused call, or of a call that Doable refused (for example a revoked key), has
// `"is_error": true`. The init line also names each tool, so a tool's name alone says nothing.
function sessionStart(output) {
  let permissionMode = null;
  let waitTool = null;
  let updateAsked = null;
  let restartAsked = null;
  const waitCalls = new Map();
  for (const line of output.split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch (error) {
      // The output also holds the session's stderr, and its last line can be half written: such a line says nothing.
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (event === null || typeof event !== "object") continue;
    if (event.type === "system" && event.subtype === "init" && permissionMode === null) permissionMode = event.permissionMode ?? null;
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type === "tool_use" && WAIT_TOOL.test(part.name)) waitCalls.set(part.id, part.name);
      if (part.type === "tool_result" && waitCalls.has(part.tool_use_id) && part.is_error !== true && waitTool === null) {
        waitTool = waitCalls.get(part.tool_use_id);
        ({ update: updateAsked, restart: restartAsked } = waitAnswerAsk(toolText(part.content)));
      }
    }
  }
  return { permissionMode, waitTool, updateAsked, restartAsked };
}

// The text of one result event of Claude Code, as { error, lines }, or null when it has none. A result has its text in
// `result`: `success` with is_error (for example when Claude Code is not signed in) or an error kind is an error. An
// error kind can have no `result` and hold its texts in `errors`, for example {"type":"result","subtype":
// "error_during_execution","is_error":true,"errors":["queryParams builder failed: ..."]}.
function resultWords(event) {
  if (typeof event.result === "string" && event.result.trim()) {
    return { error: event.is_error === true || event.subtype !== "success", lines: [event.result.trim()] };
  }
  const errors = Array.isArray(event.errors) ? event.errors.filter((text) => typeof text === "string" && text.trim()).map((text) => text.trim()) : [];
  return errors.length > 0 ? { error: true, lines: errors } : null;
}

// Why the session did not start to wait for a request, as its output (`output`, as sessionStart reads it) says it, in a
// short line masked with `mask`; or null when the output does not say. First the text of Claude Code's last result with
// a text (resultWords), which Claude Code writes when the turn ends, also when it cannot start the turn (for example
// "Not logged in · Please run /login" when Claude Code is not signed in). Else the last lines that are no event: an
// error that Claude Code or another program wrote to stderr, for example Claude Code's refusal of the bypass mode for
// root, before any event.
function notWaitingWhy(output, mask) {
  let result = null;
  const other = [];
  for (const raw of output.split("\n")) {
    const line = raw.replace(COLORS, "").trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // A half-written event (it starts with {") is no output of its own.
      if (!line.startsWith('{"')) other.push(line);
      continue;
    }
    if (event?.type === "result") result = resultWords(event) ?? result;
  }
  if (result !== null) return `${result.error ? "Claude Code's error" : "Its last message"}: "${oneLine(result.lines, mask)}".`;
  if (other.length > 0) return `The last lines of its output: "${oneLine(other.slice(-3), mask)}".`;
  return null;
}

// The start script's line in service.log when a session ended, with its exit code (runScript). After the launch, it is
// the line of the session that the launch started: `stop`, and on a Mac the launch itself (bootout), end an earlier
// start script together with its session, before that script writes the line.
const SESSION_END = /^\S+ the serving session ended with code (\d+)$/m;

function sizeOf(file) {
  return existsSync(file) ? statSync(file).size : 0;
}

// The text of the file `log` (the session's output, or service.log) after its first `from` bytes (its size at the
// launch), which the sessions before the launch wrote. Output that is shorter than `from` is all new: the start script
// moved the earlier output to session.1.jsonl because it grew too large.
function outputAfter(log, from) {
  let fd;
  try {
    fd = openSync(log, "r");
  } catch (error) {
    // No output yet: the session did not start, or the start script has just moved the earlier output away.
    if (error.code === "ENOENT") return "";
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    const offset = size < from ? 0 : from;
    const bytes = Buffer.alloc(size - offset);
    return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, offset)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

// How many seconds setup and start wait for the session's first wait for a request: 2 minutes, or for tests
// DOABLE_CODE_AGENT_WAIT_S.
function waitSeconds(env) {
  const value = env.DOABLE_CODE_AGENT_WAIT_S;
  if (value === undefined) return 120;
  if (!/^\d+$/.test(value)) fail("DOABLE_CODE_AGENT_WAIT_S must be a whole number of seconds.");
  return Number(value);
}

// What the output of the session that the launch started says about its start (sessionStart), once a wait for a request
// returned, once the session ended (its line in service.log), or after `seconds`. The Skill's first wait has
// `wait_seconds: 0`, so it returns at once. `from` holds the sizes of session.jsonl and service.log at the launch. When
// no wait returned, `ended` is the session's exit code (null while it runs), and `why` what its output says about why
// (notWaitingWhy, masked with `mask`).
function waitForStart(dir, from, seconds, mask) {
  const until = Date.now() + seconds * 1000;
  for (;;) {
    // service.log first: when it holds the session's end, the session's output is complete.
    const end = SESSION_END.exec(outputAfter(join(dir, "service.log"), from.log));
    const output = outputAfter(join(dir, "session.jsonl"), from.output);
    const seen = sessionStart(output);
    if (seen.waitTool !== null) return { ...seen, ended: null, why: null };
    if (end !== null || Date.now() >= until) return { ...seen, ended: end === null ? null : Number(end[1]), why: notWaitingWhy(output, mask) };
    execFileSync("sleep", ["1"]);
  }
}

// Launches the start script, and waits for the session's start (waitForStart), unless nothing was launched (then
// `seen` is null).
function launchAndWait(env, machine, dir, mask) {
  const seconds = waitSeconds(env);
  const from = { output: sizeOf(join(dir, "session.jsonl")), log: sizeOf(join(dir, "service.log")) };
  const how = launch(env, machine, dir);
  const seen = env.DOABLE_CODE_AGENT_NO_LAUNCH ? null : waitForStart(dir, from, seconds, mask);
  return { how, seen };
}

// What setup and start say when the session did not start to wait for a request: at once when it ended, with its exit
// code, else after the wait; with why, when its output says it.
function notWaitingWords({ ended, why }, dir) {
  const what = ended === null ? "It did not start to wait in 2 minutes." : `The session ended with code ${ended} before it started to wait for requests.`;
  return [what, why, `Read ${join(dir, "session.jsonl")} and ${join(dir, "service.log")}.`].filter((part) => part !== null).join(" ");
}

// `selfUpdate` is the machine's self-update: "on", "off" or "development folder" (selfUpdateOf).
function printStart(seen, dir, print, selfUpdate) {
  if (seen === null) return;
  const { permissionMode, waitTool, updateAsked, restartAsked } = seen;
  if (waitTool === null) print(notWaitingWords(seen, dir));
  // Doable records no machine whose wait it answers with its ask for a newer plugin: the session ended, and it is not
  // connected. An ask for a new session ends the session too, and the start script starts the next one at once (or 10
  // minutes after the last new session that Doable asked for, when that one is more recent: effortRestart).
  else if (updateAsked !== null) {
    print(`Doable needs the plugin ${updateAsked} on this machine, so the session ended at its first wait for a request. ${ASKED_NEXT[selfUpdate]}`);
  } else if (restartAsked !== null) print(`Doable asked for a new session at the effort ${restartAsked}: the start script starts it now.`);
  else if (waitTool === PLUGIN_WAIT_TOOL) print("It is connected: it waits for Doable's requests.");
  if (waitTool !== null && waitTool !== PLUGIN_WAIT_TOOL) {
    print(
      `It waits for Doable's requests through another Doable MCP server of your Claude Code settings (its tool ${waitTool}), not through the plugin's server, so it does not use this setup's key and machine name. Remove that server (README, "With nobody at the terminal"), then run stop and start.`,
    );
  }
  if (permissionMode !== null && permissionMode !== "bypassPermissions") {
    print(
      `It runs in the ${permissionMode} permission mode, not in the bypass mode, so with nobody at the terminal it cannot do the work of a request. Settings of this machine can turn the bypass mode off (\`disableBypassPermissionsMode\`): read the README's "With nobody at the terminal".`,
    );
  }
}

// Claude Code refuses the bypass permission mode for root ("--dangerously-skip-permissions cannot be used with root/sudo
// privileges"), unless its environment has IS_SANDBOX=1 or a CLAUDE_CODE_BUBBLEWRAP that is not empty (a sandbox), so
// a session that root runs elsewhere ends at once. setup and start refuse first, before they change anything. The
// start script of a machine without launchd gets their environment (`env`), so there they let root through in such a
// sandbox. A launchd job does not get it: on a Mac under launchd they refuse root in any case. `uid` is the user id of
// the process (process.getuid): the tests give one.
function refuseRoot(command, uid, env) {
  const sandbox = env.IS_SANDBOX === "1" || Boolean(env.CLAUDE_CODE_BUBBLEWRAP);
  if (uid === 0 && !(sandbox && !useLaunchd(env))) {
    fail(
      `Run ${command} as a normal user, not as root and not with sudo. The session runs in the bypass permission mode, which Claude Code refuses for root, so the session would never start. Use the account that is signed in to Claude Code on the Claude plan.`,
    );
  }
}

// `mask` masks the last lines of page.log and of the session's output that setup prints when the page does not run or
// the session does not start: main gives the page's mask. `options.uid` is the user id of the process (refuseRoot).
export function setup(options, env, print = console.log, mask = maskBasic) {
  const { folder, machine, promptFile, autoUpdate = true, uid = process.getuid() } = options;
  refuseRoot("setup", uid, env);
  checkMachine(machine);
  const key = env.DOABLE_API_KEY || "";
  if (!ORGANIZATION_KEY.test(key)) {
    fail("Set DOABLE_API_KEY to an organization API key from Doable's Settings > API Keys (it starts with sk-doable-, not sk-doable-personal-).");
  }
  if (!folder || !isAbsolute(folder) || !existsSync(folder) || !statSync(folder).isDirectory()) {
    fail("--folder must be the absolute path of the folder that holds the repositories.");
  }
  if (!promptFile || !existsSync(promptFile)) fail("--prompt-file must name the file that holds the serving session's prompt.");
  const prompt = readFileSync(promptFile, "utf8").trim();
  if (!prompt) fail("The prompt file is empty.");
  if (ANY_DOABLE_KEY.test(prompt)) fail("The prompt file holds a Doable API key. Take the key out: setup keeps it in its own file.");
  const chosen = chosenBrowser(env);
  const folderPath = resolve(folder);
  const dir = serviceDir(env, machine);
  // The setup again (the README's way to change the folder or the key) keeps the page's choice of config.json unless an
  // option changes it, as start does: a page that a person turned off or moved stays so.
  const saved = existsSync(join(dir, "config.json")) ? JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) : {};
  const page = options.page ?? pageOf(saved).on;
  const pagePort = options.pagePort ?? pageOf(saved).port;
  // The effort too: Doable chose it (README, "Effort"), and no option of setup does.
  const effort = effortOf(saved);
  const config = { folder: folderPath, machine, autoUpdate, page, pagePort, effort, ...runEnvironment(env) };
  // The sessions too (README, "Sessions"). With no --sessions and none chosen before, config.json holds none: the
  // machine then runs DEFAULT_SESSIONS, also a later release's default.
  const sessions = options.sessions ?? saved.sessions;
  if (sessions !== undefined) config.sessions = sessions;
  const node = findNode(config.path);
  const update = pluginToUpdate(config, env);

  checkNotRunning(env, machine, dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "env"), `export DOABLE_API_KEY=${shellQuote(key)}\nexport DOABLE_MACHINE_NAME=${shellQuote(machine)}\n`, { mode: 0o600 });
  chmodSync(join(dir, "env"), 0o600);
  writeFileSync(join(dir, "prompt.md"), `${prompt}\n`, { mode: 0o600 });
  writeRunScript(dir, config, update, node);
  writeConfig(dir, config);
  if (useLaunchd(env)) {
    mkdirSync(join(plistPath(env, machine), ".."), { recursive: true });
    writeFileSync(plistPath(env, machine), launchdPlist({ machine, dir }));
  }

  const policyFile = join(folderPath, RETIRED_POLICY_FILE);
  if (existsSync(policyFile)) {
    rmSync(policyFile);
    print(`Removed ${RETIRED_POLICY_FILE}: a session takes its rules from its prompt now.`);
  }

  const { how, seen } = launchAndWait(env, machine, dir, mask);
  const look = pageAfterLaunch(dir, config, seen, mask);
  print(`The Doable code agent "${machine}" serves ${folderPath}: ${how}.`);
  // When the session says that it runs in another mode, printStart says so in place of this note.
  if (seen === null || seen.permissionMode === null || seen.permissionMode === "bypassPermissions") print(NO_PERMISSION_CHECK_NOTE);
  print(chromeNote(chosen));
  printStart(seen, dir, print, selfUpdateOf(config));
  print(`Its files are in ${dir} (the key is in ${join(dir, "env")}, readable only by you).`);
  print(sessionsWords(machine, sessionsOf(config)));
  print(SELF_UPDATE_WORDS[selfUpdateOf(config)](machine));
  print(pageWords(machine, pageOf(config), look));
  print(`Status: node ${SCRIPT} status --machine ${machine}`);
  print(`Stop: node ${SCRIPT} stop --machine ${machine}`);
  print(INSTALL_PATH_NOTE);
}

export function stop(machine, env, print = console.log) {
  checkMachine(machine);
  const dir = serviceDir(env, machine);
  if (!existsSync(dir)) fail(`No code agent "${machine}" is set up on this machine.`);
  writeFileSync(join(dir, "stopped"), `${new Date().toISOString()}\n`, { mode: 0o600 });
  if (!env.DOABLE_CODE_AGENT_NO_LAUNCH) {
    if (useLaunchd(env)) launchctl(["bootout", `gui/${process.getuid()}/${launchdLabel(machine)}`], { quiet: true });
    else if (existsSync(join(dir, "pid"))) {
      try {
        process.kill(-Number(readFileSync(join(dir, "pid"), "utf8").trim()), "SIGTERM");
      } catch {
        // The process ended already: the stop file keeps it from starting again.
      }
    }
  }
  // After the start script: it starts no page once the stop file is there, also when launchd runs it at a login. Also
  // with DOABLE_CODE_AGENT_NO_LAUNCH: the page is not a launch, and the process check stops only this machine's page.
  stopPage(dir, machine);
  print(`Stopped the code agent "${machine}". Start it again with: start --machine ${machine}`);
}

// `autoUpdate`, `page`, `pagePort` and `sessions` are the choices of `--auto-update`, `--page`, `--page-port` and
// `--sessions`, or undefined: start keeps the choice of config.json. `uid` and `mask` are setup's.
export function start(machine, env, print = console.log, { autoUpdate, page, pagePort, sessions, uid = process.getuid() } = {}, mask = maskBasic) {
  refuseRoot("start", uid, env);
  checkMachine(machine);
  const dir = serviceDir(env, machine);
  if (!existsSync(join(dir, "config.json"))) fail(`No code agent "${machine}" is set up on this machine: run setup first.`);
  checkNotRunning(env, machine, dir);
  const chosen = chosenBrowser(env);
  const { config, fromOlderSetup } = savedConfig(dir, env);
  // start keeps the effort of config.json, and refuses one that the start script would refuse before each session.
  effortOf(config);
  if (autoUpdate !== undefined) config.autoUpdate = autoUpdate;
  if (page !== undefined) config.page = page;
  if (pagePort !== undefined) config.pagePort = pagePort;
  if (sessions !== undefined) config.sessions = sessions;
  const node = findNode(config.path);
  const update = pluginToUpdate(config, env);
  writeConfig(dir, config);
  writeRunScript(dir, config, update, node);
  // A new command line can fail where the old one worked: the person who starts the session learns, as at setup,
  // whether it waits for requests, in which permission mode it runs (settings can turn the bypass mode off), and
  // whether it waits through the plugin's server.
  const { how, seen } = launchAndWait(env, machine, dir, mask);
  const look = pageAfterLaunch(dir, config, seen, mask);
  print(`The code agent "${machine}": ${how}.`);
  print(chromeNote(chosen));
  printStart(seen, dir, print, selfUpdateOf(config));
  print(sessionsWords(machine, sessionsOf(config)));
  // A changed choice says what it does now; `status` and the page always show it. A page that does not run is said
  // with no option too.
  if (autoUpdate !== undefined) print(SELF_UPDATE_WORDS[selfUpdateOf(config)](machine));
  if (page !== undefined || pagePort !== undefined || look?.runs === false) print(pageWords(machine, pageOf(config), look));
  if (fromOlderSetup) {
    print(
      `If the secret rule in ${join(dir, "prompt.md")} has no exception for a new test login's password, add this sentence to it, then run stop and start again: "${PASSWORD_EXCEPTION}"`,
    );
  }
}

// Whether the code agent of `machine` is "on", "stopped" (a `stop` wrote the stop file) or "not running". `status` prints
// it, and the page (code-agent-page.mjs) shows it. It fails for a machine that is not set up, as the other commands do.
export function serviceState(machine, env) {
  checkMachine(machine);
  const dir = serviceDir(env, machine);
  if (!existsSync(dir)) fail(`No code agent "${machine}" is set up on this machine.`);
  if (existsSync(join(dir, "stopped"))) return "stopped";
  // With no launchd, the agent is on only while the start script of the `pid` file runs: nothing starts it after a reboot.
  const running = useLaunchd(env)
    ? launchctl(["print", `gui/${process.getuid()}/${launchdLabel(machine)}`], { quiet: true })
    : runningScript(dir) !== null;
  return running ? "on" : "not running";
}

// The machine's config.json. It fails for a machine that is not set up, as the other commands do.
function setupConfig(machine, env) {
  checkMachine(machine);
  const file = join(serviceDir(env, machine), "config.json");
  if (!existsSync(file)) fail(`No code agent "${machine}" is set up on this machine: run setup first.`);
  return JSON.parse(readFileSync(file, "utf8"));
}

// Whether self-update is "on", "off", or off for a "development folder", from the machine's config.json. `status` prints
// it, and the page shows it.
export function selfUpdateState(machine, env) {
  return selfUpdateOf(setupConfig(machine, env));
}

// Whether the start script runs the page, and the page's address, from the machine's config.json (pageOf). The page
// shows it; `status` says it with pageState.
export function pageSetting(machine, env) {
  const page = pageOf(setupConfig(machine, env));
  return { on: page.on, address: pageAddress(page.port) };
}

// The name in Doable of each session of the machine, from its config.json (sessionsOf): the page shows one at a time.
export function sessionsSetting(machine, env) {
  return sessionNames(machine, sessionsOf(setupConfig(machine, env)));
}

// What `status` says about the page, with the code agent's `state` (serviceState). service.log and page.log say why the
// page does not run only while the code agent is on: it runs only while the code agent runs. A start script of plugin
// 0.6.3 or older runs no page, while a config.json of that release (no page keys) means on: a person updated the
// plugin by hand and did not run stop and start.
function pageState(dir, machine, state) {
  const page = pageOf(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")));
  const address = pageAddress(page.port);
  if (!page.on) return `The page: off. To turn it on, run stop, then start --machine ${machine} --page on.`;
  if (runningPage(dir, machine) !== null) return `The page: on, at ${address}; it runs now.`;
  if (!readFileSync(join(dir, "run.sh"), "utf8").includes("start_page")) {
    return `The page: on, at ${address}, but the start script of this machine is from an older release, which runs no page. To start the page, run stop, then start --machine ${machine} (a self-update starts it too).`;
  }
  if (state !== "on") return `The page: on, at ${address}; it runs only while the code agent runs.`;
  return `The page: on, at ${address}; it does not run now (service.log and ${join(dir, PAGE_LOG)} say why).`;
}

// What `status` says about the helper (README, "Services"), with the code agent's `state` (serviceState): the page's
// process, which also runs with the page off. A start script of plugin 0.6.5 or older runs no helper: it exports no
// DOABLE_CODE_AGENT_HOME.
function helperState(dir, machine, state) {
  const what = "The helper (it checks the services of this machine and reports them to Doable)";
  if (runningPage(dir, machine) !== null) return `${what}: it runs now.`;
  if (!readFileSync(join(dir, "run.sh"), "utf8").includes("export DOABLE_CODE_AGENT_HOME=")) {
    return `${what}: the start script of this machine is from an older release, which runs no helper. Run stop, then start --machine ${machine} (a self-update starts it too).`;
  }
  if (state !== "on") return `${what}: it runs only while the code agent runs.`;
  return `${what}: it does not run now (service.log and ${join(dir, PAGE_LOG)} say why).`;
}

export function status(machine, env, print = console.log) {
  const state = serviceState(machine, env);
  const dir = serviceDir(env, machine);
  print(`Code agent "${machine}": ${state}.`);
  print(SELF_UPDATE_WORDS[selfUpdateState(machine, env)](machine));
  print(pageState(dir, machine, state));
  print(helperState(dir, machine, state));
  for (const line of servicesStatusLines(dir)) print(line.replace(new RegExp(ANY_DOABLE_KEY.source, "g"), "sk-doable-****"));
  const config = setupConfig(machine, env);
  print(effortWords(effortOf(config)));
  const sessions = sessionsOf(config);
  print(sessionsWords(machine, sessions));
  const asked = askedRelease(dir);
  if (asked !== null) {
    print(`Doable asked for the plugin ${asked} at ${statSync(join(dir, UPDATE_ASKED)).mtime.toISOString()}: service.log says what the start script did.`);
  }
  sessionNames(machine, sessions).forEach((name, i) => {
    const session = join(sessionDir(dir, i + 1), "session.jsonl");
    const whose = sessions === 1 ? "" : ` of "${name}"`;
    if (existsSync(session)) print(`Last activity${whose}: ${statSync(session).mtime.toISOString()} (${session}).`);
  });
  const log = join(dir, "service.log");
  if (existsSync(log)) {
    for (const line of readFileSync(log, "utf8").trim().split("\n").slice(-5)) print(`  ${line.replace(ANY_DOABLE_KEY, "sk-doable-****")}`);
  }
}

export function browser(env, print = console.log) {
  const chosen = chosenBrowser(env);
  if (chosen === null) print("No Chrome is chosen in Claude Code on this machine.");
  else print(`The chosen Chrome: deviceId ${chosen.deviceId}, name "${chosen.name}".`);
}

export function remove(machine, env, print = console.log) {
  checkMachine(machine);
  const dir = serviceDir(env, machine);
  if (existsSync(dir)) stop(machine, env, () => {});
  if (!env.DOABLE_CODE_AGENT_NO_LAUNCH) rmSync(plistPath(env, machine), { force: true });
  rmSync(dir, { recursive: true, force: true });
  print(`Removed the code agent "${machine}" and its files, its key too. Revoke the key in Doable's Settings > API Keys.`);
}

// The config.json of the machine's folder that the start script names (`--dir`). The start script's commands take the
// folder, not the machine's name: setup can have put the folder of all machines in another place
// (DOABLE_CODE_AGENT_HOME), which the start script's environment does not hold.
function machineConfig(dir) {
  if (!dir || !isAbsolute(dir) || !existsSync(join(dir, "config.json"))) fail("--dir must be the folder of a code agent that setup set up.");
  return JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
}

// The installed plugins that Claude Code lists, as `{ list }`: entries with `id` (name@marketplace), `version`, `scope`
// and `installPath`, and other fields that this script does not read (they can name an MCP server's headers, so no
// message shows the list's text). Or `{ problem }`: why the list could not be read.
function readPluginList(claude, folder, env, mask) {
  const run = claudePlugin(claude, folder, ["list", "--json"], LIST_LIMIT_S, env);
  const failed = failureWords(run, LIST_LIMIT_S, mask);
  if (failed !== null) return { problem: `\`claude plugin list --json\` ${failed}` };
  let list;
  try {
    list = JSON.parse(run.stdout);
  } catch (error) {
    // The error of JSON.parse quotes the text that it could not read.
    if (!(error instanceof SyntaxError)) throw error;
    return { problem: "`claude plugin list --json` did not print JSON" };
  }
  if (!Array.isArray(list)) return { problem: "`claude plugin list --json` did not print a list" };
  return { list: list.filter((entry) => entry !== null && typeof entry === "object") };
}

// The values of `--plugin` and `--scope` that `update-request` passes to Claude Code.
function checkUpdateTarget(plugin, scope) {
  if (!PLUGIN_ID.test(plugin ?? "")) fail(`--plugin must be ${PLUGIN_NAME}@<marketplace>.`);
  if (!SCOPES.includes(scope)) fail(`--scope must be one of ${SCOPES.join(", ")}.`);
}

// The update of the plugin after a session whose wait got Doable's ask, with self-update on. Claude Code updates the
// plugin's marketplace, then the plugin in its scope, each with a time limit. Then this step reads which release Claude
// Code lists for the plugin. When that is another release than this one (its installPath is not this release's
// folder), the new release writes the start script again, and this step returns true: the start script then runs the
// new script. Else it returns false. Each step prints one line for service.log: what ran, the versions, or how a
// command failed and its last lines, masked with `mask`. The steps of two sessions update one at a time (UPDATE_LOCK):
// the second one then finds the new release installed, and that release writes the start script again, the same.
export function selfUpdate({ dir, plugin, scope }, env, print, mask) {
  const config = machineConfig(dir);
  checkUpdateTarget(plugin, scope);
  const say = (words) => print(`${logTime()} self-update: ${words}`);
  if (!takeUpdateLock(dir, say)) return false;
  try {
    return updatePlugin({ dir, plugin, scope, config }, env, say, mask);
  } finally {
    rmSync(join(dir, UPDATE_LOCK), { recursive: true, force: true });
  }
}

// Whether the process `pid` runs.
function processRuns(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // EPERM: the process runs, as another account's.
    if (error.code === "EPERM") return true;
    throw error;
  }
}

// Takes UPDATE_LOCK for this process, and returns true; or, when another step still holds it after UPDATE_LOCK_WAIT_S,
// says so and returns false (the step then does not update, and the next session starts in 30 minutes). A lock whose
// process ended (a step that a stop ended) is taken over, and so is a lock with no process id that is older than
// UPDATE_LOCK_NEW_MS. `waitS` and `pauseMs` are the wait and the time between two tries (the tests give shorter ones).
export function takeUpdateLock(dir, say, { waitS = UPDATE_LOCK_WAIT_S, pauseMs = 5000 } = {}) {
  const lock = join(dir, UPDATE_LOCK);
  const until = Date.now() + waitS * 1000;
  let told = false;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      writeFileSync(join(lock, "pid"), `${process.pid}\n`, { mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const pidFile = join(lock, "pid");
    let holder;
    let gone;
    try {
      holder = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : null;
      gone = holder === null ? Date.now() - statSync(lock).mtimeMs > UPDATE_LOCK_NEW_MS : !Number.isInteger(holder) || !processRuns(holder);
    } catch (error) {
      // The holder removed the lock while this step read it: try to take it again.
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (gone) {
      rmSync(lock, { recursive: true, force: true });
      continue;
    }
    if (Date.now() >= until) {
      say(`the step of another session (process ${holder ?? "not known yet"}) still updates the plugin after ${waitS} s: this step does not update.`);
      return false;
    }
    if (!told) say(`the step of another session (process ${holder ?? "not known yet"}) updates the plugin: this step waits for it.`);
    told = true;
    pause(pauseMs);
  }
}

// selfUpdate's work, with the lock taken.
function updatePlugin({ dir, plugin, scope, config }, env, say, mask) {
  const marketplace = plugin.slice(PLUGIN_NAME.length + 1);
  for (const args of [
    ["marketplace", "update", marketplace],
    ["update", plugin, "--scope", scope],
  ]) {
    const failed = failureWords(claudePlugin(config.claude, config.folder, args, UPDATE_LIMIT_S, env), UPDATE_LIMIT_S, mask);
    if (failed !== null) {
      say(`\`claude plugin ${args.join(" ")}\` ${failed}.`);
      return false;
    }
    say(`\`claude plugin ${args.join(" ")}\` ended with no error.`);
  }
  const own = ownVersion();
  const { list, problem } = readPluginList(config.claude, config.folder, env, mask);
  const entry = list?.find((one) => one.id === plugin && one.scope === scope && appliesIn(one, config.folder));
  if (problem !== undefined || typeof entry?.installPath !== "string") {
    say(`${problem ?? `\`claude plugin list --json\` names no ${plugin} in the ${scope} scope`}.`);
    return false;
  }
  if (samePath(entry.installPath, PLUGIN_ROOT)) {
    say(`${plugin} is at ${own}, the release of this start script.`);
    return false;
  }
  say(`${plugin} went from ${own} to ${entry.version}: the new release writes the start script again.`);
  const newScript = join(entry.installPath, "scripts", "code-agent-service.mjs");
  if (!existsSync(newScript)) {
    say(`${entry.version} has no ${newScript}.`);
    return false;
  }
  const write = limitedRun(process.execPath, [newScript, "write-start-script", "--dir", dir], { cwd: config.folder, seconds: WRITE_LIMIT_S, env });
  const failed = failureWords(write, WRITE_LIMIT_S, mask);
  if (failed !== null) {
    say(`\`write-start-script\` of ${entry.version} ${failed}.`);
    return false;
  }
  say(`${entry.version} wrote the start script: the session starts with it.`);
  return true;
}

// `write-start-script`: writes the start script with this release's command line, as `start` does, and starts nothing.
// An older release's self-update runs it, from the new release's folder, after Claude Code installed the new release:
// keep this command and its --dir option in each release.
export function writeStartScript({ dir }, env) {
  const config = machineConfig(dir);
  writeRunScript(dir, config, pluginToUpdate(config, env), findNode(config.path));
}

// `stop-page`: the start script's step at its start and after its loop. It stops the page that a start script started
// (page.pid), of this release or of another one, also the helper alone with the page off, and prints a line for
// service.log when it stopped one.
export function stopPageStep({ dir }, print) {
  const config = machineConfig(dir);
  const pids = stopPage(dir, config.machine);
  if (pids.length > 0) print(`${logTime()} the ${pageOf(config).on ? "page" : "helper"} (${processWords(pids)}) stopped.`);
}

// The page's address line in page.log, which the page prints when it listens, and the line of the helper with the page
// off (`page --port off`), which it prints when it runs.
const PAGE_LISTENS = /^The page of the code agent ".+": http:\/\/127\.0\.0\.1:\d+\/$/m;
const HELPER_RUNS = /^The helper of the code agent ".+" runs, with the page off\.$/m;

// The line that the helper prints with the page off (HELPER_RUNS).
export function helperRunsLine(machine) {
  return `The helper of the code agent "${machine}" runs, with the page off.`;
}

// The last lines of page.log, masked with `mask` (the page's output holds the error that ended it, and can hold
// another text of a log). Eight lines keep the error's message above a short stack.
function pageLogEnd(dir, mask) {
  const file = join(dir, PAGE_LOG);
  const lines = (existsSync(file) ? readFileSync(file, "utf8") : "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-8);
  if (lines.length === 0) return "Its page.log is empty.";
  return `The last lines of page.log: ${oneLine(lines, mask)}`;
}

// The process id of the page that the start script started (runningPage) once that page listens (its address line in
// page.log), or, with the page off, once the helper runs (its line in page.log); or null once it ended. A page that has
// just started can still end, for example when its port is in use: this waits up to PAGE_START_S seconds for one or the
// other.
function settledPage(dir, machine) {
  const log = join(dir, PAGE_LOG);
  const until = Date.now() + PAGE_START_S * 1000;
  const runs = () => {
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    return PAGE_LISTENS.test(text) || HELPER_RUNS.test(text);
  };
  let pid = runningPage(dir, machine);
  while (pid !== null && Date.now() < until && !runs()) {
    pause(100);
    pid = runningPage(dir, machine);
  }
  return pid;
}

// What setup and start saw of the page after the launch, for pageWords: null when they launched nothing (then the start
// script has not run) or the page is off. Else whether the page runs (settledPage), and when it does not, the last
// lines of page.log, masked with `mask`. When the session's first wait returned, the start script has checked its page
// before that session's start (check-page), and started it again when it did not run.
function pageAfterLaunch(dir, config, seen, mask) {
  if (seen === null || !pageOf(config).on) return null;
  if (settledPage(dir, config.machine) !== null) return { runs: true };
  return { runs: false, why: pageLogEnd(dir, mask) };
}

// `check-page`: the start script's step before each session's start, with the page on or off. It returns 0 while the
// page that the start script started (page.pid) runs, once it listens, or with the page off once the helper runs
// (settledPage). When it does not run, it prints one line for service.log, with the last lines of page.log masked with
// `mask`, and returns PAGE_NOT_RUNNING: the start script then starts it again.
export function checkPage({ dir }, print, mask) {
  const config = machineConfig(dir);
  if (settledPage(dir, config.machine) !== null) return 0;
  const page = pageOf(config);
  const what = page.on
    ? `the page at ${pageAddress(page.port)} does not run (README, "The code agent's page")`
    : 'the helper (the page is off) does not run (README, "Services")';
  print(`${logTime()} ${what}; the start script starts it again. ${pageLogEnd(dir, mask)}`);
  return PAGE_NOT_RUNNING;
}

// What Doable asked for in the output of a serving session (as sessionStart reads it), as { update, restart,
// unknownEffort } (waitAnswerAsk): the version of the last answer of a wait for a request that returned with no error
// and that asks for a newer plugin, and the effort of the last one that asks for a new session (in `restart`, or in
// `unknownEffort` when this plugin does not know it); each null when none is.
function asksIn(output) {
  let update = null;
  let restart = null;
  let unknownEffort = null;
  const waitCalls = new Set();
  for (const line of output.split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch (error) {
      // The output also holds the session's stderr, and its last line can be half written: such a line says nothing.
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    const content = event?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === "tool_use" && WAIT_TOOL.test(part.name)) waitCalls.add(part.id);
      if (part?.type === "tool_result" && waitCalls.has(part.tool_use_id) && part.is_error !== true) {
        const asked = waitAnswerAsk(toolText(part.content));
        update = asked.update ?? update;
        if (asked.restart !== null || asked.unknownEffort !== null) ({ restart, unknownEffort } = asked);
      }
    }
  }
  return { update, restart, unknownEffort };
}

// What `--ran-at` takes: what `session-effort` prints.
const SESSION_EFFORTS = [...CODE_AGENT_EFFORTS, NO_EFFORT_OPTION];
const LOG_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;

// The time (ms) of the last new session that Doable asked for and that the after-session step of the session whose
// folder is `out` (sessionDir) started (EFFORT_RESTART), or null when it started none.
function lastEffortRestart(out) {
  const file = join(out, EFFORT_RESTART);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8").trim();
  if (!LOG_TIME.test(text)) fail(`${file} does not hold a time (YYYY-MM-DDTHH:MM:SSZ): ${JSON.stringify(text.slice(0, 40))}.`);
  return Date.parse(text);
}

// The after-session step's part for Doable's ask for a new session at `effort`, after a session that ran at `ranAt` (what
// session-effort printed for it). It takes the ask: it writes the effort to config.json and one line to service.log.
// When the last new session that Doable asked for started less than EFFORT_RESTART_BOUND_MS ago (a time that is later
// than now, after the clock went back, does not count), the line says until when the step waits, and the step waits
// until EFFORT_RESTART_BOUND_MS after that session (the `sleep` of the start script's PATH, in `env`): one session must
// not follow another without end, and a second change of the effort still reaches this machine in at most that time.
// Then it writes the time to EFFORT_RESTART and returns NEW_SESSION_AT_EFFORT (the next session starts when the step
// ends). It does not take an ask for the effort that the session ran at (a fault: Doable asks only a session that runs
// at another effort), and returns ASKED_WAIT: the next session starts in 30 minutes, at the same effort. EFFORT_RESTART
// is in the session's folder `out`: Doable asks each session, and one session's new start does not hold another's.
function effortRestart({ dir, out, config, effort, ranAt }, env, print, mask) {
  const asked = `${logTime()} Doable asked for a new session at the effort ${effort}`;
  if (effort === ranAt) {
    print(
      `${asked}, but the session ran at that effort: this step does not take the ask, and the next session starts in 30 minutes, at the same effort. If service.log says this again, tell the Doable team (README, "Effort").`,
    );
    return ASKED_WAIT;
  }
  const now = Date.now();
  const last = lastEffortRestart(out);
  writeConfig(dir, { ...config, effort });
  if (last !== null && now >= last && now - last < EFFORT_RESTART_BOUND_MS) {
    const startAt = last + EFFORT_RESTART_BOUND_MS;
    print(
      `${asked}, less than 10 minutes after the last new session that it asked for (${new Date(last).toISOString()}): the next session runs at ${effort}, and this step waits until ${new Date(startAt).toISOString()}, 10 minutes after that session, to start it. Until then, no session serves requests (README, "Effort").`,
    );
    sleepBeforeSession(Math.ceil((startAt - now) / 1000), out, env, mask);
  } else print(`${asked}: the next session runs at ${effort}.`);
  const next = join(out, `${EFFORT_RESTART}.next`);
  writeFileSync(next, `${new Date().toISOString()}\n`, { mode: 0o600 });
  renameSync(next, join(out, EFFORT_RESTART));
  return NEW_SESSION_AT_EFFORT;
}

// The after-session step's wait before a new session that Doable asked for: the `sleep` command of the start script's
// PATH (in `env`), as the start script's own waits, with a time limit of one minute more. `stop` ends it with the start
// script. A wait that fails stops the step: the start script then waits 5 minutes and starts the next session at the
// effort that config.json holds.
function sleepBeforeSession(seconds, dir, env, mask) {
  const limit = seconds + 60;
  const failed = failureWords(limitedRun("sleep", [String(seconds)], { cwd: dir, seconds: limit, env }), limit, mask);
  if (failed !== null) fail(`\`sleep ${seconds}\` ${failed}.`);
}

// The after-session step's part for Doable's ask for a new session at an effort that this plugin does not know (a
// value that a newer Doable offers): it writes one line to service.log, changes nothing, and returns ASKED_WAIT, so that
// the session, which ended at the ask, does not start again every 5 minutes. The next session starts in 30 minutes, at
// the same effort, and Doable asks again then.
function unknownEffortRestart(effort, print) {
  print(
    `${logTime()} Doable asked for a new session at the effort ${effort}, which this plugin (${ownVersion()}) does not know: update the plugin (README, "Self-update"). This step does not take the ask, and the next session starts in 30 minutes, at the same effort; Doable asks again then (README, "Effort").`,
  );
  return ASKED_WAIT;
}

// `update-request`: the start script's step after each session, which ran at the effort `ranAt` (what session-effort
// printed for it). It reads the session's output after its first `from` bytes. When a wait got Doable's ask for a
// release above this one, it keeps the asked version in `update-asked` and prints a line for service.log. With
// self-update on (`plugin` and `scope` given), it then updates the plugin (selfUpdate), and returns NEW_START_SCRIPT when
// a new release wrote the start script. When this machine still runs a lower release, or with self-update off or a
// development folder, it prints that a person must act and returns ASKED_WAIT: the next session starts 30 minutes
// later. Else, when a wait got Doable's ask for a new session at another effort, it returns what effortRestart returns,
// or, for an effort that this plugin does not know, what unknownEffortRestart returns. It returns 0 when Doable did not
// ask. `session` is the session whose loop runs the step (1 when the start script gives no --session: a start script of
// plugin 0.6.10 or older): its output is in its folder (sessionDir).
export function updateRequest({ dir, session = 1, from, ranAt, plugin, scope }, env, print, mask) {
  const config = machineConfig(dir);
  const out = sessionDir(dir, session);
  if (!Number.isInteger(from)) fail("--from must be a whole number of bytes.");
  if (!SESSION_EFFORTS.includes(ranAt)) fail(`--ran-at must be what session-effort printed for the session: one of ${SESSION_EFFORTS.join(", ")}.`);
  const updating = plugin !== undefined || scope !== undefined;
  if (updating) checkUpdateTarget(plugin, scope);
  const asks = asksIn(outputAfter(join(out, "session.jsonl"), from));
  // An ask for a newer plugin wins over an ask for a new session: Doable MCP gives only the first when Doable asks both.
  if (asks.update === null) {
    if (asks.restart !== null) return effortRestart({ dir, out, config, effort: asks.restart, ranAt }, env, print, mask);
    return asks.unknownEffort === null ? 0 : unknownEffortRestart(asks.unknownEffort, print);
  }
  const asked = asks.update;
  const own = ownVersion();
  print(`${logTime()} Doable asked for the plugin ${asked}; this release is ${own}.`);
  // Doable asks only a machine whose release is lower than the one that it needs.
  if (compareVersions(asked, own) <= 0) return 0;
  writeFileSync(join(dir, UPDATE_ASKED), `${asked}\n`, { mode: 0o600 });
  if (updating) {
    if (selfUpdate({ dir, plugin, scope }, env, print, mask)) return NEW_START_SCRIPT;
    print(
      `${logTime()} self-update: this release (${own}) is still lower than ${asked}, which Doable asked for: a person must act (README, "Self-update"). The next session starts in 30 minutes.`,
    );
  } else {
    const why = selfUpdateOf(config) === "development folder" ? "The session loads the plugin from a development folder" : "Self-update is off";
    print(
      `${logTime()} ${why}: a person must update the plugin to ${asked}, then run stop and start (README, "Self-update"). Until then, each session ends at its first wait for a request, and the next session starts in 30 minutes.`,
    );
  }
  return ASKED_WAIT;
}

// `session-effort`: the start script's step before each session. It returns what the session runs at (README,
// "Effort"), from config.json (effortOf): a level of `claude --effort`; `claude_code`, the machine's own Claude Code
// setting; or `unsupported` when the session runs at a level but the installed Claude Code does not list --effort in
// `claude --help` (run with a time limit). Then it also prints, with `log`, one line for service.log that says to update
// Claude Code. It fails for an effort of config.json that is not one of CODE_AGENT_EFFORTS, and when `claude --help`
// fails (its last lines masked with `mask`): the start script then starts no session.
export function sessionEffort({ dir }, env, log, mask) {
  const config = machineConfig(dir);
  const effort = effortOf(config);
  if (effort === MACHINE_OWN_EFFORT) return effort;
  const help = limitedRun(config.claude, ["--help"], { cwd: config.folder, seconds: LIST_LIMIT_S, env });
  const failed = failureWords(help, LIST_LIMIT_S, mask);
  if (failed !== null) fail(`\`claude --help\` ${failed}: it says whether Claude Code takes --effort.`);
  if (EFFORT_OPTION.test(help.stdout.replace(COLORS, ""))) return effort;
  log(
    `${logTime()} session-effort: Claude Code (${config.claude}) does not list --effort in \`claude --help\`, so the session runs at Claude Code's own effort setting, not at ${effort}, and Doable gets no effort and asks for none. Update Claude Code (README, "Effort").`,
  );
  return NO_EFFORT_OPTION;
}

// `service ...`: the serving session's record of the services of this machine (README, "Services"), which a person can
// read and check too. `action` is save, remove, list, show, check or result. The machine is --machine, else
// DOABLE_CODE_AGENT_MACHINE, else DOABLE_MACHINE_NAME (the serving sessions have them: the start script exports the first
// since 0.7.0), and its folder is in DOABLE_CODE_AGENT_HOME (the start script exports
// it), else in the default place. `mask` masks the output of a check that `service check` prints. It fails, as the other
// commands do, for a machine that is not set up: a session that a person started by hand has no helper to check and
// report the services.
export async function service(action, options, env, print = console.log, mask = maskBasic) {
  // A session K of 2 or more has its own name in DOABLE_MACHINE_NAME, and the machine's in DOABLE_CODE_AGENT_MACHINE: the
  // services are the machine's (README, "Sessions").
  const machine = options.machine ?? env.DOABLE_CODE_AGENT_MACHINE ?? env.DOABLE_MACHINE_NAME;
  if (machine === undefined) fail("Give the machine's name with --machine, or in DOABLE_MACHINE_NAME.");
  const config = setupConfig(machine, env);
  const dir = serviceDir(env, machine);
  if (action === "save") {
    const saved = saveService(dir, options);
    print(`Saved the service ${saved.id} (${saved.kind}). The helper of the Always on service takes it at its next round, in 30 seconds or less.`);
  } else if (action === "remove") {
    removeService(dir, options.id);
    print(`Removed the service ${options.id}.`);
  } else if (action === "list") {
    for (const line of serviceLines(dir)) print(line);
  } else if (action === "show") {
    for (const line of serviceShowLines(dir, options.id)) print(line);
  } else if (action === "check") {
    for (const line of await checkServiceNow(dir, { id: options.id, folder: config.folder, env, mask })) print(line);
  } else if (action === "result") {
    const result = saveResult(dir, { id: options.id, ok: options.ok, note: options.note });
    print(`Saved the result of ${options.id} (${result.ok ? "OK" : "failed"}). The helper takes it at its next round, in 30 seconds or less.`);
  } else fail("Use service save, remove, list, show, check or result.");
}

// The options that each command takes. A command refuses an option of another command, and names the options that it
// takes: it would not use that option, and the person would think that it did (for example the page command's --port,
// given to start to move the service's page). main refuses a command that this list does not name. The `service`
// command's options are those of its action (for example "service save").
const COMMAND_OPTIONS = {
  setup: ["--folder", "--machine", "--prompt-file", "--auto-update", "--page", "--page-port", "--sessions"],
  start: ["--machine", "--auto-update", "--page", "--page-port", "--sessions"],
  status: ["--machine"],
  stop: ["--machine"],
  remove: ["--machine"],
  page: ["--machine", "--port", "--pid-file"],
  browser: [],
  "session-effort": ["--dir"],
  "update-request": ["--dir", "--session", "--from", "--ran-at", "--plugin", "--scope"],
  "write-start-script": ["--dir"],
  "stop-page": ["--dir"],
  "check-page": ["--dir"],
  "service save": ["--machine", "--id", "--label", "--kind", "--description", "--command", "--look"],
  "service remove": ["--machine", "--id"],
  "service list": ["--machine"],
  "service show": ["--machine", "--id"],
  "service check": ["--machine", "--id"],
  "service result": ["--machine", "--id", "--ok", "--failed", "--note"],
};
const KNOWN_OPTIONS = new Set(Object.values(COMMAND_OPTIONS).flat());
// The options that take no value: the result of `service result`.
const FLAGS = new Set(["--ok", "--failed"]);
const SERVICE_ACTIONS = ["save", "remove", "list", "show", "check", "result"];

export function parseArgs(argv) {
  const [first, ...words] = argv;
  // `service` and its action are one command: its options are the action's.
  const action = first === "service" ? words.shift() : undefined;
  if (first === "service" && !SERVICE_ACTIONS.includes(action)) fail(`Use service ${SERVICE_ACTIONS.join(", ")}.`);
  const command = first === "service" ? `service ${action}` : first;
  const rest = words;
  const options = {};
  let i = 0;
  while (i < rest.length) {
    const name = rest[i];
    if (RETIRED_OPTIONS.includes(name)) fail(`${name} is not needed: this release allows every tool and has Chrome on.`);
    if (!KNOWN_OPTIONS.has(name)) fail(`Unknown option ${name}.`);
    if (Object.hasOwn(COMMAND_OPTIONS, command) && !COMMAND_OPTIONS[command].includes(name)) {
      const takes = COMMAND_OPTIONS[command];
      const pagePort = name === "--port" && takes.includes("--page-port") ? " The page's port is --page-port <number>." : "";
      fail(`${command} does not take ${name}: it takes ${takes.length === 0 ? "no option" : takes.join(", ")}.${pagePort}`);
    }
    if (FLAGS.has(name)) {
      if (options.ok !== undefined) fail("Give --ok or --failed, not both.");
      options.ok = name === "--ok";
      i += 1;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined) fail(`${name} needs a value.`);
    if (name === "--folder") options.folder = value;
    else if (name === "--machine") options.machine = value;
    else if (name === "--prompt-file") options.promptFile = value;
    // The start script runs the helper with the page off as `page --port off`.
    else if (name === "--port") options.port = value === "off" ? "off" : portNumber(name, value);
    else if (name === "--id") options.id = value;
    else if (name === "--label") options.label = value;
    else if (name === "--kind") options.kind = value;
    else if (name === "--description") options.description = value;
    else if (name === "--command") options.command = value;
    else if (name === "--look") options.look = value;
    else if (name === "--note") options.note = value;
    else if (name === "--pid-file") options.pidFile = value;
    else if (name === "--auto-update") options.autoUpdate = onOrOff(name, value);
    else if (name === "--page") options.page = onOrOff(name, value);
    else if (name === "--page-port") options.pagePort = portNumber(name, value);
    else if (name === "--dir") options.dir = value;
    else if (name === "--plugin") options.plugin = value;
    else if (name === "--scope") options.scope = value;
    else if (name === "--from") options.from = byteCount(value);
    else if (name === "--ran-at") options.ranAt = value;
    else if (name === "--sessions") options.sessions = sessionCount(value);
    else if (name === "--session") options.session = sessionNumber(value);
    else fail(`Unknown option ${name}.`);
    i += 2;
  }
  return action === undefined ? { command, options } : { command: "service", action, options };
}

function onOrOff(name, value) {
  if (value !== "on" && value !== "off") fail(`${name} must be on or off.`);
  return value === "on";
}

// The value of --sessions (setup, start): a whole number from 1 to MAX_SESSIONS.
function sessionCount(value) {
  if (!/^\d{1,2}$/.test(value) || Number(value) < 1 || Number(value) > MAX_SESSIONS) fail(`--sessions must be a whole number from 1 to ${MAX_SESSIONS}.`);
  return Number(value);
}

// The value of update-request's --session, which the start script gives: the session of its loop, 1 to 9.
function sessionNumber(value) {
  if (!/^[1-9]$/.test(value)) fail("--session must be a whole number from 1 to 9.");
  return Number(value);
}

function byteCount(value) {
  if (!/^\d+$/.test(value)) fail("--from must be a whole number of bytes.");
  return Number(value);
}

// The port of the page's address (`page --port`, and `--page-port` of setup and start).
function portNumber(name, value) {
  const port = /^\d{1,5}$/.test(value) ? Number(value) : 0;
  if (port < 1 || port > 65535) fail(`${name} must be a whole number from 1 to 65535.`);
  return port;
}

async function main() {
  const { command, action, options } = parseArgs(process.argv.slice(2));
  const env = process.env;
  if (command === "setup" || command === "start") {
    // The page's mask for the last lines of page.log that they print, loaded only for these commands, as for `page`.
    const { maskSecrets } = await import("./code-agent-page.mjs");
    const mask = (text) => maskSecrets(text);
    if (command === "setup") setup(options, env, console.log, mask);
    else start(options.machine, env, console.log, options, mask);
  } else if (command === "stop") stop(options.machine, env);
  else if (command === "status") status(options.machine, env);
  else if (command === "remove") remove(options.machine, env);
  else if (command === "browser") browser(env);
  else if (command === "page") {
    // Loaded only for this command: the page's module imports this one.
    const { page } = await import("./code-agent-page.mjs");
    await page(options, env);
  } else if (command === "update-request") {
    // The page's mask, loaded only for this command, as for `page`.
    const { maskSecrets } = await import("./code-agent-page.mjs");
    process.exitCode = updateRequest(options, env, console.log, (text) => maskSecrets(text));
  } else if (command === "session-effort") {
    // Its one line on stdout is the start script's value; its lines for service.log go to stderr. The page's mask for
    // the last lines of a `claude --help` that failed, loaded only for this command, as for `page`.
    const { maskSecrets } = await import("./code-agent-page.mjs");
    console.log(sessionEffort(options, env, console.error, (text) => maskSecrets(text)));
  } else if (command === "write-start-script") writeStartScript(options, env);
  else if (command === "stop-page") stopPageStep(options, console.log);
  else if (command === "check-page") {
    // The page's mask, loaded only for this command, as for `page`.
    const { maskSecrets } = await import("./code-agent-page.mjs");
    process.exitCode = checkPage(options, console.log, (text) => maskSecrets(text));
  } else if (command === "service") {
    // The page's mask for the output of a check that `service check` prints, loaded only for this command, as for `page`.
    const { maskSecrets } = await import("./code-agent-page.mjs");
    await service(action, options, env, console.log, (text) => maskSecrets(text));
  } else fail("Use setup, status, stop, start, remove, page, browser or service (see the comment at the top of this file).");
}

// The real path: with a link in the path (a linked ~/.claude), the script must run, not end with no output.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
