// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { setGroupByProject } from "@/features/threads/settings";
import type { ThreadSummary } from "@/gen";
import { i18n, setLocalePreference } from "@/lib/i18n";
import { getState, store } from "@/lib/store/appStore";
import { installPopupStubs } from "@/test/popups";
import { PhoneInbox } from "./PhoneInbox";

function chat(threadId: string): ThreadSummary {
  const fields: Partial<ThreadSummary> = {
    thread_id: threadId,
    parent_thread_id: null,
    host: "host_local",
    harness: "claude_code",
    title: "Plan a trip",
    model: "default",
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
    needs_attention: false,
    unread: false,
    workspace_path: "/home/me/rein/chats/plan-a-trip",
    chat: true,
  };
  return fields as ThreadSummary;
}

const initial = getState();

beforeAll(installPopupStubs);
afterEach(async () => {
  cleanup();
  store.setState(initial);
  setGroupByProject(false);
  await setLocalePreference("en");
  window.localStorage.clear();
});

describe("chats group in the phone inbox", () => {
  it("follows a language switch", async () => {
    setGroupByProject(true);
    store.setState({
      ...getState(),
      threads: { c1: chat("c1") },
      ui: { ...getState().ui, route: { kind: "inbox" } },
    });
    render(<PhoneInbox />);
    const english = i18n.getFixedT("en", "sidebar")("chats.title");
    expect(screen.getAllByText(english).length).toBeGreaterThan(0);

    await act(async () => {
      await setLocalePreference("ja");
    });
    const japanese = i18n.getFixedT("ja", "sidebar")("chats.title");
    expect(japanese).not.toBe(english);
    expect(screen.getAllByText(japanese).length).toBeGreaterThan(0);
    expect(screen.queryByText(english)).toBeNull();
  });
});
