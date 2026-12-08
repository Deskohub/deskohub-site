import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Data, Effect, Layer } from "effect";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import {
  SavedCardError,
  SavedCardService,
} from "@/features/account/backend/saved-card.service";
import { CustomerAccountAccessError } from "@/features/account/customer-account";
import { m } from "@/features/i18n";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import { fixtureReservationAuthorId as accountId } from "@/shared/testing/workspace-fixtures.test-utils";

const revalidatePath = mock(
  (_path: string, _type?: "layout" | "page") => undefined
);
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidatePath,
  revalidateTag: () => undefined,
  updateTag: () => undefined,
}));

await mockWorkspaceActionRequest();

const en = { locale: "en-US" } as const;
const contractId = "dhcardcontract0001";
const hostedPage = "https://nexi.invalid/hosted/card-verification";

type SavedCards = SavedCardService["Service"];
type Account = CurrentCustomerAccount["Service"];

// The signed-in session each test selects, read only through `requireActive`.
let requireActive: Account["requireActive"];
Object.defineProperty(CurrentCustomerAccount, "Live", {
  get: () =>
    Layer.mock(CurrentCustomerAccount, {
      requireActive: Effect.suspend(() => requireActive),
    }),
});

// The saved-card service the actions build, recording each call.
const startEnrollment = mock<SavedCards["startEnrollment"]>(() =>
  Effect.succeed({ hostedPage })
);
const removeCard = mock<SavedCards["removeCard"]>(() => Effect.void);
const savedCardsLayer = Layer.mock(SavedCardService, {
  startEnrollment: (...args) => Effect.suspend(() => startEnrollment(...args)),
  removeCard: (...args) => Effect.suspend(() => removeCard(...args)),
});
class SyntheticConfigurationError extends Data.TaggedError(
  "SyntheticConfigurationError"
) {}
/** A service whose construction fails, as with an unreadable configuration. */
const unbuildableSavedCards = Layer.effect(
  SavedCardService,
  Effect.fail(new SyntheticConfigurationError())
);
let savedCardsLive: Layer.Layer<SavedCardService, SyntheticConfigurationError> =
  savedCardsLayer;
Object.defineProperty(SavedCardService, "Live", {
  get: () => savedCardsLive,
});

const activeSession = {
  accountId,
  email: testEmailAddress("saved-card-holder"),
  deletionRequested: false,
  ...testSessionProfile,
};
const unauthenticated = new CustomerAccountAccessError({
  reason: "unauthenticated",
});
const deletionRequested = new CustomerAccountAccessError({
  reason: "link-required",
  linkReason: "deletion-requested",
});

const { startSavedCardEnrollment, removeSavedCard } = await import(
  "./saved-card-actions"
);

beforeEach(() => {
  requireActive = Effect.succeed(activeSession);
  savedCardsLive = savedCardsLayer;
  startEnrollment.mockClear();
  startEnrollment.mockImplementation(() => Effect.succeed({ hostedPage }));
  removeCard.mockClear();
  removeCard.mockImplementation(() => Effect.void);
  revalidatePath.mockClear();
});

describe("startSavedCardEnrollment", () => {
  test("starts an enrollment for the session's account in the action locale", async () => {
    const result = await startSavedCardEnrollment({});

    expect(result).toEqual({ data: { hostedPage } });
    expect(startEnrollment.mock.calls).toEqual([[accountId, "en-US"]]);
  });

  test("rejects any input, so the account can't be chosen by the browser", async () => {
    const input = { accountId: "attacker-selected-account" };

    const result = await startSavedCardEnrollment(input);

    expect(result.data).toBeUndefined();
    expect(result.validationErrors).toBeDefined();
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  test.each([
    ["an expired session", unauthenticated, m.accountSessionExpired({}, en)],
    [
      "an account awaiting deletion",
      deletionRequested,
      m.accountDeletionPendingError({}, en),
    ],
  ])(
    "refuses %s without reaching the service",
    async (_name, refusal, message) => {
      requireActive = Effect.fail(refusal);

      const result = await startSavedCardEnrollment({});

      expect(result).toEqual({ serverError: message });
      expect(startEnrollment).not.toHaveBeenCalled();
    }
  );

  test("words a session refusal even when the service can't be built", async () => {
    requireActive = Effect.fail(unauthenticated);
    savedCardsLive = unbuildableSavedCards;

    const result = await startSavedCardEnrollment({});

    expect(result).toEqual({
      serverError: m.accountSessionExpired({}, en),
    });
  });

  test.each([
    ["enrollment_limit", m.accountSavedCardEnrollmentLimit({}, en)],
    ["card_failed", m.accountSavedCardFlowFailed({}, en)],
    ["unavailable", m.accountSavedCardGenericError({}, en)],
    ["enrollment_unresolved", m.accountSavedCardGenericError({}, en)],
  ] as const)("words a %s failure", async (code, message) => {
    startEnrollment.mockImplementation(() =>
      Effect.fail(new SavedCardError({ code }))
    );

    const result = await startSavedCardEnrollment({});

    expect(result).toEqual({ serverError: message });
  });

  test("falls back to the generic failure when the service can't be built", async () => {
    savedCardsLive = unbuildableSavedCards;

    const result = await startSavedCardEnrollment({});

    expect(result).toEqual({
      serverError: m.accountSavedCardGenericError({}, en),
    });
  });
});

describe("removeSavedCard", () => {
  test("removes the session account's card and revalidates the account pages", async () => {
    const result = await removeSavedCard({ contractId });

    expect(result).toEqual({ data: { status: "removed" } });
    expect(removeCard.mock.calls).toEqual([[accountId, contractId]]);
    expect(revalidatePath.mock.calls).toEqual([["/en-US/account", "layout"]]);
  });

  test.each([
    ["an account id", { contractId, accountId: "attacker-selected-account" }],
    ["an empty contract id", { contractId: "" }],
    ["an overlong contract id", { contractId: `${contractId}9` }],
  ])(
    "rejects input with %s before reaching the service",
    async (_name, input) => {
      const result = await removeSavedCard(input);

      expect(result.data).toBeUndefined();
      expect(result.validationErrors).toBeDefined();
      expect(removeCard).not.toHaveBeenCalled();
      expect(revalidatePath).not.toHaveBeenCalled();
    }
  );

  test.each([
    ["an expired session", unauthenticated, m.accountSessionExpired({}, en)],
    [
      "an account awaiting deletion",
      deletionRequested,
      m.accountDeletionPendingError({}, en),
    ],
  ])(
    "refuses %s without reaching the service",
    async (_name, refusal, message) => {
      requireActive = Effect.fail(refusal);

      const result = await removeSavedCard({ contractId });

      expect(result).toEqual({ serverError: message });
      expect(removeCard).not.toHaveBeenCalled();
      expect(revalidatePath).not.toHaveBeenCalled();
    }
  );

  test("words a session refusal even when the service can't be built", async () => {
    requireActive = Effect.fail(deletionRequested);
    savedCardsLive = unbuildableSavedCards;

    const result = await removeSavedCard({ contractId });

    expect(result).toEqual({
      serverError: m.accountDeletionPendingError({}, en),
    });
  });

  test.each([
    ["unavailable", m.accountSavedCardRemovalRetry({}, en)],
    ["card_failed", m.accountSavedCardRemovalFailed({}, en)],
    ["enrollment_limit", m.accountSavedCardRemovalFailed({}, en)],
    ["enrollment_unresolved", m.accountSavedCardRemovalFailed({}, en)],
  ] as const)(
    "words a %s failure without revalidating",
    async (code, message) => {
      removeCard.mockImplementation(() =>
        Effect.fail(new SavedCardError({ code }))
      );

      const result = await removeSavedCard({ contractId });

      expect(result).toEqual({ serverError: message });
      expect(revalidatePath).not.toHaveBeenCalled();
    }
  );

  test("falls back to the removal failure when the service can't be built", async () => {
    savedCardsLive = unbuildableSavedCards;

    const result = await removeSavedCard({ contractId });

    expect(result).toEqual({
      serverError: m.accountSavedCardRemovalFailed({}, en),
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
