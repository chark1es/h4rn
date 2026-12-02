import { describe, expect, it } from "vitest";

import { collapseDiff, computeDiff, diffStats } from "./diff";

describe("IDE unified diff", () => {
  it("keeps shared lines as context and marks the change", () => {
    const lines = computeDiff("a\nb\nc\n", "a\nB\nc\n");
    expect(lines.map((line) => line.kind)).toEqual(["context", "removed", "added", "context"]);
    expect(diffStats(lines)).toEqual({ added: 1, removed: 1 });
    const added = lines.find((line) => line.kind === "added");
    expect(added?.text).toBe("B");
    expect(added?.newLine).toBe(2);
  });

  it("treats a missing side as empty rather than a blank line", () => {
    expect(diffStats(computeDiff("", "one\ntwo\n"))).toEqual({ added: 2, removed: 0 });
    expect(diffStats(computeDiff("one\ntwo\n", ""))).toEqual({ added: 0, removed: 2 });
  });

  it("collapses runs outside the change context behind hunk headers", () => {
    const before = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
    const after = before.replace("line 15", "line fifteen");
    const rows = collapseDiff(computeDiff(`${before}\n`, `${after}\n`), 2);
    const hunks = rows.filter((row) => row.kind === "hunk");
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({
      oldStart: 14,
      oldCount: 5,
      newStart: 14,
      newCount: 5,
      context: "line 12",
    });
    expect(rows[0]).toEqual(hunks[0]);
    expect(rows.some((row) => row.kind === "added")).toBe(true);
  });

  it("opens a second hunk after a long collapsed gap", () => {
    const before = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
    const after = before.replace("line 5", "line five").replace("line 30", "line thirty");
    const rows = collapseDiff(computeDiff(`${before}\n`, `${after}\n`), 2);
    const hunks = rows.filter((row) => row.kind === "hunk");
    expect(hunks).toHaveLength(2);
    expect(hunks[1]).toMatchObject({ oldStart: 29, newStart: 29 });
  });

  it("returns no rows when both sides are empty", () => {
    expect(computeDiff("", "")).toEqual([]);
  });

  it("shows an unchanged long file as unchanged", () => {
    const text = `${numbered(5_000).join("\n")}\n`;
    const lines = computeDiff(text, text);
    expect(diffStats(lines)).toEqual({ added: 0, removed: 0 });
    expect(collapseDiff(lines)).toEqual([]);
  });

  it("keeps a small edit in a long file to the lines that changed", () => {
    const before = numbered(3_000);
    const after = [...before];
    after[10] = "edited near the top";
    after[2_900] = "edited near the end";
    after.splice(1_500, 0, "inserted in the middle");
    const lines = computeDiff(`${before.join("\n")}\n`, `${after.join("\n")}\n`);
    expect(diffStats(lines)).toEqual({ added: 3, removed: 2 });
    expect(collapseDiff(lines).filter((row) => row.kind === "hunk")).toHaveLength(3);
  });

  it("finds a shortest diff that rebuilds both sides", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const sample = () =>
      Array.from({ length: Math.floor(random() * 30) }, () =>
        "abcd".charAt(Math.floor(random() * 4)),
      );
    for (let round = 0; round < 200; round += 1) {
      const before = sample();
      const after = sample();
      const lines = computeDiff(
        before.map((l) => `${l}\n`).join(""),
        after.map((l) => `${l}\n`).join(""),
      );
      expect(lines.filter((l) => l.kind !== "added").map((l) => l.text)).toEqual(before);
      expect(lines.filter((l) => l.kind !== "removed").map((l) => l.text)).toEqual(after);
      const { added, removed } = diffStats(lines);
      expect(added + removed).toBe(before.length + after.length - 2 * lcsLength(before, after));
    }
  });
});

function numbered(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `line ${index}`);
}

function lcsLength(a: string[], b: string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (const item of a) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j] ?? 0;
      row[j] = item === b[j - 1] ? diagonal + 1 : Math.max(above, row[j - 1] ?? 0);
      diagonal = above;
    }
  }
  return row[b.length] ?? 0;
}
