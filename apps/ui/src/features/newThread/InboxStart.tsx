import { useEffect, useMemo } from "react";
import { Trans, useTranslation } from "react-i18next";

import { useProjects } from "@/features/projects/store";
import type { HostId, Project } from "@/gen";
import { hostEnabled } from "@/lib/host-switch";
import { type NewThreadTarget, navigate, openNewThread, useApp } from "@/lib/store/appStore";
import { defaultThreadHostId } from "@/lib/thread-hosts";
import { type HomeTarget, readHomeTarget } from "./prefs";

/** A path with one separator style and no trailing separators, for comparison. */
function folderKey(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * Where the start screen's draft opens: the project this device last drafted
 * in, while it is still a registered project on the host, else a chat with
 * no project. `null` while the project list it needs is still loading.
 */
export function homeDraftTarget(
  saved: HomeTarget | null,
  host: HostId,
  projects: readonly Project[],
  projectsLoaded: boolean,
): NewThreadTarget | null {
  if (saved && "workspace" in saved) {
    if (!projectsLoaded) return null;
    const project = projects.find(
      (candidate) =>
        candidate.host === host && folderKey(candidate.path) === folderKey(saved.workspace),
    );
    if (project) return { host, workspace: project.path };
  }
  return { host, chat: true };
}

/**
 * The empty main view is T3 Code's home draft: with a host to start on, it
 * opens the new-thread draft straight away (on the last project drafted in,
 * or a chat), so the view reads "What should we work on?" over a composer.
 * Until a host is online it shows that question with the way to pair one.
 */
export function InboxStart() {
  const { t } = useTranslation(["shell", "dialogs"]);
  const hosts = useApp((state) => state.hosts);
  const localHostId = useApp((state) => state.localHostId);
  const drafting = useApp((state) => state.ui.newThreadOpen);
  const choosing = useApp((state) => state.ui.newThreadChooserOpen);
  const projects = useProjects((state) => state.projects);
  const projectsLoaded = useProjects((state) => state.loaded);

  // New threads start on this daemon's own host for now, as the chooser and
  // the draft enforce; a host switched off in Connect offers nothing.
  const startHosts = useMemo(
    () =>
      Object.values(hosts)
        .filter((host) => host.online && hostEnabled(host))
        .filter((host) => localHostId === null || host.host_id === localHostId),
    [hosts, localHostId],
  );
  const startHost = defaultThreadHostId(startHosts, localHostId);

  useEffect(() => {
    // The chooser, once open, decides where the draft goes.
    if (!startHost || drafting || choosing) return;
    const target = homeDraftTarget(readHomeTarget(), startHost, projects, projectsLoaded);
    if (target) openNewThread(target);
  }, [startHost, drafting, choosing, projects, projectsLoaded]);

  return (
    <main className="q-main">
      <div className="q-center-empty">
        {startHost ? null : (
          <section
            className="flex flex-col items-center gap-3 pb-[12vh] text-center"
            aria-labelledby="inbox-start-title"
          >
            <h2
              id="inbox-start-title"
              className="m-0 text-2xl font-normal tracking-[-0.02em] text-fg sm:text-3xl"
            >
              {t("dialogs:newThread.hero.chat")}
            </h2>
            <p className="q-hero-hint">
              <Trans
                t={t}
                i18nKey="start.noHostYet"
                values={{ command: "rein host" }}
                components={{
                  pair: (
                    <button
                      type="button"
                      className="q-link"
                      onClick={() =>
                        navigate({
                          kind: "placeholder",
                          surface: "settings",
                          path: "/settings/devices",
                        })
                      }
                    />
                  ),
                  code: <span className="q-mono" />,
                }}
              />
            </p>
          </section>
        )}
      </div>
    </main>
  );
}
