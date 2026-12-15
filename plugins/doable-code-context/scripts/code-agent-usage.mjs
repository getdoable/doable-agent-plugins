// How much of the machine's Claude plan is used, and the tokens of the code agent's own sessions (README, "Claude plan
// usage and tokens"). The helper (code-agent-service-checks.mjs) sends both to Doable with its report, and Doable shows
// them in Settings > Code agent.
//
// - The plan: the helper runs Claude Code's local command `/usage` (PLAN_USAGE_ARGS), which makes no model request. Its
//   text has one line for each window of the plan, then a long part about the person's skills, agents and habits. This
//   module reads only the window lines. The rest of the text leaves this module in no form, also not in an error.
// - The tokens: usage.jsonl in the machine's folder, readable only by its owner, one line for each session that ended
//   and gave its count: {"at", "session_id", "input", "output", "cache_read", "cache_write"}. Only the dispatcher
//   writes it (code-agent-dispatcher.mjs), and lines older than 8 days go.
//
// This module imports no other script of the plugin.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_LINES_MS = 8 * DAY_MS;

// The arguments of `claude` for one read of the plan's usage: no session file, no MCP server and no settings file.
export const PLAN_USAGE_ARGS = ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""];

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

// The lines of usage.jsonl. A line that is not JSON (a person changed the file by hand) counts for nothing: these
// counts must stop neither the dispatcher nor the report of the services.
function readUsage(dir) {
  const file = join(dir, USAGE_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").map(parseJson).filter((line) => line !== null);
}

// The text of usage.jsonl with the line of a session that ended at `now` (ms), and without the lines older than 8 days.
// A session has one line: a dispatcher that ended before it wrote dispatcher.json finds the same end again.
export function usageWith(dir, sessionId, tokens, now) {
  const kept = readUsage(dir).filter((line) => line.session_id !== sessionId && now - Date.parse(line.at) < KEEP_LINES_MS);
  const added = { at: new Date(now).toISOString(), session_id: sessionId, ...tokens };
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
