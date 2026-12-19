// Turn a shared specialist file into a Codex agent definition: a TOML file whose `name` is the agent type
// `spawn_agent` takes, whose `developer_instructions` is the role's prompt, and whose
// `model_reasoning_effort` is the role's effort.
//
// No `model` is written. The shared files name Claude families (`opus`, `sonnet`), which Codex does not
// resolve, so each specialist runs on the session's model. Tools are not written either: Codex has no
// per-agent tool list, so hooks/role-guard.js enforces the role's tools from the same shared file.
import { basename } from "node:path";
import { AGENT_PREFIX, parseAgent } from "../hooks/roles.js";
import { tomlPairs } from "../launcher/toml.js";

// Codex's own reasoning levels; a shared file naming any other is refused rather than silently dropped.
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function agentToml(text, file) {
  const { fields, body } = parseAgent(text);
  if (`${fields.name}.md` !== basename(file)) throw new Error(`${file} is named '${fields.name}'`);
  if (fields.effort !== undefined && !EFFORTS.has(fields.effort)) throw new Error(`${file} has effort '${fields.effort}', which Codex does not accept`);
  if (!fields.description || !body.trim()) throw new Error(`${file} needs a description and a body`);
  return tomlPairs({
    name: `${AGENT_PREFIX}${fields.name}`,
    description: fields.description,
    model_reasoning_effort: fields.effort,
    developer_instructions: body,
  });
}
