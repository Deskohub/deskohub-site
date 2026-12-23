import type * as React from "react";
import { cn } from "@/shared/utils";
import { DialogFrame } from "./dialog-frame";

/**
 * Dialog content for a full page shown in place, such as reservation details:
 * wide, edge to edge, scrolling within the viewport, with a raised white close
 * button that stays legible over imagery.
 */
function WideDialogContent({
  className,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogFrame>,
  "closePlacement" | "closeSurface"
>) {
  return (
    <DialogFrame
      className={cn(
        "max-h-[calc(100dvh-2rem)] max-w-5xl overflow-y-auto rounded-2xl border border-navy-blue/10 bg-white shadow-xl",
        className
      )}
      closeSurface="raised"
      {...props}
    />
  );
}

export { WideDialogContent };
