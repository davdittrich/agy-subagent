import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverCjsPath = path.join(repoRoot, "dist", "server.cjs");
const fakeAcpPath = path.join(repoRoot, "tests", "fake-acp.mjs");

async function withServer<T>(
  opts: { client?: string; env?: Record<string, string>; cwd?: string },
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  delete env.AGY_SUBAGENT_DEPTH;
  env.AGY_SUBAGENT_ACP_CMD = JSON.stringify([process.execPath, fakeAcpPath]);
  Object.assign(env, opts.env);
  const client = new Client({ name: opts.client ?? "host-test", version: "0.1.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [serverCjsPath],
      env,
      cwd: opts.cwd ?? os.tmpdir(),
      stderr: "pipe",
    }),
  );
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function run(client: Client, args: Record<string, unknown>) {
  const res = await client.callTool({ name: "agy_run", arguments: args });
  const text = (res.content as Array<{ text: string }>)[0]!.text;
  return { isError: res.isError, text };
}

describe("the own agent never gets the tool", () => {
  for (const [label, opts] of [
    ["client antigravity-client", { client: "antigravity-client" }],
    ["AGY_SUBAGENT_DEPTH=1", { env: { AGY_SUBAGENT_DEPTH: "1" } }],
  ] as const) {
    it(`hides agy_run and rejects a direct call: ${label}`, async () => {
      await withServer(opts, async (client) => {
        assert.deepEqual((await client.listTools()).tools, []);
        const res = await run(client, { prompt: "hi" });
        assert.equal(res.isError, true);
        assert.match(res.text, /agy_run disabled/);
      });
    });
  }

  it("offers agy_run to another agent", async () => {
    await withServer({ client: "codex-mcp-client" }, async (client) => {
      assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["agy_run"]);
    });
  });

  it("marks the agy child with AGY_SUBAGENT_DEPTH=1", async () => {
    await withServer({}, async (client) => {
      const res = await run(client, { prompt: "dump [ENV_DUMP]" });
      const body = JSON.parse(res.text) as { response: string };
      assert.equal(JSON.parse(body.response.match(/env=(\{.*\})/)![1]!).depth, "1");
    });
  });
});

describe("a server that runs in its own plugin directory", () => {
  it("requires cwd for a new session and a cold resume", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-host-"));
    const stateFile = path.join(tmp, "sessions.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ cold: { sessionId: "cold", cwd: tmp, model: "gemini-4-carbon", thought_level: "low", turns: 1 } }),
    );
    try {
      await withServer({ cwd: repoRoot, env: { FAKE_ACP_STATE_FILE: stateFile } }, async (client) => {
        for (const args of [{ prompt: "new" }, { prompt: "resume", session_id: "cold" }]) {
          const res = await run(client, args);
          assert.equal(res.isError, true, res.text);
          const body = JSON.parse(res.text);
          assert.equal(body.error_code, "invalid_request");
          assert.match(body.message, /Pass cwd/);
        }
        const fresh = await run(client, { prompt: "new", cwd: tmp });
        assert.equal(fresh.isError, false, fresh.text);
        const cold = await run(client, { prompt: "resume", session_id: "cold", cwd: tmp });
        assert.equal(cold.isError, false, cold.text);
        // A cached session knows its cwd.
        const warm = await run(client, { prompt: "again", session_id: "cold" });
        assert.equal(warm.isError, false, warm.text);
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
