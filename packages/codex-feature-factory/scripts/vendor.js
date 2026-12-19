// Copy the factory into this plugin: the CLI and its modules to skills/feature/vendor/feature-factory, and
// one Codex agent definition per specialist to agents/. The CLI is copied byte for byte.
//
// The CLI sits inside the skill directory because Codex substitutes nothing into a skill: the model sees
// only the absolute path of SKILL.md, and a path derived from it by walking up directories was observed
// going wrong. `vendor/` beside SKILL.md is a path the skill can state exactly. The plugin carries the CLI
// rather than depending on it for the reason the Claude Code plugin does: a marketplace install runs no
// npm install, and the factory has no dependencies of its own, so this copy is the whole of it.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_PREFIX } from "../hooks/roles.js";
import { agentToml } from "./agent-toml.js";

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const factory = resolve(plugin, "..", "feature-factory");

function replace(target, fill) {
  const temporary = `${target}.tmp-${process.pid}`;
  rmSync(temporary, { recursive: true, force: true });
  mkdirSync(temporary, { recursive: true });
  try {
    fill(temporary);
    rmSync(target, { recursive: true, force: true });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const manifest = JSON.parse(readFileSync(join(factory, "package.json"), "utf8"));
replace(join(plugin, "skills", "feature", "vendor", "feature-factory"), (into) => {
  for (const entry of [...manifest.files, "package.json"]) {
    if (!existsSync(join(factory, entry))) throw new Error(`feature-factory publishes ${entry}, which is missing`);
    cpSync(join(factory, entry), join(into, entry), { recursive: true });
  }
});
replace(join(plugin, "agents"), (into) => {
  for (const entry of readdirSync(join(factory, "agents")).filter((name) => name.endsWith(".md"))) {
    writeFileSync(join(into, `${AGENT_PREFIX}${entry.replace(/\.md$/u, ".toml")}`), agentToml(readFileSync(join(factory, "agents", entry), "utf8"), entry));
  }
});
