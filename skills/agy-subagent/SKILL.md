---
name: agy-subagent
description: Route independent Gemini code reviews, large-context reads, or web-grounded lookups to agy_run.
---

# agy-subagent Routing

Use `agy_run` for Gemini 4 or Orchestrator subagents via `agy acp --sandbox`:

- `task_type: "review"` — second-opinion code reviews (`gemini-4-hydrogen`, high).
- `task_type: "code"` — implementation or large-context edits
  (`gemini-4-hydrogen`, medium).
- `task_type: "search"` — web-grounded lookups (`gemini-4-hydrogen`, medium).

Prefer native `Read`, `Grep`, or `WebSearch` for small local lookups.

## Multi-Turn & Capabilities

- Omit `session_id` for an independent task: agy starts with a fresh context.
  Pass it only to continue the same task: history and warm prompt caches carry
  over, and the history grows every turn.
- Pass `cwd` with the absolute project root on a new session.
- `agy_run` can edit workspace files, run sandboxed shell commands, and call
  external MCP tools.
- Pass `deny_exec: true` (or set `AGY_SUBAGENT_DENY_READONLY_EXEC=1`) to reject
  `execute` permissions. This holds only when agy asks (`toolPermission` is
  `request-review` or `strict`). With `always-proceed`, agy never asks and the
  result carries a "deny_exec was not enforced" warning. `deny_exec` does not
  cover edits.
- Pass `digest: true` for findings with `file:line` and no file echoes.
- Pass `skill` with one or more of agy's own skills, separated by spaces, for
  example `skill: "kaizen good-code"`. agy follows them in that order. Pass
  every skill that the user names for agy, and leave those skills to agy.
- Pass `json_schema` to get a validated `structured_output`; a mismatch returns
  `schema_mismatch` and keeps the session.
- A wrong `model` id returns `model_not_found` with the live ids.
