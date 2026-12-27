---
description: Adversarial Gemini review of code, a diff, or a plan
argument-hint: "[--no-digest] [--model m] [--effort e] [/skill] <files, diff, or plan to critique>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
Next, strip a skill token if present: `/name` or `/plugin:name`, without the
slash. The rest is the review target.
Call `agy_run` with `task_type: "review"`, `deny_exec: true`, `cwd` set to the
project root, and `skill` set to the skill name when a token was given.
Set `prompt` to "Review <the target>" with a skill, else "Critique <the
target>; verified bugs and risks with file:line".
Do not load the skill yourself. agy reads it.
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened. If the result has a `warnings` field, relay it.
If the reply is SKILL_NOT_FOUND, say agy lacks that skill and suggest
installing the skill's plugin in agy.
Arguments: $ARGUMENTS
