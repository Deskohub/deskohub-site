"use client";

import type * as React from "react";
import { useFormField } from "@/shared/components/ui/form";
import { cn } from "@/shared/utils";

/**
 * A field's validation message in the danger tone, for forms that report
 * errors in red body text instead of the default emphasized message.
 */
function FormDangerMessage({
  className,
  children,
  ref,
  ...props
}: React.HTMLAttributes<HTMLParagraphElement> & {
  ref?: React.Ref<HTMLParagraphElement>;
}) {
  const { error, formMessageId } = useFormField();
  const body = error ? String(error.message) : children;

  // The live region stays mounted so screen readers announce the message when
  // it appears; while empty it leaves the item's flow and gap.
  return (
    <p
      ref={ref}
      id={formMessageId}
      aria-live="polite"
      className={cn("text-sm font-normal text-danger empty:sr-only", className)}
      {...props}
    >
      {body}
    </p>
  );
}

export { FormDangerMessage };
