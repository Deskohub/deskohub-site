"use client";

import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Check } from "lucide-react";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { type ButtonLoadingProps, NativeButton } from "./button-loading";
import { withButtonLoading } from "./slotted-button-loading";

const DropdownMenu = DropdownMenuPrimitive.Root;
const DropdownMenuTrigger = withButtonLoading(DropdownMenuPrimitive.Trigger);

type DropdownMenuTone = "default" | "header";

const dropdownMenuContentTones = {
  default: "rounded-md border-navy-blue/15 bg-white p-1 text-navy-blue",
  header:
    "rounded-md border-white/12 bg-navy-blue/98 p-1.5 text-white backdrop-blur-md",
} satisfies Record<DropdownMenuTone, string>;

const dropdownMenuItemTones = {
  default: "rounded px-2 py-1.5 data-[highlighted]:bg-navy-blue/8",
  header:
    "cursor-pointer rounded-md px-3 py-2 text-white/85 focus:bg-white/10 focus:text-sunset-yellow aria-[current=page]:bg-white/8 aria-[current=page]:text-sunset-yellow",
} satisfies Record<DropdownMenuTone, string>;

/** The site header's text trigger for a navigation group menu. */
function DropdownMenuHeaderTrigger({
  active = false,
  className,
  type = "button",
  ...props
}: React.ComponentProps<"button"> &
  ButtonLoadingProps & { readonly active?: boolean }) {
  return (
    <NativeButton
      className={cn(
        "inline-flex cursor-pointer items-center gap-1 whitespace-nowrap text-sm uppercase tracking-[0.08em] transition-colors hover:text-sunset-yellow focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-sunset-yellow xl:max-2xl:text-xs xl:max-2xl:normal-case xl:max-2xl:tracking-normal",
        active ? "text-sunset-yellow" : "text-white/76",
        className
      )}
      type={type}
      {...props}
    />
  );
}

function DropdownMenuContent({
  className,
  sideOffset = 4,
  tone = "default",
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content> & {
  /** `header` matches the dark site header. */
  readonly tone?: DropdownMenuTone;
}) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        className={cn(
          "z-50 min-w-40 overflow-hidden border shadow-md",
          dropdownMenuContentTones[tone],
          className
        )}
        sideOffset={sideOffset}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

function DropdownMenuItem({
  className,
  tone = "default",
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  readonly tone?: DropdownMenuTone;
}) {
  return (
    <DropdownMenuPrimitive.Item
      className={cn(
        "relative flex cursor-default select-none items-center gap-2 text-sm outline-none transition aria-[current=true]:font-semibold [&[href]]:cursor-pointer data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        dropdownMenuItemTones[tone],
        className
      )}
      {...props}
    />
  );
}

function DropdownMenuCheckboxItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      className={cn(
        "relative flex cursor-default select-none items-center gap-2 rounded py-1.5 pr-2 pl-8 text-sm outline-none transition data-[disabled]:pointer-events-none data-[highlighted]:bg-navy-blue/8 data-[disabled]:opacity-50",
        className
      )}
      {...props}
    >
      <span className="absolute left-2 flex size-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator>
          <Check className="size-4 text-burned-orange" aria-hidden />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  );
}

function DropdownMenuLabel({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label>) {
  return (
    <DropdownMenuPrimitive.Label
      className={cn(
        "px-2 pt-2 pb-1 font-semibold text-2xs text-navy-blue/55 uppercase tracking-[0.12em]",
        className
      )}
      {...props}
    />
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      className={cn("-mx-1 my-1 h-px bg-navy-blue/10", className)}
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuHeaderTrigger,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
};
