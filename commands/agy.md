---
description: Delegate a task to a Gemini subagent through agy_run
argument-hint: "[/skill ...] [--digest] [--model m] [--effort e] <task for Gemini>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. Then strip
the `/name` and `/plugin:name` tokens at the start. The rest is the prompt.
The line `Skills typed for /agy:` that came with this message names the skills
for agy. Without that line, they are the names you stripped. Add the skills the
user gives agy in words. Set `skill` to all of them in that order, separated by
spaces; omit it if there are none. Leave these skills to agy: do not follow
them yourself.
Call `agy_run` with `prompt` set to the prompt and `cwd` set to the project root.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
Set `digest: true` only when `--digest` was given; otherwise omit `digest`.
Do not read files first. The subagent reads them itself.
Return its findings and keep every file:line reference.
Arguments: $ARGUMENTS
