---
description: Adversarial Gemini review of code, a diff, or a plan
argument-hint: "[/skill] [--no-digest] [--model m] [--effort e] <files, diff, or plan to critique>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
Next, find the review skill. If the arguments now start with `/name` or
`/plugin:name`, strip that token: it names the skill. Otherwise Claude Code may
have taken the token and loaded that skill itself: then the first
`<command-name>` after this command's own, in this user message, names the
skill. One before this command's own does not. With neither, there is no skill.
The rest of the arguments is the review target.
Do not load or follow a review skill yourself. agy reads its own copy.
Call `agy_run` with `task_type: "review"`, `cwd` set to the project root, and
`skill` set to the skill name without the slash, if there is one.
Set `prompt` to "Review <the target>" with a skill, else "Critique <the
target>; verified bugs and risks with file:line". End it with "Do not change
the reviewed files."
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened. If the result has a `warnings` field, relay it.
If the reply is SKILL_NOT_FOUND, say agy lacks that skill and suggest
installing the skill's plugin in agy.
Arguments: $ARGUMENTS
