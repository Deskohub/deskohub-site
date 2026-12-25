import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import {
  BackendUnavailable,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Result } from "effect";
import { DiscountReleaseGateService } from "@/features/discounts/discount-release-gate.service";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";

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

let answer: Effect.Effect<unknown, unknown> = Effect.die("unset");
const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: {
      applyDiscountCode: () => Effect.Effect<unknown, unknown>;
      clearDiscountCode: () => Effect.Effect<unknown, unknown>;
    }) => Effect.Effect<unknown, unknown>
  ) =>
    run({ applyDiscountCode: () => answer, clearDiscountCode: () => answer }),
}));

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
          Layer.mock(RememberedReferral, {})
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
        workspaceCacheTags.reservations,
        workspaceCacheTags.reservationRecords,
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
