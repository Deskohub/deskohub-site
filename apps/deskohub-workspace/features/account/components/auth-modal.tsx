"use client";

import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { type Locale, m } from "@/features/i18n";
import { CardDialogContent } from "@/shared/components/ui/card-dialog-content";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";

/**
 * An auth page opened over the current page by a client navigation, such as
 * the header's sign-in. The card inside is the dialog's surface; closing
 * goes back to the page underneath. A document load of the same URL renders
 * the full page instead.
 */
export function AuthModal({
  children,
  description,
  locale,
  title,
}: {
  readonly children: ReactNode;
  readonly description: string;
  readonly locale: Locale;
  readonly title: string;
}) {
  const router = useRouter();

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) router.back();
      }}
      open
    >
      <CardDialogContent
        aria-describedby="auth-modal-description"
        closeLabel={m.closeDialogLabel({}, { locale })}
      >
        {/* The card shows its own heading, so the dialog's label isn't one. */}
        <DialogHeader className="sr-only">
          <DialogTitle asChild>
            <p>{title}</p>
          </DialogTitle>
          <DialogDescription id="auth-modal-description">
            {description}
          </DialogDescription>
        </DialogHeader>
        {children}
      </CardDialogContent>
    </Dialog>
  );
}
