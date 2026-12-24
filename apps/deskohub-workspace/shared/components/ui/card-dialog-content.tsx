import type * as React from "react";
import { DialogFrame } from "./dialog-frame";

/**
 * Dialog content for a child that draws its own card, such as an auth card
 * opened over the page. The dialog adds no surface, padding or shadow of its
 * own and makes the card opaque over the overlay. Use inside `Dialog` from `./dialog`.
 */
function CardDialogContent(
  props: Omit<
    React.ComponentProps<typeof DialogFrame>,
    "bodyClassName" | "className" | "closePlacement" | "closeSurface"
  >
) {
  return (
    <DialogFrame
      bodyClassName="[&>div]:bg-white"
      className="max-w-lg rounded-2xl"
      closePlacement="inset"
      {...props}
    />
  );
}

export { CardDialogContent };
