"use client";

import type { ReactNode } from "react";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/shared/components/ui/dialog";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { AdministrationDialogContent } from "./dialog-content";
import { m } from "./i18n";
import { AdministrationAlert } from "./notice";

/** Asks the operator to confirm a destructive action, showing its failure. */
export function ConfirmDialog({
  open,
  onOpenChange,
  trigger,
  title,
  description,
  confirmLabel,
  pending,
  error,
  onConfirm,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trigger: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly pending: boolean;
  readonly error: string | null;
  readonly onConfirm: () => void;
}) {
  const locale = useRouteLocale();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <AdministrationDialogContent locale={locale}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div role="alert">
          {error ? (
            <AdministrationAlert status="error">{error}</AdministrationAlert>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            onClick={() => onOpenChange(false)}
            disabled={pending}
            wrap
          >
            {m.administrationConfirmDialogCancel({}, { locale })}
          </Button>
          <Button type="button" onClick={onConfirm} disabled={pending} wrap>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </AdministrationDialogContent>
    </Dialog>
  );
}
