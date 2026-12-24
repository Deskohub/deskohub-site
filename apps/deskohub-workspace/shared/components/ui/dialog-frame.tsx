"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { cva, type VariantProps } from "class-variance-authority";
import { X } from "lucide-react";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { buttonVariants } from "./button";

/**
 * Plays an overlay's enter and exit animations. The exit holds its last frame,
 * so the overlay can't show again between the animation's end and its unmount.
 */
const overlayMotion =
  "data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fill-mode-forwards";

const overlayFade =
  "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0";

/**
 * The dimmed page behind a dialog or sheet. The Radix portal passes each of its
 * children a `ref` and keeps the child mounted while it animates out, so the
 * props must reach the element or the backdrop disappears without fading.
 */
function OverlayBackdrop(
  props: Omit<React.ComponentProps<typeof DialogPrimitive.Overlay>, "className">
) {
  return (
    <DialogPrimitive.Overlay
      {...props}
      className={cn(
        "fixed inset-0 z-50 bg-navy-blue/70",
        overlayMotion,
        overlayFade
      )}
    />
  );
}

const overlayCloseVariants = cva("absolute", {
  variants: {
    placement: {
      corner: "right-3 top-3",
      /** Further in, to line up with a card's own padding. */
      inset: "right-4 top-4",
    },
    surface: {
      plain: "",
      /** White and raised, to stay legible over imagery. */
      raised:
        "bg-white text-navy-blue shadow-md hover:bg-white/90 hover:text-navy-blue focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sunset-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-navy-blue",
    },
  },
  defaultVariants: { placement: "corner", surface: "plain" },
});

type OverlayCloseProps = VariantProps<typeof overlayCloseVariants> & {
  /** The close button's accessible name, in the page's language. */
  readonly label: string;
};

/** The round X that closes a dialog or sheet. */
function OverlayClose({ label, placement, surface }: OverlayCloseProps) {
  return (
    <DialogPrimitive.Close
      className={cn(
        buttonVariants({ size: "icon-sm", tone: "muted", variant: "ghost" }),
        overlayCloseVariants({ placement, surface })
      )}
    >
      <X aria-hidden className="size-4" />
      <span className="sr-only">{label}</span>
    </DialogPrimitive.Close>
  );
}

/**
 * The frame every dialog shares: the backdrop, the centred panel and the close
 * button. A dialog's own file sets its size, surface, padding and scrolling
 * with `className`. The close button is the panel's only direct `<button>`
 * child, rendered after `children`.
 */
function DialogFrame({
  children,
  className,
  closeLabel,
  closePlacement,
  closeSurface,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
  readonly closeLabel: OverlayCloseProps["label"];
  readonly closePlacement?: OverlayCloseProps["placement"];
  readonly closeSurface?: OverlayCloseProps["surface"];
}) {
  return (
    <DialogPrimitive.Portal>
      <OverlayBackdrop />
      <DialogPrimitive.Content
        className={cn(
          "fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 outline-none data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          overlayMotion,
          overlayFade,
          className
        )}
        {...props}
      >
        {children}
        <OverlayClose
          label={closeLabel}
          placement={closePlacement}
          surface={closeSurface}
        />
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export { DialogFrame, OverlayBackdrop, OverlayClose, overlayMotion };
