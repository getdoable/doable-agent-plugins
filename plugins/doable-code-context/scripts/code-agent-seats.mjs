// The seats of a code agent machine (README, "Seats"). A seat is one Claude login of the organization's Claude plan: on
// this machine, one Claude config folder. The machine's own login is always the seat `default`: the start script's
// environment, with no change of CLAUDE_CONFIG_DIR. config.json can add seats, in the order that they were added:
//   "seats": [{ "name": "<name>", "configDir": "<absolute path>" }]
// Each added seat's folder has its own sign-in, plugins, settings and Chrome pairing. The dispatcher starts a session on
// the first seat with room (code-agent-dispatcher.mjs); the helper reads each seat's plan usage
// (code-agent-service-checks.mjs); `add-seat`, `remove-seat` and `status` (code-agent-service.mjs) and the page
// (code-agent-page.mjs) show them. Doable shows a seat's name to the organization's members and to the Doable team,
// never its account.
//
// This module imports no other script of the plugin.

import { isAbsolute } from "node:path";

// The machine's own login.
export const DEFAULT_SEAT = "default";
// A seat's name: Doable checks the same form.
export const SEAT_NAME = /^[A-Za-z0-9._-]{1,32}$/;
// The seats that config.json can add, besides `default`: Doable takes at most 9 seats in a report.
export const MAX_ADDED_SEATS = 8;
// The variables that hold a Claude credential: each one wins over the folder's own sign-in, so a session or a read on an
// added seat runs without them.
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

// The added seats of config.json (`config`, as parsed), in their order: { seats: [{ name, configDir }], problems }, with
// fixed words in `problems` for each entry that cannot be a seat (a person changed the file by hand). Such an entry is
// left out, and the other seats work.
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
