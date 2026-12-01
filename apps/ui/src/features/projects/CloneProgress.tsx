import { GitBranchIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { ProjectClone } from "@/gen";
import { cn } from "@/lib/utils";
import { cloneErrorText, cloneName, cloneProgressText } from "./cloneStore";
import { shortPath } from "./store";

/**
 * One clone's progress: what is being cloned and where, a bar for the whole
 * clone, and the stage with amounts. A failure says why in place.
 */
export function CloneProgress({ clone, home }: { clone: ProjectClone; home: string | null }) {
  const { t } = useTranslation("dialogs");
  const running = clone.state === "running";
  const percent = clone.percent;
  const label = t("addProject.clone.barLabel", { name: cloneName(clone) });
  return (
    <div className="q-clone" aria-busy={running}>
      <div className="q-clone-head">
        <GitBranchIcon className="q-icon s14" strokeWidth={1.5} aria-hidden />
        <span className="q-clone-nm">{cloneName(clone)}</span>
        <span className="q-clone-path q-mono q-faint" title={clone.path}>
          {shortPath(clone.path, home)}
        </span>
      </div>
      <div
        className={cn("q-clone-bar", running && percent === null && "indeterminate")}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-valuetext={running ? cloneProgressText(clone) : undefined}
      >
        <span
          className={cn("q-clone-fill", clone.state === "failed" && "failed")}
          style={
            percent === null && running
              ? undefined
              : { transform: `scaleX(${Math.max(percent ?? 0, running ? 2 : 0) / 100})` }
          }
        />
      </div>
      {clone.state === "failed" ? (
        <div className="q-banner err" role="alert">
          {clone.error ? cloneErrorText(clone.error) : t("addProject.clone.failedBody")}
        </div>
      ) : (
        <div className="q-clone-meta" aria-live="polite">
          <span className="q-clone-status">{cloneProgressText(clone)}</span>
          {percent !== null ? (
            <span className="q-mono">{t("addProject.clone.percent", { percent })}</span>
          ) : null}
        </div>
      )}
    </div>
  );
}
