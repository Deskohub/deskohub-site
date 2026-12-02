"use client";

import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { type Locale, m } from "@/features/i18n";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import { WideDialogContent } from "@/shared/components/ui/wide-dialog-content";

export function ReservationDetailsModal({
  children,
  locale,
}: {
  readonly children: ReactNode;
  readonly locale: Locale;
}) {
  const router = useRouter();

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) router.back();
      }}
      open
    >
      <WideDialogContent
        aria-describedby="reservation-details-modal-description"
        closeLabel={m.closeDialogLabel({}, { locale })}
        // Open on the close button, not on the first action in the summary
        // (its withdrawal link).
        onOpenAutoFocus={(event) => {
          const close =
            event.currentTarget instanceof HTMLElement
              ? event.currentTarget.querySelector<HTMLElement>(
                  ":scope > button"
                )
              : null;
          if (!close) return;
          event.preventDefault();
          close.focus();
        }}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>
            {m.checkoutStatusSummaryTitle({}, { locale })}
          </DialogTitle>
          <DialogDescription id="reservation-details-modal-description">
            {m.checkoutStatusMetadataDescription({}, { locale })}
          </DialogDescription>
        </DialogHeader>
        {children}
      </WideDialogContent>
    </Dialog>
  );
}
