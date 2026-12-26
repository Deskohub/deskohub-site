import {
  customerLifecycle,
  type DotyposCustomerId,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import type { Customer } from "@deskohub/dotypos/generated";
import { parsePhoneNumber } from "@deskohub/phone-number";
import { Temporal } from "@js-temporal/polyfill";
import { Effect, Option } from "effect";
import { baseLocale, defaultPhoneRegion } from "@/features/i18n";
import type { DatasourceConfig } from "../config";
import {
  toWorkspaceE2EError,
  type WorkspaceE2EError,
  workspaceE2EError,
} from "../errors";
import {
  admitSyntheticReservation,
  recheckFixtureCapacityTime,
  syntheticReservationDuration,
  syntheticReservationFutureOffset,
  syntheticReservationPastOffset,
} from "../fixture-capacity";
import {
  cancelDotyposReservation,
  getDotyposLayer,
  settleDotyposCleanupWrite,
} from "../integrations/dotypos";
import {
  recordReservationIntent,
  recordReservationResult,
} from "../reservation-intents";
import { assert, log } from "../runtime";

const syntheticBilling = {
  addressLine1: "E2E Synthetic Street 1",
  addressLine2: "",
  city: "E2E Town",
  companyId: "",
  companyName: "",
  country: "CZ",
  vatId: "",
  zip: "00000",
} as const;

/**
 * Creates one synthetic Dotypos profile for the exact synthetic recipient.
 * Created profiles are journaled and expired by finalizers, never deleted.
 */
export const createSyntheticCustomerProfile = (
  config: DatasourceConfig,
  profile: {
    readonly email: string;
    readonly firstName: string;
    readonly phone?: string;
  }
): Effect.Effect<DotyposCustomerId, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    const customer = yield* dotypos.createCustomer({
      ...syntheticBilling,
      email: profile.email,
      firstName: profile.firstName,
      lastName: "E2E",
      phone: Option.getOrUndefined(
        parsePhoneNumber(profile.phone ?? "", defaultPhoneRegion(baseLocale))
      ),
    });
    assert(customer.id, "created synthetic Dotypos profile has no id");
    log("Synthetic Dotypos profile created");
    return customer.id;
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("create synthetic Dotypos profile", cause)
    )
  );

const hasSameTags = (
  actual: readonly string[] | null | undefined,
  expected: readonly string[]
) => {
  const current = [...(actual ?? [])].sort();
  const wanted = [...expected].sort();
  return (
    current.length === wanted.length &&
    current.every((tag, index) => tag === wanted[index])
  );
};

export const expireSyntheticCustomerProfile = (
  config: DatasourceConfig,
  customerId: DotyposCustomerId,
  options: { readonly clearTags?: boolean } = {}
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    yield* settleDotyposCleanupWrite({
      isSettled: dotypos.getCustomer(customerId).pipe(
        Effect.map(
          Option.match({
            onNone: () => true,
            onSome: (customer) =>
              customerLifecycle(customer, new Date()) !== "active" &&
              (!options.clearTags || (customer.tags ?? []).length === 0),
          })
        )
      ),
      write: Effect.suspend(() =>
        dotypos.patchCustomer(customerId, {
          expireDate: new Date(Date.now() - 60_000).toISOString(),
          ...(options.clearTags ? { tags: [] } : {}),
        })
      ),
    });
    log("Synthetic Dotypos profile expired");
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("expire synthetic Dotypos profile", cause)
    )
  );

export const setSyntheticCustomerProfileTags = (
  config: DatasourceConfig,
  customerId: DotyposCustomerId,
  tags: readonly string[]
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    yield* settleDotyposCleanupWrite({
      isSettled: dotypos.getCustomer(customerId).pipe(
        Effect.map(
          Option.match({
            onNone: () => true,
            onSome: (customer) => hasSameTags(customer.tags, tags),
          })
        )
      ),
      write: dotypos.patchCustomer(customerId, { tags }),
    });
    log("Synthetic Dotypos profile tags set");
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("set synthetic Dotypos profile tags", cause)
    )
  );

/** The synthetic profile; none when Dotypos has no customer with the id. */
export const readSyntheticCustomerProfile = (
  config: DatasourceConfig,
  customerId: DotyposCustomerId
): Effect.Effect<Option.Option<Customer>, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    return yield* dotypos.getCustomer(customerId);
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("read synthetic Dotypos profile", cause)
    )
  );

/** The synthetic profile, failing when Dotypos has no customer with the id. */
export const requireSyntheticCustomerProfile = (
  config: DatasourceConfig,
  customerId: DotyposCustomerId
): Effect.Effect<Customer, WorkspaceE2EError> =>
  readSyntheticCustomerProfile(config, customerId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            workspaceE2EError(
              "read synthetic Dotypos profile failed: the customer does not exist",
              { operation: "read synthetic Dotypos profile" }
            )
          ),
        onSome: Effect.succeed,
      })
    )
  );

const findSyntheticCustomerProfile = (
  config: DatasourceConfig,
  email: string
): Effect.Effect<readonly Customer[], WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    const result = yield* dotypos.findCustomer(
      { email, firstName: "E2E" },
      { lookupFields: ["email"] }
    );
    return "matches" in result ? result.matches : [];
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("find synthetic Dotypos profile", cause)
    )
  );

/**
 * Asserts the provider has no profile for the exact synthetic recipient:
 * the deployed sign-in request must not mutate Dotypos before verification.
 */
export const assertNoSyntheticCustomerProfile = (
  config: DatasourceConfig,
  email: string
): Effect.Effect<void, WorkspaceE2EError> =>
  findSyntheticCustomerProfile(config, email).pipe(
    Effect.flatMap((matches) =>
      matches.length === 0
        ? Effect.void
        : Effect.fail(
            workspaceE2EError(
              "Dotypos holds a profile for the synthetic recipient before verification",
              {
                diagnosticCode: "dotypos_account_fixture_mutation_failed",
                operation: "assert no synthetic Dotypos profile",
              }
            )
          )
    )
  );

export type SyntheticReservation = {
  readonly endsAt: Temporal.Instant;
  readonly reservationId: DotyposReservationId | undefined;
  readonly startsAt: Temporal.Instant;
};

/** Creates one confirmed synthetic reservation at an exact timestamp. */
const createSyntheticReservationAt = (
  config: DatasourceConfig,
  input: {
    readonly customerId: DotyposCustomerId;
    readonly seats?: number;
    readonly startsAtMillis: number;
    readonly window: "past" | "future";
  }
): Effect.Effect<SyntheticReservation, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    const tables = yield* dotypos.getTables().pipe(
      Effect.mapError(() =>
        workspaceE2EError("Synthetic fixture table inventory is Unknown", {
          diagnosticCode: "dotypos_account_fixture_mutation_failed",
          operation: "admit synthetic reservation",
        })
      )
    );
    const { table, observation } = yield* admitSyntheticReservation({
      config,
      tables,
      startsAtMillis: input.startsAtMillis,
      seats: input.seats ?? 1,
      window: input.window,
    });
    const startsAt = new Date(input.startsAtMillis);
    const endsAt = new Date(
      input.startsAtMillis + syntheticReservationDuration
    );
    const intent = yield* recordReservationIntent({
      owner: { customerId: input.customerId },
      startDate: startsAt,
      endDate: endsAt,
    });
    yield* recheckFixtureCapacityTime(observation);
    const reservation = yield* dotypos.createReservation({
      customerId: input.customerId,
      endDate: endsAt,
      seats: input.seats ?? 1,
      startDate: startsAt,
      status: "CONFIRMED",
      tableId: table.id,
    });
    yield* recordReservationResult(intent, { reservationId: reservation.id });
    log("Synthetic Dotypos reservation created");
    return {
      endsAt: Temporal.Instant.fromEpochMilliseconds(endsAt.getTime()),
      reservationId: reservation.id,
      startsAt: Temporal.Instant.fromEpochMilliseconds(startsAt.getTime()),
    };
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("create synthetic Dotypos reservation", cause)
    )
  );

/**
 * Creates one far-future reservation outside the checkout candidate range.
 * The account lane journals and cancels every returned provider reservation.
 */
export const createSyntheticReservation = (
  config: DatasourceConfig,
  input: { readonly customerId: DotyposCustomerId; readonly seats?: number }
): Effect.Effect<SyntheticReservation, WorkspaceE2EError> =>
  createSyntheticReservationAt(config, {
    ...input,
    window: "future",
    startsAtMillis: Date.now() + syntheticReservationFutureOffset,
  });

/**
 * Creates a recent past confirmed booking for the referral eligibility lane.
 * This synthetic reservation is paired with an exact locally paid row.
 */
export const createSyntheticReferralHistoryReservation = (
  config: DatasourceConfig,
  input: { readonly customerId: DotyposCustomerId }
): Effect.Effect<SyntheticReservation, WorkspaceE2EError> =>
  createSyntheticReservationAt(config, {
    ...input,
    window: "past",
    startsAtMillis: Date.now() + syntheticReservationPastOffset,
  });

export const cancelSyntheticReservation = (
  config: DatasourceConfig,
  reservationId: DotyposReservationId
): Effect.Effect<void, WorkspaceE2EError> =>
  cancelDotyposReservation(config, reservationId);
