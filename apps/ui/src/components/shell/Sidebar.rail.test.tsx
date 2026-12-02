// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { getState, store } from "@/lib/store/appStore";
import { installPopupStubs } from "@/test/popups";
import { SidebarRail, SidebarReveal } from "./Sidebar";

beforeAll(installPopupStubs);
afterEach(() => {
  cleanup();
  setSidebar(true);
});

function setSidebar(sidebarOpen: boolean) {
  const state = getState();
  store.setState({
    ...state,
    ui: { ...state.ui, layout: { ...state.ui.layout, sidebarOpen } },
  });
}

const showButtons = () => screen.queryAllByRole("button", { name: /^Show sidebar/ });

describe("collapsed sidebar rail", () => {
  it("is the way back on a page whose header has no Show sidebar button", () => {
    setSidebar(false);
    render(<SidebarRail />);
    const [show] = showButtons();
    expect(show).toBeTruthy();
    fireEvent.click(show as HTMLElement);
    expect(getState().ui.layout.sidebarOpen).toBe(true);
    expect(showButtons()).toHaveLength(0);
  });

  it("is not shown while the sidebar is open", () => {
    render(<SidebarRail />);
    expect(showButtons()).toHaveLength(0);
  });

  it("gives way to a header's own button, and comes back when that header goes", () => {
    setSidebar(false);
    const { rerender } = render(
      <>
        <SidebarRail />
        <SidebarReveal />
      </>,
    );
    expect(showButtons()).toHaveLength(1);
    expect(document.querySelector(".q-side-rail")).toBeNull();
    expect(document.querySelector(".q-hd-l")).not.toBeNull();

    rerender(<SidebarRail />);
    expect(showButtons()).toHaveLength(1);
    expect(document.querySelector(".q-side-rail")).not.toBeNull();
  });

  it("starts a new thread with the project chooser, like the sidebar's own button", () => {
    setSidebar(false);
    render(<SidebarRail />);
    fireEvent.click(screen.getByRole("button", { name: "New thread" }));
    expect(getState().ui.newThreadChooserOpen).toBe(true);
    expect(getState().ui.newThreadOpen).toBe(false);
    act(() => {
      const state = getState();
      store.setState({ ...state, ui: { ...state.ui, newThreadChooserOpen: false } });
    });
  });

  it("follows the sidebar when it is collapsed again", () => {
    render(<SidebarRail />);
    act(() => setSidebar(false));
    expect(showButtons()).toHaveLength(1);
  });
});
