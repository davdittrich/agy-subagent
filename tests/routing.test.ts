import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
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
  appendOutputContract,
  appendSkillContract,
  readSetting,
  resolveSkills,
  parseSkills,
  parseJsonReply,
  checkJsonReply,
} from "../src/routing.js";

const readRepoJson = (rel: string) =>
  JSON.parse(readFileSync(new URL(`../${rel}`, import.meta.url), "utf8"));
const inRepo = (rel: string) => existsSync(new URL(`../${rel}`, import.meta.url));

describe("release version", () => {
  it("keeps every manifest in step with package.json", () => {
    const { version } = readRepoJson("package.json");
    for (const rel of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
      assert.equal(readRepoJson(rel).version, version, rel);
    }
    const lock = readRepoJson("package-lock.json");
    assert.equal(lock.version, version);
    assert.equal(lock.packages[""].version, version);
  });
});

describe("manifests", () => {
  it("point at the built server and the skills", async () => {
    const codex = readRepoJson(".codex-plugin/plugin.json");
    assert.ok(inRepo(codex.skills));
    const mcp = readRepoJson(codex.mcpServers).mcpServers["agy-subagent"];
    assert.equal(mcp.cwd, ".");
    assert.ok(inRepo(mcp.args[0]));

    const claude = readRepoJson(".claude-plugin/plugin.json").mcpServers["agy-subagent"];
    assert.ok(inRepo(claude.args[0].replace("${CLAUDE_PLUGIN_ROOT}/", "")));

    const { pi } = readRepoJson("package.json");
    for (const rel of [...pi.extensions, ...pi.skills]) assert.ok(inRepo(rel), rel);
    const extension = await import(new URL(`../${pi.extensions[0]}`, import.meta.url).href);
    let args: string[] = [];
    extension.default({
      registerMcpServer: (_name: string, server: { args: string[] }) => {
        args = server.args;
      },
    });
    assert.ok(existsSync(args[0]!));
  });

  it("forwards the depth names and every setting to the Codex server", () => {
    const { env_vars } = readRepoJson(".codex-plugin/mcp.json").mcpServers["agy-subagent"];
    const claude = readRepoJson(".claude-plugin/plugin.json").mcpServers["agy-subagent"];
    for (const name of [
      ...["AGY", "CODEX", "PI", "QWEN"].map((x) => `${x}_SUBAGENT_DEPTH`),
      ...Object.keys(claude.env).map((k) => k.replace("_CFG_", "_")),
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "NO_PROXY",
    ]) {
      assert.ok(env_vars.includes(name), name);
    }
  });
});

describe("readSetting", () => {
  it("lets a non-empty plugin config value override the environment variable", () => {
    const env = { AGY_SUBAGENT_CFG_LOG_FILE: " /c.log ", AGY_SUBAGENT_LOG_FILE: "/e.log" };
    assert.equal(readSetting("LOG_FILE", env), "/c.log");
    assert.equal(readSetting("LOG_FILE", { AGY_SUBAGENT_LOG_FILE: "/e.log" }), "/e.log");
    assert.equal(
      readSetting("LOG_FILE", { AGY_SUBAGENT_CFG_LOG_FILE: "  ", AGY_SUBAGENT_LOG_FILE: "/e.log" }),
      "/e.log",
    );
    assert.equal(readSetting("LOG_FILE", {}), undefined);
  });

  it("maps the deny_readonly_exec choices and falls back on inherit", () => {
    const read = (cfg: string, env?: string) =>
      readSetting("DENY_READONLY_EXEC", {
        AGY_SUBAGENT_CFG_DENY_READONLY_EXEC: cfg,
        AGY_SUBAGENT_DENY_READONLY_EXEC: env,
      });
    assert.equal(read("on", "0"), "1");
    assert.equal(read("off", "1"), "0");
    assert.equal(read("inherit", "1"), "1");
    assert.equal(read("inherit"), undefined);
  });

  it("treats an unexpanded ${user_config.*} placeholder as unset", () => {
    const literal = "${user_config.deny_readonly_exec}";
    const env = { AGY_SUBAGENT_CFG_DENY_READONLY_EXEC: literal, AGY_SUBAGENT_DENY_READONLY_EXEC: "1" };
    assert.equal(readSetting("DENY_READONLY_EXEC", env), "1");
    assert.equal(shouldDenyExec(undefined, readSetting("DENY_READONLY_EXEC", env), "review"), true);
    assert.equal(readSetting("LOG_FILE", { AGY_SUBAGENT_CFG_LOG_FILE: "${user_config.log_file}" }), undefined);
  });
});

describe("skill pointer", () => {
  it("resolves an explicit skill first, then the env default for review only", () => {
    assert.deepEqual(resolveSkills(["a:b"], "x:y", "review"), ["a:b"]);
    assert.deepEqual(resolveSkills(undefined, "x:y z", "review"), ["x:y", "z"]);
    assert.deepEqual(resolveSkills(undefined, "x:y", "search"), []);
    assert.deepEqual(resolveSkills(undefined, undefined, "review"), []);
    assert.deepEqual(resolveSkills(undefined, "  ", "review"), []);
    assert.deepEqual(resolveSkills(undefined, "a b@c", "review"), ["a", "b@c"]);
  });

  it("reads one or more names in order, as a user of any host types them", () => {
    assert.deepEqual(parseSkills("a:b-c_d.e"), ["a:b-c_d.e"]);
    assert.deepEqual(parseSkills(" /kaizen, $good-code\nx:y kaizen "), ["kaizen", "good-code", "x:y"]);
  });

  it("appends one read-the-skills instruction that names the skills in order", () => {
    const out = appendSkillContract("p", ["x:first", "second"]);
    assert.ok(out.startsWith("p\n\n---\nSKILL: "));
    assert.ok(out.includes("`x:first`, `second`"));
    assert.ok(out.includes("SKILL_NOT_FOUND"));
    assert.equal(appendSkillContract("p", []), "p");
  });

  it("rejects a skill name with unsafe characters", () => {
    for (const skill of ["a b`c", "a`b", "", " , ", "/", "x".repeat(101), 5]) {
      const r = validateRequest({ prompt: "p", skill });
      assert.equal(r.ok, false, String(skill));
    }
    const r = validateRequest({ prompt: "p", skill: "a b" });
    assert.deepEqual(r.ok && r.value.skills, ["a", "b"]);
  });
});

describe("appendOutputContract", () => {
  it("leaves the prompt unchanged with neither option", () => {
    assert.equal(appendOutputContract("p", false), "p");
  });

  it("appends the digest contract once, last", () => {
    const out = appendOutputContract("p", true);
    assert.ok(out.startsWith("p\n\n---\nOUTPUT CONTRACT (digest)"));
    assert.equal(out.split("OUTPUT CONTRACT (digest)").length - 1, 1);
    assert.ok(!out.includes("OUTPUT CONTRACT (json)"));
  });

  it("appends the json contract after the digest contract", () => {
    const schema = { type: "object" };
    const json = appendOutputContract("p", false, schema);
    assert.ok(json.startsWith("p\n\n---\nOUTPUT CONTRACT (json)"));
    assert.ok(json.endsWith("\n" + JSON.stringify(schema)));
    assert.ok(!json.includes("OUTPUT CONTRACT (digest)"));
    const both = appendOutputContract("p", true, schema);
    assert.ok(both.indexOf("OUTPUT CONTRACT (digest)") < both.indexOf("OUTPUT CONTRACT (json)"));
    assert.ok(both.endsWith("\n" + JSON.stringify(schema)));
  });
});

describe("parseJsonReply", () => {
  it("parses bare and fenced JSON", () => {
    assert.deepEqual(parseJsonReply('{"c":"red"}'), { c: "red" });
    assert.deepEqual(parseJsonReply('```json\n{"c":"red"}\n```\n'), { c: "red" });
  });

  it("returns undefined for prose, even prose that contains JSON", () => {
    assert.equal(parseJsonReply("no json here"), undefined);
    assert.equal(parseJsonReply("{broken"), undefined);
    assert.equal(parseJsonReply('Here: {"c":"red"} done'), undefined);
    assert.equal(parseJsonReply("see [1,2] ok"), undefined);
  });
});

describe("checkJsonReply", () => {
  const r = validateRequest({
    prompt: "p",
    json_schema: { type: "object", properties: { c: { type: "string" } }, required: ["c"] },
  });
  const validate = r.ok ? r.value.json!.validate : () => ({ valid: false });

  it("returns the parsed value when the reply validates", () => {
    assert.deepEqual(checkJsonReply('```json\n{"c":"red"}\n```', validate), {
      ok: true,
      value: { c: "red" },
    });
  });

  it("explains a non-JSON reply and quotes its start", () => {
    const c = checkJsonReply("x".repeat(300), validate);
    assert.equal(c.ok, false);
    if (!c.ok) assert.equal(c.message, `reply is not JSON; reply starts: ${"x".repeat(200)}`);
  });

  it("reports the validator message for JSON that breaks the schema", () => {
    const c = checkJsonReply('{"c": 1}', validate);
    assert.equal(c.ok, false);
    if (!c.ok) assert.match(c.message, /; reply starts: \{"c": 1\}$/);
  });
});

describe("validateRequest digest and json_schema", () => {
  it("accepts digest boolean and rejects other types", () => {
    const ok = validateRequest({ prompt: "p", digest: true });
    assert.equal(ok.ok && ok.value.digest, true);
    const bad = validateRequest({ prompt: "p", digest: "yes" });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.error.error_code, "invalid_request");
  });

  it("rejects non-object and uncompilable json_schema", () => {
    for (const json_schema of ["x", [1], null]) {
      const r = validateRequest({ prompt: "p", json_schema });
      assert.equal(r.ok, false);
    }
    const r = validateRequest({ prompt: "p", json_schema: { $ref: "#/nope" } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error.message, /^json_schema is not a valid JSON Schema: /);
  });
});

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
      liveModels: live,
      currentModel: "gemini-4-neon",
    });
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.equal(r1.error_code, "model_not_found");

    const r2 = resolveModel({
      requestedModel: "gemini-99-unknown",
      liveModels: live,
      currentModel: "gemini-4-neon",
    });
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.error_code, "model_not_found");
  });

  it("lists live Gemini ids in every model_not_found message", () => {
    const want =
      "Live Gemini models: gemini-4-hydrogen, gemini-4-neon, gemini-4-carbon, gemini-pro-orchestrator-neon.";
    for (const requestedModel of ["claude-sonnet-5.5", "gemini-99-unknown"]) {
      const r = resolveModel({ requestedModel, liveModels: live, currentModel: null });
      assert.equal(r.ok, false);
      if (!r.ok) assert.ok(r.message.endsWith(want), r.message);
    }
    const noAlias = resolveModel({
      requestedModel: "carbon",
      liveModels: ["gemini-4-neon"],
      currentModel: null,
    });
    assert.equal(noAlias.ok, false);
    if (!noAlias.ok) assert.ok(noAlias.message.endsWith("Live Gemini models: gemini-4-neon."));
  });

  it("rejects when zero live Gemini models are available", () => {
    const res = resolveModel({
      requestedModel: undefined,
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
        liveModels: live,
        currentModel: null,
      }),
      { ok: true, model: "gemini-4-hydrogen" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: "orchestrator",
        liveModels: ["gemini-pro-orchestrator"],
        currentModel: null,
      }),
      { ok: true, model: "gemini-pro-orchestrator" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: "orchestrator",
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
        liveModels: live,
        currentModel: null,
      }),
      { ok: true, model: "gemini-4-hydrogen" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: undefined,
        liveModels: live,
        currentModel: null,
      }),
      { ok: true, model: "gemini-4-hydrogen" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: undefined,
        liveModels: ["gemini-4-carbon", "gemini-4-hydrogen"],
        currentModel: null,
      }),
      { ok: true, model: "gemini-4-hydrogen" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: undefined,
        liveModels: ["gemini-4-carbon", "gemini-4-neon"],
        currentModel: null,
      }),
      { ok: true, model: "gemini-4-neon" },
    );
    assert.deepEqual(
      resolveModel({
        requestedModel: undefined,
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

  it("does not evict on stderr-only not-found text (child crash during session_load)", () => {
    const crash = classifyError(null, "Session x not found", "session_load");
    assert.equal(crash.error_code, "protocol_error");
    assert.equal(crash.evictSession, false);
  });
});
