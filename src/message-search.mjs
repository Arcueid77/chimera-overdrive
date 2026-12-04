import { identity } from "./system.mjs";

export function messageIdentity(row) {
  return identity(row.role + "\n" + (row.time || "") + "\n" + (row.text || ""));
}

export function matchMessage(row, query) {
  if (typeof row.text !== "string") return null;
  const offset = row.text.toLowerCase().indexOf(query);
  if (offset < 0) return null;
  const left = Math.max(0, offset - 65);
  const right = Math.min(row.text.length, offset + query.length + 115);
  return {
    fingerprint: messageIdentity(row), role: row.role, time: row.time,
    excerpt: (left ? "…" : "") + row.text.slice(left, right).replace(/\s+/g, " ") + (right < row.text.length ? "…" : ""),
  };
}

// Replay and compressed files use message counts as their cursors.
export function replayMatches(query, limit, display) {
  const found = [];
  return {
    visit(row, ordinal) {
      const match = matchMessage(display(row), query);
      if (!match) return;
      found.push({ ...match, before: ordinal + 30, ordinal });
      if (found.length > limit) found.shift();
    },
    results() { return found.reverse(); },
  };
}
