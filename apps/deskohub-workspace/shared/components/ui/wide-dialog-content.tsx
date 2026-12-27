import type * as React from "react";
import { cn } from "@/shared/utils";
import { DialogFrame } from "./dialog-frame";

/**
 * Dialog content for a full page shown in place, such as reservation details:
 * wide and edge to edge, with a raised white close button that stays legible
 * over imagery.
 */
function WideDialogContent({
  className,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogFrame>,
  "bodyClassName" | "closePlacement" | "closeSurface"
>) {
  return (
    <DialogFrame
      className={cn(
        "max-w-5xl rounded-2xl border border-navy-blue/10 bg-white shadow-xl",
        className
      )}
      closeSurface="raised"
      {...props}
    />
  );
}

export { WideDialogContent };
