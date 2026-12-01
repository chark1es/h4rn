import { ProjectChooser } from "@/features/newThread/ProjectChooser";

/**
 * New thread's first step: the "New thread in…" project chooser. The draft
 * itself is a main view (`NewThreadView`), like T3 Code's draft chat.
 */
export function NewThreadDialog() {
  return <ProjectChooser />;
}
