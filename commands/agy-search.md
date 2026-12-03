---
description: Web-grounded lookup through a Gemini subagent
argument-hint: "[--digest] <question to research>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip a `--digest` or `--no-digest` token from the arguments first; the last one wins. The rest is the prompt.
Call `agy_run` with `prompt` set to the question and `task_type: "search"`.
Set `digest: true` only when `--digest` was given; otherwise omit `digest`.
Return the reply with every source URL verbatim.
Do not add sources the reply does not name.
Arguments: $ARGUMENTS
