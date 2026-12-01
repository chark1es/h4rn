import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  CircleCheckIcon,
  PinIcon,
  PinOffIcon,
  RotateCcwIcon,
  Share2Icon,
  TimerIcon,
} from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import {
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuNote,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
} from "@/components/ui/menu";
import { openGuestShare } from "@/features/guest/guestStore";
import type { ThreadSummary } from "@/gen";
import { useIsPhone } from "@/hooks/use-media-query";
import { useNow } from "@/hooks/use-now";
import { formatDateTime } from "@/lib/i18n";
import type { CommandId } from "@/lib/keybindings";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "@/lib/snooze";
import {
  pinThread,
  requestUnpin,
  setThreadAutoSettle,
  settleThread,
  snoozeThread,
  threadLifecycleSupported,
  unsettleThread,
  useApp,
  wakeThread,
} from "@/lib/store/appStore";
import { threadMenuModel } from "@/lib/threadMenu";

/** A snooze choice as the menu words it ("Tomorrow", "In 3 hours"). */
export function useSnoozeLabel(): (preset: SnoozePreset) => string {
  const { t } = useTranslation("sidebar");
  return (preset) => {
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
  };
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

/**
 * The lifecycle part of a thread's menu, shared by the row menu, its
 * right-click menu and the thread header: Pin or Unpin, Settle or Un-settle,
 * Snooze (T3's presets) or Wake, Auto-settle behavior, and guest sharing.
 */
export function ThreadMenuItems({
  thread,
  label,
  shortcuts,
}: {
  thread: ThreadSummary;
  /** The group heading, like "Claude Code on atlas". */
  label?: string;
  /** Show the shortcut beside each item (the selected or open thread). */
  shortcuts: boolean;
}) {
  const { t } = useTranslation("sidebar");
  const now = useNow();
  const lifecycle = useApp((state) => threadLifecycleSupported(state));
  const model = threadMenuModel(thread, { now, lifecycle });
  const presets = useMemo(() => resolveSnoozePresets(new Date(now)), [now]);
  const snoozeLabel = useSnoozeLabel();
  const shortcut = (command: CommandId) => (shortcuts ? command : undefined);
  const id = thread.thread_id;
  const inline = useIsPhone();
  const snoozeItems = presets.map((preset, index) => (
    <MenuItem
      key={preset.id}
      trailing={snoozeWhen(preset)}
      disabled={model.snoozeDisabled}
      command={index === 0 && preset.id === "after:60" ? shortcut("thread.snooze") : undefined}
      onSelect={() => {
        const picked = pickSnoozePreset(presets, preset.id, new Date());
        if (picked) void snoozeThread(id, picked.wake.toISOString());
      }}
    >
      {snoozeLabel(preset)}
    </MenuItem>
  ));
  const autoSettleItems = (
    <MenuRadioGroup
      value={model.autoSettle ?? "follow"}
      onValueChange={(value: "follow" | "never") => {
        if (value !== model.autoSettle) void setThreadAutoSettle(id, value === "follow");
      }}
    >
      <MenuRadioItem value="follow" closeOnSelect>
        {t("menu.autoSettleFollow")}
      </MenuRadioItem>
      <MenuRadioItem value="never" closeOnSelect>
        {t("menu.autoSettleNever")}
      </MenuRadioItem>
    </MenuRadioGroup>
  );

  return (
    <>
      <MenuGroup>
        {label ? <MenuGroupLabel>{label}</MenuGroupLabel> : null}
        {model.pin === "pin" ? (
          <MenuItem
            icon={<PinIcon />}
            command={shortcut("thread.pin")}
            onSelect={() => void pinThread(id)}
          >
            {t("menu.pin")}
          </MenuItem>
        ) : (
          <MenuItem
            icon={<PinOffIcon />}
            command={shortcut("thread.pin")}
            onSelect={() => requestUnpin(id)}
          >
            {t("menu.unpin")}
          </MenuItem>
        )}
        {model.settle === "settle" ? (
          <MenuItem
            icon={<CircleCheckIcon />}
            command={shortcut("thread.settle")}
            onSelect={() => void settleThread(id)}
          >
            {t("menu.settle")}
          </MenuItem>
        ) : (
          <MenuItem
            icon={<RotateCcwIcon />}
            command={shortcut("thread.settle")}
            onSelect={() => void unsettleThread(id)}
          >
            {t("menu.unsettle")}
          </MenuItem>
        )}
        {model.snooze === "wake" ? (
          <MenuItem
            icon={<AlarmClockOffIcon />}
            command={shortcut("thread.snooze")}
            onSelect={() => void wakeThread(id)}
          >
            {t("menu.wake")}
          </MenuItem>
        ) : inline ? null : (
          <MenuSub>
            <MenuSubTrigger icon={<AlarmClockIcon />} disabled={model.snoozeDisabled}>
              {t("menu.snooze")}
            </MenuSubTrigger>
            <MenuSubContent className="min-w-52">{snoozeItems}</MenuSubContent>
          </MenuSub>
        )}
        {model.autoSettle && !inline ? (
          <MenuSub>
            <MenuSubTrigger icon={<TimerIcon />}>{t("menu.autoSettle")}</MenuSubTrigger>
            <MenuSubContent className="min-w-48">{autoSettleItems}</MenuSubContent>
          </MenuSub>
        ) : null}
      </MenuGroup>
      {/* A phone has no room beside the menu for a submenu, so the choices
          sit in the menu itself under their own headings. */}
      {inline && model.snooze === "snooze" ? (
        <>
          <MenuSeparator />
          <MenuGroup>
            <MenuGroupLabel>{t("menu.snooze")}</MenuGroupLabel>
            {model.snoozeDisabled ? null : snoozeItems}
          </MenuGroup>
        </>
      ) : null}
      {inline && model.autoSettle ? (
        <>
          <MenuSeparator />
          <MenuGroup>
            <MenuGroupLabel>{t("menu.autoSettle")}</MenuGroupLabel>
            {autoSettleItems}
          </MenuGroup>
        </>
      ) : null}
      {model.share ? (
        <>
          <MenuSeparator />
          <MenuItem
            icon={<Share2Icon />}
            command={shortcut("guest.share")}
            onSelect={() => openGuestShare(id)}
          >
            {t("row.share")}
          </MenuItem>
        </>
      ) : null}
      {lifecycle ? null : (
        <>
          <MenuSeparator />
          <MenuNote>{t("menu.updateDaemon")}</MenuNote>
        </>
      )}
    </>
  );
}
