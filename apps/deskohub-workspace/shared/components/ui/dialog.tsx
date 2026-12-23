"use client";

import * as m from "@deskohub/i18n/paraglide/messages";
import { baseLocale, type Locale } from "@deskohub/i18n/paraglide/runtime";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import type * as React from "react";
import { cn } from "@/shared/utils";
import { DialogFrame } from "./dialog-frame";
import { withButtonLoading } from "./slotted-button-loading";

const Dialog = DialogPrimitive.Root;
const DialogTrigger = withButtonLoading(DialogPrimitive.Trigger);
const DialogClose = withButtonLoading(DialogPrimitive.Close);

function DialogContent({
  bodyClassName,
  className,
  locale = baseLocale,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
  /** Overrides the 24px padding, or lays out the content. */
  readonly bodyClassName?: string;
  readonly locale?: Locale;
}) {
  return (
    <DialogFrame
      bodyClassName={cn("p-6", bodyClassName)}
      className={cn(
        "max-w-md rounded-2xl border border-navy-blue/10 bg-white shadow-xl",
        className
      )}
      closeLabel={m.closeDialogLabel({}, { locale })}
      {...props}
    />
  );
}

function DialogHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("grid gap-2", className)} {...props} />;
}

/**
 * The dialog's actions, stacked on a phone and otherwise in a row. A long row
 * runs into the dialog's left padding; one wider than the dialog, such as with
 * enlarged text, stacks again and wraps its labels rather than being cut off.
 */
function DialogFooter({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "mt-6 flex flex-col-reverse gap-2 *:h-auto *:max-w-full *:whitespace-normal *:py-2 sm:-ml-6 sm:flex-row sm:flex-wrap-reverse sm:justify-end",
        className
      )}
      {...props}
    />
  );
}

function DialogTitle({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      className={cn("wrap-anywhere pr-7 text-xl text-navy-blue", className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      className={cn(
        "wrap-anywhere text-sm leading-6 text-navy-blue/65",
        className
      )}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
};
