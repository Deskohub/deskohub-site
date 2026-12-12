import { randomBytes } from "node:crypto";
import {
  NexiContractFrequencyDaysSchema,
  NexiContractIdSchema,
  type NexiScheduledContractEnrollment,
} from "@deskohub/nexi";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { unlimitedPassDays } from "@deskohub/workspace-domain/features/passes/pass-offer";
import { getSavedCardCustomerReference } from "../../account/backend/saved-card/saved-card-customer-reference";

/** Nexi's hosted page requires an expiry even for an open-ended agreement.
 * This is a gateway ceiling only. The authorization controls when billing ends.
 */
export const newUnlimitedRenewalContract = (
  accountId: CustomerAccountId,
  purpose: "initial" | "replacement"
): NexiScheduledContractEnrollment => ({
  purpose,
  contractId: NexiContractIdSchema.make(`ur${randomBytes(8).toString("hex")}`),
  customerReference: getSavedCardCustomerReference(accountId),
  contractFrequencyDays:
    NexiContractFrequencyDaysSchema.make(unlimitedPassDays),
  contractExpiryDate: "2099-12-31",
});
