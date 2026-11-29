import type { unlimitedPassSelectionSchema } from "@deskohub/workspace-domain/features/passes/unlimited-pass";

export { unlimitedPassSelectionSchema } from "@deskohub/workspace-domain/features/passes/unlimited-pass";

import { getLastConsumerWithdrawalDate } from "@/features/legal/early-performance";
import type { ReservationBillingSelection } from "@/features/reservation/reservation-billing";
import { type PlainDate, plainDateStringSchema } from "@/shared/utils/temporal";
import { unlimitedPassDays } from "./pass-offer";

export type UnlimitedPassSelection = typeof unlimitedPassSelectionSchema.Type;

export {
  getUnlimitedPassEndDate,
  getUnlimitedPassWithdrawal,
  isUnlimitedPassRenewalEligible,
} from "@deskohub/workspace-domain/features/passes/unlimited-pass";

export function unlimitedPassRequiresEarlyStart(
  startDate: PlainDate,
  agreedOn: Temporal.PlainDate,
  purpose: ReservationBillingSelection["purpose"] = "personal"
) {
  return (
    purpose === "personal" &&
    Temporal.PlainDate.compare(
      startDate,
      getLastConsumerWithdrawalDate(agreedOn)
    ) <= 0
  );
}

