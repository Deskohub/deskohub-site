import "@/shared/testing/workspace-test-env";
import { describe, expect, mock, test } from "bun:test";
import {
  NexiContractIdSchema,
  NexiCustomerReferenceSchema,
} from "@deskohub/nexi";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { Effect, Layer } from "effect";
import { testLinkedAccount } from "./backend/account-operations.test-utils";
import {
  peeking,
  testPeekedStandings,
} from "./backend/current-customer-account.test-utils";
import { loadCheckoutCards } from "./backend/saved-card.service";
import { customerAccountIdSchema } from "./customer-account";

describe("saved cards on a reservation Pay link", () => {
  const author = testLinkedAccount.accountId;
  const linked = peeking(testPeekedStandings.linked);

  test("returns only the contract selection and masked display fields", async () => {
    const cards = Layer.mock(SavedCardContractRepository, {
      listActiveContracts: (customerAccountId) =>
        Effect.succeed([
          {
            customerAccountId,
            state: "active",
            id: "row",
            providerContractId: NexiContractIdSchema.make("dhcard1234"),
            providerCustomerId: NexiCustomerReferenceSchema.make("customer"),
            displayCircuit: "VISA",
            displaySuffix: "1234",
            createdAt: Temporal.Now.instant(),
            updatedAt: Temporal.Now.instant(),
          },
        ]),
    });
    expect(await loadCheckoutCards(author, cards, linked)).toEqual([
      { contractId: "dhcard1234", circuit: "VISA", suffix: "1234" },
    ]);
  });

  test("a shared link never loads cards for another account or a signed-out visitor", async () => {
    const listActiveContracts = mock(() => Effect.succeed([]));
    const cards = Layer.mock(SavedCardContractRepository, {
      listActiveContracts,
    });
    expect(
      await loadCheckoutCards(
        customerAccountIdSchema.make("other"),
        cards,
        linked
      )
    ).toEqual([]);
    expect(
      await loadCheckoutCards(
        author,
        cards,
        peeking(testPeekedStandings["signed out"])
      )
    ).toEqual([]);
    expect(listActiveContracts).not.toHaveBeenCalled();
  });

  test("ordinary checkout remains available after a failed lookup", async () => {
    const cards = Layer.mock(SavedCardContractRepository, {
      listActiveContracts: () => Effect.die("listing unavailable"),
    });
    expect(await loadCheckoutCards(author, cards, linked)).toEqual([]);
  });
});
