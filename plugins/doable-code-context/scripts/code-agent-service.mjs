#!/usr/bin/env node

// Runs the Doable code agent in the background on this machine: one dispatcher (code-agent-dispatcher.mjs) that waits
// for Doable's requests under the machine's one name and starts one session of Claude Code for each request, in the
// bypass permission mode (no permission check) with Claude in Chrome. The start script runs the dispatcher and starts it
// again when it ends; it is kept awake on a Mac, and started at login by launchd on a Mac. The machine serves
// `sessions` requests at the same time (2 unless setup or start got `--sessions N`, or Doable's Settings > Context agent
// sets a number for the organization; README, "Sessions"): the dispatcher's slots. A person runs `setup` (the README's
// "Always on"), then `status`, `stop`, `start` and `remove`. `start` writes the start script again with the plugin
// release that runs it, so a plugin update, then `stop` and `start`, gives the machine the new release. Fixed code does
// these steps, not the model: they must be the same on every machine.
//
// Self-update (on unless setup or start got `--auto-update off`) runs only when Doable asks. Doable asks in the answer
// of the dispatcher's wait for a request (its `update`): the dispatcher then takes no new request, and when no session
// runs it updates the plugin with Claude Code's own commands (selfUpdate). When Claude Code installed a new release,
// that release writes the start script again (`write-start-script`), the dispatcher ends with NEW_START_SCRIPT, and the
// start script goes on in the new script. When the machine still runs a lower release than the asked one, or with
// self-update off or a development plugin folder, a line says that a person must act, and the next wait comes 30
// minutes later. The first start (setup, start) never updates.
//
// The effort of the sessions (README, "Effort") comes from Doable: its feature admins choose one for the organization in
// Doable's Settings > Context agent (xhigh unless they chose another). The dispatcher reads the effort of config.json
// (`sessionEffort`; xhigh when it holds none): a level of `claude --effort`, or `claude_code`, the machine's own Claude
// Code setting (no --effort). It passes it to each session and sends it with each call to Doable. When the
// organization's effort is another one, the answer of the next wait asks for it (its `restart`): the dispatcher writes it
// to config.json, and the next sessions run at it; no session ends.
//
// Usage:
//   DOABLE_API_KEY=... node code-agent-service.mjs setup --folder DIR --machine NAME --prompt-file FILE [--auto-update on|off] [--page on|off] [--page-port N] [--sessions N]
//   node code-agent-service.mjs start --machine NAME [--auto-update on|off] [--page on|off] [--page-port N] [--sessions N]
//   node code-agent-service.mjs status|stop|remove --machine NAME
//   node code-agent-service.mjs add-seat --machine NAME --name SEAT --config-dir DIR
//   node code-agent-service.mjs remove-seat --machine NAME --name SEAT
//   node code-agent-service.mjs page --machine NAME [--port N]
//   node code-agent-service.mjs browser
//   node code-agent-service.mjs service save|remove|list|show|check|result [--machine NAME] ...
// Each command refuses an option that it does not take (COMMAND_OPTIONS): for example the page command takes its port
// as --port, and setup and start take the page's port as --page-port. setup and start refuse to run as root, except in a
// sandbox on a machine without launchd (refuseRoot): Claude Code refuses the bypass permission mode for root.
// The start script runs these (DIR is the machine's folder; --plugin and --scope only with self-update on; N is the
// page's port, or `off` with the page off):
//   node code-agent-service.mjs dispatch --dir DIR [--plugin doable-code-context@MARKETPLACE --scope SCOPE]
//   node code-agent-service.mjs stop-page|check-page --dir DIR
//   node code-agent-service.mjs page --machine NAME --port N|off --pid-file DIR/page.pid
// The start script of plugin 0.7.0 ran its sessions in loops of its own, which also ran these after each session:
//   node code-agent-service.mjs session-effort --dir DIR
//   node code-agent-service.mjs update-request --dir DIR --session K --from BYTES --ran-at EFFORT [--plugin doable-code-context@MARKETPLACE --scope SCOPE]
//   node code-agent-service.mjs write-start-script --dir DIR
// They keep their command lines for this release: a 0.7.0 loop calls them while the machine moves to the dispatcher.
//
// `page` serves a page at http://127.0.0.1:N/ (N is 47615 unless --port gives another) that other computers cannot open
// (any account of this computer can): the serving sessions and the requests that they served, from their files on this
// computer (code-agent-page.mjs). The start script runs it next to the dispatcher (N is `--page-port`, else 47615),
// and starts it again when it ended; `stop` and `remove` stop it. With `--pid-file`, the page writes its own process id
// to that file, its messages name the service's steps, and its process is also the helper: it checks the services that
// the serving session recorded and reports their states to Doable (code-agent-service-checks.mjs, README "Services").
// With `--page off` at setup or start, the start script runs the same command with `--port off`: the helper alone, with
// no page. A person runs the page by hand, until Ctrl-C, for a machine with the page off or on another port: that page
// runs no helper. `browser` prints the Chrome that the person chose in Claude Code: the serving session runs it before it
// uses the browser (the Skill's "The browser").
//
// `add-seat` and `remove-seat` change the seats of the machine (README, "Seats"; code-agent-seats.mjs): the Claude
// logins of the organization's plan that its sessions run on. The machine's own login is the seat `default`; an added
// seat is the login of its own Claude config folder (DIR, where a person signed in with `CLAUDE_CONFIG_DIR=DIR claude
// auth login`). `add-seat` makes the seat match the default login: links to its files and folders, and a CLAUDE.md that
// imports its CLAUDE.md. The dispatcher spreads the sessions over the seats with room, and takes them from config.json
// at each tick, so they need no stop and start. Doable shows each seat's name (SEAT) to the organization's members and
// to the Doable team (Settings > Context agent), never its account.
//
// `service` is the serving session's record of the services of this machine (README, "Services"), in the machine's
// folder (DOABLE_CODE_AGENT_HOME, which the start script exports, else the default place); the machine is --machine,
// else DOABLE_CODE_AGENT_MACHINE (the machine's name, which the start script exports to each session), else
// DOABLE_MACHINE_NAME:
//   service save --id ID --label TEXT --kind script|agent|none [--description TEXT] [--command TEXT | --look TEXT]
//   service remove|show|check --id ID
//   service list
//   service result --id ID --ok|--failed [--note TEXT] [--request ID]
// `--request` (only with --failed) is the id of the request (CA-...) that the failed service blocked: Doable tells the
// Doable team when that request is a chat's and the service is a key service.
//
// The serving session can use every tool with no permission check, and Claude in Chrome, so that it can open a page in
// this machine's Chrome, for example the link of a sign-up mail from the request's test inbox. Only the rules of its
// prompt and of the Skill keep it from a write to production. It cannot load Doable MCP's `ask_context_agent` (or its
// old name `ask_code_agent`), with which a person's Claude Code asks a machine, under the plugin's server name or under
// `doable` (a user-scoped or project-scoped Doable MCP server of that name), so that the session cannot send a request
// to itself with it, nor wait_for_context_agent_request (or wait_for_code_agent_request) under either name: the
// dispatcher waits for the machine.
//
// For development, DOABLE_CODE_AGENT_PLUGIN_DIR at setup makes the sessions load the plugin from that folder
// (`claude --plugin-dir`) in place of the installed plugin, and the dispatcher and the helper call the Doable MCP of that
// folder's .mcp.json. For tests, DOABLE_CODE_AGENT_NO_LAUNCH writes the files and starts nothing,
// DOABLE_CODE_AGENT_NO_LAUNCHD starts the start script on a Mac as on a machine without launchd, and
// DOABLE_CODE_AGENT_WAIT_S sets how many seconds (a whole number) setup and start wait for the dispatcher's first wait
// and the first session's start. In the environment of the start script, DOABLE_CODE_AGENT_RESTART_WAIT_S takes the
// place of its wait of 5 minutes after a dispatcher that ended within a minute, and DOABLE_CODE_AGENT_NO_REPORT keeps
// the helper from sending its report.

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
  lstatSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_SEAT,
  DIFFER_WORDS,
  MAX_ADDED_SEATS,
  SEAT_NAME,
  addedSeatsOf,
  defaultConfigDir,
  differKinds,
  importLine,
  readTextOrNull,
  seatClaudeFile,
  seatFileChecks,
  seatFileDifferences,
  holdsPath,
  seatItemStates,
  seatItemsChangedAt,
  seatsOf,
  windowWords,
} from "./code-agent-seats.mjs";
import {
  ANY_DOABLE_KEY,
  checkServiceNow,
  logTime,
  readPlanUsage,
  readSignIn,
  removeService,
  saveResult,
  saveService,
  seatDifferences,
  seatStates,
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
// The plugin's Doable MCP server: the server that sends the key and the machine name of this setup (the env file) to
// Doable. In a session, Claude Code gives it the name `plugin:<plugin>:<key>` (in the `mcp_servers` of the session's
// init line), with its key in the plugin's .mcp.json (`doable`). A development folder (--plugin-dir) gives the same name:
// its plugin.json has the same plugin name. The prefix of the server's tool names is that name with each ":" as "_".
const PLUGIN_NAME = "doable-code-context";
export const PLUGIN_SERVER = `plugin:${PLUGIN_NAME}:doable`;
export const PLUGIN_TOOLS = `mcp__${PLUGIN_SERVER.replaceAll(":", "_")}__`;
// The tool that a session cannot load (README, "With nobody at the terminal"): the tool with which a person's Claude
// Code asks a machine. With it, the session could send a request to itself. It has one name for each server that gives
// it: the plugin's server, and a user-scoped or project-scoped server named `doable` (Doable MCP's README and the
// connection recovery of doable-connect add one). A name of a server that this machine does not have does nothing.
// Claude Code loads a server of the person's settings that has the plugin server's address in place of the plugin's
// server, whatever its name. The session then calls Doable with that server's key and headers, not with this setup's:
// the session then has no update_context_agent_request of the plugin's server, setup, start and the dispatcher say so,
// and the README says to remove such a server.
// Doable MCP gives each tool of the context agent under its name of plugin 0.10.0 and, for older releases, under its
// old name (`ask_code_agent`, `wait_for_code_agent_request`): a session blocks both names.
const ASKING_TOOL_NAMES = ["ask_context_agent", "ask_code_agent"];
const ASKING_TOOLS = ASKING_TOOL_NAMES.flatMap((name) => [`${PLUGIN_TOOLS}${name}`, `mcp__doable__${name}`]);
// The wait for a request of a Doable MCP server under any server name, and under the plugin's server. A session of the
// dispatcher cannot load it under either name: the dispatcher alone waits under the machine's name, and a second wait
// under that name would get the requests that the dispatcher holds. The output of a session of an older release names
// the old name.
const WAIT_TOOL_NAMES = ["wait_for_context_agent_request", "wait_for_code_agent_request"];
const WAIT_TOOL = /^mcp__.+__wait_for_(?:context|code)_agent_request$/;
const WAIT_TOOLS = WAIT_TOOL_NAMES.flatMap((name) => [`${PLUGIN_TOOLS}${name}`, `mcp__doable__${name}`]);
// The tools after --disallowedTools in a session's command line (code-agent-dispatcher.mjs).
export const SESSION_DISALLOWED_TOOLS = [...ASKING_TOOLS, ...WAIT_TOOLS];
// The tool that a session needs from the plugin's server: it reads the request and reports on it. A Doable MCP that
// gives this release no such tool is older than the release.
const PLUGIN_UPDATE_TOOL = `${PLUGIN_TOOLS}update_context_agent_request`;
// The options that this release refuses with the reason, because the session allows every tool and has Chrome on:
// `--allow`, the option of plugin 0.6.0's setup for its allow rules, and `--chrome`, which no released setup took (a
// draft of this release did), but which a person can give because Claude Code has an option of that name.
const RETIRED_OPTIONS = ["--allow", "--chrome"];
// The start script's wait before it starts again a dispatcher that ended within a minute (a dispatcher that ran longer
// starts again after 5 seconds), and after a new release's start script that is not valid bash.
const RESTART_WAIT_S = 300;
const ASKED_WAIT_S = 1800;
export const LOG_MAX_BYTES = 20 * 1024 * 1024;
// This script, and the plugin's folder above scripts/: for an installed plugin, the `installPath` that
// `claude plugin list --json` names.
const SCRIPT = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = resolve(dirname(SCRIPT), "..");
// The time limits of the commands of the self-update: a command that hangs (for example a git fetch with no answer)
// must not keep the machine from its next request.
const UPDATE_LIMIT_S = 300;
const LIST_LIMIT_S = 60;
const WRITE_LIMIT_S = 120;
// The exit code of the dispatcher, and of `update-request`, when a new release wrote the start script: the start script
// then runs the new one. The other codes of `update-request` that are not 0 (a step of plugin 0.7.0's loops): Doable
// asked for a release that this machine does not run or for a new session that this step does not take (the 0.7.0 loop
// waits 30 minutes), or Doable asked for a new session at another effort, which this step wrote to config.json (the
// loop starts the next session when the step ends: the step waits first when the last new session that Doable asked
// for is less than 10 minutes old).
export const NEW_START_SCRIPT = 3;
export const ASKED_WAIT = 4;
export const NEW_SESSION_AT_EFFORT = 6;
// The efforts at which Doable asks a machine's sessions to run, in Doable's order: the levels of `claude --effort`, and
// `claude_code`, the machine's own Claude Code setting (the session gets no --effort). Doable, Doable MCP and config.json
// use the same words.
export const CODE_AGENT_EFFORTS = ["low", "medium", "high", "xhigh", "max", "claude_code"];
export const MACHINE_OWN_EFFORT = "claude_code";
// The effort of a config.json with no `effort` (a setup of plugin 0.6.4 or older): Doable's default.
const DEFAULT_EFFORT = "xhigh";
// What `session-effort` gives when the installed Claude Code does not list --effort in `claude --help`: the session
// runs with no --effort, and Doable gets no effort.
export const NO_EFFORT_OPTION = "unsupported";
// How `claude --help` lists the option.
const EFFORT_OPTION = /^\s*--effort\b/m;
// The file in the machine's folder that holds the time of the last new session that Doable asked for and that
// `update-request` started, and how long after it the next such session can start: a fault (in Doable or on this
// machine) must not start one session after another.
const EFFORT_RESTART = "effort-restart";
const EFFORT_RESTART_BOUND_MS = 10 * 60 * 1000;
// The file in the machine's folder that holds the version that Doable asked for last, until a release at or above it
// writes the start script.
export const UPDATE_ASKED = "update-asked";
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
// The sessions that run at the same time on a machine, the dispatcher's slots (README, "Sessions"): each serves one
// request, so the machine serves this many requests at once, all under the machine's one name in Doable. A config.json
// with no `sessions` (a setup of plugin 0.6.10 or older, or one with no --sessions) means DEFAULT_SESSIONS; setup,
// start and Doable's number for the organization, which the dispatcher writes to config.json, are 1 to MAX_SESSIONS.
export const DEFAULT_SESSIONS = 2;
export const MAX_SESSIONS = 4;
// Plugin 0.7.0 named a machine's session K (2 and up) in Doable with the machine's name, this, and K. Doable gives a
// request that a machine holds to any call under the machine's name, and it counts such a name as one more session of
// that machine, so no machine may have a name that ends so: checkMachine refuses it (SESSION_NAME).
const SESSION_NAME_END = ".session-";
const SESSION_NAME = /\.session-\d+$/;
// The folder of the files of slot K (2 and up) in the machine's folder: its logs and its service.log lines (plugin
// 0.7.0's session K folder). Slot 1's are in the machine's folder.
const SESSIONS_DIR = "sessions";
// The dispatcher's file in the machine's folder (code-agent-dispatcher.mjs): setup, start and status read it.
const DISPATCHER_FILE = "dispatcher.json";
// The capability summary that a session of the dispatcher writes, which setup and start delete: the dispatcher's start
// then writes a new one.
const CAPABILITIES_FILE = "capabilities.txt";
// The lock of the self-update in the machine's folder: a folder that holds the process id of the step that updates the
// plugin. With plugin 0.7.0, two sessions could take Doable's ask at the same time, and Claude Code must update a plugin
// once at a time. A step waits for the lock up to UPDATE_LOCK_WAIT_S (both updates and the list, with a margin).
const UPDATE_LOCK = "update.lock";
const UPDATE_LOCK_WAIT_S = 2 * UPDATE_LIMIT_S + LIST_LIMIT_S + WRITE_LIMIT_S + 60;
// A lock folder with no process id yet is held for this long: its step has just made it.
const UPDATE_LOCK_NEW_MS = 60 * 1000;

export function serviceDir(env, machine) {
  return join(env.DOABLE_CODE_AGENT_HOME || join(homedir(), ".doable", "code-agent"), machine);
}

// The folder of the files of a slot (a session of plugin 0.7.0) of the machine whose folder is `dir`: the machine's
// folder for slot 1.
export function sessionDir(dir, session) {
  return session === 1 ? dir : join(dir, SESSIONS_DIR, String(session));
}

// The keys of the machine's `count` slot folders on the page (code-agent-page.mjs): the machine's name, then the name
// with .session-2, .session-3 ... (plugin 0.7.0's names of its sessions in Doable).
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

// How many slots `status` and the page show: the `count` of config.json, or up to the highest slot whose session still
// runs. Doable can set a lower number while more sessions run, and no session ends then.
function shownSlots(dir, count) {
  const file = join(dir, DISPATCHER_FILE);
  if (!existsSync(file)) return count;
  const saved = JSON.parse(readFileSync(file, "utf8"));
  return Math.max(count, ...[...saved.requests, saved.other_work].map((one) => one?.session ?? 0));
}

// What setup, start and status say of the sessions.
function sessionsWords(machine, count) {
  const which = count === 1 ? "1 at a time" : `${count} at the same time`;
  return `Sessions: ${which}, all under the name "${machine}" in Doable: the dispatcher starts one session for each request. Doable's Settings > Context agent can set the number for the organization, and it then wins over --sessions. With no number there, to change it, run stop, then start --machine ${machine} --sessions <1 to ${MAX_SESSIONS}> (README, "Sessions").`;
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
    fail(`--machine must not end with "${SESSION_NAME_END}" and a number: plugin 0.7.0 named a machine's other sessions so, and Doable counts such a name as a session of another machine (README, "Sessions").`);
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

// The node executable on the PATH that the start script runs with (config.json's `path`): the start script runs the
// dispatcher and the page with it.
function findNode(path) {
  const node = onPath(path, "node");
  if (node === null) {
    fail(
      `Node.js (\`node\`) is not on the PATH that the start script runs with (${path}). Run setup again from a shell whose PATH holds node and claude.`,
    );
  }
  return node;
}

function pageAddress(port) {
  return `http://127.0.0.1:${port}/`;
}

// The start script's lines for the page and the helper (README, "The context agent's page" and "Services") before its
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
  return `# The page runs next to the dispatcher, from this release: its process is also the helper, which checks this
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

// The start script's step for the page (or the helper alone, with the page off) before each start of the dispatcher.
function pageCheck(node) {
  return `  # When the page does not run (it ended, or its port is in use), check-page writes why to service.log, and the page
  # starts again. The dispatcher starts in any case.
  ${shellQuote(node)} ${shellQuote(SCRIPT)} check-page --dir "$dir" >> "$dir/service.log" 2>&1
  [ $? = ${PAGE_NOT_RUNNING} ] && start_page
`;
}

// The start script (README, "Sessions"): the page and the helper (pageStart), then the dispatcher
// (`code-agent-service.mjs dispatch`, code-agent-dispatcher.mjs) in a loop until `stop` writes the stop file. The
// dispatcher starts the sessions, and the start script starts the dispatcher again when it ends: in 5 seconds when it
// ran a minute or more, else in RESTART_WAIT_S, so that a dispatcher that cannot start does not start every 5 seconds.
// Its exit code NEW_START_SCRIPT says that a self-update wrote a new start script (by a rename): bash has read the whole
// loop before the loop runs, and `exec` goes on in the new script with this process. `node` is the node of the start
// script's PATH (findNode), `update` the installed plugin to update ({ plugin, scope }), or null: self-update is off, or
// the session loads the plugin from a development folder. `page` gives the machine's name and the page (pageStart). The
// script exports DOABLE_CODE_AGENT_HOME, the folder of all machines: the page and the sessions' `service` commands find
// this machine's folder in it, also when setup put it in another place than the default. A session loop of plugin 0.7.0
// runs `run.sh --session K` after a self-update: the dispatcher serves that slot now, so that call writes one line and
// ends.
export function runScript({ dir, folder, path, wake, node, update, page }) {
  const wakeLock = wake ? "/usr/bin/caffeinate -i -s " : "";
  const target = update === null ? "" : ` --plugin ${shellQuote(update.plugin)} --scope ${shellQuote(update.scope)}`;
  const time = "$(date -u +%Y-%m-%dT%H:%M:%SZ)";
  return `#!/bin/bash
# Written by doable-code-context's code-agent-service.mjs. Its dispatcher serves Doable requests in ${folder}
# until \`code-agent-service.mjs stop\` writes the stop file. Do not edit it: setup writes it again.
set -u
# The sessions' output can hold a test login's password (in a command): its files are the owner's only.
umask 077
dir=${shellQuote(dir)}
. "$dir/env"
export DOABLE_CODE_AGENT_HOME=${shellQuote(dirname(resolve(dir)))}
unset ANTHROPIC_API_KEY
export PATH=${shellQuote(path)}
# In print mode the MCP servers can connect after the first turn starts; the skill's first call needs Doable's tools.
export MCP_CONNECTION_NONBLOCKING=false
cd ${shellQuote(folder)} || exit 1
if [ $# -gt 0 ]; then
  case "$#:$1:\${2-}" in
    2:--session:[2-9])
      echo "${time} the loop of session $2 of plugin 0.7.0 ends: the dispatcher serves the machine's sessions now" >> "$dir/service.log"
      exit 0
      ;;
    *)
      echo "${time} the start script takes no argument" >> "$dir/service.log"
      exit 2
      ;;
  esac
fi
${pageStart(node, dir, page)}while [ ! -e "$dir/stopped" ]; do
${pageCheck(node)}  started=$(date +%s)
  ${wakeLock}${shellQuote(node)} ${shellQuote(SCRIPT)} dispatch --dir "$dir"${target} >> "$dir/service.log" 2>&1
  # Kept on the next line: each later command, and each command substitution such as $(date), sets $? again.
  dispatcher_code=$?
  [ -e "$dir/stopped" ] && break
  if [ "$dispatcher_code" = ${NEW_START_SCRIPT} ]; then
    /bin/bash -n "$dir/run.sh" && exec /bin/bash "$dir/run.sh"
    echo "${time} self-update: the new release's start script is not valid bash; the dispatcher starts again in ${ASKED_WAIT_S} seconds" >> "$dir/service.log"
    sleep ${ASKED_WAIT_S}
    continue
  fi
  pause=\${DOABLE_CODE_AGENT_RESTART_WAIT_S:-${RESTART_WAIT_S}}
  [ $(($(date +%s) - started)) -ge 60 ] && pause=5
  echo "${time} the dispatcher ended with code $dispatcher_code; it starts again in $pause seconds" >> "$dir/service.log"
  sleep "$pause"
done
${shellQuote(node)} ${shellQuote(SCRIPT)} stop-page --dir "$dir" >> "$dir/service.log" 2>&1
`;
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
// to update (`update`, or null: see runScript). A config.json of plugin 0.5.0 or 0.6.0 also holds the person's
// `allow` list: this release does not use it, because the session allows every tool. The new script takes the place of
// the old one by a rename: a start script that runs keeps reading its own file, which does not change. A release at or
// above the version that Doable asked for removes `update-asked`.
function writeRunScript(dir, config, update, node) {
  const page = pageOf(config);
  const script = runScript({
    dir,
    folder: config.folder,
    path: config.path,
    wake: config.wake,
    node,
    update,
    page: { machine: config.machine, on: page.on, port: page.port },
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
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// "on", "off", or "development folder" (the session loads the plugin from a folder: no update). A config.json from
// before self-update has no `autoUpdate`: self-update is on there, as it is by default.
export function selfUpdateOf(config) {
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
    return `The page at ${pageAddress(page.port)} does not run now. ${look.why} The context agent serves all the same, and its start script starts the page again before each session (README, "The context agent's page"). ${access}`;
  }
  return `The page: ${pageAddress(page.port)}. It runs while the context agent runs, and stops with it (README, "The context agent's page"). ${access}`;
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
export const PS_FULL_WIDTH = "-ww";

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
      fail(`The page of the context agent "${machine}" (${processWords(pids)}) did not end in ${PAGE_END_S} seconds. End it with: kill -9 ${pids.join(" ")}`);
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
export function ownVersion() {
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
    `Self-update is on: when Doable asks for a newer release of the plugin, the dispatcher takes no new request, and when no session runs it updates the plugin with Claude Code's own commands and the start script starts the new release. It updates at no other time. To turn it off, run stop, then start --machine ${machine} --auto-update off.`,
  off: (machine) =>
    `Self-update is off: when Doable asks for a newer release of the plugin, the dispatcher takes no new request until a person updates the plugin (README, "Self-update"). To turn it on, run stop, then start --machine ${machine} --auto-update on.`,
  "development folder": () =>
    "Self-update is off: the sessions load the plugin from a development folder (DOABLE_CODE_AGENT_PLUGIN_DIR at setup). When Doable asks for a newer release, the dispatcher takes no new request until a person updates that folder.",
};

// What setup and start say when the dispatcher's first wait got Doable's ask for a newer release: what happens next.
const ASKED_NEXT = {
  on: "The dispatcher updates the plugin now and the start script starts the new release; service.log says how each step went.",
  off: 'Self-update is off: update the plugin by hand, then run stop and start (README, "Self-update"). Until then, the dispatcher takes no new request.',
  "development folder": "The sessions load the plugin from a development folder: update that folder, then run stop and start.",
};

// What setup prints under its Status and Stop lines: their paths name this release's folder.
const INSTALL_PATH_NOTE =
  "Each update of the plugin, a self-update too, changes its folder: run these commands from the installPath that `claude plugin list --json` names at that time.";

// By a rename: the dispatcher writes the effort to config.json while the page and `status` can read it, and they must
// never find it half written. Each process writes its own draft: a 0.7.0 loop's step and the dispatcher can write
// config.json at the same time.
export function writeConfig(dir, config) {
  const next = join(dir, `config.json.${process.pid}.next`);
  writeFileSync(next, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, join(dir, "config.json"));
}

// The effort of config.json (README, "Effort"): one of CODE_AGENT_EFFORTS, or xhigh when it holds none (a setup of
// plugin 0.6.4 or older, or one that a person changed). Another value fails: the dispatcher then starts no session.
// Only setup and the dispatcher write it, setup from the earlier config.json and the dispatcher from Doable's ask.
function effortOf(config) {
  if (!Object.hasOwn(config, "effort")) return DEFAULT_EFFORT;
  if (!CODE_AGENT_EFFORTS.includes(config.effort)) {
    fail(
      `config.json holds the effort ${JSON.stringify(config.effort).slice(0, 40)}, which is not one of ${CODE_AGENT_EFFORTS.join(", ")}. Remove its "effort" key: the sessions then run at ${DEFAULT_EFFORT}, and Doable asks for its organization's effort at the dispatcher's first wait for a request (README, "Effort").`,
    );
  }
  return config.effort;
}

// What `status` says of the effort of config.json.
function effortWords(effort) {
  const which = effort === MACHINE_OWN_EFFORT ? `${MACHINE_OWN_EFFORT}, the machine's own Claude Code setting (no --effort)` : effort;
  return `Effort: ${which}. Doable's feature admins choose it in Doable's Settings > Context agent; when they change it, Doable asks for it at the dispatcher's next wait for a request and the next sessions run at it, and service.log names the effort of each session (README, "Effort").`;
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
  if (pid !== null) fail(`The context agent "${machine}" runs (process ${pid}). Run stop first: stop --machine ${machine}`);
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

// What a session's `system` `init` line (its `tools` and `mcp_servers`) says of the plugin's Doable MCP server, for the
// dispatcher and for setup and start:
// - "ready": the session has the plugin's update_context_agent_request.
// - "pending": the server still connects. Claude Code waits for a server only for a short time before the session
//   starts, so a session that starts while Doable MCP answers slowly (for example just after a wake from a sleep) starts
//   with no tool of it, and loads its tools when it connects.
// - "failed": the server could not connect. The session cannot call Doable, and ends with no result.
// - "not_usable": the init line does not list the server (another Doable MCP server of the person's settings that has
//   the plugin server's address took its place), or lists it in another state (connected, needs-auth) with no
//   update_context_agent_request. A person must act.
export function pluginServerState(init) {
  if (Array.isArray(init.tools) && init.tools.includes(PLUGIN_UPDATE_TOOL)) return "ready";
  const server = Array.isArray(init.mcp_servers) ? init.mcp_servers.find((one) => one?.name === PLUGIN_SERVER) : undefined;
  if (server?.status === "pending" || server?.status === "failed") return server.status;
  return "not_usable";
}

// What the first session after a launch wrote, in slot 1's session.jsonl after the launch (`output`): whether it
// started (the dispatcher's marker line before it), and the permission mode, the tools and the MCP servers of its
// `system` `init` line (`init`, null until it is there). The first session after a launch is in slot 1, the lowest free
// slot.
function firstSession(output) {
  let started = false;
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
    if (event.type === "doable_dispatch") {
      // The marker of a second session: the first one ended with no init line.
      if (started) break;
      started = true;
    } else if (started && event.type === "system" && event.subtype === "init") {
      return {
        started,
        init: {
          permissionMode: event.permissionMode ?? null,
          tools: Array.isArray(event.tools) ? event.tools : [],
          mcp_servers: Array.isArray(event.mcp_servers) ? event.mcp_servers : [],
        },
      };
    }
  }
  return { started, init: null };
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

// Why the first session did not start, as its output (`output`, as firstSession reads it) says it, in a short line
// masked with `mask`; or null when the output does not say. First the text of Claude Code's last result with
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

// The dispatcher's line in slot 1's service.log (the machine's) when a session ended, with its exit code, or with none
// when the dispatcher could not read it; and the start script's line when the dispatcher ended (runScript). After the
// launch, they are the lines of the dispatcher and the sessions that the launch started: `stop`, and on a Mac the launch
// itself (bootout), end an earlier start script together with its dispatcher and sessions.
const SESSION_END = /^\S+ the serving session ended(?: with code (\d+)|, exit code not known)$/m;
const DISPATCHER_END = /^\S+ the dispatcher ended with code (\d+);/m;

function sizeOf(file) {
  return existsSync(file) ? statSync(file).size : 0;
}

// The text of the file `log` (the session's output, or service.log) after its first `from` bytes (its size at the
// launch), which the sessions before the launch wrote. Output that is shorter than `from` is all new: the start script
// moved the earlier output to session.1.jsonl because it grew too large.
export function outputAfter(log, from) {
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

// How many seconds setup and start wait for the dispatcher's first wait for a request and the first session's start: 2
// minutes, or for tests DOABLE_CODE_AGENT_WAIT_S.
function waitSeconds(env) {
  const value = env.DOABLE_CODE_AGENT_WAIT_S;
  if (value === undefined) return 120;
  if (!/^\d+$/.test(value)) fail("DOABLE_CODE_AGENT_WAIT_S must be a whole number of seconds.");
  return Number(value);
}

// dispatcher.json of the dispatcher that started at `launchedMs` or later, or null: before it writes the file, the file
// is an earlier dispatcher's.
function dispatcherSince(dir, launchedMs) {
  const file = join(dir, DISPATCHER_FILE);
  if (!existsSync(file)) return null;
  const saved = JSON.parse(readFileSync(file, "utf8"));
  return Date.parse(saved.started_at) >= launchedMs ? saved : null;
}

// What the launch started: the dispatcher's first wait for a request (`wait`, its `last_wait` in dispatcher.json, or
// null), its state, and the first session's start (firstSession). The first wait after a dispatcher's start has
// `wait_seconds: 0`, so it returns at once. It waits until both are known, or until `seconds` passed, the dispatcher
// ended, or the dispatcher waits for a person or is at the plan limit of every seat before any session started (then
// none starts). With one slot, the capability summary session holds it (setup and start delete capabilities.txt) and
// the first wait comes when that session ends: then the summary session's start is enough (`summaryFirst`). `from` holds the time of the launch and the
// sizes of slot 1's session.jsonl and service.log then. `ended` is the first session's exit code ("not known" when the
// dispatcher could not read it) when it ended, else null; `why` is what its output says about why (notWaitingWhy, masked
// with `mask`) when it ended before its init line or with another code than 0. `updateAsked` is the version of Doable's
// ask for a newer plugin, when a wait of this dispatcher got one (update-asked).
function waitForStart(dir, from, seconds, mask) {
  const until = Date.now() + seconds * 1000;
  const slots = sessionsOf(machineConfig(dir));
  for (;;) {
    // dispatcher.json first, then service.log, then the output: a tick of the dispatcher writes a session's end to
    // service.log before it writes dispatcher.json, and a session's output is complete when service.log holds its end.
    const dispatcher = dispatcherSince(dir, from.at);
    const log = outputAfter(join(dir, "service.log"), from.log);
    const end = SESSION_END.exec(log);
    const dispatcherEnd = DISPATCHER_END.exec(log);
    const output = outputAfter(join(dir, "session.jsonl"), from.output);
    const session = firstSession(output);
    const wait = dispatcher?.last_wait ?? null;
    const summaryFirst = wait === null && slots === 1 && dispatcher?.other_work?.work === "capability_summary";
    const personWait = dispatcher?.state === "waits_for_person";
    // Every seat at its plan limit: no session starts until the state's time (README, "Seats").
    const planLimit = dispatcher?.state === "plan_limit";
    const sessionKnown = session.init !== null || end !== null;
    if (
      (sessionKnown && (wait !== null || summaryFirst || personWait)) ||
      ((personWait || planLimit) && !session.started) ||
      dispatcherEnd !== null ||
      Date.now() >= until
    ) {
      const asked = join(dir, UPDATE_ASKED);
      const updateAsked = existsSync(asked) && statSync(asked).mtimeMs >= from.at ? readFileSync(asked, "utf8").trim() : null;
      const ended = end === null ? null : end[1] === undefined ? "not known" : Number(end[1]);
      return {
        wait,
        summaryFirst,
        state: dispatcher === null ? null : { name: dispatcher.state, detail: dispatcher.state_detail },
        dispatcherEnded: dispatcherEnd === null ? null : Number(dispatcherEnd[1]),
        started: session.started,
        init: session.init,
        ended,
        why: session.init === null || (ended !== null && ended !== 0) ? notWaitingWhy(output, mask) : null,
        updateAsked,
      };
    }
    execFileSync("sleep", ["1"]);
  }
}

// Deletes capabilities.txt (the dispatcher's start then writes a new summary with a session), launches the start
// script, and waits for the dispatcher's first wait and the first session's start (waitForStart), unless nothing was
// launched (then `seen` is null).
function launchAndWait(env, machine, dir, mask) {
  const seconds = waitSeconds(env);
  rmSync(join(dir, CAPABILITIES_FILE), { force: true });
  const from = { at: Date.now(), output: sizeOf(join(dir, "session.jsonl")), log: sizeOf(join(dir, "service.log")) };
  const how = launch(env, machine, dir);
  const seen = env.DOABLE_CODE_AGENT_NO_LAUNCH ? null : waitForStart(dir, from, seconds, mask);
  return { how, seen };
}

const CONNECTED = "It is connected: it waits for Doable's requests.";
const SUMMARY_FIRST = "It writes its capability summary first, then it waits for Doable's requests.";

// What setup and start say of the dispatcher's first wait for a request (waitForStart).
function waitWords(seen, dir, selfUpdate) {
  const { wait, state } = seen;
  const logs = `Read ${join(dir, "service.log")} and ${join(dir, DISPATCHER_FILE)}.`;
  // Doable records no machine whose wait it answers with its ask for a newer plugin: it is not connected.
  if (seen.updateAsked !== null) return `Doable needs the plugin ${seen.updateAsked} on this machine, so the dispatcher takes no new request. ${ASKED_NEXT[selfUpdate]}`;
  // Its waits at a plan limit only keep the machine's place: it takes no request until the time.
  if (state?.name === "plan_limit") {
    const until = Date.parse(/^until (\S+)$/.exec(state.detail ?? "")?.[1] ?? "");
    const time = Number.isFinite(until) ? localTime(until) : state.detail;
    return `Every seat of this machine is at its Claude plan limit until ${time}: the context agent takes no request and starts no session until then.`;
  }
  if (wait?.status === 200) return CONNECTED;
  if (wait !== null) {
    const answer = wait.status === null ? "Doable MCP gave no answer" : `Doable answered ${wait.status}${wait.code_word ? ` (${wait.code_word})` : ""}`;
    return `Its first wait for a request failed: ${answer}. ${logs}`;
  }
  if (seen.summaryFirst) return SUMMARY_FIRST;
  if (seen.dispatcherEnded !== null) return `The dispatcher ended with code ${seen.dispatcherEnded} before its first wait for a request. ${logs}`;
  if (state?.name === "waits_for_person") return `The dispatcher waits for a person (${state.detail}) and takes no request. ${logs}`;
  return `It did not start to wait in 2 minutes. ${logs}`;
}

// What setup and start say of the first session, when it did not start, or when it ended with another exit code than 0
// after its init line (as when Claude Code is not signed in): at once when it ended, with its exit code, else after the
// wait; with why, when its output says it. Nothing when the dispatcher started no session (waitWords says why).
function firstSessionWords(seen, dir) {
  let what;
  if (seen.init !== null) {
    if (typeof seen.ended !== "number" || seen.ended === 0) return null;
    what = `The first session ended with code ${seen.ended}.`;
  } else if (seen.ended !== null) what = `The first session ended${seen.ended === "not known" ? "" : ` with code ${seen.ended}`} before it started.`;
  else if (seen.dispatcherEnded === null && seen.state?.name !== "waits_for_person" && seen.state?.name !== "plan_limit") what = "The first session did not start in 2 minutes.";
  else return null;
  return [what, seen.why, `Read ${join(dir, "session.jsonl")} and ${join(dir, "service.log")}.`].filter((part) => part !== null).join(" ");
}

// `selfUpdate` is the machine's self-update: "on", "off" or "development folder" (selfUpdateOf).
function printStart(seen, dir, print, selfUpdate) {
  if (seen === null) return;
  print(waitWords(seen, dir, selfUpdate));
  const sessionWords = firstSessionWords(seen, dir);
  if (sessionWords !== null) print(sessionWords);
  if (seen.init === null) return;
  const { permissionMode } = seen.init;
  // A server that still connects at the session's start says nothing: the session loads its tools when it connects.
  const server = pluginServerState(seen.init);
  if (server === "not_usable") {
    const listed = seen.init.mcp_servers.find((one) => one?.name === PLUGIN_SERVER);
    print(
      listed === undefined
        ? `Its first session has no update_context_agent_request of the plugin's Doable MCP server, so a session cannot serve a request, and the dispatcher takes no new request: another Doable MCP server of your Claude Code settings has the plugin server's address. Remove that server (README, "With nobody at the terminal"), then run stop and start.`
        : `Its first session has no update_context_agent_request of the plugin's Doable MCP server, which its init line lists as ${JSON.stringify(String(listed.status).slice(0, 40))}, so a session cannot serve a request, and the dispatcher takes no new request. Check the key in the machine's env file and the plugin's release, then run stop and start.`,
    );
  } else if (server === "failed") {
    print(
      `Its first session could not connect to the plugin's Doable MCP server at its start, so it cannot call Doable. The dispatcher handles its end as the end of any other session. If ${join(dir, "service.log")} says this of the next sessions too, check that this machine reaches Doable MCP.`,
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
  // The added seats too (README, "Seats"): only add-seat and remove-seat change them.
  if (saved.seats !== undefined) config.seats = saved.seats;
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
  print(`The Doable context agent "${machine}" serves ${folderPath}: ${how}.`);
  // When the first session says that it runs in another mode, printStart says so in place of this note.
  const mode = seen?.init?.permissionMode ?? null;
  if (mode === null || mode === "bypassPermissions") print(NO_PERMISSION_CHECK_NOTE);
  print(chromeNote(chosen));
  printStart(seen, dir, print, selfUpdateOf(config));
  print(`Its files are in ${dir} (the key is in ${join(dir, "env")}, readable only by you).`);
  // config.json again: the dispatcher's first wait can have brought Doable's number for the organization.
  print(sessionsWords(machine, sessionsOf(machineConfig(dir))));
  print(SELF_UPDATE_WORDS[selfUpdateOf(config)](machine));
  print(pageWords(machine, pageOf(config), look));
  print(`Status: node ${SCRIPT} status --machine ${machine}`);
  print(`Stop: node ${SCRIPT} stop --machine ${machine}`);
  print(INSTALL_PATH_NOTE);
}

export function stop(machine, env, print = console.log) {
  checkMachine(machine);
  const dir = serviceDir(env, machine);
  if (!existsSync(dir)) fail(`No context agent "${machine}" is set up on this machine.`);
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
  print(`Stopped the context agent "${machine}". Start it again with: start --machine ${machine}`);
}

// `autoUpdate`, `page`, `pagePort` and `sessions` are the choices of `--auto-update`, `--page`, `--page-port` and
// `--sessions`, or undefined: start keeps the choice of config.json. `uid` and `mask` are setup's.
export function start(machine, env, print = console.log, { autoUpdate, page, pagePort, sessions, uid = process.getuid() } = {}, mask = maskBasic) {
  refuseRoot("start", uid, env);
  checkMachine(machine);
  const dir = serviceDir(env, machine);
  if (!existsSync(join(dir, "config.json"))) fail(`No context agent "${machine}" is set up on this machine: run setup first.`);
  checkNotRunning(env, machine, dir);
  const chosen = chosenBrowser(env);
  const { config, fromOlderSetup } = savedConfig(dir, env);
  // start keeps the effort of config.json, and refuses one that the dispatcher would refuse before each session.
  effortOf(config);
  if (autoUpdate !== undefined) config.autoUpdate = autoUpdate;
  if (page !== undefined) config.page = page;
  if (pagePort !== undefined) config.pagePort = pagePort;
  if (sessions !== undefined) config.sessions = sessions;
  const node = findNode(config.path);
  const update = pluginToUpdate(config, env);
  writeConfig(dir, config);
  writeRunScript(dir, config, update, node);
  // A new command line can fail where the old one worked: the person who starts the code agent learns, as at setup,
  // whether the dispatcher waits for requests, in which permission mode the first session runs (settings can turn the
  // bypass mode off), and whether that session has the plugin's own update_context_agent_request.
  const { how, seen } = launchAndWait(env, machine, dir, mask);
  const look = pageAfterLaunch(dir, config, seen, mask);
  print(`The context agent "${machine}": ${how}.`);
  print(chromeNote(chosen));
  printStart(seen, dir, print, selfUpdateOf(config));
  // config.json again: the dispatcher's first wait can have brought Doable's number for the organization.
  print(sessionsWords(machine, sessionsOf(machineConfig(dir))));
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
  if (!existsSync(dir)) fail(`No context agent "${machine}" is set up on this machine.`);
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
  if (!existsSync(file)) fail(`No context agent "${machine}" is set up on this machine: run setup first.`);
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

// What differs between each added seat of the machine `machine` and `default`, as [{ name, differs }], `differs` being
// the kinds in DIFFER_KINDS' order (seatDifferences), for the page: the words that name items stay with `status`.
export function seatDifferKinds(machine, env) {
  const config = setupConfig(machine, env);
  const differences = seatDifferences(serviceDir(env, machine), seatsOf(config), env, config.folder);
  return [...differences].map(([name, found]) => ({ name, differs: differKinds(found) }));
}

// The page's key of each slot of the machine (shownSlots, sessionNames): the page shows one at a time.
export function sessionsSetting(machine, env) {
  return sessionNames(machine, shownSlots(serviceDir(env, machine), sessionsOf(setupConfig(machine, env))));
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
  if (state !== "on") return `The page: on, at ${address}; it runs only while the context agent runs.`;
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
  if (state !== "on") return `${what}: it runs only while the context agent runs.`;
  return `${what}: it does not run now (service.log and ${join(dir, PAGE_LOG)} say why).`;
}

// Whether the process `pid` is the dispatcher of the machine whose folder is `dir`: a pid can be reused.
export function runsDispatcher(pid, dir) {
  if (!Number.isInteger(pid)) return false;
  let command;
  try {
    command = execFileSync("ps", [PS_FULL_WIDTH, "-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // ps exits with 1 when no process has the pid.
    if (error.status === 1) return false;
    throw error;
  }
  return command.includes(` dispatch --dir ${dir}`);
}

// What `status` says of the dispatcher (code-agent-dispatcher.mjs), from dispatcher.json: its state, since when and why,
// its release and process, its last wait for a request, what each of the `slots` runs (with the seat of its session on
// a machine with added seats, `seated`), and the requests that it holds with no session. A start script of plugin 0.7.0
// or older runs no dispatcher.
function dispatcherLines(dir, machine, slots, seated) {
  if (!readFileSync(join(dir, "run.sh"), "utf8").includes(" dispatch --dir ")) {
    return [
      `The dispatcher: the start script of this machine is from an older release, which runs no dispatcher. Run stop, then start --machine ${machine} (a self-update writes the new start script too).`,
    ];
  }
  const file = join(dir, DISPATCHER_FILE);
  if (!existsSync(file)) return [`The dispatcher: it has not started yet (no ${file}).`];
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const runs = runsDispatcher(saved.pid, dir) ? "runs now" : "does not run now";
  const why = saved.state_detail ? ` (${saved.state_detail})` : "";
  const lines = [`The dispatcher (plugin ${saved.plugin}, process ${saved.pid}, ${runs}): ${saved.state} since ${saved.state_since}${why}.`];
  const wait = saved.last_wait;
  if (wait === null) lines.push("Its last wait for a request: none yet.");
  else {
    const answer = wait.status === 200 ? "Doable answered" : wait.status === null ? "Doable MCP gave no answer" : `Doable answered ${wait.status}${wait.code_word ? ` (${wait.code_word})` : ""}`;
    lines.push(`Its last wait for a request: ${wait.at}, ${answer}.`);
  }
  const work = { capability_summary: "the capability summary session", service_work: "the service work session" };
  // A session of a release before seats ran on `default`. A seat that is not `default` is named also on a machine with
  // no added seat any more (one that remove-seat removed while its session runs).
  const onSeat = (one) => {
    const seat = one.seat ?? DEFAULT_SEAT;
    return seated || seat !== DEFAULT_SEAT ? `on the seat ${seat}` : null;
  };
  for (let slot = 1; slot <= slots; slot += 1) {
    const entry = saved.requests.find((one) => one.session === slot && ["starting", "running", "stopping"].includes(one.state));
    let what = "free";
    if (entry !== undefined) {
      const facts = [`start ${entry.starts} of 3`, `${entry.state} since ${entry.session_started_at ?? entry.claimed_at}`, onSeat(entry)];
      what = `the session of ${entry.request_id} (${facts.filter((fact) => fact !== null).join(", ")})`;
    } else if (saved.other_work?.session === slot) {
      const seat = onSeat(saved.other_work);
      what = `${work[saved.other_work.work] ?? saved.other_work.work}${seat === null ? "" : ` (${seat})`}`;
    }
    lines.push(`Slot ${slot}: ${what}.`);
  }
  const held = saved.requests.filter((one) => !["starting", "running", "stopping"].includes(one.state));
  if (held.length > 0) lines.push(`Requests that it holds with no session: ${held.map((one) => `${one.request_id} (${one.state})`).join(", ")}.`);
  return lines;
}

// A time of this computer's clock and zone, for a person: the month, the day, the hour and the minute.
function localTime(ms) {
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
}

// The config file of Claude Code at `file`, as parsed: null when there is none or it cannot be read (readTextOrNull:
// Claude Code cannot read it either, so it holds no sign-in and no Chrome pairing), undefined when it is not valid JSON
// (the error of JSON.parse quotes the text, which can hold keys of MCP servers, so it goes nowhere).
function claudeConfigAt(file) {
  const text = readTextOrNull(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

// Each seat of `config` (`default` first) as `status` shows it (README, "Seats"): { name, configDir (null for
// `default`), browser (whether its folder has a Chrome pairing; null when its config file is not valid JSON),
// planLimitUntil and planLimitType (dispatcher.json, ms), signInUntil (ms), sessions (how many of its sessions run now) }.
// A time that passed at `now` is none, and a session of a release before seats ran on `default`.
export function seatsStatus(dir, config, env, now = Date.now()) {
  const states = seatStates(dir, now);
  const file = join(dir, DISPATCHER_FILE);
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { requests: [], other_work: null };
  const running = [...saved.requests.filter((one) => ["starting", "running", "stopping"].includes(one.state)), ...(saved.other_work === null ? [] : [saved.other_work])];
  return seatsOf(config).map(({ name, configDir }) => {
    const claudeConfig = claudeConfigAt(seatClaudeFile(configDir, env));
    const state = states.get(name);
    return {
      name,
      configDir,
      browser: claudeConfig === undefined ? null : Boolean(claudeConfig?.chromeExtension?.pairedDeviceId),
      planLimitUntil: state?.planLimitUntil ?? null,
      planLimitType: state?.planLimitType ?? null,
      signInUntil: state?.signInUntil ?? null,
      sessions: running.filter((one) => (one.seat ?? DEFAULT_SEAT) === name).length,
    };
  });
}

// The kinds of a session's init line that, while the seat's files match, come from its Claude account: the skills and
// plugins that the account has of its own on claude.ai or turned off there (plugins can also give agents and output
// styles), and its default model when settings.json sets none. add-seat does not change them.
const ACCOUNT_KINDS = ["plugins", "skills", "agents", "output_style", "model"];

// The ways to make an added seat match `default` (README, "Seats"), in this order, for the kinds in which it differs
// (`kinds`), with the checks of its files (`files`, seatFileChecks), as [{ way, items?, kinds?, credentials? }]:
// - `inside`: give the default login its own `items` in place of its links into the seat's;
// - `credential`: take the Claude credential (`credentials`) out of the default login's settings.json;
// - `add_again`: run remove-seat, then add-seat, for its files;
// - once its files and its trust match, for the `kinds` of ACCOUNT_KINDS: `account` (the seat's account on claude.ai)
//   and `model` (the default login's settings.json); or, when the init of its last session came before a change of its
//   items (`initBeforeFiles`), `next_session`: that init says nothing of the files now, and the next session shows it;
// - `mcp` (its MCP servers and the claude.ai connectors in its own folder), `browser` (its Chrome) and `trust` (the
//   trust of the workspace folder).
export function seatMatchWays(kinds, files, initBeforeFiles) {
  const fileKinds = differKinds(seatFileDifferences(files));
  const inside = files.items.filter((one) => one.state === "inside").map((one) => one.item);
  const credentials = files.items.find((one) => one.state === "credential")?.credentials ?? [];
  // While a file or the trust differs, a skill or a plugin can differ for that reason (a settings.json of its own turns
  // plugins on and off, and an untrusted folder skips the repository's own plugins): the account is a cause only after.
  const fromAccount = fileKinds.length === 0 ? kinds.filter((kind) => ACCOUNT_KINDS.includes(kind)) : [];
  const ways = [];
  if (inside.length > 0) ways.push({ way: "inside", items: inside });
  if (credentials.length > 0) ways.push({ way: "credential", credentials });
  if (fileKinds.some((kind) => kind !== "folder_trust")) ways.push({ way: "add_again" });
  if (fromAccount.length > 0 && initBeforeFiles) ways.push({ way: "next_session", kinds: fromAccount });
  else {
    const account = fromAccount.filter((kind) => kind !== "model");
    if (account.length > 0) ways.push({ way: "account", kinds: account });
    if (fromAccount.includes("model")) ways.push({ way: "model" });
  }
  if (kinds.includes("mcp_servers")) ways.push({ way: "mcp" });
  if (kinds.includes("browser")) ways.push({ way: "browser" });
  if (kinds.includes("folder_trust")) ways.push({ way: "trust" });
  return ways;
}

// "a", "a and b", "a, b and c".
function listedWords(words) {
  return words.length === 1 ? words[0] : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

// What a person does to make the added seat whose folder is `configDir` match `default`, in words, for its `ways`
// (seatMatchWays) and the workspace folder `folder`.
function matchWords(configDir, ways, folder) {
  const seat = `CLAUDE_CONFIG_DIR=${shellQuote(configDir)} claude`;
  const words = {
    inside: (one) => `give the default login its own ${one.items.join(", ")} in place of its links into the seat's folder`,
    credential: (one) => `take ${one.credentials.join(", ")} out of the default login's settings.json, so that the seat can link it`,
    add_again: () => "run remove-seat, then add-seat with the same name and folder (its sign-in stays)",
    next_session: (one) =>
      `what differs in ${listedWords(one.kinds.map((kind) => DIFFER_WORDS[kind]))} is from the start of its last session, before its files last changed: the next session on it shows whether it still differs`,
    account: (one) =>
      `what differs in ${listedWords(one.kinds.map((kind) => DIFFER_WORDS[kind]))} comes from its Claude account, since its files match: on claude.ai, signed in as the seat's account, have the same skills and plugins of its own, and the same ones turned off, as the default login's account`,
    model: () => `set "model" in the default login's settings.json, which add-seat links to each seat: with none, each account takes its own default model`,
    mcp: () => `add the default login's user MCP servers to it, and sign in to them and to the claude.ai connectors with /mcp in ${seat}`,
    browser: () => `choose the seat's Chrome with /chrome in ${seat} --chrome`,
    trust: () => `in ${folder}, run ${seat} --chrome, accept the trust question, then /exit`,
  };
  return `To make it match: ${ways.map((one) => words[one.way](one)).join("; ")} (README, "Seats").`;
}

// Whether the init of the last session of the added seat `seat` (seatStates) came before the newest change of its items
// (seatItemsChangedAt): for example before the add-seat that status asked for.
function initBeforeFiles(state, seat) {
  const changed = seatItemsChangedAt(seat.configDir);
  return state?.initAt != null && changed !== null && state.initAt < changed;
}

// The lines of `status` for the seats of `config`: one for each seat, one for each added seat that config.json holds in
// a form that is not a seat's, and one for each added seat that differs from `default` (seatDifferences: its files now,
// and the init line of its last session), with what differs and how to make it match (seatMatchWays).
function seatLines(dir, config, env) {
  const lines = seatsStatus(dir, config, env).map((seat) => {
    const where = [seat.configDir ?? "the machine's own Claude login"];
    if (seat.browser === false) where.push("no browser");
    if (seat.browser === null) where.push("its .claude.json is not valid JSON");
    const states = [];
    if (seat.planLimitUntil !== null) states.push(`at its plan limit until ${localTime(seat.planLimitUntil)} (${windowWords(seat.planLimitType)})`);
    if (seat.signInUntil !== null) states.push(`needs a sign-in, tried again at ${localTime(seat.signInUntil)}`);
    if (states.length === 0) states.push("has room");
    const sessions = seat.sessions === 0 ? "no session runs on it" : seat.sessions === 1 ? "1 session runs on it" : `${seat.sessions} sessions run on it`;
    return `Seat ${seat.name} (${where.join(", ")}): ${states.join(" and ")}; ${sessions}.`;
  });
  for (const problem of addedSeatsOf(config).problems) lines.push(`A seat of config.json is left out: ${problem} (README, "Seats").`);
  const seats = seatsOf(config);
  const states = seatStates(dir, Date.now());
  for (const [name, differences] of seatDifferences(dir, seats, env, config.folder)) {
    if (differences.length === 0) continue;
    const words = differences.map((one) => `${DIFFER_WORDS[one.kind]}: ${one.words}`).join("; ");
    const seat = seats.find((one) => one.name === name);
    const ways = seatMatchWays(
      differences.map((one) => one.kind),
      seatFileChecks(seat, env, config.folder),
      initBeforeFiles(states.get(name), seat),
    );
    lines.push(`Seat ${name} differs from default: ${words}. ${matchWords(seat.configDir, ways, config.folder)}`);
  }
  return lines;
}

export function status(machine, env, print = console.log) {
  const state = serviceState(machine, env);
  const dir = serviceDir(env, machine);
  const masked = (line) => line.replace(new RegExp(ANY_DOABLE_KEY.source, "g"), "sk-doable-****");
  print(`Context agent "${machine}": ${state}.`);
  print(SELF_UPDATE_WORDS[selfUpdateState(machine, env)](machine));
  print(pageState(dir, machine, state));
  print(helperState(dir, machine, state));
  for (const line of servicesStatusLines(dir)) print(masked(line));
  const config = setupConfig(machine, env);
  print(effortWords(effortOf(config)));
  const sessions = sessionsOf(config);
  print(sessionsWords(machine, sessions));
  const slots = shownSlots(dir, sessions);
  for (const line of dispatcherLines(dir, machine, slots, addedSeatsOf(config).seats.length > 0)) print(masked(line));
  for (const line of seatLines(dir, config, env)) print(line);
  const asked = askedRelease(dir);
  if (asked !== null) {
    print(`Doable asked for the plugin ${asked} at ${statSync(join(dir, UPDATE_ASKED)).mtime.toISOString()}: service.log says what the dispatcher did.`);
  }
  for (let slot = 1; slot <= slots; slot += 1) {
    const session = join(sessionDir(dir, slot), "session.jsonl");
    const whose = slots === 1 ? "" : ` of slot ${slot}`;
    if (existsSync(session)) print(`Last activity${whose}: ${statSync(session).mtime.toISOString()} (${session}).`);
  }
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
  print(`Removed the context agent "${machine}" and its files, its key too. Revoke the key in Doable's Settings > API Keys.`);
}

// The added seats of config.json as the file lists them, or a refusal when "seats" is not a list.
function listedSeats(config) {
  const listed = config.seats ?? [];
  if (!Array.isArray(listed)) fail(`The "seats" of config.json is not a list. Fix it by hand (README, "Seats").`);
  return listed;
}

// The Claude account of the config file `file` (its `oauthAccount.accountUuid`), or null when it has none. A file that
// is not valid JSON is refused.
function claudeAccount(file) {
  const config = claudeConfigAt(file);
  if (config === undefined) fail(`${file}, the config file of Claude Code, is not valid JSON.`);
  const account = config?.oauthAccount?.accountUuid;
  return typeof account === "string" && account !== "" ? account : null;
}

// Refuses the seat `name` with the folder `configDir` for the machine of `config` (add-seat, README "Seats"): a name
// that is not a seat's or that is taken, a machine with MAX_ADDED_SEATS added seats, a folder that is not an absolute
// path of a folder or that is another seat's, a folder with no Claude sign-in, and a sign-in of the same account as
// another seat's (two seats of one account share one limit), and the default login's own folder, a folder inside it or
// one that holds it (add-seat would move or change its files). `env` gives the default login's folder. Claude Code
// keeps a sign-in under the folder's path exactly as typed, so the refusal of a path that is not absolute, or that ends
// with "/", says to sign in again with the path in its one form.
function checkNewSeat(config, name, configDir, env) {
  if (name === DEFAULT_SEAT) fail(`The seat "${DEFAULT_SEAT}" is the machine's own Claude login. Give the seat another name.`);
  if (!SEAT_NAME.test(name)) fail('--name must be 1 to 32 letters, digits, ".", "_" or "-".');
  const listed = listedSeats(config);
  if (listed.some((seat) => seat?.name === name)) fail(`The machine has a seat "${name}" already. Give the seat another name, or run remove-seat first.`);
  const { seats } = addedSeatsOf(config);
  if (seats.length >= MAX_ADDED_SEATS) fail(`The machine has ${MAX_ADDED_SEATS} added seats already, the most that it can have. Run remove-seat first.`);
  const bare = configDir.replace(/\/+$/, "");
  if (bare === "") fail('--config-dir must be the absolute path of a folder for the seat, with no "/" at its end (README, "Seats").');
  if (!isAbsolute(configDir)) {
    const full = resolve(bare);
    fail(
      `--config-dir must be an absolute path. Claude Code keeps a sign-in under the folder's path exactly as typed, so sign in with the absolute path: CLAUDE_CONFIG_DIR=${shellQuote(full)} claude auth login. Then run add-seat with --config-dir ${shellQuote(full)} (README, "Seats").`,
    );
  }
  if (bare !== configDir) {
    fail(
      `--config-dir must have no "/" at its end. Claude Code keeps a sign-in under the folder's path exactly as typed, so sign in again with the path without the "/": CLAUDE_CONFIG_DIR=${shellQuote(bare)} claude auth login. Then run add-seat with --config-dir ${shellQuote(bare)} (README, "Seats").`,
    );
  }
  if (!existsSync(configDir) || !statSync(configDir).isDirectory()) fail(`--config-dir must be a folder: ${configDir} is not one.`);
  // By device and inode (holdsPath), not by the paths: on macOS another case of the path, or a firmlink, is the same
  // folder.
  const defaultDir = defaultConfigDir(env);
  if (holdsPath(configDir, defaultDir) || holdsPath(defaultDir, configDir)) {
    fail(
      `${configDir} is the folder of the default login (the seat "${DEFAULT_SEAT}"), a folder inside it or a folder that holds it. Give the seat a folder of its own, out of the default login's, signed in as another account of the plan (README, "Seats").`,
    );
  }
  const sameFolder = seats.find((seat) => seat.configDir === configDir);
  if (sameFolder !== undefined) fail(`${configDir} is the folder of the seat "${sameFolder.name}" already.`);
  const account = claudeAccount(seatClaudeFile(configDir, env));
  if (account === null) {
    fail(
      `No Claude login is signed in in ${configDir}. Sign in first, in a terminal of this user: CLAUDE_CONFIG_DIR=${shellQuote(configDir)} claude auth login. Open its sign-in page in a browser whose claude.ai account is the seat's account: claude.ai signs in the account of the browser (README, "Seats").`,
    );
  }
  for (const seat of seatsOf(config)) {
    if (claudeAccount(seatClaudeFile(seat.configDir, env)) !== account) continue;
    fail(`The login of ${configDir} is the Claude account of the seat "${seat.name}": two seats of one account share one limit. Sign in there as another account of the plan (README, "Seats").`);
  }
}

// The words for the windows of one read of the plan's usage (readPlanUsage): "5 hours: 12% used, resets ..." for each.
function windowLines(limits) {
  return limits
    .map((limit) => {
      const window = limit.window === "five_hours" ? "5 hours" : limit.model === null ? "week" : `week of ${limit.model}`;
      return `${window}: ${limit.used_percent}% used${limit.resets === null ? "" : `, resets ${limit.resets}`}`;
    })
    .join("; ");
}

// The first free name for a seat's own item `path` that add-seat moves aside: `<item>.before-seat`, else
// `<item>.before-seat-2`, `-3`, and so on.
function movedAsideName(path) {
  const first = `${path}.before-seat`;
  if (lstatSync(first, { throwIfNoEntry: false }) === undefined) return first;
  for (let n = 2; ; n += 1) {
    const next = `${first}-${n}`;
    if (lstatSync(next, { throwIfNoEntry: false }) === undefined) return next;
  }
}

// Makes the seat folder `seatDir` match the default login's folder `defaultDir` (README, "Seats"): for each item of
// seatItemStates that the default login has, a seat that has its own item gets it moved aside (movedAsideName), with
// one printed line each, and a seat that lacks it gets the import file (CLAUDE.md) or a symbolic link to the default
// login's item. An item that matches stays, so a second run changes nothing. An item of the seat that the default
// login's is a link to, or into, stays too, with one printed line: a move would break the default login's. A
// settings.json that gives a Claude credential is not linked (a link of an earlier add-seat goes), with one printed
// line. Nothing in `defaultDir` changes. Returns the items that match now (`matched`) and the items that still differ
// (`left`: the ones that the default login's links into, and such a settings.json), in seatItemStates' order.
function matchSeatFiles(defaultDir, seatDir, print) {
  const matched = [];
  const left = [];
  for (const one of seatItemStates(defaultDir, seatDir)) {
    const { item, state } = one;
    if (state === "absent") continue;
    const path = join(seatDir, item);
    if (state === "credential") {
      // A link to the default login's is only the seat's entry: its removal changes nothing in the default login's.
      if (one.linked) rmSync(path);
      const kept = lstatSync(path, { throwIfNoEntry: false }) === undefined ? `has no ${item}` : `keeps its own ${item}`;
      print(
        `The seat ${kept}: the default login's gives a Claude credential (${one.credentials.join(", ")}), which wins over the seat's own sign-in, so a session on the seat would run on the default login's credential. To link it, take those out of the default login's ${item}, then run remove-seat and add-seat again (README, "Seats").`,
      );
      left.push(item);
      continue;
    }
    if (state === "shared") {
      print(`The default login's ${item} is a link to this seat's own (${path}): both read the same, so add-seat leaves it as it is.`);
      continue;
    }
    if (state === "inside") {
      print(
        `Left the seat's own ${item} (${path}) as it is: the default login's ${item} is a link to a place inside it, which a move would break. To make the seat match, give the default login a ${item} of its own in place of that link, then run remove-seat and add-seat again (README, "Seats").`,
      );
      left.push(item);
      continue;
    }
    if (state === "own") {
      const aside = movedAsideName(path);
      renameSync(path, aside);
      print(`Moved the seat's own ${item} aside to ${aside}: the seat now uses the default login's.`);
    }
    if (state !== "matches") {
      if (item === "CLAUDE.md") writeFileSync(path, `${importLine(defaultDir)}\n`, { mode: 0o600 });
      else symlinkSync(join(defaultDir, item), path);
    }
    matched.push(item);
  }
  return { matched, left };
}

// Refuses the seat `seat` when the machine's `claude` (with `env`) finds no Claude sign-in in its folder as typed
// (readSignIn). When the check cannot say (for example an older Claude Code with no `claude auth status`), it refuses
// nothing and, with `print`, says so.
async function checkSignIn(config, seat, env, print = null) {
  const read = await readSignIn({ claude: config.claude, folder: config.folder, env, seat });
  const login = `CLAUDE_CONFIG_DIR=${shellQuote(seat.configDir)} claude auth login`;
  if (read.signedIn === false) {
    fail(
      `No Claude sign-in works for ${seat.configDir} as typed: Claude Code keeps a sign-in under the folder's path exactly as written. Sign in with ${login}, with exactly this path (README, "Seats").`,
    );
  }
  if (read.problem !== undefined && print !== null) {
    print(`Its Claude sign-in could not be checked: ${read.problem}. Make sure that you signed in with ${login}, with exactly this path (README, "Seats").`);
  }
}

// `add-seat` (README, "Seats"): adds the Claude login of the folder `configDir` to the machine as the seat `name`,
// after checkNewSeat and checkSignIn. It reads the seat's plan usage once and says what the seat lacks next to the
// default login: a Chrome pairing and user MCP servers (by name only); none of these refuses it. It then makes the
// seat's files match the default login's (matchSeatFiles), and says how to make its Claude Code trust the workspace
// folder when the default login's does and its own does not. config.json is read again, and both checks run again,
// right before the write (the read of the usage can take 90 seconds), and every other key stays. The dispatcher and the
// helper take the seat at their next tick and round, also while the service runs.
export async function addSeat({ machine, name, configDir }, env, print = console.log) {
  const config = setupConfig(machine, env);
  const dir = serviceDir(env, machine);
  if (name === undefined) {
    fail('add-seat needs --name <name>: 1 to 32 letters, digits, ".", "_" or "-". Doable shows it to your organization\'s members and to the Doable team (Settings > Context agent).');
  }
  if (configDir === undefined) fail('add-seat needs --config-dir <folder>: the absolute path of the seat\'s Claude config folder (README, "Seats").');
  checkNewSeat(config, name, configDir, env);
  const seat = { name, configDir };
  const claudeEnv = { ...env, PATH: config.path };
  await checkSignIn(config, seat, claudeEnv, print);

  const read = await readPlanUsage({ claude: config.claude, folder: config.folder, env: claudeEnv, seat });
  if (read.limits !== undefined) print(`Its Claude plan usage now: ${windowLines(read.limits)}.`);
  else if (read.sentToModel) print(`Its Claude plan usage: this Claude Code (${config.claude}) sends "/usage" to a model, so the helper cannot read it. Update Claude Code (README, "Claude plan usage and tokens").`);
  else print(`Its Claude plan usage could not be read: ${read.problem}. The helper reads it again every 10 minutes (README, "Claude plan usage and tokens").`);

  const seatConfig = claudeConfigAt(seatClaudeFile(configDir, env));
  const chrome = seatConfig?.chromeExtension;
  if (chrome?.pairedDeviceId) print(`Its Chrome: "${chrome.pairedDeviceName ?? "no name"}", chosen in its folder. Its sessions use the sign-ins of that Chrome profile.`);
  else {
    print(
      `No Chrome is chosen in its folder, so its sessions have no browser. Open the Chrome profile that is signed in to Claude in Chrome as this seat's account, run CLAUDE_CONFIG_DIR=${shellQuote(configDir)} claude --chrome, then /chrome, "Choose browser", and choose that profile's Chrome (README, "Seats").`,
    );
  }
  const defaultConfig = claudeConfigAt(seatClaudeFile(null, env));
  const servers = Object.keys(defaultConfig?.mcpServers ?? {});
  const missing = servers.filter((server) => !Object.hasOwn(seatConfig?.mcpServers ?? {}, server));
  if (missing.length > 0) {
    print(
      `The default login has user MCP servers that this seat lacks: ${missing.join(", ")}. See each one with claude mcp get <name>, add it with CLAUDE_CONFIG_DIR=${shellQuote(configDir)} claude mcp add-json --scope user <name> '<json>', then sign in to it with /mcp in CLAUDE_CONFIG_DIR=${shellQuote(configDir)} claude (README, "Seats").`,
    );
  }
  const defaultDir = defaultConfigDir(env);
  const { matched, left } = matchSeatFiles(defaultDir, configDir, print);
  if (matched.length > 0) {
    const linked = matched.filter((item) => item !== "CLAUDE.md");
    const parts = [];
    if (linked.length > 0) parts.push(`links ${linked.join(", ")} to the default login's (${defaultDir})`);
    if (matched.includes("CLAUDE.md")) parts.push("its CLAUDE.md imports the default login's");
    const except = left.length === 0 ? "" : `, except its ${left.join(", ")} (above)`;
    print(
      `The seat ${parts.join(", and ")}: its sessions read the same instructions, settings, skills, agents, commands, output styles, plugins and memory as the default login's, of each that the default login has${except}.`,
    );
  }
  const trust = seatFileChecks(seat, env, config.folder).trust;
  if (trust.default && !trust.seat) {
    print(
      `Its Claude Code does not trust the workspace folder, as the default login's does, so its sessions run without the repository's trusted settings (its permissions.allow and additionalDirectories, and the hooks of its project subagents). In ${config.folder}, run CLAUDE_CONFIG_DIR=${shellQuote(configDir)} claude --chrome, accept the trust question, choose the seat's Chrome with /chrome, then /exit (README, "Seats").`,
    );
  }

  // Again: another add-seat or remove-seat can have changed config.json during the read, and the sign-in can have gone.
  const now = setupConfig(machine, env);
  checkNewSeat(now, name, configDir, env);
  await checkSignIn(now, seat, { ...env, PATH: now.path });
  now.seats = [...listedSeats(now), seat];
  writeConfig(dir, now);
  print(
    `Added the seat "${name}" (${configDir}) to the context agent "${machine}". From its next tick, the dispatcher spreads the sessions over it and the other seats with room: no stop and start is needed. Doable shows the name "${name}" to your organization's members and to the Doable team (Settings > Context agent).`,
  );
}

// `remove-seat` (README, "Seats"): takes the seat `name` out of config.json. A session that runs on it goes on to its
// end; no new one starts on it. Its folder and its sign-in stay.
export function removeSeat({ machine, name }, env, print = console.log) {
  const config = setupConfig(machine, env);
  const dir = serviceDir(env, machine);
  if (name === undefined) fail("remove-seat needs --name <name>.");
  if (name === DEFAULT_SEAT) fail(`The seat "${DEFAULT_SEAT}" is the machine's own Claude login: it cannot be removed.`);
  const listed = listedSeats(config);
  const kept = listed.filter((seat) => seat?.name !== name);
  if (kept.length === listed.length) {
    const names = [DEFAULT_SEAT, ...addedSeatsOf(config).seats.map((seat) => seat.name)];
    fail(`The context agent "${machine}" has no seat "${name}". Its seats: ${names.join(", ")}.`);
  }
  if (kept.length === 0) delete config.seats;
  else config.seats = kept;
  writeConfig(dir, config);
  print(`Removed the seat "${name}" from the context agent "${machine}". A session that runs on it goes on to its end; no new session starts on it. Its folder and its sign-in stay.`);
}

// The config.json of the machine's folder that the start script names (`--dir`). The start script's commands take the
// folder, not the machine's name: setup can have put the folder of all machines in another place
// (DOABLE_CODE_AGENT_HOME), which the start script's environment does not hold.
export function machineConfig(dir) {
  if (!dir || !isAbsolute(dir) || !existsSync(join(dir, "config.json"))) fail("--dir must be the folder of a context agent that setup set up.");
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
// off (`page --port off`), which it prints when it runs. A page or a helper of a release before 0.10.0 (pageStart finds
// the older ones too) says "code agent" in place of "context agent".
const PAGE_LISTENS = /^The page of the (?:context|code) agent ".+": http:\/\/127\.0\.0\.1:\d+\/$/m;
const HELPER_RUNS = /^The helper of the (?:context|code) agent ".+" runs, with the page off\.$/m;

// The line that the helper prints with the page off (HELPER_RUNS).
export function helperRunsLine(machine) {
  return `The helper of the context agent "${machine}" runs, with the page off.`;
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
    ? `the page at ${pageAddress(page.port)} does not run (README, "The context agent's page")`
    : 'the helper (the page is off) does not run (README, "Services")';
  print(`${logTime()} ${what}; the start script starts it again. ${pageLogEnd(dir, mask)}`);
  return PAGE_NOT_RUNNING;
}

// What Doable asked for in the output of a session of a 0.7.0 loop (`claude -p --output-format stream-json`), as { update, restart,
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
    const result = saveResult(dir, { id: options.id, ok: options.ok, note: options.note, request: options.request });
    const what = result.ok ? "OK" : result.request === null ? "failed" : `failed; it blocked the request ${result.request}`;
    print(`Saved the result of ${options.id} (${what}). The helper takes it at its next round, in 30 seconds or less.`);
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
  "add-seat": ["--machine", "--name", "--config-dir"],
  "remove-seat": ["--machine", "--name"],
  page: ["--machine", "--port", "--pid-file"],
  browser: [],
  dispatch: ["--dir", "--plugin", "--scope"],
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
  "service result": ["--machine", "--id", "--ok", "--failed", "--note", "--request"],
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
    else if (name === "--request") options.request = value;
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
    else if (name === "--name") options.name = value;
    else if (name === "--config-dir") options.configDir = value;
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
  else if (command === "add-seat") await addSeat(options, env);
  else if (command === "remove-seat") removeSeat(options, env);
  else if (command === "browser") browser(env);
  else if (command === "page") {
    // Loaded only for this command: the page's module imports this one.
    const { page } = await import("./code-agent-page.mjs");
    await page(options, env);
  } else if (command === "dispatch") {
    // Loaded only for this command: the dispatcher's module imports this one.
    const { doableClient, realClock, runDispatcher, startSession } = await import("./code-agent-dispatcher.mjs");
    let update = null;
    if (options.plugin !== undefined || options.scope !== undefined) {
      checkUpdateTarget(options.plugin, options.scope);
      update = { plugin: options.plugin, scope: options.scope };
    }
    const doable = doableClient({ dir: options.dir, env });
    // `stop` and launchd's bootout end the start script's process group with SIGTERM, the sessions too. A SIGTERM to the
    // dispatcher alone ends it, not its sessions: the next dispatcher takes them over.
    const stopping = new AbortController();
    process.once("SIGTERM", () => stopping.abort());
    process.exit(await runDispatcher({ dir: options.dir, env, doable, startSession, clock: realClock, update, stopSignal: stopping.signal }));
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
  } else fail("Use setup, status, stop, start, remove, add-seat, remove-seat, page, browser or service (see the comment at the top of this file).");
}

// The real path: with a link in the path (a linked ~/.claude), the script must run, not end with no output.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
