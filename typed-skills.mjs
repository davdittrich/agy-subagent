// Claude Code hook (UserPromptSubmit). Claude Code loads each skill typed after a command itself and removes it
// from the arguments, so the command cannot see it. This names those skills from the typed line.
// The same file is in the agy, codex, pi and qwen plugins; the argument is the agent of this one.
import { readFileSync } from "node:fs";

const COMMAND = /^\/(?:[a-z]+-subagent:)?((agy|codex|pi|qwen)(-review|-search|-models)?)$/;
const OPTION = /(^|\s)(--(no-)?digest|--(model|effort)\s+\S+)(?=\s|$)/g;
const SKILL = /^\/([\w.:-]{1,100})$/;

let prompt;
try {
  prompt = JSON.parse(readFileSync(0, "utf8")).prompt;
} catch {
  // Not readable: the commands then use the arguments alone.
}

const lists = [];
let skills = [];
for (const word of typeof prompt === "string" ? prompt.replace(OPTION, "").trim().split(/\s+/) : []) {
  const [, command, agent, kind] = word.match(COMMAND) ?? [];
  if (command) {
    skills = [];
    if (agent === process.argv[2] && kind !== "-models") lists.push([command, skills]);
  } else {
    const [, skill] = word.match(SKILL) ?? [];
    if (!skill) break;
    skills.push(skill);
  }
}
for (const [command, names] of lists) console.log(`Skills typed for /${command}: ${names.join(" ") || "none"}`);
