# agy-subagent

A standalone Claude Code plugin that runs Google Antigravity (`agy`) Gemini 4
and Orchestrator models as warm, multi-turn subagents behind one MCP tool
(`agy_run`).

## Prerequisites

- **Node.js >= 20**
- **`agy` CLI** installed on `PATH` and authenticated via Google OAuth (`agy`)

## Installation

Add this repository as a Claude Code plugin marketplace and install
`agy-subagent`:

```bash
claude plugin marketplace add <owner>/agy-subagent
claude plugin install agy-subagent@agy-subagent
```

The plugin ships a committed CommonJS bundle (`dist/server.cjs`), so no
`npm install` or build step is required after installation.

## Capabilities & Permissions

By default, `agy_run` runs `agy acp --sandbox` and answers `allow_once` to
`session/request_permission` callbacks (`allow_always` is never selected). The
subagent can:

- Read and edit files in the workspace
- Run sandboxed shell commands
- Call external MCP tools configured in `agy`

To reject `execute` permission requests (`reject_once`, failing closed to
`cancelled`):

- Set `AGY_SUBAGENT_DENY_READONLY_EXEC=1` to deny `execute` for `search`,
  `review`, and uncached cold-resume calls (`code` stays allowed unless
  `deny_exec: true`).
- Pass `deny_exec: true` per call to deny `execute` on any `task_type` (or
  `deny_exec: false` to override the environment variable).

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `AGY_SUBAGENT_ACP_CMD` | `["agy", "acp", "--sandbox"]` | JSON string array overriding the ACP subprocess command. |
| `AGY_SUBAGENT_DENY_READONLY_EXEC` | unset | Set to `1` to deny `execute` permissions on non-`code` turns. |
| `AGY_SUBAGENT_CANCEL_GRACE_MS` | `5000` | Grace window in ms after `session/cancel` before retiring/killing `agy`. |
| `AGY_SUBAGENT_LOG_FILE` | unset | Optional path to append JSONL lifecycle events (never logs prompts). |

## Development

```bash
npm install
npm run ci
```

The test suite drives `dist/server.cjs` across the real MCP stdio boundary
against `tests/fake-acp.mjs` via `AGY_SUBAGENT_ACP_CMD`. Whenever `src/`
changes, run `npm run build` (or `npm test`) so `dist/server.cjs` stays
current.
