// Turn a shared specialist file into a Codex agent definition: a TOML file whose `name` is the agent type
// `spawn_agent` takes, whose `developer_instructions` is the role's prompt, whose `model` is the OpenAI
// counterpart of the role's Claude family, and whose `model_reasoning_effort` is the role's effort.
//
// Tools are not written: Codex has no per-agent tool list, so hooks/role-guard.js enforces the role's tools
// from the same shared file.
import { basename } from "node:path";
import { AGENT_PREFIX, parseAgent } from "../hooks/roles.js";
import { tomlPairs } from "../launcher/toml.js";

// Codex's own reasoning levels; a shared file naming any other is refused rather than silently dropped.
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

// The shared files name Claude families. Each maps to the newest listed release of its OpenAI counterpart
// on Codex 0.179.0, and Codex holds a role's model fixed: `spawn_agent` cannot override it. A family with
// no entry is refused, since an unresolvable model fails the spawn mid-run; `inherit` or no model runs the
// role on the session's model.
export const MODELS = Object.freeze({
  fable: "gpt-6.3-astra",
  opus: "gpt-6.2-sol",
  sonnet: "gpt-6.1-terra",
  haiku: "gpt-6-luna",
});

export function agentModel(family, file) {
  if (family === undefined || family === "inherit") return undefined;
  if (!Object.hasOwn(MODELS, family)) throw new Error(`${file} has model '${family}', which has no Codex counterpart`);
  return MODELS[family];
}

export function agentToml(text, file) {
  const { fields, body } = parseAgent(text);
  if (`${fields.name}.md` !== basename(file)) throw new Error(`${file} is named '${fields.name}'`);
  if (fields.effort !== undefined && !EFFORTS.has(fields.effort)) throw new Error(`${file} has effort '${fields.effort}', which Codex does not accept`);
  if (!fields.description || !body.trim()) throw new Error(`${file} needs a description and a body`);
  return tomlPairs({
    name: `${AGENT_PREFIX}${fields.name}`,
    description: fields.description,
    model: agentModel(fields.model, file),
    model_reasoning_effort: fields.effort,
    developer_instructions: body,
  });
}
