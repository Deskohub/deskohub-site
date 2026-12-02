import type { ComponentProps } from "react";
import { FormCapsLabel } from "@/shared/components/ui/form-caps-label";

export function ReservationFormLabel(
  props: ComponentProps<typeof FormCapsLabel>
) {
  return <FormCapsLabel {...props} />;
}
