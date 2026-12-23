import type * as React from "react";
import { DialogFrame } from "./dialog-frame";

/**
 * Dialog content for a child that draws its own card, such as an auth card
 * opened over the page. The dialog adds no surface, padding or shadow of its
 * own, scrolls when the card is taller than the viewport, and makes the card
 * opaque over the overlay. Use inside `Dialog` from `./dialog`.
 */
function CardDialogContent(
  props: Omit<
    React.ComponentProps<typeof DialogFrame>,
    "className" | "closePlacement" | "closeSurface"
  >
) {
  return (
    <DialogFrame
      className="max-h-[calc(100dvh-2rem)] max-w-lg overflow-y-auto rounded-2xl [&>div]:bg-white"
      closePlacement="inset"
      {...props}
    />
  );
}

export { CardDialogContent };
