import type * as React from "react";
import { cn } from "@/shared/utils";
import { DialogContent } from "./dialog";

/** A narrow `DialogContent` without padding, for a dialog whose header art runs edge to edge. */
function FlushDialogContent({
  className,
  ...props
}: Omit<React.ComponentProps<typeof DialogContent>, "bodyClassName">) {
  return (
    <DialogContent
      bodyClassName="p-0"
      className={cn("max-w-sm", className)}
      {...props}
    />
  );
}

export { FlushDialogContent };
