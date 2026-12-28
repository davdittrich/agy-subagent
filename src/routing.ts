import path from "node:path";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

export type TaskType = "search" | "review" | "code";
export type ThoughtLevel = "low" | "medium" | "high" | "xhigh";

export type ErrorCode =
  | "invalid_request"
  | "agy_missing"
  | "agy_unauthenticated"
  | "model_not_found"
  | "session_busy"
  | "quota_exhausted"
  | "timeout"
  | "protocol_error"
  | "schema_mismatch";

export interface ValidatedRequest {
  prompt: string;
  sessionId?: string;
  taskTypeExplicit?: TaskType;
  effectiveTaskTypeDefault: TaskType;
  model?: string;
  thoughtLevel?: ThoughtLevel;
  cwdExplicit?: string;
  cwdNormalized: string;
  verbose: boolean;
  denyExec?: boolean;
  timeoutMs?: number;
  digest: boolean;
  skills?: string[];
  json?: {
    schema: Record<string, unknown>;
    validate: (input: unknown) => { valid: boolean; errorMessage?: string };
  };
}

export interface ToolCallSummary {
  kind?: string;
  title?: string;
  status?: string;
}

export interface ToolError {
  tool: string;
  error: string;
  count: number;
}

export interface AgyRunSuccess {
  session_id: string;
  model: string;
  thought_level: string | null;
  response: string;
  tool_calls_count: number;
  tool_calls?: ToolCallSummary[];
  tool_errors?: ToolError[];
  warnings?: string[];
  structured_output?: unknown;
  usage: Record<string, unknown> | null;
  duration_ms: number;
  stop_reason: string;
}

export interface AgyRunError {
  error_code: ErrorCode;
  message: string;
  hint: string;
  session_id: string | null;
  usage: Record<string, unknown> | null;
  duration_ms: number;
  partial_response?: string;
  tool_calls?: ToolCallSummary[];
  tool_errors?: ToolError[];
  warnings?: string[];
}

export const ERROR_HINTS: Record<ErrorCode, string> = {
  invalid_request: "Fix the named parameter or omit session_id.",
  agy_missing: "Install agy and ensure it is on PATH.",
  agy_unauthenticated: "Run agy interactively to complete Google OAuth.",
  model_not_found:
    "Pass hydrogen, neon, carbon, orchestrator, or a live Gemini ID.",
  session_busy: "Wait for the active turn or omit session_id.",
  quota_exhausted: "Wait for quota reset or lower thought_level.",
  timeout: "Increase timeout_ms or narrow the prompt scope; partial_response holds the reply so far.",
  protocol_error: "Check AGY_SUBAGENT_LOG_FILE and agy --version.",
  schema_mismatch: "Follow up with session_id asking for JSON only.",
};

const DIGEST_CONTRACT =
  "\n\n---\nOUTPUT CONTRACT (digest): Return ONLY a compressed digest — key findings, decisions, and file:line references. Do NOT echo file contents or restate the input. Omit preamble and narration.\n";

const SKILL_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;

// One or more names, separated by spaces or commas, also as typed (/name, $name).
export function parseSkills(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/).filter(Boolean).map((name) => name.replace(/^[/$]/, "")))];
}

export function resolveSkills(
  requested: string[] | undefined,
  envReviewSkill: string | undefined,
  effectiveTaskType: TaskType | null,
): string[] {
  // A bad name in the setting stays in the list, so that it is reported as not found.
  return requested ?? (effectiveTaskType === "review" ? parseSkills(envReviewSkill ?? "") : []);
}

export function appendSkillContract(prompt: string, skills: string[]): string {
  if (!skills.length) return prompt;
  const names = skills.map((skill) => `\`${skill}\``).join(", ");
  return (
    prompt +
    `\n\n---\nSKILL: Follow these installed skills of yours for this task, in this order: ${names}. Before any work, read the SKILL.md of each and any file it points to; resolve relative paths against that skill's directory. If you lack any of them, reply SKILL_NOT_FOUND with every missing name and stop.`
  );
}

export function appendOutputContract(
  prompt: string,
  digest: boolean,
  jsonSchema?: Record<string, unknown>,
): string {
  let out = digest ? prompt + DIGEST_CONTRACT : prompt;
  if (jsonSchema) {
    out +=
      "\n\n---\nOUTPUT CONTRACT (json): Return ONLY one JSON value that validates against this JSON Schema. No prose, no code fence.\n" +
      JSON.stringify(jsonSchema);
  }
  return out;
}

export function parseJsonReply(text: string): unknown | undefined {
  const t = text.trim().replace(/^```json\s*\n?([\s\S]*?)\n?```$/, "$1");
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

export function checkJsonReply(
  text: string,
  validate: NonNullable<ValidatedRequest["json"]>["validate"],
): { ok: true; value: unknown } | { ok: false; message: string } {
  const value = parseJsonReply(text);
  const check = value === undefined ? undefined : validate(value);
  if (check?.valid) return { ok: true, value };
  return {
    ok: false,
    message: `${check ? check.errorMessage : "reply is not JSON"}; reply starts: ${text.slice(0, 200)}`,
  };
}

const VALID_TASK_TYPES = new Set<string>(["search", "review", "code"]);
const VALID_THOUGHT_LEVELS = new Set<string>(["low", "medium", "high", "xhigh"]);
const MAX_TIMEOUT_MS = 2_147_483_647;

const ALIAS_MAP: Record<string, readonly string[]> = {
  hydrogen: ["gemini-4-hydrogen"],
  neon: ["gemini-4-neon"],
  carbon: ["gemini-4-carbon"],
  orchestrator: ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"],
};

const MODEL_LADDER: readonly string[] = [
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
];

const DEFAULT_THOUGHT: Record<TaskType, ThoughtLevel> = {
  search: "medium",
  review: "high",
  code: "medium",
};

const RE_UNAUTHENTICATED =
  /\bUNAUTHENTICATED\b|\bnot authenticated\b|\blogin required\b/i;
const RE_QUOTA_EXHAUSTED =
  /\bRESOURCE_EXHAUSTED\b|\bHTTP\s*429\b|\bquota exceeded\b/i;
const RE_NOT_FOUND = /\bnot found\b|\bunknown session\b/i;

function invalidError(message: string): { ok: false; error: AgyRunError } {
  return {
    ok: false,
    error: {
      error_code: "invalid_request",
      message,
      hint: ERROR_HINTS.invalid_request,
      session_id: null,
      usage: null,
      duration_ms: 0,
    },
  };
}

export function validateRequest(
  raw: unknown,
): { ok: true; value: ValidatedRequest } | { ok: false; error: AgyRunError } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return invalidError("Request arguments must be an object.");
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.prompt !== "string" || obj.prompt.trim().length === 0) {
    return invalidError("prompt must be a non-empty string.");
  }

  let sessionId: string | undefined;
  if (obj.session_id !== undefined) {
    if (
      typeof obj.session_id !== "string" ||
      obj.session_id.trim().length === 0
    ) {
      return invalidError("session_id must be a non-empty string when set.");
    }
    sessionId = obj.session_id;
  }

  let taskTypeExplicit: TaskType | undefined;
  if (obj.task_type !== undefined) {
    if (
      typeof obj.task_type !== "string" ||
      !VALID_TASK_TYPES.has(obj.task_type)
    ) {
      return invalidError("task_type must be one of: search, review, code.");
    }
    taskTypeExplicit = obj.task_type as TaskType;
  }

  let model: string | undefined;
  if (obj.model !== undefined) {
    if (typeof obj.model !== "string" || obj.model.trim().length === 0) {
      return invalidError("model must be a non-empty string when set.");
    }
    model = obj.model.trim();
  }

  let thoughtLevel: ThoughtLevel | undefined;
  if (obj.thought_level !== undefined) {
    if (
      typeof obj.thought_level !== "string" ||
      !VALID_THOUGHT_LEVELS.has(obj.thought_level)
    ) {
      return invalidError(
        "thought_level must be one of: low, medium, high, xhigh.",
      );
    }
    thoughtLevel = obj.thought_level as ThoughtLevel;
  }

  let cwdExplicit: string | undefined;
  if (obj.cwd !== undefined) {
    if (
      typeof obj.cwd !== "string" ||
      obj.cwd.trim().length === 0 ||
      !path.isAbsolute(obj.cwd)
    ) {
      return invalidError("cwd must be a non-empty absolute path when set.");
    }
    cwdExplicit = path.resolve(obj.cwd);
  }

  if (obj.verbose !== undefined && typeof obj.verbose !== "boolean") {
    return invalidError("verbose must be a boolean when set.");
  }
  if (obj.deny_exec !== undefined && typeof obj.deny_exec !== "boolean") {
    return invalidError("deny_exec must be a boolean when set.");
  }
  if (obj.digest !== undefined && typeof obj.digest !== "boolean") {
    return invalidError("digest must be a boolean when set.");
  }
  const skills = typeof obj.skill === "string" ? parseSkills(obj.skill) : undefined;
  if (obj.skill !== undefined && !(skills?.length && skills.every((name) => SKILL_NAME.test(name)))) {
    return invalidError("skill must hold one or more names of [A-Za-z0-9_.:-], 1-100 characters each, when set.");
  }

  let json: ValidatedRequest["json"];
  if (obj.json_schema !== undefined) {
    if (
      typeof obj.json_schema !== "object" ||
      obj.json_schema === null ||
      Array.isArray(obj.json_schema)
    ) {
      return invalidError("json_schema must be an object when set.");
    }
    const schema = obj.json_schema as Record<string, unknown>;
    try {
      json = { schema, validate: new AjvJsonSchemaValidator().getValidator(schema) };
    } catch (e) {
      return invalidError(
        `json_schema is not a valid JSON Schema: ${(e as Error).message}`,
      );
    }
  }

  let timeoutMs: number | undefined;
  if (obj.timeout_ms !== undefined) {
    if (
      typeof obj.timeout_ms !== "number" ||
      !Number.isInteger(obj.timeout_ms) ||
      obj.timeout_ms < 1 ||
      obj.timeout_ms > MAX_TIMEOUT_MS
    ) {
      return invalidError(
        `timeout_ms must be an integer between 1 and ${MAX_TIMEOUT_MS}.`,
      );
    }
    timeoutMs = obj.timeout_ms;
  }

  return {
    ok: true,
    value: {
      prompt: obj.prompt,
      sessionId,
      taskTypeExplicit,
      effectiveTaskTypeDefault: taskTypeExplicit ?? "code",
      model,
      thoughtLevel,
      cwdExplicit,
      cwdNormalized: cwdExplicit ?? path.resolve(process.cwd()),
      verbose: obj.verbose ?? false,
      denyExec: obj.deny_exec,
      timeoutMs,
      digest: obj.digest ?? false,
      skills,
      json,
    },
  };
}

const isDefaultCmd = (raw: string | undefined): boolean =>
  raw === undefined || raw.trim().length === 0;

export function parseAcpCmd(
  raw: string | undefined,
): { ok: true; cmd: string[] } | { ok: false; message: string } {
  if (isDefaultCmd(raw)) {
    return { ok: true, cmd: ["agy", "acp", "--sandbox"] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw!);
  } catch {
    return {
      ok: false,
      message: "AGY_SUBAGENT_ACP_CMD must be a valid JSON string array.",
    };
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    return {
      ok: false,
      message:
        "AGY_SUBAGENT_ACP_CMD must be a non-empty JSON array of non-empty strings.",
    };
  }
  return { ok: true, cmd: parsed };
}

function unescapeMountPath(p: string): string {
  return p.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
}

// agy's sandbox helper cannot bind-mount an autofs mount (e.g. a systemd automount of a
// network share at /media); it dies with "sbox: mount /media: operation not permitted".
export function autofsTopLevelMounts(mountinfo: string): string[] {
  const out = new Set<string>();
  for (const line of mountinfo.split("\n")) {
    const sep = line.indexOf(" - ");
    if (sep < 0) continue;
    const mountPoint = line.slice(0, sep).split(" ")[4];
    const fsType = line.slice(sep + 3).split(" ")[0];
    if (fsType !== "autofs" || mountPoint === undefined) continue;
    const mp = unescapeMountPath(mountPoint);
    if (/^\/[^/]+$/.test(mp)) out.add(mp);
  }
  return [...out];
}

export const isUnder = (p: string, m: string): boolean => p === m || p.startsWith(`${m}/`);
// True when a child that hides these mounts cannot see cwd.
export const hidesCwd = (hidden: readonly string[], cwd: string): boolean =>
  hidden.some((m) => isUnder(cwd, m));

// Like parseAcpCmd, but a default command (no AGY_SUBAGENT_ACP_CMD) is wrapped in a private
// mount namespace that hides each top-level autofs mount. --sandbox stays on. The host reads are
// thunks so a user-set command costs nothing; `keep` lists paths (session cwd, HOME) whose mount
// must stay visible, because hiding it would remove them.
export function resolveAcpCmd(
  raw: string | undefined,
  readMountinfo: () => string,
  canWrap: () => boolean,
  keep: readonly string[],
): { ok: true; cmd: string[]; hidden: string[] } | { ok: false; message: string } {
  const parsed = parseAcpCmd(raw);
  if (!parsed.ok) return parsed;
  if (!isDefaultCmd(raw)) return { ...parsed, hidden: [] };
  const mounts = autofsTopLevelMounts(readMountinfo()).filter(
    (m) => !keep.some((k) => isUnder(k, m)),
  );
  if (mounts.length === 0 || !canWrap()) return { ...parsed, hidden: [] };
  return {
    ok: true,
    hidden: mounts,
    cmd: [
      "bwrap", "--bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc",
      "--die-with-parent", ...mounts.flatMap((m) => ["--tmpfs", m]), ...parsed.cmd,
    ],
  };
}

// A failure text starts the output after agy's per-call "Created At:" / "Completed At:" lines;
// the same words inside a command's own stdout are no failure.
const RE_TOOL_FAILURE =
  /^(?:(?:Created|Completed) At:[^\n]*\n)*((?:Command failed to run|Tool call denied by pre-tool hook|Encountered error in tool execution):[^\n]*)/;
const RE_STAMP = /^(?:Created|Completed) At:/;
const MAX_TOOL_ERROR_CHARS = 300;

// agy reports a sandbox failure as a tool call with status "completed" and the failure only in
// rawOutput.output; the output also carries per-call timestamps, so only the failure line is kept.
// `knownTool` is the name an earlier update of the same call carried.
export function toolFailure(
  update: Record<string, unknown>,
  knownTool?: string,
): { tool: string; error: string } | null {
  const raw = update.rawOutput as { output?: unknown } | null | undefined;
  const output = typeof raw?.output === "string" ? raw.output : "";
  const line =
    output.match(RE_TOOL_FAILURE)?.[1] ??
    (update.status === "failed"
      ? (output.split("\n").find((l) => l.trim() && !RE_STAMP.test(l)) ?? "failed")
      : null);
  if (line === null) return null;
  const tool =
    typeof update.name === "string"
      ? update.name
      : (knownTool ?? (typeof update.kind === "string" ? update.kind : "tool"));
  return { tool, error: line.trim().slice(0, MAX_TOOL_ERROR_CHARS) };
}

export function summarizeToolErrors(
  failures: Iterable<{ tool: string; error: string }>,
): ToolError[] {
  const byKey = new Map<string, ToolError>();
  for (const f of failures) {
    const key = `${f.tool}\0${f.error}`;
    const seen = byKey.get(key);
    if (seen) seen.count += 1;
    else byKey.set(key, { tool: f.tool, error: f.error, count: 1 });
  }
  return [...byKey.values()];
}

const KNOWN_CAUSES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /connecting to sandbox server|sbox: mount/,
    "agy's sandbox could not start, so its shell commands failed. A common cause on Linux is a top-level autofs mount (see findmnt): install bubblewrap (bwrap) and this server hides such mounts, or wrap the agy command yourself with AGY_SUBAGENT_ACP_CMD. See the README section \"Sandbox failures\".",
  ],
  [
    /denied by (?:a )?pre-tool hook/,
    "A pre-tool hook denied a tool call. Check the hooks of the plugins that agy imports.",
  ],
];

export function warningsFor(errors: readonly ToolError[]): string[] {
  return KNOWN_CAUSES.filter(([re]) => errors.some((e) => re.test(e.error))).map(([, msg]) => msg);
}

const DENY_EXEC_NOT_ENFORCED =
  "deny_exec was not enforced: agy ran a command without asking. agy skips permission requests when toolPermission is always-proceed; set request-review or strict in agy's settings.json, or wrap the child with a read-only sandbox via AGY_SUBAGENT_ACP_CMD.";

export type TurnReport = Pick<AgyRunSuccess, "tool_calls" | "tool_errors" | "warnings">;

// A refused permission request is otherwise invisible in the result. Names are tool identifiers or ACP kinds.
export function refusalWarning(names: readonly string[]): string {
  const shown = names.slice(0, 10).map((n) => n.slice(0, 100)).join(", ");
  const more = names.length > 10 ? ` +${names.length - 10} more` : "";
  return `Refused a permission request for: ${shown}${more}. agy may have skipped that call.`;
}

/** Per-turn report shared by the success result and the errors after a turn starts. */
export function turnReport(
  turn: {
    denyExec: boolean;
    ranUnaskedExec: boolean;
    toolCalls: Iterable<ToolCallSummary>;
    toolErrors: Iterable<{ tool: string; error: string }>;
    refused?: Iterable<string>;
  },
  verbose: boolean,
): TurnReport {
  const report: TurnReport = {};
  if (verbose) report.tool_calls = Array.from(turn.toolCalls);
  const toolErrors = summarizeToolErrors(turn.toolErrors);
  const warnings = warningsFor(toolErrors);
  if (turn.denyExec && turn.ranUnaskedExec) warnings.push(DENY_EXEC_NOT_ENFORCED);
  const refused = Array.from(turn.refused ?? []);
  if (refused.length > 0) warnings.push(refusalWarning(refused));
  if (toolErrors.length > 0) report.tool_errors = toolErrors;
  if (warnings.length > 0) report.warnings = warnings;
  return report;
}

export function parseCancelGraceMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) return 5000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 5000;
  return Math.floor(n);
}

export function isGeminiModel(modelId: string): boolean {
  return modelId.startsWith("gemini-");
}

export function resolveModel(opts: {
  requestedModel?: string;
  liveModels: readonly string[];
  currentModel: string | null;
}): { ok: true; model: string } | { ok: false; error_code: "model_not_found"; message: string } {
  const geminiModels = opts.liveModels.filter(isGeminiModel);
  if (geminiModels.length === 0) {
    return {
      ok: false,
      error_code: "model_not_found",
      message: "No live Gemini models are available from agy acp.",
    };
  }

  const liveSet = new Set(geminiModels);
  const notFound = (message: string) => ({
    ok: false as const,
    error_code: "model_not_found" as const,
    message: `${message} Live Gemini models: ${geminiModels.join(", ")}.`,
  });

  if (opts.requestedModel !== undefined) {
    const aliasCandidates = ALIAS_MAP[opts.requestedModel];
    if (aliasCandidates) {
      for (const candidate of aliasCandidates) {
        if (liveSet.has(candidate)) {
          return { ok: true, model: candidate };
        }
      }
      return notFound(
        `Model alias "${opts.requestedModel}" has no available live Gemini model.`,
      );
    }

    if (!isGeminiModel(opts.requestedModel)) {
      return notFound(
        `Model "${opts.requestedModel}" is not allowed; only ^gemini- models are supported.`,
      );
    }

    if (!liveSet.has(opts.requestedModel)) {
      return notFound(
        `Model "${opts.requestedModel}" was not found in live Gemini models.`,
      );
    }

    return { ok: true, model: opts.requestedModel };
  }

  for (const candidate of MODEL_LADDER) {
    if (liveSet.has(candidate)) {
      return { ok: true, model: candidate };
    }
  }

  if (opts.currentModel && liveSet.has(opts.currentModel)) {
    return { ok: true, model: opts.currentModel };
  }

  return { ok: true, model: geminiModels[0]! };
}

export function resolveThoughtLevel(opts: {
  mode: "turn1" | "cached_followup" | "cold_load";
  requestedThoughtLevel?: ThoughtLevel;
  taskType: TaskType | null;
  sessionThoughtLevel: string | null;
  liveCurrentThoughtLevel: string | null;
  supportedThoughtLevels: readonly string[] | null;
}):
  | { ok: true; thoughtLevel: string | null }
  | { ok: false; error_code: "invalid_request"; message: string } {
  const supported = opts.supportedThoughtLevels;
  const supportedSet = supported ? new Set(supported) : null;

  if (opts.requestedThoughtLevel !== undefined) {
    if (!supportedSet || !supportedSet.has(opts.requestedThoughtLevel)) {
      return {
        ok: false,
        error_code: "invalid_request",
        message: `thought_level "${opts.requestedThoughtLevel}" is not supported by the active model.`,
      };
    }
    return { ok: true, thoughtLevel: opts.requestedThoughtLevel };
  }

  if (!supportedSet || supportedSet.size === 0) {
    return { ok: true, thoughtLevel: null };
  }

  const taskDefault = opts.taskType ? DEFAULT_THOUGHT[opts.taskType] : null;

  let candidates: Array<string | null>;
  if (opts.mode === "turn1") {
    candidates = [taskDefault, opts.liveCurrentThoughtLevel];
  } else if (opts.mode === "cached_followup") {
    candidates = [
      opts.sessionThoughtLevel,
      taskDefault,
      opts.liveCurrentThoughtLevel,
    ];
  } else {
    // cold_load
    candidates =
      opts.taskType === null
        ? [opts.liveCurrentThoughtLevel]
        : [taskDefault, opts.liveCurrentThoughtLevel];
  }

  for (const candidate of candidates) {
    if (candidate !== null && supportedSet.has(candidate)) {
      return { ok: true, thoughtLevel: candidate };
    }
  }

  return { ok: true, thoughtLevel: null };
}

export function buildTurn1PromptAndMeta(
  prompt: string,
  effectiveTaskType: TaskType,
  supportsSystemPromptAppend: boolean,
): { prompt: string; systemPromptAppend?: string } {
  const conciseHint =
    effectiveTaskType === "search"
      ? "Return concise findings unless the prompt asks for full output."
      : "Return concise findings with file:line references unless the prompt asks for full output.";

  let nextPrompt = prompt;
  if (effectiveTaskType === "search" && !/\bsearch_web\b/i.test(prompt)) {
    nextPrompt = `Use your search_web tool to verify current facts and include source URLs.\n\n${nextPrompt}`;
  }

  if (supportsSystemPromptAppend) {
    return { prompt: nextPrompt, systemPromptAppend: conciseHint };
  }

  return { prompt: `${nextPrompt}\n\n${conciseHint}` };
}

const DENY_CHOICE: Record<string, string> = { on: "1", off: "0" };

// Plugin config (userConfig, exported as AGY_SUBAGENT_CFG_<NAME>) beats AGY_SUBAGENT_<NAME>.
export function readSetting(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const cfg = env[`AGY_SUBAGENT_CFG_${name}`]?.trim();
  // Codex, agy and Qwen Code pass the placeholder through unexpanded.
  if (cfg && cfg !== "inherit" && !cfg.startsWith("${user_config.")) {
    return name === "DENY_READONLY_EXEC" ? (DENY_CHOICE[cfg] ?? cfg) : cfg;
  }
  return env[`AGY_SUBAGENT_${name}`];
}

export function shouldDenyExec(
  denyExec: boolean | undefined,
  envDenyReadonlyExec: string | undefined,
  effectiveTaskType: TaskType | null,
): boolean {
  if (denyExec !== undefined) return denyExec;
  return envDenyReadonlyExec === "1" && effectiveTaskType !== "code";
}

export interface RpcErrorShape {
  code?: number;
  message?: string;
}

export function classifyError(
  rpcError: RpcErrorShape | null,
  stderrSlice: string,
  phase: "initialize" | "session_setup" | "session_load" | "prompt",
): { error_code: ErrorCode; message: string; evictSession: boolean } {
  const rpcMsg = rpcError?.message ?? "";
  const rpcCode = rpcError?.code;

  for (const text of [rpcMsg, stderrSlice]) {
    if (!text) continue;
    if (RE_UNAUTHENTICATED.test(text)) {
      return {
        error_code: "agy_unauthenticated",
        message: rpcMsg || "agy is not authenticated.",
        evictSession: false,
      };
    }
    if (RE_QUOTA_EXHAUSTED.test(text)) {
      return {
        error_code: "quota_exhausted",
        message: rpcMsg || "Gemini quota exhausted.",
        evictSession: false,
      };
    }
  }

  // 3. Narrow -32602 and -32002 / not-found
  if (rpcCode === -32602 && (phase === "session_setup" || phase === "session_load")) {
    return {
      error_code: "invalid_request",
      message: rpcMsg || "Invalid session parameter.",
      evictSession: false,
    };
  }

  if (
    phase === "session_load" &&
    (rpcCode === -32002 || RE_NOT_FOUND.test(rpcMsg))
  ) {
    return {
      error_code: "invalid_request",
      message: rpcMsg || "Session not found.",
      evictSession: true,
    };
  }

  const tail = stderrSlice.trim();
  const base = rpcMsg || `ACP error during ${phase}.`;
  return {
    error_code: "protocol_error",
    message: tail ? `${base} (stderr: ${tail})` : base,
    evictSession: false,
  };
}
