import { describe, expect, it } from "vitest";

import type { ThreadSummary } from "@/gen";

import { folderRows, shortPath, sidebarProjects } from "./store";

function thread(
  overrides: Partial<ThreadSummary> & Pick<ThreadSummary, "thread_id" | "workspace_path">,
): ThreadSummary {
  const base = {
    thread_id: overrides.thread_id,
    parent_thread_id: null,
    host: "host_local",
    harness: "claude_code",
    title: overrides.thread_id,
    workspace_path: overrides.workspace_path,
    model: "claude-sonnet-5",
    runtime_mode: "approval_required",
    reasoning_efforts: [],
    reasoning_efforts_reported: false,
    models: [],
    fast: false,
    tab: "done",
    placed_by_user: false,
    pinned: false,
    snoozed_until: null,
    last_activity: "2026-11-20T10:00:00Z",
    agent_state: "done",
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      cost_micros: 0,
      duration_ms: 0,
      generation_ms: 0,
      tps: 0,
    },
    needs_attention: false,
    unread: false,
    ttft_ms: null,
    context_window: null,
    context_fill_percent: null,
    resume_at: null,
    rewind: "handoff",
    file_rewind: false,
    limit: null,
    pending_guest_requests: 0,
    queued_count: 0,
    queue_revision: 0,
    steer: true,
  } as ThreadSummary;
  return { ...base, ...overrides } as ThreadSummary;
}

describe("sidebar projects", () => {
  it("puts a thread imported from a linked worktree under the main checkout", () => {
    const main = thread({ thread_id: "th_main", workspace_path: "/code/api" });
    const worktree = thread({
      thread_id: "th_wt",
      workspace_path: "/code/api-wt",
      project_path: "/code/api",
    });

    const groups = sidebarProjects({
      visible: [main, worktree],
      all: [main, worktree],
      projects: [],
      prefs: { projectSort: "activity", threadSort: "activity", order: [] },
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe("host_local\u0000/code/api");
    expect(groups[0]?.name).toBe("api");
    expect(groups[0]?.threads.map((row) => row.thread_id)).toEqual(["th_main", "th_wt"]);
  });

  it("keeps an ordinary thread in its own working folder", () => {
    const one = thread({ thread_id: "th_one", workspace_path: "/code/api" });
    const two = thread({ thread_id: "th_two", workspace_path: "/code/docs" });

    const groups = sidebarProjects({
      visible: [one, two],
      all: [one, two],
      projects: [],
      prefs: { projectSort: "activity", threadSort: "activity", order: [] },
    });

    expect(groups.map((group) => group.name).sort()).toEqual(["api", "docs"]);
  });
});

describe("sidebar projects with no Active thread", () => {
  const prefs = { projectSort: "activity", threadSort: "activity", order: [] } as const;
  const project = (name: string, created_at = "2026-11-01T00:00:00Z") => ({
    id: `proj_${name}`,
    host: "host_local",
    path: `/code/${name}`,
    name,
    created_at,
    git: true,
  });

  it("keeps a registered project's folder when its only thread is pinned above the folders", () => {
    const pinned = thread({
      thread_id: "th_pinned",
      workspace_path: "/code/api",
      pinned: true,
      last_activity: "2026-11-25T10:00:00Z",
    });
    const other = thread({
      thread_id: "th_docs",
      workspace_path: "/code/docs",
      last_activity: "2026-11-20T10:00:00Z",
    });

    const groups = sidebarProjects({
      // Pinned sits above the folders, so only the docs thread is Active.
      visible: [other],
      all: [pinned, other],
      projects: [project("api"), project("docs")],
      prefs: { ...prefs, order: [] },
    });

    expect(groups.map((group) => group.name)).toEqual(["api", "docs"]);
    const api = groups[0];
    expect(api?.threads).toEqual([]);
    expect(api?.project?.name).toBe("api");
    // Sorted by its threads' latest activity, wherever they sit now.
    expect(api?.lastActivity).toBe(Date.parse("2026-11-25T10:00:00Z"));
  });

  it("tells a kept folder with only pinned or settled threads from one with none", () => {
    const pinned = thread({ thread_id: "th_api", workspace_path: "/code/api", pinned: true });
    const active = thread({ thread_id: "th_docs", workspace_path: "/code/docs" });
    const groups = sidebarProjects({
      visible: [active],
      all: [pinned, active],
      projects: [project("api"), project("docs"), project("fresh")],
      prefs: { ...prefs, projectSort: "name", order: [] },
    });
    expect(groups.map((group) => [group.name, group.threads.length, group.hasThreads])).toEqual([
      ["api", 0, true],
      ["docs", 1, true],
      ["fresh", 0, false],
    ]);
  });

  it("drops a folder that is not a registered project once no thread of it is Active", () => {
    const settled = thread({ thread_id: "th_old", workspace_path: "/code/scratch" });
    expect(
      sidebarProjects({
        visible: [],
        all: [settled],
        projects: [],
        prefs: { ...prefs, order: [] },
      }),
    ).toEqual([]);
  });
});

describe("folderRows", () => {
  it("lists each folder's rows in order, and none for a closed folder", () => {
    const a = thread({ thread_id: "th_a", workspace_path: "/code/a" });
    const b = thread({ thread_id: "th_b", workspace_path: "/code/b" });
    const groups = sidebarProjects({
      visible: [a, b],
      all: [a, b],
      projects: [],
      prefs: { projectSort: "name", threadSort: "activity", order: [] },
    });
    expect(folderRows(groups, {}, null).map((rows) => rows.map((row) => row.thread_id))).toEqual([
      ["th_a"],
      ["th_b"],
    ]);
    expect(
      folderRows(groups, { "host_local\u0000/code/a": true }, null).map((rows) =>
        rows.map((row) => row.thread_id),
      ),
    ).toEqual([[], ["th_b"]]);
  });

  it("keeps the open thread in a closed folder, as T3 does", () => {
    const a = thread({ thread_id: "th_a", workspace_path: "/code/a" });
    const a2 = thread({ thread_id: "th_a2", workspace_path: "/code/a" });
    const b = thread({ thread_id: "th_b", workspace_path: "/code/b" });
    const groups = sidebarProjects({
      visible: [a, a2, b],
      all: [a, a2, b],
      projects: [],
      prefs: { projectSort: "name", threadSort: "activity", order: [] },
    });
    expect(
      folderRows(groups, { "host_local\u0000/code/a": true }, "th_a2").map((rows) =>
        rows.map((row) => row.thread_id),
      ),
    ).toEqual([["th_a2"], ["th_b"]]);
  });
});

describe("shortPath", () => {
  it("drops the Windows verbatim prefix", () => {
    expect(shortPath("\\\\?\\C:\\")).toBe("C:\\");
    expect(shortPath("\\\\?\\C:\\Users\\me\\repo")).toBe("C:\\Users\\me\\repo");
    expect(shortPath("\\\\?\\UNC\\server\\share\\repo")).toBe("\\\\server\\share\\repo");
  });

  it("still shortens home paths", () => {
    expect(shortPath("/home/me/repo")).toBe("~/repo");
    expect(shortPath("/srv/code", "/srv")).toBe("~/code");
  });
});
