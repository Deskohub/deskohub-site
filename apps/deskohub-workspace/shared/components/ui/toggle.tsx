"use client";

import * as TogglePrimitive from "@radix-ui/react-toggle";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { buttonVariants } from "./button";
import { withButtonLoading } from "./slotted-button-loading";

/**
 * An on/off control, such as Bold in a text editor toolbar. It looks like a
 * ghost icon Button and tints while pressed. The tint follows `aria-pressed`
 * because a wrapping trigger, such as a tooltip's, replaces Radix's
 * `data-state`.
 */
const ToggleButton = withButtonLoading(TogglePrimitive.Root);

function Toggle({
  className,
  ...props
}: React.ComponentProps<typeof ToggleButton>) {
  return (
    <ToggleButton
      {...props}
      className={cn(
        buttonVariants({ size: "icon-sm", tone: "muted", variant: "ghost" }),
        "aria-pressed:bg-navy-blue/12 aria-pressed:text-navy-blue",
        className
      )}
    />
  );
}

export { Toggle };
