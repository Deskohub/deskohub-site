import "server-only";

import {
  applyDiscountCodeResultSchema,
  clearDiscountCodeResultSchema,
} from "@deskohub/workspace-domain/features/checkout/pay-state-discount-code-result";
import { BackendUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Schema } from "effect";
import { updateTag } from "next/cache";
import { env } from "@/env";
import { DiscountReleaseGateService } from "@/features/discounts/discount-release-gate.service";
import { normalizeSubmittedPromotionCode } from "@/features/discounts/promotion-code";
import type { Locale } from "@/features/i18n";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import type { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { getDiscountCodeChangeDeadline } from "./pay-state-discount-code";
import type {
  ApplyDiscountCodeInput,
  ClearDiscountCodeInput,
} from "./pay-state-discount-code-input";

type Preview = Effect.Success<typeof checkoutBackend>["preview"];

const discountCaller = Effect.fnUntraced(function* (locale: Locale) {
  return RequestCaller.protectedReservation(
    yield* currentRequestHeaders,
    locale
  );
});

export const checkoutDiscountRelease = Effect.fnUntraced(function* (
  operation: Parameters<
    DiscountReleaseGateService["Service"]["evaluate"]
  >[0]["operation"]
) {
  const discountGates = yield* DiscountReleaseGateService;
  const referralGate = yield* ReferralReleaseGate;
  const discounts = yield* discountGates.evaluate({ operation });
  return { ...discounts, referrals: yield* referralGate.isOpen };
}, Effect.provide(DiscountReleaseGateService.Live));

export const applyRemoteDiscountCode = Effect.fnUntraced(function* (
  { locale, payStateToken, submittedCode }: ApplyDiscountCodeInput,
  preview: Preview
) {
  const caller = yield* discountCaller(locale);
  const release = yield* checkoutDiscountRelease("apply_discount_code");
  const { result, invalidated } = yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) =>
      client.applyDiscountCode({ payStateToken, submittedCode, release }),
    "protected-reservation",
    getDiscountCodeChangeDeadline(env.VERCEL_ENV)
  );
  for (const tag of invalidated) updateTag(tag);
  const decoded = yield* Schema.decodeUnknownEffect(
    applyDiscountCodeResultSchema
  )(result).pipe(
    Effect.mapError(() => new BackendUnavailable({ reason: "protocol" }))
  );
  if (decoded.status === "accepted" || decoded.status === "already_accepted") {
    const code = yield* normalizeSubmittedPromotionCode({ submittedCode });
    if (code._tag === "Some") {
      const remembered = yield* RememberedReferral;
      yield* remembered
        .remember(code.value)
        .pipe(
          Effect.catchTag("RememberedReferralError", () =>
            Effect.logWarning("Accepted referral code was not remembered")
          )
        );
    }
  }
  return decoded;
});

export const clearRemoteDiscountCode = Effect.fnUntraced(function* (
  { locale, payStateToken }: ClearDiscountCodeInput,
  preview: Preview
) {
  const caller = yield* discountCaller(locale);
  const release = yield* checkoutDiscountRelease("apply_discount_code");
  const { result, invalidated } = yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) => client.clearDiscountCode({ payStateToken, release }),
    "protected-reservation",
    getDiscountCodeChangeDeadline(env.VERCEL_ENV)
  );
  for (const tag of invalidated) updateTag(tag);
  return yield* Schema.decodeUnknownEffect(clearDiscountCodeResultSchema)(
    result
  ).pipe(Effect.mapError(() => new BackendUnavailable({ reason: "protocol" })));
});
