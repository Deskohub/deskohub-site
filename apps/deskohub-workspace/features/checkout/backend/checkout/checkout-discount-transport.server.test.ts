import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import {
  BackendUnavailable,
  type WorkspaceCacheTag,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Result, type Schema } from "effect";
import { DiscountReleaseGateService } from "@/features/discounts/discount-release-gate.service";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";
import { suppliedWorkspaceRpcClient } from "@/shared/testing/workspace-rpc-client.test-utils";

const updateTag = mock((_tag: string) => undefined);
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, updateTag }));

const originalGates = DiscountReleaseGateService.Live;
DiscountReleaseGateService.Live = DiscountReleaseGateService.fromDecisions({
  calendarSales: false,
  customerDiscounts: false,
  discountCodes: true,
});
afterAll(() => {
  DiscountReleaseGateService.Live = originalGates;
});

let answer: Effect.Effect<
  {
    readonly result: Schema.JsonObject;
    readonly invalidated: readonly WorkspaceCacheTag[];
  },
  BackendUnavailable
> = Effect.die("unset");

const { applyRemoteDiscountCode, clearRemoteDiscountCode } = await import(
  "./checkout-discount-transport.server"
);

const input = {
  locale: "cs-CZ",
  payStateToken: "synthetic.iv.payload.tag",
} as const;
const changes = {
  apply: applyRemoteDiscountCode(
    { ...input, submittedCode: "SYNTHETIC" },
    undefined
  ),
  clear: clearRemoteDiscountCode(input, undefined),
};
const run = (change: keyof typeof changes) =>
  Effect.runPromise(
    Effect.result(changes[change]).pipe(
      Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
      Effect.provide(
        Layer.mergeAll(
          ReferralReleaseGate.fromDecision(true),
          Layer.mock(RememberedReferral, {}),
          suppliedWorkspaceRpcClient({
            applyDiscountCode: () => answer,
            clearDiscountCode: () => answer,
          })
        )
      )
    )
  );

beforeEach(() => {
  updateTag.mockClear();
});

test.each(["apply", "clear"] as const)(
  "a discount code %s updates its tags even when its answer can't be read",
  async (change) => {
    answer = Effect.succeed({
      result: { status: "synthetic-unknown-status" },
      invalidated: [
        workspaceCacheTag(workspaceCacheTags.reservations),
        workspaceCacheTag(workspaceCacheTags.reservationRecords),
      ],
    });

    expect(await run(change)).toEqual(
      Result.fail(new BackendUnavailable({ reason: "protocol" }))
    );
    expect(updateTag.mock.calls).toEqual([
      [workspaceCacheTags.reservations],
      [workspaceCacheTags.reservationRecords],
    ]);
  }
);

test.each(["apply", "clear"] as const)(
  "a discount code %s whose reply is lost updates nothing",
  async (change) => {
    answer = Effect.fail(new BackendUnavailable({ reason: "transport" }));

    expect(Result.isFailure(await run(change))).toBe(true);
    expect(updateTag).not.toHaveBeenCalled();
  }
);
