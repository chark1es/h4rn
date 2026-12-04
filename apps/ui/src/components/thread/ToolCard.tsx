import { CheckIcon, ChevronRightIcon, CircleAlertIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { AgentGlyph } from "@/components/agent/AgentGlyph";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ToolCall } from "@/gen";
import { glyphForToolStatus } from "@/lib/agent";
import { toolStatsLabel } from "@/lib/format";
import { formatDuration } from "@/lib/i18n";
import { cn } from "@/lib/utils";

function stringify(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** A tool's name as a short word: "read_file" → "read file", cut at 9 letters. */
function verbOf(name: string): string {
  const word = name.replace(/[_-]+/g, " ");
  return word.length > 9 ? `${word.slice(0, 8)}…` : word;
}

function isFailed(toolCall: ToolCall): boolean {
  return toolCall.status === "failed" || toolCall.status === "denied";
}

function elapsedOf(toolCall: ToolCall): number | null {
  return toolCall.completed_at
    ? Date.parse(toolCall.completed_at) - Date.parse(toolCall.started_at)
    : null;
}

function StatusMark({ toolCall }: { toolCall: ToolCall }) {
  const { t } = useTranslation("thread");
  if (toolCall.status === "completed") {
    // A finished call is a quiet tick. The circled check is the thread's
    // "done" glyph and must not be read as one.
    return (
      <CheckIcon
        className="q-icon s14 q-tool-ok"
        strokeWidth={1.5}
        aria-label={t("glyph.completed")}
      />
    );
  }
  return <AgentGlyph glyph={glyphForToolStatus(toolCall.status)} size={14} />;
}

/** The right-hand meta: diff or result stats, a slow call's time, or a status word. */
function ToolMeta({ toolCall }: { toolCall: ToolCall }) {
  const { t } = useTranslation("thread");
  const elapsed = elapsedOf(toolCall);
  const failed = isFailed(toolCall);
  const stats = toolStatsLabel(toolCall.stats);
  const slow = elapsed !== null && elapsed >= 1000;
  return (
    <span className={cn("m q-num", failed && "q-danger")}>
      {stats?.kind === "diff" ? (
        <span className="pm">
          <span className="add">+{stats.added}</span> <span className="del">−{stats.removed}</span>
        </span>
      ) : stats ? (
        stats.text
      ) : null}
      {stats && slow ? " · " : null}
      {slow
        ? formatDuration(elapsed)
        : !stats && elapsed !== null && !failed
          ? ""
          : !stats
            ? t(`tool.status.${toolCall.status}`)
            : null}
    </span>
  );
}

/** One call as a single line. Clicking it opens the call's input and output. */
export function ToolCard({
  toolCall,
  onOpen,
}: {
  toolCall: ToolCall;
  /** Opens the details. A card without a handler keeps its own dialog. */
  onOpen?: (toolCall: ToolCall) => void;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const failed = isFailed(toolCall);
  return (
    <>
      <button
        type="button"
        className="q-tool"
        aria-haspopup="dialog"
        onClick={() => (onOpen ? onOpen(toolCall) : setOwnOpen(true))}
      >
        <span className={cn("st", failed && "q-danger")}>
          <StatusMark toolCall={toolCall} />
        </span>
        <span className="verb">{verbOf(toolCall.name)}</span>
        <span className="tgt">{toolCall.summary}</span>
        <ToolMeta toolCall={toolCall} />
        <ChevronRightIcon className="q-icon s14 chev" strokeWidth={1.5} aria-hidden />
      </button>
      {onOpen ? null : (
        <ToolDetailsDialog toolCall={ownOpen ? toolCall : null} onClose={() => setOwnOpen(false)} />
      )}
    </>
  );
}

/** A call's full input and output, in a modal so the thread keeps its place. */
export function ToolDetailsDialog({
  toolCall,
  onClose,
}: {
  toolCall: ToolCall | null;
  onClose: () => void;
}) {
  const { t } = useTranslation("thread");
  const inputId = useId();
  const outputId = useId();
  // The dialog keeps showing the last call while it animates closed.
  const last = useRef<ToolCall | null>(toolCall);
  if (toolCall) last.current = toolCall;
  const call = toolCall ?? last.current;
  const input = call ? stringify(call.input) : "";
  const output = call?.output ?? "";
  const elapsed = call ? elapsedOf(call) : null;
  const failed = call ? isFailed(call) : false;
  const stats = call ? toolStatsLabel(call.stats) : null;
  const facts = call
    ? [
        t(`tool.status.${call.status}`),
        stats ? (stats.kind === "diff" ? `+${stats.added} −${stats.removed}` : stats.text) : null,
        // Under a second reads "0 sec"; the row hides it for the same reason.
        elapsed !== null && elapsed >= 1000
          ? t("tool.took", { time: formatDuration(elapsed) })
          : null,
      ].filter(Boolean)
    : [];

  return (
    <Dialog
      open={toolCall !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent size="xl">
        {call ? (
          <>
            <DialogHeader>
              <DialogTitle className="q-tool-dlg-title">
                <span className={cn("st", failed && "q-danger")}>
                  <StatusMark toolCall={call} />
                </span>
                <span>{call.name}</span>
              </DialogTitle>
              <DialogDescription className={cn("q-num", failed && "q-danger")}>
                {facts.join(" · ")}
              </DialogDescription>
            </DialogHeader>
            <DialogBody>
              {call.summary ? <p className="q-tool-dlg-summary">{call.summary}</p> : null}
              {input ? (
                <section className="q-tool-dlg-sec" aria-labelledby={inputId}>
                  <h3 id={inputId}>{t("tool.input")}</h3>
                  <pre className="q-tool-dlg-pre">{input}</pre>
                </section>
              ) : null}
              <section className="q-tool-dlg-sec" aria-labelledby={outputId}>
                <h3 id={outputId}>{t("tool.output")}</h3>
                {output ? (
                  <pre className="q-tool-dlg-pre">{output}</pre>
                ) : (
                  <p className="q-faint">{t("tool.noOutput")}</p>
                )}
              </section>
            </DialogBody>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** "Read 5 · Bash 4 · Edit 3 · +2": what a folded run of calls did, most used first. */
function breakdown(calls: ToolCall[]): string {
  const counts = new Map<string, number>();
  for (const call of calls) {
    const verb = verbOf(call.name);
    counts.set(verb, (counts.get(verb) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const shown = sorted.slice(0, 3).map(([verb, count]) => (count > 1 ? `${verb} ${count}` : verb));
  const rest = sorted.length - shown.length;
  return rest > 0 ? `${shown.join(" · ")} · +${rest}` : shown.join(" · ");
}

/**
 * A run of tool calls between two things the agent said.
 *
 * One call is a single line. Several fold under one summary line that says
 * how many ran, which kinds, and which one is running now, so a long turn
 * reads as its messages rather than as a wall of calls. Opening the fold
 * lists the calls; clicking one shows its input and output in a modal.
 */
export function ToolGroup({ calls }: { calls: ToolCall[] }) {
  const { t } = useTranslation("thread");
  const [expanded, setExpanded] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const listId = useId();
  // Look the call up again on every render so the modal follows a running
  // call as its output arrives.
  const selected = calls.find((call) => call.tool_call_id === selectedId) ?? null;
  const open = (call: ToolCall) => setSelectedId(call.tool_call_id);
  const dialog = <ToolDetailsDialog toolCall={selected} onClose={() => setSelectedId(null)} />;

  const only = calls.length === 1 ? calls[0] : undefined;
  if (only) {
    return (
      <div className="q-tools">
        <ToolCard toolCall={only} onOpen={open} />
        {dialog}
      </div>
    );
  }

  const running = [...calls].reverse().find((call) => call.status === "running");
  const failed = calls.filter(isFailed).length;
  return (
    <div className="q-tools">
      <button
        type="button"
        className="q-tool q-tool-group"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className={cn("st", failed > 0 && !running && "q-danger")}>
          {running ? (
            <StatusMark toolCall={running} />
          ) : failed > 0 ? (
            <CircleAlertIcon className="q-icon s14" strokeWidth={1.5} aria-hidden />
          ) : (
            <CheckIcon className="q-icon s14 q-tool-ok" strokeWidth={1.5} aria-hidden />
          )}
        </span>
        <span className="cnt">{t("tool.calls", { count: calls.length })}</span>
        <span className="tgt kinds">{breakdown(calls)}</span>
        <span className={cn("m", failed > 0 && "q-danger")}>
          {running
            ? t("tool.runningNow", { tool: verbOf(running.name) })
            : failed > 0
              ? t("tool.failedCount", { count: failed })
              : null}
        </span>
        <ChevronRightIcon className="q-icon s14 chev" strokeWidth={1.5} aria-hidden />
      </button>
      {expanded ? (
        <div className="q-tool-list" id={listId}>
          {calls.map((call) => (
            <ToolCard key={call.tool_call_id} toolCall={call} onOpen={open} />
          ))}
        </div>
      ) : null}
      {dialog}
    </div>
  );
}
