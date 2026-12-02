---
name: agy-subagent
description: Route independent Gemini code reviews, large-context reads, or web-grounded lookups to agy_run.
---

# agy-subagent Routing

Use `agy_run` for Gemini 4 or Orchestrator subagents via `agy acp --sandbox`:

- `task_type: "review"` — second-opinion code reviews (`gemini-4-carbon`).
- `task_type: "code"` — implementation or large-context edits (`gemini-4-neon`).
- `task_type: "search"` — web-grounded lookups (`gemini-4-hydrogen`).

Prefer native `Read`, `Grep`, or `WebSearch` for small local lookups.

## Multi-Turn & Capabilities

- Pass `session_id` on follow-up `agy_run` calls to reuse warm prompt caches.
- `agy_run` can edit workspace files, run sandboxed shell commands, and call
  external MCP tools.
- Pass `deny_exec: true` (or set `AGY_SUBAGENT_DENY_READONLY_EXEC=1`) to reject
  `execute` permissions.
