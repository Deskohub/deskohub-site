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
import {
  fixtureReservationAuthorId as accountId,
  syntheticDotyposCustomerId,
} from "@/shared/testing/workspace-fixtures.test-utils";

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
type Standing = Effect.Success<Account["peek"]>;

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

// The account standing each test selects, read only through `peek`: the
// actions never claim or resolve a link.
let peek: Account["peek"];
const resolve = mock(() => Effect.die("Saved cards never resolve the link"));
Object.defineProperty(CurrentCustomerAccount, "Live", {
  get: () =>
    Layer.mock(CurrentCustomerAccount, {
      peek: Effect.suspend(() => peek),
      resolve: Effect.suspend(resolve),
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
/** A service whose construction fails with a typed error. */
const unbuildableSavedCards = Layer.effect(
  SavedCardService,
  Effect.fail(new SyntheticConfigurationError())
);
/** A service whose construction dies, as invalid Nexi settings do. */
const misconfiguredSavedCards = Layer.effect(
  SavedCardService,
  Effect.die(new Error("Synthetic Nexi configuration defect"))
);
let savedCardsLive: Layer.Layer<SavedCardService, SyntheticConfigurationError> =
  savedCardsLayer;
Object.defineProperty(SavedCardService, "Live", {
  get: () => savedCardsLive,
});

/** Every standing the actions refuse, with the copy each refusal shows. */
const refusals = [
  [
    "a signed-out session",
    Effect.succeed({ kind: "signed-out" }),
    m.accountSessionExpired({}, en),
  ],
  [
    "an unreadable session",
    Effect.fail(new CustomerAccountAccessError({ reason: "unauthenticated" })),
    m.accountSessionExpired({}, en),
  ],
  [
    "an unverified email",
    Effect.succeed({ kind: "unverified" }),
    m.accountProfileError({}, en),
  ],
  [
    "an account awaiting deletion",
    Effect.succeed({
      kind: "deletion-pending",
      session,
      reviewMarker: "absent",
    }),
    m.accountDeletionPendingError({}, en),
  ],
  [
    "a review account",
    Effect.succeed({ kind: "review", session }),
    m.accountProfileError({}, en),
  ],
  [
    "a linked account whose review marker couldn't be read",
    Effect.succeed(linked("unreadable")),
    m.accountProfileError({}, en),
  ],
  [
    "an account without a stored link",
    Effect.succeed({ kind: "unlinked", session, reviewMarker: "absent" }),
    m.accountProfileError({}, en),
  ],
  [
    "an unavailable account",
    Effect.succeed({
      kind: "unavailable",
      failure: new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      }),
      session,
      reviewMarker: "absent",
    }),
    m.accountDeletionPendingError({}, en),
  ],
] satisfies ReadonlyArray<readonly [string, Account["peek"], string]>;

/** Defects the action boundary words as unexpected, never as a card failure. */
const defects = [
  ["the service dies while building", { layer: misconfiguredSavedCards }],
  ["the service call dies", { dies: true }],
] as const;

const { startSavedCardEnrollment, removeSavedCard } = await import(
  "./saved-card-actions"
);

beforeEach(() => {
  peek = Effect.succeed(linked());
  resolve.mockClear();
  savedCardsLive = savedCardsLayer;
  startEnrollment.mockClear();
  startEnrollment.mockImplementation(() => Effect.succeed({ hostedPage }));
  removeCard.mockClear();
  removeCard.mockImplementation(() => Effect.void);
  revalidatePath.mockClear();
});

describe("startSavedCardEnrollment", () => {
  test("starts an enrollment for the linked account in the action locale", async () => {
    const result = await startSavedCardEnrollment({});

    expect(result).toEqual({ data: { hostedPage } });
    expect(startEnrollment.mock.calls).toEqual([[accountId, "en-US"]]);
    expect(resolve).not.toHaveBeenCalled();
  });

  test("ignores its input, so the browser can't choose the account", async () => {
    const input = { accountId: "attacker-selected-account" };

    const result = await startSavedCardEnrollment(input);

    expect(result).toEqual({ data: { hostedPage } });
    expect(startEnrollment.mock.calls).toEqual([[accountId, "en-US"]]);
  });

  test.each(refusals)(
    "refuses %s without reaching the service",
    async (_name, standing, message) => {
      peek = standing;

      const result = await startSavedCardEnrollment({});

      expect(result).toEqual({ serverError: message });
      expect(startEnrollment).not.toHaveBeenCalled();
    }
  );

  test("words a refused account even when the service can't be built", async () => {
    peek = Effect.succeed({ kind: "signed-out" });
    savedCardsLive = misconfiguredSavedCards;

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

  test("falls back to the generic failure when the service fails to build", async () => {
    savedCardsLive = unbuildableSavedCards;

    const result = await startSavedCardEnrollment({});

    expect(result).toEqual({
      serverError: m.accountSavedCardGenericError({}, en),
    });
  });

  test.each(defects)(
    "reports an unexpected failure when %s",
    async (_name, defect) => {
      if ("layer" in defect) savedCardsLive = defect.layer;
      else {
        startEnrollment.mockImplementation(() =>
          Effect.die(new Error("Synthetic enrollment defect"))
        );
      }

      const result = await startSavedCardEnrollment({});

      expect(result).toEqual({
        serverError: m.actionFailedUnexpectedly({}, en),
      });
    }
  );
});

describe("removeSavedCard", () => {
  test("removes the linked account's card and revalidates the account pages", async () => {
    const result = await removeSavedCard({ contractId });

    expect(result).toEqual({ data: { status: "removed" } });
    expect(removeCard.mock.calls).toEqual([[accountId, contractId]]);
    expect(revalidatePath.mock.calls).toEqual([["/en-US/account", "layout"]]);
    expect(resolve).not.toHaveBeenCalled();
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

  test.each(refusals)(
    "refuses %s without reaching the service",
    async (_name, standing, message) => {
      peek = standing;

      const result = await removeSavedCard({ contractId });

      expect(result).toEqual({ serverError: message });
      expect(removeCard).not.toHaveBeenCalled();
      expect(revalidatePath).not.toHaveBeenCalled();
    }
  );

  test("words a refused account even when the service can't be built", async () => {
    peek = Effect.succeed({
      kind: "deletion-pending",
      session,
      reviewMarker: "absent",
    });
    savedCardsLive = misconfiguredSavedCards;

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

  test("falls back to the removal failure when the service fails to build", async () => {
    savedCardsLive = unbuildableSavedCards;

    const result = await removeSavedCard({ contractId });

    expect(result).toEqual({
      serverError: m.accountSavedCardRemovalFailed({}, en),
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test.each(defects)(
    "reports an unexpected failure when %s",
    async (_name, defect) => {
      if ("layer" in defect) savedCardsLive = defect.layer;
      else {
        removeCard.mockImplementation(() =>
          Effect.die(new Error("Synthetic removal defect"))
        );
      }

      const result = await removeSavedCard({ contractId });

      expect(result).toEqual({
        serverError: m.actionFailedUnexpectedly({}, en),
      });
      expect(revalidatePath).not.toHaveBeenCalled();
    }
  );
});
