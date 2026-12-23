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

/**
 * The close button stays in the panel's top corner while the content scrolls
 * under it. It follows the content in the document, for the Tab order, and its
 * margins add up to no height, so the content starts at the panel's top.
 */
const overlayCloseVariants = cva("sticky z-10 -order-1 shrink-0 self-end", {
  variants: {
    placement: {
      corner: "top-3 mt-3 mr-3 -mb-11",
      /** Further in, to line up with a card's own padding. */
      inset: "top-4 mt-4 mr-4 -mb-12",
    },
    surface: {
      /** Raised only while content is scrolled under it. */
      plain:
        "group-data-scrolled/overlay:bg-white group-data-scrolled/overlay:text-navy-blue group-data-scrolled/overlay:shadow-md",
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

/** Marks a scrolled panel, for the close button to stand out from the content. */
const markScrolled = ({ currentTarget }: React.UIEvent<HTMLElement>) => {
  currentTarget.toggleAttribute("data-scrolled", currentTarget.scrollTop > 0);
};

/**
 * Scrolls to a control that takes focus from within the panel. Radix wraps
 * focus around the panel's ends without scrolling, and the close button at the
 * end is always in view, so the first control could take focus out of sight.
 */
const revealFocused = (event: React.FocusEvent<HTMLElement>) => {
  const { currentTarget: panel, relatedTarget, target } = event;
  // A popover opened from the panel reports its focus here too, a press moves
  // focus to what is already under the pointer, and opening the panel has to
  // leave its title in view. The panel and its close button never need it.
  if (
    target !== panel &&
    panel.contains(target) &&
    panel.contains(relatedTarget) &&
    target.parentElement !== panel &&
    target.matches(":focus-visible")
  )
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
};

/**
 * Opens a scrolling panel on itself when the control that takes the first focus
 * is below its visible part, so the title and text come first and focus isn't
 * lost out of sight. The next Tab goes to the first control.
 */
const openInView = (panel: HTMLElement) =>
  // Radix moves focus right after its event.
  queueMicrotask(() => {
    const focused = document.activeElement;
    if (
      panel.scrollHeight > panel.clientHeight &&
      focused !== panel &&
      panel.contains(focused) &&
      focused &&
      focused.getBoundingClientRect().bottom >
        panel.getBoundingClientRect().bottom
    )
      panel.focus({ preventScroll: true });
  });

type OverlayPanelProps = React.ComponentProps<
  typeof DialogPrimitive.Content
> & {
  /** The padding and layout of what the panel holds. */
  readonly bodyClassName?: string;
  /** The close button, rendered after the content. */
  readonly close: React.ReactNode;
};

/**
 * The panel of a dialog or sheet. It scrolls as a whole when it's taller than
 * the room it has, so all of it stays within reach. The close button sits
 * inside it, so the arrow keys scroll the panel even while that button has
 * focus.
 */
function OverlayPanel({
  bodyClassName,
  children,
  className,
  close,
  onOpenAutoFocus,
  ...props
}: OverlayPanelProps) {
  return (
    <DialogPrimitive.Content
      className={cn(
        // The scroll padding keeps a focused control clear of the close button.
        "group/overlay flex scroll-pt-13 scroll-pb-3 flex-col overflow-y-auto overscroll-contain outline-none",
        overlayMotion,
        className
      )}
      onFocus={revealFocused}
      onOpenAutoFocus={(event) => {
        onOpenAutoFocus?.(event);
        if (event.currentTarget instanceof HTMLElement)
          openInView(event.currentTarget);
      }}
      onScroll={markScrolled}
      {...props}
    >
      <div className={cn("shrink-0", bodyClassName)}>{children}</div>
      {close}
    </DialogPrimitive.Content>
  );
}

/**
 * The frame every dialog shares: the backdrop, the centred panel and the close
 * button. The panel is never taller than the screen; longer content scrolls
 * inside it. A dialog's own file sets its size and surface with `className`,
 * and its padding and layout with `bodyClassName`. The close button is the
 * panel's only direct `<button>` child, rendered after the body.
 */
function DialogFrame({
  bodyClassName,
  children,
  className,
  closeLabel,
  closePlacement,
  closeSurface,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
  readonly bodyClassName?: string;
  readonly closeLabel: OverlayCloseProps["label"];
  readonly closePlacement?: OverlayCloseProps["placement"];
  readonly closeSurface?: OverlayCloseProps["surface"];
}) {
  return (
    <DialogPrimitive.Portal>
      <OverlayBackdrop />
      <OverlayPanel
        bodyClassName={bodyClassName}
        className={cn(
          "fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          overlayFade,
          className
        )}
        close={
          <OverlayClose
            label={closeLabel}
            placement={closePlacement}
            surface={closeSurface}
          />
        }
        {...props}
      >
        {children}
      </OverlayPanel>
    </DialogPrimitive.Portal>
  );
}

export { DialogFrame, OverlayBackdrop, OverlayClose, OverlayPanel };
