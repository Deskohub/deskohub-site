"use client";

import { cva } from "class-variance-authority";
import type * as React from "react";
import { DialogContent, DialogTitle } from "@/shared/components/ui/dialog";
import { SheetContent } from "@/shared/components/ui/sheet";
import { cn } from "@/shared/utils";
import { type ButtonLoadingProps, NativeButton } from "./button-loading";

const paperDialogVariants = cva(
  "rounded-paper-dialog border-white/20 bg-admin-paper"
);

const paperSheetVariants = cva("rounded-t-3xl border-0 bg-admin-paper");

const eyebrowDialogTitleVariants = cva(
  "pr-0 text-xs uppercase tracking-[0.14em] text-burned-orange"
);

/**
 * Warm paper variants of the overlay primitives, for offers that sit over a
 * dark hero, such as the AI assistant booking picker.
 */
function PaperDialogContent({
  className,
  ...props
}: Omit<React.ComponentProps<typeof DialogContent>, "bodyClassName">) {
  return (
    <DialogContent
      bodyClassName="p-7"
      className={cn(paperDialogVariants(), className)}
      {...props}
    />
  );
}

/** A bottom sheet on warm paper that clears the device's safe area. */
function PaperSheetContent({
  className,
  ...props
}: Omit<React.ComponentProps<typeof SheetContent>, "bodyClassName">) {
  return (
    <SheetContent
      bodyClassName="px-4.5 pb-[max(1.625rem,env(safe-area-inset-bottom))]"
      className={cn(paperSheetVariants(), className)}
      {...props}
    />
  );
}

/** A dialog title set as a small uppercase eyebrow. */
function EyebrowDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogTitle>) {
  return (
    <DialogTitle
      className={cn(eyebrowDialogTitleVariants(), className)}
      {...props}
    />
  );
}

/** A translucent pill button for an offer on a dark hero. */
function GlassPillButton({
  className,
  type = "button",
  ...props
}: React.ComponentProps<"button"> & ButtonLoadingProps) {
  return (
    <NativeButton
      className={cn(
        "group inline-flex max-w-full cursor-pointer items-center gap-2.5 rounded-3xl bg-white/8 px-3.5 py-1.5 text-left text-(length:--text-body-compact) text-white ring-1 ring-white/18 ring-inset transition-colors hover:bg-white/14 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burned-orange @max-[18rem]:gap-2 @max-[18rem]:px-2.5 sm:px-4 sm:py-2 sm:text-body-relaxed",
        className
      )}
      type={type}
      {...props}
    />
  );
}

export {
  EyebrowDialogTitle,
  GlassPillButton,
  PaperDialogContent,
  PaperSheetContent,
};
