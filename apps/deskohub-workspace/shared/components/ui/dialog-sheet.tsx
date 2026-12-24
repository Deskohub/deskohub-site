"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { DialogFrame } from "./dialog-frame";

/** Renders its children in the document body, outside any transformed parent. */
const DialogPortal = DialogPrimitive.Portal;

/**
 * A compact dialog sheet: borderless, tighter padding than `DialogContent`,
 * and scrollable when it outgrows a height set with `className`. Place it with
 * `className`; by default it is centred like `DialogContent`.
 */
function DialogSheetContent({
  className,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogFrame>,
  "closePlacement" | "closeSurface"
>) {
  return (
    <DialogFrame
      className={cn(
        "flex max-w-md flex-col gap-2.5 overflow-y-auto overscroll-contain rounded-site-panel bg-white px-3.5 pt-3 pb-4 shadow-sheet",
        className
      )}
      {...props}
    />
  );
}

export { DialogPortal, DialogSheetContent };
