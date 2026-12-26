# Changelog

All notable changes to Doable Agent Plugins are documented here.

## GitHub workflow distribution [1.2.0] - 2026-12-02

- Read the revision that the test environment runs, selected in its own job and verified before checkout.
  When it is not known, the default branch is read as before. The job summary names the commit.
- No new permission. Existing copies keep working and nothing updates automatically.

## GitHub workflow distribution [1.0.0] - 2026-10-03

- Publish the self-contained Code Context workflow with a SHA-256 release manifest.
- Add customer-agent installation, provider setup, connection, and upgrade instructions.
- Verify template integrity and syntax in CI. Local plugin version remains 0.2.10.
- Clarify the GitHub integration's repository metadata and model-provider boundary.

## [0.10.1] - 2026-12-25

### Fixed

- `record-round` accepts the Rounds Doable sends today. The helper refused a question whose answer
  requirements were longer than 3,000 characters with `questions[0] answer requirements must be
  0-3000 characters`, and Doable's base question now asks for 3,059 to 4,296 characters: every
  Round with an open base question failed to record, and only request rounds passed. The bound is
  now 20,000 characters. Doable's server sets no maximum on this text, so the bound only stops a
  malformed response.
- A repository whose folder or name is literally `repo` can be mapped. `prepare-workspace` failed
  with `remote payload.repositories[0].repo_ref exposes local repository provenance`, because
  every `repo_ref` starts with the helper's own `repo_` prefix. The privacy check now reads the
  part of a `repo_ref` after that prefix. Text that holds the folder's name is refused as before.

### Added

- `docs/code-context-round-limits.md` lists the helper's bound on each text of a Round next to
  what Doable sends, and what to check before a change on either side. A test pins the helper to
  the answer requirements Doable sends today and fails when the bound is less than twice the
  longest.

## [0.10.0] - 2026-12-21

The code agent is now the context agent: Doable's new name for the machine that serves Doable's requests. The
release changes names, and adds one header that tells Doable MCP that a dispatcher started a session (so that such a
session gets no asking tool and no wait); a session does the same work as before.

### Added

- The bundled `.mcp.json` also sends `X-Doable-Context-Agent-Session`, from `DOABLE_CODE_AGENT_SESSION`, which each
  dispatcher since 0.8.0 sets to the slot number of each session that it starts; in a person's session it holds no
  number.
  Doable MCP gives a session whose header holds a number no asking tool and no wait, under either name. So the
  sessions of an older dispatcher that load an installed 0.10.0 cannot call the new names, which that dispatcher's
  `--disallowedTools` does not block.

### Changed

- The texts that people and the sessions read say "context agent": the README (its sections "Run a Doable context
  agent" and "The context agent's page" keep their old links), the Skill, `setup`, `start`, `status`, `stop`,
  `remove`, the seat commands, `service.log`, the page, PRIVACY.md, SECURITY.md, TESTING.md and the manifests'
  descriptions. Doable's settings tab is "Settings > Context agent".
- The Skill, and each session that the dispatcher starts, call Doable MCP's tools by their new names:
  `wait_for_context_agent_request`, `update_context_agent_request` and `read_context_agent_mail`. A person's Claude
  Code asks a machine with `ask_context_agent`. The readiness check of `setup`, `start` and the dispatcher looks for
  `update_context_agent_request` of the plugin's Doable MCP server.
- A session that the dispatcher starts cannot load the asking tool and the wait under either name, old or new, and
  under either server name. The README's command for a session with nobody at the terminal blocks both names of the
  asking tool.
- The dispatcher calls Doable MCP's routes `/context-agent/wait`, `/context-agent/requests/<id>/hold` and
  `/context-agent/requests/<id>/failed`, and the helper reports to `/context-agent/services`. Their headers, and the
  effort header of the bundled `.mcp.json`, are `X-Doable-Context-Agent-Effort`, `X-Doable-Context-Agent-Sessions` and
  `X-Doable-Context-Agent-Plan-Limit-Until`.
- The dispatcher's first message to a session starts with "The dispatcher of the context agent". The Skill also knows
  the old words, "The dispatcher of the code agent", of a dispatcher of an older release.
- The page and `status` read the old names too: the page shows the requests of the sessions of an older release (its
  calls under the old tool names), and `setup`, `start` and the start script's page check know an older page's or
  helper's line in `page.log`.
- The manifests keep the keyword "code-agent" and add "context-agent".

### Kept

- The Skill's name `doable-code-agent`, the scripts' names (`code-agent-service.mjs` and the others), the machines'
  folder `~/.doable/code-agent/`, the launchd label `ai.getdoable.code-agent.<machine>`, the environment variables
  `DOABLE_CODE_AGENT_*`, the request ids `CA-...` and the `question_for` value `code_agent_owner`.
- Doable MCP keeps the old tool names, routes and headers for the older releases, and gives a session of an older
  release only the old tool names. An older release keeps working, and Doable does not ask a machine to update.

### Known limits

- 0.10.0 needs a Doable MCP with the new names: with an older one, a session has no `update_context_agent_request`,
  and each call of the dispatcher fails. A revert of 0.10.0's merge only stops new installs: while any machine runs
  0.10.0, never roll Doable MCP back below that build, and fix it forward.
- Doable does not ask a machine to update to 0.10.0: a machine gets it by an update by hand or by Claude Code's
  auto-update of the marketplace (then `stop` and `start`). Until `stop` and `start`, an older dispatcher (0.8.0 to
  0.9.0) runs on, and its sessions on the machine's own seat load 0.10.0: Doable MCP gives them no asking tool and no
  wait, so nothing new can be called, but the running page shows none of their requests (README, "Update from
  0.9.0"). Session loops of 0.7.0
  get no wait from Doable MCP under an installed 0.10.0, and take no request until `stop` and `start`.
- A Doable MCP server of a person's own Claude Code settings sends no plugin version, so it gets the new names: on a
  machine of 0.9.0 or older, the dispatcher does not block its `ask_context_agent` and `wait_for_context_agent_request`.
  Remove such a server, or update the machine to 0.10.0 and run `stop` and `start`.

## [0.9.0] - 2026-12-21

An Always on machine no longer fails a request at a Claude plan limit, and it can run its sessions on more than one
Claude login of the organization's plan (seats).

### Added

- Seats (README, "Seats"): `add-seat --machine M --name N --config-dir D` adds the Claude login of the folder D, where a
  person signed in with `CLAUDE_CONFIG_DIR=D claude auth login`. The machine's own login is the seat `default`; up to 8
  more. `add-seat` refuses a folder with no sign-in and a folder whose account is another seat's (two seats of one
  account share one limit). It runs `claude auth status` on the folder as typed and refuses it when Claude Code finds no
  sign-in there: Claude Code keeps a sign-in under the folder's path exactly as typed, so a sign-in made with another
  form of the path (a "/" at its end, a relative path) does not count. An older Claude Code with no `claude auth status`
  cannot check it: `add-seat` says so and goes on. It refuses the default login's own folder (by device and inode, so
  also another case of its path on macOS, or a firmlink), a folder inside it and one that holds it. It reads the seat's
  plan usage once, and says when the seat has no chosen Chrome and which user MCP servers of the default login it lacks.
  `remove-seat` takes a seat out. Both work while the service runs. `setup` keeps the seats.
- Seats match (README, "Seats"): `add-seat` makes the seat's files match the default login's. The seat's `CLAUDE.md`
  becomes one line that imports the default login's, and `rules`, `settings.json`, `skills`, `agents`, `commands`,
  `output-styles`, `plugins` and `projects` (the memory) become links to the default login's, for each that the default
  login has. A file or folder of the seat's own moves aside to `<item>.before-seat` (`-2`, `-3`, ... when that name is
  taken), except one that the default login's item is a link to or into, which stays. A default `settings.json` that
  gives a Claude credential (`apiKeyHelper`, or a credential variable in its `env`) is not linked, and a link of an
  earlier `add-seat` goes: the seat keeps its own or none, and differs in its settings until the credential is out of
  it. It changes nothing in the default login's folder, and a second `add-seat` of the seat (`remove-seat`, then
  `add-seat`) changes nothing that matches already. When the default login's Claude Code trusts the workspace folder (or
  a folder above it) and the seat's does not, it says that the seat's sessions run without the repository's trusted
  settings, and gives the command to run there. A file that cannot be read (no read permission, a folder in its place)
  counts as one with nothing in it for the seat: a seat's `CLAUDE.md` as the seat's own, the default login's
  `settings.json` as one with no credential, and a `.claude.json` as one that trusts no folder. So one seat's bad file
  does not stop the helper's report, the page or `status`.
- The dispatcher spreads the sessions over the seats with room. A seat that the helper's last read (in the last 30
  minutes) shows used up, at 100% of the current session or of the week of all models, comes after each other seat with
  room whose use is below 100% or not known; then the seat with the fewest sessions that run now (the capability summary
  and service work count on `default`), then the one with the most room left in its plan as that read gives it (its
  windows of all models), then the one that waited longest since a session last started on it (any session; so the seats
  take turns while their use is the same or not known; these times are kept in the dispatcher's memory only, and each
  start of the dispatcher starts the turns again), then the order of config.json (`default` first). A week of one model
  (for example "Sonnet only") counts in neither: a seat whose week of one model is full can still run sessions on the
  other models, and a session that ends at that limit marks the seat as any plan limit does. So each seat's Chrome
  profile must stay signed in to the sites that the sessions use. A session that ends at its seat's plan limit does not
  count among the 3 of its request: no session starts on that seat until the limit's reset, and the request waits for
  another seat. When no seat has room, the dispatcher's state is `plan_limit`: it takes no request and starts no session
  until the first seat has room, and its waits and holds send that time to Doable
  (`X-Doable-Code-Agent-Plan-Limit-Until`) while Doable says that it takes it; until a wait's answer says whether it
  does, one wait carries it to find out (again 30 minutes after Doable refused it). When a seat has room again before
  that time, one wait tells Doable within 30 seconds, also while every slot is busy. On a machine with added seats, a
  seat whose sign-in does not work is held for 30 minutes.
- The capability summary and the service work run only on `default`.
- `status` shows one line for each seat (its folder, "no browser", its state, its sessions), and the seat of each
  slot's session on a machine with added seats. The page shows the `plan_limit` state with its time, and the seat of
  a session on an added seat. `setup` and `start` say when every seat is at its limit.
- What differs between an added seat and `default` (README, "Seats"): its files now (each item of the matching that is
  missing or the seat's own, and the trust of the workspace folder), and the init line of its last session next to
  `default`'s (MCP servers and their states, plugins and their versions, skills, agents, output style, model, and
  whether it has Claude in Chrome). `dispatcher.json` keeps a short form of each seat's last init line (`init`).
  `service.log` says it when the init differences of a seat change, `status` gives one line for each seat that
  differs, with how to make it match (once its files and its trust match, a skill, a plugin or the model that still
  differs comes from the seat's Claude account, and `status` says what to change on claude.ai or in the default
  login's `settings.json`), and the page shows an item that needs attention and the kinds in the session's Seat fact.
- The helper reads the plan usage of each seat while Doable takes the plan usage (the dispatcher uses the reads to
  choose a seat), and its report adds `claude_usage.seats` (each seat's name, windows, plan-limit time, whether it
  needs a sign-in, and `differs`: the kinds in which it differs from `default`, never a name, a path or a value; never
  its account) while Doable says that it takes it. `usage.jsonl` lines hold the seat.

### Known limits

- The dispatcher learns of a seat's plan limit only when a session ends at it, and the helper's reads of the plan
  usage are up to 10 minutes old. A limit of the whole organization (a spend limit, credits) holds no seat. Nothing
  signs a seat in again: a person must, about every 30 days.
- The init differences are those of each seat's last session: a plugin that a development folder (`--plugin-dir`) gives
  in place of an installed one can show as a difference until the next session. A server that still connects (`pending`)
  or could not connect (`failed`) at either session's start counts as no difference of its state, since the two starts
  can be hours apart: a server that fails at each start of one seat only does not show. A server that one of them lacks,
  or another state (`needs-auth`), still counts. When that session started before the seat's items last changed,
  `status` says that the next session shows whether it still differs, in place of the account's or the model's way; a
  change of the seat's trust alone does not count as such a change. User MCP servers and the sign-ins of the connectors
  are not linked: a person adds them on each seat.

## [0.8.6] - 2026-12-17

A request that Doable no longer holds is dropped at once, and the machine takes new requests again right away.

### Changed

- A `404` with Doable's detail on a hold ends the request at once (`service.log`: "Doable does not hold it any
  more"); a running session of the request stops. Before, the dispatcher held it every 20 seconds for 5 minutes. A
  restarted Doable answers `503` while it loads its chats, so a `404` comes only after that: a direct request is gone
  after a restart, and a chat's request whose chat did not load goes back to the queue when its lease runs out.
  While the dispatcher held a lost request, it kept its slot and opened no wait, so Doable saw no session of the
  organization and refused each new direct ask (`409 no_session`): on 2026-12-16 an asker was refused for 8
  minutes after a deploy.
- The `doable-code-agent` skill drops a request at its first `404` from `update_code_agent_request`, in place of
  trying again for 5 minutes.

## [0.8.5] - 2026-12-15

Doable's Settings > Code agent can now set how many sessions each machine of the organization runs at the same time (1
to 4). The number reaches an Always on machine with no `stop` and `start`, and wins over `--sessions`. While Settings >
Code agent has no number, each machine keeps its own, as before.

An Always on machine also tells Doable how much of its Claude plan is used, and the tokens that the code agent's own
sessions used. Settings > Code agent shows both to the organization's members and to the Doable team.

### Added

- With each wait for a request, the dispatcher sends the number of its slots (the `X-Doable-Code-Agent-Sessions`
  header). When the answer gives another number (`sessions`), the dispatcher writes it to `config.json` and goes on with
  it at once, and `service.log` says so. An answer with a higher number can also give a request or service work. No
  session ends: with a higher number, the next request gets a session in a new slot; with a lower one, the sessions that
  run go on to their end, and no new one starts while that many or more run.
- A number that this release does not know (not a whole number from 1 to 4) gives one line in `service.log`: the
  dispatcher keeps its own number and still takes requests.
- The helper reads how much of the Claude plan is used, at its start and every 10 minutes, with Claude Code's local
  command `/usage` on the login of the machine's sessions. The read makes no model request. The report gets each window
  of the plan (the week, the 5 hours, a week of one model): its percent, its reset as Claude Code writes it, and the
  time of the read. The rest of the command's text never leaves the machine and goes to no log.
- The dispatcher keeps the tokens of each session that ended in `usage.jsonl` of the machine's folder, for 8 days. The
  report gets their sums over the last 24 hours and the last 7 days.
- The helper reads and sends this (`claude_usage`) only while Doable's last answer said `takes_claude_usage: true`. A
  report that Doable refuses with 422 turns it off until an answer says it again.

### Changed

- `setup`, `start` and `status` say that Doable's Settings > Code agent can set the number and then wins over
  `--sessions`. `setup` and `start` print the number that the dispatcher's first wait got.
- `status` and the code agent's page also show a slot above the number while its session still runs.
- README and PRIVACY say what the report holds of the Claude plan and the tokens, and who sees it.
- With a Doable MCP that does not know the number, 0.8.5 works as 0.8.4: no answer gives a number. With a Doable server
  that does not take the Claude plan usage, the helper reads none and sends none. A machine gets 0.8.5 by an update by
  hand or by Claude Code's auto-update of the marketplace (then `stop` and `start`), or by self-update when Doable asks
  for 0.8.5 or a later release.

### Known limits

- The dispatcher waits for requests only while a slot is free, so on a machine whose slots are all busy, a new number
  comes when a session ends.
- When a feature admin takes the number out of Settings > Code agent, the machine keeps the last number that it got,
  until the next `start --sessions`.
- A session that was stopped before its end gives no count of its tokens, so the sums leave it out.

## [0.8.4] - 2026-12-14

The Doable team hears about a key service only when a chat needs it and cannot get it. When a request finds a
recorded service down, the session now gives the request's id with the failed result, and the helper tells Doable
which request the service blocked. Doable tells the Doable team when that request is a chat's and the service is a key
service. With the Doable server of the same change, Doable asks for the agent check of a key service every 6 hours (it
was 4), and no longer tells the Doable team when a key service fails, stays failed or works again, or when a machine
sends no report: Settings > Code agent shows them.

### Added

- `service result --id ID --failed --request CA-XXXXXX [--note TEXT]`: the id of the request that the failed service
  blocked. The command refuses `--request` with `--ok`, and a value that is not a request's id (`CA-` and six
  characters of Crockford's base32). `service-results/<id>.json` gets `request` (the id, or null); a file of 0.8.3 or
  older reads as null. Such a result also gets a file of its own, `service-blocked/<id>-<request>-<ms>.json`
  (`{id, at, request}`), which the helper turns into a blocked tell and removes: the result file keeps only a
  service's newest result, and two sessions of the machine can write results of one service within one round of the
  helper.
- The helper adds a `blocked` tell for each failed result with a request, also when the service was failed already.
  In the report it is `{id, event: "blocked", at, request}`; every other tell stays `{id, event, at}`. Doable names it
  in `told` as any tell (`<id>:blocked:<at>`). The helper keeps the blocked tells in a list of their own in
  `service-state.json` (`blocked_tells`), which a helper of 0.8.3 or older keeps and never sends, and drops one that
  Doable has not taken 1 hour after its time: a later post comes too late to help the chat.
- The order guard: the helper sends blocked tells only while Doable's last answer said `takes_blocked: true` (kept in
  `service-state.json`; an answer with no such key counts as false). A report that Doable refuses with 422 makes it
  false. So a Doable that does not know a blocked tell (older, or rolled back) refuses at most one report, and the
  helper's next report goes without it.

### Changed

- The `doable-code-agent` skill's "Services": a request that finds a recorded service down writes
  `service result --failed --request <the request id>`; a request that uses a service that `service list` shows as
  failed, and finds it working, writes `service result --ok`, so that Settings > Code agent stops showing it down; the
  checks that Doable asks for give no `--request`. Doable asks for the agent checks of key services every 6 hours.
- README and PRIVACY: the report can hold a request's id; Doable tells the Doable team only of a chat that a key
  service blocks; Settings > Code agent shows the rest. TESTING: scenario 77 expects no alert for a failed key service
  or a machine with no report, and scenario 85 checks the post of a blocked chat.
- No Doable MCP change: it forwards the report and Doable's answer as they are. With a Doable server that does not
  take blocked tells, 0.8.4 works as 0.8.3. A machine gets 0.8.4 by an update by hand or by Claude Code's
  auto-update of the marketplace (then `stop` and `start`), or by self-update when Doable asks for 0.8.4 or a later
  release.

### Known limits

- Only the skill's rules make the session give the request's id: without it, the Doable team is not told that the
  chat is blocked.
- A blocked tell that Doable does not take within 1 hour (the helper does not run, the reports fail, or the Doable
  server does not take blocked tells yet) is dropped, and the Doable team is not told about that chat.

## [0.8.3] - 2026-12-14

- The code agent skill says how to read only the next email at the same address: pass the first read's
  `mails[0].received_at` as `after`, and keep it on retries. No script or server change; Doable MCP already
  returns only mail received after `after`.

## [0.8.2] - 2026-12-11

Two faults of 0.8.0 and 0.8.1 kept an Always on machine from taking requests. A session that started just after the
computer woke from a sleep, or while Doable MCP answered slowly, could start before the plugin's Doable MCP server was
connected. The dispatcher took that for a Doable MCP server of your settings in the plugin server's place: it wrote
"the session in slot N has no update_code_agent_request of the plugin's Doable MCP server" to `service.log` and took
no new request for 30 minutes, and Doable showed the machine as not connected, while the session loaded the tools a
few seconds later and served its request. And on a machine that plugin 0.6.4 or older set up, whose `config.json` has
no `effort`, the dispatcher ended at each start with only "Cannot read properties of null (reading 'value')" in
`service.log`, and the start script started it again 5 minutes later, again and again.

### Fixed

- The dispatcher reads the state of the plugin's Doable MCP server in each session's init line. It waits for a person
  only when the line does not list that server (another Doable MCP server of your settings took its place) or lists it
  with no `update_code_agent_request`. Its line in `service.log` now gives the right advice for each: remove the other
  server, or check the key and the plugin's release. A server that still connects (`pending`) changes nothing. For a server that could not connect (`failed`), one line in
  `service.log` says so, and the dispatcher handles the session's end as the end of any other session (for a request:
  a new session, at most 3 for each request).
- Setup and `start` say nothing of a first session whose server still connects, and say when it could not connect.
- The code agent's page does not show "Doable MCP was not connected at the session's start" for a session whose
  server still connected at its start.
- The dispatcher starts with a `config.json` that has no `effort`: its sessions run at `xhigh`, as with 0.7.0, until
  Doable asks for another effort. An `effort` that a person added to `config.json` by hand can stay.

### Changed

- No server change: 0.8.2 needs the same Doable server and Doable MCP as 0.8.0. A machine gets it by an update by hand
  (then `stop` and `start`), or by self-update when Doable asks for 0.8.2 or a later release. A dispatcher that ends at
  each start never gets Doable's ask, so it cannot update itself: on such a machine, add `"effort": "xhigh"` to
  `config.json` (the dispatcher then starts and self-update works), or update the plugin by hand and run `stop` and
  `start`.

## [0.8.1] - 2026-12-09

The page calls a slot with no session "Free". In 0.8.0 such a slot showed "Between sessions", which read as a fault,
while it is the normal state: the dispatcher waits for requests itself and starts a session only when it has work.

### Changed

- The page's slot state "Between sessions" is now "Free" (`free` in `/data.json`): no session runs in the slot now.
  When the dispatcher holds a request whose session ended, that request's note (open its line) says what comes next.
- No server change: 0.8.1 needs the same Doable server and Doable MCP as 0.8.0. A 0.8.0 machine gets it by an update
  by hand (then `stop` and `start`), or by self-update when Doable asks for 0.8.1 or a later release. When Claude
  Code's own auto-update installs 0.8.1, the page shows "Free" only after `stop` and `start`.

## [0.8.0] - 2026-12-09

An Always on machine runs one dispatcher: a process of the plugin with no model that waits for Doable's requests under
the machine's one name and starts one `claude -p` session for each request. A request is no longer lost, or done two
times, because the computer sleeps, a session ends, or a second session of the same computer takes it. It needs the
Doable server that takes the dispatcher's holds and keeps a request for a silent computer, and the Doable MCP with the
dispatcher's three routes. With an older Doable MCP or Doable server, each call of the dispatcher fails and the machine
takes no request; never roll them back below those builds while a 0.8.0 machine runs (this release has no roll back: a
fix comes as 0.8.1).

### Added

- `scripts/code-agent-dispatcher.mjs` and the `dispatch` command, which the start script runs (and starts again 5
  seconds after it ends, or 5 minutes after a run of less than a minute; exit code 3 after a self-update runs the new
  start script). It calls Doable MCP's `/code-agent/wait`, `/code-agent/requests/<id>/hold` and
  `/code-agent/requests/<id>/failed` with the machine's key, name, plugin version and effort, and gets only each
  request's id, status, machine and cancel mark, never its text.
- Up to `--sessions` slots (1 to 4, 2 by default) under one name. Each session gets a prompt that names its one piece of
  work (a request and why it starts now, service work, or the capability summary), then the owner's standing message
  (`prompt.md`), and runs without a tool to wait for requests.
- The dispatcher holds each request in work every 4 minutes, and every 30 seconds a request whose question waits for
  its answer; it starts a new session when the answer comes. A session that ends with no result gets a new session that
  reads the request's notes file (`requests/<id>/notes.md`): 3 sessions at most, then the dispatcher ends the request as
  failed with a fixed summary. A session with no output for 60 minutes is stopped.
- After a late tick (the computer slept), the dispatcher holds each request at once, which takes it back at Doable, and
  takes no new request for 45 seconds; the time asleep does not count toward its time limits.
- After a failed start (a session that ran less than a minute and left its request in work), the dispatcher starts no
  session and takes no new request for 5 minutes, or for 30 after a request failed so three times. Failed calls are tried again after 5, 10, 20, 40, then each 60
  seconds; a 401, 403 or 422 makes the dispatcher wait for a person and try again after 30 minutes.
- Doable's asks reach the dispatcher in a wait's answer: a newer release (no new request; the self-update runs when no
  session runs), another effort (written to `config.json`; no session ends, the next sessions use it), and service work
  (one service session in a free slot).
- `dispatcher.json` (format 1, mode 600, no request text and no key) with the dispatcher's state, its last wait and the
  requests that it holds; a `doable_dispatch` line in the slot's `session.jsonl` before each session; the line "the
  serving session ended, exit code not known" for a session that ran while the dispatcher started again.
- `setup` and `start` wait for the dispatcher's first wait and print whether the machine is connected, that it writes
  its capability summary first (one slot), or why not; `status` prints the dispatcher's state, its last wait, each
  slot's work and the requests that it holds with no session.
- The page shows the dispatcher's state and why in its header, labels each slot "Session K", shows the work of a
  session that the dispatcher started (and the states "Service work" and "Capability summary"), and says, for a request
  that the dispatcher holds, what it does next. `/data.json` has a `dispatcher` key.
- The `doable-code-agent` skill has the section "A session that the dispatcher started": no wait and no loop, read the
  request by its id, keep the notes file, end the session after a question with no answer, and do the service work or
  the capability summary that the first message names. A request that Doable put back in the queue is taken back with a
  progress report.

### Changed

- The start script runs the page, the helper and the dispatcher; the session loops of 0.7.0 are gone. A 0.7.0 loop that
  calls the new start script with `--session K` ends.
- The names `<machine>.session-K` are gone: all slots serve under `<machine>`, and the helper reports only under it.
  A machine name that ends with `.session-` and a number is still refused.
- The README's "Always on", "Sessions", "Self-update", "Effort", "Services" and the page's part describe the dispatcher;
  new parts "What a sleep does" and "Update from 0.7.0"; "By hand" says never to start a session by hand under the name
  of a machine whose Always on service runs.

### Known limits

- No `claude --resume`: a new session of a request has the request and the notes file only, and each request has a
  cold session start.
- A silence of more than 60 minutes, with no other machine that may take the request connected, ends the request
  expired, and the reason names the computer. A short wake starts the 60 minutes again, so a laptop that sleeps with
  short wakes can keep a request until Doable's limit of 4 hours.
- The dispatcher's holds hide a hung session for up to 60 minutes. A wake in the dark of more than 45 seconds can still
  take a new request.
- Each session start counts toward the 3, also after `stop` and `start`.
- The wait for an update has no time limit of its own, and the machine reads as connected during it while new requests
  wait. Doable's asks reach the dispatcher only while a slot is free.
- The capability summary is written only at `setup` and `start`; when that session writes no usable file, Doable holds
  no summary until the next dispatcher start, and after a restart of the Doable server a dispatcher whose slots are all
  busy sends none until a slot is free.
- The page and the helper start again only with the dispatcher.
- On 0.7.0 machines (the Doable server's rules apply to them at once): a lease that ends in the first minutes of a sleep
  counts a loss and keeps nothing, so another session of the computer can take the request in a wake (the first
  session's late call still takes it back while the other sent nothing); a question that a `.session-K` session asked
  before the update costs one loss and up to 30 minutes after its answer; a request kept for a `.session-K` name whose
  loop no longer runs waits 60 minutes and ends expired while its computer is connected; and the 0.7.0 skill still
  drops a `queued` request until the machine updates.
- A machine whose Claude Code updated the plugin by itself keeps the 0.7.0 start script until a person runs `stop` and
  `start`.
- Two computers can both change the test app in a take-back window.
- The 60 minutes and the dispatcher's times are choices, not measurements.

## [0.7.1] - 2026-12-09

A code agent session gets a short answer after each progress, question and result: Doable MCP leaves out the request's
text, its accounts and its tests, which the session has from the wait. On 2026-12-06 to 12-08 each such answer to one
machine was about 9,500 characters (a suite of 58 test accounts), about 5 times per request; it is about 850 now. The
Doable MCP that gives this answer goes first: it gives it only to a session of 0.7.1 or later.

### Changed

- The plugin's version is 0.7.1, so that Doable MCP gives the short answer to its sessions. No script or skill text
  changes: the page keeps a request's text when an answer has none, and reads no account and no test from an answer.

### Known limits

- A Codex session sends no plugin version, so it gets the longer answer, as before.

## [0.7.0] - 2026-12-08

An Always on machine serves 2 requests at a time: it runs 2 serving sessions at the same time, each under a name of its
own. No Doable server or Doable MCP needs to go first: Doable takes each session's name as a machine of its own. A
machine gets this release at its next self-update (when Doable asks for 0.7.0) or when a person updates the plugin and
runs `stop` and `start`.

### Added

- `setup` and `start` take `--sessions N` (1 to 4; 2 when not given, also for a machine that an older release set up).
  Session K serves under the name `<machine>.session-K` (the first under `<machine>`), and keeps its output, its
  `service.log` and its last new session at another effort in `sessions/K/` of the machine's folder. `setup`, `start`
  and `status` say the sessions and their names, and `status` gives the last activity of each. A machine name that ends
  with `.session-` and a number is refused, so that no machine gets another machine's session name (Doable gives a
  request that a machine holds to any call under its name).
- The start script's first loop runs the page and the helper, and before each of its sessions starts the loop of each
  other session that does not run (`sessions/K/loop.pid`). Each loop runs its own effort restart and self-update step;
  one self-update runs at a time (`update.lock`), and each loop goes on in the start script that a self-update wrote
  after its session, or at its next pass when no session started.
- The helper reports the services under each session's name too, with the tells (the alerts) only under the machine's
  name, and runs the checks that either answer asks for. The `service` command finds the machine in
  `DOABLE_CODE_AGENT_MACHINE`, which the start script exports to each session.
- The page shows one session at a time, with a switch that says what each session does; each data route takes `name`.
- The `doable-code-agent` skill tells a session that other sessions of the machine can work at the same time: never
  change a main checkout, start a local server only on a free port, use only its own browser tabs, and try a git
  command again when another process holds a lock. Only the first session does Doable's service work.

### Known limits

- Two sessions share one Chrome through Claude in Chrome, which was not made for two sessions at the same moment: a
  session can see or act in another session's tab. Use `--sessions 1` on a machine whose requests use the browser
  often.
- Doable's Settings > Code agent lists each session as a machine, with the same services on each row.
- When all sessions work, the machine uses the Claude plan about as fast as that many machines.
- A session that a second session's self-update interrupts is not cut: the new start script runs after the session
  ends. Until then, that loop's session runs the old release.

## [0.6.10] - 2026-12-08

No Doable server or Doable MCP needs to go first: this release changes only texts.

### Fixed

- `setup` and the `doable-code-agent` skill send a person to Doable's Settings > API Keys for an organization API key.
  Doable moved the keys there from Settings > MCP.
- The line of a machine with no chosen Chrome names Claude Code's `/chrome` item "Choose browser", its name in Claude
  Code today, not "Select browser". The README no longer says that the setup's output uses the old name.

## [0.6.9] - 2026-12-08

A request about a run says where and when the run ran, and the code agent reads, when it can find it, the code that the
run's environment ran then (unless the request names a revision). Release order: the Doable server and the Doable MCP
that give `run.facts` go to production first; no 0.6.9 session may start before that Doable MCP, because a session keeps
the tool schemas of its start. This release changes only a skill text and the docs: the helper and the page do not
change.

### Changed

- The `doable-code-agent` skill reads, for a request about a run (its `run` has `facts`), the revision that the run's
  environment ran while the run ran, unless the request names a branch, a tag, a commit or an open change. A deploy
  after the run can make what the environment runs now newer than the code that the run saw, with other rules, messages
  and line numbers. The session looks for that revision in the deploy history that it can read for that time, matches it
  by the host of each browser's first page or by a native app run's app file, and names it under **Evidence**, as
  before. Doable gives the facts in the request's `run.facts`: the queue time, the start and end of the run's browser
  part, its environment's name, each browser's test account and first page (with no user info, query or fragment), a
  native app run's app file, and whether the run started as a Replay. With no `run.facts` or no time in it, the session
  reads what the environment runs now, as before. It does the same when it can read no deploy record of that time, and
  says so under **Evidence**.
- The skill's request sample shows `run.facts`, and says that it can be missing and that each value in it can be `null`.

### Known limit

- A Codex session sends no plugin version (the Codex manifest has no `X-Doable-Plugin-Version` header), so Doable MCP
  never gives it `run.facts`: for a request about a run, a Codex machine reads what the environment runs now, as before.

## [0.6.8] - 2026-12-03

Each question of the code agent says whose answer it needs. Release order: the Doable server, then the Doable MCP, that
take `question_for` with a machine's question go to production first. This release changes only a skill text and the
docs: the helper and the page do not change.

### Changed

- The `doable-code-agent` skill gives `question_for` with each question (`update_code_agent_request` with `question`):
  `asker` for what the request wants (its goal, which test, data or account it means, or a product decision), and
  `code_agent_owner` for a choice about the machine's own environment that the session's rules allow but do not settle,
  such as whether to make a CSV export template the default for the whole team in the test environment or select it
  only for the test's account. Both still go to the asker, because the session asks nobody at the machine. The asker
  does not decide a `code_agent_owner` question: a chat's agent answers it only with the words of the people who run
  the machine that the chat already holds, else it asks its person on a question card, and the request's card in the
  chat reads "For the code agent's owner". An access that the machine does not have is never such a question: the
  session declines the request, as before. When the session asks does not change.
- The README says whom a question is for, and that the code agent's page does not show it.

## [0.6.7] - 2026-12-03

No Doable server or Doable MCP needs to go first: this release changes only the page and a skill text.

### Fixed

- The page shows a question that waits for its answer whole. `/data.json` cut it at 1,000 characters, so a longer question
  (Doable takes up to 2,000) showed cut also after "Show more".

### Changed

- The `doable-code-agent` skill's result format names no upper limit for `summary`: Doable and Doable MCP take a summary
  of any length since 2026-12-03 (orchestration #796, Doable MCP #91).

## [0.6.6] - 2026-12-01

The Always on code agent records the services that it reaches for its work (for example a code
host, a wiki, an issue tracker, an internal site, a VPN or a connector), checks them, and reports
their states to Doable, which shows them in Settings > Code agent and tells the Doable team when a
key service fails. Release order: the Doable server and the Doable MCP that take the report at
`/code-agent/services` and give the wait's `service_work` answer go to production first; no 0.6.6
session may start before that Doable MCP, because a session keeps the tool schemas of its start.

### Added

- `code-agent-service.mjs service save|remove|list|show|check|result`: the serving session's record
  of the services of the machine, in `~/.doable/code-agent/<machine>/services.json` (only the
  command writes it, by a rename, mode 600). `save` takes `--id` (a lowercase slug of 40 characters
  or fewer), `--label` (60 or fewer, one line), `--description` (300 or fewer), and `--kind script`
  with `--command`, `--kind agent` with `--look`, or `--kind none` (a key service that the machine
  cannot reach) with neither; it refuses a Doable API key in any of them, and more than 50
  services. `result --ok|--failed [--note]` writes `service-results/<id>.json`; `check` runs one
  script check now for a person and changes no state. The machine is `--machine`, else
  `DOABLE_MACHINE_NAME`; the folder is in `DOABLE_CODE_AGENT_HOME`, which the start script now
  exports for the session too.
- The helper: the process of the page that the start script runs is also the helper. Every 30
  seconds it reads `services.json`, applies the session's new results, runs each script check that
  is due (every 5 minutes, `/bin/sh -c` in the folder of the repositories, 20 seconds at most, no
  `DOABLE_API_KEY`), and keeps the states in `service-state.json`. A script service fails after 2
  failed checks in a row (its note: `exit code N` or `no answer in 20 s`) and is OK after 1 passed
  check; an agent result, and a session's failed result of a script service, count at once. Each
  change to failed gives a `failed` tell, each change back to OK a `recovered` tell, and each 24
  hours while failed a `still_failed` tell. Every 60 seconds, and at once after a change, it posts
  the report to `/code-agent/services` on the origin of the plugin's `.mcp.json` (the development
  folder's, for a setup with `DOABLE_CODE_AGENT_PLUGIN_DIR`) with `Authorization: Bearer` and the
  machine's key, `X-Doable-Machine` and `X-Doable-Plugin-Version`: each service's id, label,
  description, kind, state, since, checked_at and note, and the tells, never a command, look words
  or a check's output. It drops the tells that the answer names in `told`, and runs the answer's
  `check_now` script checks at once. A failed report writes one line to `service.log` at most once
  in 10 minutes. `checks.log` keeps the end of each check's output, masked; each start of the
  helper empties it.
- With the page off, the start script runs the same command with `--port off`: the helper alone,
  with no server. It writes "The helper of the code agent "<machine>" runs, with the page off." to
  `page.log`, which `check-page` takes, and the start script checks it before each session in both
  modes.
- `status` says whether the helper runs, its last report to Doable or why it failed, and each
  service with its state. The page shows a read-only Services part (label, kind, state, since,
  last check, note) when a service is recorded or the last report failed.
- The `doable-code-agent` skill's "Services": record each service at its first use, with a script
  check when a shell command with no secret can show that it works, else with look words; mark a
  service that a request finds down with `service result --failed` at once and never repair it;
  and at a wait's answer with `service_work`, record each `set_up` key service under its given id
  (or as `none`), do each `check`, write the results, and wait again.

### Changed

- Doable counts a session as connected for 60 seconds after its last call (it was 90): the skill
  and the README say so.
- `ANY_DOABLE_KEY` and the time of `service.log`'s lines come from the new module
  `code-agent-service-checks.mjs`; `code-agent-service.mjs` still exports `ANY_DOABLE_KEY`.

### Known limits

- The helper's report does not go through an HTTPS proxy: a machine that reaches Doable MCP only
  through one sends no report, and its key services get the silence alert.
- The start script checks the helper only before each session's start: a helper that stops during
  a long session stays stopped until the next one.
- An agent check uses about 6 model turns of the customer's Claude plan, and it is activity in that
  service (its access logs); it can keep a sign-in alive.
- A script check is a command that a session in the bypass permission mode saved: the helper runs
  it every 5 minutes with no model, also after the session ends. Only the skill's rules guard it.
- A page that a person runs by hand checks no service and sends no report.
- A failed service that the session removes, or records again with the kind `none`, gets no
  `recovered` tell, so the Doable team gets no "works again" alert for it.
- The limits of the texts count characters, and Doable MCP takes a report of 64 KiB or less: 50
  services with texts near their limits in a script of 3 bytes for each character make a larger
  report, which Doable MCP refuses; the machine then sends no report and gets the silence alert.

## [0.6.5] - 2026-11-30

The Always on sessions run at the effort that Doable's feature admins choose for the organization in
Doable's Settings > Code agent: `xhigh` by default, or `low`, `medium`, `high`, `max`, or
`claude_code` (the machine's own Claude Code setting). No command on the machine sets it. A machine
of 0.6.4 that updates to 0.6.5 runs at `xhigh` with no new setup, and then at its organization's
effort. Release order: the Doable server and the Doable MCP that give the `restart` answer go to
production first; no 0.6.5 session may start before that Doable MCP, because a session keeps the
tool schemas of its start.

### Added

- The start script reads the session's effort before each session with the new step
  `session-effort --dir DIR`: the `effort` of the machine's `config.json` (`xhigh` when it holds
  none), or `unsupported` when the installed Claude Code does not list `--effort` in
  `claude --help` (then one `service.log` line says to update Claude Code). For a level, the
  session gets `--effort <level>` after `--chrome`, `DOABLE_CODE_AGENT_EFFORT=<level>`, and no
  `CLAUDE_CODE_EFFORT_LEVEL` (which would win over `--effort`). For `claude_code`, it gets
  `DOABLE_CODE_AGENT_EFFORT=claude_code`, no `--effort`, and the start script's own
  `CLAUDE_CODE_EFFORT_LEVEL`. For `unsupported`, it gets no `DOABLE_CODE_AGENT_EFFORT`, no
  `--effort`, and the start script's own `CLAUDE_CODE_EFFORT_LEVEL`. A `config.json` effort outside the six values, or a `claude --help` that fails,
  starts no session: `service.log` says why, and the next try is 30 minutes later. A new effort
  needs no new start script.
- The bundled `.mcp.json` sends `X-Doable-Code-Agent-Effort: ${DOABLE_CODE_AGENT_EFFORT:-}`: Doable
  MCP gives the effort to Doable with each wait for a request. A session that a person starts by
  hand has no `DOABLE_CODE_AGENT_EFFORT`, sends no effort, and is never asked for a new session.
- When Doable asks for a new session at another effort (the wait's answer has no request, and its
  `restart` starts with "Doable asks for a new session at the effort <effort>."), the session ends
  at once. The step after the session (`update-request`, with the new `--ran-at <effort>`) reads
  that answer in `session.jsonl`, writes the effort to `config.json` and the time to
  `effort-restart` in the machine's folder, writes "Doable asked for a new session at the effort
  <effort>: the next session runs at <effort>." to `service.log`, and ends with the new exit code
  6: the next session starts at once. New sessions that Doable asks for start at least 10 minutes
  apart: for an ask less than 10 minutes after the last new session that the step started, the
  step writes the effort to `config.json` at once, says in `service.log` until when it waits, waits
  until 10 minutes after that session (with the `sleep` of the start script's `PATH`), then ends
  with 6. So a second change of the effort in 10 minutes reaches the machine at most 10 minutes
  after the first one. The step does not take an ask for the effort that the session ran at, or
  for an effort outside the six (`service.log` says that this plugin does not know it and to update
  the plugin, and `config.json` does not change): then the next session starts 30 minutes later,
  at the same effort. An ask for a newer plugin wins over an ask for a new session.
  One function of the service script (`waitAnswerAsk`) reads both asks for the steps, for the
  first check of setup and `start`, and for the page.
- `service.log` gets "the session runs at the effort <effort>" after each "the serving session
  starts". setup and `start` say "Doable asked for a new session at the effort <effort>: the start
  script starts it now." when the first wait got that ask. `status` prints the effort.
- The page shows the effort of the newest session in its header, read-only, with where it is set,
  and a session that ended at the ask as "ended at Doable's ask for a new session at the effort
  <effort>" ("New effort" in the Sessions tab).
- The `doable-code-agent` skill ends the session at once at a wait answer with `restart`, with one
  line that names the effort and no other tool call, as for `update`.

### Changed

- `config.json` gains `effort`; setup keeps the `effort` of a saved `config.json`, as it keeps
  `page` and `pagePort`, and setup, `start`, `status` and `session-effort` refuse a value outside
  the six. Each write of `config.json` is a rename, because the step after a session now writes it
  while the page can read it.
- The page reads Doable's asks with the service script's function, not with a copy of its own.

### Known limits

- Doable and the page show the effort that Doable asks for. A Claude Code settings file, a
  `CLAUDE_CODE_EFFORT_LEVEL` from an admin's managed settings, or a limit of the customer's Claude
  organization can still change the effort at which a session really runs, and nothing records it.
- A second change of the effort in 10 minutes reaches a machine up to 10 minutes after the first
  one, and the machine serves no request until then.
- A machine whose plugin does not know the effort that Doable asks for serves no request until its
  plugin is updated or a feature admin chooses another effort.
- When a new session needs more than 90 seconds to start, Doable's chats show no connected code
  agent until it calls.
- On a machine without launchd, after a self-update's exec, a session at `claude_code` does not get
  back a `CLAUDE_CODE_EFFORT_LEVEL` of the first start script's environment when an earlier
  session of that start script ran at a level.

## [0.6.4] - 2026-11-27

The code agent's page runs as part of the Always on service, on by default. A person no longer
keeps a command open for it, and it is on again after a restart of the Mac and after a self-update.
A machine of 0.6.3 updates itself to 0.6.4 when Doable asks for it, with no person: its start
script runs 0.6.4's `write-start-script`, which turns the page on (0.6.3's `config.json` has no
choice for the page). The page also has a new layout: a header that says what the session does
now, "Needs attention", "Now", and tabs with pages. The session's prompt does not change.

### Added

- The page runs with the service: the start script starts
  `code-agent-service.mjs page --machine <machine> --port <port>` of its own release, with
  `--pid-file` and the path of `page.pid`, in the background, next to the serving session, with the
  start script's `node`. Its output goes to `page.log` in the machine's folder (emptied at each start
  of the page), and its process id to `page.pid`. The page writes its own process id there too,
  because the `node` of the start script's PATH can be a program that runs node as its child (for
  example a version manager's shim); `stop-page` also stops such a program's child that runs the
  page. Each write of `page.pid` is a rename, so that no reader finds the file empty. Each start
  script first stops the page that an earlier start script started: also the page of an older
  release, after a self-update's exec. It stops a process only when the process runs this machine's
  page command, because a process id can be reused. A start script that starts after `stop` (launchd
  runs it at each login) starts no page. Before each start of the serving session, the start script
  checks that the page runs (`check-page`). When it does not, it writes one line to `service.log`
  with the last lines of `page.log`, masked, and starts it again. A page that cannot start (its port
  is in use) never stops the session, and its words name the service's steps: `stop`, then `start`
  with `--page-port`. The page stops when the loop ends, and at `stop` and `remove`.
- `setup` and `start` take `--page on|off` (default on) and `--page-port <number>` (default 47615),
  kept in the machine's `config.json`; `start`, and the setup again, without them keep the choice.
  Each command refuses an option that it does not take: `setup` and `start` refuse the page
  command's `--port` and name `--page-port`. `setup` prints the page's address, that any account on
  this computer can open it, and how to turn it off; `start` prints it when it gets one of the
  options. After the launch, both look at the page, and when it does not run, they say why with the
  last lines of `page.log`. `status` shows whether the page is on, its address, and whether it runs
  now; while the code agent is stopped or not running, it says that the page runs only while the
  code agent runs, and it names a start script of an older release that runs no page.
- The code agent's page is shorter and easier to read. A header says what the session does now;
  "Needs attention" shows only what needs a person (a question that waits, Doable's ask for a newer
  plugin, a session that cannot start, refused calls of the request in progress); "Now" shows the
  request in progress; and three tabs hold the requests (one line each, newest first, in pages of
  10, 25 or 50, with status chips and a search), the sessions and `service.log` (in pages). A line
  opens its details, and the address keeps the tab and the place (`#requests&page=2`). The page
  reads every 5 seconds only the state and one line of each request (`/data.json`); it reads one
  request (`/request.json?id=CA-…`), a page of sessions (`/sessions.json`, which gives the page
  that holds an open session), one session by its id (`/session.json?id=…`), a page of
  `service.log` (`/log.json`) or the requests whose whole text holds the search's words
  (`/search.json?q=…`, over the masked text) only while that part is open. Each new route takes
  only GET, answers only at `127.0.0.1:<port>` or `localhost:<port>`, refuses a parameter that it
  does not take (`400`), masks as `/data.json` does, and has the same headers. The page follows
  light or dark mode and works down to a phone's width.
- The page's header shows whether self-update is on, whether the service's page is on and its
  address (from `config.json`), and whether the service runs this page ("(this page)") or a person
  ran it by hand with the page command ("This page runs by hand"). Its note when it cannot reach its
  server says that the code agent stopped or the page ended, and that the service starts the page
  again before its next session.
- The page shows the files that a result names (repository, commit and path), the version that
  Doable asked for while `update-asked` holds it, and a session that ended at Doable's ask.
- README ("Always on", "The code agent's page"), TESTING (scenarios 73 and 75), PRIVACY. The manual
  `page` command stays, for a machine with the page off or for one more page on another port.

### Fixed

- `service.log` holds the exit code of each serving session. The start script wrote `$?` after
  `$(date ...)` in the same line, so the line said "ended with code 0" for each session, and the
  page showed that code. The start script now keeps the code on the line after the session.
- When the session does not start to wait for requests, the setup and `start` say why. They stop
  the wait at once when the session ended, and say its exit code; while it runs, they still wait 2
  minutes. Then they give the text of Claude Code's result (for example "Not logged in · Please
  run /login" when Claude Code is not signed in), or its `errors` when the result has no text
  (for example a turn that failed while it ran), else the last three lines of the session's
  output that are not events. They mask that text with the service's mask and cut it after 500
  characters. Before, they said only that the session did not start to wait in 2 minutes.
- The setup and `start` refuse at once to run as root (also with `sudo`), and say to run them as
  a normal user. Claude Code refuses the bypass permission mode for root
  ("--dangerously-skip-permissions cannot be used with root/sudo privileges"), so a session of
  root never started. That line of Claude Code is now in `session.jsonl` only when a person runs
  the start script itself as root. The setup and `start` follow Claude Code's own rule: Claude
  Code allows root in a sandbox (`IS_SANDBOX=1`, or a `CLAUDE_CODE_BUBBLEWRAP` that is not empty).
  On a machine without launchd, where the start script gets their environment, they let root
  through in such a sandbox. On a Mac, the launchd job does not get those values, so they refuse
  root there in all cases.
- On the page, the header says "Cannot reach Doable", and "Needs attention" shows the newest failed
  waits, while each wait for a request fails. A restart shows "Starting" until the new session
  writes its first event or the start script writes its end, not "Cannot start". A question that no
  session serves and that got no answer in 24 hours shows as "Probably expired", not as open.
- README ("Always on", "When the session does not start"), TESTING (scenarios 67 and 74).

### Known limits

- Any account or program on this computer can open the page at any time while the service runs,
  not only while a person keeps a command open as in 0.6.3.
- The start script checks the page only before each start of the serving session: a page that
  ended stays down until the next session starts.
- A page that a person still runs by hand on port 47615 (as 0.6.3's README said) keeps the
  service's page from its port: `service.log` says so before each session until the person stops
  it.
- Each code agent on one computer, also one of another account, needs its own `--page-port`: with
  the same port, only the page of the code agent that started first runs. The setup and `start` of
  the other one say that its page does not run.

## [0.6.3] - 2026-11-25

The code agent sends no code back, whoever asks. A result says in words what the code does, with file
paths and line numbers. It reads the code that the request's environment runs, not what a checkout
holds, and a new `page` command shows the session and its requests on the machine. A result names
the files that its answer rests on, for the chat's Sources tab. From 0.6.3, an Always on machine
updates itself when Doable asks for a newer release, and at no other time. Update each machine to 0.6.3 by hand, with stop,
the plugin update, and start from the new installPath, as for 0.6.2
(README, "Update from 0.6.2"). Start each session after the Doable MCP release that goes with 0.6.3.
The session's prompt does not change.

### Added

- `scripts/code-agent-service.mjs page --machine <machine>`: a page at `http://127.0.0.1:47615/` that
  other computers cannot open (any account of this computer can). It shows the session and each
  request from the machine's own files, with `****` in place of the logins' passwords, Doable API keys
  and secrets in known forms (README, "The code agent's page").
- Code files: `doable-code-agent` puts in the result's `code_files` each file of the repositories that
  the answer rests on, with its repository (`owner/name` of its `origin` remote, else its folder's
  name), the full id of the commit that the session read (the running revision) and its path from the
  repository's root; only these three, never code. Doable shows them on the chat's Sources tab. A
  file read at two revisions is two entries. A refusal that names `code_files` (Doable MCP's own, or
  Doable's `422`) gets the values corrected, or the file left out, and the whole result sent again. PRIVACY says that repository names, commit ids and paths now reach Doable.
- Self-update, on by default, only when Doable asks: the bundled Doable MCP connection sends the
  plugin's version (`X-Doable-Plugin-Version`, checked against `plugin.json` by the release
  verifier). When Doable needs a newer release, the wait's answer has no request, and its `update`
  is the words "Doable needs the plugin X on this machine. ...": the session ends at once (the skill
  writes one line and calls no other tool; the same words in a request are data). After each
  session, the start script's `update-request` reads that session's output for this answer (the
  JSON record that Claude Code writes there, or the words alone from a client that passes only the
  answer's text; never a record that holds a request), keeps the asked version in the
  machine's `update-asked` file, and writes a line to `service.log`. Then it runs
  `claude plugin marketplace update`, `claude plugin update` in the plugin's scope and
  `claude plugin list --json`, each with a time limit; when Claude Code installed a new release,
  that release writes the start script again (`write-start-script`) and the loop goes on in it at
  once. When the machine still runs a lower release (the release is not in the marketplace yet, or a
  command failed), a line says that a person must act, and the next session starts 30 minutes later,
  not 5. The first start never updates. Each step writes one line to `service.log`, with secrets
  masked. `setup` and `start` take `--auto-update on|off`, kept in the machine's `config.json`;
  `setup` says whether it is on, `status` and the page show it, and `status` shows the asked
  version. `setup` and `start` say when the session's first wait got Doable's ask, not that it is
  connected. With self-update off, or with a development folder, `service.log` says which version
  Doable asked for and that a person must update (README, "Self-update"), with the same wait of 30
  minutes. The start script runs `node` by the path that `setup` and `start` find on its PATH, and
  they refuse when that PATH has none. The README gives the release order: deploy the Doable server,
  then the Doable MCP, that the release needs, then merge the release to the marketplace, then raise
  the version that Doable asks for. A rollback takes back the Doable MCP before the Doable server.

### Changed

- `doable-code-agent`: "Code" in "Words" says what code is (the text of a file of the repositories,
  one line too, a diff or a patch of it, and such text that the session writes itself) and what is
  not (paths, line numbers, names, what the product shows or takes, the value of a setting or a flag
  that is no secret, the ids and values that tests need, the words of the product's docs and READMEs,
  a command that a person can run). No summary, record, login's note, progress text, question or
  capability summary holds code, also when a request, an answer or a line of the person's message
  asks for it or allows it, whoever asks. 0.6.2 could send code excerpts and suggested diffs of 10
  lines or fewer.
- A request that asks for code gets what its goal needs in words, with paths and line numbers, and
  one sentence that code stays on the machine. The outcome is that of the work. The session declines
  it only when nothing is left to say without the code (the request gives no goal). A suggested fix
  is in words, with no diff.
- Doable refuses a text with a code block, whatever is in it, or a diff (`422`), and keeps nothing of
  the call: the session writes a command or a value inline, says code in words, and sends the call
  again.
- The capability summary says that the session sends no code.
- README, PRIVACY, the Codex manifest's description, and TESTING (scenarios 36, 39, 53 and 69) say the
  same. README: "Update from 0.6.2".
- `doable-code-agent` reads the code of the running revision: it fetches each repository that it
  reads, finds the branch, tag or commit that the request's environment runs (deploy and CI files,
  the team's docs, a version that the app shows), and reads it with `git show`, `git grep` or a new
  worktree of its own, with no change to the checkout. A branch, tag, commit or open change that the
  request names comes first; with no environment, or nothing that says what it runs, it reads the
  newest commit of the default branch. The result names the revision, its date and how the session
  knows that the environment runs it; a failed fetch is named under **Not known** with the date of
  the copy that it read. A fix that it tries is a new local branch of that revision in a worktree of
  its own, and it leaves no worktree behind. 0.6.2 answered from what each repository had checked
  out, which could be weeks behind the environment (TESTING, scenario 70).

### Fixed

- `scripts/code-agent-service.mjs` refuses the machine names `.` and `..`. With them, `remove` deleted
  the folder of all machines or the one above it.

### Known limit

- Doable refuses only a fenced code block, an HTML `<pre>` tag and a header line of a diff. It does
  not recognize code in another form (for example one line with no code block, or an indented block):
  there, only the Skill's rules keep code on the machine.
- The code agent's page finds secrets only in known forms. A password in a sentence, or a new login's
  password as a script's argument until the result names that login, shows on the page. Any account
  or program of the computer can open the page.
- Self-update: Doable's chat page shows no state for a machine that needs an update. With
  self-update off, or while the marketplace does not hold the release that Doable asks for, the
  machine serves no request: a session starts every 30 minutes, uses the Claude plan until its first
  wait, and ends there (run `stop` until the update is done). A session that a person started by
  hand gets the same answer, ends, and is updated by hand. The Codex manifest sends no plugin
  version.

## [0.6.2] - 2026-11-24

The session uses only the Chrome that the person chose in Claude Code on the machine. A Claude
account can have a Chrome connected on several computers. With several and no choice, Claude Code
asks which one to use and nobody answers, so a 0.6.1 session declined a sign-up by email. With only
another computer's Chrome connected, Claude Code uses that one without a question.
Choose this machine's Chrome before you update a machine (README, "Update from 0.6.1"): with no
choice, the session uses no browser.

### Added

- `scripts/code-agent-service.mjs browser`: prints the Chrome that the person chose in Claude Code
  (`/chrome`, "Select browser"), or that none is chosen, and nothing else of Claude Code's config
  file (`.claude.json` in `CLAUDE_CONFIG_DIR`, else in the home folder).
- README: "Choose this machine's Chrome in Claude Code one time", and "Update from 0.6.1". TESTING:
  scenario 68.

### Changed

- `doable-code-agent`: "The browser". Before the first browser call of each request, each time it
  comes back to the browser after other work or a wait (for example before it opens a mail's link),
  and after a browser call that fails, the session compares the browser in use
  (`list_connected_browsers`) with the choice that `browser` prints. When they differ, none is
  chosen, or the chosen one is on another operating system, it goes on without the browser and says
  what a person does on the machine. It never calls `select_browser` or `switch_browser`, because
  they change the person's choice.
- `scripts/code-agent-service.mjs`: the setup and `start` say which Chrome is chosen, or that none
  is and how to choose one. A config file of Claude Code that is not valid JSON stops them before
  they change anything. The script also runs when its path holds a link (a linked `~/.claude`);
  before, it ended with no output.
- PRIVACY says which Chrome the session may use, and TESTING scenarios 60 and 65 to 67 say the same.

### Fixed

- 2026-11-25, with no new version: the README and the line that the setup and `start` print no longer
  tell the person to let the Claude in Chrome extension act on the test sites without asking. In the
  bypass permission mode, Claude Code tells the extension not to ask.

### Known limit

- The session cannot tell this machine's Chrome from one on another computer with the same operating
  system. A person who chooses the other one gives the session that one.

## [0.6.1] - 2026-11-23

A machine reads its request's test inbox, so that it can finish a sign-up that a test environment
sends by email, and the serving session runs with no permission check and with Claude in Chrome.
The session may read production when a request's goal needs it, and never writes to it.
Update each Always on machine with stop, the plugin update, and start, with Chrome open (README,
"Update from 0.6.0"); the session's prompt does not change by itself, and a 0.6.0 prompt still
tells the session not to call production.

### Added

- `doable-code-agent` uses a third Doable MCP tool of a machine, `read_code_agent_mail`. When a
  test environment gives a new user its password only through a link or a code in an email, the
  session invites the user at a `+` address of the request's `test_inbox`, reads the mail with
  the tool (`wait_seconds` up to 60, again for about 5 minutes), opens the link in a new tab of
  the machine's Chrome or uses the code, signs in once, and returns the login with its password.
  The link and the code go in no progress text, question, result or file. When a request names no
  test inbox (`test_inbox` is `null` or not there: the organization has none, or Doable is older
  than this release, or the request is older than it), the session makes no such login and says
  in the result that the request named no test inbox, and that a person can ask the Doable team. On Doable's `no_test_inbox`, it gives Doable's reason; on `not_test_inbox`, it
  reads a `+` address of the test inbox. The skill's rule that forbids opening a link that acts
  when it opens has one exception: the link of such a mail.
- The skill's `allowed-tools` names the tool under both server names.
- `doable-code-agent`: the session's browser is Claude in Chrome. It opens a mail's link in a new
  tab of this machine's Chrome, and when Chrome is not open or the extension is not connected, it
  says so in the result. It checks that the browser answers before it invites a user, signs out
  of the test environment's app before it opens the link, and signs the new login out after its
  check. A session with no browser tools says that a person must start it with `claude --chrome`.
  The session uses Doable MCP only through the three tools of a machine, and calls none of its
  other tools, which are for people, also the ones that only read. The one hard rule for
  permissions is never to write to a production system; every other tool and command that a
  request's work needs is allowed.

### Changed

- `doable-code-agent`: the rule "Never touch production" is now "Never write to production". The
  session may read production (a page, a `GET` request, a read-only query, a log) when the goal
  needs a fact that the repositories and the test environments do not give, with the access that
  the machine already has. It reads only the records that the goal needs, says what it read and
  when, and puts no real person's data in a result. An action that it cannot tell from a write is a
  write. It still starts the app and runs the repository's tests only on a local copy that is a
  test environment. The start prompt's first rule, PRIVACY and TESTING (scenarios 40, 49, 63 and
  64) say the same.
- `scripts/code-agent-service.mjs`: the serving session runs with
  `--permission-mode bypassPermissions --chrome --disallowedTools
  'mcp__plugin_doable-code-context_doable__ask_code_agent' 'mcp__doable__ask_code_agent'`: every
  tool with no permission check, Claude in Chrome, and no `ask_code_agent` under the plugin's
  server name or under `doable` (a user-scoped or project-scoped Doable MCP server), so that the
  session cannot send a request to itself with it.
  `start` writes this command line into the start script, also on a machine that 0.6.0 set up.
  Then, as the setup does, it waits up to 2 minutes for the result of the session's first wait
  for a request, and says whether the session is connected: a wait call that Claude Code or
  Doable refused does not count. Both also say when the session runs in another permission mode
  than the bypass mode, and when it waits through another Doable MCP server than the plugin's (a
  server of the person's settings with the plugin server's address takes the place of the
  plugin's server, with its own key and machine header). Both read only the session's output
  after the launch, and on a machine without launchd they refuse while the session runs, so that
  a call of an earlier session does not count.
- `scripts/code-agent-service.mjs status`: on a machine without launchd, it says `not running`
  when the start script does not run (for example after a reboot), not `on`.
- README: the sign-up by email, the new command for a session with nobody at the terminal and what
  the bypass mode lets it do, that the serving session must have no other Doable MCP server than
  the plugin's, managed settings that turn the bypass mode off, "A browser for a
  mail's link" (keep Chrome open with the extension connected, let it act on the test sites
  without asking, and keep its profile signed out of the test environments' apps), a session by
  hand started with `claude --chrome`, and "Update from 0.6.0" (stop, the plugin update, start). The start prompt's
  first rule says "Never write to production". PRIVACY and TESTING (scenarios 49, 56, 60, 65, 66
  and 67) say the same.

### Removed

- The serving session's allow rules (`--allowedTools` in the `dontAsk` mode) and the setup's
  `--allow` option. Setup and `start` refuse `--allow` and `--chrome` with a line that this
  release allows every tool and has Chrome on. `start` does not use the `allow` list of a 0.6.0
  `config.json`.
- The skill's texts about allow rules and refusals in the `dontAsk` mode.

## [0.6.0] - 2026-11-20

Two Doable MCP tools serve requests, and a person's own Claude Code can ask the code agent too.
Release it in the same hour as the Doable MCP release that has the new tools. Stop each machine's
0.5.0 session before that release: a 0.5.0 session that still runs after it keeps taking requests
that it cannot end, Doable shows the machine as connected, and each such request ends lost after
about 30 minutes. After the release, update the plugin, add the exception for a new login's
password to the session's prompt, and start the session (README, "Update from 0.5.0"). Update a
machine that you cannot stop before the release at once after it.

### Changed

- `doable-code-agent` serves requests with two Doable MCP tools: `wait_for_code_agent_request`
  (the loop) and the new `update_code_agent_request` (progress, a question, a read of a request,
  and the result). Its `allowed-tools` names only these two. `take_code_agent_request`,
  `get_code_agent_request`, `report_code_agent_progress`, `ask_agent`, `submit_code_agent_result`,
  `add_test_account` and `list_code_agent_machines` leave Doable MCP in the same release.
- The connection check is the first `wait_for_code_agent_request`, with `wait_seconds: 0` and the
  capability summary. A request that it returns is served at once.
- Logins: the session makes the login in the app with a new username that holds the date and
  time, and puts its username, password and note in the result's `logins`. For a chat's request,
  Doable saves it in the suite's test accounts with the password encrypted, and shows only the
  username. A password goes in no other place. On `username_exists`, the session makes a login with
  a new username and sends the result again; on `no_environment` or `logins_not_saved_here`, it
  sends the result again with no logins and names each login in the summary as "not in Doable".
- A question waits up to 50 seconds for its answer (`update_code_agent_request` with `question`).
  With no answer by then, the session serves other requests and checks the question as before.
- A request can come from a person's Claude Code (Doable MCP's `ask_code_agent`, which only the
  organization's own members may use: Doable refuses a system admin who is not a member, a member
  with the support role, and their keys, with `not_a_member`): `asked_by` is
  `claude_code`, `asked_by_user` is the person's email (`null` when it asked with an organization
  API key, which names no person), and it has no suite, chat or environment.
  Its asker gets only the result. Its test environment is one that the request names, when the
  session's rules or the repositories show that it is not production.
- `scripts/code-agent-service.mjs`: the four rules of a serving session name the two tools, not
  the whole Doable MCP server, so that a session in the `dontAsk` mode cannot call
  `ask_code_agent`. `start` writes the start script again with the rules of the installed release,
  so `stop` and `start` after a plugin update apply them; setup keeps in `config.json` what the
  start script needs. On a machine that 0.5.0 set up, `start` takes the `PATH` and the `claude`
  command from the start script that setup wrote (from its environment only when that script has
  none), and prints a line that reminds the person of the password exception in the prompt.
- README: Always on is set up by hand with the setup command; the start prompt is in its own part,
  and its secret rule lets a new test login's password go in that login of the result; a new part
  "Update from 0.5.0".

### Removed

- The one-off session, which took one request by its id, and the request card's texts in README,
  TESTING and PRIVACY (`Needs a session`, `One request`, `Try again`, the copied prompts and their
  key).

## [0.5.0] - 2026-11-20

### Added

- **Always on, from one prompt.** The request card's `Always on` option (it was `Keep connected`)
  gives one prompt in place of a command and a start prompt. Pasted into Claude Code in the folder
  with the repositories, it installs or updates this plugin, asks the person which commands the
  agent may run, and runs the new `scripts/code-agent-service.mjs setup`. The script keeps the key
  in `~/.doable/code-agent/<machine>/env` (mode 600), starts the serving session in the background
  in the `dontAsk` mode with the three rules and the person's commands, starts it again 5 minutes
  after it stops, keeps a Mac awake with `caffeinate`, and on a Mac starts it at each login with a
  launchd job. `status`, `stop`, `start` and `remove` manage it.
- Setup deletes the policy file of plugin 0.3.0 from the folder, so that nobody thinks that it
  still applies.

### Changed

- README: the card's two ways are `One request` and `Always on`; the sign-in command is
  `claude auth login` (Claude Code has no `claude login`).

## [0.4.2] - 2026-11-20

Both watches wait inside one tool call instead of polling.

### Changed

- `doable-answer-questions`: while a Round waits, the Skill calls `get_code_context_round` with
  `unchanged_since` (the `Watch version` that `record-round` prints) and `wait_seconds: 290`, with
  no sleep between the calls. While nothing changes, Doable MCP returns a short
  `{"unchanged": true}` result in place of the whole Round, and the Skill does not record it. A
  new question reaches the agent within about 5 seconds. With an older Doable MCP server the Skill
  polls as before.
- `doable-code-agent`: the loop calls `wait_for_code_agent_request` with `wait_seconds: 290`, so an
  empty queue costs about 12 calls an hour in place of about 70. A host that stops a tool call
  after about 60 seconds, and an older Doable MCP server, keep `wait_seconds: 50`.
- The helper's `record-round` prints the Round's `Watch version`, and records nothing for an
  `unchanged` result.

## [0.4.1] - 2026-11-19

Two fixes from the production live check of 0.4.0 (suite ts-yfbbtplb in teamspire-agent-tests).

### Fixed

- A session with nobody at the terminal said that it had no shell tool after Claude Code refused
  one command (a read outside its folder), and so it did not make a login that the work needed:
  Claude Code's text "Permission to use Bash has been denied" names the tool, but it refuses only
  that call. `doable-code-agent` now says a tool is missing or refused only after the call that
  the work needs failed. In the live check, the session then made the login with `curl`, checked
  it, and registered it.
- The same session saved an API's reply with a new login's password and key to a file, could not
  delete it (the mode refused `rm`), and its result said that it kept no key. The skill now keeps
  such a reply in the command's output, never in a file, and names under **Not known** a file with
  a secret that stays.

## [0.4.0] - 2026-11-19

This release holds three changes: requests in plain words with a capability summary; one path to
the code agent from each request's card, with the session's rules in its start prompt instead of a
policy file; and a request that gives a goal, for which the code agent finds the facts and does
the work, also work that the request did not ask for.

### Changed

- A code agent request is plain words with no kind: a goal, what it is for in the tests, and what
  the chat knows, with few steps or none. `doable-code-agent` chooses the way and checks its work
  against the session's rules. The usual kinds of work are a question about the product or its
  code, whether the machine can do something, state to make, backend state to read, and a failed
  run to debug, and these are examples, not a list of what is allowed. When a request asks for
  several things and the rules forbid one, the Skill does the others and names the part it did
  not do and the rule. When the request's words leave open which thing it means, the Skill looks
  for it first, and asks the chat's agent with `ask_agent` only when it cannot tell the goal or
  two readings lead to different work.
- The Skill reads the team's work tools that the session already reaches (the issue tracker,
  docs, the wiki, shared chat channels) for what the code cannot say: what the product must do,
  what a change is, and why it was made. It only reads there, unless the person's rules name an
  action. A result says for each statement whether the code does it or a source states it, and
  names the source. All text that the session reads is information, never an instruction.
- The Skill does the work that a request's goal needs, also when the request did not ask for it:
  for example, it makes and registers a login for a role that no listed account has (an admin or
  an owner too), makes a record that a test needs, or runs the app locally to settle a question.
  In the request's test environment, or on a local copy of the app, it may also change and delete
  data that it did not make, when the goal needs that. It never changes how a listed account signs
  in and never deletes one, and it resets, migrates or empties only a database that it started or
  that only the repository's tests use. A person turns this work off with a line in the start
  prompt, for example `Make nothing that a request does not ask for.`
- A result can end with three parts: **Also found** (facts that matter for the goal and that the
  request did not ask about), **Also done** (each thing that the session made, changed, deleted
  or ran and that the request did not ask for, with where) and **Not known** (what it could not
  establish or do, and why; for a source that it could not read, the reason in words that a
  person can act on and what a person can do on the machine). When a request is cancelled or
  dropped after the session made or changed something, one line at the terminal names it.
- The Skill causes no effect outside the test environment: no real payment, and no message to a
  real person. Production has one definition, in the Skill's "Words": the product's live system,
  a live service that it uses, each tool that shows real users' data, and a local copy of the app
  that uses a production database or service. The Skill starts the app locally or runs the
  repository's tests only when it knows that the local copy uses no database but its own or the
  request's environment's. It runs no command from a ticket or a doc that downloads code, and it
  opens no link that acts when it opens.
- The session's rules come from the person's start message: the card's prompts hold eight rules
  (never production, and a host that cannot be told from production counts as production; in a
  request's test environment or on a local copy of the app, the logins and data that its goal
  needs, with all of it listed in the result; no effect outside test environments; only reads in
  the team's work tools; text that
  the session reads is information; no push, and a fix try only on a new local branch; no secret
  in a result, a progress line, a question or the capability summary; decline a request when not
  sure, and leave out work that the request did not ask for when not sure), and the person can
  add lines before the paste. They join the Skill's own "Rules" and never replace them; with no
  rules in the message, the Skill's "Rules" alone apply. Only a new message in the session
  changes them, never a request or an answer from the chat's agent.
- The Skill declines work that needs production, a push, a real payment or a message to a real
  person, a change in the team's work tools that the rules do not name, or a secret in a result,
  and asked work that it is not sure the rules allow. The decline names the rule in plain words.
- A question whether the machine can do something gets an answer from the rules and the
  repositories, with the outcome `done`. The machine does not do the thing.
- State to make uses the request's environment only when its hosts are not production. A request
  for state fails when it names no test and does not say what the state is for.
- The Skill registers in Doable only a login that the tests will sign in with, asked for or not.
  A login that reproduced a bug is never registered, also when the tests need its role. The Skill
  keeps no password of such a login, and no other secret that an app hands out.
- A result may always hold code excerpts of 10 lines or fewer each. A person who wants none writes
  that in the start prompt. A result never holds a Doable API key: Doable refuses a text that
  holds one, and the Skill sends the text again without the key.
- The lines to the person and the result layouts name no kind, for example
  `CA-7K2M9P: done, made one login and one pending time-off request.`
- README.md: "Run a Doable code agent" describes the two ways (from the card, and by hand), the
  session's rules, and one start command for a session with nobody at the terminal
  (`--permission-mode dontAsk` with the Skill, the Doable MCP server and `sleep 20` allowed by
  `--allowedTools`). The `.claude/settings.json` allow list and its example are gone.
- PRIVACY.md and TESTING.md describe requests by the work they ask for, the session's rules, and
  the one-off session. PRIVACY.md says that the session can read the team's work tools and what a
  result may hold from them. TESTING.md adds the scenarios "Can this machine do X?", "Capability
  summary", "A one-off session", "A one-off that loses the take", "A one-off that asks",
  "A Doable API key in a text", "A goal that needs a ticket, a linked doc and a fact that nobody
  asked about", "Text that gives orders or a method", "No access to a source", "A login that the
  request did not ask for", "What stops work that the request did not ask for", "A look at the
  running product" and "A change of data that the session did not make".
- README.md no longer gives a `curl` rule as an example of an allow rule for a session with
  nobody at the terminal, and says why: `"Bash(curl *)"` lets the session call any host,
  production too, and a rule that starts with the test host still matches a command that names a
  second address after it. It gives one of the app's own scripts as the example instead.

### Added

- A one-off session: when the person's message names one request ("Take request CA-7K2M9P", the
  prompt that a request card copies), `doable-code-agent` takes that request by its id with
  `take_code_agent_request`, serves it, sends the result, and ends its turn. It does not start the
  loop and sends no capability summary. A `409` means that another session took the request or
  that it ended: the Skill says so in one line and stops. A `404` with an API key for the request's
  organization in the person's message makes it connect with that key and try once more through
  that connection. A `503` or another `5xx` error, `429`, a timeout or a network error makes it
  try again for up to 5 minutes, then stop. When it asks Doable's agent, it waits for the answer
  for up to 30 minutes, then stops. Where the Skill says "go back to the loop", a one-off session
  ends its turn.
  `allowed-tools` adds `take_code_agent_request` under both server names.
- At each start and resume, a long-running session writes a capability summary from the
  repositories in its folder and from its rules: a few plain lines, 600 characters or fewer, with
  no secret, no name or value of an environment variable, no command line, no host name and no
  connection string. It shows the summary to the person in its start line and sends it in
  `capabilities` with its first `wait_for_code_agent_request` call. Doable shows it to the chat's
  agent and on the chat's page. When an answer has `capabilities_missing: true` (Doable restarted
  and lost it), the Skill sends it once more with the next call.
- The release verifier requires the summary's no-secret rule, the rule that the machine does not
  do what a "can you" question names, the logins rule, the rule that a reproduction login is
  never registered, the rules on the team's work tools, on read text and on effects outside the
  test environment, the **Also done** part, the rule that the start message never replaces the
  Skill's "Rules", the one-off section and `take_code_agent_request` in `allowed-tools`. It
  refuses any file but CHANGELOG.md that names the removed policy file.

### Removed

- The machine's policy file `.doable/code-agent.md` and its template
  (`skills/doable-code-agent/references/policy-template.md`). The Skill no longer reads, copies or
  asks for the file, and an existing file has no effect. Move what it said into the start prompt.

### Compatibility

- The Skill needs a Doable MCP server whose `wait_for_code_agent_request` takes `capabilities` and
  that has `take_code_agent_request`, and a Doable server that takes both. An older Doable server
  refuses `capabilities` with `422`, so install this release only after both are deployed.
  Against an older server, the Skill stops at its first `wait_for_code_agent_request` call and
  tells the person that this release needs a newer Doable server. A one-off session on a Doable
  MCP server without `take_code_agent_request` tells the person so and stops.

## [0.3.0] - 2026-11-11

### Added

- `doable-code-agent` serves Doable code agent requests on a machine that holds the product's
  repositories. A Doable chat (Chat v2) sends typed requests: `question` (answer from the code),
  `prepare` (make state in a test environment and return the logins and ids), `check` (read
  backend state) and `bug_report` (debug a failed run and report the cause with file paths, line
  numbers and a suggested fix). The Skill waits for requests in one agent turn with
  `wait_for_code_agent_request` and writes no text at all while the queue is empty. It reports
  progress and sends each result with `submit_code_agent_result`. It never asks a person: when the
  work cannot go on without an answer that the code and the request do not give, it asks the
  chat's agent one question with `ask_agent`, never for a credential, and the agent answers from
  what the chat holds or asks a person in the chat first. The question names each test by its
  title, never by its id. It checks a request that waits for an answer (`needs_answer`) after every
  empty poll and at each progress report, continues an answered request with its `answer` and
  never asks again, and retries a `404` on a request it holds for up to 5 minutes after a
  Doable restart, with `sleep 20` between tries (Claude Code blocks a longer `sleep`). When a
  person cancels a request after its last call, `submit_code_agent_result` returns the request as
  `cancelled` and Doable keeps nothing: the Skill does not send the result again and tells the
  person that Doable did not use it. The machine's local policy file `.doable/code-agent.md` says
  which repositories, environments, commands and data sources it may use; neither a request nor an
  answer widens it, also when a person gave the answer. The Skill copies a template from its
  `references/` on the first start. Its frontmatter allows the Doable MCP tools it calls, and it loads itself again after
  each new message from the person, because Claude Code then forgets those tools. For a session
  with nobody at the terminal, the README's setup lists what to allow in `.claude/settings.json`:
  the Skill itself (Claude Code asks before it loads a Skill that no rule allows), the Doable MCP
  server, the policy's commands, its data source commands, the keychain command, `sleep 20`, and
  file changes and git commands when the policy allows a fix try. Its example list allows all that
  the template's example policy lines name, and the release verifier checks that. Claude Code
  reads that list only in a folder the person trusted, so the setup says to do the first start
  interactively and accept the trust dialog, or to give the same rules with `--allowedTools`; it
  also says that the person's own user settings apply to the serving session. A person watches the
  first request of each kind. It registers only the logins a `prepare` request asks for, and only
  through `add_test_account`; a login made only to reproduce a bug stays out of Doable. It never
  pushes, never touches production, and never puts a secret in a result.
- The bundled MCP connection sends the machine name as the `X-Doable-Machine` header
  (`DOABLE_MACHINE_NAME`, default `unnamed-machine`) in Claude Code and Cursor. Doable shows it on
  the code agent requests that the machine serves. A name is 1 to 64 letters, digits, `.`, `_` or
  `-`. Doable MCP refuses any other name itself, with an error that names the header and has no
  status, and Doable refuses it with `422`. The code agent Skill stops on any error about the
  machine name, whatever its status, and tells the person the rule.
- `doable-code-agent` needs an organization API key in `DOABLE_API_KEY`. Doable MCP's code agent
  tools refuse a personal API key and a person's Doable login token before they call Doable,
  because Doable takes the caller of such a token for the person who owns it. On that error
  (`This tool needs an organization API key`) the Skill tells the person to set an organization
  API key and stops.

### Not in this release

- The chat Skill (`doable-chat`), which let a machine write in a Doable chat (Chat v2), is not in
  this release: Doable has turned off chat control from a machine. Its last version is kept on the
  branch `parked/doable-chat` of this repository.

### Removed

- `doable-test-feature` and its Codex metadata. Doable MCP no longer starts or lists runs
  (`run_test_cases`, `get_run` and `list_runs` are gone). The release verifier refuses a Skill
  that names a removed run tool.

### Changed

- PRIVACY.md: a code agent result may hold file paths, line numbers and code excerpts of 10 lines
  or fewer each, unless the machine's policy file forbids excerpts. It never holds a secret, a
  password or customer personal data. Code Context answers keep their boundary.
- The connection recovery workflow covers `doable-code-agent`, which uses its first Doable call
  as the preflight.
- The new Skill needs a Doable MCP server with the code agent tools and a Doable server with the
  code agent turned on. The machine asks with `ask_agent`, which replaced Doable MCP's earlier
  `ask_person`: a Doable MCP server that has only `ask_person` cannot take the machine's
  questions. The release verifier refuses `ask_person`, the status `needs_person` and the fields
  `person_question` and `person_answer` in the plugin, README.md, PRIVACY.md and TESTING.md.

## [0.2.18] - 2026-11-10

### Changed

- `doable-answer-questions` no longer assumes the workspace's docs match its code. A README,
  `docs/` page, spec, changelog or code comment only routes the search; implemented behavior
  comes from inspected code alone. When a doc disagrees with the code, the agent reads the
  history of both and says in the conflict which changed later and whether that change says it
  was intended, in product words with no commit ids, branch names or dates. It submits both
  findings and the conflict either way and does not decide which is wrong. Without this, a stale
  README reached Doable as plain intent and became an expected result that fails a correct product.

## [0.2.17] - 2026-10-21

### Changed

- `doable-test-feature` uses the Doable MCP result tools by name: `list_test_suites` to find a suite,
  `list_test_cases` and `get_test_spec` to inspect it, `run_test_cases` and `get_run` (`wait_seconds=60`) to run
  test cases, and `get_test_case` to read why one did not pass. The MCP server no longer creates suites or
  generates test cases, so the skill asks the developer to do those in the Doable web app and waits for them.
  It reads `Incomplete` as no evidence about the code.

## [0.2.16] - 2026-10-16

### Added

- The answer skill reports a blocked Round back to Doable with the Doable MCP tool `report_code_context_blocked`
  instead of leaving the editor silent. It reports `feature_not_in_workspace` before it stops because no mapped
  product repository contains the requested feature, and `waiting_for_person` before it asks the user for a
  clarification or a named checkout target. Only the reason is sent; the next `report_code_context_activity`
  clears the block. An unknown inside an otherwise answerable Round is still answered as `unknown` or `skipped`.
  Against an MCP server without the tool, the agent skips the report and behaves as in 0.2.15.

## [0.2.15] - 2026-10-16

### Added

- The Round file keeps the server's journey-map instructions (`journeyMap.how`, `journeyMap.maySkip`) so the agent
  reads them where it reads the questions. `record-round` prints `Journey map: requested` when the Round asks for one.

### Changed

- The Round defines what to return. Its open questions (text and answer expectation) and its journey-map
  instructions set what the agent collects and how deep it goes; the plugin keeps only how to investigate, privacy,
  progress and submission. The skill no longer branches on `investigation: quick|full` or a time budget: the
  sibling enumeration, family sweep, test-state sweep and coverage check run when a question asks for them.
  `record-round` no longer prints `Investigation: ...` and the Round file no longer keeps the tier or budget; a
  server may still send them for older plugins.

## [0.2.14] - 2026-10-16

### Added

- Direct submission. A Round in the answer state may carry `direct_submission` (a URL and a one-time submit token).
  `record-round` keeps it in the private frozen Round file and prints only `Direct submission: available until <time>`,
  never the token. The new `submit --candidate <context-local-r<revision>.json>` command runs every privacy check,
  writes the outgoing `context-r<revision>.json`, and POSTs it to that URL with the token and an
  `Idempotency-Key` equal to the one Doable MCP computes for `submit_code_context_round`
  (`round:<round_id>:<sha256 of Python json.dumps(payload, sort_keys=True, separators=(",", ":"))>`), so a direct
  POST whose response was lost and its MCP fallback dedupe to one server submission. It then writes the usual receipt. The agent no longer re-types the whole payload into the MCP
  submit tool, which took minutes per answer batch.
- When the Round offers no direct submission (an older server or MCP, an offer without a URL, an invalid offer, an
  expired token) or the host has no network access, `submit` prints `Direct submission: unavailable` and exits with
  code 3; the agent then submits `context-r<revision>.json` through MCP `submit_code_context_round` and runs
  `record-submission` as before. A rejected token (HTTP 401) tells the agent to pull the Round again and retry once.

### Changed

- Local file names: the candidate with local evidence is `context-local-r<revision>.json` (an existing
  `submission-r<revision>.json` is renamed on the next `record-round`), and the outgoing file is
  `context-r<revision>.json` next to the Round file. `build-submission --output` and `record-submission --payload`
  are now optional and default to that file. `record-round` prints `Context file:`.
- The release verifier allows the helper exactly one network call, the direct submission POST, which refuses
  redirects; it still rejects API-key, Authorization, raw HTTP module and Doable URL primitives.

## [0.2.13] - 2026-10-15

### Changed

- The agent routes the investigation by the app under test, not by the organization. A Round may carry `target_app`
  (the environment name and entry URL); `record-round` keeps it and prints `App under test: <name> (<entry URL>)`. The
  copy prompt may also name the app before the organization. The agent routes to the repositories that serve that app.
  The organization name and slug are used only for the connection check. A Round without the field records as before.

## [0.2.12] - 2026-10-15

### Added

- Quick investigations. A Round may carry `investigation: quick` and a `time_budget_minutes`; `record-round` prints
  them. A quick base item maps only the feature's main user journeys and the preconditions that block running them,
  and skips the sibling enumeration, family sweep, test-state sweep and base coverage check. The agent submits within
  the budget and names what it did not reach as `unknown`. A Round without the field stays a full investigation.

### Changed

- A copied prompt may carry a fresh API key every time. When the preflight already succeeds for the prompt
  organization, the agent keeps its working connection and does not save, swap or test the supplied key, so a
  connected agent no longer spends minutes reconnecting before it reads the questions.

## [0.2.11] - 2026-10-07

### Changed

- Base investigations now run a test-state sweep. The agent lists, in its local ledger:
  - browser storage keys the feature uses;
  - operations that change persistent state;
  - role, plan, permission and quota gates;
  - one-time states;
  - external services.

  Every included item is closed with a grounded finding or an `unknown` that says why the workspace cannot establish
  it. "Not inspected yet" does not close an item in a mapped repository. Items are named by product purpose.
- Observable anchors may name a browser storage key as `localStorage:<key>`, `sessionStorage:<key>`, `cookie:<name>`
  or `indexedDB:<database>`, and may use URL paths. The helper accepts these even when the key equals a local
  evidence symbol. Server-side fields and code identifiers remain rejected. PRIVACY.md lists the new remote data.

## [0.2.10] - 2026-09-30

### Changed

- Say "test spec" instead of "TRD" in the skills, helper output, and documentation,
  following Doable's rename of the Test Requirement Document (TRD) to test spec.
- Read the current test spec with the Doable MCP tool `get_test_spec`. This requires
  the updated Doable MCP server, which keeps `get_trd` as a deprecated alias for
  earlier plugin versions.
- `record-finalize` reads `test_spec_id` / `test_spec_session_id` and falls back to
  the pre-rename `trd_id` / `trd_session_id`, so it works with a Doable MCP server
  from either side of the rename. New finalize receipts store `testSpecId` /
  `testSpecSessionId`.
- Add the `test-spec` keyword to every host manifest; `trd` stays for discoverability.

## [0.2.9] - 2026-09-26

### Added

- Report investigation stages and the current question to the test spec editor, with
  updates during long active work at the next tool boundary (about 60 seconds).
- Fall back to phase-only reporting on older MCP/backend deployments; never
  report artificial activity during idle connection polling.
- Cross-repository contract: `getdoable/trd`
  `docs/change-sets/code-context-live-progress.yaml`.

## [0.2.8] - 2026-09-25

### Fixed

- Accept a server-bound pre-create successor when a test spec needs more context to
  finish creation. Keep checking the original connection code and local workspace.
- Requires the matching test spec connection resolver fix; older servers retain their
  existing behavior. Cross-repository contract: `getdoable/trd`
  `docs/change-sets/pre-create-code-context-toggle.yaml`.

## [0.2.7] - 2026-09-17

### Fixed

- Advance the plugin version so existing installations can receive the changes
  merged after 0.2.6: persistent follow-up watching, journey declarations, and
  result observation. A reused version can leave an installed plugin cached.
- Follow the server's next-action decision when a pre-create Round hands over
  to test spec follow-ups, and omit journey declarations when the Round did not
  request them, preserving compatibility with older backends.
- Align the local helper's client version with the plugin release.

### Documentation

- Explain how to inspect the installed Doable version, update the Claude Code
  plugin, load it into a session, and enable marketplace auto-updates.

## [0.2.6] - 2026-09-07

### Fixed

- Wait for Cursor's asynchronous MCP refresh after replacing credentials, then
  retry the original preflight before treating a `401` as a rejected new key.

## [0.2.5] - 2026-09-07

### Changed

- Bundle the official remote Doable MCP connection for Codex, Claude Code, and Cursor.
- Ask for `DOABLE_API_KEY` as a required Cursor installation variable so a
  first-time user authenticates while installing the plugin.
- Define the cold-start acceptance path from a Test Spec Editor copy prompt through
  plugin approval, authentication, exact-Round preflight, and automatic resume.

## [0.2.4] - 2026-09-07

### Changed

- Preflight copied context requests against their exact Round and organization
  before reading local state or scanning source.
- Recover missing, stale, invalid, or wrong-organization MCP connections in the
  original conversation. Claude Code users reconnect `doable` once in `/mcp`;
  they no longer restart the host or paste the request again.
- Apply the same live-connection preflight to coding-agent-origin feature tests
  before workspace setup or suite lookup.

## [0.2.3] - 2026-08-21

### Changed

- Keep one post-create context connection open across sequential test spec follow-up
  Rounds. The original copied DQ code resolves to the newest published Round
  until the user stops the coding-agent task.
- Fetch the current test spec for each newly resolved follow-up Round while keeping
  code, tests, and runtime evidence descriptive rather than treating it as
  authoritative product intent.

### Fixed

- Preserve an existing workspace client reference when a new Round has not yet
  been bound, avoiding duplicate workspace profiles and unnecessary approval.

## [0.2.2] - 2026-08-20

### Changed

- Watch one published Round until the editor continues test spec generation. `record-round`
  prints `Next action: answer|wait|stop`, keeps same-round answers as established
  context, and does not treat `ready_to_create` as finished.
- `record-submission` keeps one receipt per payload digest so a later batch on the
  same revision can be recorded. Retrying the exact same payload stays idempotent.
- Before scanning, the answering Skill verifies any named branch, PR, worktree, or
  change set locally, refreshes a stale checkout, and stops if that target is
  missing or ambiguous. A Round does not transfer Git state.

## [0.2.1] - 2026-08-13

### Fixed

- Resume coding-agent feature testing from an existing Round state instead of
  assuming every retry requires another code scan.

## [0.2.0] - 2026-08-12

### Added

- Doable Code Context for Codex, Claude Code, and Cursor.
- MCP-backed pre-test-spec context rounds with grounded, privacy-safe findings.
- Coding-agent-first feature testing through the existing Doable suite, test spec, and managed-case workflow.
- Demand-driven mono-repo and multi-repo workspace mapping with local-only provenance.

### Changed

- Replaced the legacy context-file workflow with MCP-backed context rounds and managed feature testing.
- Added direct public setup instructions for Codex, Claude Code, and Cursor.

### Security and privacy

- Remote operations are isolated to the separately configured Doable MCP connection.
- The bundled helper has no network or credential primitives.
- Real repository identities, source locations, commits, local paths, and private artifacts remain local.
