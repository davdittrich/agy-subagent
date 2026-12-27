import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as routing from "../src/routing.js";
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
    delete env.AGY_SUBAGENT_DEPTH;
    env.AGY_SUBAGENT_ACP_CMD = JSON.stringify([process.execPath, fakeAcpPath]);
    const client = new Client({ name: "tool-errors-test", version: "0.1.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [serverCjsPath],
        env,
        cwd: os.tmpdir(),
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

      // A hook denial that agy reports as a completed call still warns.
      const hook = await run("go [TOOL_FAIL:hook:1]");
      assert.deepEqual(hook.tool_errors, [
        { tool: "run_command", error: "Tool call denied by pre-tool hook: nope", count: 1 },
      ]);
      assert.equal((hook.warnings as string[]).length, 1);

      // A failed call past the tool-call cap keeps no name: the label falls back to "tool".
      const pastCap = await run("go [NAMED_FAIL_PASTCAP]");
      assert.deepEqual(pastCap.tool_errors, [{ tool: "tool", error: "failed", count: 1 }]);

      // A command that ran and exited non-zero is no tool failure; clean runs add no keys.
      // Command stdout that contains the failure phrase is no failure either.
      for (const prompt of ["go [TOOL_FAIL:exit:1]", "go [TOOL_FAIL:echo:1]", "go [TOOL_CALL]", "go"]) {
        const clean = await run(prompt);
        assert.equal(clean.tool_errors, undefined, prompt);
        assert.equal(clean.warnings, undefined, prompt);
      }
    } finally {
      await client.close();
    }
  });
});

describe("turnReport", () => {
  const base = { denyExec: false, ranUnaskedExec: false, toolCalls: [], toolErrors: [] };
  const fail = { tool: "run_command", error: SANDBOX_LINE };

  it("is empty for a clean turn and keeps absent fields absent", () => {
    assert.deepEqual(routing.turnReport(base, false), {});
  });

  it("returns tool_calls only when verbose", () => {
    const toolCalls = [{ kind: "read", title: "Read x", status: "completed" }];
    assert.deepEqual(routing.turnReport({ ...base, toolCalls }, true), { tool_calls: toolCalls });
    assert.deepEqual(routing.turnReport({ ...base, toolCalls }, false), {});
  });

  it("summarizes tool errors and adds the known-cause warning", () => {
    const r = routing.turnReport({ ...base, toolErrors: [fail, fail] }, false);
    assert.deepEqual(r.tool_errors, [{ ...fail, count: 2 }]);
    assert.equal(r.warnings?.length, 1);
    assert.match(r.warnings![0], /sandbox could not start/);
  });

  it("warns that deny_exec was not enforced only when denied and an unasked exec ran", () => {
    const warn = (denyExec: boolean, ranUnaskedExec: boolean) =>
      routing.turnReport({ ...base, denyExec, ranUnaskedExec }, false).warnings;
    assert.match(warn(true, true)![0], /^deny_exec was not enforced: agy ran a command without asking\./);
    assert.equal(warn(true, false), undefined);
    assert.equal(warn(false, true), undefined);
    const both = routing.turnReport(
      { ...base, denyExec: true, ranUnaskedExec: true, toolErrors: [fail] },
      false,
    );
    assert.equal(both.warnings?.length, 2);
  });
});

describe("tool failure naming", () => {
  it("keeps one tool name when a partial update omits name", () => {
    const output = `Created At: 2026-12-02T23:22:41+01:00\n${SANDBOX_LINE}\n`;
    const full = routing.toolFailure({ name: "run_command", kind: "execute", rawOutput: { output } });
    const partial = routing.toolFailure({ rawOutput: { output } }, "run_command");
    const kindOnly = routing.toolFailure({ kind: "execute", rawOutput: { output } }, "run_command");
    assert.deepEqual(
      routing.summarizeToolErrors([full!, partial!, kindOnly!]),
      [{ tool: "run_command", error: SANDBOX_LINE, count: 3 }],
    );
  });
});
