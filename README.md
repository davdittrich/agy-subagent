# agy-subagent

`agy-subagent` is a plugin for Claude Code, Codex, Qwen Code and pi. It runs
Google Antigravity (`agy`) Gemini 4 and Orchestrator models as warm, multi-turn
subagents behind one MCP tool (`agy_run`).

When your coding agent needs a Gemini code review, a large-context read, or a
web-grounded `search_web` lookup, `agy-subagent` bridges MCP stdio to a single
lazily spawned `agy acp --sandbox` process. Reusing `session_id` keeps prompt
caches warm across turns and recovers transparently after a child crash.

## Prerequisites

- **Node.js >= 20**
- **`agy` CLI** on `PATH`, authenticated via Google OAuth (`agy`)

## Installation

Install the plugin in the agent that calls `agy_run`: Claude Code, Codex, Qwen
Code or pi. Do not add it to agy. An agent must not call itself, so the server
hides `agy_run` from agy. It also hides `agy_run` from an agent that works on a
task for agy, if each agent on the way passes `AGY_SUBAGENT_DEPTH` on.

The repository ships a built bundle (`dist/server.cjs`), so nothing needs a
local build.

### Claude Code

Add the repository as a marketplace, then install the plugin:

```bash
claude plugin marketplace add davdittrich/agy-subagent
claude plugin install agy-subagent@agy-subagent
```

To try it from a clone, or to remove it:

```bash
claude --plugin-dir /path/to/agy-subagent
claude plugin uninstall agy-subagent
```

### Codex

```bash
codex plugin marketplace add davdittrich/agy-subagent
codex plugin add agy-subagent@agy-subagent
```

Codex passes only listed environment variables to a server. The plugin lists
its own settings and the proxy variables.

`codex exec` cannot ask you for permission and cancels the call. For such runs,
allow the tool in `~/.codex/config.toml`:

```toml
[plugins."agy-subagent@agy-subagent".mcp_servers.agy-subagent]
default_tools_approval_mode = "approve"
```

### Qwen Code

```bash
qwen extensions install https://github.com/davdittrich/agy-subagent:agy-subagent
```

Qwen Code ends an MCP call after 10 minutes by default.

### pi

```bash
pi install git:github.com/davdittrich/agy-subagent
```

### In every agent

- Pass `cwd`, the absolute path of your project, when you start a session.
  Codex starts the server in the plugin directory. There, a call without `cwd`
  returns `invalid_request`.
- The skill `agy-subagent` tells the agent when and how to call `agy_run`. The
  slash commands work in Claude Code, Qwen Code and pi.
- Plugin options exist only in Claude Code. In the other agents, set the
  `AGY_SUBAGENT_<NAME>` variables before you start the agent. See
  [Configuration](#configuration).

## Quick look

One `agy_run` call with `task_type: "search"` (abridged from a real run on
0.2.5; the `session_id` is shortened and the citation link is cut):

```json
{
  "session_id": "a934fa00-…",
  "model": "gemini-4-hydrogen",
  "thought_level": "medium",
  "response": "The Agent Client Protocol (ACP) is an open JSON-RPC 2.0 standard that connects code editors to AI coding agents ([agentclientprotocol.com](…)).",
  "tool_calls_count": 1,
  "duration_ms": 12943,
  "stop_reason": "end_turn"
}
```

Pass the same `session_id` on the next call to continue the conversation
with the prompt cache still warm.

## Architecture

Three TypeScript modules separate routing rules, subprocess lifecycle,
and MCP stdio framing:

```mermaid
flowchart LR
    CC[Coding agent] <-->|MCP stdio| S["src/server.ts (dist/server.cjs)"]
    S -->|run / shutdown| A["AcpRunner (src/acp.ts)"]
    A <-->|routing rules| R["src/routing.ts"]
    A <-->|ACP NDJSON| AGY["agy acp --sandbox / tests/fake-acp.mjs"]
```

### Request Flow

1. **Lazy spawn & handshake:** On the first `agy_run` call, `AcpRunner` spawns
   one `agy acp --sandbox` child and sends `initialize`. Subsequent turns and
   concurrent sessions share that child until MCP `stdin` closes.
2. **Warm follow-ups & crash recovery:** Passing `session_id` reuses the cached
   session directly. If the child exited earlier, `AcpRunner` spawns a fresh
   child, runs `session/load`, drops replayed history notifications, and
   re-applies `model` and `thought_level`.
3. **Sibling-safe cancellation:** When a caller aborts or `timeout_ms` expires
   while `session/prompt` runs, `AcpRunner` sends `session/cancel` and waits
   for the `cancel_grace_ms` option (default 5 s). If the child stalls while
   sibling turns are still running, `AcpRunner` retires that child so healthy
   siblings finish and new calls spawn a fresh process.
4. **Reply shaping:** Before each `session/prompt`, `appendOutputContract`
   adds the `digest` and `json_schema` contracts to the prompt. When
   `json_schema` is set, `parseJsonReply` and Ajv check the reply, and a
   failure returns `schema_mismatch`.

### Code References

| Component | File | Key Symbols |
| --- | --- | --- |
| Routing & error rules | `src/routing.ts` | `validateRequest`, `resolveModel`, `resolveThoughtLevel`, `appendOutputContract`, `parseJsonReply`, `classifyError` |
| Deep ACP runner | `src/acp.ts` | `AcpRunner`, `ChildConn` |
| MCP stdio adapter | `src/server.ts` | `McpServer`, `StdioServerTransport` |
| Committed bundle | `dist/server.cjs` | Bundled CommonJS entry point |
| Routing skill | `skills/agy-subagent/SKILL.md` | Model routing & capability notice |

## Model Routing

`agy_run` takes a `task_type` (`search`, `review`, or `code`, which is the
default on turn 1), an optional `model` ID or alias, and an optional
`thought_level` (`low`, `medium`, `high`, `xhigh`). Only live `^gemini-` models
are allowed.

Every call runs on `gemini-4-hydrogen` by default. `search` and `code` use
`medium` thought; only `review` raises it to `high`. Each row falls back to the
next model when the live list lacks the first.

| `task_type` | Model Fallback Ladder | Default `thought_level` |
| --- | --- | --- |
| `search` | `gemini-4-hydrogen` -> `gemini-4-neon` -> `gemini-4-carbon` | `medium` |
| `code` | `gemini-4-hydrogen` -> `gemini-4-neon` -> `gemini-4-carbon` | `medium` |
| `review` | `gemini-4-hydrogen` -> `gemini-4-neon` -> `gemini-4-carbon` | `high` |

An explicit `model` or `thought_level` always wins. A follow-up call with a
`session_id` keeps the model and level of its session.

Model aliases: `hydrogen` (`gemini-4-hydrogen`), `neon` (`gemini-4-neon`),
`carbon` (`gemini-4-carbon`), and `orchestrator` (`gemini-pro-orchestrator-neon`
with fallback `gemini-pro-orchestrator`).

A wrong `model` id returns `model_not_found`, and its message lists the live
Gemini ids.

## Timeouts

`agy_run` sets no timeout of its own; pass `timeout_ms` to cap a turn. A real
review reads many files and can run for a minute or more, so a short cap cuts
it off. On timeout the result carries `error_code: "timeout"`, the usage so
far, and `partial_response` with any text agy had already sent.

## Sessions

Omit `session_id` and agy starts a fresh session with no earlier context. Pass
the `session_id` from an earlier result and the call continues that session:
history and warm prompt caches carry over, and the history grows every turn.
The server keeps sessions in memory until the MCP server exits. To start clean,
omit `session_id`.

## Output Control

- `digest` (boolean): asks for findings with `file:line` references and no file
  echoes.
- `skill` (string): one or more skills that agy has installed, as
  `plugin:skill` or `skill`, separated by spaces or commas. The server appends
  a short instruction that tells agy to read each `SKILL.md` and follow it.
  If agy lacks one of them, it does no work and answers `SKILL_NOT_FOUND` with
  the missing names. `agy plugin list` shows what agy
  has.
- `json_schema` (object): the server checks the reply against this JSON schema
  and returns the parsed value in `structured_output`. The reply must be bare
  JSON or one fenced `json` block; prose around it fails. A failing reply
  returns the error `schema_mismatch`, and the session stays usable for a
  follow-up. `agy acp` cannot enforce a schema, so the server checks after
  the reply arrives.

## Slash Commands

The plugin ships four commands. Claude Code shows them with the plugin prefix,
for example `/agy-subagent:agy`.

| Command | Action |
| --- | --- |
| `/agy-subagent:agy [/skill ...] [--digest] <task>` | Run `agy_run`. No digest unless you pass `--digest`. |
| `/agy-subagent:agy-search [/skill ...] [--digest] <question>` | Run a `search` lookup and keep every source URL. No digest unless you pass `--digest`. |
| `/agy-subagent:agy-review [/skill ...] [--no-digest] <target>` | Run a `review`, by the skills you name. Digest on unless you pass `--no-digest`. |
| `/agy-subagent:agy-models` | List live `gemini-` ids from `agy models`. |

Without a skill, `/agy-subagent:agy-review` asks for a critique with `file:line`
evidence. The `review_skill` option (see Configuration) supplies default skills.

A review can run shell commands in agy's sandbox, so skills that run scripts
or `git` work. The command asks agy not to change the reviewed files. This is
a request, not a lock. To refuse shell commands in reviews, set the
`deny_readonly_exec` option to `on`. See
[the permissions section](#capabilities--permissions).

Each of the three task commands accepts both digest flags; the flag that
matches the default changes nothing. The last flag wins.

They also accept `--model <alias|id>` and `--effort <low|medium|high|xhigh>`,
for example `/agy-subagent:agy-review --model carbon --effort xhigh src/acp.ts`.
The values go to `agy_run` as `model` and `thought_level`. Without a flag, the
routing defaults apply.

### Skills in a command

The task, search and review commands take any number of skills before the text,
for example `/agy-subagent:agy-review /kaizen /good-code src/acp.ts`. Any skill
that agy has will do. agy follows them in the order you typed. A skill typed
before the command stays with the agent you type in.

- Claude Code removes typed skills from a command's arguments. A hook of this
  plugin, a small Node script that runs on each prompt, reads them from the
  line you typed. If you turn hooks off, name the skills in words.
- Qwen Code and pi pass the whole line to the command.
- Codex has no plugin commands. Name the skills in your request: "Let agy
  review src/acp.ts with the skills kaizen and good-code."
- End a directory target of one part with a slash, such as `/tmp/`. Without it,
  the target reads as a skill.

### Examples

**Delegate a bounded task** (`/agy-subagent:agy`)

```text
/agy-subagent:agy --digest --model neon List every place that spawns a child process, with file:line and the command it runs.
```

Plain `agy` sends no digest, so `--digest` asks for findings only: file and
line, no echoed code. `--model neon` replaces the default `gemini-4-hydrogen`
for this one call. The task suits a delegate because Gemini reads the whole
tree and Claude's context sees only the short list.

**Look something up** (`/agy-subagent:agy-search`)

```text
/agy-subagent:agy-search --effort high Which Node.js versions ship a stable fetch, and what changed about proxy support in v22?
```

The command runs a `search` turn and returns every source URL as agy wrote it.
It adds none of its own. The question spans two releases, so `--effort high`
raises the thought level from the `search` default of `medium`.

**Review with a skill, a model, and a focused question** (`/agy-subagent:agy-review`)

```text
/agy-subagent:agy-review /mattpocock-skills:code-review --model carbon --effort xhigh src/acp.ts and tests/e2e.test.ts: does a timeout leave the session usable for a follow-up?
```

Four things combine here. The `/mattpocock-skills:code-review` token names a
skill; Claude passes only that name, and agy reads the skill from its own
plugin directory. `--model carbon --effort xhigh` buys the deepest pass for one
hard question, where the default is hydrogen at `high`. The text after the
files narrows the review to one behavior, so agy checks the timeout path
instead of skimming the whole file. Digest stays on, because `agy-review`
digests by default. If agy lacks the skill, it replies `SKILL_NOT_FOUND`;
`agy plugin list` shows which skills it has.

**Review without a skill, and keep the full reasoning** (`/agy-subagent:agy-review`)

```text
/agy-subagent:agy-review --no-digest --model neon src/routing.ts: for each input validateRequest accepts, name one value that could crash it, and write a failing test for it.
```

No skill token means the built-in prompt applies: a critique that asks for
verified bugs and risks with `file:line`. If you set the `review_skill` option
(or `AGY_SUBAGENT_REVIEW_SKILL`), that skill applies here instead.
`--no-digest` lets agy return the test code and its reasoning in full, which a
digest would cut. The request for failing tests turns the review into
something you can run.

**Find the model ids** (`/agy-subagent:agy-models`)

```text
/agy-subagent:agy-models
```

The command runs `agy models` and prints only the ids that start with
`gemini-`. Use one of them as the `--model` value, or pass an alias (`hydrogen`,
`neon`, `carbon`, `orchestrator`). A wrong id returns `model_not_found` along
with the same list.

## Capabilities & Permissions

By default, `agy_run` answers `allow_once` to `session/request_permission`
callbacks (`allow_always` is never selected). The subagent can:

- Read and edit files in the workspace
- Run sandboxed shell commands
- Call external MCP tools configured in `agy`

To reject `execute` permissions (`reject_once`, failing closed to `cancelled`):

- Set the `deny_readonly_exec` option to `on` (or
  `AGY_SUBAGENT_DENY_READONLY_EXEC=1`) to deny `execute` on `search`,
  `review`, and uncached cold-resume calls (`code` stays allowed unless
  `deny_exec: true`).
- Pass `deny_exec: true` per call to deny `execute` on any `task_type`, or
  `deny_exec: false` to override the environment variable.

A turn with a refused request names it in `warnings`, on success and on error.

`deny_exec` only works when agy asks for permission, that is, when agy's
`toolPermission` setting is `request-review` or `strict`. With
`always-proceed`, agy skips every permission request and runs commands
unchecked. The result then carries a `warnings` entry starting with
"deny_exec was not enforced". For hard enforcement, wrap the child with a
read-only sandbox via the `acp_cmd` option. `deny_exec` does not cover edits.

## Configuration

Set each option in Claude Code's plugin settings: open `/config` and find the
`agy-subagent` rows, or edit `pluginConfigs["agy-subagent@agy-subagent"].options`
in your user `settings.json`. A value set there overrides the environment
variable of the same setting. An empty or `inherit` value falls through to the
variable, and then to the default.

| Plugin option | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `acp_cmd` | `AGY_SUBAGENT_ACP_CMD` | `["agy", "acp", "--sandbox"]` | JSON string array overriding the ACP subprocess command. |
| `deny_readonly_exec` | `AGY_SUBAGENT_DENY_READONLY_EXEC` | `inherit` | `on` denies `execute` on non-`code` turns, `off` allows it. The variable takes `1` for on. |
| `cancel_grace_ms` | `AGY_SUBAGENT_CANCEL_GRACE_MS` | `5000` | Grace window in ms after `session/cancel` before retiring `agy`. |
| `review_skill` | `AGY_SUBAGENT_REVIEW_SKILL` | unset | Default skills for `review` turns that pass none, separated by spaces. |
| `log_file` | `AGY_SUBAGENT_LOG_FILE` | unset | Optional path to append JSONL lifecycle events (never logs prompts). |

Claude Code hands each option to the server as `AGY_SUBAGENT_CFG_<NAME>`;
`readSetting` in `src/routing.ts` picks that value before the plain variable.
Restart the agent after a change, because the server reads its settings at
start.

The `agy acp` child inherits the server's environment except keys that start
with `CLAUDE_PLUGIN_`, so agy does not expand this plugin's directory in other
plugins' hooks. The server adds `AGY_SUBAGENT_DEPTH=1`, which hides `agy_run`
inside a delegated task.

## Sandbox failures

On Linux, `agy acp --sandbox` can fail to start. Every shell command of the
session then fails with `Command failed to run: connecting to sandbox server:
... connection reset by peer`, yet `agy_run` still returns a normal answer.
One known cause is a top-level mount of type `autofs`, for example a
`/etc/fstab` entry with `x-systemd.automount` at `/media`. agy's own log then
says `sbox: mount /media: operation not permitted`. List such mounts with
`findmnt -t autofs`.

- With the default command, the server starts agy inside a private mount
  namespace that hides each top-level autofs mount with an empty tmpfs.
  `--sandbox` stays on. This needs `bwrap` (bubblewrap) that can create a
  namespace; the server probes it once and otherwise runs agy unwrapped. A
  mount that holds a known session `cwd` or `$HOME` stays visible, because
  hiding it would remove them. A new call whose `cwd` sits under a mount the
  running child hides gets a fresh child.
- A command you set in `acp_cmd` (or `AGY_SUBAGENT_ACP_CMD`) is never
  wrapped. To wrap it yourself, put
  `bwrap --bind / / --dev-bind /dev /dev --proc /proc
  --die-with-parent --tmpfs /media` in front of it, as separate JSON array
  items.
- When a tool call fails, the result carries `tool_errors` (`tool`, `error`,
  `count`), and `warnings` when the error text matches a known cause. Both
  keys are absent when nothing failed.

## Development

```bash
npm install
npm run ci
```

The test suite drives `dist/server.cjs` across the real MCP stdio boundary
against `tests/fake-acp.mjs` via `AGY_SUBAGENT_ACP_CMD`. After editing `src/`,
run `npm run build` (or `npm test`) to keep `dist/server.cjs` current.
