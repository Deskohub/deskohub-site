import { cva } from "class-variance-authority";
import type * as React from "react";
import { FormMessage } from "@/shared/components/ui/form";
import { Input } from "@/shared/components/ui/input";
import { cn } from "@/shared/utils";

const themedInputVariants = cva("bg-surface");

const themedFormMessageVariants = cva("text-xs text-burned-orange-ink");

/**
 * Controls for views that take their palette from the host, such as the
 * agent booking widget, whose `--color-surface` follows the host theme.
 */
function ThemedInput({
  className,
  ...props
}: React.ComponentProps<typeof Input>) {
  return <Input className={cn(themedInputVariants(), className)} {...props} />;
}

/** A field's validation message in the small ink alert style of a themed view. */
function ThemedFormMessage({
  className,
  ...props
}: React.ComponentProps<typeof FormMessage>) {
  return (
    <FormMessage
      className={cn(themedFormMessageVariants(), className)}
      {...props}
    />
  );
}

export { ThemedFormMessage, ThemedInput };
