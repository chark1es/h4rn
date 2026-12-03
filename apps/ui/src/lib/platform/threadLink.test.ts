// @vitest-environment jsdom

import { describe, expect, it } from "vitest";

import { parseThreadUrl } from "./mobile";

describe("notification deep links", () => {
  it("opens the thread a tapped alert names", () => {
    expect(parseThreadUrl("rein://thread/th_0192f0")).toBe("th_0192f0");
    expect(parseThreadUrl("rein://thread/th_0192f0/")).toBe("th_0192f0");
    expect(parseThreadUrl("rein://thread/th%2Fone")).toBe("th/one");
  });

  it("leaves pairing and unrelated links alone", () => {
    expect(parseThreadUrl("rein://connect?daemon=ws%3A%2F%2Fx&token=t")).toBeNull();
    expect(parseThreadUrl("rein://thread")).toBeNull();
    expect(parseThreadUrl("https://example.test/thread/th_one")).toBeNull();
    expect(parseThreadUrl("not a url")).toBeNull();
  });
});
