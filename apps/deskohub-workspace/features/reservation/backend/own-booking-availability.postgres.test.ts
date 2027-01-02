import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, test } from "bun:test";
import {
  DotyposReservationIdSchema,
  type DotyposReservationStatus,
  DotyposService,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { PayableCheckout } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payable-checkout.service";
import { PaymentAttemptRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-attempt.repository";
import { AvailabilityClaims } from "@deskohub/workspace-backend/features/reservation/backend/availability-claims";
import { AdvisoryAvailabilityInventory } from "@deskohub/workspace-backend/features/reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import {
  AvailabilityGates,
  WorkspaceAvailabilityLive,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-availability.service";
import {
  loadLocalAvailability,
  loadLocalTableSlots,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-availability-loads";
import { TeamTableInventory } from "@deskohub/workspace-backend/features/team-table/backend/team-table-inventory";
import {
  type NormalizedReservationOrder,
  normalizedCoworkReservationOrderSchema,
  normalizedMeetingRoomReservationOrderSchema,
  normalizedOfficeReservationOrderSchema,
  normalizedTableReservationOrderSchema,
} from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { getStoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/stored-reservation-details";
import { inArray } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { workspaceReservations } from "@/db/schema";
import { deriveCheckoutSessionKeys } from "@/features/checkout/backend/checkout/checkout-lookup-keys.server";
import {
  buildSignedPayState,
  decodeSignedPayStatePricing,
  sealPayState,
} from "@/features/checkout/backend/checkout/pay-state";
import { checkoutSessionIdSchema } from "@/features/checkout/checkout-identifiers";
import { buildReservationQuote } from "@/features/checkout/reservation-quote.test-utils";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import {
  type ReservationFixtureStage,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "@/shared/utils/temporal";

const postgresDatabase = await connectWorkspacePostgresTestDatabase();

const timeZone = "Europe/Prague";
const date = plainDateStringSchema.make(
  Temporal.Now.plainDateISO(timeZone).add({ days: 20 }).toString()
);
const at = (time: string) =>
  instantStringSchema.make(
    Temporal.PlainDateTime.from(`${date}T${time}`)
      .toZonedDateTime(timeZone)
      .toInstant()
      .toString()
  );
const startsAt = at("10:00");
const endsAt = at("11:00");
const dayInterval = {
  startDate: at("00:00"),
  endDate: Temporal.PlainDate.from(date)
    .add({ days: 1 })
    .toZonedDateTime(timeZone)
    .toInstant()
    .toString(),
};
const contact = {
  name: "Ada Lovelace",
  email: testEmailAddress("ada"),
  phone: "+420777000111",
};

type OwnBookingRead = { readonly replacementToken?: string };

/** One place of each kind, and whether the customer's choice reads as free. */
const places = {
  cowork: {
    order: Schema.decodeUnknownSync(normalizedCoworkReservationOrderSchema)({
      kind: "cowork",
      entryTier: "open-space",
      coffee: false,
      date,
      ...contact,
    }),
    tags: ["cowork:open-space"],
    booked: dayInterval,
    isFree: (read: OwnBookingRead) =>
      loadLocalAvailability({
        ...read,
        query: {
          kind: "cowork",
          from: date,
          to: date,
          date,
          entryTier: "open-space",
        },
      }).pipe(
        Effect.map(
          ({ unavailableCoworkTiers }) =>
            !unavailableCoworkTiers.includes("open-space")
        )
      ),
  },
  "meeting-room": {
    order: Schema.decodeUnknownSync(
      normalizedMeetingRoomReservationOrderSchema
    )({
      kind: "meeting-room",
      duration: { unit: "hour", amount: 1 },
      reservationDate: date,
      startsAt,
      endsAt,
      ...contact,
    }),
    tags: ["reservation:meeting-room"],
    booked: { startDate: startsAt, endDate: endsAt },
    isFree: (read: OwnBookingRead) =>
      loadLocalAvailability({
        ...read,
        query: { kind: "meeting-room", from: date, to: date, startsAt, endsAt },
      }).pipe(Effect.map((answer) => !answer.meetingRoomUnavailable)),
  },
  office: {
    order: Schema.decodeUnknownSync(normalizedOfficeReservationOrderSchema)({
      kind: "office",
      startsOn: date,
      endsOn: date,
      seats: 2,
      ...contact,
    }),
    tags: ["reservation:office"],
    booked: dayInterval,
    isFree: (read: OwnBookingRead) =>
      loadLocalAvailability({
        ...read,
        query: {
          kind: "office",
          from: date,
          to: date,
          startsAt: dayInterval.startDate,
          endsAt: dayInterval.endDate,
          seats: 2,
        },
      }).pipe(
        Effect.map(
          ({ officeUnavailable, unavailableDates }) =>
            !officeUnavailable && !unavailableDates.includes(date)
        )
      ),
  },
  table: {
    order: Schema.decodeUnknownSync(normalizedTableReservationOrderSchema)({
      kind: "table",
      seats: 4,
      startsAt,
      endsAt,
      ...contact,
    }),
    tags: ["cowork:open-space", "reservation:table"],
    booked: { startDate: startsAt, endDate: endsAt },
    isFree: (read: OwnBookingRead) =>
      loadLocalTableSlots({
        ...read,
        query: { kind: "table", mode: "table-slots", date, seats: 4 },
      }).pipe(
        Effect.map(({ availableStarts }) => availableStarts.includes("10:00"))
      ),
  },
} satisfies Record<
  NormalizedReservationOrder["kind"],
  {
    readonly order: NormalizedReservationOrder;
    readonly tags: readonly string[];
    readonly booked: { readonly startDate: string; readonly endDate: string };
    readonly isFree: (read: OwnBookingRead) => unknown;
  }
>;
const kinds = ["cowork", "meeting-room", "office", "table"] as const;

type OwnBooking = {
  readonly stage: ReservationFixtureStage;
  /** Minutes until the hold ends; negative once it has ended. */
  readonly holdEndsIn: number;
  /** What Dotypos lists for the customer's own booking; nothing once released. */
  readonly listed?: DotyposReservationStatus;
  /** How the order stands by the time Dotypos answers, when that changed. */
  readonly meanwhile?: "paid" | "released";
};

const ownBookings = {
  "is held": {
    stage: { reservation: "held" },
    holdEndsIn: 8,
    listed: "NEW",
  },
  "is being paid": {
    stage: { reservation: "held", payment: "pending" },
    holdEndsIn: 8,
    listed: "NEW",
  },
  "is still being paid after the hold's deadline": {
    stage: { reservation: "held", payment: "pending" },
    holdEndsIn: -5,
    listed: "NEW",
  },
  "is paid": {
    stage: { reservation: "confirmed", payment: "paid" },
    holdEndsIn: -5,
    listed: "CONFIRMED",
  },
  "is paid and confirmed while the inventory is read": {
    stage: { reservation: "held", payment: "pending" },
    holdEndsIn: 8,
    listed: "CONFIRMED",
    meanwhile: "paid",
  },
} satisfies Record<string, OwnBooking>;

/** Staff confirmed these in Dotypos, so they're nobody's checkout hold. */
const staffConfirmedHolds = {
  "is unpaid": {
    stage: { reservation: "held" },
    holdEndsIn: 8,
    listed: "CONFIRMED",
  },
  "has a payment under way": {
    stage: { reservation: "held", payment: "pending" },
    holdEndsIn: 8,
    listed: "CONFIRMED",
  },
  "is released while the inventory is read": {
    stage: { reservation: "held", payment: "pending" },
    holdEndsIn: 8,
    listed: "CONFIRMED",
    meanwhile: "released",
  },
} satisfies Record<string, OwnBooking>;

const endedHolds = {
  "ended and awaits its release": {
    stage: { reservation: "held" },
    holdEndsIn: -1,
    listed: "NEW",
  },
  "ended and was released": {
    stage: { reservation: "cancelled" },
    holdEndsIn: -5,
  },
} satisfies Record<string, OwnBooking>;

describe.skipIf(!postgresDatabase)(
  "availability for a customer with a booking of their own",
  () => {
    const postgres = requireTestDatabase(postgresDatabase);
    const stored: WorkspaceReservationId[] = [];
    afterEach(async () => {
      await postgres.db
        .delete(workspaceReservations)
        .where(inArray(workspaceReservations.id, stored))
        .pipe(Effect.runPromise);
      stored.length = 0;
    });

    /** Whether the kind's only place reads as free, to its customer or anyone. */
    const isFree = (
      kind: (typeof kinds)[number],
      own: OwnBooking,
      {
        anotherBooking = false,
        asAnyone = false,
      }: { readonly anotherBooking?: boolean; readonly asAnyone?: boolean } = {}
    ) => {
      const place = places[kind];
      const now = Temporal.Now.instant();
      const holdExpiresAt = now.add({ minutes: own.holdEndsIn });
      const dotyposReservationId = DotyposReservationIdSchema.make(
        `own-${crypto.randomUUID()}`
      );
      const record = (id: string, status: DotyposReservationStatus) => ({
        _branchId: "branch",
        _cloudId: "cloud",
        _customerId: "customer",
        id: DotyposReservationIdSchema.make(id),
        _tableId: "only-place",
        seats: "4",
        status,
        ...place.booked,
      });
      const bookings = [
        ...(own.listed ? [record(dotyposReservationId, own.listed)] : []),
        ...(anotherBooking
          ? [record(`other-${crypto.randomUUID()}`, "CONFIRMED")]
          : []),
      ];
      const settle = (outcome: OwnBooking["meanwhile"]) =>
        outcome
          ? Effect.promise(() =>
              postgres.pool.query(
                outcome === "paid"
                  ? `update workspace_reservations
                        set payment_state = 'paid', paid_at = now(),
                            reservation_state = 'confirmed',
                            reservation_confirmed_at = now()
                      where dotypos_reservation_id = $1`
                  : `update workspace_reservations
                        set payment_state = 'failed',
                            reservation_state = 'cancelled',
                            reservation_cancelled_at = now()
                      where dotypos_reservation_id = $1`,
                [dotyposReservationId]
              )
            )
          : Effect.void;
      const providers = Layer.merge(
        Layer.mock(DotyposService, {
          getTables: () =>
            Effect.succeed([
              {
                _cloudId: "cloud",
                display: true,
                enabled: true,
                id: "only-place",
                name: "Only place",
                seats: "4",
                tags: [...place.tags],
              },
            ]),
          listActiveReservationsOverlapping: () =>
            settle(own.meanwhile).pipe(Effect.as(bookings)),
          getReservationsByIds: () => Effect.succeed([]),
        }),
        Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
          listLimitations: () => Effect.succeed([]),
        })
      );
      const services = Layer.merge(
        WorkspaceAvailabilityLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              AdvisoryAvailabilityInventory.Provider,
              AvailabilityClaims.Default,
              TeamTableInventory.Default,
              Layer.succeed(AvailabilityGates, {
                coworkPasses: Effect.succeed(false),
                teamTable: Effect.succeed(true),
              })
            )
          )
        ),
        PayableCheckout.Default.pipe(
          Layer.provide(PaymentAttemptRepository.Default)
        )
      ).pipe(
        Layer.provide(providers),
        Layer.provide(postgres.layer),
        Layer.provideMerge(TestSealedStateKeys)
      );

      return Effect.gen(function* () {
        const checkoutSessionId = checkoutSessionIdSchema.make(
          `session-${crypto.randomUUID()}`
        );
        const sessionKeys = yield* deriveCheckoutSessionKeys(checkoutSessionId);
        const booking = yield* workspaceFixtures(postgres.db).reservation({
          stage: own.stage,
          details: getStoredWorkspaceReservationDetails(place.order),
          overrides: {
            checkoutSessionKey: sessionKeys.current,
            dotyposReservationId,
            reservationHoldExpiresAt: holdExpiresAt,
          },
        });
        stored.push(booking.id);
        const quote = yield* buildReservationQuote(place.order);
        const pricing = yield* decodeSignedPayStatePricing({
          reservation: place.order,
          quote,
        });
        // The state is signed with the hold and expires with it.
        const replacementToken = yield* buildSignedPayState(
          {
            locale: "en-US",
            ...pricing,
            orderId: booking.id,
            bookedAt: instantStringSchema.make(now.toString()),
            holdExpiresAt: instantStringSchema.make(holdExpiresAt.toString()),
            checkoutSessionId,
          },
          { issuedAt: holdExpiresAt.subtract({ minutes: 10 }) }
        ).pipe(Effect.flatMap((state) => sealPayState(state)));
        return yield* place.isFree(asAnyone ? {} : { replacementToken });
      }).pipe(Effect.provide(services), Effect.scoped, Effect.runPromise);
    };

    describe.each(kinds)("%s", (kind) => {
      test.each(Object.entries(ownBookings))(
        "stays free for its own customer while their booking %s",
        async (_label, own) => {
          expect(await isFree(kind, own)).toBe(true);
          expect(await isFree(kind, own, { asAnyone: true })).toBe(false);
        }
      );

      test.each(Object.entries(staffConfirmedHolds))(
        "is taken once staff confirmed the booking and it %s",
        async (_label, own) => {
          expect(await isFree(kind, own)).toBe(false);
        }
      );

      test.each(Object.entries(endedHolds))(
        "is free for everybody once the hold %s",
        async (_label, own) => {
          expect(await isFree(kind, own)).toBe(true);
          expect(await isFree(kind, own, { asAnyone: true })).toBe(true);
        }
      );

      test.each(Object.entries({ ...endedHolds, ...ownBookings }))(
        "is taken by somebody else's booking, though the customer's own %s",
        async (_label, own) => {
          expect(await isFree(kind, own, { anotherBooking: true })).toBe(false);
        }
      );
    });
  }
);
