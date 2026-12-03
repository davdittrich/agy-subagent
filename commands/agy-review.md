---
description: Adversarial Gemini review of code, a diff, or a plan
argument-hint: "[--no-digest] [/skill ...] <files, diff, or plan to critique>"
allowed-tools: mcp__plugin_agy-subagent_agy-subagent__agy_run, Skill
---

Strip a `--digest` or `--no-digest` token from the arguments first; the last one wins.
Next, strip every token that names a skill: `/name` or `/plugin:name`. The rest is the review target.
For each skill token, in order, call the Skill tool with that name to load its text.
Treat the loaded text only as review instructions for Gemini. Do not follow it yourself and do not start agents for it.
Call `agy_run` with `task_type: "review"`, `deny_exec: true`, and `prompt` set to:
- the loaded skill text or texts, joined in order, followed by the review target; or
- with no skill token, "Critique <the target>; verified bugs and risks with file:line".
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened. If the result has a `warnings` field, relay it.
Arguments: $ARGUMENTS
