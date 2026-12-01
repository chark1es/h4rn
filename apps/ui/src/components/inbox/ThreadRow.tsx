import {
  AlarmClockOffIcon,
  CircleCheckIcon,
  GitBranchIcon,
  MoreHorizontalIcon,
  PinIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { AgentGlyph } from "@/components/agent/AgentGlyph";
import { ThreadMenuItems } from "@/components/inbox/ThreadMenu";
import { snoozeWakeLabel } from "@/components/shell/snoozeWake";
import { Menu, MenuContent, MenuContextTrigger, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import type { HostSummary, ThreadSummary } from "@/gen";
import { glyphForThread } from "@/lib/agent";
import { harnessLabel } from "@/lib/entities";
import { absoluteTime, tokensPerSecond } from "@/lib/format";
import { formatAge, formatNumber } from "@/lib/i18n";
import type enSidebar from "@/lib/i18n/locales/en/sidebar.json";
import { isSettled, isSnoozed, isUnread } from "@/lib/inbox";
import type { CommandId } from "@/lib/keybindings";
import {
  settleThread,
  threadLifecycleSupported,
  unsettleThread,
  useApp,
  wakeThread,
} from "@/lib/store/appStore";
import { threadMenuModel } from "@/lib/threadMenu";
import { cn } from "@/lib/utils";

type ThreadRowProps = {
  thread: ThreadSummary;
  host: HostSummary | undefined;
  selected: boolean;
  tabStop?: boolean;
  resumeAt?: string | null;
  now: number;
  /**
   * Line two's lead: the project in the one-list sidebar, or nothing under a
   * project folder (whose header already names it). The host follows when
   * threads span more than one host.
   */
  context?: string | null;
  /** Show the host on line two (threads span more than one host). */
  showHost?: boolean;
  onOpen: () => void;
  onFocus?: () => void;
};

type StatusKey = keyof typeof enSidebar.row.status;

/** The row's status as a catalogue key and tone; the row words it. */
function statusFor(thread: ThreadSummary): { key: StatusKey; tone: string; rate?: string } {
  const critical =
    thread.agent_state === "awaiting_approval" ||
    thread.agent_state === "error" ||
    thread.agent_state === "unreachable";
  if ((thread.pending_guest_requests ?? 0) > 0 && !critical) {
    return { key: "request", tone: "you" };
  }
  switch (thread.agent_state) {
    case "awaiting_approval":
      return { key: "needsApproval", tone: "you" };
    case "error":
      return { key: "failed", tone: "danger" };
    case "unreachable":
      return { key: "unreachable", tone: "danger" };
    case "queued":
      return { key: "queued", tone: "" };
    case "scheduled":
      return { key: "scheduled", tone: "warn" };
    case "rate_limited":
      return thread.needs_attention
        ? { key: "limitedNeedsYou", tone: "warn" }
        : { key: "limited", tone: "warn" };
    case "done":
      if (isSettled(thread)) return { key: "settled", tone: "" };
      return isUnread(thread) ? { key: "unread", tone: "you" } : { key: "done", tone: "" };
    case "idle":
      return { key: isSettled(thread) ? "settled" : "idle", tone: "" };
    case "running_tool": {
      const rate = tokensPerSecond(thread.usage.tps);
      return rate === "—"
        ? { key: "running", tone: "" }
        : { key: "runningRate", tone: "", rate: formatNumber(Number(rate)) };
    }
    case "thinking":
      return { key: "thinking", tone: "" };
    case "searching":
      return { key: "searching", tone: "" };
    case "reading":
      return { key: "reading", tone: "" };
    case "editing":
      return { key: "editing", tone: "" };
  }
}

export function ThreadRow({
  thread,
  host,
  selected,
  tabStop = false,
  resumeAt = null,
  now,
  context = null,
  showHost = false,
  onOpen,
  onFocus,
}: ThreadRowProps) {
  const { t } = useTranslation("sidebar");
  const lifecycle = useApp((state) => threadLifecycleSupported(state));
  const hostOnline = host?.online ?? false;
  const glyph = glyphForThread(thread, hostOnline);
  const status = statusFor(thread);
  const limited = thread.agent_state === "scheduled" || thread.agent_state === "rate_limited";
  const snoozed = isSnoozed(thread, now);
  const statusText = snoozed
    ? snoozeWakeLabel(thread.snoozed_until, now)
    : resumeAt && limited
      ? t("row.resumes", { time: absoluteTime(resumeAt) })
      : t(`row.status.${status.key}`, { rate: status.rate });
  const model = threadMenuModel(thread, { now, lifecycle });
  const meta = [
    context,
    showHost ? (host?.name ?? thread.host) : null,
    harnessLabel(thread.harness),
  ]
    .filter(Boolean)
    .join(" · ");

  const shortcut = (command: CommandId) => (selected ? command : undefined);
  // No hover action while the daemon would refuse it (a running turn).
  const rowAction =
    model.rowAction === null
      ? null
      : model.rowAction === "wake"
        ? {
            label: t("menu.wake"),
            title: t("row.wakeTitle", { title: thread.title }),
            icon: AlarmClockOffIcon,
            command: "thread.snooze" as const,
            run: () => void wakeThread(thread.thread_id),
          }
        : model.rowAction === "unsettle"
          ? {
              label: t("menu.unsettle"),
              title: t("row.unsettleTitle", { title: thread.title }),
              icon: RotateCcwIcon,
              command: "thread.settle" as const,
              run: () => void unsettleThread(thread.thread_id),
            }
          : {
              label: t("menu.settle"),
              title: t("row.settleTitle", { title: thread.title }),
              icon: CircleCheckIcon,
              command: "thread.settle" as const,
              run: () => void settleThread(thread.thread_id),
            };
  const RowActionIcon = rowAction?.icon;

  return (
    <Menu>
      <div className={cn("q-row", selected && "sel", isSettled(thread) && "dim")}>
        <MenuContextTrigger
          role="option"
          aria-selected={selected}
          tabIndex={tabStop ? 0 : -1}
          data-thread-id={thread.thread_id}
          className="flex min-w-0 basis-full gap-2.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onOpen}
          onFocus={onFocus}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onOpen();
            }
          }}
        >
          <span className="q-row-st">
            <AgentGlyph glyph={glyph} size={14} />
          </span>
          <span className="q-row-main">
            <span className="q-row-l1">
              <span className="q-row-title" title={thread.title}>
                {thread.title}
              </span>
              {thread.pinned ? (
                <PinIcon
                  className="q-icon s12 q-row-pin"
                  strokeWidth={1.5}
                  role="img"
                  aria-label={t("row.pinned")}
                />
              ) : null}
              <span className="q-row-time q-num">{formatAge(thread.last_activity, now)}</span>
            </span>
            <span className="q-row-l2">
              <span className="q-row-meta">{meta}</span>
              {thread.branch ? (
                <span className="q-row-branch" title={thread.branch}>
                  <GitBranchIcon className="q-icon s14" strokeWidth={1.5} aria-hidden />
                  <span className="q-mono">{thread.branch}</span>
                </span>
              ) : null}
              <span className={cn("q-row-status", !snoozed && status.tone)}>{statusText}</span>
            </span>
          </span>
        </MenuContextTrigger>
        <span className="q-row-tools">
          {rowAction && RowActionIcon ? (
            <Tip label={rowAction.label} command={shortcut(rowAction.command)}>
              <button
                type="button"
                className="q-ibtn hit-area"
                aria-label={rowAction.title}
                tabIndex={tabStop ? 0 : -1}
                onClick={rowAction.run}
              >
                <RowActionIcon className="q-icon s14" strokeWidth={1.5} aria-hidden />
              </button>
            </Tip>
          ) : null}
          <MenuTrigger
            aria-label={t("row.actionsFor", { title: thread.title })}
            className="q-ibtn hit-area"
            tabIndex={tabStop ? 0 : -1}
          >
            <MoreHorizontalIcon className="q-icon s14" strokeWidth={1.5} aria-hidden />
          </MenuTrigger>
        </span>
      </div>
      <MenuContent align="end" className="min-w-56">
        <ThreadMenuItems
          thread={thread}
          shortcuts={selected}
          label={t("row.harnessOn", {
            harness: harnessLabel(thread.harness),
            host: host?.name ?? thread.host,
          })}
        />
      </MenuContent>
    </Menu>
  );
}
