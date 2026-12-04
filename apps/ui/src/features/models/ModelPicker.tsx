import {
  CommandGroupLabel,
  CommandGroup as CommandGroupPrimitive,
  CommandInput as CommandInputPrimitive,
  Command as CommandPrimitive,
} from "@ui-sdk/react/command";
import { CheckIcon, ChevronDownIcon, SearchIcon, TextCursorInputIcon } from "lucide-react";
import { type ReactNode, type Ref, useState } from "react";
import { useTranslation } from "react-i18next";

import { CommandEmpty, CommandItem, CommandList, CommandSeparator } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import type { HarnessModel } from "@/gen";
import { cn } from "@/lib/utils";

/** One choice in a {@link ModelPicker}: an id and the name its harness gave it. */
export type ModelPickerOption = {
  id: string;
  label?: string | null;
  /** A quiet word after the name: the provider, in the Favorites tab. */
  hint?: string | null;
  /** Shown before the name: the provider's logo, in the Favorites tab. */
  icon?: ReactNode;
  /** Listed but not choosable here (a harness that cannot run this thread). */
  disabled?: boolean;
};

/** The models one provider offers, under its name. */
export type ModelPickerGroup = {
  /** Identifies the provider; passed back with a pick. */
  key: string;
  /** The provider as people know it: "Claude Code", "Codex", a proxy profile. */
  label: string;
  options: readonly ModelPickerOption[];
};

/** Item values carry the group so two providers may list the same id. */
const SEP = "\u001f";
const CUSTOM = "\u001ecustom";

function itemValue(group: string, id: string): string {
  return `${group}${SEP}${id}`;
}

/**
 * The picker's groups for one model list: each id with the name the harness
 * gave it, in the order the list has them.
 */
export function modelOptions(
  ids: readonly string[],
  models: readonly HarnessModel[],
): ModelPickerOption[] {
  return ids.map((id) => ({
    id,
    label: models.find((candidate) => candidate.id === id)?.display_name ?? null,
  }));
}

/**
 * The searchable, grouped list itself, for a popover (see {@link ModelPicker})
 * or a modal. The search also takes a model id the list does not have (a
 * custom alias, or a model the CLI does not advertise): "Use “…”" picks
 * exactly what was typed, so no separate text field is needed.
 *
 * A pick that returns a Promise marks its row busy until it settles.
 */
export function ModelPickerList({
  groups,
  value,
  selectedGroup,
  onPick,
  label,
  allowCustom = true,
  className,
  extra,
  hideIds = false,
  inputRef,
}: {
  groups: readonly ModelPickerGroup[];
  /** The chosen model id; "" when none. */
  value: string;
  /** Which group the chosen id belongs to, when ids repeat across groups. */
  selectedGroup?: string | undefined;
  /** A model was picked, from `group` (the key) or typed into the search. */
  onPick: (model: string, group: string) => unknown;
  /** Accessible name of the search field and the list. */
  label: string;
  /** Offer what was typed as a model id when nothing matches it exactly. */
  allowCustom?: boolean;
  className?: string;
  /** Controls at the end of a row, before its check: a star, a shortcut. */
  extra?: (option: ModelPickerOption, group: ModelPickerGroup) => ReactNode;
  /** Leave out the raw id next to a named model. */
  hideIds?: boolean;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const { t } = useTranslation("common");
  const [query, setQuery] = useState("");
  const typed = query.trim();
  const exact = groups.some((group) => group.options.some((option) => option.id === typed));
  const customs =
    allowCustom && typed && !exact ? (groups.length > 0 ? groups : [{ key: "", label: "" }]) : [];
  const total = groups.reduce((count, group) => count + group.options.length, 0);

  const pick = (item: string) => {
    if (item.startsWith(CUSTOM)) return onPick(typed, item.slice(CUSTOM.length + SEP.length));
    const at = item.indexOf(SEP);
    return onPick(item.slice(at + SEP.length), item.slice(0, at));
  };

  return (
    <CommandPrimitive
      className={cn("flex min-h-0 flex-col", className)}
      query={query}
      onQueryChange={setQuery}
      defaultValue={value ? itemValue(selectedGroup ?? groupOf(groups, value), value) : null}
      onAction={pick}
    >
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-2.5 phone:h-11">
        <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <CommandInputPrimitive
          ref={inputRef}
          aria-label={label}
          placeholder={allowCustom ? t("models.searchOrType") : t("models.search")}
          className="h-full min-w-0 flex-1 border-0 bg-transparent text-sm text-foreground outline-none placeholder:text-fg-3 phone:text-base"
          spellCheck={false}
          autoComplete="off"
        />
      </div>
      <CommandList className="max-h-72 p-1 phone:max-h-[50dvh]">
        {groups.map((group, index) =>
          group.options.length > 0 ? (
            <CommandGroupPrimitive
              key={group.key}
              className={cn(index > 0 && "-mx-1 mt-1 border-t border-border px-1 pt-1")}
            >
              {group.label ? (
                <CommandGroupLabel className="flex h-6 items-center truncate px-2 text-xs font-medium text-muted-foreground phone:h-8">
                  {group.label}
                </CommandGroupLabel>
              ) : null}
              {group.options.map((option) => {
                const selected =
                  option.id === value &&
                  (selectedGroup === undefined || selectedGroup === group.key);
                // Two models with one name are told apart by their ids.
                const twin =
                  option.label != null &&
                  group.options.some(
                    (other) => other.id !== option.id && other.label === option.label,
                  );
                const named = (!hideIds || twin) && option.label && option.label !== option.id;
                return (
                  <CommandItem
                    key={option.id}
                    value={itemValue(group.key, option.id)}
                    label={twin ? `${option.label} (${option.id})` : (option.label ?? option.id)}
                    keywords={[option.id, group.label]}
                    data-current={selected ? "" : undefined}
                    disabled={option.disabled === true}
                    className="group/row h-7 gap-2 rounded-sm px-2"
                    icon={option.icon}
                    trailing={
                      <span className="inline-flex items-center gap-1.5">
                        {extra?.(option, group)}
                        {named ? (
                          <span className="max-w-28 truncate font-mono text-[11px]">
                            {option.id}
                          </span>
                        ) : null}
                        <CheckIcon
                          className={cn("size-3.5", !selected && "invisible")}
                          aria-hidden
                        />
                      </span>
                    }
                  >
                    <span className={cn(!option.label && "font-mono text-[13px]")}>
                      {option.label ?? option.id}
                    </span>
                    {option.hint ? (
                      <span className="ms-2 text-xs text-muted-foreground">{option.hint}</span>
                    ) : null}
                    {selected ? <span className="sr-only">{t("models.current")}</span> : null}
                  </CommandItem>
                );
              })}
            </CommandGroupPrimitive>
          ) : null,
        )}
        {customs.length > 0 ? (
          <>
            {total > 0 ? <CommandSeparator /> : null}
            {customs.map((group) => (
              <CommandItem
                key={`custom-${group.key}`}
                value={`${CUSTOM}${SEP}${group.key}`}
                label={typed}
                icon={<TextCursorInputIcon />}
                className="h-7 gap-2 rounded-sm px-2"
                trailing={customs.length > 1 ? group.label : undefined}
              >
                {t("models.useTyped", { model: typed })}
              </CommandItem>
            ))}
          </>
        ) : null}
      </CommandList>
      <CommandEmpty className="py-5 text-xs">{t("models.noMatch")}</CommandEmpty>
    </CommandPrimitive>
  );
}

/**
 * The composer's model control: a small trigger with the model's name, and a
 * dense list grouped by provider with a search field (see
 * {@link ModelPickerList}). rein never adds a model of its own; the groups
 * are whatever the harnesses reported.
 */
export function ModelPicker({
  groups,
  value,
  selectedGroup,
  onPick,
  label,
  triggerLabel,
  triggerTitle,
  triggerPrefix,
  triggerClassName = "q-model",
  placeholder,
  header,
  footer,
  allowCustom = true,
  align = "end",
  side = "top",
  disabled = false,
  open: controlledOpen,
  onOpenChange,
}: {
  groups: readonly ModelPickerGroup[];
  /** The chosen model id; "" when none. */
  value: string;
  /** Which group the chosen id belongs to, when ids repeat across groups. */
  selectedGroup?: string;
  /**
   * A model was picked, from `group` (the key) or typed into the search. The
   * list closes unless it returns (or resolves to) `false`.
   */
  onPick: (model: string, group: string) => unknown;
  /** Accessible name of the trigger and the list. */
  label: string;
  /** The trigger's text; defaults to the chosen model's name, else `placeholder`. */
  triggerLabel?: ReactNode;
  /** The trigger's tooltip; defaults to the model id. */
  triggerTitle?: string;
  /** Hidden text read before the trigger's label; defaults to "<label>: ". */
  triggerPrefix?: string;
  triggerClassName?: string;
  /** Shown in the trigger while nothing is chosen. */
  placeholder?: string;
  /** Above the search: a title or a note. */
  header?: ReactNode;
  /** Under the list: the detection status and a Refresh control, say. */
  footer?: ReactNode;
  /** Offer what was typed as a model id when nothing matches it exactly. */
  allowCustom?: boolean;
  align?: "start" | "end";
  side?: "top" | "bottom";
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    onOpenChange?.(next);
    if (controlledOpen === undefined) setUncontrolledOpen(next);
  };

  const chosen = groups
    .filter((group) => selectedGroup === undefined || group.key === selectedGroup)
    .flatMap((group) => group.options)
    .find((option) => option.id === value);
  const shown = triggerLabel ?? (value ? (chosen?.label ?? value) : (placeholder ?? ""));

  const pick = async (model: string, group: string) => {
    // `false` (or a Promise of it) keeps the list open: the change was refused.
    if ((await onPick(model, group)) !== false) setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={triggerClassName}
        disabled={disabled}
        title={triggerTitle ?? (value || placeholder)}
        data-model-picker-trigger=""
        data-value={value}
      >
        {/* The trigger names its control even before a model is chosen. */}
        <span className="sr-only">{triggerPrefix ?? `${label}: `}</span>
        <span
          className={cn("min-w-0 truncate", !value && !triggerLabel && "text-muted-foreground")}
        >
          {shown}
        </span>
        <ChevronDownIcon
          className={cn("q-icon s14 shrink-0", open && "q-rot180")}
          strokeWidth={1.5}
          aria-hidden
        />
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        className="flex w-72 flex-col overflow-hidden p-0 whitespace-normal phone:w-[calc(100vw-1rem)]"
      >
        <PopoverTitle className="sr-only">{label}</PopoverTitle>
        {header ? (
          <div className="shrink-0 border-b border-border px-2.5 py-2">{header}</div>
        ) : null}
        <ModelPickerList
          groups={groups}
          value={value}
          selectedGroup={selectedGroup}
          onPick={pick}
          label={label}
          allowCustom={allowCustom}
        />
        {footer ? (
          <div className="shrink-0 border-t border-border px-2.5 py-1.5">{footer}</div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function groupOf(groups: readonly ModelPickerGroup[], id: string): string {
  return groups.find((group) => group.options.some((option) => option.id === id))?.key ?? "";
}
