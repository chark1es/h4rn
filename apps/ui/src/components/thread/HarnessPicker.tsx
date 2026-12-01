import { ChevronDownIcon } from "lucide-react";
import { Fragment, useState } from "react";

import {
  Menu,
  MenuContent,
  MenuGroupLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { cn } from "@/lib/utils";

/** One harness or configured agent the picker offers. */
export type HarnessPickerOption = { value: string; label: string };

/** A titled run of options: the built-in harnesses, then configured agents. */
export type HarnessPickerGroup = { key: string; label: string; options: HarnessPickerOption[] };

/**
 * The new-thread composer's harness control, in the same compact style as the
 * model, effort and permission triggers beside it: the harness's name, and a
 * short menu of what this host detected, grouped (built-in harnesses, then
 * configured ACP agents).
 */
export function HarnessPicker({
  groups,
  value,
  onChange,
  label,
  placeholder,
  align = "end",
  side = "top",
  disabled = false,
  triggerClassName = "q-model",
}: {
  groups: readonly HarnessPickerGroup[];
  /** The chosen option's value; "" when none. */
  value: string;
  onChange: (value: string) => void;
  /** Accessible name of the trigger and the menu: "Harness". */
  label: string;
  /** Shown while nothing is chosen (nothing detected yet). */
  placeholder: string;
  align?: "start" | "end";
  side?: "top" | "bottom";
  disabled?: boolean;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const shown = groups.flatMap((group) => group.options).find((option) => option.value === value);
  const text = shown?.label ?? placeholder;
  const offered = groups.filter((group) => group.options.length > 0);

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        className={cn(triggerClassName, "min-w-0 shrink")}
        disabled={disabled || offered.length === 0}
        aria-label={`${label}: ${text}`}
        title={text}
        data-harness-trigger=""
      >
        <span className={cn("min-w-0 truncate", !shown && "text-muted-foreground")}>{text}</span>
        <ChevronDownIcon
          className={cn("q-icon s14 shrink-0", open && "q-rot180")}
          strokeWidth={1.5}
          aria-hidden
        />
      </MenuTrigger>
      <MenuContent side={side} align={align} className="w-56">
        <MenuRadioGroup value={value} onValueChange={(next: string) => onChange(next)}>
          {offered.map((group, index) => (
            <Fragment key={group.key}>
              {index > 0 ? <MenuSeparator /> : null}
              <MenuGroupLabel>{group.label}</MenuGroupLabel>
              {group.options.map((option) => (
                <MenuRadioItem
                  key={option.value}
                  value={option.value}
                  label={option.label}
                  closeOnSelect
                >
                  <span className="truncate">{option.label}</span>
                </MenuRadioItem>
              ))}
            </Fragment>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}
