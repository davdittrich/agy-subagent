---
description: Web-grounded lookup through a Gemini subagent
argument-hint: "[--digest] [--model m] [--effort e] <question to research>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. The rest
is the prompt.
Call `agy_run` with `prompt` set to the question, `task_type: "search"`,
and `cwd` set to the project root.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
Set `digest: true` only when `--digest` was given; otherwise omit `digest`.
Return the reply with every source URL verbatim.
Do not add sources the reply does not name.
Arguments: $ARGUMENTS
