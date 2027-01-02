import "@/shared/testing/workspace-test-env";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { NexiContractIdSchema, NexiOrderIdSchema } from "@deskohub/nexi";
import { previewServiceOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import { Data, Effect, Layer } from "effect";
import { testLinkedAccount } from "@/features/account/backend/account-operations.test-utils";
import { SavedPaymentMethodsReleaseGate } from "@/features/account/backend/account-release-gates";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import {
  type PeekedStanding,
  peeking,
  type TestPeekedStandingLabel,
  testPeekedStandingLabels,
  testPeekedStandings,
} from "@/features/account/backend/current-customer-account.test-utils";
import {
  SavedCardError,
  SavedCardService,
} from "@/features/account/backend/saved-card.service";
import { CustomerAccountAccessError } from "@/features/account/customer-account";
import { getAccountPath } from "@/features/account/routes";
import { m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import { openScopedSession } from "@/shared/rpc/preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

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

const request = await mockWorkspaceActionRequest();

const en = { locale: "en-US" } as const;
const { accountId } = testLinkedAccount;
const contractId = NexiContractIdSchema.make("dhcardcontract0001");
const hostedPage = "https://nexi.invalid/hosted/card-verification";
const renewalOrderId = orderIdSchema.make(crypto.randomUUID());
const replacementOrderId = NexiOrderIdSchema.make("dhswap-test-order");

type SavedCards = SavedCardService["Service"];

// The account standing each test selects. The actions read it through `peek`
// only: resolving or requiring an active account dies, failing the test.
let standing: PeekedStanding | CustomerAccountAccessError =
  testPeekedStandings.linked;
let accountLiveReads = 0;
let accountLayerBuilds = 0;
let accountLayerOverride: Layer.Layer<CurrentCustomerAccount> | undefined;
void Object.defineProperty(CurrentCustomerAccount, "Live", {
  configurable: true,
  get: () => {
    accountLiveReads += 1;
    return Layer.unwrap(
      Effect.sync(() => {
        accountLayerBuilds += 1;
        return accountLayerOverride ?? peeking(standing);
      })
    );
  },
});

// The saved-card service the actions build, recording each call.
const startEnrollment = mock<SavedCards["startEnrollment"]>(() =>
  Effect.succeed({ hostedPage, orderId: replacementOrderId })
);
const verifyEnrollment = mock<SavedCards["verifyEnrollment"]>(() =>
  Effect.succeed("confirmed")
);
const removeCard = mock<SavedCards["removeCard"]>(() => Effect.void);
const savedCardsLayer = Layer.mock(SavedCardService, {
  startEnrollment: (...args) => Effect.suspend(() => startEnrollment(...args)),
  verifyEnrollment: (...args) =>
    Effect.suspend(() => verifyEnrollment(...args)),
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
let savedCardLiveReads = 0;
let savedCardLayerBuilds = 0;
void Object.defineProperty(SavedCardService, "Live", {
  configurable: true,
  get: () => {
    savedCardLiveReads += 1;
    return Layer.unwrap(
      Effect.sync(() => {
        savedCardLayerBuilds += 1;
        return savedCardsLive;
      })
    );
  },
});

/**
 * Each standing's outcome: only a linked account whose review marker reads
 * absent is admitted; every other standing is refused with its copy.
 */
const admission = {
  "signed out": m.accountSessionExpired({}, en),
  unverified: m.accountUnavailableDescription({}, en),
  "awaiting deletion": m.accountDeletionPendingError({}, en),
  "awaiting deletion, review marker present": m.accountDeletionPendingError(
    {},
    en
  ),
  "awaiting deletion, review marker unreadable": m.accountDeletionPendingError(
    {},
    en
  ),
  "review account": m.accountUnavailableDescription({}, en),
  unlinked: m.accountUnavailableDescription({}, en),
  "unlinked, review marker unreadable": m.accountUnavailableDescription({}, en),
  linked: "admitted",
  "linked, review marker unreadable": m.accountUnavailableDescription({}, en),
  "link unavailable": m.accountUnavailableDescription({}, en),
} satisfies Record<TestPeekedStandingLabel, string>;

/** Defects the action boundary words as unexpected, never as a card failure. */
const defects = [
  ["the service dies while building", { layer: misconfiguredSavedCards }],
  ["the service call dies", { dies: true }],
] as const;

let enabled = true;
let gateEvaluations = 0;
const gates = await import("./server/account-release-gates.server");
mock.module("./server/account-release-gates.server", () => ({
  ...gates,
  SavedPaymentMethodsReleaseGateRequest:
    SavedPaymentMethodsReleaseGate.fromEvaluation(
      Effect.sync(() => {
        gateEvaluations += 1;
        return enabled;
      })
    ),
}));
const {
  replaceUnlimitedRenewalCard,
  startSavedCardEnrollment,
  verifyUnlimitedRenewalCardReplacement,
  removeSavedCard,
} = await import("./saved-card-actions");

const previewDisposables: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(previewDisposables.splice(0).map((dispose) => dispose()));
});

beforeEach(() => {
  enabled = true;
  gateEvaluations = 0;
  accountLiveReads = 0;
  accountLayerBuilds = 0;
  accountLayerOverride = undefined;
  savedCardLiveReads = 0;
  savedCardLayerBuilds = 0;
  request.reset();
  standing = testPeekedStandings.linked;
  savedCardsLive = savedCardsLayer;
  startEnrollment.mockClear();
  verifyEnrollment.mockClear();
  startEnrollment.mockImplementation(() =>
    Effect.succeed({ hostedPage, orderId: replacementOrderId })
  );
  removeCard.mockClear();
  removeCard.mockImplementation(() => Effect.void);
  revalidatePath.mockClear();
});

test("disabled saved cards refuse both actions before contacting Nexi", async () => {
  enabled = false;
  expect((await startSavedCardEnrollment({}))?.serverError).toBeTruthy();
  expect((await removeSavedCard({ contractId }))?.serverError).toBeTruthy();
  expect(startEnrollment).not.toHaveBeenCalled();
  expect(removeCard).not.toHaveBeenCalled();
});

test("disabling Billing cards preserves scheduled renewal replacement and verification", async () => {
  enabled = false;
  expect(
    await replaceUnlimitedRenewalCard({ orderId: renewalOrderId })
  ).toEqual({ data: { hostedPage } });
  expect(startEnrollment.mock.calls).toEqual([
    [accountId, "en-US", renewalOrderId],
  ]);
  expect(
    await verifyUnlimitedRenewalCardReplacement({ orderId: replacementOrderId })
  ).toEqual({ data: { status: "confirmed" } });
  expect(verifyEnrollment.mock.calls).toEqual([
    [accountId, replacementOrderId],
  ]);
});

describe("replaceUnlimitedRenewalCard", () => {
  test("starts hosted replacement for the linked account's renewal order", async () => {
    const result = await replaceUnlimitedRenewalCard({
      orderId: renewalOrderId,
    });

    expect(result).toEqual({ data: { hostedPage } });
    expect(startEnrollment.mock.calls).toEqual([
      [accountId, "en-US", renewalOrderId],
    ]);
  });

  test("rejects extra or malformed input before reaching the service", async () => {
    const contaminated = {
      orderId: renewalOrderId,
      accountId: "attacker-selected-account",
    };
    const extra = await replaceUnlimitedRenewalCard(contaminated);
    const malformed = await replaceUnlimitedRenewalCard({
      orderId: "not-an-id",
    });

    expect(extra.validationErrors).toBeDefined();
    expect(malformed.validationErrors).toBeDefined();
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  test("does not reach the service for an account that is not linked", async () => {
    standing = testPeekedStandings["signed out"];

    expect(
      await replaceUnlimitedRenewalCard({ orderId: renewalOrderId })
    ).toEqual({
      serverError: m.accountSessionExpired({}, en),
    });
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  test("words provider failure as a replacement error", async () => {
    startEnrollment.mockImplementation(() =>
      Effect.fail(new SavedCardError({ code: "card_failed" }))
    );

    expect(
      await replaceUnlimitedRenewalCard({ orderId: renewalOrderId })
    ).toEqual({
      serverError: m.accountUnlimitedAutoRenewalCardReplacementError({}, en),
    });
  });
});

describe("verifyUnlimitedRenewalCardReplacement", () => {
  test("rechecks the authenticated account's replacement order", async () => {
    const result = await verifyUnlimitedRenewalCardReplacement({
      orderId: replacementOrderId,
    });

    expect(result).toEqual({ data: { status: "confirmed" } });
    expect(verifyEnrollment.mock.calls).toEqual([
      [accountId, replacementOrderId],
    ]);
  });

  test("treats a non-replacement order as not found", async () => {
    const result = await verifyUnlimitedRenewalCardReplacement({
      orderId: "dhcard-not-replacement",
    });

    expect(result).toEqual({ data: { status: "not_found" } });
    expect(verifyEnrollment).not.toHaveBeenCalled();
  });
});

describe("startSavedCardEnrollment", () => {
  test("starts an enrollment for the linked account in the action locale", async () => {
    const result = await startSavedCardEnrollment({});

    expect(result).toEqual({ data: { hostedPage } });
    expect(startEnrollment.mock.calls).toEqual([[accountId, "en-US"]]);
  });

  test("ignores its input, so the browser can't choose the account", async () => {
    const input = { accountId: "attacker-selected-account" };

    const result = await startSavedCardEnrollment(input);

    expect(result).toEqual({ data: { hostedPage } });
    expect(startEnrollment.mock.calls).toEqual([[accountId, "en-US"]]);
  });

  test.each(testPeekedStandingLabels)(
    "admits only a linked account: %s",
    async (label) => {
      standing = testPeekedStandings[label];
      const outcome = admission[label];

      const result = await startSavedCardEnrollment({});

      if (outcome === "admitted") {
        expect(result).toEqual({ data: { hostedPage } });
        expect(startEnrollment.mock.calls).toEqual([[accountId, "en-US"]]);
      } else {
        expect(result).toEqual({ serverError: outcome });
        expect(startEnrollment).not.toHaveBeenCalled();
      }
    }
  );

  test("refuses a session that can't be read without reaching the service", async () => {
    standing = new CustomerAccountAccessError({ reason: "unauthenticated" });

    const result = await startSavedCardEnrollment({});

    expect(result).toEqual({ serverError: m.accountSessionExpired({}, en) });
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  test("words a refused account even when the service can't be built", async () => {
    standing = testPeekedStandings["signed out"];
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

  test.each(testPeekedStandingLabels)(
    "admits only a linked account: %s",
    async (label) => {
      standing = testPeekedStandings[label];
      const outcome = admission[label];

      const result = await removeSavedCard({ contractId });

      if (outcome === "admitted") {
        expect(result).toEqual({ data: { status: "removed" } });
        expect(removeCard.mock.calls).toEqual([[accountId, contractId]]);
      } else {
        expect(result).toEqual({ serverError: outcome });
        expect(removeCard).not.toHaveBeenCalled();
        expect(revalidatePath).not.toHaveBeenCalled();
      }
    }
  );

  test("refuses a session that can't be read without reaching the service", async () => {
    standing = new CustomerAccountAccessError({ reason: "unauthenticated" });

    const result = await removeSavedCard({ contractId });

    expect(result).toEqual({ serverError: m.accountSessionExpired({}, en) });
    expect(removeCard).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("words a refused account even when the service can't be built", async () => {
    standing = testPeekedStandings["awaiting deletion"];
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

describe("saved-card actions in another locale", () => {
  const cs = { locale: "cs-CZ" } as const;

  test("enroll in the page's locale", async () => {
    request.setReferer("https://deskohub.test/cs-CZ/account");

    expect(await startSavedCardEnrollment({})).toEqual({
      data: { hostedPage },
    });
    expect(startEnrollment.mock.calls).toEqual([[accountId, "cs-CZ"]]);
  });

  test("word a refusal in the page's locale", async () => {
    request.setReferer("https://deskohub.test/cs-CZ/account");
    standing = testPeekedStandings["signed out"];

    expect(await removeSavedCard({ contractId })).toEqual({
      serverError: m.accountSessionExpired({}, cs),
    });
  });

  test("word an enrollment refusal in the page's locale", async () => {
    request.setReferer("https://deskohub.test/cs-CZ/account");
    standing = testPeekedStandings["signed out"];

    expect(await startSavedCardEnrollment({})).toEqual({
      serverError: m.accountSessionExpired({}, cs),
    });
  });

  test("word a saved-card failure in the page's locale", async () => {
    request.setReferer("https://deskohub.test/cs-CZ/account");
    startEnrollment.mockImplementation(() =>
      Effect.fail(new SavedCardError({ code: "enrollment_limit" }))
    );
    removeCard.mockImplementation(() =>
      Effect.fail(new SavedCardError({ code: "unavailable" }))
    );

    expect(await startSavedCardEnrollment({})).toEqual({
      serverError: m.accountSavedCardEnrollmentLimit({}, cs),
    });
    expect(await removeSavedCard({ contractId })).toEqual({
      serverError: m.accountSavedCardRemovalRetry({}, cs),
    });
  });

  test("revalidate the page locale's account path", async () => {
    request.setReferer("https://deskohub.test/cs-CZ/account");

    await removeSavedCard({ contractId });

    expect(revalidatePath.mock.calls).toEqual([
      [getAccountPath("cs-CZ"), "layout"],
    ]);
  });
});

describe("installed preview saved-card actions", () => {
  const openInstalledPreview = async () => {
    const world = frontendWorld(own);
    const fixture = await openScopedSession(world);
    previewDisposables.push(async () => {
      await fixture.close();
      await world.dispose();
    });
    return {
      origin: originOf(own),
      session: fixture.session,
      close: fixture.close,
    };
  };

  const runInInstalledPreview = async <A>(
    preview: Awaited<ReturnType<typeof openInstalledPreview>>,
    run: () => Promise<A>
  ): Promise<A> => {
    const pending = runWithPreviewFrontendRequest(
      preview.session,
      new Request(`${preview.origin}/en-US/account/billing`),
      run
    );
    if (pending === undefined) {
      throw new Error("Expected installed preview request scope to open");
    }
    return await pending;
  };

  const runInStalePreviewContinuation = async <A>(
    preview: Awaited<ReturnType<typeof openInstalledPreview>>,
    run: () => Promise<A>
  ): Promise<A> => {
    const trigger = Promise.withResolvers<void>();
    let continuation: Promise<A> | undefined;
    await runInInstalledPreview(preview, async () => {
      continuation = trigger.promise.then(() => run());
    });
    trigger.resolve();
    if (continuation === undefined) {
      throw new Error("Expected stale preview continuation to be scheduled");
    }
    return await continuation;
  };

  const assertAllActionsUnavailable = async (locale: {
    readonly locale: "en-US" | "cs-CZ";
  }) => {
    expect(await startSavedCardEnrollment({})).toEqual({
      serverError: m.accountSavedCardGenericError({}, locale),
    });
    expect(await removeSavedCard({ contractId })).toEqual({
      serverError: m.accountSavedCardRemovalRetry({}, locale),
    });
    expect(
      await replaceUnlimitedRenewalCard({ orderId: renewalOrderId })
    ).toEqual({
      serverError: m.accountUnlimitedAutoRenewalCardReplacementError(
        {},
        locale
      ),
    });
    expect(
      await verifyUnlimitedRenewalCardReplacement({
        orderId: replacementOrderId,
      })
    ).toEqual({
      serverError: m.accountUnlimitedAutoRenewalCardReplacementError(
        {},
        locale
      ),
    });
    expect(
      await verifyUnlimitedRenewalCardReplacement({
        orderId: "dhcard-not-replacement",
      })
    ).toEqual({
      serverError: m.accountUnlimitedAutoRenewalCardReplacementError(
        {},
        locale
      ),
    });
  };

  test("refuses every saved-card and renewal replacement action in active, invalidated, and stale preview scopes without building ordinary services or evaluating gates", async () => {
    const preview = await openInstalledPreview();
    enabled = true;
    savedCardsLive = misconfiguredSavedCards;
    accountLayerOverride = Layer.unwrap(
      Effect.die(new Error("Synthetic broken account layer"))
    );

    await runInInstalledPreview(preview, () => assertAllActionsUnavailable(en));

    request.setReferer("https://deskohub.test/cs-CZ/account");
    await runInStalePreviewContinuation(preview, () =>
      assertAllActionsUnavailable({ locale: "cs-CZ" })
    );

    request.setReferer("https://deskohub.test/en-US/account");
    await runInInstalledPreview(preview, async () => {
      await preview.close();
      await assertAllActionsUnavailable(en);
    });

    expect(accountLiveReads).toBe(0);
    expect(accountLayerBuilds).toBe(0);
    expect(savedCardLiveReads).toBe(0);
    expect(savedCardLayerBuilds).toBe(0);
    expect(gateEvaluations).toBe(0);
    expect(startEnrollment).not.toHaveBeenCalled();
    expect(verifyEnrollment).not.toHaveBeenCalled();
    expect(removeCard).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("keeps normal action behavior outside the preview scope including manual preview hosts", async () => {
    const previousVercelEnv = process.env.VERCEL_ENV;
    const previousApiOrigin = process.env.WORKSPACE_API_ORIGIN;
    process.env.VERCEL_ENV = "preview";
    process.env.WORKSPACE_API_ORIGIN = previewServiceOrigin("api");
    try {
      expect(await startSavedCardEnrollment({})).toEqual({
        data: { hostedPage },
      });
      expect(await removeSavedCard({ contractId })).toEqual({
        data: { status: "removed" },
      });
      expect(
        await replaceUnlimitedRenewalCard({ orderId: renewalOrderId })
      ).toEqual({ data: { hostedPage } });
      expect(
        await verifyUnlimitedRenewalCardReplacement({
          orderId: replacementOrderId,
        })
      ).toEqual({ data: { status: "confirmed" } });
    } finally {
      if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = previousVercelEnv;
      if (previousApiOrigin === undefined)
        delete process.env.WORKSPACE_API_ORIGIN;
      else process.env.WORKSPACE_API_ORIGIN = previousApiOrigin;
    }
  });
});
