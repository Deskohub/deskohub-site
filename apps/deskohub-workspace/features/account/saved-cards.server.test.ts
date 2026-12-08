import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Layer } from "effect";
import { fixtureReservationAuthorId as accountId } from "@/shared/testing/workspace-fixtures.test-utils";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import { testSessionProfile } from "./backend/customer-authentication.test-utils";
import { SavedCardError, SavedCardService } from "./backend/saved-card.service";
import type { SavedCardView } from "./contracts";
import { CustomerAccountAccessError } from "./customer-account";
import { loadCustomerSavedCards } from "./saved-cards.server";

type SavedCards = SavedCardService["Service"];

const cards: readonly SavedCardView[] = [
  { contractId: "dhcardcontract0001", circuit: "VISA", suffix: "4242" },
  { contractId: "dhcardcontract0002" },
];

const activeAccount = Layer.mock(CurrentCustomerAccount, {
  requireActive: Effect.succeed({
    accountId,
    email: testEmailAddress("saved-card-holder"),
    deletionRequested: false,
    ...testSessionProfile,
  }),
});

const savedCardsListing = (listCards: SavedCards["listCards"]) =>
  Layer.mock(SavedCardService, { listCards });

describe("loadCustomerSavedCards", () => {
  test("lists the session account's cards", async () => {
    const listCards = mock<SavedCards["listCards"]>(() =>
      Effect.succeed(cards)
    );

    const loaded = await loadCustomerSavedCards(
      savedCardsListing(listCards),
      activeAccount
    );

    expect(loaded).toEqual({ kind: "loaded", cards });
    expect(listCards.mock.calls).toEqual([[accountId]]);
  });

  test("loads an account without cards as an empty list", async () => {
    expect(
      await loadCustomerSavedCards(
        savedCardsListing(() => Effect.succeed([])),
        activeAccount
      )
    ).toEqual({ kind: "loaded", cards: [] });
  });

  test.each([
    [
      "unauthenticated",
      new CustomerAccountAccessError({ reason: "unauthenticated" }),
    ],
    [
      "awaiting deletion",
      new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      }),
    ],
  ])(
    "fails without listing for a session that is %s",
    async (_name, refusal) => {
      const listCards = mock<SavedCards["listCards"]>(() =>
        Effect.succeed(cards)
      );

      const loaded = await loadCustomerSavedCards(
        savedCardsListing(listCards),
        Layer.mock(CurrentCustomerAccount, {
          requireActive: Effect.fail(refusal),
        })
      );

      expect(loaded).toEqual({ kind: "failed" });
      expect(listCards).not.toHaveBeenCalled();
    }
  );

  test("fails when the service can't list the cards", async () => {
    expect(
      await loadCustomerSavedCards(
        savedCardsListing(() =>
          Effect.fail(new SavedCardError({ code: "unavailable" }))
        ),
        activeAccount
      )
    ).toEqual({ kind: "failed" });
  });

  test("fails when listing dies", async () => {
    expect(
      await loadCustomerSavedCards(
        savedCardsListing(() =>
          Effect.die(new Error("Synthetic listing defect"))
        ),
        activeAccount
      )
    ).toEqual({ kind: "failed" });
  });

  test("fails when the service can't be built", async () => {
    expect(
      await loadCustomerSavedCards(
        Layer.effect(
          SavedCardService,
          Effect.die(new Error("Synthetic Nexi configuration failure"))
        ),
        activeAccount
      )
    ).toEqual({ kind: "failed" });
  });
});
