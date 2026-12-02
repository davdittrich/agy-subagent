import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const serverCjsPath = path.join(repoRoot, "dist", "server.cjs");
const fakeAcpPath = path.join(repoRoot, "tests", "fake-acp.mjs");

const SANDBOX_LINE =
  "Command failed to run: connecting to sandbox server: read unix @->@: recvmsg: connection reset by peer.";

describe("tool failure reporting", () => {
  it("reports failed tool calls and known-cause warnings", async () => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AGY_SUBAGENT_ACP_CMD = JSON.stringify([process.execPath, fakeAcpPath]);
    const client = new Client({ name: "tool-errors-test", version: "0.1.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [serverCjsPath],
        env,
        stderr: "pipe",
      }),
    );
    const run = async (prompt: string): Promise<Record<string, unknown>> => {
      const res = await client.callTool({
        name: "agy_run",
        arguments: { prompt, task_type: "review" },
      });
      assert.equal(res.isError, false);
      const content = res.content as Array<{ type: string; text: string }>;
      return JSON.parse(content[0]!.text) as Record<string, unknown>;
    };
    try {
      // Two sandbox failures with different timestamps group into one entry; no verbose needed.
      const sandbox = await run("go [TOOL_FAIL:sandbox:2]");
      assert.deepEqual(sandbox.tool_errors, [
        { tool: "run_command", error: SANDBOX_LINE, count: 2 },
      ]);
      const warnings = sandbox.warnings as string[];
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /sandbox/i);
      assert.match(warnings[0]!, /autofs/);
      assert.match(warnings[0]!, /AGY_SUBAGENT_ACP_CMD/);
      assert.equal(sandbox.tool_calls, undefined);

      const mount = await run("go [TOOL_FAIL:mount:1]");
      assert.equal((mount.warnings as string[]).length, 1);

      // Unknown text with status "failed": reported, no known cause.
      const other = await run("go [TOOL_FAIL:other:1]");
      assert.deepEqual(other.tool_errors, [{ tool: "run_command", error: "boom", count: 1 }]);
      assert.equal(other.warnings, undefined);

      // A command that ran and exited non-zero is no tool failure; clean runs add no keys.
      for (const prompt of ["go [TOOL_FAIL:exit:1]", "go [TOOL_CALL]", "go"]) {
        const clean = await run(prompt);
        assert.equal(clean.tool_errors, undefined, prompt);
        assert.equal(clean.warnings, undefined, prompt);
      }
    } finally {
      await client.close();
    }
  });
});
