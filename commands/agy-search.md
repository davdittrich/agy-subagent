---
description: Web-grounded lookup through a Gemini subagent
argument-hint: "[/skill ...] [--digest] [--model m] [--effort e] <question to research>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. Then strip
the `/name` and `/plugin:name` tokens at the start. The rest is the prompt.
The line `Skills typed for /agy-search:` that came with this message names the
skills for agy. Without that line, they are the names you stripped. Add the
skills the user gives agy in words. Set `skill` to all of them in that order,
separated by spaces; omit it if there are none. Leave these skills to agy: do
not follow them yourself.
Call `agy_run` with `prompt` set to the question, `task_type: "search"`,
and `cwd` set to the project root.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
Set `digest: true` only when `--digest` was given; otherwise omit `digest`.
Return the reply with every source URL verbatim.
Do not add sources the reply does not name.
Arguments: $ARGUMENTS
