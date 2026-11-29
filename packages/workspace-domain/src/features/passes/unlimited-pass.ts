import { Schema } from "effect";
import type { PlainDate } from "../../shared/utils/temporal";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import { workspaceProductMonitorOptions } from "../checkout/product-catalog";
import { getCurrentWorkspaceDate } from "../reservation/reservation-date";
import { getWorkspaceAvailabilityRange } from "../reservation/workspace-availability";
import type { PassStatus } from "./pass";

export const periodFields = { startDate: plainDateStringSchema };

export const unlimitedPassSelectionSchema = Schema.Union([
  Schema.Struct({
    ...periodFields,
    tier: Schema.Literal("open-space"),
    coffee: Schema.Boolean,
  }),
  Schema.Struct({ ...periodFields, tier: Schema.Literal("reserved-desk") }),
  Schema.Struct({
    ...periodFields,
    tier: Schema.Literal("reserved-desk-workstation"),
    monitorOption: Schema.Literals(workspaceProductMonitorOptions),
  }),
]);

export function isUnlimitedPassRenewalEligible(
  pass: { status: PassStatus; validUntil: PlainDate },
  now: Temporal.Instant
) {
  if (
    pass.status !== "active" &&
    pass.status !== "expired" &&
    pass.status !== "cancelled" &&
    pass.status !== "withdrawn"
  )
    return false;

  const today = getCurrentWorkspaceDate(now).toString();
  return (
    Temporal.PlainDate.compare(pass.validUntil, today) >= 0 &&
    Temporal.PlainDate.compare(
      pass.validUntil,
      getWorkspaceAvailabilityRange(today).to
    ) <= 0
  );
}
