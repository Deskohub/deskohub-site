import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { Effect, Layer } from "effect";
import { testLinkedAccount } from "./backend/account-operations.test-utils";
import {
  peeking,
  testPeekedStandingLabels,
  testPeekedStandings,
} from "./backend/current-customer-account.test-utils";
import { SavedCardError, SavedCardService } from "./backend/saved-card.service";
import type { SavedCardView } from "./contracts";
import { CustomerAccountAccessError } from "./customer-account";
import { loadCustomerSavedCards } from "./saved-cards.server";

type SavedCards = SavedCardService["Service"];

const cards: readonly SavedCardView[] = [
  { contractId: "dhcardcontract0001", circuit: "VISA", suffix: "4242" },
  { contractId: "dhcardcontract0002" },
];

// Reads the standing through `peek` only: resolving or requiring an active
// account dies, failing the load.
const linkedAccount = peeking(testPeekedStandings.linked);

const savedCardsListing = (listCards: SavedCards["listCards"]) =>
  Layer.mock(SavedCardService, { listCards });

describe("loadCustomerSavedCards", () => {
  test("lists the linked account's cards", async () => {
    const listCards = mock<SavedCards["listCards"]>(() =>
      Effect.succeed(cards)
    );

    const loaded = await loadCustomerSavedCards(
      savedCardsListing(listCards),
      linkedAccount
    );

    expect(loaded).toEqual({ kind: "loaded", cards });
    expect(listCards.mock.calls).toEqual([[testLinkedAccount.accountId]]);
  });

  test("loads an account without cards as an empty list", async () => {
    expect(
      await loadCustomerSavedCards(
        savedCardsListing(() => Effect.succeed([])),
        linkedAccount
      )
    ).toEqual({ kind: "loaded", cards: [] });
  });

  test.each(testPeekedStandingLabels.filter((label) => label !== "linked"))(
    "fails without listing for any other standing: %s",
    async (label) => {
      const listCards = mock<SavedCards["listCards"]>(() =>
        Effect.succeed(cards)
      );

      const loaded = await loadCustomerSavedCards(
        savedCardsListing(listCards),
        peeking(testPeekedStandings[label])
      );

      expect(loaded).toEqual({ kind: "failed" });
      expect(listCards).not.toHaveBeenCalled();
    }
  );

  test("fails without listing when the session can't be read", async () => {
    const listCards = mock<SavedCards["listCards"]>(() =>
      Effect.succeed(cards)
    );

    const loaded = await loadCustomerSavedCards(
      savedCardsListing(listCards),
      peeking(new CustomerAccountAccessError({ reason: "unauthenticated" }))
    );

    expect(loaded).toEqual({ kind: "failed" });
    expect(listCards).not.toHaveBeenCalled();
  });

  test("fails when the service can't list the cards", async () => {
    expect(
      await loadCustomerSavedCards(
        savedCardsListing(() =>
          Effect.fail(new SavedCardError({ code: "unavailable" }))
        ),
        linkedAccount
      )
    ).toEqual({ kind: "failed" });
  });

  test("fails when listing dies", async () => {
    expect(
      await loadCustomerSavedCards(
        savedCardsListing(() =>
          Effect.die(new Error("Synthetic listing defect"))
        ),
        linkedAccount
      )
    ).toEqual({ kind: "failed" });
  });

  test("fails when the service can't be built", async () => {
    expect(
      await loadCustomerSavedCards(
        Layer.effect(
          SavedCardService,
          Effect.die(new Error("Synthetic Nexi configuration defect"))
        ),
        linkedAccount
      )
    ).toEqual({ kind: "failed" });
  });
});
