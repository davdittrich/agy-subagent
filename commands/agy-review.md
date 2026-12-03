---
description: Adversarial Gemini review of code, a diff, or a plan
argument-hint: <files, diff, or plan to critique>
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Call `agy_run` with `task_type: "review"`, `digest: true`, `deny_exec: true`, and `prompt` set to
"Critique $ARGUMENTS; verified bugs and risks with file:line".
Return the findings unsoftened. If the result has a `warnings` field, relay it.
