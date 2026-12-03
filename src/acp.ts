import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  buildTurn1PromptAndMeta,
  classifyError,
  ERROR_HINTS,
  isGeminiModel,
  parseCancelGraceMs,
  resolveAcpCmd,
  summarizeToolErrors,
  toolFailure,
  warningsFor,
  resolveModel,
  resolveThoughtLevel,
  shouldDenyExec,
  validateRequest,
  appendOutputContract,
  appendSkillContract,
  resolveSkill,
  parseJsonReply,
  type AgyRunError,
  type AgyRunSuccess,
  type ErrorCode,
  type RpcErrorShape,
  type TaskType,
  type ToolCallSummary,
  type ValidatedRequest,
} from "./routing.js";

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const MAX_TOOL_CALLS = 1000;
const CLOSING_WAIT_MS = 3000;

function readMountinfo(): string {
  try {
    return fs.readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return "";
  }
}

function onPath(name: string): boolean {
  return (process.env.PATH ?? "").split(path.delimiter).some((dir) => {
    if (dir === "") return false;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

// bwrap on PATH is not enough: without user namespaces it exits at once. Probe once.
let bwrapProbe: boolean | undefined;
function canWrap(): boolean {
  if (!onPath("agy")) return false; // keep the ENOENT -> agy_missing path
  bwrapProbe ??= spawnSync("bwrap", ["--bind", "/", "/", "true"], { stdio: "ignore", timeout: 5000 }).status === 0;
  return bwrapProbe;
}

export interface ProgressInfo {
  message: string;
  isToolTransition: boolean;
}

export type AcpRunResult =
  | { ok: true; data: AgyRunSuccess }
  | { ok: false; error: AgyRunError };

interface SessionRecord {
  cwd: string;
  taskType: TaskType | null;
  model: string;
  thoughtLevel: string | null;
  supportedThoughtLevels: readonly string[] | null;
  conn: ChildConn | null;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

interface ActiveTurnState {
  sessionId: string;
  denyExec: boolean;
  cancelling: boolean;
  overflowed: boolean;
  responseChunks: string[];
  responseBytes: number;
  toolCallsMap: Map<string, ToolCallSummary>;
  askedToolCallIds: Set<string>;
  toolErrorsMap: Map<string, { tool: string; error: string }>;
  toolNames: Map<string, string>;
  toolCallsCount: number;
  lastUsageUpdate: Record<string, unknown> | null;
  onProgress?: (info: ProgressInfo) => void;
  onOverflow: () => void;
}

interface ParsedConfigInfo {
  liveModels: string[];
  currentModel: string | null;
  supportedThoughtLevels: string[] | null;
  currentThoughtLevel: string | null;
}

class RpcError extends Error {
  readonly code?: number;
  constructor(code: number | undefined, message: string) {
    super(message);
    this.code = code;
  }
}

class ChildConn {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pid: number | undefined;
  readonly readyPromise: Promise<void>;
  readonly closedPromise: Promise<void>;
  activeCount = 0;
  retired = false;
  closing = false;
  liveModels: string[] = [];
  supportsSystemPromptAppend = false;

  private nextRpcId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  readonly activeTurns = new Map<string, ActiveTurnState>();
  readonly replayingSessions = new Set<string>();
  private readonly onProtocolFatal: (conn: ChildConn, reason: string) => void;
  private readonly onUnexpectedExit: (conn: ChildConn) => void;

  private lineChunks: Buffer[] = [];
  private lineBytes = 0;
  private stderrChunks: Buffer[] = [];
  private stderrRingBytes = 0;
  private stderrTotalBytes = 0;
  private killTimer: NodeJS.Timeout | null = null;
  private resolveClosed!: () => void;
  private closedSettled = false;

  constructor(
    cmd: string[],
    onProtocolFatal: (conn: ChildConn, reason: string) => void,
    onUnexpectedExit: (conn: ChildConn) => void,
  ) {
    this.onProtocolFatal = onProtocolFatal;
    this.onUnexpectedExit = onUnexpectedExit;

    this.closedPromise = new Promise<void>((resolve) => {
      this.resolveClosed = () => {
        if (!this.closedSettled) {
          this.closedSettled = true;
          resolve();
        }
      };
    });

    const [exe, ...args] = cmd;
    this.child = spawn(exe!, args, {
      // agy expands ${CLAUDE_PLUGIN_ROOT} in other plugins' hooks; ours would break them.
      env: Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE_PLUGIN_")),
      ),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.pid = this.child.pid;

    // Prevent unhandled EPIPE on stdin if child exits mid-write
    this.child.stdin.on("error", () => {});

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.appendStderr(chunk);
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });

    let spawned = false;

    this.child.once("exit", () => {
      this.closing = true;
      this.onUnexpectedExit(this);
      this.rejectAllPending(new Error("ACP child exited unexpectedly."));
    });

    this.child.once("close", () => {
      this.closing = true;
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = null;
      }
      this.resolveClosed();
      this.rejectAllPending(new Error("ACP child closed."));
    });

    this.readyPromise = new Promise<void>((resolve, reject) => {
      const onPreSpawnError = (err: NodeJS.ErrnoException) => {
        this.closing = true;
        this.onUnexpectedExit(this);
        if (!spawned) {
          this.resolveClosed();
        }
        reject(err);
      };

      this.child.once("error", onPreSpawnError);

      this.child.once("spawn", () => {
        spawned = true;
        this.child.off("error", onPreSpawnError);
        this.child.on("error", (err) => {
          this.closing = true;
          this.onUnexpectedExit(this);
          this.rejectAllPending(err);
        });

        this.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "agy-subagent", version: "0.2.3" },
        })
          .then((res) => {
            const initRes = res as Record<string, unknown> | null;
            const agentCaps = initRes?.agentCapabilities as
              | Record<string, unknown>
              | undefined;
            const meta = agentCaps?._meta as Record<string, unknown> | undefined;
            const antigravity = meta?.antigravity as
              | Record<string, unknown>
              | undefined;
            const sysPrompt = antigravity?.systemPrompt as
              | Record<string, unknown>
              | undefined;
            this.supportsSystemPromptAppend = sysPrompt?.append === true;
            resolve();
          })
          .catch(reject);
      });
    });

    // Prevent unhandled rejection when caller aborts before awaiting
    this.readyPromise.catch(() => {});
  }

  getStderrOffset(): number {
    return this.stderrTotalBytes;
  }

  getStderrSince(offset: number): string {
    const all = Buffer.concat(this.stderrChunks);
    const ringStart = this.stderrTotalBytes - all.length;
    const sliceStart = Math.max(0, offset - ringStart);
    return all.subarray(sliceStart).toString("utf8");
  }

  getStderrTail(): string {
    return Buffer.concat(this.stderrChunks).toString("utf8");
  }

  private appendStderr(chunk: Buffer): void {
    this.stderrTotalBytes += chunk.length;
    if (chunk.length >= MAX_STDERR_BYTES) {
      this.stderrChunks = [chunk.subarray(chunk.length - MAX_STDERR_BYTES)];
      this.stderrRingBytes = MAX_STDERR_BYTES;
      return;
    }
    this.stderrChunks.push(chunk);
    this.stderrRingBytes += chunk.length;
    while (this.stderrRingBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 0) {
      const excess = this.stderrRingBytes - MAX_STDERR_BYTES;
      const head = this.stderrChunks[0]!;
      if (head.length <= excess) {
        this.stderrChunks.shift();
        this.stderrRingBytes -= head.length;
      } else {
        this.stderrChunks[0] = head.subarray(excess);
        this.stderrRingBytes -= excess;
      }
    }
  }

  private failLineOverflow(reason: string): void {
    this.lineChunks = [];
    this.lineBytes = 0;
    this.onProtocolFatal(this, reason);
  }

  private handleStdoutChunk(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, start);
      if (nlIdx === -1) {
        const slice = chunk.subarray(start);
        this.lineBytes += slice.length;
        if (this.lineBytes > MAX_LINE_BYTES) {
          this.failLineOverflow("ACP stdout line exceeded 4 MiB limit.");
          return;
        }
        this.lineChunks.push(slice);
        break;
      }

      const slice = chunk.subarray(start, nlIdx);
      this.lineBytes += slice.length;
      if (this.lineBytes > MAX_LINE_BYTES) {
        this.failLineOverflow("ACP stdout line exceeded 4 MiB limit.");
        return;
      }
      this.lineChunks.push(slice);
      const lineBuf = Buffer.concat(this.lineChunks);
      this.lineChunks = [];
      this.lineBytes = 0;
      start = nlIdx + 1;

      const lineStr = lineBuf.toString("utf8").trim();
      if (lineStr.length === 0) continue;

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(lineStr) as Record<string, unknown>;
      } catch {
        this.onProtocolFatal(this, "Malformed JSON line from ACP child.");
        return;
      }
      this.handleInboundMessage(msg);
    }
  }

  private handleInboundMessage(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // Inbound response to our request
    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as RpcErrorShape;
        pending.reject(
          new RpcError(
            typeof errObj.code === "number" ? errObj.code : undefined,
            typeof errObj.message === "string"
              ? errObj.message
              : "ACP JSON-RPC error",
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Inbound request from ACP child
    if (hasId && hasMethod) {
      if (msg.method === "session/request_permission") {
        const outcome = this.resolvePermission(msg.params);
        this.writeJson({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
      } else {
        this.writeJson({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "Method not found" },
        });
      }
      return;
    }

    // Inbound notification
    if (hasMethod && msg.method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }

  private handleSessionUpdate(params: unknown): void {
    if (!params || typeof params !== "object") return;
    const p = params as Record<string, unknown>;
    const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
    if (!sessionId || this.replayingSessions.has(sessionId)) return;

    const turn = this.activeTurns.get(sessionId);
    if (!turn || turn.cancelling || turn.overflowed) return;

    const update = p.update as Record<string, unknown> | undefined;
    if (!update || typeof update !== "object") return;

    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      const content = update.content as Record<string, unknown> | undefined;
      const text = typeof content?.text === "string" ? content.text : "";
      if (text.length > 0) {
        const nextBytes = turn.responseBytes + Buffer.byteLength(text, "utf8");
        if (nextBytes > MAX_REPLY_BYTES) {
          turn.overflowed = true;
          turn.cancelling = true;
          turn.onOverflow();
          return;
        }
        turn.responseBytes = nextBytes;
        turn.responseChunks.push(text);
        turn.onProgress?.({
          message: `Receiving response (${turn.responseBytes} bytes)`,
          isToolTransition: false,
        });
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId =
        typeof update.toolCallId === "string" ? update.toolCallId : "";
      const existing = toolCallId ? turn.toolCallsMap.get(toolCallId) : undefined;
      if (existing) {
        if (typeof update.kind === "string") existing.kind = update.kind;
        if (typeof update.title === "string") existing.title = update.title;
        if (typeof update.status === "string") existing.status = update.status;
      } else if (turn.toolCallsMap.size < MAX_TOOL_CALLS) {
        const entry: ToolCallSummary = {};
        if (typeof update.kind === "string") entry.kind = update.kind;
        if (typeof update.title === "string") entry.title = update.title;
        if (typeof update.status === "string") entry.status = update.status;
        if (toolCallId) {
          turn.toolCallsMap.set(toolCallId, entry);
        }
        turn.toolCallsCount += 1;
      } else if (kind === "tool_call") {
        turn.toolCallsCount += 1;
      }

      if (toolCallId && typeof update.name === "string") turn.toolNames.set(toolCallId, update.name);
      const failure = toolFailure(update, turn.toolNames.get(toolCallId) ?? existing?.kind);
      if (failure && toolCallId && turn.toolErrorsMap.size < MAX_TOOL_CALLS) {
        turn.toolErrorsMap.set(toolCallId, failure);
      }

      const title =
        typeof update.title === "string"
          ? update.title
          : existing?.title ?? "tool";
      const status =
        typeof update.status === "string" ? update.status : existing?.status ?? "";
      turn.onProgress?.({
        message: status ? `${title} (${status})` : title,
        isToolTransition: true,
      });
      return;
    }

    if (kind === "usage_update") {
      if (update.usage && typeof update.usage === "object") {
        turn.lastUsageUpdate = update.usage as Record<string, unknown>;
      }
    }
  }

  private resolvePermission(
    params: unknown,
  ): { outcome: "cancelled" } | { outcome: "selected"; optionId: string } {
    if (!params || typeof params !== "object") return { outcome: "cancelled" };
    const p = params as Record<string, unknown>;
    const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
    if (!sessionId || this.replayingSessions.has(sessionId)) {
      return { outcome: "cancelled" };
    }
    const turn = this.activeTurns.get(sessionId);
    if (!turn || turn.cancelling || turn.overflowed) {
      return { outcome: "cancelled" };
    }

    const toolCall = p.toolCall as Record<string, unknown> | undefined;
    const toolCallId =
      typeof toolCall?.toolCallId === "string" ? toolCall.toolCallId : "";
    if (toolCallId) turn.askedToolCallIds.add(toolCallId);
    const trackedKind = toolCallId
      ? turn.toolCallsMap.get(toolCallId)?.kind
      : undefined;
    const kind =
      typeof toolCall?.kind === "string" ? toolCall.kind : trackedKind;

    const options = Array.isArray(p.options)
      ? (p.options as Array<Record<string, unknown>>)
      : [];

    if (turn.denyExec && (kind === "execute" || kind === undefined)) {
      const rejectOnce = options.find((o) => o?.kind === "reject_once");
      if (typeof rejectOnce?.optionId === "string") {
        return { outcome: "selected", optionId: rejectOnce.optionId };
      }
      const anyReject = options.find(
        (o) => typeof o?.kind === "string" && o.kind.startsWith("reject"),
      );
      if (typeof anyReject?.optionId === "string") {
        return { outcome: "selected", optionId: anyReject.optionId };
      }
      return { outcome: "cancelled" };
    }

    const allowOnce = options.find((o) => o?.kind === "allow_once");
    if (typeof allowOnce?.optionId === "string") {
      return { outcome: "selected", optionId: allowOnce.optionId };
    }
    return { outcome: "cancelled" };
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closing) {
      return Promise.reject(new Error("ACP child is closing."));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.writeJson({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.closing) return;
    this.writeJson({ jsonrpc: "2.0", method, params });
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.child.stdin.destroyed && this.child.stdin.writable) {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      p.reject(err);
    }
    this.pending.clear();
  }

  kill(escalationMs = 2000): void {
    this.closing = true;
    const pid = this.pid;
    if (typeof pid !== "number" || pid <= 0 || this.closedSettled) {
      return;
    }

    const sendSignal = (sig: NodeJS.Signals) => {
      try {
        if (process.platform === "win32") {
          if (sig === "SIGKILL") {
            const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
              windowsHide: true,
              stdio: "ignore",
            });
            killer.on("error", () => this.child.kill());
          } else {
            this.child.kill(sig);
          }
        } else {
          try {
            process.kill(-pid, sig);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
              this.child.kill(sig);
            }
          }
        }
      } catch {
        // Ignore ESRCH / already dead
      }
    };

    sendSignal("SIGTERM");
    if (this.killTimer) {
      clearTimeout(this.killTimer);
    }
    this.killTimer = setTimeout(() => {
      this.killTimer = null;
      if (!this.closedSettled) {
        sendSignal("SIGKILL");
      }
    }, escalationMs);
    this.killTimer.unref();
  }
}

function parseConfigInfo(res: unknown): ParsedConfigInfo {
  const obj = (res && typeof res === "object" ? res : {}) as Record<
    string,
    unknown
  >;
  const configOptions = Array.isArray(obj.configOptions)
    ? (obj.configOptions as Array<Record<string, unknown>>)
    : [];

  const modelOption = configOptions.find((c) => c?.id === "model");
  const modelChoices = Array.isArray(modelOption?.options)
    ? (modelOption.options as Array<Record<string, unknown>>)
        .map((o) => o?.value)
        .filter((v): v is string => typeof v === "string")
    : [];

  const modelsObj = obj.models as Record<string, unknown> | undefined;
  const availableModels = Array.isArray(modelsObj?.availableModels)
    ? (modelsObj.availableModels as Array<Record<string, unknown>>)
        .map((m) => m?.modelId)
        .filter((v): v is string => typeof v === "string")
    : [];

  const liveModels = Array.from(new Set([...modelChoices, ...availableModels]));
  const currentModel =
    typeof modelOption?.currentValue === "string"
      ? modelOption.currentValue
      : typeof modelsObj?.currentModelId === "string"
        ? modelsObj.currentModelId
        : null;

  const thoughtOption = configOptions.find((c) => c?.id === "thought_level");
  const supportedThoughtLevels = Array.isArray(thoughtOption?.options)
    ? (thoughtOption.options as Array<Record<string, unknown>>)
        .map((o) => o?.value)
        .filter((v): v is string => typeof v === "string")
    : null;
  const currentThoughtLevel =
    typeof thoughtOption?.currentValue === "string"
      ? thoughtOption.currentValue
      : null;

  return {
    liveModels,
    currentModel,
    supportedThoughtLevels:
      supportedThoughtLevels && supportedThoughtLevels.length > 0
        ? supportedThoughtLevels
        : null,
    currentThoughtLevel,
  };
}

export class AcpRunner {
  private activeChild: ChildConn | null = null;
  private readonly retiringChildren = new Set<ChildConn>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly activeSessions = new Set<string>();
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  private logEvent(
    event:
      | "spawn"
      | "turn_start"
      | "turn_end"
      | "cancel"
      | "kill"
      | "shutdown"
      | "crash",
    fields: {
      session_id?: string | null;
      pid?: number | null;
      duration_ms?: number | null;
      error_code?: ErrorCode | "cancelled" | null;
    } = {},
  ): void {
    const logPath = process.env.AGY_SUBAGENT_LOG_FILE;
    if (!logPath || logPath.trim().length === 0) return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      event,
      session_id: fields.session_id ?? null,
      pid: fields.pid ?? null,
      duration_ms: fields.duration_ms ?? null,
      error_code: fields.error_code ?? null,
    });
    try {
      fs.appendFileSync(logPath, `${line}\n`, "utf8");
    } catch {
      // Ignore log write errors
    }
  }

  private makeError(
    error_code: ErrorCode,
    message: string,
    session_id: string | null,
    usage: Record<string, unknown> | null,
    startTime: number,
  ): AcpRunResult {
    return {
      ok: false,
      error: {
        error_code,
        message,
        hint: ERROR_HINTS[error_code],
        session_id,
        usage,
        duration_ms: Date.now() - startTime,
      },
    };
  }

  private getSessionIdForError(sessionId: string | undefined): string | null {
    if (!sessionId) return null;
    return this.sessions.has(sessionId) ? sessionId : null;
  }

  private acquireChild(cmd: string[]): ChildConn {
    if (this.activeChild && !this.activeChild.closing && !this.activeChild.retired) {
      return this.activeChild;
    }
    const conn = new ChildConn(
      cmd,
      (c) => {
        this.retireConn(c);
        this.logEvent("kill", { pid: c.pid ?? null, error_code: "protocol_error" });
        c.kill(0);
      },
      (c) => {
        if (this.activeChild === c) this.activeChild = null;
        if (!c.retired && !this.shuttingDown) {
          this.logEvent("crash", { pid: c.pid ?? null });
        }
      },
    );
    this.activeChild = conn;
    this.logEvent("spawn", { pid: conn.pid ?? null });
    conn.closedPromise.then(() => {
      this.retiringChildren.delete(conn);
      if (this.activeChild === conn) this.activeChild = null;
    });
    return conn;
  }

  private retireConn(conn: ChildConn): void {
    conn.retired = true;
    if (this.activeChild === conn) {
      this.activeChild = null;
    }
    this.retiringChildren.add(conn);
  }

  private retireOrKill(conn: ChildConn, escalationMs: number): void {
    this.retireConn(conn);
    if (conn.activeCount <= 0) {
      this.logEvent("kill", { pid: conn.pid ?? null });
      conn.kill(escalationMs);
    }
  }

  private releaseCaller(conn: ChildConn): void {
    conn.activeCount = Math.max(0, conn.activeCount - 1);
    if (conn.retired && conn.activeCount === 0 && !conn.closing) {
      this.logEvent("kill", { pid: conn.pid ?? null });
      conn.kill(0);
    }
  }

  private async applySessionConfig(opts: {
    conn: ChildConn;
    sessionId: string;
    targetModel: string;
    currentModel: string | null;
    thoughtMode: "turn1" | "cached_followup" | "cold_load";
    requestedThoughtLevel: ValidatedRequest["thoughtLevel"];
    effectiveTaskType: TaskType | null;
    sessionThoughtLevel: string | null;
    liveCurrentThoughtLevel: string | null;
    supportedThoughtLevels: readonly string[] | null;
    cachedRecord?: SessionRecord;
    raceWithAbort: <T>(p: Promise<T>) => Promise<T>;
  }): Promise<
    | {
        ok: true;
        thoughtLevel: string | null;
        supportedThoughtLevels: readonly string[] | null;
      }
    | {
        ok: false;
        error_code: "invalid_request";
        message: string;
      }
  > {
    let liveCurrentThought = opts.liveCurrentThoughtLevel;
    let supportedThoughtLevels = opts.supportedThoughtLevels;
    let modelSwitched = false;

    if (opts.targetModel !== opts.currentModel) {
      const setModelRes = await opts.raceWithAbort(
        opts.conn.request("session/set_config_option", {
          sessionId: opts.sessionId,
          configId: "model",
          value: opts.targetModel,
        }),
      );
      modelSwitched = true;
      const updated = parseConfigInfo(setModelRes);
      if (updated.liveModels.length > 0) opts.conn.liveModels = updated.liveModels;
      supportedThoughtLevels = updated.supportedThoughtLevels;
      liveCurrentThought = updated.currentThoughtLevel;
    }

    const thoughtRes = resolveThoughtLevel({
      mode: opts.thoughtMode,
      requestedThoughtLevel: opts.requestedThoughtLevel,
      taskType: opts.effectiveTaskType,
      sessionThoughtLevel: opts.sessionThoughtLevel,
      liveCurrentThoughtLevel: liveCurrentThought,
      supportedThoughtLevels,
    });
    if (!thoughtRes.ok) {
      if (modelSwitched && opts.cachedRecord) opts.cachedRecord.conn = null;
      return thoughtRes;
    }

    const targetThoughtLevel = thoughtRes.thoughtLevel;
    if (targetThoughtLevel !== null && targetThoughtLevel !== liveCurrentThought) {
      try {
        const setThoughtRes = await opts.raceWithAbort(
          opts.conn.request("session/set_config_option", {
            sessionId: opts.sessionId,
            configId: "thought_level",
            value: targetThoughtLevel,
          }),
        );
        const updated = parseConfigInfo(setThoughtRes);
        if (updated.supportedThoughtLevels) {
          supportedThoughtLevels = updated.supportedThoughtLevels;
        }
      } catch (err) {
        if (modelSwitched && opts.cachedRecord) opts.cachedRecord.conn = null;
        throw err;
      }
    }

    return {
      ok: true,
      thoughtLevel: targetThoughtLevel,
      supportedThoughtLevels,
    };
  }

  async run(
    rawInput: unknown,
    opts: {
      signal?: AbortSignal;
      onProgress?: (info: ProgressInfo) => void;
    } = {},
  ): Promise<AcpRunResult> {
    const startTime = Date.now();

    if (this.shuttingDown) {
      return this.makeError(
        "protocol_error",
        "Server is shutting down.",
        null,
        null,
        startTime,
      );
    }

    const validated = validateRequest(rawInput);
    if (!validated.ok) {
      return { ok: false, error: { ...validated.error, duration_ms: Date.now() - startTime } };
    }
    const req: ValidatedRequest = validated.value;

    const cmdParsed = resolveAcpCmd(
      process.env.AGY_SUBAGENT_ACP_CMD,
      readMountinfo,
      canWrap,
      [req.cwdNormalized, process.env.HOME ?? ""],
    );
    if (!cmdParsed.ok) {
      return this.makeError(
        "protocol_error",
        cmdParsed.message,
        this.getSessionIdForError(req.sessionId),
        null,
        startTime,
      );
    }

    const cached = req.sessionId ? this.sessions.get(req.sessionId) : undefined;
    if (cached && req.cwdExplicit !== undefined && req.cwdExplicit !== cached.cwd) {
      return this.makeError(
        "invalid_request",
        `cwd "${req.cwdExplicit}" does not match cached session cwd "${cached.cwd}".`,
        req.sessionId!,
        null,
        startTime,
      );
    }

    if (req.sessionId) {
      if (this.activeSessions.has(req.sessionId)) {
        return this.makeError(
          "session_busy",
          `Session ${req.sessionId} is currently running another turn.`,
          req.sessionId,
          null,
          startTime,
        );
      }
      this.activeSessions.add(req.sessionId);
    }

    const timeoutController = new AbortController();
    const overflowController = new AbortController();
    let timedOut = false;
    let replyOverflowed = false;
    const timeoutTimer =
      req.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            timeoutController.abort();
          }, req.timeoutMs)
        : null;
    if (timeoutTimer) timeoutTimer.unref();

    const signals = [timeoutController.signal, overflowController.signal];
    if (opts.signal) signals.push(opts.signal);
    const combinedSignal = AbortSignal.any(signals);

    const raceWithAbort = async <T>(promise: Promise<T>): Promise<T> => {
      if (combinedSignal.aborted) {
        throw new Error("__ABORTED__");
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new Error("__ABORTED__"));
        combinedSignal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (v) => {
            combinedSignal.removeEventListener("abort", onAbort);
            resolve(v);
          },
          (e) => {
            combinedSignal.removeEventListener("abort", onAbort);
            reject(e);
          },
        );
      });
    };

    let claimedSessionId = req.sessionId;
    let keepSessionLockedUntilOrphanSettles = false;
    let conn: ChildConn | null = null;
    let callerRegistered = false;
    let waitingOnPreReadyAbort = false;
    let stderrOffset = 0;
    let turnState: ActiveTurnState | null = null;
    let promptInFlight = false;
    let currentPhase: "session_setup" | "session_load" | "prompt" = "session_setup";
    let activePromptPromise: Promise<unknown> | null = null;

    const cleanupClaimedSession = () => {
      if (claimedSessionId && !keepSessionLockedUntilOrphanSettles) {
        this.activeSessions.delete(claimedSessionId);
      }
    };

    try {
      // Wait for closing prior connection before session/load
      if (cached?.conn && cached.conn.closing) {
        waitingOnPreReadyAbort = true;
        await raceWithAbort(
          Promise.race([
            cached.conn.closedPromise,
            new Promise<never>((_, reject) => {
              const t = setTimeout(
                () => reject(new Error("__CLOSING_WAIT_TIMEOUT__")),
                CLOSING_WAIT_MS,
              );
              t.unref();
            }),
          ]),
        );
        waitingOnPreReadyAbort = false;
      }

      if (this.shuttingDown) {
        return this.makeError(
          "protocol_error",
          "Server is shutting down.",
          this.getSessionIdForError(req.sessionId),
          null,
          startTime,
        );
      }

      conn = this.acquireChild(cmdParsed.cmd);
      conn.activeCount += 1;
      callerRegistered = true;
      stderrOffset = conn.getStderrOffset();

      waitingOnPreReadyAbort = true;
      try {
        await raceWithAbort(conn.readyPromise);
      } catch (err) {
        if ((err as Error).message === "__ABORTED__") {
          throw err;
        }
        const spawnErr = err as NodeJS.ErrnoException;
        if (spawnErr.code === "ENOENT") {
          return this.makeError(
            "agy_missing",
            `Could not spawn "${cmdParsed.cmd[0]}": ENOENT.`,
            this.getSessionIdForError(req.sessionId),
            null,
            startTime,
          );
        }
        if (conn.closing) {
          await conn.closedPromise;
        } else if (conn.activeCount <= 1) {
          this.retireOrKill(conn, 0);
        }
        const classified = classifyError(
          err instanceof RpcError ? { code: err.code, message: err.message } : null,
          conn.getStderrSince(stderrOffset),
          "initialize",
        );
        return this.makeError(
          classified.error_code,
          classified.message,
          this.getSessionIdForError(req.sessionId),
          null,
          startTime,
        );
      }
      waitingOnPreReadyAbort = false;

      // Check shutdown again after awaiting ready
      if (this.shuttingDown) {
        if (conn.activeCount <= 1) {
          this.retireOrKill(conn, 0);
        }
        return this.makeError(
          "protocol_error",
          "Server is shutting down.",
          this.getSessionIdForError(req.sessionId),
          null,
          startTime,
        );
      }

      let sessionId: string;
      let effectiveTaskType: TaskType | null;
      let targetModel: string;
      let targetThoughtLevel: string | null;
      let supportedThoughtLevels: readonly string[] | null;
      let turnPrompt = req.prompt;

      if (!req.sessionId) {
        // Turn 1: session/new
        effectiveTaskType = req.effectiveTaskTypeDefault;
        const turn1 = buildTurn1PromptAndMeta(
          req.prompt,
          effectiveTaskType,
          conn.supportsSystemPromptAppend,
        );
        turnPrompt = turn1.prompt;
        const newParams: Record<string, unknown> = {
          cwd: req.cwdNormalized,
          mcpServers: [],
        };
        if (turn1.systemPromptAppend) {
          newParams._meta = {
            antigravity: { systemPrompt: { append: turn1.systemPromptAppend } },
          };
        }

        const newRes = await raceWithAbort(conn.request("session/new", newParams));
        const newObj = (newRes && typeof newRes === "object" ? newRes : {}) as Record<
          string,
          unknown
        >;
        if (typeof newObj.sessionId !== "string" || newObj.sessionId.length === 0) {
          return this.makeError(
            "protocol_error",
            "session/new did not return a valid sessionId.",
            null,
            null,
            startTime,
          );
        }
        sessionId = newObj.sessionId;
        claimedSessionId = sessionId;
        this.activeSessions.add(sessionId);

        const info = parseConfigInfo(newRes);
        conn.liveModels = info.liveModels;
        const modelRes = resolveModel({
          requestedModel: req.model,
          taskType: effectiveTaskType,
          liveModels: conn.liveModels,
          currentModel: info.currentModel,
        });
        if (!modelRes.ok) {
          return this.makeError(
            modelRes.error_code,
            modelRes.message,
            null,
            null,
            startTime,
          );
        }
        targetModel = modelRes.model;

        const cfgRes = await this.applySessionConfig({
          conn,
          sessionId,
          targetModel,
          currentModel: info.currentModel,
          thoughtMode: "turn1",
          requestedThoughtLevel: req.thoughtLevel,
          effectiveTaskType,
          sessionThoughtLevel: null,
          liveCurrentThoughtLevel: info.currentThoughtLevel,
          supportedThoughtLevels: info.supportedThoughtLevels,
          raceWithAbort,
        });
        if (!cfgRes.ok) {
          return this.makeError(
            cfgRes.error_code,
            cfgRes.message,
            null,
            null,
            startTime,
          );
        }
        targetThoughtLevel = cfgRes.thoughtLevel;
        supportedThoughtLevels = cfgRes.supportedThoughtLevels;
      } else if (cached && cached.conn === conn) {
        // Warm cached follow-up
        sessionId = req.sessionId;
        effectiveTaskType = req.taskTypeExplicit ?? cached.taskType;

        if (req.model !== undefined) {
          const modelRes = resolveModel({
            requestedModel: req.model,
            taskType: effectiveTaskType ?? "code",
            liveModels: conn.liveModels,
            currentModel: cached.model,
          });
          if (!modelRes.ok) {
            return this.makeError(
              modelRes.error_code,
              modelRes.message,
              sessionId,
              null,
              startTime,
            );
          }
          targetModel = modelRes.model;
        } else {
          targetModel = cached.model;
        }

        const cfgRes = await this.applySessionConfig({
          conn,
          sessionId,
          targetModel,
          currentModel: cached.model,
          thoughtMode: "cached_followup",
          requestedThoughtLevel: req.thoughtLevel,
          effectiveTaskType,
          sessionThoughtLevel: cached.thoughtLevel,
          liveCurrentThoughtLevel: cached.thoughtLevel,
          supportedThoughtLevels: cached.supportedThoughtLevels,
          cachedRecord: cached,
          raceWithAbort,
        });
        if (!cfgRes.ok) {
          return this.makeError(
            cfgRes.error_code,
            cfgRes.message,
            sessionId,
            null,
            startTime,
          );
        }
        targetThoughtLevel = cfgRes.thoughtLevel;
        supportedThoughtLevels = cfgRes.supportedThoughtLevels;
      } else {
        // Crash recovery or cold uncached session/load
        sessionId = req.sessionId;
        effectiveTaskType = cached
          ? req.taskTypeExplicit ?? cached.taskType
          : req.taskTypeExplicit ?? null;
        const loadCwd = cached?.cwd ?? req.cwdNormalized;

        conn.replayingSessions.add(sessionId);
        let loadRes: unknown;
        currentPhase = "session_load";
        try {
          loadRes = await raceWithAbort(
            conn.request("session/load", {
              sessionId,
              cwd: loadCwd,
              mcpServers: [],
            }),
          );
        } finally {
          conn.replayingSessions.delete(sessionId);
        }
        currentPhase = "session_setup";

        const info = parseConfigInfo(loadRes);
        conn.liveModels = info.liveModels;

        const desiredModel = req.model ?? cached?.model;
        const currentModel = info.currentModel;
        if (desiredModel !== undefined) {
          const modelRes = resolveModel({
            requestedModel: desiredModel,
            taskType: effectiveTaskType ?? "code",
            liveModels: conn.liveModels,
            currentModel,
          });
          if (!modelRes.ok) {
            return this.makeError(
              modelRes.error_code,
              modelRes.message,
              this.getSessionIdForError(sessionId),
              null,
              startTime,
            );
          }
          targetModel = modelRes.model;
        } else {
          if (!currentModel || !isGeminiModel(currentModel)) {
            return this.makeError(
              "model_not_found",
              `Loaded session model "${currentModel ?? "unknown"}" is not a Gemini model.`,
              this.getSessionIdForError(sessionId),
              null,
              startTime,
            );
          }
          targetModel = currentModel;
        }

        const cfgRes = await this.applySessionConfig({
          conn,
          sessionId,
          targetModel,
          currentModel,
          thoughtMode: cached ? "cached_followup" : "cold_load",
          requestedThoughtLevel: req.thoughtLevel,
          effectiveTaskType,
          sessionThoughtLevel: cached?.thoughtLevel ?? null,
          liveCurrentThoughtLevel: info.currentThoughtLevel,
          supportedThoughtLevels: info.supportedThoughtLevels,
          cachedRecord: cached,
          raceWithAbort,
        });
        if (!cfgRes.ok) {
          return this.makeError(
            cfgRes.error_code,
            cfgRes.message,
            this.getSessionIdForError(sessionId),
            null,
            startTime,
          );
        }
        targetThoughtLevel = cfgRes.thoughtLevel;
        supportedThoughtLevels = cfgRes.supportedThoughtLevels;
      }

      this.sessions.set(sessionId, {
        cwd: cached?.cwd ?? req.cwdNormalized,
        taskType: effectiveTaskType,
        model: targetModel,
        thoughtLevel: targetThoughtLevel,
        supportedThoughtLevels,
        conn,
      });

      const denyExec = shouldDenyExec(
        req.denyExec,
        process.env.AGY_SUBAGENT_DENY_READONLY_EXEC,
        effectiveTaskType,
      );

      turnState = {
        sessionId,
        denyExec,
        cancelling: false,
        overflowed: false,
        responseChunks: [],
        responseBytes: 0,
        toolCallsMap: new Map(),
        askedToolCallIds: new Set(),
        toolErrorsMap: new Map(),
        toolNames: new Map(),
        toolCallsCount: 0,
        lastUsageUpdate: null,
        onProgress: opts.onProgress,
        onOverflow: () => {
          replyOverflowed = true;
          overflowController.abort();
        },
      };
      conn.activeTurns.set(sessionId, turnState);

      this.logEvent("turn_start", {
        session_id: sessionId,
        pid: conn.pid ?? null,
        duration_ms: null,
        error_code: null,
      });

      promptInFlight = true;
      currentPhase = "prompt";
      activePromptPromise = conn.request("session/prompt", {
        sessionId,
        prompt: [
          {
            type: "text",
            text: appendOutputContract(
              appendSkillContract(
                turnPrompt,
                resolveSkill(req.skill, process.env.AGY_SUBAGENT_REVIEW_SKILL, effectiveTaskType),
              ),
              req.digest,
              req.jsonSchema,
            ),
          },
        ],
      });

      const promptRes = await raceWithAbort(activePromptPromise);
      promptInFlight = false;
      const promptObj = (
        promptRes && typeof promptRes === "object" ? promptRes : {}
      ) as Record<string, unknown>;
      const stopReason =
        typeof promptObj.stopReason === "string"
          ? promptObj.stopReason
          : "end_turn";
      const usage =
        (promptObj.usage && typeof promptObj.usage === "object"
          ? (promptObj.usage as Record<string, unknown>)
          : null) ?? turnState.lastUsageUpdate;

      const data: AgyRunSuccess = {
        session_id: sessionId,
        model: targetModel,
        thought_level: targetThoughtLevel,
        response: turnState.responseChunks.join(""),
        tool_calls_count: turnState.toolCallsCount,
        usage,
        duration_ms: Date.now() - startTime,
        stop_reason: stopReason,
      };
      if (req.verbose) {
        data.tool_calls = Array.from(turnState.toolCallsMap.values());
      }
      const toolErrors = summarizeToolErrors(turnState.toolErrorsMap.values());
      if (toolErrors.length > 0) {
        data.tool_errors = toolErrors;
        const warnings = warningsFor(toolErrors);
        if (warnings.length > 0) data.warnings = warnings;
      }
      const asked = turnState.askedToolCallIds;
      if (
        turnState.denyExec &&
        Array.from(turnState.toolCallsMap).some(
          ([id, t]) =>
            t.kind === "execute" && t.status === "completed" && !asked.has(id),
        )
      ) {
        data.warnings = [
          ...(data.warnings ?? []),
          "deny_exec was not enforced: agy ran a command without asking. agy skips permission requests when toolPermission is always-proceed; set request-review or strict in agy's settings.json, or wrap the child with a read-only sandbox via AGY_SUBAGENT_ACP_CMD.",
        ];
      }

      if (req.jsonValidator) {
        const parsed = parseJsonReply(data.response);
        const check = req.jsonValidator(parsed);
        if (parsed === undefined || !check.valid) {
          return this.makeError(
            "schema_mismatch",
            `${parsed === undefined ? "reply is not JSON" : check.errorMessage}; reply starts: ${data.response.slice(0, 200)}`,
            sessionId,
            usage,
            startTime,
          );
        }
        data.structured_output = parsed;
      }

      this.logEvent("turn_end", {
        session_id: sessionId,
        pid: conn.pid ?? null,
        duration_ms: data.duration_ms,
        error_code: null,
      });

      return { ok: true, data };
    } catch (err) {
      const msg = (err as Error).message;
      const sid = claimedSessionId ? this.getSessionIdForError(claimedSessionId) : null;

      if (msg === "__CLOSING_WAIT_TIMEOUT__") {
        return this.makeError(
          "protocol_error",
          "Previous ACP child did not close in time.",
          sid,
          null,
          startTime,
        );
      }

      if (msg === "__ABORTED__") {
        const cancelCode: ErrorCode | "cancelled" = replyOverflowed
          ? "protocol_error"
          : timedOut
            ? "timeout"
            : "cancelled";

        if (conn && turnState && promptInFlight) {
          turnState.cancelling = true;
          conn.notify("session/cancel", { sessionId: turnState.sessionId });
          this.logEvent("cancel", {
            session_id: turnState.sessionId,
            pid: conn.pid ?? null,
            duration_ms: Date.now() - startTime,
            error_code: cancelCode,
          });

          const graceMs = parseCancelGraceMs(
            process.env.AGY_SUBAGENT_CANCEL_GRACE_MS,
          );
          const settled = await Promise.race([
            conn.closedPromise.then(() => true),
            activePromptPromise
              ? activePromptPromise.then(
                  () => true,
                  () => true,
                )
              : Promise.resolve(true),
            new Promise<boolean>((resolve) => {
              const t = setTimeout(() => resolve(false), graceMs);
              t.unref();
            }),
          ]);

          if (!settled && !conn.closing) {
            this.retireConn(conn);
            if (conn.activeCount <= 1) {
              this.logEvent("kill", { pid: conn.pid ?? null });
              conn.kill(0);
            } else if (claimedSessionId && activePromptPromise) {
              keepSessionLockedUntilOrphanSettles = true;
              const lockedSid = claimedSessionId;
              const lockedConn = conn;
              Promise.race([
                activePromptPromise.then(
                  () => {},
                  () => {},
                ),
                lockedConn.closedPromise,
              ]).then(() => {
                this.activeSessions.delete(lockedSid);
              });
            }
          }
        } else if (conn && waitingOnPreReadyAbort) {
          // Waiting on closing child or shared startup handshake: only kill if no other waiters
          if (conn.activeCount <= 1) {
            this.retireOrKill(conn, 0);
          }
        } else if (conn && !promptInFlight) {
          // Pre-prompt abort during session/load or set_config_option: 0ms grace
          if (conn.activeCount <= 1) {
            this.retireOrKill(conn, 0);
          } else {
            this.retireConn(conn);
          }
        }

        const duration = Date.now() - startTime;
        this.logEvent("turn_end", {
          session_id: claimedSessionId ?? null,
          pid: conn?.pid ?? null,
          duration_ms: duration,
          error_code: cancelCode,
        });

        const failed = this.makeError(
          timedOut && !replyOverflowed ? "timeout" : "protocol_error",
          replyOverflowed
            ? "ACP response exceeded 4 MiB limit."
            : timedOut
              ? `agy_run timed out after ${req.timeoutMs} ms.`
              : "agy_run was cancelled by the client.",
          sid,
          timedOut && !replyOverflowed ? (turnState?.lastUsageUpdate ?? null) : null,
          startTime,
        );
        const partialText = turnState?.responseChunks.join("") ?? "";
        if (timedOut && !replyOverflowed && partialText && !failed.ok) {
          failed.error.partial_response = partialText;
        }
        return failed;
      }

      if (conn && conn.closing) {
        await conn.closedPromise;
      }

      const classified = classifyError(
        err instanceof RpcError ? { code: err.code, message: err.message } : null,
        conn ? conn.getStderrSince(stderrOffset) : "",
        currentPhase,
      );

      if (classified.evictSession && claimedSessionId) {
        this.sessions.delete(claimedSessionId);
      }

      const finalSid = classified.evictSession ? null : sid;
      this.logEvent("turn_end", {
        session_id: finalSid,
        pid: conn?.pid ?? null,
        duration_ms: Date.now() - startTime,
        error_code: classified.error_code,
      });

      return this.makeError(
        classified.error_code,
        classified.message,
        finalSid,
        null,
        startTime,
      );
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (conn && turnState) {
        conn.activeTurns.delete(turnState.sessionId);
      }
      if (conn && callerRegistered) {
        this.releaseCaller(conn);
      }
      cleanupClaimedSession();
    }
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;

    this.shutdownPromise = (async () => {
      const targets = new Set<ChildConn>();
      if (this.activeChild) targets.add(this.activeChild);
      for (const c of this.retiringChildren) targets.add(c);
      this.activeChild = null;

      this.logEvent("shutdown", {
        session_id: null,
        pid: null,
        duration_ms: null,
        error_code: null,
      });

      const closes: Array<Promise<void>> = [];
      for (const c of targets) {
        c.kill(1000);
        closes.push(c.closedPromise);
      }

      await Promise.race([
        Promise.all(closes),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1500);
          t.unref();
        }),
      ]);
    })();

    return this.shutdownPromise;
  }
}
