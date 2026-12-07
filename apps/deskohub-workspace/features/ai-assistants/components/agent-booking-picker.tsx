"use client";

import { type MouseEvent, type ReactNode, useId, useState } from "react";
import type { Locale } from "@/features/i18n";
import { Dialog } from "@/shared/components/ui/dialog";
import {
  PaperDialogContent,
  PaperSheetContent,
} from "@/shared/components/ui/paper-surfaces";
import { Sheet } from "@/shared/components/ui/sheet";
import { AgentBookingPickerContent } from "./agent-booking-picker-content";

/** Below Tailwind's `sm` breakpoint the picker opens as a bottom sheet. */
const phoneMedia = "(width < 40rem)";

type PickerLayout = "dialog" | "sheet";

/** What every opener of the picker spreads onto its button. */
export type AgentBookingPickerOpener = {
  readonly "aria-expanded": boolean;
  readonly "aria-haspopup": "dialog";
  readonly "data-agent-booking-opener": string;
  readonly onClick: (event: MouseEvent<HTMLElement>) => void;
};

/**
 * Opens the agent booking picker from the buttons `children` renders: a
 * dialog on wider screens and a bottom sheet on phones. The layout is chosen
 * when it opens and kept until it has closed, so a resize never swaps it
 * mid-way. Closing returns focus to the opener used, or to another opener
 * when a resize has hidden that one.
 */
export function AgentBookingPicker({
  children,
  locale,
}: {
  children: (opener: AgentBookingPickerOpener) => ReactNode;
  locale: Locale;
}) {
  const [open, setOpen] = useState(false);
  const [layout, setLayout] = useState<PickerLayout>("dialog");
  const [usedOpener, setUsedOpener] = useState<HTMLElement | null>(null);
  const openerId = useId();

  const contentProps = {
    "aria-describedby": undefined,
    locale,
    // Without a Radix trigger, focus goes back to an opener by hand.
    onCloseAutoFocus: (event: Event) => {
      event.preventDefault();
      const openers = document.querySelectorAll<HTMLElement>(
        `[data-agent-booking-opener="${CSS.escape(openerId)}"]`
      );
      [usedOpener, ...openers]
        .find((opener) => opener?.isConnected && isShown(opener))
        ?.focus();
    },
  };

  return (
    <>
      {children({
        "aria-expanded": open,
        "aria-haspopup": "dialog",
        "data-agent-booking-opener": openerId,
        onClick: (event) => {
          setUsedOpener(event.currentTarget);
          setLayout(window.matchMedia(phoneMedia).matches ? "sheet" : "dialog");
          setOpen(true);
        },
      })}
      {
        {
          dialog: (
            <Dialog onOpenChange={setOpen} open={open}>
              <PaperDialogContent {...contentProps} className="max-w-xl">
                <AgentBookingPickerContent locale={locale} />
              </PaperDialogContent>
            </Dialog>
          ),
          sheet: (
            <Sheet onOpenChange={setOpen} open={open}>
              <PaperSheetContent
                {...contentProps}
                onSwipeDismiss={() => setOpen(false)}
                side="bottom"
              >
                <AgentBookingPickerContent locale={locale} />
              </PaperSheetContent>
            </Sheet>
          ),
        }[layout]
      }
    </>
  );
}

/** Whether the element is rendered, so focus can land on it. */
const isShown = (element: HTMLElement) =>
  element.checkVisibility?.() ?? element.getClientRects().length > 0;
