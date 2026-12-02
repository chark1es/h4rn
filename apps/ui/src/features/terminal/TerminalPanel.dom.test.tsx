// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { TerminalShell } from "@/gen";
import { installPopupStubs } from "@/test/popups";

type ViewProps = {
  shell?: { path: string; args: string[] } | null;
  onShell?: (shell: string) => void;
  onTitle?: (title: string) => void;
};

const fakes = vi.hoisted(() => ({
  views: [] as ViewProps[],
  /** What the fake daemon says it spawned for a tab with no chosen shell. */
  spawned: "C:\\WINDOWS\\system32\\cmd.exe",
  shells: null as TerminalShell[] | null,
  requests: [] as Array<{ type: string }>,
}));

vi.mock("./TerminalView", () => ({
  TerminalView: (props: ViewProps) => {
    fakes.views.push(props);
    // Like the real view: the session opens once per mount, whatever the
    // callbacks' identities do afterwards.
    // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per mount like a session open
    useEffect(() => {
      props.onShell?.(props.shell?.path ?? fakes.spawned);
      props.onTitle?.("Administrator: C:\\WINDOWS\\system32\\cmd.exe");
    }, []);
    return null;
  },
}));

vi.mock("@/lib/store/appStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/store/appStore")>();
  const client = {
    request: async (body: { type: string }) => {
      fakes.requests.push(body);
      if (body.type === "terminal_shells") {
        if (!fakes.shells) throw new Error("unknown request");
        return { type: "terminal_shells", shells: fakes.shells };
      }
      return { type: "ack" };
    },
  };
  return { ...actual, getClient: () => client };
});

import { TerminalPanel } from "./TerminalPanel";

const shell = (name: string, path: string, args: string[] = [], isDefault = false) => ({
  id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  name,
  path,
  args,
  default: isDefault,
});

const WINDOWS_SHELLS: TerminalShell[] = [
  shell("cmd", "C:\\WINDOWS\\system32\\cmd.exe", [], true),
  shell("PowerShell 7", "C:\\Program Files\\PowerShell\\7\\pwsh.exe"),
  shell("Ubuntu (WSL)", "C:\\WINDOWS\\System32\\wsl.exe", ["-d", "Ubuntu"]),
];

function renderPanel() {
  return render(
    <TerminalPanel
      threadId="thread_1"
      host="host_1"
      cwd={"C:\\Users\\ada\\code"}
      onClose={() => {}}
    />,
  );
}

beforeAll(installPopupStubs);

beforeEach(() => {
  fakes.views.length = 0;
  fakes.requests.length = 0;
  fakes.shells = WINDOWS_SHELLS;
});

afterEach(cleanup);

describe("TerminalPanel", () => {
  it("labels a tab with the shell's short name, not its path or title", async () => {
    renderPanel();
    const tab = await screen.findByRole("tab", { name: /cmd/ });
    expect(tab.textContent).not.toContain("\\");
    // The program's own title is only a tooltip.
    expect(tab.getAttribute("title")).toContain("Administrator");
    expect(screen.getByText("~\\code", { exact: false })).toBeTruthy();
  });

  it("lists terminals in a vertical column beside the output", async () => {
    renderPanel();
    await screen.findByRole("tab", { name: /cmd/ });
    fireEvent.click(screen.getByRole("button", { name: "New terminal" }));

    const list = screen.getByRole("tablist", { name: "Terminals" });
    expect(list.getAttribute("aria-orientation")).toBe("vertical");
    // The new-terminal control heads the column; the header keeps only
    // find, the cwd and size, the health dot and close-panel.
    const column = list.closest(".q-term-side");
    expect(column).toBeTruthy();
    expect(column?.contains(screen.getByRole("button", { name: "New terminal" }))).toBe(true);
    expect(column?.contains(screen.getByRole("button", { name: "Choose a shell" }))).toBe(true);
    const head = document.querySelector(".q-term-head");
    expect(head?.querySelector('[role="tab"]')).toBeNull();
    expect(head?.contains(screen.getByRole("button", { name: "Close terminal panel" }))).toBe(true);

    // Each row closes its own terminal.
    expect(screen.getAllByRole("button", { name: /^Close cmd/ })).toHaveLength(2);

    // Arrow keys move along the column.
    const tabs = screen.getAllByRole("tab");
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    tabs[1]?.focus();
    fireEvent.keyDown(tabs[1] as HTMLElement, { key: "ArrowUp" });
    await waitFor(() => expect(tabs[0]?.getAttribute("aria-selected")).toBe("true"));
  });

  it("opens the default from + and a chosen shell from the menu", async () => {
    renderPanel();
    await waitFor(() =>
      expect(fakes.requests).toContainEqual({ type: "terminal_shells", host: "host_1" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "New terminal" }));
    expect(fakes.views.at(-1)?.shell ?? null).toBeNull();
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Choose a shell" }));
    });
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "cmdDefault",
      "PowerShell 7",
      "Ubuntu (WSL)",
    ]);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Ubuntu (WSL)" }));
    });
    expect(fakes.views.at(-1)?.shell).toEqual({
      path: "C:\\WINDOWS\\System32\\wsl.exe",
      args: ["-d", "Ubuntu"],
    });
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[2]?.textContent).toContain("Ubuntu (WSL)");
  });

  it("offers only the default when the daemon cannot list shells", async () => {
    fakes.shells = null;
    fakes.spawned = "/usr/local/bin/fish";
    renderPanel();
    expect(await screen.findByRole("tab", { name: /fish/ })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Choose a shell" }));
    });
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["Default shellDefault"]);
    fireEvent.click(items[0] as HTMLElement);
    expect(fakes.views.at(-1)?.shell ?? null).toBeNull();
    fakes.spawned = "C:\\WINDOWS\\system32\\cmd.exe";
  });
});
