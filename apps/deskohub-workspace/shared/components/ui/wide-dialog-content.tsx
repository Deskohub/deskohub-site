"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { buttonVariants } from "./button";
import { DialogClose } from "./dialog";

/**
 * Dialog content for a full page shown in place, such as reservation details:
 * wide, edge to edge, scrolling within the viewport, with a raised white close
 * button that stays legible over imagery. The close button is the content's
 * only direct `<button>` child, rendered after `children`.
 */
function WideDialogContent({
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
          "fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-5xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-navy-blue/10 bg-white shadow-xl outline-none data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:fill-mode-forwards data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      >
        {children}
        <DialogClose
          className={cn(
            buttonVariants({
              size: "icon-sm",
              tone: "muted",
              variant: "ghost",
            }),
            "absolute right-3 top-3 bg-white text-navy-blue shadow-md hover:bg-white/90 hover:text-navy-blue focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sunset-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-navy-blue"
          )}
        >
          <X aria-hidden className="size-4" />
          <span className="sr-only">{closeLabel}</span>
        </DialogClose>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export { WideDialogContent };
