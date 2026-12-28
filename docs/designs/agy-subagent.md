# agy-subagent

* **Author:** Dennis Alexis Valin Dittrich
* **Status:** Proposed
* **Date:** 2026-12-02

--------------------------------------------------------------------------------

## Overview

`agy-subagent` is a standalone, public GitHub Claude Code plugin that lets
Claude Code run Google Antigravity (`agy`) Gemini 4 and Orchestrator models as
warm, multi-turn subagents. A bundled Node.js (>= 20) TypeScript server
(`dist/server.cjs`) adapts MCP stdio (`@modelcontextprotocol/sdk`) for Claude
Code to ACP NDJSON over stdio against `agy acp`.

Installing the plugin wires the inline `mcpServers` entry of `plugin.json` via
`node "${CLAUDE_PLUGIN_ROOT}/dist/server.cjs"`. Because `esbuild` bundles the
server into one self-contained CommonJS file committed to the repository, users
need no `npm install`, no binary downloads, and no compiler. The plugin exposes
one MCP tool (`agy_run`), four slash commands, and a `<35`-line routing-only
`SKILL.md`. The commands are `commands/agy.md`, `commands/agy-models.md`,
`commands/agy-review.md`, and `commands/agy-search.md`. Each strips its flags
(`--digest`, `--model`, `--effort`) and calls `agy_run` (`agy-models` runs
`agy models` instead).

## The Problem

Claude Code's native subagent system runs Anthropic models only. Teams that
want independent Gemini code reviews, large-context codebase reads, or
citation-backed `search_web` lookups from `agy` must cross a process seam.

Existing bridges force bad trade-offs:

* **Plain CLI wrappers (`agy --print`):** Every call starts a fresh cold
  process, drops prompt caching across follow-up turns, hides token usage
  counts, and cannot cancel mid-turn cleanly.
* **Generic MCP-to-ACP bridges (`mcacp`, `mcp-acp-bridge`):** `mcacp` adds 24
  MCP tools (~3,225 schema tokens per Claude turn) and exposes zero model or
  effort selection. `mcp-acp-bridge` forces multi-step init, poll, and close
  tool calls with no Gemini model routing.

`agy-subagent` solves this by putting one typed MCP tool (`agy_run`) in front
of a single lazily-spawned `agy acp --sandbox` process, keeping Claude's tool
schema small while preserving warm multi-turn sessions and exact token usage.

## Goals

* **Low Claude token cost:** Expose one MCP tool (`agy_run`, ~200 schema
  tokens/turn), four thin slash commands, and a `<35`-line routing-only
  `SKILL.md` with no wrapper subagents.
* **Zero-friction offline install:** Ship one bundled `dist/server.cjs` inside
  the plugin with `.claude-plugin/marketplace.json` so `claude plugin install`
  works immediately offline on Linux, macOS, and Windows with Node.js >= 20.
* **Warm multi-turn execution:** Multiplex parallel sessions on one
  lazily-spawned `agy acp --sandbox` process tied to MCP `stdin` EOF, reuse
  prompt caches across follow-up turns, and recover crashed sessions via
  `session/load`.
* **Gemini 4 + Orchestrator routing:** Route by 3-way `task_type` intent
  (`search`, `review`, `code`) with live fallback down to `hydrogen`, plus
  optional `model` and `thought_level` overrides validated against live
  Gemini models via `session/set_config_option`.
* **Debuggable structured telemetry:** Return a compact JSON envelope
  (`session_id`, `model`, `thought_level`, `response`, `tool_calls_count`,
  `usage`, `duration_ms`, `stop_reason`), include `tool_calls` summaries on
  `verbose: true`, and emit typed `isError: true` errors with exact hints.
* **Lean permission path with opt-in exec guard:** Answer `allow_once` on
  `session/request_permission` by default (failing closed to `cancelled` if
  absent), support `AGY_SUBAGENT_DENY_READONLY_EXEC=1` and per-call
  `deny_exec` to reply `reject_once` to `execute` callbacks, and disclose
  workspace-edit, shell, and MCP capabilities plainly.
* **Deterministic CI verification:** Test across the real stdio subprocess
  seam using `AGY_SUBAGENT_ACP_CMD` pointing to `tests/fake-acp.mjs`.

## Non-Goals

* Legacy `delegate-agy` compatibility, bash bridges, or `gemini` CLI shims.
* Non-Gemini models exposed by `agy acp` (such as Claude 5.5).
* Custom `--gemini-dir` symlinking or `PreToolUse` hooks to force read-only
  blocking.
* A separate `agy_cancel` MCP tool or async polling job handles.
* Idle-timeout child eviction timers (child lifetime is tied to `stdin` EOF).
* Default hard token, turn, or wall-clock budgets unless the caller supplies
  `timeout_ms`.
* Benchmarking or proving superiority over `delegate-agy`.

## Open Questions

None. All architectural decisions are captured in this document.

## Critical User Journeys (CUJs)

### CUJ 1: First-Run Plugin Install and Cold Subagent Delegation

* **Given:** A user has Node.js >= 20 and `agy` installed and authenticated,
  and installs `agy-subagent` via `claude plugin install`.
* **When:** Claude Code starts `node "${CLAUDE_PLUGIN_ROOT}/dist/server.cjs"`
  and invokes `agy_run` with `task_type: "review"` and a repository prompt.
* **Then:** The server spawns `agy acp --sandbox` lazily, routes to
  `gemini-4-hydrogen` with `thought_level: "high"`, streams
  `notifications/progress` on ACP updates, and returns compact JSON containing
  `session_id`, `model`, `thought_level`, `response`, `tool_calls_count`,
  `usage`, `duration_ms`, and `stop_reason`.

### CUJ 2: Warm Multi-Turn Follow-Up and Transparent Crash Recovery

* **Given:** A completed `agy_run` call returned a valid `session_id`.
* **When:** Claude sends a follow-up `agy_run` with that `session_id` while
  the `agy acp` child is alive, or after an unexpected child crash.
* **Then:** While alive, the server reuses the warm session immediately. After
  a crash, the server respawns `agy acp --sandbox`, calls `session/load` with
  the stored `cwd`, discards replayed history updates until the load response
  resolves, re-applies `model` and `thought_level`, and completes the turn.

### CUJ 3: Parallel Independent Sessions and Same-Session Overlap Guard

* **Given:** Two `agy_run` calls arrive concurrently from Claude Code.
* **When:** The two calls target different sessions (new or distinct
  `session_id` values), versus when both target the same active `session_id`.
* **Then:** Distinct sessions run concurrently on the single `agy acp
  --sandbox` process. An overlapping call to a busy `session_id` fails fast
  with MCP `isError: true` and `error_code: "session_busy"`.

### CUJ 4: Native Mid-Turn Cancellation and Sibling-Safe Escalation

* **Given:** An `agy_run` turn is running and streaming ACP updates as MCP
  `notifications/progress`.
* **When:** Claude Code aborts the call via MCP `notifications/cancelled` (or
  `timeout_ms` expires).
* **Then:** If `session/prompt` is in flight, the server sends ACP
  `session/cancel`, answers permission callbacks with `cancelled`, and waits up
  to `AGY_SUBAGENT_CANCEL_GRACE_MS` (default `5000`); if `agy` does not stop
  and no sibling turns remain on that child, it kills the child immediately,
  or if healthy siblings remain, it retires that child (keeping the cancelled
  `session_id` locked until its RPC settles or the child exits) and lets new
  calls start a fresh child. Pre-prompt aborts detach or retire immediately
  with `0 ms` grace. On `timeout_ms`, the tool returns `timeout` with partial
  `usage` (or `null`) and, when agy had already replied in part, the text so far
  as `partial_response`; on MCP `notifications/cancelled`, the client aborts its
  call and no MCP tool reply is sent.

### CUJ 5: Actionable Errors and Opt-In Exec Denial

* **Given:** A runtime prerequisite fails (`agy` missing, OAuth expired,
  non-Gemini or unknown `model`, quota exhausted, invalid input), or
  `AGY_SUBAGENT_DENY_READONLY_EXEC=1` / `deny_exec: true` applies.
* **When:** Claude invokes `agy_run`.
* **Then:** Stdio JSON-RPC framing stays intact, failed calls return MCP
  `isError: true` with a typed `error_code` and remediation `hint`, and
  `execute` permission callbacks receive `reject_once` (or `cancelled` if no
  `reject*` option exists).

## Technical Plan (Architecture)

### System Architecture

```text
+-------------+   MCP stdio (JSON-RPC)   +-----------------------------------+
| Claude Code | <======================> | src/server.ts (MCP stdio adapter) |
+-------------+                          +-----------------+-----------------+
                                                           |
                                            run() / shutdown()
                                                           v
+-------------+   ACP NDJSON (stdio)     +-----------------------------------+
| Adapter:    | <======================> | src/acp.ts (deep AcpRunner)       |
| agy acp or  |   detached pgid / pipe   | + src/routing.ts (routing rules)  |
| fake-acp    |                          +-----------------------------------+
+-------------+
```

### Deep Modules, Interface, and Seam Design

* **3-module layout:** Collapsing the server into `src/routing.ts`,
  `src/acp.ts`, and `src/server.ts` removes split-brain session maps and
  shallow pass-through wrappers.
* **Deep `AcpRunner` (`src/acp.ts`):** Exposes a 2-method **Interface**:
  `run(input, { signal, onProgress })` returning a discriminated result
  (`{ ok: true, data } | { ok: false, error }`), and `shutdown()`. It owns 100%
  of session and subprocess invariants (**Locality**): serialized lazy spawn,
  retired-child lifecycle, active-session overlap guard, plain `Map` session
  store (preserving normalized `cwd`, `task_type`, and supported `thought_level`
  options), per-connection live model cache, `session/load` replay drop,
  permission correlation, sibling-safe teardown, 4 MiB line and reply byte
  caps, 8 KiB stderr ring buffer, and optional `AGY_SUBAGENT_LOG_FILE` append
  sink.
* **`src/routing.ts` routing rules:** No mutable state and no file or process
  I/O. It reads `process.env` (the `readSetting` default) and `process.cwd()`
  (`validateRequest`), so it is not pure. Holds
  `validateRequest`, `parseAcpCmd`, `^gemini-` allowlist, alias map, 3-way
  `task_type` fallback ladder, dynamic `thought_level` resolver, follow-up
  precedence, Turn-1 hints, and error classifier.
* **Thin `src/server.ts` adapter:** Registers `agy_run` with a structural
  `zod` schema and capability disclosure (workspace edits, sandboxed shell,
  external MCP tools), forwards calls to `AcpRunner.run()`, emits
  `notifications/progress` when a progress token is supplied (leading-edge on
  first update, throttled to 2 s or tool-call transitions, monotonic numeric
  counter, concise message, clearing timers and swallowing send errors on
  settle/abort/close), serializes `content[0].text` (`isError: !result.ok`),
  logs non-fatal protocol errors via the server error hook without exiting, and
  wires `stdin` close/error, `stdout` broken-pipe errors, server close, and
  `SIGINT`/`SIGTERM` to `runner.shutdown()` followed by clean exit.
* **Settings (`readSetting`):** `.claude-plugin/plugin.json` declares
  `userConfig` options (`acp_cmd`, `deny_readonly_exec`, `cancel_grace_ms`,
  `review_skill`, `log_file`) and maps each into the server's `env` as
  `AGY_SUBAGENT_CFG_<NAME>`. `readSetting` in `src/routing.ts` is the only
  reader: a non-empty config value beats `AGY_SUBAGENT_<NAME>`. For every
  option, an empty or `inherit` value falls through to `AGY_SUBAGENT_<NAME>`.
  For `deny_readonly_exec`, `on` becomes `1` and `off` becomes `0`. Every
  option has a default, so an unset option still spawns the server.
* **Two-adapter seam (`AGY_SUBAGENT_ACP_CMD`):** Subprocess stdio is the
  single external **Seam**. **Adapter** 1 is `agy acp --sandbox`; **Adapter** 2
  is `tests/fake-acp.mjs`. All tests cross this real seam, giving **Leverage**
  without in-process mock adapters.

### MCP Tool Contract (`agy_run`)

The MCP `inputSchema` is strictly structural (`z.string()`,
`z.string().optional()`, `z.number().optional()`, `z.boolean().optional()`),
listing valid `task_type` and `thought_level` values in `.describe()` and
disclosing workspace-edit, shell, and MCP capabilities, so `validateRequest`
returns `{ error_code: "invalid_request", session_id: null }` instead of opaque
SDK `-32602` errors:

* `prompt` (string, required, `trim().length > 0`): Task instruction.
* `session_id` (string, optional, non-blank when set): Resume an existing
  session.
* `task_type` (string, optional, allowed: `search`, `review`, `code`, default
  `code`): Task routing intent.
* `model` (string, optional, non-blank when set): Live Gemini/Orchestrator ID
  or alias (`hydrogen`, `neon`, `carbon`, `orchestrator`).
* `thought_level` (string, optional, allowed: `low`, `medium`, `high`,
  `xhigh`): Thinking budget override.
* `cwd` (string, optional, non-blank and `path.isAbsolute(cwd)` when set):
  Working directory, normalized via `path.resolve(input.cwd ?? process.cwd())`
  before calling `session/new` or `session/load` and before storing
  `SessionRecord.cwd`. Passing `cwd` together with a cached `session_id`
  where `path.resolve(cwd) !== session.cwd` returns `invalid_request`.
* `verbose` (boolean, optional, default `false`): Include `tool_calls` array.
* `deny_exec` (boolean, optional): Explicit `true` denies `execute` on any
  `task_type`; explicit `false` allows `execute` even when
  `AGY_SUBAGENT_DENY_READONLY_EXEC=1`. When `deny_exec` is omitted, `execute`
  is denied iff `AGY_SUBAGENT_DENY_READONLY_EXEC=1` and the effective
  `task_type` is not `"code"` (including `null` from cold uncached resume).
  Denial works only when agy sends `session/request_permission` (agy
  `toolPermission` `request-review` or `strict`). With `always-proceed` agy
  sends none; the result then carries a "deny_exec was not enforced" warning.
  Edits are not covered by `deny_exec`.
* `digest` (boolean, optional): Append a prompt contract that asks for key
  findings with `file:line` references and no file echoes.
* `skill` (string, optional): One or more agy-installed skills, separated by
  spaces or commas. `resolveSkills` takes this value, else env
  `AGY_SUBAGENT_REVIEW_SKILL` on `review` turns; `appendSkillContract` then
  appends an instruction to read each `SKILL.md` (agy has no skill tool; it
  uses `read_file`). Each name must match `[A-Za-z0-9_.:-]{1,100}`. agy
  replies `SKILL_NOT_FOUND` with the names it lacks.
* `json_schema` (object, optional): Append a prompt contract for a JSON reply
  that matches the schema. The server validates the reply with Ajv and returns
  the parsed value as `structured_output`. A reply that fails validation
  returns `schema_mismatch`, and the session stays cached for a follow-up.
* `timeout_ms` (number, optional): Must be an integer `1 <= timeout_ms <=
  2_147_483_647` (else `invalid_request`).

Success JSON envelope in `content[0].text` (`isError: false`):

```json
{
  "session_id": "48c46b03-...",
  "model": "gemini-4-hydrogen",
  "thought_level": "high",
  "response": "...",
  "tool_calls_count": 3,
  "tool_calls": [
    {"kind": "read", "title": "File src/acp.ts", "status": "completed"}
  ],
  "usage": {"inputTokens": 35465, "outputTokens": 108, "totalTokens": 66420},
  "duration_ms": 6820,
  "stop_reason": "end_turn"
}
```

`tool_calls` is omitted unless `verbose: true`. `thought_level` is `null` when
the active model has no `thought_level` config option. `usage` passes
`result.usage ?? lastUsageUpdate ?? null`. `stop_reason` values: `end_turn`,
`max_tokens`, `max_turn_requests`, `refusal`, `cancelled`.

`tool_errors` (`tool`, `error`, `count`) is present only when a tool call
failed, whatever `verbose` says; `warnings` is present only when a failure
text matches a known cause, or when `deny_exec` was set and agy ran a command
without asking. The `deny_exec` warning fires for any unasked `execute` call
whose status is `completed` or `failed` and whose `kind` is `execute` or
missing. Known limits: an update without a `toolCallId` cannot count as asked,
and a failed unasked `execute` warns even if the command did not run.

agy reports a sandbox failure as a completed call, so a failure is detected by
one of three triggers: a `Command failed to run:`, `Tool call denied by
pre-tool hook:`, or `Encountered error in tool execution:` line at the start
of `rawOutput.output`, after agy's `Created At:` lines, or status `failed`.
The same words inside a command's own output are no failure.

The `agy acp` child inherits the server's environment except keys that start
with `CLAUDE_PLUGIN_`. agy expands `${CLAUDE_PLUGIN_ROOT}` in other plugins'
hooks, so this plugin's value would break them.

When no `AGY_SUBAGENT_ACP_CMD` is set, the default command runs under `bwrap`
with a tmpfs over each top-level `autofs` mount, because agy's sandbox cannot
bind them. The wrapper applies only when `agy` is on `PATH`, a one-time
`bwrap` probe succeeds, and the mount does not hold a known session `cwd` or
`HOME`. The wrapper keeps every known session `cwd` visible. A new call whose
`cwd` sits under a mount the running child hides gets a fresh child; the old
child finishes its turns first.

Error JSON envelope in `content[0].text` (`isError: true`):

```json
{
  "error_code": "session_busy",
  "message": "Session 48c46b03 is currently running another turn.",
  "hint": "Wait for the active turn or omit session_id.",
  "session_id": "48c46b03",
  "usage": null,
  "duration_ms": 12
}
```

Unified `error.session_id` rule: an error response returns the session's ID
whenever a valid cached `SessionRecord` remains in `sessions` after error
handling; otherwise (pre-session errors, Turn-1 pre-prompt errors, cold
`session/load` failures, or `-32002`/not-found evicted sessions) it sets
`"session_id": null`. On Turn 1 and cold uncached `session/load`,
`SessionRecord` is stored only after `^gemini-`, `model`, and `thought_level`
validation pass (before `session/prompt`), so later `timeout` or
`protocol_error` preserves `session_id` for resume.

### Model Discovery, Allowlist, Follow-Up Precedence, and Hints

* **Live model cache:** Scoped per child connection (`ChildConn`), populated
  from `session/new` and `session/load` responses
  (`configOptions[id="model"].options[].value` and
  `models.availableModels[].modelId`). A newly spawned child starts with an
  empty cache and re-discovers live models cleanly. The `model_not_found`
  message lists the live Gemini IDs from this cache.
* **Allowlist & dynamic `thought_level`:** Only `^gemini-` IDs are permitted
  (`claude-*` fails with `model_not_found`; zero available Gemini models also
  returns `model_not_found`). Live `configOptions` (`id === "thought_level"`)
  stored on `SessionRecord` (`supportedThoughtLevels: readonly string[] | null`,
  refreshed whenever `session/new`, `session/load`, or
  `session/set_config_option` returns `configOptions`) is the single owner of
  `thought_level` support (no hardcoded model-ID prefix checks): explicit
  unsupported `thought_level` returns `invalid_request`.
* **Omitted `thought_level` fallback order:** Pick the first value present in
  the refreshed `supportedThoughtLevels` (or `null` when absent):
  * **Turn 1 (`session/new`):** `[taskTypeDefault, liveCurrentThoughtLevel]`.
  * **Cached follow-up:** `[session.thoughtLevel, taskTypeDefault,
    liveCurrentThoughtLevel]`.
  * **Cold uncached `session/load`:** `[liveCurrentThoughtLevel]` when
    `input.task_type` is omitted; `[taskTypeDefault,
    liveCurrentThoughtLevel]` when `input.task_type` is supplied.
* **Atomic commit & failure recovery:** `SessionRecord` (`taskType`, `model`,
  `thoughtLevel`, `supportedThoughtLevels`) is committed atomically only after
  all validation and `session/set_config_option` calls succeed. On cached
  follow-up pre-prompt config failure after switching `model`, clear
  `session.conn` so the next turn reloads cleanly via `session/load` (no
  compensating rollback RPCs). Turn 1 and cold `session/load` skip storing
  `SessionRecord` on pre-prompt failure.
* **Alias map:** `hydrogen` -> `gemini-4-hydrogen`, `neon` -> `gemini-4-neon`,
  `carbon` -> `gemini-4-carbon`, `orchestrator` ->
  `gemini-pro-orchestrator-neon` (fallback `gemini-pro-orchestrator`).
* **3-way `task_type` ladder:**
  * `search`: `gemini-4-hydrogen` -> `gemini-4-neon` -> `gemini-4-carbon`,
    default `thought_level: "medium"`.
  * `review`: `gemini-4-hydrogen` -> `gemini-4-neon` -> `gemini-4-carbon`,
    default `thought_level: "high"`.
  * `code`: `gemini-4-hydrogen` -> `gemini-4-neon` -> `gemini-4-carbon`,
    default `thought_level: "medium"`.
  * If all ladder IDs miss non-empty `^gemini-` `liveModels`, fall back to
    `currentModel` (if `^gemini-`) or the first live `^gemini-` model.
* **Follow-up precedence (`session_id` provided):**
  * **Cached session (`sessions.has(id)`):** Inherit `task_type` from the
    stored record when omitted, and set `targetModel = input.model ??
    session.model` (never re-running the `task_type` ladder; on crash recovery,
    validate `targetModel` against `liveModels` / `^gemini-`). On warm turns
    skipping setup RPCs (`session.conn === conn` and `targetModel ===
    session.model`), `currentModel` is `session.model`,
    `supportedThoughtLevels` is `session.supportedThoughtLevels`, and
    `liveCurrentThoughtLevel` is `session.thoughtLevel`. When `targetModel !==
    currentModel` (or after `session/load`), switch `model` first, refresh
    `supportedThoughtLevels` and `liveCurrentThoughtLevel` from the response
    `configOptions`, resolve or validate `thought_level` against the refreshed
    options, and call `session/set_config_option("thought_level", target)`
    whenever `target !== null && target !== liveCurrentThoughtLevel`.
  * **Cold uncached `session/load`:** Pass `path.resolve(input.cwd ??
    process.cwd())`, read `currentModel` from
    `configOptions[id="model"].currentValue` (`models.currentModelId`
    fallback), enforce `^gemini-` on `input.model ?? currentModel` before
    `session/prompt`, apply `model` and `thought_level` rules above, and commit
    `SessionRecord` (`cwd: path.resolve(input.cwd ?? process.cwd())`,
    `taskType: input.task_type ?? null`) only after validation passes.
* **Verbatim hints (Turn 1 `session/new` only):**
  * Concise hint (`code`/`review`): `"Return concise findings with file:line
    references unless the prompt asks for full output."`
  * Concise hint (`search`): `"Return concise findings unless the prompt asks
    for full output."`
  * Passed via `_meta.antigravity.systemPrompt.append` on `session/new` when
    supported by `initialize`; otherwise appended to the turn 1 prompt with
    `"\n\n"`.
  * Search citation (when effective `task_type === "search"` and prompt does not
    match `/\bsearch_web\b/i`, prepended on turn 1): `"Use your search_web tool
    to verify current facts and include source URLs.\n\n"`

### ACP Wire Schemas and Error Mapping

All 6 outbound JSON-RPC methods verified on `agy 1.5.21`:

* `initialize`:

  ```json
  {
    "protocolVersion": 1,
    "clientCapabilities": {
      "fs": {"readTextFile": false, "writeTextFile": false},
      "terminal": false
    },
    "clientInfo": {"name": "agy-subagent", "version": "<package.json version>"}
  }
  ```

  The server and the ACP `clientInfo` take their version from `package.json`.
  `.claude-plugin/plugin.json` must carry the same version; a test checks it.
  Reads `agentCapabilities._meta.antigravity.systemPrompt.append`.

* `session/new`:

  ```json
  {
    "cwd": "...",
    "mcpServers": [],
    "_meta": {"antigravity": {"systemPrompt": {"append": "..."}}}
  }
  ```

  Omits `_meta` if unsupported. Returns `sessionId`, `models`, `configOptions`.

* `session/load`:

  ```json
  {"sessionId": "...", "cwd": "...", "mcpServers": []}
  ```

  Drops all `session/update` notifications for `sessionId` until the response
  resolves, updates `liveModels`, then re-applies `model` and `thought_level`.

* `session/set_config_option`:

  ```json
  {"sessionId": "...", "configId": "model", "value": "..."}
  ```

  Also used with `"configId": "thought_level"`. Returns updated `configOptions`.

* `session/prompt`:

  ```json
  {"sessionId": "...", "prompt": [{"type": "text", "text": "..."}]}
  ```

  Returns `{"stopReason": ..., "usage": ...}`.

* `session/cancel`: JSON-RPC notification (no `id` field) with
  `{"sessionId": "..."}`.

Inbound ACP handlers in `src/acp.ts`:

* Raw NDJSON `stdout` framing counts line bytes incrementally on raw `Buffer`
  chunks before `\n` (never buffering unbounded lines in `readline`), ignores
  blank lines, and immediately kills the child (failing active turns on that
  child with `protocol_error`) on malformed JSON or lines `> 4 MiB`.
* Unexpected inbound JSON-RPC requests receive `-32601 Method not found` so
  the child does not stall waiting for a reply.
* `session/update`: Reads `params.sessionId` and `params.update.sessionUpdate`:
  * `"agent_message_chunk"`: Appends `params.update.content?.text` unless the
    turn is already cancelling or overflowed, tracking cumulative byte length;
    >4 MiB triggers per-turn `session/cancel` + grace/teardown and returns
    `protocol_error`.
  * `"tool_call"` / `"tool_call_update"`: Upserts one per-turn `Map` keyed by
    `params.update.toolCallId`, merging partial fields (`kind`, `title`,
    `status`) so status-only updates keep prior `kind`/`title`. Stored entries
    cap at 1,000. `tool_calls_count` counts distinct tool calls: a new stored
    id adds one, and an update without a `toolCallId` adds nothing. Once at
    1,000, it increments only on `"tool_call"` updates without storing extra
    summaries.
  * `"usage_update"`: Tracks latest `params.update.usage`.
* `session/request_permission`: Correlates against active non-cancelling
  prompt turns by session ID (callbacks during `session/load` replay, unknown
  turns, or cancelling turns reply `{"outcome":{"outcome":"cancelled"}}`).
  Resolves `kind` from `params.toolCall?.kind` or the turn's tracked `Map`
  using `params.toolCall?.toolCallId`, matches `params.options[]` (`{ optionId,
  kind, name? }`) by `kind`, and replies
  `{"outcome":{"outcome":"selected","optionId":id}}`:
  * If `deny_exec` applies and (`kind === "execute"` or `kind` is missing):
    prefer `reject_once`, else first `reject*` kind, else `cancelled`.
  * Otherwise: select first `allow_once` kind (excluding `allow_always`,
    failing closed to `cancelled` if absent).

Deterministic error mapping (inspects ACP JSON-RPC error objects first, then
child-close/spawn `stderr` or per-turn `stderr` byte-offset slices captured
after obtaining the active child and clamped to the 8 KiB ring buffer;
unmatched ACP JSON-RPC errors also check per-turn `stderr` regexes before
falling back to `protocol_error`):

| Condition | `error_code` | `usage` | `hint` |
| --- | --- | --- | --- |
| Bad input, mismatched cached `cwd`, bad `thought_level`, session setup RPC `-32602`, `session/load` `-32002` or not-found | `invalid_request` | `null` | Fix the named parameter or omit `session_id`. |
| Spawn `ENOENT` | `agy_missing` | `null` | Install `agy` and ensure it is on `PATH`. |
| ACP error or anchored unauthenticated `stderr` match | `agy_unauthenticated` | `null` | Run `agy` interactively to complete Google OAuth. |
| Disallowed (`claude-*`), unknown model, or zero live Gemini models | `model_not_found` | `null` | Pass `hydrogen`, `neon`, `carbon`, `orchestrator`, or a live Gemini ID; the message lists the live IDs. |
| `json_schema` set and the reply is not valid JSON or fails validation | `schema_mismatch` | present; the error also carries `tool_errors`, `warnings`, and `tool_calls` as a success does | Follow up with session_id asking for JSON only. |
| Overlapping `agy_run` on active `session_id` | `session_busy` | `null` | Wait for the active turn or omit `session_id`. |
| ACP error or anchored rate-limit/quota `stderr` match | `quota_exhausted` | `null` | Wait for quota reset or lower `thought_level`. |
| `timeout_ms` elapsed | `timeout` | partial/`null` | Increase `timeout_ms` or narrow the prompt scope; `partial_response` holds the reply so far. |
| Bad `AGY_SUBAGENT_ACP_CMD`, non-`ENOENT` spawn error, EOF, `initialize`/prompt `-32602`, >4 MiB line/reply | `protocol_error` | `null` | Check `AGY_SUBAGENT_LOG_FILE` and `agy --version`. |

On MCP `notifications/cancelled`, `@modelcontextprotocol/sdk` suppresses sending
a wire reply because the request signal is aborted; `AcpRunner` logs
`error_code: "cancelled"` to `AGY_SUBAGENT_LOG_FILE`. `protocol_error.message`
includes the bounded `stderr` tail when available.

### Session Concurrency, Recovery, and Sibling-Safe Cancellation

* **Retired-child lifecycle:** `AcpRunner` holds one active child connection
  and a set of retiring child connections so slow siblings never block new
  unrelated calls behind head-of-line queues. Each child connection owns its
  subprocess, startup handshake promise, active turn counter, retired and
  closing flags, closed promise, stderr ring buffer, and process-tree kill
  escalation.
* **Overlap fast-fail & shared spawn:** `run()` fails immediately when
  shutting down, then checks and claims `activeSessions` synchronously
  (`session_busy` if already active; Turn 1 also registers its `sessionId` into
  `activeSessions` once `session/new` resolves, before `session/prompt`). It
  acquires the active child (creating one lazily if none is open or non-closing),
  registers as an active caller before awaiting the handshake, and propagates
  shared startup failures directly to every attached waiter (no duplicate
  spawn). If a pre-ready waiter aborts and no active callers remain, it detaches
  the child from active use and kills it immediately.
* **Crash recovery:** `sessions` is a plain `Map` storing each session's
  normalized `cwd`, `taskType`, `model`, `thoughtLevel`,
  `supportedThoughtLevels`, and owning connection. Whenever a session's owning
  connection differs from the active child (crash or retired child), and that
  prior connection is actively `closing`, `AcpRunner` awaits its close (capped
  at `3000 ms` above the `2000 ms` `SIGKILL` escalation, raced against the
  turn's `signal` and `timeout_ms`; failing with `protocol_error` if an
  unkillable child never closes) so `session/load` never overlaps a dying
  child. It then calls `session/load` with `session?.cwd ??
  path.resolve(input.cwd ?? process.cwd())`, classifies auth/quota errors
  before matching `-32002`/`-32602`/not-found to `invalid_request` (evicting
  any cached `SessionRecord` and returning `session_id: null`), drops replay
  updates, and applies follow-up precedence. Not-found matches the RPC error
  only: `stderr` alone no longer yields it. A child crash during `session/load`
  is a `protocol_error` and keeps the session.
* **Sibling-safe teardown & `shutdown()`:** Spontaneous child `'exit'` (and
  spawn `'error'`) clears the active child reference and marks it `closing`,
  while error classification waits for `'close'` so buffered `stderr` drains
  first. On abort, `timeout_ms`, or >4 MiB reply overflow:
  * While waiting on a closing child or a shared startup handshake (with
    remaining waiters), decrement the caller count, release `activeSessions`,
    and return immediately without `session/cancel` or retiring/killing the
    child.
  * During `session/load` or `session/set_config_option`, retire and kill (or
    detach if siblings remain) immediately with `0 ms` grace.
  * While `session/prompt` is in flight, send `session/cancel`, wait up to
    `AGY_SUBAGENT_CANCEL_GRACE_MS` (default `5000`), and if unresponsive retire
    the child: when no active callers remain, mark `closing`, release
    `activeSessions`, and kill immediately; when healthy siblings remain, keep
    `session_id` in `activeSessions` until its orphaned RPC settles or the
    child closes, and auto-kill when its last sibling finishes.
  `AcpRunner.shutdown()` rejects new calls, deduplicates close/signal triggers,
  and kills the active child plus all retiring children (shortening pending
  escalation timers to `<= 1000 ms`, bounded `<= 1.5 s` total wait) before
  `src/server.ts` exits `0`.

## Alternatives Considered

### Alternative A: Plain CLI Wrapper (`agy --print` bash bridge)

* **Pros:** Zero bundle build; shell-only scripts.
* **Cons:** Cold start on every call, no warm prompt cache, no token usage
  counts, and no native mid-turn cancel.
* **Reason for Rejection:** Loses warm multi-turn sessions, telemetry, and MCP
  subagent ergonomics.

### Alternative B: Generic MCP-to-ACP Bridges (`mcacp`, `mcp-acp-bridge`)

* **Pros:** Zero custom server code.
* **Cons:** Live probe of `mcacp@0.1.2` showed 24 tools (~3,225 schema
  tokens/turn), polling ceremony, and zero model or effort tools;
  `mcp-acp-bridge` requires 7-tool polling with no Gemini routing.
* **Reason for Rejection:** Too heavy for Claude Code context and lacks Gemini
  routing.

### Alternative C: Headless `agy --output-format stream-json`

* **Pros:** Avoids the ACP handshake.
* **Cons:** No live `availableModels` discovery, no `session/set_config_option`,
  and no protocol-level `session/cancel` or `session/request_permission`.
* **Reason for Rejection:** ACP provides native session, model, and cancel
  primitives.

### Alternative D: Rust Binary + GitHub Releases Bootstrap Launcher

* **Pros:** ~6 MB idle RAM vs. ~25–35 MB for Node.js.
* **Cons:** Requires a POSIX downloader, SHA256 checksum manifest, 4-target
  cross-compilation CI, and two-tag release workflow, even though Node.js is
  already installed for Claude Code.
* **Reason for Rejection:** One committed `dist/server.cjs` bundle gives
  zero-friction offline `claude plugin install` with far less maintenance.

### Alternative E: `@agentclientprotocol/sdk` Package

* **Pros:** Upstream TypeScript types for the ACP schema.
* **Cons:** Extra dependency churn for 6 straightforward JSON-RPC methods, 1
  inbound notification, and 1 inbound request.
* **Reason for Rejection:** Direct NDJSON over Node child stdio keeps
  dependencies to `@modelcontextprotocol/sdk` and `zod` only.

### Alternative F: `agy_cancel`, `--process-per-session`, and Idle Reaper

* **Pros:** Explicit cancel tool, per-session OS isolation, idle memory reap.
* **Cons:** Synchronous `agy_run` blocks calling `agy_cancel`; live probe
  proved one `agy acp --sandbox` runs parallel sessions concurrently; idle
  eviction discards warm prompt caches without proven memory pressure.
* **Reason for Rejection:** Single `agy_run` tool, one multiplexed child tied
  to `stdin` EOF, and `session/load` on crash only.

### Alternative G: `--gemini-dir` Hooks, `--json-schema`, and Extra Inputs

* **Pros:** Hard workspace write blocking, schema-constrained text, extra flags.
* **Cons:** Couples to `~/.gemini/` layout; `additional_dirs` added schema
  weight without distinct value. `--json-schema` is a print-mode flag, and
  `agy acp` exposes no schema mechanism.
* **Reason for Rejection:** Lean path with opt-in `deny_exec`, static concise
  hint, and 3-way `task_type`. `digest` and `json_schema` were later adopted
  as a prompt contract plus server-side Ajv validation, because `agy acp`
  offers no other way to enforce them.

## Risks & Mitigations

* **Prompt injection or unwanted edits under `allow_once`:** Disclose
  workspace-edit, shell, and MCP powers plainly in `README.md`, `SKILL.md`, and
  `agy_run`; support `AGY_SUBAGENT_DENY_READONLY_EXEC=1` and per-call
  `deny_exec` to reject `execute` permission callbacks.
* **Shared-child blast radius and `stderr` cross-talk:** Never force-kill
  healthy siblings; retire unresponsive children so new calls move to a fresh
  child; prefer ACP JSON-RPC errors over shared `stderr` on concurrent turns;
  note parallel fan-out increases `HTTP 429` (`quota_exhausted`) burst risk.
* **Upstream `agy acp` wire drift:** Gate `_meta.antigravity.systemPrompt` on
  `initialize` capabilities, ignore unknown JSON fields, surface
  `protocol_error` with `stderr` tail, and run a pre-release live smoke test.
* **Memory growth on long sessions:** Cap NDJSON line buffer and turn text at
  4 MiB (`Buffer.byteLength`), `stderr` ring buffer at 8 KiB, and per-turn
  tracked `tool_calls` at 1,000 entries.
* **Committed `dist/server.cjs` drift:** `.github/workflows/ci.yml` enforces
  `npm run build && git diff --exit-code dist/server.cjs`.

## Non-Functional Requirements

* **Security & Privacy:** Never write prompt text or credentials to
  `AGY_SUBAGENT_LOG_FILE`. Reject non-Gemini models before ACP execution.
* **Performance & Latency:** ~200 MCP schema tokens/turn, instant local
  `node dist/server.cjs` startup, warm prompt caching, async `stderr` drain,
  and throttled progress notifications.
* **Configuration & Observability:** `AGY_SUBAGENT_ACP_CMD` accepts a JSON
  string array when overridden (treating whitespace-only values as unset;
  default `["agy", "acp", "--sandbox"]`). `AGY_SUBAGENT_DENY_READONLY_EXEC=1`
  enables read-only `execute` rejection by default.
  `AGY_SUBAGENT_CANCEL_GRACE_MS` (default `5000`) tunes cancel escalation
  (falling back to `5000` on non-positive or `NaN` values). Opt-in
  `AGY_SUBAGENT_LOG_FILE` (ignoring whitespace-only values) appends JSONL
  records synchronously (ignoring write errors) with keys `ts` (ISO-8601 UTC),
  `event` in `spawn`/`turn_start`/`turn_end`/`cancel`/`kill`/`shutdown`/`crash`
  (every turn writes a `turn_end`, including a `schema_mismatch` turn),
  `session_id`, `pid`, `duration_ms`, and `error_code` (`null` for
  inapplicable keys; recording `"cancelled"`, `"timeout"`, or `"protocol_error"`
  on both `cancel` and `turn_end`).

## Detailed Implementation Plan

### Phase 1: Project Scaffold & Routing Rules

* **Check:** `npm run typecheck && npx tsx --test tests/routing.test.ts`

#### 1. `package.json` & `package-lock.json` (Create)

* **Type / Scope:** Node ESM package manifest (`"type": "module"`,
  `"engines": {"node": ">=20"}`) and lockfile (`npm install`).
* **Proposed Changes:** Runtime deps `@modelcontextprotocol/sdk: ^1.32.2`,
  `zod: ^4.6.7`; devDeps `esbuild: ^0.28.2`, `typescript: ^7.0.2`,
  `tsx: ^4.23.15`, `@types/node: ^20.0.0`. Scripts:
  * `typecheck`: `tsc --noEmit`
  * `build`: `esbuild src/server.ts --bundle --platform=node --format=cjs
    --target=node20 --outfile=dist/server.cjs`
  * `pretest`: `npm run build`
  * `test`: `tsx --test tests/routing.test.ts tests/e2e.test.ts`
  * `ci`: `npm run typecheck && npm test`

#### 2. `tsconfig.json` (Create)

* **Type / Scope:** TypeScript compiler config (`target: "ES2023"`,
  `lib: ["ES2023"]`, `module: "NodeNext"`, `strict: true`, `noEmit: true`,
  `skipLibCheck: true`, `"types": ["node"]`, `"include": ["src/**/*.ts",
  "tests/**/*.ts"]`, `.js` suffixes on relative TS imports).
* **Proposed Changes:** Type-check `src/` and `tests/` without emitting `.js`
  files outside `dist/server.cjs`.

#### 3. `src/routing.ts` (Create)

* **Type / Scope:** Routing-rules module (no state; reads `process.env` and
  `process.cwd()`).
* **Proposed Changes:** Define request/response/error types, `validateRequest`
  (`path.isAbsolute(cwd)`), `parseAcpCmd` (JSON string array or default
  `["agy", "acp", "--sandbox"]`), `^gemini-` filter, alias map, 3-way
  `task_type` ladder, unified `thought_level` resolver, follow-up precedence,
  Turn-1 hints, and anchored ACP/stderr error classifier
  (`/\bUNAUTHENTICATED\b|\bnot authenticated\b|\blogin required\b/i`,
  `/\bRESOURCE_EXHAUSTED\b|\bHTTP\s*429\b|\bquota exceeded\b/i`, and
  `/\bnot found\b|\bunknown session\b/i`).

#### 4. `tests/routing.test.ts` (Create)

* **Type / Scope:** Unit test suite for `src/routing.ts`.
* **Proposed Changes:** Test `^gemini-` rejection of `claude-*`, alias and
  ladder resolution, unified `thought_level` validation, follow-up precedence,
  `parseAcpCmd`, `validateRequest` rules (`cwd`, `timeout_ms >
  2_147_483_647`), and anchored error classification.

### Phase 2: Deep ACP Runner

* **Check:** `npm run typecheck`

#### 5. `src/acp.ts` (Create)

* **Type / Scope:** Deep `AcpRunner` module owning all session and ACP
  subprocess invariants behind `run()` and `shutdown()`.
* **Proposed Changes:** Implement `ChildConn` (`activeChild` +
  `retiringChildren`, `readyPromise` with no-op `.catch(() => {})`,
  `activeCount`, `retired`, `closing`, `closedPromise` resolving on `'close'`
  or pre-`'spawn'` `'error'`, per-conn `liveModels`), spawn (`detached:
  process.platform !== "win32"`, `windowsHide: true`, await `'spawn'` before
  `initialize`, guard `child.stdin.on("error", ...)`), clearing `if
  (this.activeChild === conn) this.activeChild = null` on `'exit'` / `'error'` /
  retire, `kill(escalationMs = 2000)` (checking `typeof pid === "number" && pid
  > 0`, Unix `process.kill(-pid, signal)` fallback `child.kill(signal)`, Windows
  `taskkill /pid <pid> /T /F` fallback `child.kill()`, `.unref()`'d timer
  cleared and `ESRCH` ignored on `'close'`), Turn-1/Turn-2 `activeSessions`
  guards, `session/load` `closing` wait (`<= 3000 ms`) + replay drop, Turn-2
  clear-`conn` on partial config failure, `session/request_permission`
  correlation by `option.kind`, incremental 4 MiB line/reply caps, 8 KiB
  `stderr` ring buffer with `'close'` drain, `shutdown()`, and
  `fs.appendFileSync` `AGY_SUBAGENT_LOG_FILE`.

### Phase 3: MCP Adapter, Bundle & E2E Tests

* **Check:** `npm run build && npm test`

#### 6. `src/server.ts` (Create)

* **Type / Scope:** Thin MCP stdio adapter and entry point.
* **Proposed Changes:** Register `agy_run` on `McpServer` (`StdioServerTransport`)
  with structural `zod` schema and capability disclosure (workspace edits,
  sandboxed shell, external MCP tools), wire `signal` and `0`-safe leading-edge
  throttled `onProgress` (clearing timers and swallowing send errors) to
  `AcpRunner.run()`, serialize JSON into `content[0].text`, log non-fatal
  errors via `server.server.onerror` (preserving any existing handler), and
  wire `process.stdin` (`'end'`, `'close'`, `'error'`), `process.stdout`
  `'error'` (`EPIPE`), `server.server.onclose` (preserving any existing
  handler), `SIGINT`, and `SIGTERM` to `runner.shutdown()` and `process.exit(0)`.

#### 7. `dist/server.cjs` (Create)

* **Type / Scope:** Committed CommonJS bundle artifact.
* **Proposed Changes:** Built via `npm run build` (`esbuild --format=cjs`) so
  `.mcp.json` runs offline with zero `node_modules`.

#### 8. `tests/fake-acp.mjs` (Create)

* **Type / Scope:** Deterministic fake ACP stdio adapter for CI tests.
* **Proposed Changes:** Emits `initialize`, `session/new`, `session/load`
  (supporting cross-crash session IDs, replayed history updates, and
  `currentValue`), `session/set_config_option`, streaming chunks/usage,
  permission callbacks, simulated crashes, cancel hangs, quota/auth errors, and
  4 MiB reply/line overflows.

#### 9. `tests/e2e.test.ts` (Create)

* **Type / Scope:** Full MCP-to-fake-ACP stdio integration suite.
* **Proposed Changes:** Drive `dist/server.cjs` using `Client`
  (`@modelcontextprotocol/sdk/client/index.js`) and `StdioClientTransport`
  (`@modelcontextprotocol/sdk/client/stdio.js`) with `AGY_SUBAGENT_ACP_CMD`
  set to `JSON.stringify([process.execPath, fakeAcpPath])` and
  `AGY_SUBAGENT_CANCEL_GRACE_MS=200`, covering CUJs 1–5 (including client abort
  -> `session/cancel` -> `AGY_SUBAGENT_LOG_FILE` `cancelled` entry -> healthy
  sibling completion, custom-`cwd` cold `session/load`, and all 8 reachable
  MCP error codes).

### Phase 4: Claude Code Plugin Manifest & Routing Skill

* **Check:** `claude plugin validate . && rumdl check
  skills/agy-subagent/SKILL.md`

#### 10. `.claude-plugin/plugin.json` & `.claude-plugin/marketplace.json` (Create)

* **Type / Scope:** Claude Code plugin and standalone GitHub marketplace
  manifests.
* **Proposed Changes:** In `plugin.json`, set `name: "agy-subagent"`,
  `version` (the `package.json` version), `description`,
  `author: {"name": "Dennis Alexis Valin Dittrich"}`, `license: "MIT"`,
  `keywords`, and `skills:
  ["./skills/agy-subagent"]`. In `marketplace.json`, set `name:
  "agy-subagent"`, `owner: {"name": "Dennis Alexis Valin Dittrich"}`, and
  `plugins: [{"name": "agy-subagent", "source": "./"}]`.

#### 11. `.claude-plugin/plugin.json` `mcpServers` (Create)

* **Type / Scope:** Claude Code MCP server configuration, inline in the
  manifest. A root `.mcp.json` is not used: Claude Code also reads it as
  project config inside this repo, where `${CLAUDE_PLUGIN_ROOT}` is unset.
* **Proposed Changes:** Declare `"agy-subagent"` under top-level `"mcpServers"`
  with `"command": "node"` and `"args":
  ["${CLAUDE_PLUGIN_ROOT}/dist/server.cjs"]`.

#### 12. `skills/agy-subagent/SKILL.md` (Create)

* **Type / Scope:** Routing-only skill (<35 lines).
* **Proposed Changes:** Explain when to call `agy_run` vs. native
  `WebSearch`/`Read`, how to reuse `session_id`, and that `agy_run` can edit
  files, run sandboxed shell commands, and call external MCP tools.

### Phase 5: CI & Repository Documentation

* **Check:** `npm run ci && rumdl check README.md
  skills/agy-subagent/SKILL.md`

#### 13. `.github/workflows/ci.yml` (Create)

* **Type / Scope:** GitHub Actions CI workflow.
* **Proposed Changes:** Run `npm ci`, `npm run ci`, `git diff --exit-code
  dist/server.cjs`, install `rumdl` and run `rumdl check README.md
  skills/agy-subagent/SKILL.md`, and run `claude plugin validate .` (when CLI
  is installed).

#### 14. `README.md` (Create)

* **Type / Scope:** Public documentation.
* **Proposed Changes:** Document install, prerequisites (`node >= 20`, `agy`),
  workspace/shell/MCP capabilities, `AGY_SUBAGENT_*` env vars, and development
  build steps.

#### 15. `LICENSE` (Create)

* **Type / Scope:** MIT license file.
* **Proposed Changes:** Standard MIT license text.

#### 16. `.gitignore` (Create)

* **Type / Scope:** Git ignore rules.
* **Proposed Changes:** Ignore `node_modules/` and `.beads/` local state while
  keeping `dist/server.cjs` tracked.

## Verification Plan

* **Type-check, Build & Tests:** `npm run ci && git diff --exit-code
  dist/server.cjs`
* **Static Analysis & Linting:** `rumdl check README.md
  skills/agy-subagent/SKILL.md`
* **Plugin Validation:** `claude plugin validate .`
* **Manual Live Smoke Test (pre-release):** Run `node dist/server.cjs` against
  live `agy acp --sandbox` for one cold turn, one warm follow-up, and one
  `search_web` call.

--------------------------------------------------------------------------------

Drafted with EGM.
