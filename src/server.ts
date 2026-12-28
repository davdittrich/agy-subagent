import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { AcpRunner, type ProgressInfo } from "./acp.js";
import pkg from "../package.json" with { type: "json" };

const runner = new AcpRunner();

const server = new McpServer({
  name: "agy-subagent",
  version: pkg.version,
});

const tool = server.registerTool(
  "agy_run",
  {
    title: "Run Antigravity Gemini Subagent",
    description:
      "Run a Gemini 4 or Orchestrator subagent via agy acp --sandbox. " +
      "Capabilities: can read/edit workspace files, run sandboxed shell commands, and call external MCP tools " +
      "(set deny_exec: true or AGY_SUBAGENT_DENY_READONLY_EXEC=1 to reject execute permissions; holds only when agy asks, i.e. toolPermission request-review or strict, else the result warns; edits are not covered). " +
      "Reuse session_id for warm multi-turn follow-ups.",
    inputSchema: {
      prompt: z
        .string()
        .describe("Task instruction for the Gemini subagent (non-empty)."),
      session_id: z
        .string()
        .optional()
        .describe(
          "Omit for a fresh session with no prior context. Pass the id from an earlier result to continue it; its history grows each turn.",
        ),
      task_type: z
        .string()
        .optional()
        .describe(
          "Routing intent: search | review | code (default: code on Turn 1).",
        ),
      model: z
        .string()
        .optional()
        .describe(
          "Live Gemini model ID (^gemini-) or alias: hydrogen | neon | carbon | orchestrator. Unknown id returns model_not_found listing live ids.",
        ),
      thought_level: z
        .string()
        .optional()
        .describe(
          "Thinking budget override: low | medium | high | xhigh.",
        ),
      cwd: z
        .string()
        .optional()
        .describe("Absolute working directory for the session. Pass the project root."),
      verbose: z
        .boolean()
        .optional()
        .describe("Include tool_calls summary array in output (default: false)."),
      deny_exec: z
        .boolean()
        .optional()
        .describe(
          "Reject execute permission callbacks (true denies on any task_type; false overrides AGY_SUBAGENT_DENY_READONLY_EXEC=1).",
        ),
      digest: z
        .boolean()
        .optional()
        .describe("Append a digest contract: findings with file:line, no file echoes."),
      skill: z
        .string()
        .optional()
        .describe(
          "One or more agy-installed skills (plugin:skill or skill), separated by spaces, for agy to follow in that order. Pass every skill the user names for agy. Review turns default to env AGY_SUBAGENT_REVIEW_SKILL. agy replies SKILL_NOT_FOUND with the names it lacks.",
        ),
      json_schema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "JSON Schema the reply must match; parsed value in structured_output, else error schema_mismatch.",
        ),
      timeout_ms: z
        .number()
        .optional()
        .describe("Optional turn timeout in milliseconds (integer 1..2147483647)."),
    },
  },
  async (args, extra) => {
    const progressToken = extra._meta?.progressToken;
    let progressCounter = 0;
    let lastSentAt = 0;
    let trailingTimer: NodeJS.Timeout | null = null;
    let pendingMessage: string | null = null;
    let settled = false;

    const clearTrailingTimer = () => {
      if (trailingTimer) {
        clearTimeout(trailingTimer);
        trailingTimer = null;
      }
    };

    const sendProgressNow = (message: string) => {
      if (settled || extra.signal.aborted || progressToken === undefined) {
        return;
      }
      progressCounter += 1;
      lastSentAt = Date.now();
      extra
        .sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: progressCounter,
            message,
          },
        })
        .catch(() => {});
    };

    const onProgress =
      progressToken === undefined
        ? undefined
        : (info: ProgressInfo) => {
            if (settled || extra.signal.aborted) return;
            const now = Date.now();
            if (lastSentAt === 0 || info.isToolTransition || now - lastSentAt >= 2000) {
              clearTrailingTimer();
              pendingMessage = null;
              sendProgressNow(info.message);
              return;
            }
            pendingMessage = info.message;
            if (!trailingTimer) {
              const wait = Math.max(1, 2000 - (now - lastSentAt));
              trailingTimer = setTimeout(() => {
                trailingTimer = null;
                if (pendingMessage !== null) {
                  const msg = pendingMessage;
                  pendingMessage = null;
                  sendProgressNow(msg);
                }
              }, wait);
              trailingTimer.unref();
            }
          };

    const onAbort = () => {
      settled = true;
      clearTrailingTimer();
    };
    extra.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const result = await runner.run(args, {
        signal: extra.signal,
        onProgress,
      });
      const payload = result.ok ? result.data : result.error;
      return {
        isError: !result.ok,
        content: [{ type: "text", text: JSON.stringify(payload) }],
      };
    } finally {
      settled = true;
      clearTrailingTimer();
      extra.signal.removeEventListener("abort", onAbort);
    }
  },
);

// The model of this agent must never call itself: it does not see the tool.
server.server.oninitialized = () => {
  const client = server.server.getClientVersion()?.name ?? "";
  if (!process.env.AGY_SUBAGENT_DEPTH && !client.startsWith("antigravity")) return;
  tool.disable();
  process.stderr.write("[agy-subagent] agy_run is hidden: the caller is, or runs inside, agy.\n");
};

let exiting = false;
async function shutdownAndExit(): Promise<void> {
  if (exiting) return;
  exiting = true;
  await runner.shutdown();
  process.exit(0);
}

const prevOnError = server.server.onerror;
server.server.onerror = (err) => {
  process.stderr.write(`[agy-subagent] MCP protocol error: ${String(err)}\n`);
  if (prevOnError) prevOnError(err);
};

const prevOnClose = server.server.onclose;
server.server.onclose = () => {
  if (prevOnClose) prevOnClose();
  void shutdownAndExit();
};

process.stdin.on("end", () => void shutdownAndExit());
process.stdin.on("close", () => void shutdownAndExit());
process.stdin.on("error", () => void shutdownAndExit());
process.stdout.on("error", () => void shutdownAndExit());
process.on("SIGINT", () => void shutdownAndExit());
process.on("SIGTERM", () => void shutdownAndExit());

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[agy-subagent] Fatal startup error: ${String(err)}\n`);
  process.exit(1);
});
