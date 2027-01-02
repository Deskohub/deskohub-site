import { isCustomerProfileMissing } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect } from "effect";
import { CustomerProfileService } from "./customer-profile.service";
import { peekLinkedCustomerAccount } from "./linked-customer-account";

/**
 * The profile the current session's account holds now, for a form whose save
 * got an unclear answer: null for an account without a linked customer. The
 * read never links or creates one.
 */
export const readStoredCustomerProfile = peekLinkedCustomerAccount.pipe(
  Effect.flatMap((account) =>
    Effect.flatMap(CustomerProfileService, (profiles) => profiles.load(account))
  ),
  Effect.catchIf(isCustomerProfileMissing, () => Effect.succeed(null)),
  Effect.withSpan("account.readStoredCustomerProfile")
);
