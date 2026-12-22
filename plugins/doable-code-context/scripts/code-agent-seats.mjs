// The seats of a code agent machine (README, "Seats"). A seat is one Claude login of the organization's Claude plan: on
// this machine, one Claude config folder. The machine's own login is always the seat `default`: the start script's
// environment, with no change of CLAUDE_CONFIG_DIR. config.json can add seats, in the order that they were added:
//   "seats": [{ "name": "<name>", "configDir": "<absolute path>" }]
// Each added seat's folder has its own sign-in, user MCP servers and Chrome pairing. `add-seat` makes the rest of it
// match the default login (SEAT_LINKS and the import line of CLAUDE.md), so that a session reads the same instructions,
// settings, skills, agents, commands, output styles, plugins and memory on each seat. The dispatcher spreads the
// sessions over the seats with room (chooseSeat, code-agent-dispatcher.mjs): each seat's Chrome profile is signed in
// to the sites that the sessions use. A used-up seat comes last, then the fewest sessions, the lowest use and the seat
// that waited longest since its last start (so the seats take turns), then the order of config.json. The helper reads
// each seat's plan usage (code-agent-service-checks.mjs), which the dispatcher uses to choose; `add-seat`,
// `remove-seat` and `status` (code-agent-service.mjs) and the page (code-agent-page.mjs) show them. An added seat that
// differs from `default` (its files now, or the start of its last session) shows in `status`, on the page and in
// Doable's Settings > Context agent, there by kind only (DIFFER_KINDS).
// Doable shows a seat's name to the organization's members and to the Doable team, never its account.
//
// This module imports no other script of the plugin.

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

// The machine's own login.
export const DEFAULT_SEAT = "default";
// A seat's name: Doable checks the same form.
export const SEAT_NAME = /^[A-Za-z0-9._-]{1,32}$/;
// The seats that config.json can add, besides `default`: Doable takes at most 9 seats in a report.
export const MAX_ADDED_SEATS = 8;
// The variables that hold a Claude credential: each one wins over the folder's own sign-in, so a session or a read on
// an added seat runs without them.
export const SEAT_CREDENTIAL_VARIABLES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
];

// The words for a plan window of Claude Code's `rateLimitType`, in status, service.log and the page.
const WINDOW_WORDS = {
  five_hour: "5 hours",
  seven_day: "week",
  seven_day_opus: "week, one model",
  seven_day_sonnet: "week, one model",
  seven_day_overage_included: "week, one model",
  overage: "extra usage",
};

// The words for the window of a plan limit: "plan" for a window that this release does not know, or none.
export function windowWords(limitType) {
  return Object.hasOwn(WINDOW_WORDS, limitType ?? "") ? WINDOW_WORDS[limitType] : "plan";
}

// Why the added seat `seat` of config.json cannot be one (fixed words), or null. `earlier` holds the added seats before
// it that can be.
export function addedSeatProblem(seat, earlier) {
  if (seat === null || typeof seat !== "object" || Array.isArray(seat)) return 'a seat that is not { "name", "configDir" }';
  const { name, configDir } = seat;
  if (typeof name !== "string" || !SEAT_NAME.test(name)) return `the name ${JSON.stringify(String(name)).slice(0, 40)} is not 1 to 32 letters, digits, ".", "_" or "-"`;
  if (name === DEFAULT_SEAT) return `the name "${DEFAULT_SEAT}" is the machine's own login`;
  if (earlier.some((other) => other.name === name)) return `the name "${name}" is another seat's`;
  if (typeof configDir !== "string" || !isAbsolute(configDir) || configDir.endsWith("/")) return `the folder of the seat "${name}" is not an absolute path with no "/" at its end`;
  if (earlier.some((other) => other.configDir === configDir)) return `the folder of the seat "${name}" is another seat's`;
  if (earlier.length >= MAX_ADDED_SEATS) return `${MAX_ADDED_SEATS} seats are added already, so "${name}" is not one`;
  return null;
}

// The added seats of config.json (`config`, as parsed), in their order: { seats: [{ name, configDir }], problems },
// with fixed words in `problems` for each entry that cannot be a seat (a person changed the file by hand). Such an
// entry is left out, and the other seats work.
export function addedSeatsOf(config) {
  const listed = config?.seats ?? [];
  if (!Array.isArray(listed)) return { seats: [], problems: ['"seats" is not a list'] };
  const seats = [];
  const problems = [];
  for (const seat of listed) {
    const problem = addedSeatProblem(seat, seats);
    if (problem === null) seats.push({ name: seat.name, configDir: seat.configDir });
    else problems.push(problem);
  }
  return { seats, problems };
}

// The seats of config.json, `default` first: `default` has no configDir (null).
export function seatsOf(config) {
  return [{ name: DEFAULT_SEAT, configDir: null }, ...addedSeatsOf(config).seats];
}

// The environment of a `claude` call on `seat`: `env` for `default`; for an added seat, its folder in CLAUDE_CONFIG_DIR
// and no credential variable.
export function seatEnv(env, seat) {
  const own = { ...env };
  if (seat.configDir === null) return own;
  own.CLAUDE_CONFIG_DIR = seat.configDir;
  for (const name of SEAT_CREDENTIAL_VARIABLES) delete own[name];
  return own;
}

// ---------------------------------------------------------------------------------------------------------------------
// The seat of a session
// ---------------------------------------------------------------------------------------------------------------------

// A read of a seat's plan usage counts for the seat choice for 30 minutes (the helper reads each seat every 10).
export const USE_READ_FOR_MS = 30 * 60 * 1000;

// A seat whose use is at this percent or above is used up: a session on it would stop at the plan limit at once.
export const USED_UP_PERCENT = 100;

// The seat of the next session among `seats` (config order, `default` first), or null when none has room
// (`hasRoom(name)`). The keys, compared one after the other:
// 1. A used-up seat (`use(name)` at 100 or above) comes after each seat whose use is below 100 or not known. The plan
//    limit mark (hasRoom) comes only after a session on such a seat ends, so the read must keep sessions off it first.
// 2. The fewest sessions that run on the seat now (`sessions(name)`).
// 3. The lowest use (`use(name)`: the highest percent of its windows of all models, or null when no recent read gives
//    one); a seat with no read comes after each seat with one.
// 4. The longest time since a session last started on the seat (`lastStart(name)`: ms, or null when none started since
//    the dispatcher's start, which comes first). So the seats take turns while their use is the same or not known.
// 5. The order of config.json.
// So the sessions spread over the seats, each with its own Chrome profile and its own part of the plan.
export function chooseSeat(seats, { hasRoom, sessions, use, lastStart }) {
  // The keys of a seat, in the order above: used up (1) after not (0); sessions; no read (1) after a read (0), then
  // the use; never started (0) before started (1), then the start time; the index.
  const keyOf = (seat, index) => {
    const used = use(seat.name);
    const started = lastStart(seat.name);
    return [used !== null && used >= USED_UP_PERCENT ? 1 : 0, sessions(seat.name), used === null ? 1 : 0, used ?? 0, started === null ? 0 : 1, started ?? 0, index];
  };
  const before = (a, b) => {
    const at = a.findIndex((value, i) => value !== b[i]);
    return at >= 0 && a[at] < b[at];
  };
  let best = null;
  for (const [index, seat] of seats.entries()) {
    if (!hasRoom(seat.name)) continue;
    const key = keyOf(seat, index);
    if (best === null || before(key, best.key)) best = { seat, key };
  }
  return best?.seat ?? null;
}

// The use of the seat `name` in the helper's service-state.json (`state`, as parsed, or null when there is none): the
// highest percent of the windows of all models of its last read (`plan_limits` and `plan_limits_read_at` for
// `default`, `plan_limits_by_seat[name]` = { limits, read_at } for an added seat), or null when that read is older than
// 30 minutes at `now`, is not there, or has no such window. A window of all models has `model` null: the session window
// and the week of all models. A week of one model (planUsage: "(Sonnet only)", "(Fable)") does not count: when it is
// full, the seat can still run sessions on the other models, and it would keep the seat used up for up to a week. A
// session that ends at such a limit marks the seat with the plan limit until its reset, as for any other limit. A part
// in another form, as a newer or an older release could write it, reads as no read.
export function seatUse(state, name, now) {
  if (state === null || typeof state !== "object") return null;
  const read = name === DEFAULT_SEAT ? { limits: state.plan_limits, read_at: state.plan_limits_read_at } : state.plan_limits_by_seat?.[name];
  if (read === null || typeof read !== "object" || !Array.isArray(read.limits) || typeof read.read_at !== "string") return null;
  const at = Date.parse(read.read_at);
  if (!Number.isFinite(at) || now - at > USE_READ_FOR_MS) return null;
  const percents = read.limits
    .filter((limit) => limit?.model === null)
    .map((limit) => limit.used_percent)
    .filter((percent) => typeof percent === "number" && Number.isFinite(percent));
  return percents.length === 0 ? null : Math.max(...percents);
}

// ---------------------------------------------------------------------------------------------------------------------
// The default login's files on a seat (add-seat, README "Seats")
// ---------------------------------------------------------------------------------------------------------------------

// The files and folders of a Claude config folder that a session reads from its own folder only, which an added seat
// gets as a symbolic link to the default login's, in this order. CLAUDE.md is not one: the seat's CLAUDE.md imports the
// default login's (importLine), so that the relative imports inside it are read from the default login's folder.
// `.claude.json` is never linked: it holds the seat's account, its user MCP servers and its Chrome pairing. Nor is a
// settings.json that gives a Claude credential (settingsCredentials).
export const SEAT_LINKS = ["rules", "settings.json", "skills", "agents", "commands", "output-styles", "plugins", "projects"];
const SEAT_IMPORT = "CLAUDE.md";
const SETTINGS = "settings.json";

// The default login's Claude config folder: the one of `env` (CLAUDE_CONFIG_DIR), else ~/.claude, as an absolute path.
export function defaultConfigDir(env) {
  return resolve(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
}

// The config file of Claude Code of the seat whose folder is `configDir`, or of the default login (null): in the
// folder of CLAUDE_CONFIG_DIR, else in the home folder.
export function seatClaudeFile(configDir, env) {
  return join(configDir ?? (env.CLAUDE_CONFIG_DIR || homedir()), ".claude.json");
}

// The one line of an added seat's CLAUDE.md: Claude Code's import of the default login's CLAUDE.md.
export function importLine(defaultDir) {
  return `@${join(defaultDir, SEAT_IMPORT)}`;
}

// The errors of a path that leads to nothing that can be read: no such entry, a part of the path that is a file, a link
// in a loop, or a folder on the way with no search permission.
const UNREADABLE_PATH = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES"]);

// Whether `path` is there itself (a link counts, also one that leads nowhere). A path that cannot be read is not.
function present(path) {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    if (UNREADABLE_PATH.has(error.code)) return false;
    throw error;
  }
}

// The errors of a file that cannot be read: those of UNREADABLE_PATH, a folder in place of the file, and a file with no
// read permission (EACCES, or EPERM where the system refuses it).
const UNREADABLE_FILE = new Set([...UNREADABLE_PATH, "EISDIR", "EPERM"]);

// The text of the file `path`, or null when it cannot be read (UNREADABLE_FILE): each caller then takes the file as
// one with nothing in it for the seat (a seat's CLAUDE.md that does not import default's, a settings.json with no
// credential, a .claude.json that trusts no folder). So one seat's bad file shows as a difference of that seat, and the
// helper's report, the page and `status` go on for every seat. Other errors throw.
export function readTextOrNull(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (UNREADABLE_FILE.has(error.code)) return null;
    throw error;
  }
}

function realOrNull(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    // A link whose target is gone, or a part of the path that is not there or cannot be read.
    if (UNREADABLE_PATH.has(error.code)) return null;
    throw error;
  }
}

// The file or folder that `path` leads to (links followed), or null.
function statOrNull(path) {
  try {
    return statSync(path, { throwIfNoEntry: false }) ?? null;
  } catch (error) {
    if (UNREADABLE_PATH.has(error.code)) return null;
    throw error;
  }
}

// Whether `a` and `b` lead to the same file or folder: the same device and inode. A path in another case on a file
// system that ignores case (macOS), or through a link or a firmlink, is the same one, which a compare of the paths
// misses.
function sameFile(a, b) {
  const one = statOrNull(a);
  const other = statOrNull(b);
  return one !== null && other !== null && one.dev === other.dev && one.ino === other.ino;
}

// Whether the folder `outer` is the file or folder `inner`, or a folder above it, by sameFile.
export function holdsPath(outer, inner) {
  const start = realOrNull(inner);
  if (start === null || statOrNull(outer) === null) return false;
  for (let path = start; ; path = dirname(path)) {
    if (sameFile(outer, path)) return true;
    if (dirname(path) === path) return false;
  }
}

// How each item of the default login (CLAUDE.md, then SEAT_LINKS) is on the seat whose folder is `seatDir`, as
// [{ item, state }]:
// - `absent`: the default login has no such item, or only a link whose target is gone: nothing to match;
// - `matches`: CLAUDE.md is the import line; a link item is a symbolic link to the same file or folder as the default
//   login's;
// - `missing`: the seat has none;
// - `shared`: the default login's item is a link to the seat's own, so both read the same. A move of the seat's would
//   leave the default login's link with nothing to read, or with a loop once the seat links back;
// - `inside`: the default login's item is a link to a place inside the seat's own. They differ, and a move of the
//   seat's would take the default login's away;
// - `own`: the seat has one of its own (also a link to another place), which the default login's item does not read;
// - `credential`: only for settings.json, when the default login's gives a Claude credential (settingsCredentials, in
//   `credentials`): the seat must not read it, so it keeps its own or none. `linked` says whether the seat's is a link
//   to the default login's, which add-seat takes away.
// A default login's item counts as read through the seat's when it is the seat's item or inside it (by device and
// inode, holdsPath), unless the seat's is a link and the default login's is not (the seat's link then points into the
// default login's). A seat folder that is the default login's folder itself (another case of its path, or a firmlink)
// has each item `shared`, so that nothing of it moves.
export function seatItemStates(defaultDir, seatDir) {
  const sameFolder = sameFile(defaultDir, seatDir);
  const credentials = settingsCredentials(defaultDir);
  return [SEAT_IMPORT, ...SEAT_LINKS].map((item) => {
    const theirs = join(defaultDir, item);
    const ours = join(seatDir, item);
    const target = realOrNull(theirs);
    if (target === null) return { item, state: "absent" };
    if (sameFolder) return { item, state: "shared" };
    const linked = present(ours) && lstatSync(ours).isSymbolicLink() && sameFile(ours, theirs);
    if (item === SETTINGS && credentials.length > 0) return { item, state: "credential", credentials, linked };
    if (!present(ours)) return { item, state: "missing" };
    const stat = lstatSync(ours);
    const own = realOrNull(ours);
    // A CLAUDE.md that cannot be read does not import default's (readTextOrNull): it counts as the seat's own.
    const matches = item === SEAT_IMPORT ? stat.isFile() && readTextOrNull(ours)?.trim() === importLine(defaultDir) : linked;
    if (matches) return { item, state: "matches" };
    const through = own !== null && holdsPath(own, target) && !(stat.isSymbolicLink() && !lstatSync(theirs).isSymbolicLink());
    if (through) return { item, state: sameFile(own, target) ? "shared" : "inside" };
    return { item, state: "own" };
  });
}

// What, in the default login's settings.json in `defaultDir`, gives a session a Claude credential: each key of its
// `env` in SEAT_CREDENTIAL_VARIABLES, then `apiKeyHelper`, each with a value. Claude Code applies both to each session,
// and both win over the folder's own sign-in, so a seat that linked this settings.json would run on the default
// login's credential. No file, one that cannot be read (readTextOrNull), or one that is not a JSON object, gives none:
// Claude Code applies none of it. Only the names leave this function, never a value.
export function settingsCredentials(defaultDir) {
  const text = readTextOrNull(join(defaultDir, SETTINGS));
  if (text === null) return [];
  let settings;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    // The error of JSON.parse quotes the text, which can hold a key: it goes nowhere.
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return [];
  const given = (holder, key) => holder !== null && typeof holder === "object" && Object.hasOwn(holder, key) && holder[key] !== null && holder[key] !== "";
  const found = SEAT_CREDENTIAL_VARIABLES.filter((name) => given(settings.env, name));
  if (given(settings, "apiKeyHelper")) found.push("apiKeyHelper");
  return found;
}

// The paths that Claude Code looks up for its trust of the folder `folder`: the folder and each folder above it, from
// its path as given and from its real path, since a trust of a folder above counts for the folders in it (and Claude
// Code then writes no record of the folder's own). The home folder is left out: Claude Code keeps no record of its
// trust, which holds for one session only.
function trustPaths(folder) {
  const home = new Set([homedir(), realOrNull(homedir())]);
  const paths = new Set();
  for (const start of [resolve(folder), realOrNull(folder)]) {
    if (start === null) continue;
    for (let path = start; ; path = dirname(path)) {
      if (!home.has(path)) paths.add(path);
      if (dirname(path) === path) break;
    }
  }
  return [...paths];
}

// Whether the Claude Code of the config file `file` trusts the workspace folder `folder`: the `projects` entry of one
// of trustPaths has `hasTrustDialogAccepted` true. No file, one that cannot be read (readTextOrNull), or one that is
// not valid JSON, trusts none.
export function folderTrusted(file, folder) {
  const text = readTextOrNull(file);
  if (text === null) return false;
  let config;
  try {
    config = JSON.parse(text);
  } catch (error) {
    // The error of JSON.parse quotes the text, which can hold keys of MCP servers: it goes nowhere.
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  const projects = config?.projects;
  if (projects === null || typeof projects !== "object") return false;
  return trustPaths(folder).some((path) => projects[path]?.hasTrustDialogAccepted === true);
}

// The checks of the seat `seat` against the default login of `env`, for the workspace folder `folder`: its items
// (seatItemStates), and whether each login trusts that folder. `defaultTrust` is the default login's trust, when the
// caller read it already for another seat.
export function seatFileChecks(seat, env, folder, defaultTrust = folderTrusted(seatClaudeFile(null, env), folder)) {
  return {
    items: seatItemStates(defaultConfigDir(env), seat.configDir),
    trust: { default: defaultTrust, seat: folderTrusted(seatClaudeFile(seat.configDir, env), folder) },
  };
}

// The newest time (ms) at which an item of the seat whose folder is `seatDir` (CLAUDE.md, then SEAT_LINKS) changed in
// that folder (the time of the entry itself, not of what a link leads to), or null when it has none. add-seat writes
// each item that it makes match, so a time after the init of the seat's last session means that the init came before.
export function seatItemsChangedAt(seatDir) {
  let newest = null;
  for (const item of [SEAT_IMPORT, ...SEAT_LINKS]) {
    const path = join(seatDir, item);
    if (!present(path)) continue;
    const at = lstatSync(path).mtimeMs;
    if (newest === null || at > newest) newest = at;
  }
  return newest;
}

// ---------------------------------------------------------------------------------------------------------------------
// What differs from `default`
// ---------------------------------------------------------------------------------------------------------------------

// The kinds in which an added seat can differ from `default`, in this order: the words that leave the machine (the
// helper's report, `differs`), which Doable shows in words of its own.
export const DIFFER_KINDS = ["instructions", "settings", "memory", "mcp_servers", "plugins", "skills", "agents", "commands", "output_style", "model", "browser", "folder_trust"];
// The words of each kind, on this machine (status, service.log, the page), as Doable has them.
export const DIFFER_WORDS = {
  instructions: "CLAUDE.md and rules",
  settings: "settings",
  memory: "memory",
  mcp_servers: "MCP servers",
  plugins: "plugins",
  skills: "skills",
  agents: "agents",
  commands: "commands",
  output_style: "output style",
  model: "model",
  browser: "browser",
  folder_trust: "trust of the workspace folder",
};
const ITEM_KINDS = {
  "CLAUDE.md": "instructions",
  rules: "instructions",
  "settings.json": "settings",
  projects: "memory",
  skills: "skills",
  agents: "agents",
  commands: "commands",
  plugins: "plugins",
  "output-styles": "output_style",
};

// The tools of Claude in Chrome start with this.
const CHROME_TOOL = "mcp__claude-in-chrome__";
const DIGEST_LIST_LIMIT = 200;
const DIGEST_NAME_CHARS = 100;

const digestText = (value) => (typeof value === "string" ? value.slice(0, DIGEST_NAME_CHARS) : null);
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// The entries of a list of an init event: a string, or an object with a string `name` (`fields` gives its other
// fields); another entry is left out. Sorted by name, then the first 200: so two lists with the same entries in another
// order keep the same ones.
function digestList(list, fields) {
  if (!Array.isArray(list)) return [];
  const kept = [];
  for (const entry of list) {
    const name = typeof entry === "string" ? entry : typeof entry?.name === "string" ? entry.name : null;
    if (name === null) continue;
    kept.push({ name: name.slice(0, DIGEST_NAME_CHARS), ...fields(typeof entry === "string" ? {} : entry) });
  }
  return kept.sort(byName).slice(0, DIGEST_LIST_LIMIT);
}

const names = (list) => digestList(list, () => ({})).map((entry) => entry.name);

// The parts of a session's `system` `init` event that a seat can change, in a short form that dispatcher.json keeps
// for each seat: its MCP servers with their states, its plugins with their versions (null when the event gives none),
// its skills and agents, its output style and model, and whether it has the tools of Claude in Chrome. A digest that a
// release wrote (dispatcher.json) reads the same way: so a part in another form reads as none.
export function initDigest(event) {
  return {
    mcp_servers: digestList(event?.mcp_servers, (entry) => ({ status: digestText(entry.status) })),
    plugins: digestList(event?.plugins, (entry) => ({ version: digestText(entry.version) })),
    skills: names(event?.skills),
    agents: names(event?.agents),
    output_style: digestText(event?.output_style),
    model: digestText(event?.model),
    browser: event?.browser === true || (Array.isArray(event?.tools) && event.tools.some((tool) => typeof tool === "string" && tool.startsWith(CHROME_TOOL))),
  };
}

// The words of what a list of the seat's digest has that the base's lacks and the other way round, and of a field
// (`field`) whose value differs by `same`, for this machine only.
function listWords(seatList, baseList, field = null, same = (a, b) => a === b) {
  const base = new Map(baseList.map((entry) => [entry.name ?? entry, entry]));
  const own = new Map(seatList.map((entry) => [entry.name ?? entry, entry]));
  const words = [];
  for (const [name, entry] of base) {
    if (!own.has(name)) words.push(`${name} is missing`);
    else if (field !== null && !same(own.get(name)[field], entry[field])) words.push(`${name} is ${own.get(name)[field] ?? "none"} (default: ${entry[field] ?? "none"})`);
  }
  for (const name of own.keys()) if (!base.has(name)) words.push(`${name} is extra`);
  return words;
}

// The states of an MCP server at a session's start that can be temporary: `pending`, the server still connects (as just
// after a wake from a sleep), and `failed`, the server could not connect at that start (it was down, or a VPN was off).
// The two digests that initDifferences compares can be hours apart, so such a state says nothing of the seat itself:
// it counts as no difference of the state. Other states still differ (for example `connected` against `needs-auth`:
// the seat is not signed in to that server or connector), and a server that one digest lacks still differs.
const TEMPORARY_SERVER_STATES = new Set(["pending", "failed"]);
const sameServerState = (a, b) => a === b || TEMPORARY_SERVER_STATES.has(a) || TEMPORARY_SERVER_STATES.has(b);

// What differs between the digest of an added seat's last session start (`seat`) and that of `default` (`base`), as
// [{ kind, words }] in the order of DIFFER_KINDS: the words name each item, for this machine only.
export function initDifferences(seat, base) {
  const one = initDigest(seat);
  const other = initDigest(base);
  const found = [];
  const add = (kind, words) => {
    if (words.length > 0) found.push({ kind, words: words.join(", ") });
  };
  add("mcp_servers", listWords(one.mcp_servers, other.mcp_servers, "status", sameServerState));
  add("plugins", listWords(one.plugins, other.plugins, "version"));
  add("skills", listWords(one.skills, other.skills));
  add("agents", listWords(one.agents, other.agents));
  for (const kind of ["output_style", "model"]) add(kind, one[kind] === other[kind] ? [] : [`${one[kind] ?? "none"} (default: ${other[kind] ?? "none"})`]);
  if (one.browser !== other.browser) add("browser", [one.browser ? "its sessions have Claude in Chrome, and default's do not" : "its sessions have no Claude in Chrome, and default's have it"]);
  return found;
}

// The words of an item of the seat in each state that differs from the default login's (seatItemStates).
const ITEM_STATE_WORDS = {
  missing: (item) => `${item} is missing`,
  own: (item) => (item === SEAT_IMPORT ? `${item} does not import default's` : `${item} is the seat's own, not default's`),
  inside: (item) => `${item} is the seat's own, and default's is a link to a place inside it`,
};

// What differs between an added seat's files and the default login's (seatFileChecks), as [{ kind, words }]: each item
// that is missing or the seat's own (also one that the default login's links into), a settings.json that the seat
// cannot link since the default login's gives a credential (by its names only), and the trust of the workspace folder
// when `default` trusts it and the seat does not.
export function seatFileDifferences({ items, trust }) {
  const found = [];
  for (const one of items) {
    const { item, state } = one;
    if (state === "credential") found.push({ kind: ITEM_KINDS[item], words: `${item} is not default's, since default's gives a Claude credential (${one.credentials.join(", ")})` });
    if (!Object.hasOwn(ITEM_STATE_WORDS, state)) continue;
    found.push({ kind: ITEM_KINDS[item], words: ITEM_STATE_WORDS[state](item) });
  }
  if (trust.default && !trust.seat) found.push({ kind: "folder_trust", words: "its Claude Code does not trust the workspace folder" });
  return found;
}

// `differences` ([{ kind, words }]) with one entry for each kind, in the order of DIFFER_KINDS.
export function mergedDifferences(differences) {
  return DIFFER_KINDS.filter((kind) => differences.some((one) => one.kind === kind)).map((kind) => ({
    kind,
    words: differences
      .filter((one) => one.kind === kind)
      .map((one) => one.words)
      .join(", "),
  }));
}

// The kinds of `differences`, each once, in the order of DIFFER_KINDS: what leaves the machine.
export function differKinds(differences) {
  return mergedDifferences(differences).map((one) => one.kind);
}
