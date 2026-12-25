# Security

Report suspected security or privacy issues privately to support@getdoable.ai. Do not include credentials, source code, customer data, or private environment details.

## Supported versions

Security fixes are provided for the current release line. Upgrade to the latest published release before reporting a reproducible issue.

## Reporting

Include the plugin version, coding-agent host, and sanitized reproduction steps. Do not open a public issue for a suspected vulnerability. We will acknowledge a report and coordinate disclosure after validating its impact.

## Security boundary

`doable-code-context` contains only a declarative connection to the official hosted Doable MCP endpoint; it contains no MCP server implementation, credential store, standalone CLI package, or runtime dependency. It sends no telemetry other than the report of an Always on context agent, which a person sets up: the states of its services, how much of the machine's Claude plan is used, and the token counts of its sessions. [PRIVACY.md](PRIVACY.md) lists each value. Cursor owns the required installation variable, and Codex and Claude Code expand it from the launching environment. The helper never reads an API key or stores a credential: it validates local/private versus remote/sanitized schemas, writes private state atomically with mode `0600`, and checks content-derived payload digests around calls made through the host-loaded Doable MCP connection. Its one network call is `submit`: a POST of the privacy-checked context file to the URL a Round handed out (https, or http only for localhost), authorized by that Round's one-time submit token, with redirects refused. The token is kept only in the private frozen Round file under `.doable/requests/` and is never printed. Connection recovery may place a user-supplied key only in the coding-agent host's user-scoped MCP credential/configuration store; it must never echo the key or put it in a workspace file, project-scoped MCP file, shell history, or command-line argument.

Never commit `.doable/workspace-candidate.json`, `.doable/workspace-private.json`, or `.doable/requests/`. Rotate a Doable API key if it is pasted into a conversation, terminal transcript, issue, or log.
