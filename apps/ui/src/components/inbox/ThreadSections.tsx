import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { ThreadRow } from "@/components/inbox/ThreadRow";
import { toggleSection, useThreadSettings } from "@/features/threads/settings";
import { showMoreSettled, useSettledTailCount } from "@/features/threads/settledTail";
import type { HostSummary, ThreadSummary } from "@/gen";
import { projectName } from "@/lib/grouping";
import { formatNumber } from "@/lib/i18n";
import {
  type InboxPartition,
  SETTLED_TAIL_PAGE,
  type ShelfSection,
  settledShown as settledRows,
  shelfRows,
} from "@/lib/inbox";
import { openThread } from "@/lib/store/appStore";

/** A thread's project, for line two of a row outside a project folder. */
export function threadProject(thread: ThreadSummary, names?: Map<string, string>): string {
  const path = thread.project_path ?? thread.workspace_path;
  return names?.get(`${thread.host}\u0000${path}`) ?? projectName(path);
}

type Variant = "side" | "phone";

type RowsProps = {
  threads: ThreadSummary[];
  hosts: Record<string, HostSummary>;
  selectedId: string | null;
  now: number;
  /** Line two leads with the project (rows outside a project folder). */
  withProject: boolean;
  showHost: boolean;
  projectNames?: Map<string, string>;
  className?: string;
};

/** One run of thread rows. */
export function ThreadRows({
  threads,
  hosts,
  selectedId,
  now,
  withProject,
  showHost,
  projectNames,
  className,
}: RowsProps) {
  if (threads.length === 0) return null;
  return (
    <div className={className ? `q-rows ${className}` : "q-rows"}>
      {threads.map((thread) => (
        <ThreadRow
          key={thread.thread_id}
          thread={thread}
          host={hosts[thread.host]}
          selected={selectedId === thread.thread_id}
          tabStop={selectedId === thread.thread_id}
          resumeAt={thread.resume_at ?? thread.limit?.reset_at ?? null}
          now={now}
          context={withProject ? threadProject(thread, projectNames) : null}
          showHost={showHost}
          onOpen={() => openThread(thread.thread_id)}
        />
      ))}
    </div>
  );
}

/** A folding section's heading: its name, a muted count and a chevron. */
function ShelfHeading({
  variant,
  section,
  count,
  open,
}: {
  variant: Variant;
  section: ShelfSection;
  count: number;
  open: boolean;
}) {
  const { t } = useTranslation("sidebar");
  const base = variant === "phone" ? "q-ph-shelf" : "q-shelf";
  return (
    <button
      type="button"
      className={base}
      aria-expanded={open}
      onClick={() => toggleSection(section)}
    >
      <span>{t(`sections.${section}`)}</span>
      <span className={`${base}-ct q-num`}>{formatNumber(count)}</span>
      <span className={`${base}-fill`} />
      <ChevronDownIcon
        className={variant === "phone" ? `${base}-chev q-icon` : `${base}-chev q-icon s14`}
        strokeWidth={1.5}
        aria-hidden
      />
    </button>
  );
}

/**
 * The list in T3's order: Pinned, then Active (or the project folders),
 * then the Working, Snoozed and Settled sections, which fold away and
 * remember per device whether they are open. Working and Snoozed show only
 * while they hold a thread; Settled is always named, so a closed shelf still
 * says how much is in it. A closed section still shows the open thread.
 */
export function ThreadSections({
  variant,
  parts,
  hosts,
  selectedId,
  revealId,
  now,
  showHost,
  projectNames,
  folders,
}: {
  variant: Variant;
  parts: InboxPartition;
  hosts: Record<string, HostSummary>;
  /** The selected row, which is highlighted wherever it shows. */
  selectedId: string | null;
  /** The thread on screen (`routeThreadId`), which a closed section still shows. */
  revealId: string | null;
  now: number;
  showHost: boolean;
  projectNames?: Map<string, string>;
  /** Project folders in place of the Active rows, when grouping by project. */
  folders?: ReactNode;
}) {
  const { t } = useTranslation("sidebar");
  const settings = useThreadSettings();
  const open = settings.openSections;
  const settledCount = useSettledTailCount();
  const rows = (threads: ThreadSummary[], className?: string) => (
    <ThreadRows
      threads={threads}
      hosts={hosts}
      selectedId={selectedId}
      now={now}
      withProject
      showHost={showHost}
      {...(projectNames ? { projectNames } : {})}
      {...(className ? { className } : {})}
    />
  );
  const settledShown = settledRows(parts.settled, open.settled, settledCount, revealId);
  const hiddenSettled = open.settled ? Math.max(0, parts.settled.length - settledShown.length) : 0;

  return (
    <div className={variant === "phone" ? "q-inbox q-ph-pg" : "q-inbox"}>
      {rows(parts.pinned, "q-inbox-pinned")}
      {folders ?? rows(parts.active, "q-inbox-active")}
      <div className="q-shelves">
        {parts.working.length > 0 ? (
          <section aria-label={t("sections.working")}>
            <ShelfHeading
              variant={variant}
              section="working"
              count={parts.working.length}
              open={open.working}
            />
            {rows(shelfRows(parts.working, open.working, revealId))}
          </section>
        ) : null}
        {parts.snoozed.length > 0 ? (
          <section aria-label={t("sections.snoozed")}>
            <ShelfHeading
              variant={variant}
              section="snoozed"
              count={parts.snoozed.length}
              open={open.snoozed}
            />
            {rows(shelfRows(parts.snoozed, open.snoozed, revealId))}
          </section>
        ) : null}
        <section aria-label={t("sections.settled")}>
          <ShelfHeading
            variant={variant}
            section="settled"
            count={parts.settled.length}
            open={open.settled}
          />
          {rows(settledShown)}
          {hiddenSettled > 0 ? (
            <button
              type="button"
              className={variant === "phone" ? "q-ph-shelf-more" : "q-shelf-more"}
              onClick={showMoreSettled}
            >
              {t("sections.showMore", { count: Math.min(hiddenSettled, SETTLED_TAIL_PAGE) })}
            </button>
          ) : null}
        </section>
      </div>
    </div>
  );
}
