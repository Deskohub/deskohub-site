import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect } from "effect";
import type { SavedCardView } from "../../saved-cards";
import { peekLinkedCustomerAccount } from "../linked-customer-account";
import { SavedCardContractRepository } from "./saved-card-contract.repository";

/**
 * The saved cards `author` may pay an order with. A shared Pay link proves no
 * account ownership, so only the author's own session sees them, and only as
 * masked. They are read as stored: ordinary checkout never waits for the card
 * provider, and submission checks the chosen contract again under the account
 * lock.
 */
export const listCheckoutSavedCards = Effect.fn(
  "account.listCheckoutSavedCards"
)(function* (author: CustomerAccountId) {
  const { accountId } = yield* peekLinkedCustomerAccount;
  if (accountId !== author) return [];
  const contracts = yield* SavedCardContractRepository;
  const active = yield* contracts.listActiveContracts(accountId);
  return active.map(
    ({ providerContractId, displayCircuit, displaySuffix }): SavedCardView => ({
      contractId: providerContractId,
      ...(displayCircuit && { circuit: displayCircuit }),
      ...(displaySuffix && { suffix: displaySuffix }),
    })
  );
});
