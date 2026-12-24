import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { AlgoPinSchema } from "@deskohub/igloohome";
import {
  type RecordedEnd,
  recordingEnd,
} from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { Context, Effect, Layer } from "effect";
import {
  type FulfillmentRetryOutcome,
  ReservationFulfillment,
} from "@/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import {
  WorkspaceReservationDetailsError,
  WorkspaceReservationService,
} from "@/features/reservation/backend/workspace-reservation.service";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  type ReservationAccessGrant,
  ReservationAccessService,
} from "@/features/reservation-access";
import { reservationAccessGrantIdSchema } from "@/features/reservation-access/reservation-access";
import {
  ReservationAccessAdministration,
  ReservationAccessAdministrationError,
} from "./reservation-access-administration.service";

const reservationId = workspaceReservationIdSchema.make("reservation-id");
const baseGrant: ReservationAccessGrant = {
  id: reservationAccessGrantIdSchema.make("grant-id"),
  reservationId,
  provider: "igloohome",
  credentialType: "algopin_hourly",
  deviceId: "EK1",
  state: "failed",
  providerCredentialId: null,
  accessName: "Deskohub grant-id",
  scheduledAccessStartsAt: Temporal.Instant.from("2099-07-01T08:00:00Z"),
  accessStartsAt: Temporal.Instant.from("2099-07-01T08:00:00Z"),
  accessEndsAt: Temporal.Instant.from("2099-07-01T16:00:00Z"),
  provisioningStartedAt: null,
  issuedAt: null,
  failedAt: Temporal.Instant.from("2099-06-01T08:00:00Z"),
  failureCode: "provider_request_rejected",
  createdAt: Temporal.Instant.from("2099-06-01T08:00:00Z"),
  updatedAt: Temporal.Instant.from("2099-06-01T08:00:00Z"),
};

const reservation = {
  id: reservationId,
  dotyposCustomerId: "customer-id",
  dotyposReservationId: "dotypos-id",
  reservationDetails: { kind: "cowork" as const },
  locale: "en-US" as const,
  customer: {},
  reservedFrom: baseGrant.accessStartsAt,
  reservedUntil: baseGrant.accessEndsAt,
  seats: 1,
};

const runMutation = (
  mutation: Parameters<ReservationAccessAdministration["Service"]["mutate"]>[0],
  grant: ReservationAccessGrant = baseGrant,
  fulfilled: FulfillmentRetryOutcome = "nothing_owed",
  target: Effect.Effect<
    typeof reservation,
    WorkspaceReservationDetailsError
  > = Effect.succeed(reservation),
  resume = false
) => {
  const issueForReservation = mock(() =>
    Effect.succeed({
      grantId: grant.id,
      accessCode: AlgoPinSchema.make("1".repeat(7)),
      accessStartsAt: grant.accessStartsAt,
      accessEndsAt: grant.accessEndsAt,
    })
  );
  const retryFulfillment = mock(() => Effect.succeed(fulfilled));
  const confirmProviderCredentialRemoved = mock(
    (
      _reservationId: typeof reservationId,
      stateAfterRemoval: "expired" | "failed" = "failed"
    ) => Effect.succeed({ ...grant, state: stateAfterRemoval })
  );
  const ends: RecordedEnd[] = [];
  let loadCount = 0;
  const loadGrant = mock(() =>
    Effect.succeed(
      loadCount++ === 0 ? grant : { ...grant, state: "issued" as const }
    )
  );

  return {
    ends,
    issueForReservation,
    retryFulfillment,
    confirmProviderCredentialRemoved,
    result: Effect.gen(function* () {
      const administration = yield* ReservationAccessAdministration;
      return yield* recordingEnd(
        `administration.mutateReservationAccess.${mutation.kind}`,
        resume
          ? administration.resumeInterruptedMutation(
              mutation.reservationId,
              mutation.kind
            )
          : administration.mutate(mutation),
        ends
      );
    }).pipe(
      Effect.provide(
        ReservationAccessAdministration.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ReservationAccessService, {
                loadGrant,
                issueForReservation,
                confirmProviderCredentialRemoved,
              }),
              Layer.mock(WorkspaceReservationService, {
                getAccessTarget: mock(() => target),
              }),
              Layer.mock(ReservationFulfillment, {
                retry: retryFulfillment,
              })
            )
          )
        )
      ),
      Effect.runPromise
    ),
  };
};

describe("ReservationAccessAdministration", () => {
  test("retries a definitively failed grant through current reservation timing and fulfillment", async () => {
    const harness = runMutation({ kind: "retry-failed", reservationId });

    expect((await harness.result).state).toBe("issued");
    expect(harness.issueForReservation).toHaveBeenCalledWith({
      reservationId,
      reservedFrom: reservation.reservedFrom,
      reservedUntil: reservation.reservedUntil,
    });
    expect(harness.retryFulfillment).toHaveBeenCalledWith(reservationId);
    expect(harness.confirmProviderCredentialRemoved).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "refreshes issued access using the current reservation window (resumed: %s)",
    async (resume) => {
      const harness = runMutation(
        { kind: "reissue", reservationId },
        { ...baseGrant, state: "issued" },
        "nothing_owed",
        Effect.succeed(reservation),
        resume
      );
      expect((await harness.result).state).toBe("issued");
      expect(harness.issueForReservation).toHaveBeenCalledWith({
        reservationId,
        reservedFrom: reservation.reservedFrom,
        reservedUntil: reservation.reservedUntil,
      });
      expect(harness.retryFulfillment).toHaveBeenCalledWith(reservationId);
    }
  );

  test("retries a pending grant whose issuance never ran, as a restored reservation's", async () => {
    const harness = runMutation(
      { kind: "retry-failed", reservationId },
      { ...baseGrant, state: "pending", failedAt: null, failureCode: null }
    );

    expect((await harness.result).state).toBe("issued");
    expect(harness.issueForReservation).toHaveBeenCalledWith({
      reservationId,
      reservedFrom: reservation.reservedFrom,
      reservedUntil: reservation.reservedUntil,
    });
  });

  test("refuses to retry an expired grant", async () => {
    const harness = runMutation(
      { kind: "retry-failed", reservationId },
      { ...baseGrant, state: "expired", failedAt: null, failureCode: null }
    );

    await expect(harness.result).rejects.toMatchObject({
      reason: "invalid_state",
    });
    expect(harness.issueForReservation).not.toHaveBeenCalled();
  });

  test("requires provider removal confirmation before retrying uncertain access", async () => {
    const uncertain = { ...baseGrant, state: "uncertain" as const };
    const rejected = runMutation(
      { kind: "retry-failed", reservationId },
      uncertain
    );

    await expect(rejected.result).rejects.toBeInstanceOf(
      ReservationAccessAdministrationError
    );
    expect(rejected.issueForReservation).not.toHaveBeenCalled();

    const confirmed = runMutation(
      {
        kind: "confirm-provider-credential-removed",
        providerCredentialRemoved: true,
        reservationId,
      },
      uncertain
    );
    expect((await confirmed.result).state).toBe("issued");
    expect(confirmed.confirmProviderCredentialRemoved).toHaveBeenCalledWith(
      reservationId
    );
  });

  test.each([false, true])(
    "confirms removal without reissuing if a booking was cancelled after ambiguous issuance (resumed: %s)",
    async (resume) => {
      const harness = runMutation(
        {
          kind: "confirm-provider-credential-removed",
          providerCredentialRemoved: true,
          reservationId,
        },
        {
          ...baseGrant,
          state: resume ? "failed" : "uncertain",
          failureCode: resume
            ? "provider_credential_removed"
            : "provider_outcome_ambiguous",
        },
        "nothing_owed",
        Effect.fail(
          new WorkspaceReservationDetailsError({
            reservationId,
            errorCode: "reservation_access_unavailable",
            message: "The booking has been cancelled.",
          })
        ),
        resume
      );
      expect(await harness.result).toMatchObject({ state: "expired" });
      expect(harness.issueForReservation).not.toHaveBeenCalled();
    }
  );

  test.each([false, true])(
    "expires access after confirmed removal for an ended confirmed booking (resumed: %s)",
    async (resume) => {
      const harness = runMutation(
        {
          kind: "confirm-provider-credential-removed",
          providerCredentialRemoved: true,
          reservationId,
        },
        {
          ...baseGrant,
          state: resume ? "failed" : "uncertain",
          failureCode: resume
            ? "provider_credential_removed"
            : "provider_outcome_ambiguous",
        },
        "nothing_owed",
        Effect.succeed({
          reservedFrom: Temporal.Instant.from("2000-01-01T10:00:00Z"),
          reservedUntil: Temporal.Instant.from("2000-01-01T12:00:00Z"),
        }),
        resume
      );
      expect(await harness.result).toMatchObject({ state: "expired" });
      expect(harness.issueForReservation).not.toHaveBeenCalled();
    }
  );

  test("keeps removal confirmable after a temporary eligibility read failure", async () => {
    const mutation = {
      kind: "confirm-provider-credential-removed",
      providerCredentialRemoved: true,
      reservationId,
    } as const;
    const uncertain = {
      ...baseGrant,
      state: "uncertain" as const,
      failureCode: "provider_outcome_ambiguous",
    };
    const failed = runMutation(
      mutation,
      uncertain,
      "nothing_owed",
      Effect.fail(
        new WorkspaceReservationDetailsError({
          reservationId,
          errorCode: "dotypos_reservation_load_failed",
          message: "Fixture provider unavailable",
        })
      )
    );
    await expect(failed.result).rejects.toMatchObject({
      reason: "retryable_failure",
    });
    expect(failed.confirmProviderCredentialRemoved).not.toHaveBeenCalled();

    const retry = runMutation(
      mutation,
      uncertain,
      "nothing_owed",
      Effect.fail(
        new WorkspaceReservationDetailsError({
          reservationId,
          errorCode: "reservation_access_unavailable",
          message: "Fixture booking cancelled",
        })
      )
    );
    expect(await retry.result).toMatchObject({ state: "expired" });
  });

  test("returns issued access for a repeated recovery request", async () => {
    const harness = runMutation(
      { kind: "retry-failed", reservationId },
      { ...baseGrant, state: "issued" }
    );

    expect((await harness.result).state).toBe("issued");
    expect(harness.issueForReservation).not.toHaveBeenCalled();
  });

  test.each([
    ["mutation", false],
    ["resumed mutation", true],
  ] as const)(
    "records whether a %s changed the grant",
    async (_kind, resume) => {
      const recordedEnds = async (
        kind:
          | "retry-failed"
          | "reissue"
          | "confirm-provider-credential-removed",
        state: ReservationAccessGrant["state"]
      ) => {
        const harness = runMutation(
          { kind, reservationId },
          { ...baseGrant, state },
          "nothing_owed",
          Effect.succeed(reservation),
          resume
        );
        await harness.result;
        return harness.ends;
      };

      expect(await recordedEnds("retry-failed", "failed")).toEqual([
        { outcome: "succeeded" },
      ]);
      expect(await recordedEnds("reissue", "issued")).toEqual([
        { outcome: "replayed" },
      ]);
      expect(await recordedEnds("retry-failed", "issued")).toEqual([
        { outcome: "replayed" },
      ]);
      expect(
        await recordedEnds("confirm-provider-credential-removed", "expired")
      ).toEqual([{ outcome: "replayed" }]);
    }
  );

  test("allows reconciliation only after a provisioning claim is stale", async () => {
    const fresh = runMutation(
      {
        kind: "confirm-provider-credential-removed",
        providerCredentialRemoved: true,
        reservationId,
      },
      {
        ...baseGrant,
        state: "provisioning",
        provisioningStartedAt: Temporal.Now.instant(),
      }
    );
    await expect(fresh.result).rejects.toMatchObject({
      reason: "invalid_state",
    });
    expect(fresh.confirmProviderCredentialRemoved).not.toHaveBeenCalled();

    const stale = runMutation(
      {
        kind: "confirm-provider-credential-removed",
        providerCredentialRemoved: true,
        reservationId,
      },
      {
        ...baseGrant,
        state: "provisioning",
        provisioningStartedAt: Temporal.Now.instant().subtract({ minutes: 2 }),
      }
    );
    expect((await stale.result).state).toBe("issued");
    expect(stale.confirmProviderCredentialRemoved).toHaveBeenCalledWith(
      reservationId
    );
  });

  test("reports issued access when later fulfillment recovery fails", async () => {
    const harness = runMutation(
      { kind: "retry-failed", reservationId },
      baseGrant,
      "incomplete"
    );

    expect((await harness.result).state).toBe("issued");
    expect(harness.retryFulfillment).toHaveBeenCalledWith(reservationId);
  });

  test("classifies failures before issuance as safe to retry", async () => {
    const harness = runMutation(
      { kind: "retry-failed", reservationId },
      baseGrant,
      "nothing_owed",
      Effect.fail(new Error("Dotypos unavailable"))
    );

    await expect(harness.result).rejects.toMatchObject({
      reason: "retryable_failure",
    });
    expect(harness.issueForReservation).not.toHaveBeenCalled();
  });

  test("classifies permanently ineligible reservations as invalid", async () => {
    const harness = runMutation(
      { kind: "retry-failed", reservationId },
      baseGrant,
      "nothing_owed",
      Effect.fail(
        new WorkspaceReservationDetailsError({
          reservationId,
          errorCode: "reservation_access_unavailable",
          message: "Reservation access is not available for recovery.",
        })
      )
    );

    await expect(harness.result).rejects.toMatchObject({
      reason: "invalid_state",
    });
    expect(harness.issueForReservation).not.toHaveBeenCalled();
  });

  test("resumes interrupted requests only from safe grant states", async () => {
    const failed = runMutation(
      { kind: "retry-failed", reservationId },
      baseGrant,
      "nothing_owed",
      Effect.succeed(reservation),
      true
    );
    expect((await failed.result).state).toBe("issued");
    expect(failed.issueForReservation).toHaveBeenCalledTimes(1);

    const pending = runMutation(
      { kind: "retry-failed", reservationId },
      { ...baseGrant, state: "pending" },
      "nothing_owed",
      Effect.succeed(reservation),
      true
    );
    expect((await pending.result).state).toBe("issued");
    expect(pending.issueForReservation).toHaveBeenCalledTimes(1);

    const uncertain = runMutation(
      { kind: "retry-failed", reservationId },
      { ...baseGrant, state: "uncertain" },
      "nothing_owed",
      Effect.succeed(reservation),
      true
    );
    await expect(uncertain.result).rejects.toMatchObject({
      reason: "invalid_state",
    });
    expect(uncertain.issueForReservation).not.toHaveBeenCalled();
  });
});

describe("ReservationAccessAdministration.perOperation", () => {
  /**
   * An implementation that, like fulfillment's analytics, reads the author's
   * consent once per instance and returns the grant named after it.
   */
  const consentReading = (hold: Effect.Effect<void> = Effect.void) => {
    let consent = "grant";
    let builds = 0;
    class ConsentRead extends Context.Service<ConsentRead, string>()(
      "test/ConsentRead"
    ) {}
    const implementation = Layer.effect(
      ReservationAccessAdministration,
      Effect.map(Effect.service(ConsentRead), (read) => {
        const answer = Effect.as(hold, { ...baseGrant, id: read });
        return {
          mutate: () => answer,
          resumeInterruptedMutation: () => answer,
        };
      })
    ).pipe(
      Layer.provide(
        Layer.sync(ConsentRead, () => {
          builds += 1;
          return `${consent}-${builds}`;
        })
      )
    );
    return {
      implementation,
      withdraw: () => {
        consent = "withdraw";
      },
    };
  };

  test("reads consent again for each operation of a service built once", async () => {
    const { implementation, withdraw } = consentReading();

    const ids = await Effect.gen(function* () {
      const administration = yield* ReservationAccessAdministration;
      const first = yield* administration.mutate({
        kind: "retry-failed",
        reservationId,
      });
      withdraw();
      const second =
        yield* administration.resumeInterruptedMutation(reservationId);
      return [first.id, second.id];
    }).pipe(
      Effect.provide(
        ReservationAccessAdministration.perOperation(implementation)
      ),
      Effect.runPromise
    );

    expect(ids).toEqual(["grant-1", "withdraw-2"]);
  });

  test("gives overlapping operations their own instance", async () => {
    let started = 0;
    const allStarted = Promise.withResolvers<void>();
    // Each operation waits until all three are running, so they overlap.
    const { implementation } = consentReading(
      Effect.suspend(() => {
        started += 1;
        if (started === 3) allStarted.resolve();
        return Effect.promise(() => allStarted.promise);
      })
    );

    const ids = await Effect.gen(function* () {
      const administration = yield* ReservationAccessAdministration;
      return yield* Effect.all(
        [1, 2, 3].map(() =>
          administration.mutate({ kind: "retry-failed", reservationId })
        ),
        { concurrency: "unbounded" }
      );
    }).pipe(
      Effect.provide(
        ReservationAccessAdministration.perOperation(implementation)
      ),
      Effect.runPromise
    );

    expect(new Set(ids.map(({ id }) => id)).size).toBe(3);
  });
});
