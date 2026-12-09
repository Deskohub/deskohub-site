import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { Effect, Exit, Layer } from "effect";
import { SqlError } from "effect/sql";
import type { ReferralSignupOutcome } from "@/db/schema/referrals";
import { promotionCodeIdSchema } from "@/features/discounts/persistence-contracts";
import { ReferralError } from "@/features/referrals/contracts";
import { ReferralService } from "@/features/referrals/referral.service";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { ReferralSignupIntentRepository } from "@/features/referrals/signup-intent.repository";
import type { CustomerAccountId } from "../customer-account";
import { CustomerAccountAccessError } from "../customer-account";
import { AccountFeatureWithheldError } from "./account-feature-withheld";
import { failureOf, testLinkedAccount } from "./account-operations.test-utils";
import {
  answeringStanding,
  type ResolvedStanding,
  testResolvedStandings,
} from "./current-customer-account.test-utils";
import {
  acknowledgeCurrentSignupReferral,
  recordSignupReferral,
} from "./signup-referral";

/**
 * Runs the acknowledgement under the referral release decision against a
 * standing resolving to `standing`; records every acknowledged account.
 */
const run = async (options: {
  readonly referralsReleased?: boolean;
  readonly standing?: ResolvedStanding;
}) => {
  const acknowledged: CustomerAccountId[] = [];
  const resolutions = { resolutions: 0, activeReads: 0 };
  const exit = await Effect.runPromiseExit(
    acknowledgeCurrentSignupReferral().pipe(
      Effect.provide(
        Layer.mergeAll(
          ReferralReleaseGate.fromDecision(options.referralsReleased ?? true),
          answeringStanding(
            { resolve: options.standing ?? testResolvedStandings.linked },
            resolutions
          ),
          Layer.mock(ReferralSignupIntentRepository, {
            acknowledge: (accountId) =>
              Effect.sync(() => {
                acknowledged.push(accountId);
              }),
          })
        )
      )
    )
  );
  return { exit, acknowledged, resolutions };
};

describe("acknowledgeCurrentSignupReferral", () => {
  test("acknowledges the resolved session account's signup referral", async () => {
    const { exit, acknowledged } = await run({});

    expect(exit).toEqual(Exit.succeed({ status: "acknowledged" }));
    expect(acknowledged).toEqual([testLinkedAccount.accountId]);
  });

  test("refuses a standing without a linked account with the resolver's failure and acknowledges nothing", async () => {
    const { exit, acknowledged } = await run({
      standing: testResolvedStandings["awaiting deletion"],
    });

    expect(failureOf(exit)).toEqual(
      new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      })
    );
    expect(acknowledged).toEqual([]);
  });

  test("refuses while referrals are withheld and leaves the outcome untouched", async () => {
    const { exit, acknowledged, resolutions } = await run({
      referralsReleased: false,
    });

    expect(failureOf(exit)).toEqual(
      new AccountFeatureWithheldError({ feature: "referrals" })
    );
    expect(resolutions.resolutions).toBe(0);
    expect(acknowledged).toEqual([]);
  });
});

describe("recordSignupReferral", () => {
  const intentCodeId = promotionCodeIdSchema.make("promo-signup-code");
  const otherCodeId = promotionCodeIdSchema.make("promo-other-code");
  const openIntent = {
    promotionCodeId: intentCodeId,
    referrerDotyposCustomerId: DotyposCustomerIdSchema.make("referrer-1"),
    code: "RFXSIGNUP1",
    outcome: null,
    acknowledged: false,
  };

  const runRecord = async (options: {
    readonly acceptResult: Effect.Effect<
      { readonly kind: "accepted" | "already_accepted" },
      ReferralError
    >;
    readonly attributedCode: Effect.Effect<
      typeof intentCodeId | undefined,
      SqlError.SqlError
    >;
  }) => {
    const settled: ReferralSignupOutcome[] = [];
    const outcome = await Effect.runPromise(
      recordSignupReferral(testLinkedAccount).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ReferralService, {
              acceptReferral: () => options.acceptResult,
            }),
            Layer.mock(ReferralSignupIntentRepository, {
              find: () => Effect.succeed(openIntent),
              findAttributedCode: (invitedDotyposCustomerId) => {
                expect(invitedDotyposCustomerId).toBe(
                  testLinkedAccount.dotyposCustomerId
                );
                return options.attributedCode;
              },
              settle: (_accountId, _promotionCodeId, nextOutcome) =>
                Effect.sync(() => {
                  settled.push(nextOutcome);
                  return true;
                }),
            })
          )
        )
      )
    );
    return { outcome, settled };
  };

  test("settles as applied when an unavailable code was already attributed", async () => {
    const { outcome, settled } = await runRecord({
      acceptResult: Effect.fail(new ReferralError({ reason: "unavailable" })),
      attributedCode: Effect.succeed(intentCodeId),
    });

    expect(outcome).toEqual({ status: "applied" });
    expect(settled).toEqual(["applied"]);
  });

  test("settles as already-referred when an unavailable code lost to another recorded attribution", async () => {
    const { outcome, settled } = await runRecord({
      acceptResult: Effect.fail(new ReferralError({ reason: "unavailable" })),
      attributedCode: Effect.succeed(otherCodeId),
    });

    expect(outcome).toEqual({
      status: "not-applied",
      reason: "already-referred",
    });
    expect(settled).toEqual(["already-referred"]);
  });

  test("settles as code-unusable when an unavailable code has no recorded attribution", async () => {
    const { outcome, settled } = await runRecord({
      acceptResult: Effect.fail(new ReferralError({ reason: "unavailable" })),
      attributedCode: Effect.succeed(undefined),
    });

    expect(outcome).toEqual({
      status: "not-applied",
      reason: "code-unusable",
    });
    expect(settled).toEqual(["code-unusable"]);
  });

  test("keeps the intent pending when checking the attribution for an unavailable code fails", async () => {
    const { outcome, settled } = await runRecord({
      acceptResult: Effect.fail(new ReferralError({ reason: "unavailable" })),
      attributedCode: Effect.fail(
        new SqlError.SqlError({
          reason: new SqlError.UnknownError({
            cause: new Error("db down"),
            message: "db down",
          }),
        })
      ),
    });

    expect(outcome).toEqual({ status: "pending" });
    expect(settled).toEqual([]);
  });

  test("keeps the intent pending on account_unavailable without settling", async () => {
    const { outcome, settled } = await runRecord({
      acceptResult: Effect.fail(
        new ReferralError({ reason: "account_unavailable" })
      ),
      attributedCode: Effect.succeed(intentCodeId),
    });

    expect(outcome).toEqual({ status: "pending" });
    expect(settled).toEqual([]);
  });
});
