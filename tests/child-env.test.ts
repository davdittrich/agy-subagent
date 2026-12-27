import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const serverCjsPath = path.join(repoRoot, "dist", "server.cjs");
const fakeAcpPath = path.join(repoRoot, "tests", "fake-acp.mjs");

describe("ACP child environment", () => {
  it("strips CLAUDE_PLUGIN_ vars from the agy child environment", async () => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    delete env.AGY_SUBAGENT_DEPTH;
    env.AGY_SUBAGENT_ACP_CMD = JSON.stringify([process.execPath, fakeAcpPath]);
    env.CLAUDE_PLUGIN_ROOT = "/plugin/root";
    env.CLAUDE_PLUGIN_DATA = "/plugin/data";
    env.CHILD_ENV_MARKER = "kept";

    const client = new Client({ name: "child-env-test", version: "0.1.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [serverCjsPath],
        env,
        cwd: os.tmpdir(),
        stderr: "pipe",
      }),
    );
    try {
      const res = await client.callTool({
        name: "agy_run",
        arguments: { prompt: "dump [ENV_DUMP]", task_type: "review" },
      });
      assert.equal(res.isError, false);
      const content = res.content as Array<{ type: string; text: string }>;
      const body = JSON.parse(content[0]!.text) as { response: string };
      const seen = JSON.parse(body.response.match(/env=(\{.*\})/)![1]!) as Record<
        string,
        string | null
      >;
      assert.equal(seen.root, null);
      assert.equal(seen.data, null);
      assert.equal(seen.marker, "kept");
      assert.equal(seen.path, process.env.PATH);
    } finally {
      await client.close();
    }
  });
});
