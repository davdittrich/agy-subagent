import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

const script = path.resolve(import.meta.dirname, "../typed-skills.mjs");
const hook = (input: string) => {
  const r = spawnSync(process.execPath, [script, "agy"], { input, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  return r.stdout.trim();
};

it("names the skills typed after each command of this plugin, and nothing else", () => {
  for (const [prompt, want] of [
    ["/agy-review /kaizen /good-code src/a.ts", "Skills typed for /agy-review: kaizen good-code"],
    ["/caveman:caveman /agy-subagent:agy /x:good-code fix it", "Skills typed for /agy: x:good-code"],
    ["/caveman-review /agy-review src/a.ts", "Skills typed for /agy-review: none"],
    ["  /agy-search\n/kaizen\nwhat is new?", "Skills typed for /agy-search: kaizen"],
    ["/agy-review --effort high /kaizen --no-digest /good-code a.ts", "Skills typed for /agy-review: kaizen good-code"],
    // Another command of the four plugins ends the list and starts its own.
    ["/agy-review /kaizen /codex-review /good-code a.ts", "Skills typed for /agy-review: kaizen"],
    ["/codex-review /good-code /agy-review a.ts", "Skills typed for /agy-review: none"],
    // A path is a target, not a skill.
    ["/agy-review /kaizen /home/me/a.ts /b", "Skills typed for /agy-review: kaizen"],
    ["/agy-models /kaizen", ""],
    ["/codex-review /kaizen a.ts", ""],
    ["explain /agy-review /kaizen", ""],
    ["", ""],
  ] as const) {
    assert.equal(hook(JSON.stringify({ prompt })), want, prompt);
  }
});

it("stays silent on input that it cannot read", () => {
  for (const input of ["", "{", "null", "{}", '{"prompt":5}']) assert.equal(hook(input), "", input);
});
