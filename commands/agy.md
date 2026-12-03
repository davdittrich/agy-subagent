---
description: Delegate a task to a Gemini subagent through agy_run
argument-hint: <task for Gemini>
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Call `agy_run` with `prompt` set to `$ARGUMENTS`, `digest: true`, and `cwd` set to the project root.
Do not read files first. The subagent reads them itself.
Return its findings and keep every file:line reference.
