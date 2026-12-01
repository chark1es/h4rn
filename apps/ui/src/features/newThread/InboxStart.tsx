import {
  FolderGit2Icon,
  FolderIcon,
  FolderPlusIcon,
  MessageSquareDashedIcon,
  SquarePenIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { Trans, useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { shortPath, useProjects } from "@/features/projects/store";
import { hostEnabled } from "@/lib/host-switch";
import { bindingFor, chordText, useKeybindingsVersion } from "@/lib/keybindings";
import { navigate, openAddProject, openNewThread, useApp } from "@/lib/store/appStore";
import { defaultThreadHostId } from "@/lib/thread-hosts";
import { chooserProjects } from "./chooser";
import { beginAddThenThread } from "./continueAfterAdd";

/** How many recent projects the start screen lists before "New thread…". */
const RECENT = 4;

/**
 * The inbox's empty detail pane: a way into the one new-thread flow, not a
 * second composer. Like T3 Code's empty state it routes into the draft: the
 * most recent projects start a draft there in one click, "No project" starts
 * a chat, "Add project…" continues into a draft once the project is added,
 * and "New thread…" opens the full project chooser.
 */
export function InboxStart() {
  const { t } = useTranslation(["shell", "dialogs"]);
  useKeybindingsVersion();
  const hosts = useApp((state) => state.hosts);
  const localHostId = useApp((state) => state.localHostId);
  const threads = useApp((state) => state.threads);
  const projects = useProjects((state) => state.projects);
  const home = useProjects((state) => state.home);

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
  const recent = useMemo(
    () =>
      chooserProjects({
        projects,
        threads: Object.values(threads),
        hosts: new Set(startHosts.map((host) => host.host_id)),
        current: null,
      }).slice(0, RECENT),
    [projects, threads, startHosts],
  );
  const manyHosts = new Set(recent.map((entry) => entry.host)).size > 1;
  const ready = startHost !== null;

  return (
    <main className="q-main">
      <div className="q-center-empty">
        <section className="q-start" aria-labelledby="inbox-start-title">
          <h2 id="inbox-start-title" className="q-start-title">
            {t("start.title")}
          </h2>
          <p className="q-start-lead">{t("start.lead")}</p>

          <ul className="q-start-list" aria-label={t("start.choices")}>
            {recent.map((project) => (
              <StartRow
                key={project.key}
                icon={project.git ? <FolderGit2Icon aria-hidden /> : <FolderIcon aria-hidden />}
                label={project.name}
                detail={
                  manyHosts
                    ? t("dialogs:newThread.chooser.onHost", {
                        path: shortPath(project.path, home),
                        host: hosts[project.host]?.name ?? project.host,
                      })
                    : shortPath(project.path, home)
                }
                mono
                onClick={() => openNewThread({ host: project.host, workspace: project.path })}
              />
            ))}
            <StartRow
              icon={<MessageSquareDashedIcon aria-hidden />}
              label={t("dialogs:newThread.chooser.noProject")}
              detail={t("dialogs:newThread.chooser.noProjectHint")}
              disabled={!ready}
              onClick={() => {
                if (startHost) openNewThread({ host: startHost, chat: true });
              }}
            />
            <StartRow
              icon={<FolderPlusIcon aria-hidden />}
              label={t("dialogs:newThread.chooser.addProject")}
              detail={t("dialogs:newThread.chooser.addProjectHint")}
              onClick={() => {
                beginAddThenThread(projects);
                openAddProject();
              }}
            />
          </ul>

          <div className="q-start-foot">
            <Button variant="outline" size="sm" disabled={!ready} onClick={() => openNewThread()}>
              <SquarePenIcon aria-hidden />
              {t("start.allProjects")}
              <Kbd className="phone:hidden">{chordText(bindingFor("thread.new"))}</Kbd>
            </Button>
          </div>

          {ready ? null : (
            <p className="q-start-hint">
              <Trans
                t={t}
                i18nKey="start.noHostYet"
                values={{ command: "h4rn host" }}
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
          )}
        </section>
      </div>
    </main>
  );
}

function StartRow({
  icon,
  label,
  detail,
  mono = false,
  disabled = false,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  detail: string;
  mono?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <li className="q-start-item">
      <button type="button" className="q-start-row" disabled={disabled} onClick={onClick}>
        <span className="q-start-icon">{icon}</span>
        <span className="q-start-label">{label}</span>
        <span className={mono ? "q-start-detail q-mono" : "q-start-detail"}>{detail}</span>
      </button>
    </li>
  );
}
