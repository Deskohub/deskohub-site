import type { ComponentProps } from "react";
import { DialogContent } from "@/shared/components/ui/dialog";

/**
 * A staff dialog's panel. Its padding doesn't grow with enlarged text, and
 * long words break, so a phone keeps room for the text and nothing is cut off.
 */
export function AdministrationDialogContent(
  props: Omit<ComponentProps<typeof DialogContent>, "bodyClassName">
) {
  return <DialogContent bodyClassName="wrap-anywhere p-[24px]" {...props} />;
}
