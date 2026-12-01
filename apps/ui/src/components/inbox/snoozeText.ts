/**
 * Snooze choices in words: "Tomorrow", "In 3 hours", and the wake time
 * beside them. The thread menu and the command palette word them the same.
 */
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { formatDateTime } from "@/lib/i18n";
import type { SnoozePreset } from "@/lib/snooze";

/** A snooze choice in words ("Tomorrow", "In 3 hours"), with a `sidebar` translator. */
export function snoozeLabelText(t: TFunction<"sidebar">, preset: SnoozePreset): string {
  const label = preset.label;
  switch (label.key) {
    case "inMinutes":
    case "inHours":
    case "inDays":
      return t(`snooze.${label.key}`, { count: label.count });
    case "weekday": {
      const day = formatDateTime(label.weekday, { weekday: "long" });
      return label.next ? t("snooze.nextWeekday", { day }) : day;
    }
    default:
      return t(`snooze.${label.key}`);
  }
}

/** A snooze choice as the menu words it ("Tomorrow", "In 3 hours"). */
export function useSnoozeLabel(): (preset: SnoozePreset) => string {
  const { t } = useTranslation("sidebar");
  return (preset) => snoozeLabelText(t, preset);
}

/** When a snooze choice wakes, beside its label ("18:00", "Mon 09:00"). */
export function snoozeWhen(preset: SnoozePreset): string {
  return formatDateTime(
    preset.wake,
    preset.showDay
      ? { weekday: "short", hour: "2-digit", minute: "2-digit" }
      : { hour: "2-digit", minute: "2-digit" },
  );
}
