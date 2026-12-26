"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { DialogFrame } from "./dialog-frame";

/** Renders its children in the document body, outside any transformed parent. */
const DialogPortal = DialogPrimitive.Portal;

/**
 * A compact dialog sheet: borderless, with tighter padding than
 * `DialogContent`. Place it with `className`; by default it is centred like
 * `DialogContent`.
 */
function DialogSheetContent({
  className,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogFrame>,
  "bodyClassName" | "closePlacement" | "closeSurface"
>) {
  return (
    <DialogFrame
      bodyClassName="flex flex-col gap-2.5 px-3.5 pt-3 pb-4"
      className={cn(
        "max-w-md rounded-site-panel bg-white shadow-sheet",
        className
      )}
      {...props}
    />
  );
}

export { DialogPortal, DialogSheetContent };
