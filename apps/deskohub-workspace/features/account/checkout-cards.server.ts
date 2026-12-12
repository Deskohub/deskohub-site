import "server-only";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { Effect, Layer } from "effect";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import { peekLinkedCustomerAccount } from "./backend/linked-customer-account";
import type { SavedCardView } from "./contracts";
import type { CustomerAccountId } from "./customer-account";

/**
 * A shared Pay link proves no account ownership. Show only the author's
 * masked cards, without making ordinary checkout wait for a provider lookup.
 * Submission checks the chosen contract again under the account lock.
 */
export const loadCheckoutCards = (
  author: CustomerAccountId,
  cards: Layer.Layer<
    SavedCardContractRepository,
    unknown
  > = SavedCardContractRepository.Live,
  account: Layer.Layer<
    CurrentCustomerAccount,
    unknown
  > = CurrentCustomerAccount.Live
): Promise<readonly SavedCardView[]> =>
  Effect.gen(function* () {
    const { accountId } = yield* peekLinkedCustomerAccount;
    if (accountId !== author) return [];
    const repository = yield* SavedCardContractRepository;
    const active = yield* repository.listActiveContracts(accountId);
    return active.map(
      ({ providerContractId, displayCircuit, displaySuffix }) => ({
        contractId: providerContractId,
        ...(displayCircuit && { circuit: displayCircuit }),
        ...(displaySuffix && { suffix: displaySuffix }),
      })
    );
  }).pipe(
    Effect.provide(Layer.merge(cards, account)),
    runWorkspaceEffectOrElse("checkout.saved-cards", {
      boundary: "page",
      failureCode: "checkout.saved-cards",
      orElse: () => [],
    })
  );
