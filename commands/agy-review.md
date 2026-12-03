---
description: Adversarial Gemini review of code, a diff, or a plan
argument-hint: "[--no-digest] <files, diff, or plan to critique>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip a `--digest` or `--no-digest` token from the arguments first; the last one wins. The rest is the prompt.
Call `agy_run` with `task_type: "review"`, `deny_exec: true`, and `prompt` set to
"Critique <the prompt>; verified bugs and risks with file:line".
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened. If the result has a `warnings` field, relay it.
Arguments: $ARGUMENTS
