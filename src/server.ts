import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { AcpRunner, type ProgressInfo } from "./acp.js";

const runner = new AcpRunner();

const server = new McpServer({
  name: "agy-subagent",
  version: "0.1.0",
});

server.registerTool(
  "agy_run",
  {
    title: "Run Antigravity Gemini Subagent",
    description:
      "Run a Gemini 4 or Orchestrator subagent via agy acp --sandbox. " +
      "Capabilities: can read/edit workspace files, run sandboxed shell commands, and call external MCP tools " +
      "(set deny_exec: true or AGY_SUBAGENT_DENY_READONLY_EXEC=1 to reject execute permissions). " +
      "Reuse session_id for warm multi-turn follow-ups.",
    inputSchema: {
      prompt: z
        .string()
        .describe("Task instruction for the Gemini subagent (non-empty)."),
      session_id: z
        .string()
        .optional()
        .describe("Existing session_id to resume a warm or crashed session."),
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
          "Live Gemini model ID (^gemini-) or alias: hydrogen | neon | carbon | orchestrator.",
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
        .describe("Absolute working directory for the session."),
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
