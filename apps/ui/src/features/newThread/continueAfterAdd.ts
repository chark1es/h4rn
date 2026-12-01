import type { Project } from "@/gen";

/**
 * "Add project…" in the new-thread chooser opens the ordinary Add project
 * dialog and, once a project is added, continues into a new thread there.
 *
 * The Add project dialog knows nothing about new threads: this only watches
 * the projects list. The store puts the project it just added (or opened
 * again) last, so the continuation takes the last project once the list
 * changes from what it was when the dialog opened. Closing the dialog
 * without adding one cancels, after a short grace for an add that settles
 * as the dialog closes.
 */
export type PendingAdd = {
  /** The projects list when "Add project…" was chosen. */
  before: readonly Project[];
  /** When the Add project dialog closed, if it has (ms since epoch). */
  closedAt: number | null;
};

/** How long after the dialog closes an added project still continues. */
export const CLOSE_GRACE_MS = 2_000;

/** The project to continue into, if the list now holds a newly added one. */
export function addedProject(pending: PendingAdd, projects: readonly Project[]): Project | null {
  if (projects === pending.before) return null;
  const last = projects.at(-1);
  if (!last) return null;
  const was = pending.before.findIndex((project) => project.id === last.id);
  // New, or moved to the end because it was added again (an existing folder
  // opened as a project): either way it is the one just added.
  if (was === -1 || was !== pending.before.length - 1) return last;
  // The same project is still last: a refresh of the list, not an add.
  return null;
}

/** Whether a pending continuation has run out after the dialog closed. */
export function expired(pending: PendingAdd, now: number): boolean {
  return pending.closedAt !== null && now - pending.closedAt > CLOSE_GRACE_MS;
}
