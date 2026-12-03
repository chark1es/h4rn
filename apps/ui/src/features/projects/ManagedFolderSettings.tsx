import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";

import { useApp } from "@/lib/store/appStore";
import { cloneErrorText, loadProjectSettings, saveManagedRoot, useClones } from "./cloneStore";
import { shortPath, useProjects } from "./store";

/** Where repositories cloned by URL go on this machine (`~/rein` by default). */
export function ManagedFolderSettings() {
  const { t } = useTranslation(["settings", "common"]);
  const online = useApp((state) => state.connection.status === "online");
  const localHostId = useApp((state) => state.localHostId);
  const settings = useClones((state) => state.settings);
  const loading = useClones((state) => state.settingsLoading);
  const saving = useClones((state) => state.settingsSaving);
  const error = useClones((state) => state.settingsError);
  const home = useProjects((state) => state.home);
  const [draft, setDraft] = useState("");

  useEffect(() => {
    if (online && localHostId) void loadProjectSettings();
  }, [online, localHostId]);

  const isDefault = settings !== null && settings.managed_root === settings.default_managed_root;
  const saved = settings === null || isDefault ? "" : shortPath(settings.managed_root, home);
  useEffect(() => {
    setDraft(saved);
  }, [saved]);

  const dirty = settings !== null && draft.trim() !== saved;
  const disabled = !online || settings === null || loading || saving;
  const fallback = settings ? shortPath(settings.default_managed_root, home) : "~/rein";

  return (
    <div className="q-group">
      <div className="q-group-head">
        <h2>{t("clonedRepos.heading")}</h2>
      </div>
      <p className="desc">{t("clonedRepos.hint")}</p>
      <div className="q-field">
        <div className="lab">
          <label className="t" htmlFor="managed-clone-root">
            {t("clonedRepos.location")}
          </label>
          <div className="s">
            <Trans
              t={t}
              i18nKey="clonedRepos.locationHint"
              values={{ path: fallback }}
              components={{ code: <span className="q-mono" /> }}
            />
          </div>
        </div>
        <div className="ctl">
          <input
            id="managed-clone-root"
            className="q-input q-mono"
            value={draft}
            disabled={disabled}
            placeholder={fallback}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && dirty) void saveManagedRoot(draft);
            }}
          />
        </div>
      </div>
      <div className="q-savebar">
        {error ? (
          <span className="note err" role="alert">
            {cloneErrorText(error)}
          </span>
        ) : (
          <span className="note" role="status">
            {dirty ? t("common:unsavedChanges") : settings !== null ? t("clonedRepos.saved") : ""}
          </span>
        )}
        {!isDefault && settings !== null ? (
          <button
            type="button"
            className="q-btn secondary"
            disabled={disabled}
            onClick={() => void saveManagedRoot(null)}
          >
            {t("clonedRepos.reset")}
          </button>
        ) : null}
        <button
          type="button"
          className="q-btn primary"
          disabled={disabled || !dirty}
          onClick={() => void saveManagedRoot(draft)}
        >
          {saving ? t("common:saving") : t("common:save")}
        </button>
      </div>
    </div>
  );
}
