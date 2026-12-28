---
description: Adversarial Gemini review of code, a diff, or a plan
argument-hint: "[/skill ...] [--no-digest] [--model m] [--effort e] <files, diff, or plan to critique>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
Then strip the `/name` and `/plugin:name` tokens at the start. The rest is the
review target.
The line `Skills typed for /agy-review:` that came with this message names the
skills for agy. Without that line, they are the names you stripped. Add the
skills the user gives agy in words. Set `skill` to all of them in that order,
separated by spaces; omit it if there are none. Leave these skills to agy: do
not follow them yourself.
Call `agy_run` with `task_type: "review"` and `cwd` set to the project
root.
Set `prompt` to "Review <the target>" with skills, else "Critique <the
target>; verified bugs and risks with file:line". End it with "Do not change
the reviewed files."
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened. If the result has a `warnings` field, relay it.
If the reply is SKILL_NOT_FOUND, say which skills agy lacks and suggest
installing their plugins in agy.
Arguments: $ARGUMENTS
