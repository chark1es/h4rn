// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessKind, HarnessModel, HarnessModelCatalog, HostSummary } from "@/gen";

const mock = vi.hoisted(() => {
  const state: {
    connection: { status: string };
    hosts: Record<string, HostSummary>;
    localHostId: string | null;
    threads: Record<string, unknown>;
    ui: {
      newThreadOpen: boolean;
      newThreadPreset: { host: string; workspace: string } | null;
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
    closeNewThread: vi.fn(),
    request: vi.fn(async (_body: unknown): Promise<unknown> => undefined),
  };
});

vi.mock("@/features/projects/store", () => ({
  useProjects: (selector: (value: unknown) => unknown) =>
    selector({ projects: mock.projects, home: mock.home }),
}));

vi.mock("@/lib/store/appStore", () => ({
  getClient: () => ({ request: mock.request }),
  useApp: (selector: (state: unknown) => unknown) => selector(mock.state),
  createThread: mock.createThread,
  closeNewThread: mock.closeNewThread,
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
  drafts,
  flushDrafts,
  readNewThreadDraft,
  writeNewThreadDraft,
} from "@/lib/drafts";
import { suggestionsOf } from "@/test/popups";
import { NewThreadDialog } from "./NewThreadDialog";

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

function folderField(): HTMLInputElement {
  return document.getElementById("new-thread-workspace") as HTMLInputElement;
}

function modelField(): HTMLInputElement {
  return document.getElementById("new-thread-model") as HTMLInputElement;
}

function commitFolder(value: string): void {
  fireEvent.change(folderField(), { target: { value } });
  fireEvent.blur(folderField());
}

describe("NewThreadDialog drafts", () => {
  beforeEach(() => {
    cleanup();
    flushDrafts();
    window.localStorage.clear();
    mock.state.connection.status = "online";
    mock.state.hosts = {};
    mock.state.localHostId = null;
    mock.state.threads = {};
    mock.state.ui.newThreadOpen = true;
    mock.state.ui.newThreadPreset = null;
    mock.harness.agents = [];
    mock.harness.probes = {};
    mock.harness.probeErrors = {};
    mock.harness.probing = {};
    mock.harness.rows = [];
    mock.harness.loaded = false;
    mock.projects = [];
    mock.home = null;
    mock.createThread.mockReset();
    mock.closeNewThread.mockReset();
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

    const view = render(<NewThreadDialog />);

    expect(textarea().disabled).toBe(true);
    expect(textarea().placeholder).toBe("Connecting…");
    expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    view.rerender(<NewThreadDialog />);

    await waitFor(() => expect(textarea().disabled).toBe(false));
    expect(textarea().placeholder).not.toBe("Connecting…");
  });

  it("disables the task box again after closing and reopening before a host resolves", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    const view = render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().disabled).toBe(false));

    mock.state.ui.newThreadOpen = false;
    view.rerender(<NewThreadDialog />);

    // Reopen while no host is known yet: the old binding must not survive.
    mock.state.hosts = {};
    mock.state.localHostId = null;
    mock.state.ui.newThreadOpen = true;
    view.rerender(<NewThreadDialog />);

    await waitFor(() => expect(textarea().disabled).toBe(true));
    expect(textarea().placeholder).toBe("Connecting…");
    expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("adopts the default host and its saved draft when the host resolves", async () => {
    writeNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE, "saved prompt");
    flushDrafts();

    const view = render(<NewThreadDialog />);
    expect(textarea().value).toBe("");

    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    view.rerender(<NewThreadDialog />);

    await waitFor(() => expect(textarea().value).toBe("saved prompt"));
    expect(folderField().value).toBe(DEFAULT_NEW_THREAD_WORKSPACE);
  });

  it("switches the prompt to a folder's draft only when the folder is committed", async () => {
    writeNewThreadDraft("host_a", "~/code/web", "web work");
    flushDrafts();
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadDialog />);
    await waitFor(() => expect(folderField().value).toBe(DEFAULT_NEW_THREAD_WORKSPACE));

    fireEvent.change(folderField(), { target: { value: "~/code/web" } });
    expect(textarea().value).toBe("");
    expect(readNewThreadDraft("host_a", "~/code/web")).toBe("web work");

    fireEvent.blur(folderField());
    await waitFor(() => expect(textarea().value).toBe("web work"));
    expect(folderField().value).toBe("~/code/web");
  });

  it("commits the folder on Enter", async () => {
    writeNewThreadDraft("host_a", "~/code/web", "web work");
    flushDrafts();
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadDialog />);
    await waitFor(() => expect(folderField().value).toBe(DEFAULT_NEW_THREAD_WORKSPACE));

    fireEvent.change(folderField(), { target: { value: "~/code/web" } });
    fireEvent.keyDown(folderField(), { key: "Enter" });

    await waitFor(() => expect(textarea().value).toBe("web work"));
  });

  it("switches host and draft together when the user picks another online host", async () => {
    writeNewThreadDraft("host_b", DEFAULT_NEW_THREAD_WORKSPACE, "for beta");
    flushDrafts();
    mock.state.hosts = { host_a: host("host_a", "alpha"), host_b: host("host_b", "beta") };
    mock.state.localHostId = null;

    render(<NewThreadDialog />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Host: alpha" })).toBeTruthy());

    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Host: alpha" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    const option = await screen.findByRole("option", { name: /beta/ });
    fireEvent.click(option);

    await waitFor(() => expect(textarea().value).toBe("for beta"));
    expect(screen.getByRole("combobox", { name: "Host: beta" })).toBeTruthy();
  });

  it("does not offer a host switched off in Connect", async () => {
    mock.state.hosts = {
      host_a: host("host_a", "alpha"),
      host_b: { ...host("host_b", "beta"), enabled: false },
    };
    mock.state.localHostId = null;

    render(<NewThreadDialog />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Host: alpha" })).toBeTruthy());

    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Host: alpha" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    await screen.findByRole("option", { name: /alpha/ });
    expect(screen.queryByRole("option", { name: /beta/ })).toBeNull();
  });

  it("rebinds a chosen host that stops being eligible", async () => {
    writeNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE, "for alpha");
    writeNewThreadDraft("host_b", DEFAULT_NEW_THREAD_WORKSPACE, "for beta");
    flushDrafts();
    mock.state.hosts = { host_a: host("host_a", "alpha"), host_b: host("host_b", "beta") };
    mock.state.localHostId = null;

    const view = render(<NewThreadDialog />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Host: alpha" })).toBeTruthy());

    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Host: alpha" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /beta/ }));
    await waitFor(() => expect(textarea().value).toBe("for beta"));

    // The user's chosen host is gone; the dialog falls back to the default.
    mock.state.hosts = { host_a: host("host_a", "alpha") };
    view.rerender(<NewThreadDialog />);

    await waitFor(() => expect(textarea().value).toBe("for alpha"));
    expect(screen.getByRole("combobox", { name: "Host: alpha" })).toBeTruthy();
  });

  it("rebinds to the daemon's own host when it arrives before the user picks one", async () => {
    writeNewThreadDraft("host_local", DEFAULT_NEW_THREAD_WORKSPACE, "local draft");
    flushDrafts();
    mock.state.hosts = { host_remote: host("host_remote", "alpha") };
    mock.state.localHostId = null;

    const view = render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().value).toBe(""));
    expect(screen.getByRole("combobox", { name: "Host: alpha" })).toBeTruthy();

    mock.state.hosts = {
      host_remote: host("host_remote", "alpha"),
      host_local: host("host_local", "zulu"),
    };
    mock.state.localHostId = "host_local";
    view.rerender(<NewThreadDialog />);

    await waitFor(() => expect(textarea().value).toBe("local draft"));
    expect(screen.getByRole("combobox", { name: "Host: zulu" })).toBeTruthy();
  });

  it("does nothing on Cmd+Enter before a host resolves", () => {
    mock.state.hosts = {};
    mock.state.localHostId = null;

    render(<NewThreadDialog />);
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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));

    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Demo agent" })).toBeTruthy(),
    );
    const options = await suggestionsOf(screen.getByLabelText("Model"));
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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Demo agent" })).toBeTruthy(),
    );

    const field = document.getElementById("new-thread-model") as HTMLInputElement;
    expect(field.value).toBe("default");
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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));

    await waitFor(() => expect(screen.getByText("Mode is managed by the agent.")).toBeTruthy());
    expect(screen.queryByRole("combobox", { name: "Mode: Approval required" })).toBeNull();
    expect(screen.queryByText("Can be changed later from the composer.")).toBeNull();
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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));

    await waitFor(() => expect(screen.getByText("Mode is managed by the agent.")).toBeTruthy());
    for (const label of [
      "Mode: Approval required",
      "Mode: Auto-accept edits",
      "Mode: Plan",
      "Mode: Full access",
    ]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
  });

  it("offers Plan at creation and keeps a Plan default", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    setDefaultPermissionMode("plan");

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    // Claude Code has a real plan mode, so the dialog offers it and does not
    // coerce the device's Plan default to the first row.
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Mode: Plan" })).toBeTruthy());
    expect(screen.getByText("Can be changed later from the composer.")).toBeTruthy();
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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));

    // The daemon maps these ids to auto-accept-edits and full-access, so the
    // dialog offers them instead of deciding the agent manages its own mode.
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Mode: Auto-accept edits" })).toBeTruthy(),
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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));
    await waitFor(() => expect(folderField().value).toBe("/srv/agent-home"));
    expect(folderField().disabled).toBe(true);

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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));

    const effort = await screen.findByRole("combobox", { name: "Reasoning effort: Default" });
    fireEvent.pointerDown(effort, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const levels = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(levels).toEqual(["Default", "Low", "High"]);
    fireEvent.click(screen.getByRole("option", { name: "High" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Reasoning effort: High" })).toBeTruthy(),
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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));

    const effort = await screen.findByRole("combobox", { name: "Reasoning effort: Default" });
    fireEvent.pointerDown(effort, { button: 0, ctrlKey: false, pointerType: "mouse" });
    // The first "Default" sends nothing; the second is the agent's level.
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["Default", "Default", "High"]);
    const level = options[1];
    if (!level) throw new Error("the agent's level is listed");
    fireEvent.click(level);
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());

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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));

    const effort = await screen.findByRole("combobox", { name: "Reasoning effort: Default" });
    fireEvent.pointerDown(effort, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const levels = (await screen.findAllByRole("option")).map((option) => option.textContent);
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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));
    await screen.findByRole("combobox", { name: "Reasoning effort: Default" });

    // The probe described the default model only; a concrete one shows none.
    fireEvent.change(modelField(), { target: { value: "demo-model" } });
    await waitFor(() =>
      expect(screen.queryByRole("combobox", { name: /Reasoning effort/ })).toBeNull(),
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
    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Demo agent/ }));
    await waitFor(() => expect(modelField().value).toBe("default"));
    expect(screen.queryByRole("combobox", { name: /Reasoning effort/ })).toBeNull();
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

    render(<NewThreadDialog />);
    await waitFor(() => expect(modelField().value).toBe("default"));
    fireEvent.change(modelField(), { target: { value: "plain" } });
    await waitFor(() => expect(modelField().value).toBe("plain"));
    expect(screen.queryByRole("combobox", { name: /Reasoning effort/ })).toBeNull();
    expect(screen.queryByText("Effort")).toBeNull();
  });

  it("does not keep the Start-press flag after the pointer is cancelled", async () => {
    writeNewThreadDraft("host_a", "~/code/web", "web work");
    flushDrafts();
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadDialog />);
    await waitFor(() => expect(folderField().value).toBe(DEFAULT_NEW_THREAD_WORKSPACE));

    const start = screen.getByRole("button", { name: "Start" });
    fireEvent.pointerDown(start, { button: 0, pointerType: "mouse" });
    fireEvent.pointerCancel(start, { button: 0, pointerType: "mouse" });

    // The flag is gone, so leaving the folder field commits it and shows its draft.
    commitFolder("~/code/web");
    await waitFor(() => expect(textarea().value).toBe("web work"));
  });

  it("does not keep the Start-press flag after the dialog closes", async () => {
    writeNewThreadDraft("host_a", "~/code/web", "web work");
    flushDrafts();
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    const view = render(<NewThreadDialog />);
    await waitFor(() => expect(folderField().value).toBe(DEFAULT_NEW_THREAD_WORKSPACE));

    fireEvent.pointerDown(screen.getByRole("button", { name: "Start" }), {
      button: 0,
      pointerType: "mouse",
    });
    mock.state.ui.newThreadOpen = false;
    view.rerender(<NewThreadDialog />);
    mock.state.ui.newThreadOpen = true;
    view.rerender(<NewThreadDialog />);
    await waitFor(() => expect(textarea().disabled).toBe(false));

    commitFolder("~/code/web");
    await waitFor(() => expect(textarea().value).toBe("web work"));
  });

  it("starts on the visible host and folder and clears the submitted draft", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadDialog />);
    await waitFor(() => expect(folderField().value).toBe(DEFAULT_NEW_THREAD_WORKSPACE));

    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      host: "host_a",
      workspacePath: DEFAULT_NEW_THREAD_WORKSPACE,
      prompt: "build it",
    });
    await waitFor(() => expect(mock.closeNewThread).toHaveBeenCalled());
    expect(readNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE)).toBe("");
  });

  it("starts with the folder on screen without swapping the visible text", async () => {
    writeNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE, "default work");
    flushDrafts();
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().value).toBe("default work"));

    // The folder is typed but not committed: Start still sends the text that
    // is on screen, to the folder on screen.
    fireEvent.change(folderField(), { target: { value: "~/code/api" } });
    expect(textarea().value).toBe("default work");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      host: "host_a",
      workspacePath: "~/code/api",
      prompt: "default work",
    });
    await waitFor(() => expect(mock.closeNewThread).toHaveBeenCalled());
    // Only the slot the text came from is cleared.
    expect(readNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE)).toBe("");
    expect(readNewThreadDraft("host_a", "~/code/api")).toBe("");
    // The folder that was used is the one the next open starts in.
    expect(drafts.readLastWorkspace("host_a")).toBe("~/code/api");
  });

  it("starts with the folder on screen even when pressing Start blurs the field", async () => {
    writeNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE, "default work");
    flushDrafts();
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().value).toBe("default work"));

    fireEvent.change(folderField(), { target: { value: "~/code/api" } });
    const start = screen.getByRole("button", { name: "Start" });
    // A real press focuses the button, blurring the folder field first.
    fireEvent.pointerDown(start, { button: 0, pointerType: "mouse" });
    fireEvent.blur(folderField());
    fireEvent.pointerUp(start, { button: 0, pointerType: "mouse" });
    expect(textarea().value).toBe("default work");
    fireEvent.click(start);

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      workspacePath: "~/code/api",
      prompt: "default work",
    });
    expect(readNewThreadDraft("host_a", DEFAULT_NEW_THREAD_WORKSPACE)).toBe("");
  });

  it("clears only the submitted folder when the folder changes while Start waits", async () => {
    writeNewThreadDraft("host_a", "~/code/api", "api work");
    writeNewThreadDraft("host_a", "~/code/web", "web work");
    flushDrafts();
    let finish: (ok: boolean) => void = () => undefined;
    mock.createThread.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    );
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";

    render(<NewThreadDialog />);
    await waitFor(() => expect(folderField().value).toBe(DEFAULT_NEW_THREAD_WORKSPACE));

    commitFolder("~/code/api");
    await waitFor(() => expect(textarea().value).toBe("api work"));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));

    commitFolder("~/code/web");
    await waitFor(() => expect(textarea().value).toBe("web work"));

    await act(async () => {
      finish(true);
    });

    expect(readNewThreadDraft("host_a", "~/code/api")).toBe("");
    expect(readNewThreadDraft("host_a", "~/code/web")).toBe("web work");
  });

  it("offers a worktree only for a git project on the bound host", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.home = "/home/you";

    const view = render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    expect(screen.queryByLabelText("Run in a new worktree")).toBeNull();

    // A folder that is not a repository has no worktree to make.
    mock.projects = [{ host: "host_a", path: "/home/you/code", git: false }];
    view.rerender(<NewThreadDialog />);
    expect(screen.queryByLabelText("Run in a new worktree")).toBeNull();

    mock.projects = [{ host: "host_a", path: "/home/you/code", git: true }];
    view.rerender(<NewThreadDialog />);
    expect(screen.getByLabelText("Run in a new worktree")).toBeTruthy();

    // A project on another machine is not this thread's.
    mock.projects = [{ host: "host_b", path: "/home/you/code", git: true }];
    view.rerender(<NewThreadDialog />);
    expect(screen.queryByLabelText("Run in a new worktree")).toBeNull();
  });

  it("expands the typed home path the way the daemon does", async () => {
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.home = "/home/you";
    mock.projects = [{ host: "host_a", path: "/home/you/code/api", git: true }];

    const view = render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    // The default folder `~/code` is not the project, so no option yet.
    expect(screen.queryByLabelText("Run in a new worktree")).toBeNull();

    commitFolder("~/code/api");
    await waitFor(() => expect(screen.getByLabelText("Run in a new worktree")).toBeTruthy());

    // A subfolder of the registered repository is inside it, so the daemon
    // resolves it to the same repository and the option stays.
    commitFolder("~/code/api/packages/web");
    await waitFor(() => expect(screen.getByLabelText("Run in a new worktree")).toBeTruthy());

    // Without the host's home there is no honest expansion, so no offer.
    mock.home = null;
    view.rerender(<NewThreadDialog />);
    expect(screen.queryByLabelText("Run in a new worktree")).toBeNull();
  });

  it("starts in a generated worktree when asked", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.projects = [{ host: "host_a", path: DEFAULT_NEW_THREAD_WORKSPACE, git: true }];

    render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.click(screen.getByLabelText("Run in a new worktree"));
    expect(screen.getByLabelText("New worktree branch name")).toBeTruthy();
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      workspacePath: DEFAULT_NEW_THREAD_WORKSPACE,
      worktree: true,
    });
  });

  it("sends a named branch when one is typed", async () => {
    mock.createThread.mockResolvedValue(true);
    mock.state.hosts = { host_a: host("host_a", "atlas") };
    mock.state.localHostId = "host_a";
    mock.projects = [{ host: "host_a", path: DEFAULT_NEW_THREAD_WORKSPACE, git: true }];

    render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.click(screen.getByLabelText("Run in a new worktree"));
    fireEvent.change(screen.getByLabelText("New worktree branch name"), {
      target: { value: "feature/login" },
    });
    fireEvent.change(textarea(), { target: { value: "build it" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));

    await waitFor(() => expect(mock.createThread).toHaveBeenCalledTimes(1));
    expect(mock.createThread.mock.calls[0]?.[0]).toMatchObject({
      worktree: "feature/login",
    });
  });

  it("starts on the harness's own default and lists what it detected", async () => {
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [{ harness: "codex", installed: "0.171.0" }];

    render(<NewThreadDialog />);
    await waitFor(() => expect(modelField().value).toBe("default"));
    // The dialog never probes on open: the list is the daemon's cache.
    expect(mock.request).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "list_harness_models" }),
      expect.anything(),
    );
    const options = await suggestionsOf(screen.getByLabelText("Model"));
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

    render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(textarea(), { target: { value: "build it" } });

    // Nothing detected yet: no model is filled in on the person's behalf.
    expect(modelField().value).toBe("");
    const start = screen.getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(start.title).toBe("Choose a model first.");

    fireEvent.change(modelField(), { target: { value: "my-model" } });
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

    render(<NewThreadDialog />);
    await waitFor(() => expect(modelField().value).toBe("default"));
    fireEvent.change(modelField(), { target: { value: "model-d" } });

    // ChipSelect fires onChange even for the row that is already selected.
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Host: atlas" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /atlas/ }));

    await waitFor(() => expect(modelField().value).toBe("model-d"));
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

    render(<NewThreadDialog />);
    await waitFor(() => expect(modelField().value).toBe("default"));
    fireEvent.change(modelField(), { target: { value: "model-a" } });

    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Codex/ }));

    // Claude Code's model means nothing to Codex.
    await waitFor(() => expect(modelField().value).toBe("default"));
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

    render(<NewThreadDialog />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Claude Code" })).toBeTruthy(),
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Harness: Claude Code" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /Codex/ }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Codex" })).toBeTruthy(),
    );
    fireEvent.change(modelField(), { target: { value: "gpt-6.2-astra" } });

    // Picking the host that is already bound changes nothing, even though its
    // first detected harness is Claude Code.
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Host: atlas" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: /atlas/ }));

    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Harness: Codex" })).toBeTruthy(),
    );
    expect(modelField().value).toBe("gpt-6.2-astra");
  });

  it("adopts a detected list that arrives after the dialog opened", async () => {
    resetModelStoreForTests({ catalogs: {}, loaded: true });
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [{ harness: "codex", installed: "0.171.0" }];

    render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    expect(modelField().value).toBe("");

    act(() => applyCatalog({ ...CODEX, revision: 20 }));
    await waitFor(() => expect(modelField().value).toBe("default"));
  });

  it("never overwrites a model the person typed when the list arrives", async () => {
    resetModelStoreForTests({ catalogs: {}, loaded: true });
    mock.state.hosts = {
      host_a: { ...host("host_a", "atlas"), harnesses: ["codex"] },
    };
    mock.state.localHostId = "host_a";
    mock.harness.loaded = true;
    mock.harness.rows = [{ harness: "codex", installed: "0.171.0" }];

    render(<NewThreadDialog />);
    await waitFor(() => expect(textarea().disabled).toBe(false));
    fireEvent.change(modelField(), { target: { value: "my-own-model" } });

    act(() => applyCatalog({ ...CODEX, revision: 20 }));
    await waitFor(() => expect(modelField().value).toBe("my-own-model"));
  });
});
