import type * as React from "react";
import { cn } from "@/shared/utils";
import { DialogContent } from "./dialog";

/** A narrow `DialogContent` without padding, for a dialog whose header art runs edge to edge. */
function FlushDialogContent({
  className,
  ...props
}: React.ComponentProps<typeof DialogContent>) {
  return (
    <DialogContent
      className={cn("max-w-sm overflow-hidden p-0", className)}
      {...props}
    />
  );
}

export { FlushDialogContent };
