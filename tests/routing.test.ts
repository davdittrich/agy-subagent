import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  validateRequest,
  parseAcpCmd,
  parseCancelGraceMs,
  isGeminiModel,
  resolveModel,
  resolveThoughtLevel,
  buildTurn1PromptAndMeta,
  shouldDenyExec,
  classifyError,
  ERROR_HINTS,
} from "../src/routing.js";

describe("validateRequest", () => {
  it("accepts minimal valid request with defaults", () => {
    const res = validateRequest({ prompt: "Review this" });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.prompt, "Review this");
      assert.equal(res.value.taskTypeExplicit, undefined);
      assert.equal(res.value.effectiveTaskTypeDefault, "code");
      assert.equal(res.value.verbose, false);
      assert.equal(res.value.cwdNormalized, path.resolve(process.cwd()));
    }
  });

  it("rejects blank prompt with invalid_request", () => {
    const res = validateRequest({ prompt: "   \n  " });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.error_code, "invalid_request");
      assert.equal(res.error.session_id, null);
      assert.equal(res.error.hint, ERROR_HINTS.invalid_request);
    }
  });

  it("rejects invalid task_type", () => {
    const res = validateRequest({ prompt: "hi", task_type: "plan" });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.error_code, "invalid_request");
    }
  });

  it("rejects invalid thought_level", () => {
    const res = validateRequest({ prompt: "hi", thought_level: "ultra" });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.error_code, "invalid_request");
    }
  });

  it("rejects blank session_id or model", () => {
    const r1 = validateRequest({ prompt: "hi", session_id: "  " });
    assert.equal(r1.ok, false);
    const r2 = validateRequest({ prompt: "hi", model: "" });
    assert.equal(r2.ok, false);
  });

  it("rejects relative or blank cwd and normalizes absolute cwd", () => {
    const r1 = validateRequest({ prompt: "hi", cwd: "relative/dir" });
    assert.equal(r1.ok, false);
    const r2 = validateRequest({ prompt: "hi", cwd: "   " });
    assert.equal(r2.ok, false);

    const abs = path.resolve("/tmp/foo/../bar");
    const r3 = validateRequest({ prompt: "hi", cwd: "/tmp/foo/../bar" });
    assert.equal(r3.ok, true);
    if (r3.ok) {
      assert.equal(r3.value.cwdNormalized, abs);
      assert.equal(r3.value.cwdExplicit, abs);
    }
  });

  it("rejects timeout_ms outside 1..2_147_483_647 or non-integer", () => {
    for (const bad of [0, -5, 1.5, 2_147_483_648, Number.NaN, Infinity]) {
      const res = validateRequest({ prompt: "hi", timeout_ms: bad });
      assert.equal(res.ok, false, `expected ${String(bad)} to fail`);
    }
    const ok = validateRequest({ prompt: "hi", timeout_ms: 2_147_483_647 });
    assert.equal(ok.ok, true);
  });
});

describe("parseAcpCmd and parseCancelGraceMs", () => {
  it("returns default command when unset or whitespace-only", () => {
    assert.deepEqual(parseAcpCmd(undefined), {
      ok: true,
      cmd: ["agy", "acp", "--sandbox"],
    });
    assert.deepEqual(parseAcpCmd("   \t "), {
      ok: true,
      cmd: ["agy", "acp", "--sandbox"],
    });
  });

  it("parses valid JSON string array", () => {
    assert.deepEqual(parseAcpCmd('["node", "/tmp/fake-acp.mjs"]'), {
      ok: true,
      cmd: ["node", "/tmp/fake-acp.mjs"],
    });
  });

  it("rejects malformed or non-string-array AGY_SUBAGENT_ACP_CMD", () => {
    for (const bad of ["agy acp", "[]", "[123]", '["  "]', '{"a":1}']) {
      const res = parseAcpCmd(bad);
      assert.equal(res.ok, false, `expected ${bad} to fail`);
    }
  });

  it("parses cancel grace ms with 5000 fallback", () => {
    assert.equal(parseCancelGraceMs(undefined), 5000);
    assert.equal(parseCancelGraceMs(""), 5000);
    assert.equal(parseCancelGraceMs("0"), 5000);
    assert.equal(parseCancelGraceMs("-100"), 5000);
    assert.equal(parseCancelGraceMs("abc"), 5000);
    assert.equal(parseCancelGraceMs("200"), 200);
  });
});

describe("isGeminiModel and resolveModel", () => {
  const live = [
    "claude-sonnet-5.5",
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-pro-orchestrator-neon",
  ];

  it("enforces ^gemini- allowlist", () => {
    assert.equal(isGeminiModel("gemini-4-neon"), true);
    assert.equal(isGeminiModel("claude-sonnet-5.5"), false);
  });

  it("rejects explicit claude-* or unknown model with model_not_found", () => {
    const r1 = resolveModel({
      requestedModel: "claude-sonnet-5.5",
      taskType: "code",
      liveModels: live,
      currentModel: "gemini-4-neon",
    });
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.equal(r1.error_code, "model_not_found");

    const r2 = resolveModel({
      requestedModel: "gemini-99-unknown",
      taskType: "code",
      liveModels: live,
      currentModel: "gemini-4-neon",
    });
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.error_code, "model_not_found");
  });

  it("rejects when zero live Gemini models are available", () => {
    const res = resolveModel({
      requestedModel: undefined,
      taskType: "code",
      liveModels: ["claude-sonnet-5.5"],
      currentModel: "claude-sonnet-5.5",
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error_code, "model_not_found");
  });

  it("resolves aliases including orchestrator fallback", () => {
    assert.deepEqual(
      resolveModel({
        requestedModel: "hydrogen",
        taskType: "code",
        liveModels: live,
        currentModel: null,
      }),
      { ok: true, model: "gemini-4-hydrogen" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: "orchestrator",
        taskType: "code",
        liveModels: ["gemini-pro-orchestrator"],
        currentModel: null,
      }),
      { ok: true, model: "gemini-pro-orchestrator" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: "orchestrator",
        taskType: "code",
        liveModels: live,
        currentModel: null,
      }),
      { ok: true, model: "gemini-pro-orchestrator-neon" },
    );
  });

  it("follows 3-way task_type ladder and falls back to currentModel or first live gemini model", () => {
    assert.deepEqual(
      resolveModel({
        requestedModel: undefined,
        taskType: "search",
        liveModels: live,
        currentModel: null,
      }),
      { ok: true, model: "gemini-4-hydrogen" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: undefined,
        taskType: "review",
        liveModels: live,
        currentModel: null,
      }),
      { ok: true, model: "gemini-4-carbon" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: undefined,
        taskType: "code",
        liveModels: ["gemini-4-carbon", "gemini-4-hydrogen"],
        currentModel: null,
      }),
      { ok: true, model: "gemini-4-carbon" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: undefined,
        taskType: "code",
        liveModels: ["gemini-custom-preview"],
        currentModel: "gemini-custom-preview",
      }),
      { ok: true, model: "gemini-custom-preview" },
    );
  });
});

describe("resolveThoughtLevel", () => {
  it("returns null when model has no thought_level support and none was requested", () => {
    const res = resolveThoughtLevel({
      mode: "turn1",
      requestedThoughtLevel: undefined,
      taskType: "review",
      sessionThoughtLevel: null,
      liveCurrentThoughtLevel: null,
      supportedThoughtLevels: null,
    });
    assert.deepEqual(res, { ok: true, thoughtLevel: null });
  });

  it("rejects explicit thought_level when unsupported by active model", () => {
    const r1 = resolveThoughtLevel({
      mode: "turn1",
      requestedThoughtLevel: "high",
      taskType: "review",
      sessionThoughtLevel: null,
      liveCurrentThoughtLevel: null,
      supportedThoughtLevels: null,
    });
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.equal(r1.error_code, "invalid_request");

    const r2 = resolveThoughtLevel({
      mode: "turn1",
      requestedThoughtLevel: "xhigh",
      taskType: "review",
      sessionThoughtLevel: null,
      liveCurrentThoughtLevel: "high",
      supportedThoughtLevels: ["low", "medium", "high"],
    });
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.error_code, "invalid_request");
  });

  it("uses Turn-1, cached follow-up, and cold-load fallback precedence", () => {
    // Turn 1: [taskTypeDefault, liveCurrent]
    assert.deepEqual(
      resolveThoughtLevel({
        mode: "turn1",
        requestedThoughtLevel: undefined,
        taskType: "search",
        sessionThoughtLevel: null,
        liveCurrentThoughtLevel: "high",
        supportedThoughtLevels: ["low", "medium", "high"],
      }),
      { ok: true, thoughtLevel: "medium" },
    );

    // Cached follow-up: [sessionThoughtLevel, taskTypeDefault, liveCurrent]
    assert.deepEqual(
      resolveThoughtLevel({
        mode: "cached_followup",
        requestedThoughtLevel: undefined,
        taskType: "review",
        sessionThoughtLevel: "low",
        liveCurrentThoughtLevel: "high",
        supportedThoughtLevels: ["low", "medium", "high"],
      }),
      { ok: true, thoughtLevel: "low" },
    );

    // Cold load with task_type omitted: [liveCurrent]
    assert.deepEqual(
      resolveThoughtLevel({
        mode: "cold_load",
        requestedThoughtLevel: undefined,
        taskType: null,
        sessionThoughtLevel: null,
        liveCurrentThoughtLevel: "low",
        supportedThoughtLevels: ["low", "medium", "high"],
      }),
      { ok: true, thoughtLevel: "low" },
    );

    // Cold load with task_type supplied: [taskTypeDefault, liveCurrent]
    assert.deepEqual(
      resolveThoughtLevel({
        mode: "cold_load",
        requestedThoughtLevel: undefined,
        taskType: "review",
        sessionThoughtLevel: null,
        liveCurrentThoughtLevel: "low",
        supportedThoughtLevels: ["low", "medium", "high"],
      }),
      { ok: true, thoughtLevel: "high" },
    );
  });
});

describe("buildTurn1PromptAndMeta", () => {
  it("uses _meta.antigravity.systemPrompt.append when supported and prepends search_web citation", () => {
    const res = buildTurn1PromptAndMeta("Find latest docs", "search", true);
    assert.equal(
      res.prompt,
      "Use your search_web tool to verify current facts and include source URLs.\n\nFind latest docs",
    );
    assert.equal(
      res.systemPromptAppend,
      "Return concise findings unless the prompt asks for full output.",
    );
  });

  it("does not duplicate search_web hint when prompt mentions search_web", () => {
    const res = buildTurn1PromptAndMeta("Use search_web on Node 20", "search", false);
    assert.equal(
      res.prompt,
      "Use search_web on Node 20\n\nReturn concise findings unless the prompt asks for full output.",
    );
    assert.equal(res.systemPromptAppend, undefined);
  });

  it("appends file:line concise hint for code/review when _meta unsupported", () => {
    const res = buildTurn1PromptAndMeta("Audit src/acp.ts", "review", false);
    assert.equal(
      res.prompt,
      "Audit src/acp.ts\n\nReturn concise findings with file:line references unless the prompt asks for full output.",
    );
    assert.equal(res.systemPromptAppend, undefined);
  });
});

describe("shouldDenyExec", () => {
  it("honors explicit true/false and AGY_SUBAGENT_DENY_READONLY_EXEC=1", () => {
    assert.equal(shouldDenyExec(true, "0", "code"), true);
    assert.equal(shouldDenyExec(false, "1", "search"), false);
    assert.equal(shouldDenyExec(undefined, "1", "search"), true);
    assert.equal(shouldDenyExec(undefined, "1", "review"), true);
    assert.equal(shouldDenyExec(undefined, "1", null), true);
    assert.equal(shouldDenyExec(undefined, "1", "code"), false);
    assert.equal(shouldDenyExec(undefined, "0", "search"), false);
  });
});

describe("classifyError", () => {
  it("maps auth, quota, -32602 setup vs prompt, -32002, and protocol_error", () => {
    const auth = classifyError({ code: -32000, message: "UNAUTHENTICATED: login" }, "", "prompt");
    assert.equal(auth.error_code, "agy_unauthenticated");

    const quota = classifyError(null, "Error: RESOURCE_EXHAUSTED HTTP 429", "prompt");
    assert.equal(quota.error_code, "quota_exhausted");

    const setupInvalid = classifyError({ code: -32602, message: "bad param" }, "", "session_setup");
    assert.equal(setupInvalid.error_code, "invalid_request");

    const promptProtocol = classifyError({ code: -32602, message: "bad param" }, "", "prompt");
    assert.equal(promptProtocol.error_code, "protocol_error");

    const notFound = classifyError({ code: -32002, message: "Session not found" }, "", "session_load");
    assert.equal(notFound.error_code, "invalid_request");
    assert.equal(notFound.evictSession, true);
  });
});
