import { chordFromEvent, matchCommand } from "@/lib/keybindings";

/**
 * "Focus terminal controls" (ADR-063): xterm keeps Tab and Shift+Tab for the
 * shell, so a keyboard user needs a chord to get from the terminal back to
 * its list and new-terminal control. Each visible terminal panel registers
 * how to do that; the command picks the panel that holds focus, else the
 * first visible one.
 */
type Controls = {
  /** The panel's root, to tell which panel holds focus. */
  root: HTMLElement;
  /** Moves focus to the active terminal's row, or to "+" when there is none. */
  focus: () => void;
};

const panels = new Set<Controls>();

/** Registers a visible panel; returns the unregister function. */
export function registerTerminalControls(controls: Controls): () => void {
  panels.add(controls);
  return () => {
    panels.delete(controls);
  };
}

/** Runs the command; `false` when no terminal panel is shown. */
export function focusTerminalControls(): boolean {
  const active = typeof document === "undefined" ? null : document.activeElement;
  const all = [...panels];
  const target =
    all.find((controls) => active !== null && controls.root.contains(active)) ?? all[0];
  if (!target) return false;
  target.focus();
  return true;
}

/** Whether a key event is the "focus terminal controls" chord (any phase). */
export function isFocusControlsChord(event: KeyboardEvent): boolean {
  const chord = chordFromEvent(event);
  return chord !== null && matchCommand(chord) === "terminal.focusControls";
}
