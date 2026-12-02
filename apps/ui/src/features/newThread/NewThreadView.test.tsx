// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessKind, HarnessModel, HarnessModelCatalog, HostSummary } from "@/gen";

const mock = vi.hoisted(() => {
  const state: {
    connection: { status: string };
    hosts: Record<string, HostSummary>;
    localHostId: string | null;
    threads: Record<string, unknown>;
    ui: {
      newThreadOpen: boolean;
      newThreadChooserOpen?: boolean;
      newThreadPreset: { host: string; workspace?: string; chat?: boolean } | null;
    };
  } = {
    connection: { status: "online" },
    hosts: {},
    localHostId: null,
    threads: {},
    ui: { newThreadOpen: true, newThreadPreset: null },
  };
  const harness: {
    agents: unknown[];
    probes: Record<string, unknown>;
    probeErrors: Record<string, string>;
    probing: Record<string, boolean>;
    rows: unknown[];
    loaded: boolean;
  } = {
    agents: [],
    probes: {},
    probeErrors: {},
    probing: {},
    rows: [],
    loaded: false,
  };
  const attachments = {
    attachments: [] as unknown[],
    tasks: [] as unknown[],
    uploading: false,
    failed: false,
    blockedReason: null,
    inputRef: { current: null },
    addFiles: () => undefined,
    addPastedText: () => false,
    openPicker: () => undefined,
    onInputChange: () => undefined,
    remove: () => undefined,
    retry: () => undefined,
    clear: () => undefined,
  };
  return {
    projects: [] as Array<{ host: string; path: string; git: boolean }>,
    home: null as string | null,
    state,
    harness,
    attachments,
    createThread: vi.fn<(input: Record<string, unknown>) => Promise<boolean>>(),
    /** The refusal a failed start reports. */
    startError: { code: "conflict", message: "refused", hint: null } as Record<string, unknown>,
    closeNewThread: vi.fn(),
    openNewThread: vi.fn(),
    request: vi.fn(async (_body: unknown): Promise<unknown> => undefined),
    /** Whether the daemon takes start ids (`thread_lifecycle` 5). */
    startIds: true,
    startCounter: 0,
    /** Start ids this window is running, as the real store tracks them. */
    running: new Set<string>(),
  };
});

vi.mock("@/features/projects/store", async (importOriginal) => ({
  shortPath: (await importOriginal<typeof import("@/features/projects/store")>()).shortPath,
  useProjects: (selector: (value: unknown) => unknown) =>
    selector({ projects: mock.projects, home: mock.home }),
}));

vi.mock("@/lib/store/appStore", () => ({
  getClient: () => ({ request: mock.request }),
  useApp: (selector: (state: unknown) => unknown) => selector(mock.state),
  startThread: async (input: Record<string, unknown>) => {
    const startId = typeof input.startId === "string" ? input.startId : null;
    if (startId) mock.running.add(startId);
    try {
      return (await mock.createThread(input))
        ? { ok: true }
        : { ok: false, error: mock.startError };
    } finally {
      if (startId) mock.running.delete(startId);
    }
  },
  startRunning: (startId: string) => mock.running.has(startId),
  closeNewThread: mock.closeNewThread,
  openNewThread: mock.openNewThread,
  startIdsSupported: () => mock.startIds,
  newStartId: () => `start-${++mock.startCounter}`,
}));

vi.mock("@/features/harnesses/harnessStore", () => ({
  // The real store always carries a full state object; the dialog reads the
  // agents list and the harness rows from it.
  useHarnesses: (selector: (value: unknown) => unknown) => selector(mock.harness),
  useAcpAgents: () => undefined,
  useHarnessVersions: () => undefined,
  probeAcpAgent: () => Promise.resolve(null),
}));

vi.mock("@/features/proxy/proxyStore", () => ({
  useProxyCatalog: () => undefined,
  useProxy: () => undefined,
  proxyOverrideFor: () => null,
  proxyModelsFor: () => [],
}));

vi.mock("@/hooks/use-media-query", () => ({
  useIsPhone: () => false,
}));

vi.mock("@/features/attachments/use-attachments", () => ({
  useAttachmentDrafts: () => mock.attachments,
  useAttachShortcut: () => undefined,
}));

import { applyCatalog, resetModelStoreForTests } from "@/features/models/modelStore";
import { setDefaultPermissionMode } from "@/features/threads/settings";
import {
  DEFAULT_NEW_THREAD_WORKSPACE,
  flushDrafts,
  readNewThreadDraft,
  writeNewThreadDraft,
} from "@/lib/drafts";
import { readPendingDraftStart, writePendingDraftStart } from "@/lib/pendingStarts";
import { installPopupStubs } from "@/test/popups";
import { NewThreadView } from "./NewThreadView";

function host(hostId: string, name: string): HostSummary {
  return {
    host_id: hostId,
    name,
    platform: "linux",
    online: true,
    last_seen: "2026-01-01T00:00:00.000Z",
    harnesses: ["claude_code"],
    latency_ms: null,
    path: null,
    enabled: true,
  };
}

function listed(id: string, name: string | null = null, isDefault = false): HarnessModel {
  return { id, display_name: name, description: null, is_default: isDefault, efforts: [] };
}

/** A native list as the daemon reports it: the `default` alias, then models. */
function native(
  harness: HarnessKind,
  models: HarnessModel[],
  agentId: string | null = null,
): HarnessModelCatalog {
  return {
    harness,
    ...(agentId ? { agent_id: agentId } : {}),
    status: "ready",
    models,
    source: { kind: "harness" },
    fetched_at: "2026-11-28T00:00:00.000Z",
    error: null,
    refreshing: false,
    revision: 10,
  };
}

const CLAUDE = native("claude_code", [
  listed("default", "Default (recommended)", true),
  listed("model-a", "Model A"),
]);
const CODEX = native("codex", [
  listed("default", "Default (Model C)", true),
  listed("model-c", "Model C"),
  listed("model-d"),
]);

function textarea(): HTMLTextAreaElement {
  return document.getElementById("new-thread-task") as HTMLTextAreaElement;
}

/** The model trigger in the composer footer. */
function modelTrigger(): HTMLElement {
  const trigger = document.querySelector<HTMLElement>("[data-model-picker-trigger]");
  if (!trigger) throw new Error("no model control");
  return trigger;
}

/** The model id the draft will start with; "" when none is chosen. */
function modelValue(): string {
  return modelTrigger().getAttribute("data-value") ?? "";
}

/** Opens the model list, reads its rows, and closes it again. */
async function modelChoicesShown(): Promise<string[]> {
  await act(async () => {
    fireEvent.click(modelTrigger());
  });
  const rows = screen
    .getAllByRole("option")
    .filter((row) => !row.closest("[hidden]"))
    .map((row) => row.textContent ?? "");
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Model" }), { key: "Escape" });
  });
  return rows;
}

/** Picks a model from the list, typing it into the search (a listed id or a custom one). */
async function chooseModel(id: string): Promise<void> {
  await act(async () => {
    fireEvent.click(modelTrigger());
  });
  fireEvent.change(screen.getByRole("combobox", { name: "Model" }), { target: { value: id } });
  const rows = screen.getAllByRole("option").filter((row) => !row.closest("[hidden]"));
  const row =
    rows.find((candidate) => candidate.textContent?.includes(`“${id}”`)) ??
    rows.find((candidate) => candidate.textContent?.includes(id));
  if (!row) throw new Error(`no row for ${id}`);
  await act(async () => {
    fireEvent.click(row);
  });
}

describe("NewThreadView drafts", () => {
  beforeAll(installPopupStubs);

  beforeEach(() => {
    cleanup();
    flushDrafts();
    window.localStorage.clear();
    mock.state.connection.status = "online";
    mock.state.hosts = {};
    mock.state.localHostId = null;
    mock.state.threads = {};
    mock.state.ui.newThreadOpen = true;
    mock.state.ui.newThreadChooserOpen = false;
    // The chooser (or a project's own action) names the folder.
    mock.state.ui.newThreadPreset = { host: "host_a", workspace: DEFAULT_NEW_THREAD_WORKSPACE };
    mock.harness.agents = [];
    mock.harness.probes = {};
    mock.harness.probeErrors = {};
    mock.harness.probing = {};
    // Detection has answered: Claude Code and Codex are installed. A test
    // about detection itself overrides these.
    mock.harness.rows = [
      { harness: "claude_code", installed: "2.1.329" },
      { harness: "codex", installed: "0.171.0" },
    ];
    mock.harness.loaded = true;
    mock.projects = [];
    mock.home = null;
    mock.createThread.mockReset();
    mock.startIds = true;
    mock.startCounter = 0;
    mock.running.clear();
    mock.attachments.clear = () => undefined;
    mock.startError = { code: "conflict", message: "refused", hint: null };
    mock.closeNewThread.mockReset();
    mock.openNewThread.mockReset();
    // The daemon detected these at startup; the dialog never asks itself.
    resetModelStoreForTests({
      catalogs: { claude_code: CLAUDE, codex: CODEX },
      loaded: true,
    });
    setDefaultPermissionMode("approval_required");
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps the task box and Start disabled until a host is bound", async () => {
    mock.state.hosts = {};
    mock.state.localHostId = null;

    const view = render(<NewThreadView />);

    expect(textarea().disabled).toBe(true);
    expect(textarea().placeholder).toBe("Connecting…");
    expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    view.rerender(<NewThreadView />);

    await waitFor(() => expect(textarea().disabled).toBe(false));
    expect(textarea().placeholder).not.toBe("Connecting…");
  });

  it("disables the task box again after closing and reopening before a host resolves", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    const view = render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));

    mock.state.ui.newThreadOpen = false;
    view.rerender(<NewThreadView />);

    // Reopen while no host is known yet: the old binding must not survive.
    mock.state.hosts = {};
    mock.state.localHostId = null;
    mock.state.ui.newThreadOpen = true;
    view.rerender(<NewThreadView />);

    await waitFor(() => expect(textarea().disabled).toBe(true));
    expect(textarea().placeholder).toBe("Connecting…");
    expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("adopts the default host and its saved draft when the host resolves", async () => {
    writeNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE, "saved prompt");
    flushDrafts();

    const view = render(<NewThreadView />);
    expect(textarea().value).toBe("");

    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    view.rerender(<NewThreadView />);

    await waitFor(() => expect(textarea().value).toBe("saved prompt"));
  });

  it("switches host and draft together when the user picks another online host", async () => {
    writeNewThreadDraft("host_b", DEFAULT_NEW_THREAD_WORKSPACE, "for beta");
    flushDrafts();
    mock.state.hosts = { host_a: host("host_a", "alpha"), host_b: host("host_b", "beta") };
    mock.state.localHostId = null;

    render(<NewThreadView />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Host: alpha" })).toBeTruthy());

    fireEvent.pointerDown(screen.getByRole("button", { name: "Host: alpha" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    const option = await screen.findByRole("menuitemradio", { name: /beta/ });
    fireEvent.click(option);

    await waitFor(() => expect(textarea().value).toBe("for beta"));
    expect(screen.getByRole("button", { name: "Host: beta" })).toBeTruthy();
  });

  it("does not offer a host switched off in Connect", async () => {
    mock.state.hosts = {
      host_a: host("host_a", "alpha"),
      host_b: { ...host("host_b", "beta"), enabled: false },
    };
    mock.state.localHostId = null;

    render(<NewThreadView />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Host: alpha" })).toBeTruthy());

    fireEvent.pointerDown(screen.getByRole("button", { name: "Host: alpha" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    await screen.findByRole("menuitemradio", { name: /alpha/ });
    expect(screen.queryByRole("menuitemradio", { name: /beta/ })).toBeNull();
  });

  it("rebinds a chosen host that stops being eligible", async () => {
    writeNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE, "for alpha");
    writeNewThreadDraft("host_b", DEFAULT_NEW_THREAD_WORKSPACE, "for beta");
    flushDrafts();
    mock.state.hosts = { host_a: host("host_a", "alpha"), host_b: host("host_b", "beta") };
    mock.state.localHostId = null;

    const view = render(<NewThreadView />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Host: alpha" })).toBeTruthy());

    fireEvent.pointerDown(screen.getByRole("button", { name: "Host: alpha" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /beta/ }));
    await waitFor(() => expect(textarea().value).toBe("for beta"));

    // The user's chosen host is gone; the dialog falls back to the default.
    mock.state.hosts = { host_a: host("host_a", "alpha") };
    view.rerender(<NewThreadView />);

    await waitFor(() => expect(textarea().value).toBe("for alpha"));
    expect(screen.getByRole("button", { name: "Host: alpha" })).toBeTruthy();
  });

  it("rebinds to the daemon's own host when it arrives before the user picks one", async () => {
    writeNewThreadDraft("host_local", DEFAULT_NEW_THREAD_WORKSPACE, "local draft");
    flushDrafts();
    mock.state.hosts = { host_remote: host("host_remote", "alpha") };
    mock.state.localHostId = null;

    const view = render(<NewThreadView />);
    await waitFor(() => expect(textarea().value).toBe(""));
    expect(screen.getByRole("button", { name: "Host: alpha" })).toBeTruthy();

    mock.state.hosts = {
      host_remote: host("host_remote", "alpha"),
      host_local: host("host_local", "zulu"),
    };
    mock.state.localHostId = "host_local";
    view.rerender(<NewThreadView />);

    await waitFor(() => expect(textarea().value).toBe("local draft"));
    expect(screen.getByRole("button", { name: "Host: zulu" })).toBeTruthy();
  });

  it("does nothing on Cmd+Enter before a host resolves", () => {
    mock.state.hosts = {};
    mock.state.localHostId = null;

    render(<NewThreadView />);
    fireEvent.change(textarea(), { target: { value: "typed before a host" } });
    fireEvent.keyDown(textarea(), { key: "Enter", metaKey: true });

    expect(mock.createThread).not.toHaveBeenCalled();
    expect(
      Object.keys(window.localStorage).filter((key) => key.startsWith("h4rn.newThread.workspace.")),
    ).toEqual([]);
  });

  it("falls back to the daemon's cached models when the probe answer carries an error", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [{ id: "cached-model", name: "Cached" }],
        modes: [],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    // The probe completed, but the agent failed its handshake: its error is on
    // the answer, not a rejected request.
    mock.harness.probes = {
      demo: {
        id: "demo",
        installed: true,
        version: null,
        models: [],
        modes: [],
        error: "the agent exited before the handshake",
      },
    };

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Demo agent" })).toBeTruthy(),
    );
    const options = await modelChoicesShown();
    expect(options).toEqual(["cached-model"]);
    expect(screen.getByText("the agent exited before the handshake")).toBeTruthy();
  });

  it("keeps the model as default after a probe unless the user picks one", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [],
        modes: [],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    mock.harness.probes = {
      demo: {
        id: "demo",
        installed: true,
        version: null,
        models: [
          { id: "first-model", name: "First" },
          { id: "second-model", name: "Second" },
        ],
        modes: [],
        error: null,
      },
    };
    applyCatalog(native("acp", [listed("default", "Default", true)], "demo"));

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Demo agent" })).toBeTruthy(),
    );

    expect(modelValue()).toBe("default");
  });

  it("offers only the approval modes the agent actually advertises", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [],
        modes: [],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    // An agent with its own mode ids: h4rn maps none of them.
    mock.harness.probes = {
      demo: {
        id: "demo",
        installed: true,
        version: null,
        models: [{ id: "demo-model", name: "Demo" }],
        modes: [
          { id: "code", name: "Code", description: null },
          { id: "architect", name: "Architect", description: null },
        ],
        error: null,
      },
    };

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));

    // The permission control says the agent manages its mode instead of
    // offering a row of modes it would refuse.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Demo agent" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: /^Permissions:/ }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    expect(await screen.findByText(/the agent manages its own mode/)).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Permission mode" })).toBeNull();
  });

  it("shows no mode picker until the agent names any mode", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [],
        modes: [],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    // The agent advertises no mode catalogue at all. h4rn cannot map a mode it
    // was never told about, so all four h4rn modes must not be offered.
    mock.harness.probes = {
      demo: {
        id: "demo",
        installed: true,
        version: null,
        models: [{ id: "demo-model", name: "Demo" }],
        modes: [],
        error: null,
      },
    };

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Demo agent" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: /^Permissions:/ }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    expect(await screen.findByText(/the agent manages its own mode/)).toBeTruthy();
    expect(screen.queryAllByRole("menuitemradio")).toHaveLength(0);
  });

  it("groups the harness menu: detected harnesses, then configured agents", async () => {
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["claude_code", "codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [
      { harness: "claude_code", installed: "2.1.329" },
      { harness: "codex", installed: "0.171.0" },
    ];
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [],
        modes: [],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows.map((row) => row.textContent)).toEqual(["Claude Code", "Codex", "Demo agent"]);
    expect(screen.getByText("Harnesses")).toBeTruthy();
    expect(screen.getByText("Agents")).toBeTruthy();
    expect(rows[0]?.getAttribute("aria-checked")).toBe("true");
  });

  it("offers an agent with a fixed folder in a chat draft only as unavailable, with why", async () => {
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["claude_code"] },
    };
    mock.state.localHostId = "host_a";
    mock.state.ui.newThreadPreset = { host: "host_a", chat: true };
    mock.harness.loaded = true;
    mock.harness.rows = [{ harness: "claude_code", installed: "2.1.329" }];
    const agent = (id: string, name: string, workingDir: unknown) => ({
      id,
      name,
      command: id,
      env: {},
      working_dir: workingDir,
      installed: true,
      models: [],
      modes: [],
      version: null,
      path: `/usr/bin/${id}`,
    });
    mock.harness.agents = [
      agent("pinned", "Pinned agent", { kind: "fixed_path", path: "/srv/agent-home" }),
      agent("roaming", "Roaming agent", { kind: "thread_workspace" }),
    ];

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    const rows = await screen.findAllByRole("menuitemradio");
    const pinned = rows.find((row) => row.textContent?.includes("Pinned agent"));
    const roaming = rows.find((row) => row.textContent?.includes("Roaming agent"));
    expect(pinned?.getAttribute("aria-disabled")).toBe("true");
    expect(pinned?.textContent).toContain("Runs in its own folder, so it can't start a chat");
    expect(roaming?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("offers only installed harnesses, and a missing agent only as unavailable", async () => {
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["claude_code", "codex", "opencode"] },
    };
    mock.state.localHostId = "host_a";
    // The host advertises three, but only Codex was found on this machine.
    mock.harness.rows = [
      { harness: "claude_code", installed: null },
      { harness: "codex", installed: "0.171.0" },
      { harness: "opencode", installed: null },
    ];
    mock.harness.agents = [
      {
        id: "gone",
        name: "Gone agent",
        command: "gone-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: false,
        models: [],
        modes: [],
        version: null,
        path: null,
      },
    ];

    render(<NewThreadView />);
    // Claude Code is not installed, so the draft starts on Codex instead.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Codex" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Codex" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows.map((row) => row.textContent)).toEqual(["Codex", "Gone agent · not installed"]);
    expect(rows[1]?.getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps Start disabled while no harness is installed", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.rows = [
      { harness: "claude_code", installed: null },
      { harness: "codex", installed: null },
    ];

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    const start = screen.getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(start.title).toBe("Install a harness to start a thread.");
    expect(screen.getByRole("button", { name: /Harness/ }).textContent).toContain(
      "No harness detected",
    );
  });

  it("offers no harness until detection answers", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.rows = [];
    mock.harness.loaded = false;

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    const start = screen.getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(start.title).toBe("Detecting harnesses…");
  });

  it("offers Plan at creation and keeps a Plan default", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    setDefaultPermissionMode("plan");

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    // Claude Code has a real plan mode, so the draft offers it and does not
    // coerce the device's Plan default to the first row.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Permissions: Plan" })).toBeTruthy(),
    );
  });

  it("offers the agent's own mode ids at creation", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [],
        modes: [],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    mock.harness.probes = {
      demo: {
        id: "demo",
        installed: true,
        version: null,
        models: [{ id: "demo-model", name: "Demo" }],
        modes: [
          { id: "acceptEdits", name: "Accept edits", description: null },
          { id: "bypassPermissions", name: "Bypass", description: null },
        ],
        error: null,
      },
    };

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));

    // The daemon maps these ids to auto-accept-edits and full-access, so the
    // dialog offers them instead of deciding the agent manages its own mode.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Permissions: Auto-accept edits" })).toBeTruthy(),
    );
  });

  it("shows a fixed working directory and starts the thread there", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "fixed_path", path: "/srv/agent-home" },
        installed: true,
        models: [],
        modes: [{ id: "default", name: "Default", description: null }],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    mock.harness.probes = {
      demo: {
        id: "demo",
        installed: true,
        version: null,
        models: [{ id: "demo-model", name: "Demo" }],
        modes: [{ id: "default", name: "Default", description: null }],
        error: null,
      },
    };

    applyCatalog(native("acp", [listed("default", "Default", true)], "demo"));

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));
    await waitFor(() =>
      expect(screen.getByText("This agent always runs in /srv/agent-home.")).toBeTruthy(),
    );

    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      harness: "acp",
      agentId: "demo",
      workspacePath: "/srv/agent-home",
      prompt: "build it",
    });
  });

  it("offers an ACP agent's stored thinking levels and starts with the one picked", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [{ id: "demo-model", name: "Demo" }],
        modes: [{ id: "default", name: "Default", description: null }],
        efforts: ["low", "high"],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    // This device may not probe: the levels come from the daemon's stored
    // result, and the listed model names none of its own.
    mock.harness.probeErrors = { demo: "admin scope required" };
    applyCatalog(
      native("acp", [listed("default", "Default", true), listed("demo-model", "Demo")], "demo"),
    );

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));

    const effort = await screen.findByRole("button", { name: "Reasoning effort: Default" });
    fireEvent.pointerDown(effort, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const levels = (await screen.findAllByRole("menuitemradio")).map(
      (option) => option.textContent,
    );
    expect(levels).toEqual(["Default", "Low", "High"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Reasoning effort: High" })).toBeTruthy(),
    );

    fireEvent.change(textarea(), { target: { value: "think it through" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      harness: "acp",
      agentId: "demo",
      reasoningEffort: "high",
    });
  });

  it("can start with an agent level that is literally named default", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [],
        modes: [{ id: "default", name: "Default", description: null }],
        efforts: ["default", "high"],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    mock.harness.probeErrors = { demo: "admin scope required" };
    applyCatalog(native("acp", [listed("default", "Default", true)], "demo"));

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));

    const effort = await screen.findByRole("button", { name: "Reasoning effort: Default" });
    fireEvent.pointerDown(effort, { button: 0, ctrlKey: false, pointerType: "mouse" });
    // The first "Default" sends nothing; the second is the agent's level.
    const options = await screen.findAllByRole("menuitemradio");
    expect(options.map((option) => option.textContent)).toEqual(["Default", "Default", "High"]);
    const level = options[1];
    if (!level) throw new Error("the agent's level is listed");
    fireEvent.click(level);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.change(textarea(), { target: { value: "use the default level" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      harness: "acp",
      reasoningEffort: "default",
    });
  });

  it("prefers a fresh probe's thinking levels over the stored ones", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [],
        modes: [],
        efforts: ["low"],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    mock.harness.probes = {
      demo: {
        id: "demo",
        installed: true,
        version: null,
        models: [{ id: "demo-model", name: "Demo" }],
        modes: [],
        efforts: ["minimal", "max"],
        error: null,
      },
    };
    applyCatalog(native("acp", [listed("default", "Default", true)], "demo"));

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));

    const effort = await screen.findByRole("button", { name: "Reasoning effort: Default" });
    fireEvent.pointerDown(effort, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const levels = (await screen.findAllByRole("menuitemradio")).map(
      (option) => option.textContent,
    );
    expect(levels).toEqual(["Default", "Minimal", "Max"]);
  });

  it("shows no levels for a concrete ACP model, or when a fresh probe found none", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.harness.agents = [
      {
        id: "demo",
        name: "Demo agent",
        command: "demo-agent",
        env: {},
        working_dir: { kind: "thread_workspace" },
        installed: true,
        models: [{ id: "demo-model", name: "Demo" }],
        modes: [],
        efforts: ["low", "high"],
        version: null,
        path: "/usr/bin/demo-agent",
      },
    ];
    // The device may not probe, so the stored levels describe the default.
    mock.harness.probeErrors = { demo: "admin scope required" };
    applyCatalog(
      native("acp", [listed("default", "Default", true), listed("demo-model", "Demo")], "demo"),
    );

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));
    await screen.findByRole("button", { name: "Reasoning effort: Default" });

    // The probe described the default model only; a concrete one shows none.
    await chooseModel("demo-model");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Reasoning effort/ })).toBeNull(),
    );

    // A probe that ran and found no level beats the stored list.
    cleanup();
    mock.harness.probeErrors = {};
    mock.harness.probes = {
      demo: {
        id: "demo",
        installed: true,
        version: null,
        models: [{ id: "demo-model", name: "Demo" }],
        modes: [],
        efforts: [],
        error: null,
      },
    };
    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Demo agent/ }));
    await waitFor(() => expect(modelValue()).toBe("default"));
    expect(screen.queryByRole("button", { name: /Reasoning effort/ })).toBeNull();
  });

  it("shows no effort note for a model with no effort control", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    applyCatalog(
      native("claude_code", [
        listed("default", "Default (recommended)", true),
        { ...listed("plain", "Plain"), effort_unsupported: true },
      ]),
    );

    render(<NewThreadView />);
    await waitFor(() => expect(modelValue()).toBe("default"));
    await chooseModel("plain");
    await waitFor(() => expect(modelValue()).toBe("plain"));
    expect(screen.queryByRole("button", { name: /Reasoning effort/ })).toBeNull();
    expect(screen.queryByText("Effort")).toBeNull();
  });

  it("starts on the visible host and folder and clears the submitted draft", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));

    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      host: "host_a",
      workspacePath: DEFAULT_NEW_THREAD_WORKSPACE,
      prompt: "build it",
      chat: false,
      worktree: null,
      fromDraft: true,
    });
    await waitFor(() =>
      expect(readNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE)).toBe(""),
    );
  });

  it("leaves the attachments of a draft opened for another project while a start ran", async () => {
    let finish: (ok: boolean) => void = () => undefined;
    mock.createThread.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const clear = vi.fn();
    mock.attachments.clear = clear;
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    const view = render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));

    // Another project's draft opens while the slow start runs.
    mock.state.ui.newThreadPreset = { host: "host_a", workspace: "/srv/other" };
    view.rerender(<NewThreadView />);

    await act(async () => finish(true));
    await waitFor(() =>
      expect(readNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE)).toBe(""),
    );
    expect(clear).not.toHaveBeenCalled();
  });

  it("clears the attachments of the draft that started", async () => {
    mock.createThread.mockResolvedValue(true);
    const clear = vi.fn();
    mock.attachments.clear = clear;
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    await waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
  });

  it("keeps Start disabled while a start is in flight, even when hosts or harnesses refresh", async () => {
    let finish: (ok: boolean) => void = () => undefined;
    mock.createThread.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    const view = render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));

    // hosts_changed and a harness versions reply arrive as new objects.
    mock.state.hosts = { host_a: { ...host("host_a", "atlas") } };
    mock.harness.rows = [{ harness: "claude_code", installed: "1.0.0" }];
    mock.harness.loaded = true;
    view.rerender(<NewThreadView />);

    const send = screen.getByRole("button", { name: "Starting…" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(textarea(), { key: "Enter", ctrlKey: true });
    fireEvent.click(send);
    expect(mock.createThread).toHaveBeenCalledTimes(1);

    await act(async () => finish(true));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Starting…" })).toBeNull());
  });

  it("keeps Start busy across a close and reopen, and asks again with the same start id", async () => {
    let finish: (ok: boolean) => void = () => undefined;
    mock.createThread.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    const view = render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({ startId: "start-1" });
    expect(readPendingDraftStart("host_a", DEFAULT_NEW_THREAD_WORKSPACE)?.startId).toBe("start-1");

    // Close the draft while the start runs, then open it again.
    mock.state.ui.newThreadOpen = false;
    view.rerender(<NewThreadView />);
    mock.state.ui.newThreadOpen = true;
    view.rerender(<NewThreadView />);

    // Still the same start: Start is busy, and the start is asked for again
    // under its own id, never a new one.
    const send = await screen.findByRole("button", { name: "Starting…" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(2));
    fireEvent.keyDown(textarea(), { key: "Enter", ctrlKey: true });
    fireEvent.click(send);
    expect(mock.createThread).toHaveBeenCalledTimes(2);
    for (const [input] of mock.createThread.mock.calls) {
      expect(input).toMatchObject({ startId: "start-1", prompt: "build it" });
    }

    await act(async () => finish(true));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Starting…" })).toBeNull());
    expect(readPendingDraftStart("host_a", DEFAULT_NEW_THREAD_WORKSPACE)).toBeNull();
  });

  it("shows a start saved before a reload, and sends it again only on Start", async () => {
    mock.createThread.mockResolvedValue(true);
    writeNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE, "saved prompt");
    flushDrafts();
    writePendingDraftStart({
      startId: "start-before-reload",
      input: {
        host: "host_a",
        harness: "claude_code",
        workspacePath: DEFAULT_NEW_THREAD_WORKSPACE,
        model: "default",
        prompt: "saved prompt",
      },
      submission: {
        host: "host_a",
        workspace: DEFAULT_NEW_THREAD_WORKSPACE,
        text: "saved prompt",
        slotWorkspace: DEFAULT_NEW_THREAD_WORKSPACE,
        revision: null,
      },
      at: Date.now(),
    });
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadView />);

    // Opening the draft only shows the saved start; it never jumps away.
    await screen.findByText(/An earlier start here may still be running: “saved prompt”/);
    expect(mock.createThread).not.toHaveBeenCalled();
    expect(readPendingDraftStart("host_a", DEFAULT_NEW_THREAD_WORKSPACE)?.startId).toBe(
      "start-before-reload",
    );

    const check = screen.getByRole("button", { name: "Check on the earlier start" });
    expect((check as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(check);

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      startId: "start-before-reload",
      prompt: "saved prompt",
      fromDraft: true,
    });
    await waitFor(() =>
      expect(readPendingDraftStart("host_a", DEFAULT_NEW_THREAD_WORKSPACE)).toBeNull(),
    );
  });

  it("sends no start id to a daemon that cannot take one", async () => {
    mock.startIds = false;
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).not.toHaveProperty("startId");
    expect(readPendingDraftStart("host_a", DEFAULT_NEW_THREAD_WORKSPACE)).toBeNull();
  });

  it("starts on the harness's own default and lists what it detected", async () => {
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [{ harness: "codex", installed: "0.171.0" }];

    render(<NewThreadView />);
    await waitFor(() => expect(modelValue()).toBe("default"));
    // The dialog never probes on open: the list is the daemon's cache.
    expect(mock.request).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "list_harness_models" }),
      expect.anything(),
    );
    const options = await modelChoicesShown();
    expect(options).toHaveLength(3);
    expect(options[0]).toContain("Default (Model C)");
    expect(options[1]).toContain("Model C");
    expect(options[2]).toBe("model-d");
  });

  it("keeps Start disabled with an empty model until one is chosen", async () => {
    resetModelStoreForTests({ catalogs: {}, loaded: true });
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });

    // Nothing detected yet: no model is filled in on the person's behalf.
    expect(modelValue()).toBe("");
    const start = screen.getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(start.title).toBe("Choose a model first.");

    await chooseModel("my-model");
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({ model: "my-model" });
  });

  it("keeps the chosen model when the host already bound is picked again", async () => {
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [{ harness: "codex", installed: "0.171.0" }];

    render(<NewThreadView />);
    await waitFor(() => expect(modelValue()).toBe("default"));
    await chooseModel("model-d");

    // Picking the row that is already selected must change nothing.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Host: atlas" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /atlas/ }));

    await waitFor(() => expect(modelValue()).toBe("model-d"));
  });

  it("starts the new harness on its own default when the harness changes", async () => {
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["claude_code", "codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [
      { harness: "claude_code", installed: "2.1.329" },
      { harness: "codex", installed: "0.171.0" },
    ];

    render(<NewThreadView />);
    await waitFor(() => expect(modelValue()).toBe("default"));
    await chooseModel("model-a");

    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Codex/ }));

    // Claude Code's model means nothing to Codex.
    await waitFor(() => expect(modelValue()).toBe("default"));
  });

  it("keeps a non-first harness and its typed model when the bound host is picked again", async () => {
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["claude_code", "codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [
      { harness: "claude_code", installed: "2.1.329" },
      { harness: "codex", installed: "0.171.0" },
    ];

    render(<NewThreadView />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Codex/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Codex" })).toBeTruthy(),
    );
    await chooseModel("gpt-6.2-astra");

    // Picking the host that is already bound changes nothing, even though its
    // first detected harness is Claude Code.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Host: atlas" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /atlas/ }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Harness: Codex" })).toBeTruthy(),
    );
    expect(modelValue()).toBe("gpt-6.2-astra");
  });

  it("adopts a detected list that arrives after the dialog opened", async () => {
    resetModelStoreForTests({ catalogs: {}, loaded: true });
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [{ harness: "codex", installed: "0.171.0" }];

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    expect(modelValue()).toBe("");

    act(() => applyCatalog({ ...CODEX, revision: 20 }));
    await waitFor(() => expect(modelValue()).toBe("default"));
  });

  it("never overwrites a model the person typed when the list arrives", async () => {
    resetModelStoreForTests({ catalogs: {}, loaded: true });
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [{ harness: "codex", installed: "0.171.0" }];

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    await chooseModel("my-own-model");

    act(() => applyCatalog({ ...CODEX, revision: 20 }));
    await waitFor(() => expect(modelValue()).toBe("my-own-model"));
  });
  it("offers Local or New worktree only for a git project on the bound host", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.home = "/home/you";
    mock.state.ui.newThreadPreset = { host: "host_a", workspace: "~/code" };

    const view = render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    expect(screen.queryByRole("radio", { name: "New worktree" })).toBeNull();

    // A folder that is not a repository has no worktree to make.
    mock.projects = [{ host: "host_a", path: "/home/you/code", git: false }];
    view.rerender(<NewThreadView />);
    expect(screen.queryByRole("radio", { name: "New worktree" })).toBeNull();
    expect(screen.getByText("Runs in ~/code.")).toBeTruthy();

    mock.projects = [{ host: "host_a", path: "/home/you/code", git: true }];
    view.rerender(<NewThreadView />);
    expect(screen.getByRole("radio", { name: "New worktree" })).toBeTruthy();

    // A project on another machine is not this thread's.
    mock.projects = [{ host: "host_b", path: "/home/you/code", git: true }];
    view.rerender(<NewThreadView />);
    expect(screen.queryByRole("radio", { name: "New worktree" })).toBeNull();
  });

  it("starts a new worktree from origin by default, with a named branch", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.projects = [{ host: "host_a", path: DEFAULT_NEW_THREAD_WORKSPACE, git: true }];

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    // Local is the default: the thread runs in the project's own checkout.
    expect(screen.queryByLabelText("New worktree branch name")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "New worktree" }));
    fireEvent.change(screen.getByLabelText("New worktree branch name"), {
      target: { value: "feature/login" },
    });
    const origin = screen.getByRole("switch", {
      name: "Start the worktree from the remote's default branch",
    });
    expect(origin.getAttribute("aria-checked")).toBe("true");
    // The hint belongs to the switch: focusing it describes it, and its
    // name stays its own.
    act(() => origin.focus());
    await waitFor(() => expect(origin.getAttribute("aria-describedby")).toBeTruthy());
    const hint = document.getElementById(origin.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toContain("Fetches the remote first");
    expect(origin.getAttribute("aria-labelledby")).toBeNull();
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      workspacePath: DEFAULT_NEW_THREAD_WORKSPACE,
      worktree: "feature/login",
      startFromOrigin: true,
    });
  });

  it("remembers a worktree that starts from the local branch", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.projects = [{ host: "host_a", path: DEFAULT_NEW_THREAD_WORKSPACE, git: true }];

    const view = render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.click(screen.getByRole("radio", { name: "New worktree" }));
    fireEvent.click(
      screen.getByRole("switch", { name: "Start the worktree from the remote's default branch" }),
    );
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      worktree: true,
      startFromOrigin: false,
    });

    // The next draft on this device starts with the same choice.
    view.unmount();
    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.click(screen.getByRole("radio", { name: "New worktree" }));
    expect(
      screen
        .getByRole("switch", { name: "Start the worktree from the remote's default branch" })
        .getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("never asks the remote for a local thread", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.projects = [{ host: "host_a", path: DEFAULT_NEW_THREAD_WORKSPACE, git: true }];

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      worktree: null,
      startFromOrigin: false,
    });
  });

  it("offers the local branch when the remote cannot be reached", async () => {
    mock.createThread.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mock.startError = {
      code: "origin_unavailable",
      message: "could not reach the remote `origin`: offline",
      hint: null,
    };
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.projects = [{ host: "host_a", path: DEFAULT_NEW_THREAD_WORKSPACE, git: true }];

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.click(screen.getByRole("radio", { name: "New worktree" }));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("could not reach the remote `origin`: offline");
    // The text is still there to send again.
    expect(textarea().value).toBe("build it");

    fireEvent.click(screen.getByRole("button", { name: "Start from local branch" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(2));
    expect(mock.createThread.mock.calls[1]?.[0]).toMatchObject({
      worktree: true,
      startFromOrigin: false,
    });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("starts a chat with no folder and no branch controls", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.projects = [{ host: "host_a", path: DEFAULT_NEW_THREAD_WORKSPACE, git: true }];
    mock.state.ui.newThreadPreset = { host: "host_a", chat: true };

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    expect(screen.getByRole("heading", { name: "New chat" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "New worktree" })).toBeNull();
    expect(
      screen.getByText("Runs in its own new folder. A chat has no branch or worktree."),
    ).toBeTruthy();

    fireEvent.change(textarea(), { target: { value: "plan a trip" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      chat: true,
      workspacePath: "",
      worktree: null,
      startFromOrigin: false,
    });
    // A chat is never remembered as the last folder used.
    expect(
      Object.keys(window.localStorage).filter((key) => key.startsWith("h4rn.newThread.workspace.")),
    ).toEqual([]);
  });

  it("moves to the other project's own draft when the project changes", async () => {
    writeNewThreadDraft("host_a", "~/code/web", "web work");
    flushDrafts();
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    const view = render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "api work" } });

    // The header's project button reopens the chooser.
    fireEvent.click(screen.getByRole("button", { name: /Change project/ }));
    expect(mock.openNewThread).toHaveBeenCalledWith();

    mock.state.ui.newThreadPreset = { host: "host_a", workspace: "~/code/web" };
    view.rerender(<NewThreadView />);
    await waitFor(() => expect(textarea().value).toBe("web work"));
    expect(readNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE)).toBe("api work");
  });

  it("keeps Start disabled until a project is chosen", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.state.ui.newThreadPreset = null;

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });
    const start = screen.getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(start.title).toBe("Choose a project first.");
  });

  it("puts the cursor in the task box once the chooser has closed", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.state.ui.newThreadChooserOpen = true;

    const view = render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    textarea().blur();
    expect(document.activeElement).not.toBe(textarea());

    mock.state.ui.newThreadChooserOpen = false;
    view.rerender(<NewThreadView />);
    await waitFor(() => expect(document.activeElement).toBe(textarea()));
  });

  it("closes on Escape", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadView />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(mock.closeNewThread).toHaveBeenCalled();
  });
});
