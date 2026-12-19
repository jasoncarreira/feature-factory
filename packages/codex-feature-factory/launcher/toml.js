// The little TOML this package writes: Codex reads its config and its agent definitions as TOML, and the
// package has no dependencies. Strings, booleans, integers, arrays, inline tables, and [table] or
// [[array]] sections are the whole of what the launcher and scripts/vendor.js emit.
//
// A JSON string is a TOML basic string, with one exception: TOML forbids a raw DEL, which JSON leaves
// unescaped. Every key is quoted, so a server or agent name needs no further escaping.
export function tomlString(text) {
  return JSON.stringify(String(text)).replace(/\u007f/gu, "\\u007f");
}

export function tomlValue(value) {
  if (typeof value === "string") return tomlString(value);
  if (typeof value === "boolean") return String(value);
  if (Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    return entries.length ? `{ ${entries.map(([key, entry]) => `${tomlString(key)} = ${tomlValue(entry)}`).join(", ")} }` : "{}";
  }
  throw new Error(`cannot write ${JSON.stringify(value)} as TOML`);
}

// `key = value` lines, skipping undefined values so an unset option writes nothing.
export function tomlPairs(pairs) {
  return Object.entries(pairs).filter(([, value]) => value !== undefined).map(([key, value]) => `${tomlString(key)} = ${tomlValue(value)}\n`).join("");
}

// A section header from path segments, each quoted: ["mcp_servers", "a.b"] is [ "mcp_servers"."a.b" ].
export function tomlTable(path, pairs, { array = false } = {}) {
  const header = path.map(tomlString).join(".");
  return `${array ? `[[${header}]]` : `[${header}]`}\n${tomlPairs(pairs)}`;
}
