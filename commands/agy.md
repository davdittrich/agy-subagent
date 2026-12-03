---
description: Delegate a task to a Gemini subagent through agy_run
argument-hint: "[--digest] <task for Gemini>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip a `--digest` or `--no-digest` token from the arguments first; the last one wins. The rest is the prompt.
Call `agy_run` with `prompt` set to the prompt and `cwd` set to the project root.
Set `digest: true` only when `--digest` was given; otherwise omit `digest`.
Do not read files first. The subagent reads them itself.
Return its findings and keep every file:line reference.
Arguments: $ARGUMENTS
