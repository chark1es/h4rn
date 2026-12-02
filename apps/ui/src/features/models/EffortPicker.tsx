import { GaugeIcon, ZapIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuNote,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { effortLabel } from "@/lib/threadControls";
import { cn } from "@/lib/utils";

import { type EffortLevel, effortFromItemValue, effortItemValue } from "./effortChoice";

/** What the speed row needs: whether to show it, its state and what it says. */
export type FastControl = {
  /** The model has a fast tier. A checked row also shows without one, so it can be turned off. */
  offered: boolean;
  value: boolean;
  onChange: (fast: boolean) => void;
  /** One quiet line under the row: what Fast costs, or why the model has none. */
  note?: string | null;
};

/**
 * The composer's thinking control: a small gauge with the chosen level, and a
 * short menu of the levels the model offers plus the speed tier.
 *
 * The harness's own default is the first item, so an unset level reads as a
 * choice rather than a blank. A saved level the model no longer lists still
 * shows, checked, so it can be seen and cleared. With no level, no saved
 * level and no fast tier there is nothing to choose and nothing renders.
 */
export function EffortPicker({
  efforts,
  value,
  onChange,
  fast,
  defaultHint,
  align = "end",
  side = "top",
  disabled = false,
  triggerClassName = "q-model",
}: {
  /** The levels the harness offers for the chosen model. */
  efforts: readonly string[];
  /** The chosen level; `null` lets the harness decide. */
  value: EffortLevel;
  onChange: (level: EffortLevel) => void;
  fast?: FastControl;
  /** The default item's tooltip: what "Default" leaves to the harness. */
  defaultHint?: string;
  align?: "start" | "end";
  side?: "top" | "bottom";
  disabled?: boolean;
  triggerClassName?: string;
}) {
  const { t } = useTranslation(["composer", "common"]);
  const showFast = fast !== undefined && (fast.offered || fast.value);
  const levels =
    value !== null && !efforts.some((level) => level.toLowerCase() === value.toLowerCase())
      ? [...efforts, value]
      : efforts;
  if (levels.length === 0 && !showFast) return null;

  const current = value === null ? t("common:default") : effortLabel(value);
  // With no level to name, Fast is all the control holds; say so even when
  // it is off, so the trigger always has a name.
  const fastPart = fast?.value
    ? t("common:fast")
    : levels.length === 0
      ? `${t("common:fast")}: ${t("common:off")}`
      : null;
  const summary = [levels.length > 0 ? `${t("controls.effort")}: ${current}` : null, fastPart]
    .filter(Boolean)
    .join(" · ");

  return (
    <Menu>
      <MenuTrigger
        className={cn(triggerClassName, "shrink-0")}
        disabled={disabled}
        aria-label={summary}
        title={summary}
        data-effort-trigger=""
      >
        <GaugeIcon className="q-icon s14 shrink-0" strokeWidth={1.5} aria-hidden />
        {value !== null ? <span className="truncate">{effortLabel(value)}</span> : null}
        {fast?.value ? (
          <ZapIcon className="q-icon s14 shrink-0 fill-current" strokeWidth={1.5} aria-hidden />
        ) : null}
      </MenuTrigger>
      <MenuContent side={side} align={align} className="w-60">
        {levels.length > 0 ? (
          <MenuRadioGroup
            value={effortItemValue(value)}
            onValueChange={(next: string) => onChange(effortFromItemValue(next))}
          >
            <MenuGroupLabel>{t("controls.effort")}</MenuGroupLabel>
            <MenuRadioItem
              value={effortItemValue(null)}
              label={t("common:default")}
              title={defaultHint}
              closeOnSelect
            >
              {t("common:default")}
            </MenuRadioItem>
            {levels.map((level) => (
              <MenuRadioItem
                key={level}
                value={effortItemValue(level)}
                label={effortLabel(level)}
                closeOnSelect
              >
                {effortLabel(level)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        ) : null}
        {showFast ? (
          <>
            {levels.length > 0 ? <MenuSeparator /> : null}
            <MenuGroup>
              <MenuGroupLabel>{t("controls.speed")}</MenuGroupLabel>
              <MenuCheckboxItem
                value="fast"
                checked={fast.value}
                onCheckedChange={(checked: boolean) => fast.onChange(checked)}
                closeOnSelect
              >
                <span className="inline-flex items-center gap-1.5">
                  {t("common:fast")}
                  <ZapIcon className="size-3 text-muted-foreground" aria-hidden />
                </span>
              </MenuCheckboxItem>
              {fast.note ? <MenuNote className="ps-7.5">{fast.note}</MenuNote> : null}
            </MenuGroup>
          </>
        ) : null}
      </MenuContent>
    </Menu>
  );
}
