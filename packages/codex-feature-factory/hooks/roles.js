// The specialist roles, read from the shared agent files every host uses. The generated Codex agents and
// the role guard both take a role's tools from here, so the guard enforces the list the agent was built
// from and the two cannot disagree.

// Codex names an agent type by its file's `name`, and every agent shares one namespace with the user's
// own and the built-ins (`default`, `worker`, `explorer`), so each specialist carries this prefix.
export const AGENT_PREFIX = "feature-factory-";

// The frontmatter of a shared agent file: `key: value` lines, plus the folded `key: >` blocks the
// descriptions use, and the body after it. A file without frontmatter or a `tools:` line is refused,
// because the role guard would have no list to enforce.
export function parseAgent(text) {
  const end = text.indexOf("\n---\n", 4);
  if (!text.startsWith("---\n") || end < 0) throw new Error("an agent file must open with --- frontmatter");
  const fields = {};
  const lines = text.slice(4, end).split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^([A-Za-z_][\w-]*):\s*(.*)$/u.exec(lines[index]);
    if (!match) continue;
    let value = match[2].trim();
    if (/^[>|]-?$/u.test(value)) {
      const block = [];
      while (index + 1 < lines.length && /^\s+\S/u.test(lines[index + 1])) block.push(lines[(index += 1)].trim());
      value = block.join(value.startsWith(">") ? " " : "\n");
    }
    fields[match[1]] = value;
  }
  if (!fields.name || !fields.tools) throw new Error("an agent file must declare `name:` and `tools:` in its frontmatter");
  return { fields, tools: fields.tools.split(",").map((tool) => tool.trim()).filter(Boolean), body: text.slice(end + 5).replace(/^\n+/u, "") };
}
