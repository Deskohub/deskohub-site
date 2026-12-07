"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type * as React from "react";
import { Button } from "@/shared/components/ui/button";

/**
 * Dialog content for a child that draws its own card, such as an auth card
 * opened over the page. The dialog adds no surface, padding or shadow of its
 * own, scrolls when the card is taller than the viewport, and makes the card
 * opaque over the overlay. Use inside `Dialog` from `./dialog`.
 */
function CardDialogContent({
  children,
  closeLabel,
  ...props
}: Omit<
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>,
  "className"
> & {
  /** Accessible name of the close button, in the page's language. */
  readonly closeLabel: string;
}) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-navy-blue/70 data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:fill-mode-forwards" />
      <DialogPrimitive.Content
        className="fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl outline-none data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:fill-mode-forwards data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 [&>div]:bg-white"
        {...props}
      >
        {children}
        <Button
          asChild
          className="absolute right-4 top-4"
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

export { CardDialogContent };
