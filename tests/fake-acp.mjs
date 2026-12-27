import fs from "node:fs";
import readline from "node:readline";

const stateFile = process.env.FAKE_ACP_STATE_FILE || "";
const supportsSystemPromptAppend =
  process.env.FAKE_ACP_NO_META_APPEND !== "1";

const DEFAULT_MODELS = [
  "claude-sonnet-5.5",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-pro-orchestrator-neon",
];

function loadPersistedSessions() {
  if (!stateFile) return {};
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}

function savePersistedSessions(sessions) {
  if (!stateFile) return;
  try {
    fs.writeFileSync(stateFile, JSON.stringify(sessions), "utf8");
  } catch {
    // ignore
  }
}

const sessions = new Map(Object.entries(loadPersistedSessions()));
let sessionSeq = sessions.size;
const activePrompts = new Map();

function writeMsg(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function buildConfigOptions(session) {
  const thoughtOptions =
    session.model === "gemini-no-thought"
      ? undefined
      : [
          { value: "low" },
          { value: "medium" },
          { value: "high" },
          { value: "xhigh" },
        ];

  const opts = [
    {
      id: "model",
      currentValue: session.model,
      options: DEFAULT_MODELS.map((m) => ({ value: m })),
    },
  ];
  if (thoughtOptions) {
    opts.push({
      id: "thought_level",
      currentValue: session.thought_level,
      options: thoughtOptions,
    });
  }
  return opts;
}

function buildModelsField(session) {
  return {
    currentModelId: session.model,
    availableModels: DEFAULT_MODELS.map((m) => ({ modelId: m, name: m })),
  };
}

let nextInboundReqId = 1;
const pendingInbound = new Map();

function sendInboundRequest(method, params) {
  const id = `srv-${nextInboundReqId++}`;
  return new Promise((resolve, reject) => {
    pendingInbound.set(id, { resolve, reject });
    writeMsg({ jsonrpc: "2.0", id, method, params });
  });
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to our inbound request
  if (msg.id !== undefined && !msg.method) {
    const p = pendingInbound.get(msg.id);
    if (p) {
      pendingInbound.delete(msg.id);
      if (msg.error) p.reject(msg.error);
      else p.resolve(msg.result);
    }
    return;
  }

  // Notification
  if (msg.id === undefined && msg.method === "session/cancel") {
    const sid = msg.params?.sessionId;
    const active = activePrompts.get(sid);
    if (active && !active.hangCancel) {
      active.cancelled = true;
      if (active.timer) clearTimeout(active.timer);
      activePrompts.delete(sid);
      writeMsg({
        jsonrpc: "2.0",
        id: active.rpcId,
        result: {
          stopReason: "cancelled",
          usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
        },
      });
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === "initialize") {
    if (process.env.FAKE_ACP_INIT_AUTH_ERROR === "1") {
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "UNAUTHENTICATED: login required" },
      });
      return;
    }
    if (process.env.FAKE_ACP_INIT_INVALID === "1") {
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "invalid initialize params" },
      });
      return;
    }
    writeMsg({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          _meta: {
            antigravity: {
              systemPrompt: { append: supportsSystemPromptAppend },
            },
          },
        },
      },
    });
    return;
  }

  if (method === "session/new") {
    sessionSeq += 1;
    const sessionId = `sess-${process.pid}-${sessionSeq}`;
    const session = {
      sessionId,
      cwd: params?.cwd ?? process.cwd(),
      model: "gemini-4-neon",
      thought_level: "high",
      systemPromptAppend:
        params?._meta?.antigravity?.systemPrompt?.append ?? null,
      turns: 0,
    };
    sessions.set(sessionId, session);
    savePersistedSessions(Object.fromEntries(sessions));
    writeMsg({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        models: buildModelsField(session),
        configOptions: buildConfigOptions(session),
      },
    });
    return;
  }

  if (method === "session/load") {
    const sid = params?.sessionId;
    const session = sessions.get(sid);
    if (!session) {
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32002, message: `Session ${sid} not found` },
      });
      return;
    }
    if (process.env.FAKE_ACP_LOAD_CRASH === "1") {
      process.stderr.write("Session not found\n");
      process.exit(1);
    }
    // Emit replayed history updates before responding (must be dropped by AcpRunner!)
    writeMsg({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "REPLAYED_HISTORY_MUST_BE_DROPPED" },
        },
      },
    });
    writeMsg({
      jsonrpc: "2.0",
      id,
      result: {
        models: buildModelsField(session),
        configOptions: buildConfigOptions(session),
      },
    });
    return;
  }

  if (method === "session/set_config_option") {
    const sid = params?.sessionId;
    const session = sessions.get(sid);
    if (!session) {
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32002, message: "Session not found" },
      });
      return;
    }
    session.cfgCalls = (session.cfgCalls ?? 0) + 1;
    if (params?.configId === "model") {
      session.model = params.value;
    } else if (params?.configId === "thought_level") {
      if (
        process.env.FAKE_ACP_REJECT_THOUGHT_FOR_HYDROGEN === "1" &&
        session.model === "gemini-4-hydrogen"
      ) {
        writeMsg({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid thought_level for hydrogen" },
        });
        return;
      }
      session.thought_level = params.value;
    }
    savePersistedSessions(Object.fromEntries(sessions));
    writeMsg({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: buildConfigOptions(session),
      },
    });
    return;
  }

  if (method === "session/prompt") {
    const sid = params?.sessionId;
    const session = sessions.get(sid);
    if (!session) {
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32002, message: "Session not found" },
      });
      return;
    }
    session.turns += 1;
    savePersistedSessions(Object.fromEntries(sessions));

    const promptText = params?.prompt?.[0]?.text ?? "";

    if (promptText.includes("[CRASH_NOW]")) {
      process.exit(1);
    }

    if (promptText.includes("[MALFORMED_JSON]")) {
      process.stdout.write("{not valid json\n");
      return;
    }

    if (promptText.includes("[OVERFLOW_LINE]")) {
      const big = "a".repeat(4 * 1024 * 1024 + 64);
      process.stdout.write(`${JSON.stringify({ big })}\n`);
      return;
    }

    if (promptText.includes("[OVERFLOW_REPLY]")) {
      const chunk = "x".repeat(1024 * 1024);
      for (let i = 0; i < 5; i += 1) {
        writeMsg({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: chunk },
            },
          },
        });
      }
      return;
    }

    if (promptText.includes("[AUTH_STDERR_ERROR]")) {
      process.stderr.write("fatal: UNAUTHENTICATED please login\n");
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "Command failed" },
      });
      return;
    }

    const slowFail = promptText.match(/\[SLOW_FAIL:(\d+)\]/);
    if (slowFail) {
      await new Promise((r) => setTimeout(r, Number(slowFail[1])));
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "Command failed" },
      });
      return;
    }

    if (promptText.includes("[QUOTA_ERROR]")) {
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "RESOURCE_EXHAUSTED: HTTP 429" },
      });
      return;
    }

    if (promptText.includes("[PROMPT_INVALID_PARAMS]")) {
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "bad prompt shape" },
      });
      return;
    }

    if (promptText.includes("[UNEXPECTED_REQ]")) {
      try {
        await sendInboundRequest("custom/unknown_method", {});
      } catch (err) {
        writeMsg({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `unexpected_err=${err.code}`,
              },
            },
          },
        });
      }
    }

    if (promptText.includes("[AGY_ALWAYS_PROCEED]")) {
      // agy with toolPermission=always-proceed: runs the command, never asks.
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-exec-1",
            kind: "execute",
            title: "Run shell",
            status: "in_progress",
          },
        },
      });
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-exec-1",
            status: "completed",
          },
        },
      });
    }

    const sendUpdate = (update) =>
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update },
      });

    if (promptText.includes("[NOID_UPDATES]")) {
      sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-n1", kind: "read", status: "in_progress" });
      for (let i = 0; i < 3; i += 1) {
        sendUpdate({ sessionUpdate: "tool_call_update", status: "completed" });
      }
    }

    if (promptText.includes("[UNASKED_EXEC:noid]")) {
      sendUpdate({ sessionUpdate: "tool_call_update", kind: "execute", status: "completed" });
    }
    if (promptText.includes("[UNASKED_EXEC:failed]")) {
      sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-f1", kind: "execute", status: "in_progress" });
      sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-f1", status: "failed" });
    }
    if (promptText.includes("[UNASKED_EXEC:nokind]")) {
      sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-k1", status: "completed" });
    }
    if (promptText.includes("[UNASKED_EXEC:pastcap]")) {
      for (let i = 0; i < 1000; i += 1) {
        sendUpdate({ sessionUpdate: "tool_call", toolCallId: `tc-cap-${i}`, kind: "read", status: "completed" });
      }
      sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-cap-x", kind: "execute", status: "completed" });
    }
    if (promptText.includes("[NAMED_FAIL_PASTCAP]")) {
      for (let i = 0; i < 1000; i += 1) {
        sendUpdate({ sessionUpdate: "tool_call", toolCallId: `tc-cap-${i}`, kind: "read", status: "completed" });
      }
      sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-x", name: "run_command", status: "in_progress" });
      sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-x", status: "failed" });
    }
    if (promptText.includes("[ASKED_EXEC_COMPLETED]")) {
      sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-a1", kind: "execute", status: "pending" });
      await sendInboundRequest("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc-a1", kind: "execute", title: "Run shell" },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-a1", status: "completed" });
    }

    if (promptText.includes("[PERM_EXEC]")) {
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-exec-1",
            kind: "execute",
            title: "Run shell",
            status: "pending",
          },
        },
      });
      const permRes = await sendInboundRequest("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc-exec-1", kind: "execute", title: "Run shell" },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `perm=${JSON.stringify(permRes.outcome)}`,
            },
          },
        },
      });
    }

    if (promptText.includes("[PERM_ALLOW_ALWAYS_ONLY]")) {
      const permRes = await sendInboundRequest("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc-read-1", kind: "read" },
        options: [{ optionId: "opt-always", kind: "allow_always" }],
      });
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `perm=${JSON.stringify(permRes.outcome)}`,
            },
          },
        },
      });
    }

    if (promptText.includes("[PERM_NOKIND]")) {
      const permRes = await sendInboundRequest("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc-nk-1" },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny-always", kind: "reject_always" },
        ],
      });
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `perm=${JSON.stringify(permRes.outcome)}`,
            },
          },
        },
      });
    }

    if (promptText.includes("[TOOL_CALL]")) {
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            kind: "read",
            title: "Read src/acp.ts",
            status: "in_progress",
          },
        },
      });
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "completed",
          },
        },
      });
    }

    // [TOOL_FAIL:<sandbox|mount|other|exit|echo|hook>:<n>] emits n tool calls in the shape real agy
    // uses: a sandbox failure is status "completed" with the failure in rawOutput.output.
    const failMatch = promptText.match(/\[TOOL_FAIL:(\w+):(\d+)\]/);
    if (failMatch) {
      const outputs = {
        sandbox:
          "Command failed to run: connecting to sandbox server: read unix @->@: recvmsg: connection reset by peer.\n\nNo output from the command.",
        mount:
          "Command failed to run: sbox: mount /media: operation not permitted\n\nNo output from the command.",
        other: "boom",
        exit: "Command exited with code 1.\n\nCommand output:\nnope",
        // stdout of a command that ran and exited 0 happens to contain the failure phrase
        echo: "Command exited with code 0.\n\nCommand output:\nCommand failed to run: old log line\n",
        hook: "Tool call denied by pre-tool hook: nope",
      };
      for (let i = 0; i < Number(failMatch[2]); i += 1) {
        const common = {
          toolCallId: `tc-fail-${i}`,
          name: "run_command",
          kind: "execute",
          title: `echo ${i}`,
        };
        const stamp = `Created At: 2026-12-02T23:22:4${i}+01:00\nCompleted At: 2026-12-02T23:22:5${i}+01:00\n`;
        const kind = failMatch[1];
        writeMsg({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "tool_call", ...common, status: "in_progress" },
          },
        });
        writeMsg({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              ...common,
              status: kind === "other" ? "failed" : "completed",
              rawOutput: {
                output: stamp + outputs[kind],
                ...(kind === "echo" || kind === "exit" ? { exit_code: kind === "echo" ? 0 : 1 } : {}),
              },
            },
          },
        });
      }
    }

    const jsonChunks = promptText.includes("[JSON_OK]")
      ? ['```json\n{"c":', '"red"}\n```']
      : promptText.includes("[JSON_BAD]")
        ? ['{"c": 1}']
        : null;
    if (jsonChunks) {
      for (const text of jsonChunks) {
        writeMsg({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          },
        });
      }
      writeMsg({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        },
      });
      return;
    }

    if (promptText.includes("[ENV_DUMP]")) {
      const seen = {
        root: process.env.CLAUDE_PLUGIN_ROOT ?? null,
        data: process.env.CLAUDE_PLUGIN_DATA ?? null,
        marker: process.env.CHILD_ENV_MARKER ?? null,
        path: process.env.PATH ?? null,
        depth: process.env.AGY_SUBAGENT_DEPTH ?? null,
      };
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `env=${JSON.stringify(seen)}\n` },
          },
        },
      });
    }

    const slowMatch = promptText.match(/\[SLOW:(\d+)\]/);
    const hangCancel = promptText.includes("[HANG_CANCEL]");
    const delayMs = slowMatch ? Number(slowMatch[1]) : 0;

    if (delayMs > 0) {
      if (promptText.includes("[PARTIAL]")) {
        writeMsg({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "partial text" },
            },
          },
        });
      }
      writeMsg({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "usage_update",
            usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 },
          },
        },
      });
      const entry = { rpcId: id, hangCancel, cancelled: false, timer: null };
      entry.timer = setTimeout(() => {
        activePrompts.delete(sid);
        if (entry.cancelled) return;
        writeMsg({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `pid=${process.pid} turn=${session.turns} cwd=${session.cwd}`,
              },
            },
          },
        });
        writeMsg({
          jsonrpc: "2.0",
          id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          },
        });
      }, delayMs);
      activePrompts.set(sid, entry);
      return;
    }

    writeMsg({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `pid=${process.pid} turn=${session.turns} cwd=${session.cwd} cfgcalls=${session.cfgCalls ?? 0} sys=${session.systemPromptAppend ?? "none"} prompt=${promptText}`,
          },
        },
      },
    });

    writeMsg({
      jsonrpc: "2.0",
      id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      },
    });
  }
});
