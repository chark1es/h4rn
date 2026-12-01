import { describe, expect, it } from "vitest";

import type { ThreadSummary } from "@/gen";
import { orderKeyBetween, planReorder, spreadOrderKeys } from "./orderKey";
import {
  applyDrop,
  arrangeVerb,
  buildListItems,
  dragGapOffset,
  dropProbe,
  type ListItem,
  orderAfterMove,
  planAssignments,
  planDrop,
  planMove,
  resolveDropTarget,
  resolveDropVerb,
  resolveSweepKeys,
  slotAt,
} from "./threadDrop";

const items: ListItem[] = buildListItems({
  pinned: ["p1"],
  active: ["a1", "a2"],
  working: { count: 1, shown: ["w1"] },
  settled: ["s1"],
});

/** The slot that puts the dragged row right before `key` (or at the end). */
function slotBefore(list: readonly ListItem[], activeKey: string, key: string | null): number {
  const rest = list.filter((item) => !(item.kind === "thread" && item.key === activeKey));
  if (key === null) return rest.length;
  return rest.findIndex(
    (item) => (item.kind === "thread" ? item.key : `marker:${item.marker}`) === key,
  );
}

describe("buildListItems", () => {
  it("lays out T3's markers, with Working and Snoozed only while they hold threads", () => {
    expect(items.map((item) => (item.kind === "thread" ? item.key : `[${item.marker}]`))).toEqual([
      "[pinned-header]",
      "p1",
      "[pinned-divider]",
      "a1",
      "a2",
      "[working-header]",
      "w1",
      "[settled-header]",
      "s1",
    ]);
    const quiet = buildListItems({ pinned: [], active: ["a1"], settled: [] });
    expect(quiet.map((item) => item.kind === "marker" && item.marker)).toEqual([
      "pinned-header",
      "pinned-divider",
      false,
      "settled-header",
    ]);
  });
});

describe("resolveDropTarget", () => {
  it("never drops into Working, and keeps Working out of the orders", () => {
    expect(resolveDropTarget(items, "a1", slotBefore(items, "a1", "w1"))).toBeNull();
    expect(
      resolveDropTarget(items, "p1", slotBefore(items, "p1", "marker:working-header")),
    ).toEqual({ section: "active", pinnedOrder: [], activeOrder: ["a1", "a2", "p1"] });
  });

  it("pins at the drop position, including the top edge when there are no pins", () => {
    expect(resolveDropTarget(items, "a2", slotBefore(items, "a2", "p1"))).toEqual({
      section: "pinned",
      pinnedOrder: ["a2", "p1"],
      activeOrder: ["a1"],
    });
    const none = buildListItems({ pinned: [], active: ["a1", "a2"], settled: [] });
    // Between the Pinned header and the boundary: the top edge.
    expect(resolveDropTarget(none, "a2", 1)?.section).toBe("pinned");
    expect(resolveDropTarget(none, "a2", 0)?.section).toBe("pinned");
    expect(resolveDropTarget(none, "a2", 2)).toEqual({
      section: "active",
      pinnedOrder: [],
      activeOrder: ["a2", "a1"],
    });
  });

  it("settles anywhere below the Settled header", () => {
    expect(resolveDropTarget(items, "a1", slotBefore(items, "a1", "s1"))?.section).toBe("settled");
    expect(resolveDropTarget(items, "a1", slotBefore(items, "a1", null))?.section).toBe("settled");
  });

  it("refuses a dragged row that is not in the list", () => {
    expect(resolveDropTarget(items, "gone", 1)).toBeNull();
  });
});

describe("resolveDropVerb", () => {
  it("names the drop between sections and nothing within one", () => {
    expect(resolveDropVerb("active", "pinned")).toBe("pin");
    expect(resolveDropVerb("pinned", "active")).toBe("unpin");
    expect(resolveDropVerb("active", "settled")).toBe("settle");
    expect(resolveDropVerb("settled", "active")).toBe("unsettle");
    expect(resolveDropVerb("snoozed", "active")).toBe("wake");
    expect(resolveDropVerb("active", "active")).toBeNull();
    expect(resolveDropVerb("pinned", "pinned")).toBeNull();
    expect(resolveDropVerb("active", "working")).toBeNull();
    expect(resolveDropVerb("active", "snoozed")).toBeNull();
    expect(resolveDropVerb("active", null)).toBeNull();
  });
});

describe("planDrop", () => {
  const base = {
    pinnedOrder: ["p1"],
    pinnedKeysById: new Map([["p1", "m"]]),
    activeOrder: ["a1", "a2"],
    activeKeysById: new Map([
      ["a1", "f"],
      ["a2", "t"],
    ]),
  };

  it("never moves a Working thread", () => {
    for (const section of ["pinned", "active", "settled"] as const) {
      expect(
        planDrop({
          ...base,
          activeKey: "w1",
          activeSection: "working",
          target: { section, pinnedOrder: ["p1"], activeOrder: ["a1", "a2"] },
        }),
      ).toEqual({ kind: "none" });
    }
  });

  it("reorders Active with one key between its neighbours", () => {
    const plan = planDrop({
      ...base,
      activeKey: "a2",
      activeSection: "active",
      target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["a2", "a1"] },
    });
    expect(plan.kind).toBe("move-active");
    if (plan.kind !== "move-active") return;
    expect(plan.unpin || plan.unsettle || plan.unsnooze).toBe(false);
    expect(plan.assignments).toHaveLength(1);
    expect(plan.assignments[0]?.id).toBe("a2");
    expect((plan.assignments[0]?.orderKey ?? "") < "f").toBe(true);
  });

  it("does nothing when the order is unchanged", () => {
    expect(
      planDrop({
        ...base,
        activeKey: "a1",
        activeSection: "active",
        target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["a1", "a2"] },
      }),
    ).toEqual({ kind: "none" });
  });

  it("only changes the section while Active is ordered by return time", () => {
    const timed = { ...base, activeTimeOrdered: true };
    expect(
      planDrop({
        ...timed,
        activeKey: "a1",
        activeSection: "active",
        target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["a2", "a1"] },
      }),
    ).toEqual({ kind: "none" });
    expect(
      planDrop({
        ...timed,
        activeKey: "p1",
        activeSection: "pinned",
        target: { section: "active", pinnedOrder: [], activeOrder: ["a1", "p1", "a2"] },
      }),
    ).toEqual({
      kind: "move-active",
      order: null,
      assignments: [],
      unpin: true,
      unsettle: false,
      unsnooze: false,
    });
  });

  it("pins at the drop position with a key before the first pin", () => {
    const plan = planDrop({
      ...base,
      activeKey: "a1",
      activeSection: "active",
      target: { section: "pinned", pinnedOrder: ["a1", "p1"], activeOrder: ["a2"] },
    });
    expect(plan.kind).toBe("pin");
    if (plan.kind !== "pin") return;
    expect((plan.orderKey ?? "") < "m").toBe(true);
    expect(plan.extraAssignments).toEqual([]);
    expect(planAssignments(plan, "a1")).toEqual([{ id: "a1", orderKey: plan.orderKey }]);
  });

  it("un-settles and wakes a thread dropped into Active", () => {
    const settled = planDrop({
      ...base,
      activeKey: "s1",
      activeSection: "settled",
      target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["a1", "s1", "a2"] },
      activeKeysById: new Map([...base.activeKeysById, ["s1", null]]),
    });
    expect(settled).toMatchObject({ kind: "move-active", unsettle: true, unsnooze: false });
    const snoozed = planDrop({
      ...base,
      activeKey: "z1",
      activeSection: "snoozed",
      target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["z1", "a1", "a2"] },
    });
    expect(snoozed).toMatchObject({ kind: "move-active", unsnooze: true, unsettle: false });
  });

  it("settles a drop on the Settled header, but not a settled thread again", () => {
    const target = { section: "settled" as const, pinnedOrder: ["p1"], activeOrder: ["a1"] };
    expect(planDrop({ ...base, activeKey: "a2", activeSection: "active", target })).toEqual({
      kind: "settle",
    });
    expect(planDrop({ ...base, activeKey: "s1", activeSection: "settled", target })).toEqual({
      kind: "none",
    });
  });

  it("rewrites the section when a neighbour has no key", () => {
    const plan = planDrop({
      ...base,
      activeKey: "a2",
      activeSection: "active",
      activeKeysById: new Map([
        ["a1", null],
        ["a2", null],
      ]),
      target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["a2", "a1"] },
    });
    expect(plan.kind === "move-active" && plan.assignments.map(({ id }) => id)).toEqual([
      "a2",
      "a1",
    ]);
  });
});

describe("dropProbe", () => {
  // A 30 px row whose centre sits at 75; the list starts at 0 and, with no
  // pins, its top 12 px pin.
  const edge = { top: 0, line: 12 };
  const centers = [-1, 12, 15, 45, 75, 105];
  const dragged = 4;

  it.each([
    ["near its top", 62],
    ["in the middle", 75],
    ["near its bottom", 88],
  ])("a row grabbed %s pins exactly when the pointer is in the top band", (_label, grab) => {
    const center = 75;
    const at = (pointer: number) =>
      slotAt(centers, dragged, dropProbe(center + (pointer - grab), pointer, edge));
    // Slot 1 is between the Pinned header and the divider: a pin.
    expect(at(5)).toBe(1);
    expect(at(11)).toBe(1);
    // Just below the band never pins, however low the row was grabbed.
    expect(at(13)).toBeGreaterThanOrEqual(2);
    expect(at(20)).toBeGreaterThanOrEqual(2);
  });

  it("follows the row's centre away from the edge, or when there are pins", () => {
    expect(dropProbe(80, 70, edge)).toBe(80);
    expect(dropProbe(80, 5, null)).toBe(80);
  });
});

describe("planReorder", () => {
  it("keeps a hidden row's key free when inserting between listed neighbours", () => {
    const midpoint = orderKeyBetween("f", "t") as string;
    const assignments = planReorder({
      orderedIds: ["a", "moved", "b"],
      keysById: new Map([
        ["a", "f"],
        ["b", "t"],
        ["moved", "z"],
        ["hidden", midpoint],
      ]),
      movedId: "moved",
    });
    expect(assignments).toHaveLength(1);
    const key = assignments[0]?.orderKey ?? "";
    expect(key > "f" && key < "t").toBe(true);
    expect(key).not.toBe(midpoint);
  });

  it("gives keyless rows keys in order without taking a hidden row's", () => {
    const reserved = spreadOrderKeys(6);
    const assignments = planReorder({
      orderedIds: ["c", "a", "b"],
      keysById: new Map<string, string | null>([
        ["a", null],
        ["b", null],
        ["c", null],
        ...reserved.map((key, i) => [`hidden-${i}`, key] as const),
      ]),
      movedId: "c",
    });
    expect(assignments.map(({ id }) => id)).toEqual(["c", "a", "b"]);
    const keys = assignments.map(({ orderKey }) => orderKey);
    expect(keys).toEqual([...keys].sort());
    expect(keys.every((key) => !reserved.includes(key))).toBe(true);
  });

  it("re-spreads the section when a drop lands between two rows that share a key", () => {
    // A neighbour whose new key failed to save can leave two rows on one key.
    const assignments = planReorder({
      orderedIds: ["a", "moved", "b"],
      keysById: new Map([
        ["a", "m"],
        ["b", "m"],
        ["moved", "t"],
      ]),
      movedId: "moved",
    });
    expect(assignments.map(({ id }) => id)).toEqual(["a", "moved", "b"]);
    const keys = assignments.map(({ orderKey }) => orderKey);
    expect(new Set(keys).size).toBe(3);
    expect(keys).toEqual([...keys].sort());
  });

  it.each([0, 1, 650, 676, 2_000])("spreads %i unique keys with room before each", (count) => {
    const keys = spreadOrderKeys(count);
    expect(keys).toHaveLength(count);
    expect(new Set(keys).size).toBe(count);
    expect([...keys].sort()).toEqual(keys);
    for (let index = 0; index < keys.length; index += 1) {
      const before = keys[index - 1] ?? null;
      const after = keys[index] as string;
      expect(after).toMatch(/^[a-z]*[b-z]$/);
      const between = orderKeyBetween(before, after);
      expect(between !== null && between < after).toBe(true);
    }
  });
});

describe("applyDrop", () => {
  const now = "2026-12-02T10:00:00.000Z";
  const thread = (patch: Partial<ThreadSummary>) =>
    ({
      thread_id: "t",
      pinned: false,
      snoozed_until: null,
      ...patch,
    }) as ThreadSummary;

  it("settling clears the pin, both keys and the snooze", () => {
    const next = applyDrop(
      thread({
        pinned: true,
        pinned_at: now,
        pin_order_key: "m",
        active_order_key: "t",
        snoozed_until: "2026-12-03T10:00:00.000Z",
        snooze_until: "2026-12-03T10:00:00.000Z",
      }),
      "settled",
      now,
    );
    expect(next).toMatchObject({ pinned: false, settled_override: "settled", settled_at: now });
    expect(next.snoozed_until).toBeNull();
    for (const key of ["pinned_at", "pin_order_key", "active_order_key", "snooze_until"]) {
      expect(key in next).toBe(false);
    }
  });

  it("pinning a settled thread un-settles it and keeps its first pin time", () => {
    const next = applyDrop(
      thread({ settled_override: "settled", settled_at: now, pinned_at: "2026-01-01T00:00:00Z" }),
      "pinned",
      now,
      "k",
    );
    expect(next).toMatchObject({
      pinned: true,
      pinned_at: "2026-01-01T00:00:00Z",
      pin_order_key: "k",
      settled_override: "active",
      unsettled_at: now,
    });
    expect("settled_at" in next).toBe(false);
  });

  it("a drop into Active unpins and takes its new key", () => {
    const next = applyDrop(
      thread({ pinned: true, pinned_at: now, pin_order_key: "m" }),
      "active",
      now,
      "q",
    );
    expect(next).toMatchObject({ pinned: false, active_order_key: "q" });
    expect("pin_order_key" in next).toBe(false);
  });
});

describe("resolveSweepKeys", () => {
  it("leaves out rows the action cannot apply to and rows that left the list", () => {
    const ordered = ["a", "b", "c", "d", "blocked"];
    const canApply = (key: string) => key !== "blocked";
    expect(resolveSweepKeys(ordered, "c", "blocked", canApply)).toEqual(["c", "d"]);
    expect(resolveSweepKeys(ordered, "d", "b", canApply)).toEqual(["b", "c", "d"]);
    expect(resolveSweepKeys(ordered, "gone", "a", canApply)).toEqual([]);
  });
});

describe("drag geometry", () => {
  it("opens the gap where the row will land", () => {
    // Rows at 0, 30, 60, 90; the row at 60 is dragged up to 0.
    expect([0, 30, 60, 90].map((row) => dragGapOffset(row, 60, 30, 0))).toEqual([30, 30, 0, 0]);
    // Dragged down from 0 to the slot after 60 (offset 90).
    expect([0, 30, 60, 90].map((row) => dragGapOffset(row, 0, 30, 90))).toEqual([0, -30, -30, 0]);
  });

  it("counts the items above the pointer, skipping the dragged one", () => {
    const centers = [0, 15, 45, 75];
    expect(slotAt(centers, 2, 10)).toBe(1);
    expect(slotAt(centers, 2, 100)).toBe(3);
    expect(slotAt(centers, 0, -5)).toBe(0);
  });
});

describe("Move up and Move down", () => {
  const keysById = new Map([
    ["a", "f"],
    ["b", "m"],
    ["c", "t"],
  ]);
  it("steps one place with a key between the new neighbours", () => {
    const up = planMove({ orderedIds: ["a", "b", "c"], keysById, movedId: "c", destination: "up" });
    expect(up?.order).toEqual(["a", "c", "b"]);
    const key = up?.assignments[0]?.orderKey ?? "";
    expect(up?.assignments).toHaveLength(1);
    expect(key > "f" && key < "m").toBe(true);
  });

  it("cannot move past either end", () => {
    expect(planMove({ orderedIds: ["a", "b"], keysById, movedId: "a", destination: "up" })).toBe(
      null,
    );
    expect(
      planMove({ orderedIds: ["a", "b"], keysById, movedId: "b", destination: "down" }),
    ).toBeNull();
  });

  it("places a card next to another row, or at a section's end", () => {
    expect(orderAfterMove(["a", "b", "c"], "a", { targetId: "c", placement: "after" })).toEqual([
      "b",
      "c",
      "a",
    ]);
    expect(
      orderAfterMove(["a", "b"], "x", { targetId: null, section: "active", placement: "before" }),
    ).toEqual(["x", "a", "b"]);
    expect(
      orderAfterMove(["a", "b"], "x", { targetId: null, section: "settled", placement: "before" }),
    ).toBeNull();
    expect(orderAfterMove(["a", "b"], "a", { targetId: "b", placement: "before" })).toBeNull();
  });
});

describe("arrangeVerb", () => {
  it("names each move the arrange sheet can make", () => {
    expect(arrangeVerb("active", "active")).toBe("reorder");
    expect(arrangeVerb("pinned", "pinned")).toBe("reorder");
    expect(arrangeVerb("active", "pinned")).toBe("pin");
    expect(arrangeVerb("pinned", "active")).toBe("unpin");
    expect(arrangeVerb("settled", "active")).toBe("unsettle");
    expect(arrangeVerb("snoozed", "pinned")).toBe("pin");
    expect(arrangeVerb("snoozed", "active")).toBe("wake");
    expect(arrangeVerb("active", "settled")).toBe("settle");
    expect(arrangeVerb("settled", "settled")).toBeNull();
    expect(arrangeVerb("active", "snoozed")).toBeNull();
  });
});
