// How much of the machine's Claude plan is used, and the tokens of the code agent's own sessions (README, "Claude plan
// usage and tokens"). The helper (code-agent-service-checks.mjs) sends both to Doable with its report, and Doable shows
// them in Settings > Context agent.
//
// - The plan: the helper runs Claude Code's local command `/usage` (PLAN_USAGE_ARGS), which makes no model request. Its
//   text has one line for each window of the plan, then a long part about the person's skills, agents and habits. This
//   module reads only the window lines. The rest of the text leaves this module in no form, also not in an error.
// - The tokens: usage.jsonl in the machine's folder, readable only by its owner, one line for each session that ended
//   and gave its count: {"at", "session_id", "seat", "input", "output", "cache_read", "cache_write"} (`seat`, the name
//   of the session's seat, since plugin 0.9.0). Only the dispatcher writes it (code-agent-dispatcher.mjs), and lines
//   older than 8 days go.
// - How a session ended (sessionEndOf): at its seat's plan limit, on a sign-in that does not work, or another way. The
//   dispatcher reads it from the end of the session's output.
// - Whether a seat has a Claude sign-in (signInOf): `add-seat` runs Claude Code's local command `auth status`
//   (SIGN_IN_ARGS) on the seat's folder before it adds the seat.
//
// This module imports no other script of the plugin.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_LINES_MS = 8 * DAY_MS;

// The arguments of `claude` for one read of the plan's usage: no session file, no MCP server and no settings file.
export const PLAN_USAGE_ARGS = ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""];

// The arguments of `claude` for the check of a seat's sign-in: Claude Code's local command `auth status`, which reads
// only this computer's keychain (or the folder's credentials file) and makes no request. With `--help`, any Claude Code
// only prints a help and runs nothing, so `add-seat` first looks there whether this Claude Code has the command: an
// older Claude Code would take "auth status" as a prompt for a model.
export const SIGN_IN_HELP_ARGS = ["auth", "status", "--help"];
export const SIGN_IN_ARGS = ["auth", "status"];

// Whether the help that SIGN_IN_HELP_ARGS gave (`output`) is the help of `claude auth status` (Claude Code 2.1.351:
// "Usage: claude auth status [options]"). An older Claude Code gives the help of `claude` or of `claude auth`.
export function hasSignInCheck(output) {
  return /^Usage: \S+ auth status\b/m.test(output);
}

// What one run of `claude` with SIGN_IN_ARGS gave (`output`, its standard output): { signedIn } from its JSON (Claude
// Code 2.1.351 prints {"loggedIn": false, ...} and ends with exit code 1 for a folder with no sign-in) or from its text
// form ("Not logged in. ...", "Login method: ..."); else { problem }, fixed words.
export function signInOf(output) {
  const answer = parseJson(output);
  if (typeof answer?.loggedIn === "boolean") return { signedIn: answer.loggedIn };
  if (/^Not logged in\b/m.test(output)) return { signedIn: false };
  if (/^Login method: /m.test(output)) return { signedIn: true };
  return { problem: 'its answer is not one of "claude auth status"' };
}

// One window's line of `/usage`, for example:
//   Current session: 12% used · 29m of 5h · resets Dec 15 at 4pm (America/Los_Angeles)
//   Current week (all models): 85% used · day 4 of 7 · resets Dec 19 at 8am (America/Los_Angeles)
// Doable takes at most 60 characters of the model and of the reset, on one line and with no code, and at most LIMITS_MAX
// windows. It refuses a whole report for other text, so a line with a backtick, a control character or a line separator
// is no window's.
const WINDOW_LINE = /^Current (?:session|week \(([^()·`\p{C}\p{Zl}\p{Zp}]{1,60})\)): (\d{1,3})% used(?: · (?!resets )[^·]{1,40})?(?: · resets ([^·`\p{C}\p{Zl}\p{Zp}]{1,60}))?$/u;
const LIMITS_MAX = 8;

export const USAGE_FILE = "usage.jsonl";

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    // Not JSON. The error of JSON.parse quotes the text, so it goes nowhere.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// What one run of `claude` with PLAN_USAGE_ARGS gave (`output` is its standard output): { limits }, the windows of the
// plan as a report holds them; { sentToModel: true } when the answer has a turn or a cost, so this Claude Code took
// "/usage" as a prompt; or { problem }, fixed words on why there are none. The output is the result event alone, or,
// where the person turned on Claude Code's verbose output, the list of all events.
export function planUsage(output) {
  const parsed = parseJson(output);
  const answer = Array.isArray(parsed) ? parsed.findLast((event) => event?.type === "result") : parsed;
  if (answer?.num_turns > 0 || answer?.total_cost_usd > 0) return { sentToModel: true };
  if (typeof answer?.result !== "string") return { problem: "it gave no answer in JSON" };
  const limits = answer.result
    .split("\n")
    .map((line) => WINDOW_LINE.exec(line.trim()))
    .filter((found) => found !== null)
    .map(([line, model, percent, resets]) => ({
      window: line.startsWith("Current session") ? "five_hours" : "week",
      // Claude Code writes a week of one model as "(Fable)" or "(Sonnet only)".
      model: model === undefined || model === "all models" ? null : model.replace(/ only$/, ""),
      used_percent: Math.min(Number(percent), 100),
      resets: resets ?? null,
    }));
  if (limits.length === 0) return { problem: "its answer has no line of the plan's usage" };
  return { limits: limits.slice(0, LIMITS_MAX) };
}

// The tokens of the session `sessionId`, from the newest result event of its output (`output` can also hold other
// sessions), as { input, output, cache_read, cache_write }, or null when it gave no count. `modelUsage` holds the
// session's subagents too; the event's `usage` does not.
export function sessionTokens(output, sessionId) {
  const event = output
    .split("\n")
    .filter((line) => line.includes('"modelUsage"'))
    .map(parseJson)
    .findLast((one) => one?.type === "result" && one.session_id === sessionId);
  const models = Object.values(event?.modelUsage ?? {});
  const sum = (key) => models.reduce((total, model) => total + model[key], 0);
  const tokens = { input: sum("inputTokens"), output: sum("outputTokens"), cache_read: sum("cacheReadInputTokens"), cache_write: sum("cacheCreationInputTokens") };
  // Doable refuses a whole report for a count that is not a whole number: a form that this release does not know
  // counts as no count.
  return models.length > 0 && Object.values(tokens).every(Number.isSafeInteger) ? tokens : null;
}

// Claude Code's `limit_kind` of a `usage_limit_reached` error (Claude Code 2.1.353): the seat's own plan windows, and
// the kinds where the seat's account itself cannot run sessions. Every other kind is the organization's (a spend cap,
// credits, a shared pool): another seat does not help with it.
const SEAT_LIMIT_KINDS = ["session", "weekly", "model"];
const PERSON_LIMIT_KINDS = ["member_disabled", "seat_tier", "group_zero"];
// Claude Code's texts of an organization's limit, which another seat does not help with either.
const ORGANIZATION_TEXTS = [
  "Your org is out of usage",
  "Your usage allocation has been disabled",
  "Your group's usage limit",
  "You've hit your team's shared budget",
  "You've hit your monthly spend limit",
  "You've hit your channel's monthly spend limit",
  "You're out of usage credits",
  "You're out of extra usage",
  "Your seat type doesn't include",
];
// The result text of an older Claude Code at the plan limit, with the reset in epoch seconds.
const OLD_LIMIT_TEXT = /^Claude AI usage limit reached\|(\d{9,11})$/;
// The result text of a seat's own plan limit, when the result has no `api_error`.
const SEAT_LIMIT_TEXT = /^You['’]ve hit your (?:session|5-hour|weekly|Opus|Sonnet|Fable|usage) limit/;
// The starts of the result texts of a sign-in that does not work.
const SIGN_IN_TEXTS = ["Not logged in", "Login reached its time limit", "Failed to authenticate", "Invalid API key"];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The text of an assistant event's message.
function messageText(event) {
  const content = event.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

// A reset in epoch seconds, or null.
function resetOf(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

// How the session `sessionId` ended, from the end of its output (`output` can also hold other sessions): { kind:
// "plan_limit", resetsAt, limitType } (the seat's own plan is at its limit: the reset in epoch seconds and Claude Code's
// rateLimitType, each or null), { kind: "sign_in", text } (the seat's sign-in does not work), { kind:
// "seat_needs_admin", text } (the seat's account cannot run sessions: a plan admin must act), or null for any other
// end, an organization's limit too. Only the session's main thread counts: a subagent's limit does not end it.
export function sessionEndOf(output, sessionId) {
  const events = output
    .split("\n")
    .filter((line) => line.includes(sessionId))
    .map(parseJson)
    .filter((event) => isObject(event) && event.session_id === sessionId && (event.parent_tool_use_id ?? null) === null);
  const isAssistant = (event) => event.type === "assistant";
  // The deciding event: the newest result; with none (a session that was stopped), an error message of the API that
  // no ordinary message of the session follows. The end's message: the error message of the API just before it.
  let deciding = null;
  let endMessage = null;
  const resultAt = events.findLastIndex((event) => event.type === "result");
  if (resultAt >= 0) {
    deciding = events[resultAt];
    const before = events.slice(0, resultAt).findLast(isAssistant);
    if (before?.is_api_error_message === true) endMessage = before;
  } else {
    const last = events.findLast(isAssistant);
    if (last?.is_api_error_message === true) deciding = endMessage = last;
  }
  if (deciding === null) return null;
  const isResult = deciding.type === "result";
  const text = isResult ? (typeof deciding.result === "string" ? deciding.result : "") : messageText(deciding);
  // The limit's record: the newest error message of the API at the limit, else the newest refusal of the plan.
  const limitMessage = events.findLast((event) => isAssistant(event) && event.api_error === "usage_limit_reached" && isObject(event.api_error_params?.rate_limit_info));
  const refusal = events.findLast((event) => event.type === "rate_limit_event" && event.rate_limit_info?.status === "rejected");
  const info = limitMessage?.api_error_params.rate_limit_info ?? refusal?.rate_limit_info ?? null;
  const record = { resetsAt: resetOf(info?.resetsAt), limitType: typeof info?.rateLimitType === "string" ? info.rateLimitType : null };
  const isError = isResult && deciding.is_error === true;
  const noApiError = (deciding.api_error ?? null) === null;
  const atLimit = deciding.api_error === "usage_limit_reached" || (isError && noApiError && deciding.api_error_status === 429 && endMessage?.api_error === "usage_limit_reached");
  if (atLimit) {
    const limitKind = [endMessage, deciding, limitMessage].map((event) => event?.api_error_params?.limit_kind).find((kind) => typeof kind === "string") ?? null;
    if (PERSON_LIMIT_KINDS.includes(limitKind)) return { kind: "seat_needs_admin", text };
    if (limitKind !== null && !SEAT_LIMIT_KINDS.includes(limitKind)) return null;
    const plain = text.replaceAll("’", "'");
    if (ORGANIZATION_TEXTS.some((words) => plain.includes(words))) return null;
    return { kind: "plan_limit", ...record };
  }
  if (isError) {
    const old = OLD_LIMIT_TEXT.exec(text);
    if (old !== null) return { kind: "plan_limit", resetsAt: Number(old[1]), limitType: record.limitType };
    if (noApiError && SEAT_LIMIT_TEXT.test(text)) return { kind: "plan_limit", ...record };
  }
  if (endMessage?.error === "authentication_failed") return { kind: "sign_in", text };
  if (isError && SIGN_IN_TEXTS.some((start) => text.startsWith(start))) return { kind: "sign_in", text };
  return null;
}

// The lines of usage.jsonl. A line that is not JSON (a person changed the file by hand) counts for nothing: these
// counts must stop neither the dispatcher nor the report of the services.
function readUsage(dir) {
  const file = join(dir, USAGE_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").map(parseJson).filter((line) => line !== null);
}

// The text of usage.jsonl with the line of a session that ended at `now` (ms) on the seat `seat` (its name), and
// without the lines older than 8 days. A session has one line: a dispatcher that ended before it wrote dispatcher.json
// finds the same end again.
export function usageWith(dir, sessionId, tokens, now, seat) {
  const kept = readUsage(dir).filter((line) => line.session_id !== sessionId && now - Date.parse(line.at) < KEEP_LINES_MS);
  const added = { at: new Date(now).toISOString(), session_id: sessionId, seat, ...tokens };
  return [...kept, added].map((line) => `${JSON.stringify(line)}\n`).join("");
}

// The tokens of the sessions that ended in the last 24 hours and in the last 7 days, as a report holds them.
export function tokensByTime(dir, now) {
  const lines = readUsage(dir);
  const last = (ms) => {
    const recent = lines.filter((line) => now - Date.parse(line.at) < ms);
    const sum = (key) => recent.reduce((total, line) => total + line[key], 0);
    return { sessions: recent.length, input: sum("input"), output: sum("output"), cache_read: sum("cache_read"), cache_write: sum("cache_write") };
  };
  return { last_24_hours: last(DAY_MS), last_7_days: last(7 * DAY_MS) };
}
