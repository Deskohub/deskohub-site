import { testEmailAddress } from "@deskohub/test-email";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { Effect, Schema } from "effect";
import { checkoutSessionIdSchema } from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/reservation-quote-cowork";
import type { Locale } from "@/features/i18n";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { instantStringSchema } from "@/shared/utils/temporal";
import { buildSignedPayState, sealPayState } from "./pay-state";

const sealCoworkState = ({
  locale,
  issuedAt,
  hold,
}: {
  readonly locale: Locale;
  readonly issuedAt?: Date;
  readonly hold?: {
    readonly entryTier: "basic" | "open-space";
    readonly bookedAt: typeof instantStringSchema.Type;
    readonly holdExpiresAt: typeof instantStringSchema.Type;
  };
}) =>
  Effect.gen(function* () {
    const reservation = Schema.decodeUnknownSync(
      normalizedCoworkReservationOrderSchema
    )({
      kind: "cowork",
      entryTier: hold?.entryTier ?? "basic",
      date: "2099-06-20",
      coffee: false,
      name: "Ada Lovelace",
      email: testEmailAddress("ada"),
      phone: "+420777000111",
    });
    const quote = yield* buildCoworkReservationQuote({
      kind: "cowork",
      entryTier: reservation.entryTier,
      coffee: reservation.coffee,
    });
    const state = yield* buildSignedPayState(
      {
        locale,
        reservation,
        quote,
        orderId: workspaceReservationIdSchema.make("reservation-id"),
        bookedAt:
          hold?.bookedAt ??
          instantStringSchema.make("2026-06-01T09:58:00.000Z"),
        holdExpiresAt:
          hold?.holdExpiresAt ??
          instantStringSchema.make("2026-06-01T10:08:00.000Z"),
        checkoutSessionId: checkoutSessionIdSchema.make("session-id"),
      },
      issuedAt
        ? {
            issuedAt: Temporal.Instant.fromEpochMilliseconds(
              issuedAt.getTime()
            ),
          }
        : {}
    );
    return yield* sealPayState(state);
  });
/**
 * Seals a genuine cowork Pay state with the app's own signer and the test
 * key ring. `issuedAt` in the past yields an expired state.
 */
export const sealSyntheticCoworkPayState = (input: {
  readonly locale: Locale;
  readonly issuedAt?: Date;
}) =>
  Effect.runPromise(
    sealCoworkState(input).pipe(Effect.provide(SealedStateKeys.Default))
  );

/** A held open-space order for the availability replacement header. */
export const sealSyntheticCoworkReplacement = () =>
  Effect.runPromise(
    sealCoworkState({
      locale: "en-US",
      hold: {
        entryTier: "open-space",
        bookedAt: instantStringSchema.make("2099-06-01T10:00:00Z"),
        holdExpiresAt: instantStringSchema.make("2099-06-01T10:10:00Z"),
      },
    }).pipe(Effect.provide(TestSealedStateKeys))
  );
