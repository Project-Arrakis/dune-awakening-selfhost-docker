import { describe, expect, it } from "vitest";
import inventoryDoc from "./mutatingActions.inventory.md?raw";

// Issue #1581, step 1 and step 4: every client function that writes (POST, PUT, PATCH, DELETE) is listed in
// mutatingActions.inventory.md (see docs/console/mutating-actions.md) with the class of action it is, so a new write cannot be added without someone
// deciding what it must do after success, after failure and when the target changes. The scan is a line scan of
// console/web/src/api/*.ts: a function is the nearest property or function name above a line that calls post, put, patch,
// del or sets a mutating method.
const sources = import.meta.glob("./*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const CLASSES = ["one-off", "settings", "destructive", "other"];
const STATUSES = ["unaudited", "follows the rule", "gap"];

export function mutatingFunctions(files: Record<string, string>): string[] {
  const found = new Set<string>();
  for (const [file, text] of Object.entries(files)) {
    const module = file.replace(/^\.\//, "").replace(/\.ts$/, "");
    if (module === "client" || module.endsWith(".test")) continue;
    let current = "";
    for (const line of text.split(/\r?\n/)) {
      const name =
        line.match(/^\s{2}([A-Za-z0-9_]+):\s*(?:async\s*)?\(/)?.[1]
        ?? line.match(/^\s{2}([A-Za-z0-9_]+)\s*\(.*\)\s*(?::[^{]+)?\{\s*$/)?.[1]
        ?? line.match(/^export (?:async )?function ([A-Za-z0-9_]+)/)?.[1]
        ?? line.match(/^export const ([A-Za-z0-9_]+)\s*=\s*(?:async\s*)?\(/)?.[1];
      if (name) current = name;
      if (current && /\b(post|put|patch|del|postForm|giveRequest)\s*[<(]|method:\s*["'](POST|PUT|PATCH|DELETE)["']/i.test(line)) found.add(`${module}.${current}`);
    }
  }
  return [...found].sort();
}

function inventoryRows(markdown: string) {
  return markdown.split(/\r?\n/)
    .map((line) => line.match(/^\|\s*`([A-Za-z0-9_.]+)`\s*\|\s*([a-z -]+?)\s*\|\s*([a-z -]+?)\s*\|/))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => ({ name: match[1], cls: match[2], status: match[3] }));
}

describe("the inventory of client functions that write (#1581)", () => {
  const rows = inventoryRows(inventoryDoc);
  const listed = new Set(rows.map((row) => row.name));
  const actual = mutatingFunctions(sources);

  it("finds the writes the scan is built for", () => {
    expect(actual.length).toBeGreaterThan(150);
    expect(actual).toContain("players.giveItems");
    expect(actual).toContain("admin.broadcast");
  });

  it("lists every function that writes, so a new action cannot skip the decision", () => {
    expect(actual.filter((name) => !listed.has(name))).toEqual([]);
  });

  it("lists nothing that no longer exists", () => {
    const real = new Set(actual);
    expect(rows.map((row) => row.name).filter((name) => !real.has(name))).toEqual([]);
  });

  it("gives each row a known class and status, and lists each function once", () => {
    expect(rows.filter((row) => !CLASSES.includes(row.cls) || !STATUSES.includes(row.status))).toEqual([]);
    expect(rows.length).toBe(listed.size);
  });

  it("detects a write added without a row (the scan itself fails on a new function)", () => {
    const withNew = { ...sources, "./extra.ts": "export const extra = {\n  giveEverything: (id: string) => post(`/api/x/${id}`, {}),\n};\n" };
    expect(mutatingFunctions(withNew)).toContain("extra.giveEverything");
    expect(mutatingFunctions(withNew).filter((name) => !listed.has(name))).toEqual(["extra.giveEverything"]);
  });
});
