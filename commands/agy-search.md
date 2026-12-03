---
description: Web-grounded lookup through a Gemini subagent
argument-hint: <question to research>
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Call `agy_run` with `prompt` set to `$ARGUMENTS` and `task_type: "search"`.
Return the reply with every source URL verbatim.
Do not add sources the reply does not name.
