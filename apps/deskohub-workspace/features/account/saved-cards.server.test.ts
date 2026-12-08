import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Layer } from "effect";
import {
  fixtureReservationAuthorId as accountId,
  syntheticDotyposCustomerId,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import { testSessionProfile } from "./backend/customer-authentication.test-utils";
import { SavedCardError, SavedCardService } from "./backend/saved-card.service";
import type { SavedCardView } from "./contracts";
import { CustomerAccountAccessError } from "./customer-account";
import { loadCustomerSavedCards } from "./saved-cards.server";

type SavedCards = SavedCardService["Service"];
type Account = CurrentCustomerAccount["Service"];
type Standing = Effect.Success<Account["peek"]>;

const cards: readonly SavedCardView[] = [
  { contractId: "dhcardcontract0001", circuit: "VISA", suffix: "4242" },
  { contractId: "dhcardcontract0002" },
];

const session = {
  accountId,
  email: testEmailAddress("saved-card-holder"),
  deletionRequested: false,
  ...testSessionProfile,
};
const linked = (
  reviewMarker: "absent" | "unreadable" = "absent"
): Standing => ({
  kind: "linked",
  account: { accountId, dotyposCustomerId: syntheticDotyposCustomerId() },
  autoLinked: false,
  session,
  reviewMarker,
});

/** The account standing from its stored link; resolving it is never needed. */
const accountPeeking = (peek: Account["peek"]) =>
  Layer.mock(CurrentCustomerAccount, {
    peek,
    resolve: Effect.die("Saved cards never resolve the link"),
  });
const linkedAccount = accountPeeking(Effect.succeed(linked()));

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
    expect(listCards.mock.calls).toEqual([[accountId]]);
  });

  test("loads an account without cards as an empty list", async () => {
    expect(
      await loadCustomerSavedCards(
        savedCardsListing(() => Effect.succeed([])),
        linkedAccount
      )
    ).toEqual({ kind: "loaded", cards: [] });
  });

  test.each([
    ["a signed-out session", Effect.succeed({ kind: "signed-out" })],
    [
      "an unreadable session",
      Effect.fail(
        new CustomerAccountAccessError({ reason: "unauthenticated" })
      ),
    ],
    [
      "an account awaiting deletion",
      Effect.succeed({
        kind: "deletion-pending",
        session,
        reviewMarker: "absent",
      }),
    ],
    ["a review account", Effect.succeed({ kind: "review", session })],
    [
      "a linked account whose review marker couldn't be read",
      Effect.succeed(linked("unreadable")),
    ],
    [
      "an account without a stored link",
      Effect.succeed({ kind: "unlinked", session, reviewMarker: "absent" }),
    ],
  ] satisfies ReadonlyArray<readonly [string, Account["peek"]]>)(
    "fails without listing for %s",
    async (_name, peek) => {
      const listCards = mock<SavedCards["listCards"]>(() =>
        Effect.succeed(cards)
      );

      const loaded = await loadCustomerSavedCards(
        savedCardsListing(listCards),
        accountPeeking(peek)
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
