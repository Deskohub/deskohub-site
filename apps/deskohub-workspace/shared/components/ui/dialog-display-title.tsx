"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import type * as React from "react";
import { cn } from "@/shared/utils";

/**
 * A larger dialog title for dialogs that lead with an icon instead of a
 * close-button row, so it needs no right inset for the close button.
 */
function DialogDisplayTitle({
  align = "start",
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title> & {
  readonly align?: "start" | "center";
}) {
  return (
    <DialogPrimitive.Title
      className={cn(
        "wrap-anywhere text-2xl text-navy-blue",
        align === "center" && "text-center",
        className
      )}
      {...props}
    />
  );
}

export { DialogDisplayTitle };
