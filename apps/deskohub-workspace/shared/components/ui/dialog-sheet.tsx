"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type * as React from "react";
import { Button } from "@/shared/components/ui/button";
import { cn } from "@/shared/utils";

/** Renders its children in the document body, outside any transformed parent. */
const DialogPortal = DialogPrimitive.Portal;

/**
 * A compact dialog sheet: borderless, tighter padding than `DialogContent`,
 * and scrollable when it outgrows the viewport. Place it with `className`;
 * by default it is centred like `DialogContent`.
 */
function DialogSheetContent({
  children,
  className,
  closeLabel,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
  /** The close button's accessible name, in the page's language. */
  readonly closeLabel: string;
}) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-navy-blue/70 data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:fill-mode-forwards" />
      <DialogPrimitive.Content
        className={cn(
          "fixed left-1/2 top-1/2 z-50 flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-2.5 overflow-y-auto overscroll-contain rounded-site-panel bg-white px-3.5 pt-3 pb-4 shadow-sheet outline-none data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:fill-mode-forwards data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      >
        {children}
        <Button
          asChild
          className="absolute right-3 top-3"
          size="icon-sm"
          tone="muted"
          variant="ghost"
        >
          <DialogPrimitive.Close>
            <X aria-hidden className="size-4" />
            <span className="sr-only">{closeLabel}</span>
          </DialogPrimitive.Close>
        </Button>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export { DialogPortal, DialogSheetContent };
