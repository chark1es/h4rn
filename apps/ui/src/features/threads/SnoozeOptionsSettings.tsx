import { PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { ChipSelect } from "@/components/common/ChipSelect";
import { snoozeWhen, useSnoozeLabel } from "@/components/inbox/snoozeText";
import { Button } from "@/components/ui/button";
import {
  currentSnoozePresets,
  loadLifecycleSettings,
  saveLifecycleSettings,
  snoozePresetsStored,
  useLifecycleSettings,
} from "@/features/threads/lifecycleSettings";
import type { SnoozePresetDay } from "@/gen";
import { useNow } from "@/hooks/use-now";
import { formatDateTime } from "@/lib/i18n";
import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_SNOOZE_PRESET_MINUTES,
  MAX_SNOOZE_PRESETS,
  previewSnoozeOptions,
  resolveSnoozePresets,
  type SnoozePresetSetting,
  sameSnoozeOptions,
  sortSnoozeOptions,
} from "@/lib/snooze";
import { threadLifecycleSupported, useApp } from "@/lib/store/appStore";

const UNIT_MINUTES = { minutes: 1, hours: 60, days: 24 * 60 } as const;
type Unit = keyof typeof UNIT_MINUTES;
type When = "after" | SnoozePresetDay;
const WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;
const WHEN_VALUES: readonly When[] = ["after", "today", "tomorrow", ...WEEKDAYS];
// 2024-01-01 was a Monday; the weekday names come from Intl in the active language.
const WEEKDAY_DATES: Record<(typeof WEEKDAYS)[number], Date> = {
  monday: new Date(2024, 0, 1, 12),
  tuesday: new Date(2024, 0, 2, 12),
  wednesday: new Date(2024, 0, 3, 12),
  thursday: new Date(2024, 0, 4, 12),
  friday: new Date(2024, 0, 5, 12),
  saturday: new Date(2024, 0, 6, 12),
  sunday: new Date(2024, 0, 7, 12),
};

// Offered in order when adding, skipping any already in the list (T3's ADD_CANDIDATES).
const ADD_CANDIDATES: readonly SnoozePresetSetting[] = [
  ...DEFAULT_SNOOZE_PRESETS,
  { kind: "after", minutes: 30 },
  { kind: "at", day: "saturday", time: "09:00" },
  { kind: "after", minutes: 24 * 60 },
];

function splitMinutes(minutes: number): { amount: number; unit: Unit } {
  if (minutes % UNIT_MINUTES.days === 0)
    return { amount: minutes / UNIT_MINUTES.days, unit: "days" };
  if (minutes % UNIT_MINUTES.hours === 0) {
    return { amount: minutes / UNIT_MINUTES.hours, unit: "hours" };
  }
  return { amount: minutes, unit: "minutes" };
}

function key(preset: SnoozePresetSetting): string {
  return preset.kind === "after" ? `after:${preset.minutes}` : `at:${preset.day}:${preset.time}`;
}

function nextCandidate(presets: readonly SnoozePresetSetting[]): SnoozePresetSetting {
  const used = new Set(presets.map(key));
  return (
    ADD_CANDIDATES.find((candidate) => !used.has(key(candidate))) ?? { kind: "after", minutes: 60 }
  );
}

/**
 * Settings → Threads → Snooze options (T3's `SnoozePresetsRow`): the choices
 * every snooze menu lists, stored by the daemon so every device shares them.
 * Each change saves at once; rows sort by wake time, like the menu, only once
 * focus leaves the list, so a row never moves under the pointer.
 */
export function SnoozeOptionsSettings() {
  const { t } = useTranslation(["settings", "common"]);
  const lifecycle = useApp((state) => threadLifecycleSupported(state));
  const connection = useApp((state) => state.connection.status);
  const { settings, loading, saving } = useLifecycleSettings();

  useEffect(() => {
    if (lifecycle && connection === "online" && !settings && !loading) {
      void loadLifecycleSettings();
    }
  }, [lifecycle, connection, settings, loading]);

  // The auto-settle section shows the load error and its retry; this one waits quietly.
  if (lifecycle && !settings) return null;
  if (!lifecycle || !snoozePresetsStored(settings)) {
    return (
      <div className="q-group" id="snooze-options">
        <h2>{t("threads.snooze.title")}</h2>
        <p className="q-field-note">{t("threads.snooze.updateDaemon")}</p>
      </div>
    );
  }
  const presets = settings?.snooze_presets ?? [];
  const save = (next: readonly SnoozePresetSetting[]) =>
    void saveLifecycleSettings({ snooze_presets: [...next] }, "snooze");

  return (
    <div className="q-group" id="snooze-options">
      <h2>{t("threads.snooze.title")}</h2>
      <div className="q-field">
        <div className="lab">
          <div className="t">{t("threads.snooze.options")}</div>
          <div className="s">{t("threads.snooze.optionsHint")}</div>
        </div>
        <div className="ctl">
          {sameSnoozeOptions(presets, DEFAULT_SNOOZE_PRESETS) ? null : (
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => save(sortSnoozeOptions(DEFAULT_SNOOZE_PRESETS, new Date()))}
            >
              {t("threads.snooze.reset")}
            </Button>
          )}
        </div>
      </div>
      <SnoozeOptionList presets={presets} disabled={saving} onSave={save} />
    </div>
  );
}

function SnoozeOptionList({
  presets,
  disabled,
  onSave,
}: {
  presets: readonly SnoozePresetSetting[];
  disabled: boolean;
  onSave: (next: readonly SnoozePresetSetting[]) => void;
}) {
  const { t } = useTranslation("settings");
  const now = new Date(useNow(60_000));
  const label = useSnoozeLabel();
  const previews = previewSnoozeOptions(presets, now);
  const menu = resolveSnoozePresets(now, presets);
  const replaceAt = (index: number, next: SnoozePresetSetting) =>
    onSave(presets.map((preset, at) => (at === index ? next : preset)));
  const full = presets.length >= MAX_SNOOZE_PRESETS;

  return (
    <fieldset
      className="q-snooze-opts"
      aria-label={t("threads.snooze.options")}
      onBlur={(event) => {
        const list = event.currentTarget;
        const next = event.relatedTarget;
        if (next instanceof Node && list.contains(next)) return;
        // A select's popup portals out of the list; focus moving into it is not leaving.
        if (next instanceof Element && next.closest("[role='listbox']")) return;
        queueMicrotask(() => {
          if (list.contains(document.activeElement)) return;
          // The same blur may have just saved a typed value (a duration
          // commits on blur), so sort the list as it is now, not as this
          // render saw it (T3 sorts its current rows).
          const current = currentSnoozePresets();
          const sorted = sortSnoozeOptions(current, new Date());
          if (sorted.some((preset, index) => preset !== current[index])) onSave(sorted);
        });
      }}
    >
      {presets.map((preset, index) => {
        const preview = previews[index];
        return (
          <fieldset
            // Position is the row's identity: saving re-sorts only when focus leaves the list.
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no id of their own
            key={index}
            aria-label={t("threads.snooze.option", { number: index + 1 })}
            className="q-snooze-opt"
          >
            <SnoozeOptionFields
              preset={preset}
              disabled={disabled}
              onChange={(next) => replaceAt(index, next)}
            />
            <span className="q-snooze-opt-preview">
              {preview?.kind === "menu" ? (
                <>
                  <span className="q-snooze-opt-label">{label(preview.preset)}</span>
                  <span className="q-num">{snoozeWhen(preview.preset)}</span>
                </>
              ) : (
                t(`threads.snooze.${preview?.kind ?? "passed"}`)
              )}
            </span>
            <button
              type="button"
              className="q-ibtn hit-area"
              aria-label={t("threads.snooze.remove", { number: index + 1 })}
              disabled={disabled}
              onClick={() => onSave(presets.filter((_, at) => at !== index))}
            >
              <XIcon className="q-icon s14" strokeWidth={1.5} aria-hidden />
            </button>
          </fieldset>
        );
      })}
      <p className="q-field-note">
        {menu.length === 0
          ? t("threads.snooze.menuEmpty")
          : t("threads.snooze.menuNow", {
              options: menu.map((preset) => label(preset)).join(" · "),
            })}
      </p>
      <div className="q-snooze-opts-add">
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled || full}
          onClick={() => onSave([...presets, nextCandidate(presets)])}
        >
          <PlusIcon className="q-icon s14" strokeWidth={1.5} aria-hidden />
          {t("threads.snooze.add")}
        </Button>
        {full ? (
          <span className="q-faint">{t("threads.snooze.max", { count: MAX_SNOOZE_PRESETS })}</span>
        ) : null}
      </div>
    </fieldset>
  );
}

function SnoozeOptionFields({
  preset,
  disabled,
  onChange,
}: {
  preset: SnoozePresetSetting;
  disabled: boolean;
  onChange: (next: SnoozePresetSetting) => void;
}) {
  const { t } = useTranslation("settings");
  // Switching kind keeps the other kind's last value, so a misclick can be undone.
  const [memory, setMemory] = useState({ minutes: 60, time: "09:00" });
  const when: When = preset.kind === "after" ? "after" : preset.day;
  const whenLabel = (value: When) =>
    value === "after" || value === "today" || value === "tomorrow"
      ? t(`threads.snooze.when.${value}`)
      : formatDateTime(WEEKDAY_DATES[value], { weekday: "long" });
  return (
    <span className="q-snooze-opt-fields">
      <ChipSelect<When>
        label={t("threads.snooze.whenLabel")}
        value={when}
        disabled={disabled}
        className="w-32"
        options={WHEN_VALUES.map((value) => ({ value, label: whenLabel(value) }))}
        onChange={(value) => {
          if (value === when) return;
          if (value === "after") {
            if (preset.kind === "at") setMemory({ ...memory, time: preset.time });
            onChange({ kind: "after", minutes: memory.minutes });
            return;
          }
          if (preset.kind === "after") setMemory({ ...memory, minutes: preset.minutes });
          onChange({
            kind: "at",
            day: value,
            time: preset.kind === "at" ? preset.time : memory.time,
          });
        }}
      />
      {preset.kind === "after" ? (
        <DurationFields
          minutes={preset.minutes}
          disabled={disabled}
          onChange={(minutes) => onChange({ kind: "after", minutes })}
        />
      ) : (
        <>
          <span className="q-faint">{t("threads.snooze.at")}</span>
          <input
            className="q-input q-num"
            type="time"
            aria-label={t("threads.snooze.time")}
            value={preset.time}
            disabled={disabled}
            style={{ width: 112 }}
            onChange={(event) => {
              if (/^\d{2}:\d{2}$/.test(event.target.value)) {
                onChange({ ...preset, time: event.target.value });
              }
            }}
          />
        </>
      )}
    </span>
  );
}

/** An amount and a unit; typing stays local until Enter or blur, as T3's field does. */
function DurationFields({
  minutes,
  disabled,
  onChange,
}: {
  minutes: number;
  disabled: boolean;
  onChange: (minutes: number) => void;
}) {
  const { t } = useTranslation("settings");
  // The chosen unit stays put while typing, so 59 → 60 minutes does not jump to hours.
  const [chosen, setChosen] = useState<Unit>(() => splitMinutes(minutes).unit);
  const unit = minutes % UNIT_MINUTES[chosen] === 0 ? chosen : splitMinutes(minutes).unit;
  const amount = minutes / UNIT_MINUTES[unit];
  const maxAmount = Math.floor(MAX_SNOOZE_PRESET_MINUTES / UNIT_MINUTES[unit]);
  const [text, setText] = useState(String(amount));
  useEffect(() => setText(String(amount)), [amount]);
  const commit = () => {
    const typed = Math.round(Number(text));
    if (!Number.isFinite(typed) || text.trim() === "") {
      setText(String(amount));
      return;
    }
    const next = Math.min(maxAmount, Math.max(1, typed));
    setText(String(next));
    if (next !== amount) onChange(next * UNIT_MINUTES[unit]);
  };
  return (
    <>
      <input
        className="q-input q-num q-input-num"
        type="number"
        inputMode="numeric"
        min={1}
        max={maxAmount}
        step={1}
        aria-label={t("threads.snooze.amount")}
        value={text}
        disabled={disabled}
        style={{ width: 72 }}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
        }}
      />
      <ChipSelect<Unit>
        label={t("threads.snooze.unit")}
        value={unit}
        disabled={disabled}
        className="w-28"
        options={(["minutes", "hours", "days"] as const).map((value) => ({
          value,
          label: t(`threads.snooze.units.${value}`, { count: amount }),
        }))}
        onChange={(value) => {
          if (value === unit) return;
          setChosen(value);
          onChange(Math.min(amount * UNIT_MINUTES[value], MAX_SNOOZE_PRESET_MINUTES));
        }}
      />
    </>
  );
}
