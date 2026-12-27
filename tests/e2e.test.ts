import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const serverCjsPath = path.join(repoRoot, "dist", "server.cjs");
const fakeAcpPath = path.join(repoRoot, "tests", "fake-acp.mjs");

import { refusalWarning } from "../src/routing.js";
async function withMcpClient<T>(
  extraEnv: Record<string, string>,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "e2e-test-client", version: "0.1.0" });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  delete env.AGY_SUBAGENT_DEPTH;
  env.AGY_SUBAGENT_ACP_CMD = JSON.stringify([process.execPath, fakeAcpPath]);
  Object.assign(env, extraEnv);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverCjsPath],
    env,
    cwd: os.tmpdir(),
    stderr: "pipe",
  });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function parseToolJson(res: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = res.content as Array<{ type: string; text: string }>;
  assert.ok(Array.isArray(content) && content.length > 0);
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

describe("CUJ 1: Cold single-turn agy_run tracer bullet", () => {
  it("defaults code and search turns to gemini-4-hydrogen/medium", async () => {
    await withMcpClient({}, async (client) => {
      for (const args of [{ prompt: "hi" }, { prompt: "hi", task_type: "search" }]) {
        const res = await client.callTool({ name: "agy_run", arguments: args });
        assert.equal(res.isError, false);
        const body = parseToolJson(res);
        assert.equal(body.model, "gemini-4-hydrogen");
        assert.equal(body.thought_level, "medium");
      }
    });
  });

  it("routes review to gemini-4-hydrogen/high, emits progress, and respects verbose flag", async () => {
    await withMcpClient({}, async (client) => {
      const progressEvents: unknown[] = [];
      const res = await client.callTool(
        {
          name: "agy_run",
          arguments: {
            prompt: "Review src/acp.ts [TOOL_CALL]",
            task_type: "review",
            verbose: false,
          },
        },
        undefined,
        {
          onprogress: (p) => progressEvents.push(p),
        },
      );

      assert.equal(res.isError, false);
      const body = parseToolJson(res);
      assert.equal(body.model, "gemini-4-hydrogen");
      assert.equal(body.thought_level, "high");
      assert.equal(body.tool_calls_count, 1);
      assert.equal(body.tool_calls, undefined);
      assert.equal(body.stop_reason, "end_turn");
      assert.ok(typeof body.session_id === "string" && body.session_id.length > 0);
      assert.ok(progressEvents.length >= 1);

      const resVerbose = await client.callTool({
        name: "agy_run",
        arguments: {
          prompt: "Review again [TOOL_CALL]",
          task_type: "review",
          verbose: true,
        },
      });
      assert.equal(resVerbose.isError, false);
      const bodyVerbose = parseToolJson(resVerbose);
      assert.deepEqual(bodyVerbose.tool_calls, [
        { kind: "read", title: "Read src/acp.ts", status: "completed" },
      ]);
    });
  });
});

describe("CUJ 2: Warm multi-turn sessions, follow-up overrides, and crash recovery", () => {
  it("reuses warm session, preserves model across task_type change, and rejects cwd mismatch", async () => {
    await withMcpClient({}, async (client) => {
      const t1 = parseToolJson(
        await client.callTool({
          name: "agy_run",
          arguments: { prompt: "first", task_type: "review" },
        }),
      );
      assert.equal(t1.model, "gemini-4-hydrogen");
      const sid = t1.session_id as string;
      const pid1 = (t1.response as string).match(/pid=(\d+)/)?.[1];

      // Follow-up with task_type: "search" but no model -> keeps session.model (hydrogen)
      const t2 = parseToolJson(
        await client.callTool({
          name: "agy_run",
          arguments: {
            session_id: sid,
            prompt: "follow-up",
            task_type: "search",
          },
        }),
      );
      assert.equal(t2.model, "gemini-4-hydrogen");
      assert.equal(t2.thought_level, "high");
      assert.ok((t2.response as string).includes(`pid=${pid1} turn=2`));
      assert.ok(!(t2.response as string).includes("search_web"));

      // Mismatched cwd fails with invalid_request and preserves session_id
      const badCwd = await client.callTool({
        name: "agy_run",
        arguments: {
          session_id: sid,
          prompt: "bad cwd",
          cwd: path.parse(os.tmpdir()).root,
        },
      });
      assert.equal(badCwd.isError, true);
      const errBody = parseToolJson(badCwd);
      assert.equal(errBody.error_code, "invalid_request");
      assert.equal(errBody.session_id, sid);
    });
  });

  it("keeps a non-default model and thought level on a warm follow-up without re-sending config", async () => {
    await withMcpClient({}, async (client) => {
      const t1 = parseToolJson(
        await client.callTool({
          name: "agy_run",
          arguments: { prompt: "first", task_type: "search", model: "carbon", thought_level: "low" },
        }),
      );
      assert.equal(t1.model, "gemini-4-carbon");
      assert.equal(t1.thought_level, "low");
      assert.ok((t1.response as string).includes("cfgcalls=2"));

      const t2 = parseToolJson(
        await client.callTool({
          name: "agy_run",
          arguments: { session_id: t1.session_id, prompt: "follow-up" },
        }),
      );
      assert.equal(t2.model, "gemini-4-carbon");
      assert.equal(t2.thought_level, "low");
      // The agent already holds both values: the follow-up must send no set_config_option.
      assert.ok((t2.response as string).includes("cfgcalls=2"));
    });
  });

  it("recovers transparently after child crash via session/load and drops replayed updates", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cuj2-"));
    const stateFile = path.join(tmpDir, "sessions.json");
    try {
      await withMcpClient({ FAKE_ACP_STATE_FILE: stateFile }, async (client) => {
        const t1 = parseToolJson(
          await client.callTool({
            name: "agy_run",
            arguments: {
              prompt: "turn 1",
              model: "hydrogen",
              thought_level: "medium",
              cwd: tmpDir,
            },
          }),
        );
        const sid = t1.session_id as string;
        const pid1 = (t1.response as string).match(/pid=(\d+)/)?.[1];

        const crashRes = await client.callTool({
          name: "agy_run",
          arguments: { session_id: sid, prompt: "[CRASH_NOW]" },
        });
        assert.equal(crashRes.isError, true);
        const crashErr = parseToolJson(crashRes);
        assert.equal(crashErr.error_code, "protocol_error");
        assert.equal(crashErr.session_id, sid);

        const t3 = parseToolJson(
          await client.callTool({
            name: "agy_run",
            arguments: { session_id: sid, prompt: "after crash" },
          }),
        );
        const pid2 = (t3.response as string).match(/pid=(\d+)/)?.[1];
        assert.notEqual(pid2, pid1);
        assert.equal(t3.model, "gemini-4-hydrogen");
        assert.equal(t3.thought_level, "medium");
        assert.ok(!(t3.response as string).includes("REPLAYED_HISTORY_MUST_BE_DROPPED"));
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps the session when the child crashes during session/load", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-loadcrash-"));
    const stateFile = path.join(tmpDir, "sessions.json");
    try {
      await withMcpClient(
        { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_LOAD_CRASH: "1" },
        async (client) => {
          const t1 = parseToolJson(
            await client.callTool({ name: "agy_run", arguments: { prompt: "turn 1", cwd: tmpDir } }),
          );
          const sid = t1.session_id as string;
          await client.callTool({ name: "agy_run", arguments: { session_id: sid, prompt: "[CRASH_NOW]" } });
          const res = await client.callTool({
            name: "agy_run",
            arguments: { session_id: sid, prompt: "follow-up" },
          });
          assert.equal(res.isError, true);
          const body = parseToolJson(res);
          assert.equal(body.error_code, "protocol_error");
          assert.equal(body.session_id, sid);
        },
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles cached partial config failure by clearing conn and recovering via session/load", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cuj2-cfg-"));
    const stateFile = path.join(tmpDir, "sessions.json");
    try {
      await withMcpClient(
        {
          FAKE_ACP_STATE_FILE: stateFile,
          FAKE_ACP_REJECT_THOUGHT_FOR_HYDROGEN: "1",
        },
        async (client) => {
          const t1 = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: { prompt: "start", model: "carbon", thought_level: "high" },
            }),
          );
          const sid = t1.session_id as string;

          // Switch model to hydrogen + thought_level low -> model succeeds, thought_level fails -32602
          const failRes = await client.callTool({
            name: "agy_run",
            arguments: {
              session_id: sid,
              prompt: "switch fail",
              model: "hydrogen",
              thought_level: "low",
            },
          });
          assert.equal(failRes.isError, true);
          const failBody = parseToolJson(failRes);
          assert.equal(failBody.error_code, "invalid_request");
          assert.equal(failBody.session_id, sid);

          // Next follow-up without overrides reloads via session/load and uses committed carbon/high
          const t3 = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: { session_id: sid, prompt: "recover" },
            }),
          );
          assert.equal(t3.model, "gemini-4-carbon");
          assert.equal(t3.thought_level, "high");
        },
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports cold uncached session/load with custom cwd and enforces ^gemini-", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cuj2-cold-"));
    const stateFile = path.join(tmpDir, "sessions.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        "cold-gemini-1": {
          sessionId: "cold-gemini-1",
          cwd: tmpDir,
          model: "gemini-4-carbon",
          thought_level: "low",
          turns: 1,
        },
        "cold-claude-1": {
          sessionId: "cold-claude-1",
          cwd: tmpDir,
          model: "claude-sonnet-5.5",
          thought_level: "high",
          turns: 1,
        },
      }),
      "utf8",
    );
    try {
      await withMcpClient({ FAKE_ACP_STATE_FILE: stateFile }, async (client) => {
        const res = parseToolJson(
          await client.callTool({
            name: "agy_run",
            arguments: {
              session_id: "cold-gemini-1",
              cwd: tmpDir,
              prompt: "resume cold",
            },
          }),
        );
        assert.equal(res.model, "gemini-4-carbon");
        assert.equal(res.thought_level, "low");

        const claudeRes = await client.callTool({
          name: "agy_run",
          arguments: {
            session_id: "cold-claude-1",
            cwd: tmpDir,
            prompt: "resume claude",
          },
        });
        assert.equal(claudeRes.isError, true);
        const claudeErr = parseToolJson(claudeRes);
        assert.equal(claudeErr.error_code, "model_not_found");
        assert.equal(claudeErr.session_id, null);
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("CUJ 3 & CUJ 4: Parallel sessions, overlap guard, cancellation, and teardown", () => {
  it("runs independent sessions concurrently on one child PID and guards same-session overlap", async () => {
    await withMcpClient({}, async (client) => {
      const [r1, r2] = await Promise.all([
        client.callTool({ name: "agy_run", arguments: { prompt: "p1 [SLOW:100]" } }),
        client.callTool({ name: "agy_run", arguments: { prompt: "p2 [SLOW:100]" } }),
      ]);
      const b1 = parseToolJson(r1);
      const b2 = parseToolJson(r2);
      const pid1 = (b1.response as string).match(/pid=(\d+)/)?.[1];
      const pid2 = (b2.response as string).match(/pid=(\d+)/)?.[1];
      assert.ok(pid1);
      assert.equal(pid1, pid2);
      assert.notEqual(b1.session_id, b2.session_id);

      // Overlap guard on active session_id
      const sid = b1.session_id as string;
      const slowFollowUp = client.callTool({
        name: "agy_run",
        arguments: { session_id: sid, prompt: "slow [SLOW:200]" },
      });
      await new Promise((r) => setTimeout(r, 30));
      const busyRes = await client.callTool({
        name: "agy_run",
        arguments: { session_id: sid, prompt: "overlap" },
      });
      assert.equal(busyRes.isError, true);
      const busyErr = parseToolJson(busyRes);
      assert.equal(busyErr.error_code, "session_busy");
      assert.equal(busyErr.session_id, sid);

      const slowDone = await slowFollowUp;
      assert.equal(slowDone.isError, false);
    });
  });

  it("handles client abort -> session/cancel -> retired child with healthy sibling & JSONL logging", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cuj4-"));
    const logFile = path.join(tmpDir, "agy.jsonl");
    const secretPrompt = "SUPER_SECRET_PROMPT_TEXT_NEVER_LOGGED";
    try {
      await withMcpClient(
        {
          AGY_SUBAGENT_CANCEL_GRACE_MS: "200",
          AGY_SUBAGENT_LOG_FILE: logFile,
        },
        async (client) => {
          const siblingPromise = client.callTool({
            name: "agy_run",
            arguments: { prompt: "healthy sibling [SLOW:450]" },
          });

          const abortController = new AbortController();
          const hangPromise = client
            .callTool(
              {
                name: "agy_run",
                arguments: {
                  prompt: `${secretPrompt} [SLOW:2000] [HANG_CANCEL]`,
                },
              },
              undefined,
              { signal: abortController.signal },
            )
            .catch((err: unknown) => err);

          await new Promise((r) => setTimeout(r, 80));
          abortController.abort();

          const hangResult = await hangPromise;
          assert.ok(hangResult instanceof Error);

          // Healthy sibling on the retired child still completes!
          const siblingRes = await siblingPromise;
          assert.equal(siblingRes.isError, false);
          const siblingBody = parseToolJson(siblingRes);
          const oldPid = (siblingBody.response as string).match(/pid=(\d+)/)?.[1];

          // New call spawns a fresh child PID
          const freshRes = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: { prompt: "fresh child" },
            }),
          );
          const newPid = (freshRes.response as string).match(/pid=(\d+)/)?.[1];
          assert.notEqual(newPid, oldPid);
        },
      );

      const rawLog = fs.readFileSync(logFile, "utf8");
      assert.ok(!rawLog.includes(secretPrompt));
      const events = rawLog
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      for (const ev of events) {
        assert.deepEqual(Object.keys(ev).sort(), [
          "duration_ms",
          "error_code",
          "event",
          "pid",
          "session_id",
          "ts",
        ]);
      }
      assert.ok(
        events.some(
          (e) => e.event === "cancel" && e.error_code === "cancelled",
        ),
      );
      assert.ok(
        events.some(
          (e) => e.event === "turn_end" && e.error_code === "cancelled",
        ),
      );
      assert.ok(events.some((e) => e.event === "shutdown"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("names a refused permission request in warnings, on success and on a timeout", async () => {
    await withMcpClient({}, async (client) => {
      const warned = async (args: { prompt: string; deny_exec?: boolean; timeout_ms?: number }) =>
        JSON.stringify(parseToolJson(await client.callTool({ name: "agy_run", arguments: args })).warnings ?? []);
      assert.match(await warned({ prompt: "[PERM_EXEC]", deny_exec: true }), /Refused a permission request for: execute\./);
      assert.match(await warned({ prompt: "[PERM_EXEC] [SLOW:2000]", deny_exec: true, timeout_ms: 500 }), /for: execute\./);
      assert.doesNotMatch(await warned({ prompt: "[PERM_EXEC]", deny_exec: false }), /Refused/);
    });
    const many = refusalWarning(Array.from({ length: 12 }, (_, i) => `${i}`.padEnd(300, "x")));
    assert.ok(many.includes("+2 more") && many.length < 1100, many);
  });

  it("enforces timeout_ms with partial usage and 4 MiB line/reply overflow caps", async () => {
    await withMcpClient({ AGY_SUBAGENT_CANCEL_GRACE_MS: "150" }, async (client) => {
      const t1 = parseToolJson(
        await client.callTool({ name: "agy_run", arguments: { prompt: "init" } }),
      );
      const sid = t1.session_id as string;

      const timedOut = await client.callTool({
        name: "agy_run",
        arguments: {
          session_id: sid,
          prompt: "timeout [SLOW:2000]",
          timeout_ms: 100,
        },
      });
      assert.equal(timedOut.isError, true);
      const toBody = parseToolJson(timedOut);
      assert.equal(toBody.error_code, "timeout");
      assert.equal(toBody.session_id, sid);
      assert.deepEqual(toBody.usage, {
        inputTokens: 11,
        outputTokens: 3,
        totalTokens: 14,
      });

      const partial = parseToolJson(
        await client.callTool({
          name: "agy_run",
          arguments: { session_id: sid, prompt: "p [PARTIAL] [SLOW:2000]", timeout_ms: 300 },
        }),
      );
      assert.equal(partial.error_code, "timeout");
      assert.equal(partial.partial_response, "partial text");
      assert.equal(toBody.partial_response, undefined);

      const lineOverflow = await client.callTool({
        name: "agy_run",
        arguments: { prompt: "[OVERFLOW_LINE]" },
      });
      assert.equal(lineOverflow.isError, true);
      assert.equal(parseToolJson(lineOverflow).error_code, "protocol_error");

      const replyOverflow = await client.callTool({
        name: "agy_run",
        arguments: { prompt: "[OVERFLOW_REPLY]" },
      });
      assert.equal(replyOverflow.isError, true);
      assert.equal(parseToolJson(replyOverflow).error_code, "protocol_error");
    });
  });

  it("cleans up child process on MCP stdin EOF", async () => {
    let childPid = 0;
    await withMcpClient({}, async (client) => {
      const res = parseToolJson(
        await client.callTool({ name: "agy_run", arguments: { prompt: "hi" } }),
      );
      childPid = Number((res.response as string).match(/pid=(\d+)/)?.[1]);
      assert.ok(childPid > 0);
    });
    // Give OS a moment to reap exited child after client.close()
    await new Promise((r) => setTimeout(r, 100));
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false);
  });
});

describe("CUJ 5: Opt-in deny_exec permissions and actionable error mapping", () => {
  it("handles allow_once default, allow_always exclusion, dual-knob deny_exec, cold-resume fail-closed, and -32601", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cuj5-perm-"));
    const stateFile = path.join(tmpDir, "sessions.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        "cold-perm-1": {
          sessionId: "cold-perm-1",
          cwd: tmpDir,
          model: "gemini-4-carbon",
          thought_level: "high",
          turns: 1,
        },
      }),
      "utf8",
    );
    try {
      await withMcpClient(
        {
          FAKE_ACP_STATE_FILE: stateFile,
          AGY_SUBAGENT_DENY_READONLY_EXEC: "1",
        },
        async (client) => {
          // review + env=1 -> reject_once
          const rReview = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: { prompt: "[PERM_EXEC]", task_type: "review" },
            }),
          );
          assert.ok((rReview.response as string).includes('"optionId":"deny"'));

          // code + env=1 -> allow_once
          const rCode = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: { prompt: "[PERM_EXEC]", task_type: "code" },
            }),
          );
          assert.ok((rCode.response as string).includes('"optionId":"allow"'));

          // review + env=1 + deny_exec:false -> allow_once
          const rOverrideAllow = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: {
                prompt: "[PERM_EXEC]",
                task_type: "review",
                deny_exec: false,
              },
            }),
          );
          assert.ok(
            (rOverrideAllow.response as string).includes('"optionId":"allow"'),
          );

          // code + deny_exec:true -> reject_once
          const rOverrideDeny = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: {
                prompt: "[PERM_EXEC]",
                task_type: "code",
                deny_exec: true,
              },
            }),
          );
          assert.ok(
            (rOverrideDeny.response as string).includes('"optionId":"deny"'),
          );

          // Cold uncached resume with task_type omitted (null) + env=1 -> fail-closed reject_once
          const rCold = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: {
                session_id: "cold-perm-1",
                cwd: tmpDir,
                prompt: "[PERM_EXEC]",
              },
            }),
          );
          assert.ok((rCold.response as string).includes('"optionId":"deny"'));

          // allow_always excluded -> cancelled
          const rAlwaysOnly = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: { prompt: "[PERM_ALLOW_ALWAYS_ONLY]" },
            }),
          );
          assert.ok(
            (rAlwaysOnly.response as string).includes('"outcome":"cancelled"'),
          );

          // deny_exec + no kind + no reject_once -> falls back to any reject_* option
          const rNoKind = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: { prompt: "[PERM_NOKIND]", deny_exec: true },
            }),
          );
          assert.ok(
            (rNoKind.response as string).includes('"optionId":"deny-always"'),
          );

          // Unexpected inbound request -> -32601 Method not found
          const rUnexpected = parseToolJson(
            await client.callTool({
              name: "agy_run",
              arguments: { prompt: "[UNEXPECTED_REQ]" },
            }),
          );
          assert.ok((rUnexpected.response as string).includes("unexpected_err=-32601"));
        },
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("warns when deny_exec cannot be enforced because agy never asked (always-proceed)", async () => {
    await withMcpClient({}, async (client) => {
      const denied = parseToolJson(
        await client.callTool({
          name: "agy_run",
          arguments: { prompt: "[AGY_ALWAYS_PROCEED]", deny_exec: true },
        }),
      );
      const warnings = (denied.warnings ?? []) as string[];
      assert.ok(warnings.some((w) => /deny_exec was not enforced/.test(w)));
      assert.ok(warnings.some((w) => /toolPermission/.test(w)));

      const open = parseToolJson(
        await client.callTool({
          name: "agy_run",
          arguments: { prompt: "[AGY_ALWAYS_PROCEED]" },
        }),
      );
      const openWarnings = (open.warnings ?? []) as string[];
      assert.ok(!openWarnings.some((w) => /deny_exec was not enforced/.test(w)));
    });
  });

  it("warns for each shape of unasked exec, and not for an asked one", async () => {
    await withMcpClient({}, async (client) => {
      const run = async (prompt: string) =>
        parseToolJson(
          await client.callTool({ name: "agy_run", arguments: { prompt, deny_exec: true } }),
        );
      const warned = (b: Record<string, unknown>) =>
        ((b.warnings ?? []) as string[]).some((w) => /deny_exec was not enforced/.test(w));
      for (const shape of ["noid", "failed", "nokind", "pastcap"]) {
        assert.ok(warned(await run(`[UNASKED_EXEC:${shape}]`)), shape);
      }
      assert.ok(!warned(await run("[ASKED_EXEC_COMPLETED]")));
    });
  });

  it("does not take a concurrent session's stderr for its own failure", async () => {
    await withMcpClient({}, async (client) => {
      const call = (prompt: string) => client.callTool({ name: "agy_run", arguments: { prompt } });
      const b = call("[SLOW_FAIL:400]");
      await new Promise((r) => setTimeout(r, 100));
      const a = await call("[AUTH_STDERR_ERROR]");
      // B's own failure carries no stderr of its own; A's UNAUTHENTICATED line is not B's.
      assert.equal(parseToolJson(await b).error_code, "protocol_error");
      // Trade-off: with overlap, A also loses its stderr-only label.
      assert.equal(parseToolJson(a).error_code, "protocol_error");
    });
  });

  it("counts id-less tool_call_update events zero times", async () => {
    await withMcpClient({}, async (client) => {
      const body = parseToolJson(
        await client.callTool({ name: "agy_run", arguments: { prompt: "[NOID_UPDATES]" } }),
      );
      assert.equal(body.tool_calls_count, 1);
    });
  });

  it("maps all remaining reachable MCP error codes with exact hints and session_id", async () => {
    await withMcpClient({}, async (client) => {
      // model_not_found
      const mnf = await client.callTool({
        name: "agy_run",
        arguments: { prompt: "hi", model: "claude-sonnet-5.5" },
      });
      assert.equal(mnf.isError, true);
      assert.equal(parseToolJson(mnf).error_code, "model_not_found");
      const mnfMsg = parseToolJson(mnf).message as string;
      assert.match(mnfMsg, /Live Gemini models: gemini-4-hydrogen, /);
      assert.ok(!/Live Gemini models:.*claude-/.test(mnfMsg));
      assert.equal(parseToolJson(mnf).session_id, null);

      // invalid_request on cold unknown session (-32002)
      const notFound = await client.callTool({
        name: "agy_run",
        arguments: { session_id: "does-not-exist", prompt: "hi" },
      });
      assert.equal(notFound.isError, true);
      assert.equal(parseToolJson(notFound).error_code, "invalid_request");
      assert.equal(parseToolJson(notFound).session_id, null);

      // Turn 1 cached session for subsequent prompt errors
      const t1 = parseToolJson(
        await client.callTool({ name: "agy_run", arguments: { prompt: "init" } }),
      );
      const sid = t1.session_id as string;

      // agy_unauthenticated via stderr
      const authErr = await client.callTool({
        name: "agy_run",
        arguments: { session_id: sid, prompt: "[AUTH_STDERR_ERROR]" },
      });
      assert.equal(authErr.isError, true);
      assert.equal(parseToolJson(authErr).error_code, "agy_unauthenticated");
      assert.equal(parseToolJson(authErr).session_id, sid);

      // quota_exhausted (with usage: null even if usage_update arrived earlier)
      const quotaErr = await client.callTool({
        name: "agy_run",
        arguments: { session_id: sid, prompt: "[QUOTA_ERROR]" },
      });
      assert.equal(quotaErr.isError, true);
      assert.equal(parseToolJson(quotaErr).error_code, "quota_exhausted");
      assert.equal(parseToolJson(quotaErr).session_id, sid);
      assert.equal(parseToolJson(quotaErr).usage, null);

      // -32602 on session/prompt -> protocol_error (not invalid_request)
      const promptInvalid = await client.callTool({
        name: "agy_run",
        arguments: { session_id: sid, prompt: "[PROMPT_INVALID_PARAMS]" },
      });
      assert.equal(promptInvalid.isError, true);
      assert.equal(parseToolJson(promptInvalid).error_code, "protocol_error");

      // malformed JSON -> protocol_error
      const malformed = await client.callTool({
        name: "agy_run",
        arguments: { prompt: "[MALFORMED_JSON]" },
      });
      assert.equal(malformed.isError, true);
      assert.equal(parseToolJson(malformed).error_code, "protocol_error");
    });

    // agy_missing (ENOENT)
    await withMcpClient(
      { AGY_SUBAGENT_ACP_CMD: JSON.stringify(["nonexistent-agy-binary-xyz"]) },
      async (client) => {
        const missing = await client.callTool({
          name: "agy_run",
          arguments: { prompt: "hi" },
        });
        assert.equal(missing.isError, true);
        assert.equal(parseToolJson(missing).error_code, "agy_missing");
        assert.equal(parseToolJson(missing).session_id, null);
      },
    );

    // initialize JSON-RPC errors (do not hang waiting for child close)
    await withMcpClient(
      { FAKE_ACP_INIT_AUTH_ERROR: "1" },
      async (client) => {
        const res = await client.callTool({
          name: "agy_run",
          arguments: { prompt: "hi" },
        });
        assert.equal(res.isError, true);
        assert.equal(parseToolJson(res).error_code, "agy_unauthenticated");
      },
    );

    await withMcpClient(
      { FAKE_ACP_INIT_INVALID: "1" },
      async (client) => {
        const res = await client.callTool({
          name: "agy_run",
          arguments: { prompt: "hi" },
        });
        assert.equal(res.isError, true);
        assert.equal(parseToolJson(res).error_code, "protocol_error");
      },
    );
  });
});

describe("output contracts: digest and json_schema", () => {
  const count = (s: string, needle: string) => s.split(needle).length - 1;
  const schema = {
    type: "object",
    properties: { c: { type: "string" } },
    required: ["c"],
  };

  it("appends the digest contract once per turn, only when digest is true", async () => {
    await withMcpClient({}, async (client) => {
      const t1 = parseToolJson(
        await client.callTool({ name: "agy_run", arguments: { prompt: "look", digest: true } }),
      );
      assert.equal(count(t1.response as string, "OUTPUT CONTRACT (digest)"), 1);
      const t2 = parseToolJson(
        await client.callTool({
          name: "agy_run",
          arguments: { prompt: "again", digest: true, session_id: t1.session_id as string },
        }),
      );
      assert.equal(count(t2.response as string, "OUTPUT CONTRACT (digest)"), 1);
      const plain = parseToolJson(
        await client.callTool({ name: "agy_run", arguments: { prompt: "look" } }),
      );
      assert.equal(count(plain.response as string, "OUTPUT CONTRACT"), 0);
    });
  });

  it("points agy at a named skill, with AGY_SUBAGENT_REVIEW_SKILL as the review default", async () => {
    const run = async (env: Record<string, string>, args: Record<string, unknown>) =>
      withMcpClient(env, async (client) =>
        parseToolJson(await client.callTool({ name: "agy_run", arguments: args })),
      );
    const marker = "SKILL: ";
    const explicit = await run({}, { prompt: "x", skill: "caveman:caveman-review" });
    assert.equal(count(explicit.response as string, marker), 1);
    assert.ok((explicit.response as string).includes("`caveman:caveman-review`"));

    const env = { AGY_SUBAGENT_REVIEW_SKILL: "env:skill" };
    const dflt = await run(env, { prompt: "x", task_type: "review" });
    assert.ok((dflt.response as string).includes("`env:skill`"));
    const win = await run(env, { prompt: "x", task_type: "review", skill: "a:b" });
    assert.ok((win.response as string).includes("`a:b`"));
    assert.ok(!(win.response as string).includes("env:skill"));
    const search = await run(env, { prompt: "x", task_type: "search" });
    assert.equal(count(search.response as string, marker), 0);
    const unset = await run({}, { prompt: "x", task_type: "review" });
    assert.equal(count(unset.response as string, marker), 0);
  });

  it("lets plugin config values (AGY_SUBAGENT_CFG_*) override the environment", async () => {
    const run = (env: Record<string, string>, args: Record<string, unknown>) =>
      withMcpClient(env, async (client) =>
        parseToolJson(await client.callTool({ name: "agy_run", arguments: args })),
      );
    const skill = await run(
      { AGY_SUBAGENT_REVIEW_SKILL: "env:skill", AGY_SUBAGENT_CFG_REVIEW_SKILL: "cfg:skill" },
      { prompt: "x", task_type: "review" },
    );
    assert.ok((skill.response as string).includes("`cfg:skill`"));
    assert.ok(!(skill.response as string).includes("env:skill"));

    // env command is bogus; only the config command can start a child
    const viaCfg = await run(
      {
        AGY_SUBAGENT_ACP_CMD: JSON.stringify(["/nonexistent/agy"]),
        AGY_SUBAGENT_CFG_ACP_CMD: JSON.stringify([process.execPath, fakeAcpPath]),
      },
      { prompt: "x" },
    );
    assert.equal(viaCfg.error_code, undefined);
    assert.ok(typeof viaCfg.session_id === "string");
  });

  it("returns structured_output for valid JSON, even fenced across chunks", async () => {
    await withMcpClient({}, async (client) => {
      const ok = parseToolJson(
        await client.callTool({
          name: "agy_run",
          arguments: { prompt: "[JSON_OK]", json_schema: schema },
        }),
      );
      assert.deepEqual(ok.structured_output, { c: "red" });
    });
  });

  it("returns schema_mismatch and keeps the session on bad or non-JSON replies", async () => {
    await withMcpClient({}, async (client) => {
      const bad = await client.callTool({
        name: "agy_run",
        arguments: { prompt: "[JSON_BAD]", json_schema: schema },
      });
      assert.equal(bad.isError, true);
      const badJson = parseToolJson(bad);
      assert.equal(badJson.error_code, "schema_mismatch");
      assert.notEqual(badJson.session_id, null);
      assert.equal(badJson.hint, "Follow up with session_id asking for JSON only.");

      const echo = await client.callTool({
        name: "agy_run",
        arguments: { prompt: "plain", json_schema: schema },
      });
      assert.equal(echo.isError, true);
      assert.equal(parseToolJson(echo).error_code, "schema_mismatch");
      assert.match(parseToolJson(echo).message as string, /reply is not JSON; reply starts: pid=/);
    });
  });

  it("keeps tool_errors, warnings and the turn_end log on a schema_mismatch turn", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-c39-"));
    const logFile = path.join(tmpDir, "agy.jsonl");
    try {
      await withMcpClient({ AGY_SUBAGENT_LOG_FILE: logFile }, async (client) => {
        const res = await client.callTool({
          name: "agy_run",
          arguments: { prompt: "[TOOL_FAIL:sandbox:1][JSON_BAD]", json_schema: schema },
        });
        assert.equal(res.isError, true);
        const body = parseToolJson(res);
        assert.equal(body.error_code, "schema_mismatch");
        assert.equal((body.tool_errors as unknown[]).length, 1);
        assert.ok((body.warnings as string[]).some((w) => /sandbox could not start/.test(w)));
      });
      const events = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const ends = events.filter((e) => e.event === "turn_end");
      assert.equal(events.filter((e) => e.event === "turn_start").length, ends.length);
      assert.deepEqual(
        ends.map((e) => e.error_code),
        ["schema_mismatch"],
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects an uncompilable json_schema before any agy call", async () => {
    await withMcpClient({ AGY_SUBAGENT_ACP_CMD: '["/nonexistent/agy"]' }, async (client) => {
      const res = await client.callTool({
        name: "agy_run",
        arguments: { prompt: "x", json_schema: { $ref: "#/nope" } },
      });
      assert.equal(res.isError, true);
      assert.equal(parseToolJson(res).error_code, "invalid_request");
    });
  });
});
