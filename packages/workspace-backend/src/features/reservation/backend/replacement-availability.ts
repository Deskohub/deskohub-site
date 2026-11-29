import { DotyposService } from "@deskohub/dotypos";
import {
  findPayStateAttemptRefusal,
  getPayStateBinding,
  PayStateBindingSchema,
} from "@deskohub/workspace-domain/features/checkout/pay-state-binding";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  type WorkspaceReservationKind,
  workspaceReservationKindSchema,
} from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { and, desc, eq, ne } from "drizzle-orm";
import { Config, Effect, Layer, Option, Redacted, Schema } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  passEntryClaims,
  paymentAttempts,
  workspaceReservations,
} from "../../../db/schema";
import {
  makeLegacySealedState,
  sealedStateClaimsSchema,
} from "../../../shared/sealed-state";
import { SealedStateKeys } from "../../../shared/sealed-state-keys.service";
import { deriveCheckoutSessionKeys } from "../../checkout/backend/checkout-lookup-keys";
import { newestPaymentAttemptsFirst } from "../../checkout/backend/newest-payment-attempt";

// Authenticate the legacy Pay state before reading the fields needed to identify
// its hold. The quote and customer details outside this projection stay sealed
// from the availability caller and are never returned over RPC.
const openedFields = Schema.Record(Schema.String, Schema.Unknown);
const replacementState = makeLegacySealedState({
  ttlMilliseconds: 0,
  schema: Schema.StructWithRest(
    Schema.Struct({
      ...sealedStateClaimsSchema.fields,
      ...PayStateBindingSchema.fields,
      orderId: workspaceReservationIdSchema,
      reservation: Schema.StructWithRest(
        Schema.Struct({
          kind: workspaceReservationKindSchema,
          date: Schema.optional(Schema.String),
        }),
        [openedFields]
      ),
      quote: Schema.StructWithRest(
        Schema.Struct({
          entryPack: Schema.optional(
            Schema.StructWithRest(Schema.Struct({ passId: orderIdSchema }), [
              openedFields,
            ])
          ),
        }),
        [openedFields]
      ),
    }),
    [openedFields]
  ),
});

const replacementKeys = Layer.unwrap(
  Config.Redacted("CHECKOUT_PAY_STATE_KEYS").pipe(
    Effect.map((value) =>
      SealedStateKeys.fromConfiguration(Redacted.value(value))
    )
  )
);

export const resolveAvailabilityReplacement = Effect.fnUntraced(
  function* (kind: WorkspaceReservationKind, token: string | undefined) {
    const value = token?.trim();
    if (!value) return undefined;
    const opened = yield* replacementState.open(value).pipe(Effect.option);
    if (Option.isNone(opened)) return undefined;
    const state = opened.value;
    if (state.reservation.kind !== kind) return undefined;

    const binding = getPayStateBinding(state);
    if (!binding) return undefined;
    const { db } = yield* WorkspaceDatabase;
    const [reservation] = yield* db
      .select({
        id: workspaceReservations.id,
        checkoutSessionKey: workspaceReservations.checkoutSessionKey,
        activePaymentAttemptId: workspaceReservations.activePaymentAttemptId,
        paymentState: workspaceReservations.paymentState,
        reservationState: workspaceReservations.reservationState,
        reservationHoldExpiresAt:
          workspaceReservations.reservationHoldExpiresAt,
        dotyposReservationId: workspaceReservations.dotyposReservationId,
      })
      .from(workspaceReservations)
      .where(eq(workspaceReservations.id, state.orderId))
      .limit(1);

    if (
      reservation?.reservationState !== "held" ||
      !reservation.dotyposReservationId ||
      !reservation.reservationHoldExpiresAt ||
      Temporal.Instant.compare(
        reservation.reservationHoldExpiresAt,
        Temporal.Now.instant()
      ) <= 0 ||
      reservation.paymentState === "pending" ||
      reservation.paymentState === "paid"
    ) {
      return undefined;
    }

    const newestAttempt =
      binding.kind === "order"
        ? (yield* db
            .select({ id: paymentAttempts.id })
            .from(paymentAttempts)
            .where(eq(paymentAttempts.workspaceReservationId, reservation.id))
            .orderBy(...newestPaymentAttemptsFirst)
            .limit(1))[0]
        : undefined;
    if (
      findPayStateAttemptRefusal(
        binding,
        reservation,
        newestAttempt?.id ?? null
      )
    )
      return undefined;

    if (binding.kind === "session") {
      const { accepted } = yield* deriveCheckoutSessionKeys(
        binding.checkoutSessionId
      );
      if (!accepted.includes(reservation.checkoutSessionKey)) return undefined;
    }

    const [current] = yield* db
      .select({ id: workspaceReservations.id })
      .from(workspaceReservations)
      .where(
        and(
          eq(
            workspaceReservations.checkoutSessionKey,
            reservation.checkoutSessionKey
          ),
          ne(workspaceReservations.reservationState, "cancelled")
        )
      )
      .orderBy(desc(workspaceReservations.createdAt))
      .limit(1);
    if (current?.id !== reservation.id) return undefined;

    if (kind === "cowork" && state.quote.entryPack) {
      const [claim] = yield* db
        .select({
          status: passEntryClaims.status,
          date: passEntryClaims.date,
          passId: passEntryClaims.passId,
        })
        .from(passEntryClaims)
        .where(eq(passEntryClaims.reservationId, reservation.id));
      if (
        claim?.status !== "reserved" ||
        claim.passId !== state.quote.entryPack.passId ||
        claim.date !== state.reservation.date
      )
        return undefined;
    }

    const dotypos = yield* DotyposService;
    const status = yield* dotypos.getReservationStatus(
      reservation.dotyposReservationId
    );
    if (
      status !== "NEW" ||
      Temporal.Instant.compare(
        reservation.reservationHoldExpiresAt,
        Temporal.Now.instant()
      ) <= 0
    )
      return undefined;

    return { dotyposReservationId: reservation.dotyposReservationId };
  },
  (effect) =>
    effect.pipe(
      Effect.provide(replacementKeys),
      Effect.catch(() => Effect.succeed(undefined))
    )
);
