import type * as React from "react";
import { cn } from "@/shared/utils";
import { FormMessage } from "./form";
import { Input } from "./input";

/**
 * Controls for views that take their palette from the host, such as the
 * agent booking widget, whose `--color-surface` follows the host theme.
 */
function ThemedInput({ className, ...props }: React.ComponentProps<typeof Input>) {
  return <Input className={cn("bg-surface", className)} {...props} />;
}

/** A field's validation message in the small ink alert style of a themed view. */
function ThemedFormMessage({
  className,
  ...props
}: React.ComponentProps<typeof FormMessage>) {
  return (
    <FormMessage
      className={cn("text-xs text-burned-orange-ink", className)}
      {...props}
    />
  );
}

export { ThemedFormMessage, ThemedInput };
