import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { CurrentCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "@deskohub/workspace-backend/features/account/backend/customer-account-link.repository";
import { CustomerInvitedReservationsService } from "@deskohub/workspace-backend/features/customer-api/customer-invited-reservations.service";
import { spendCustomerRequestBudgets } from "@deskohub/workspace-backend/features/customer-api/customer-request-budget";
import { ReservationAccessService } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access.service";
import { makeReservationAccessReader } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-reader";
import { ReservationRecords } from "@deskohub/workspace-backend/features/reservation/backend/reservation-records";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { ReservationInvitees } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";
import { makeMemoryRequestBudget } from "@deskohub/workspace-backend/shared/backend/request-budget/memory-request-budget.test-utils";
import { Effect, Layer, Option } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import {
  dotyposHoldFixture,
  workspaceReservationFixture,
} from "@/features/reservation/backend/workspace-reservation.test-utils";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";

/** What Dotypos answers the whole site in 30 minutes. */
const sharedAllowance = 150;

/** Dotypos behind the shared allowance: once it is spent, every call fails. */
const makeLimitedDotypos = () => {
  let used = 0;
  const startsAt = Temporal.Now.instant().subtract({ minutes: 10 });
  const bookedNow = (id: string) => ({
    ...dotyposHoldFixture(id),
    startDate: startsAt.toString(),
    endDate: startsAt.add({ hours: 1 }).toString(),
    status: "CONFIRMED" as const,
  });
  const request = <A>(requests: number, answer: () => A) =>
    Effect.suspend(() => {
      if (used + requests > sharedAllowance) {
        return Effect.fail(
          new DotyposUnavailable({
            operation: "getReservation",
            reason: "rate-limited",
          })
        );
      }
      used += requests;
      return Effect.succeed(answer());
    });
  return Layer.mock(DotyposService, {
    getCustomer: (id) =>
      request(1, () => Option.some(dotyposCustomerFixture(id))),
    getReservationsByIds: (ids) =>
      request(1, () => new Map([...ids].map((id) => [id, bookedNow(id)]))),
    // The reservation, then its customer.
    getReservation: (id) =>
      request(2, () =>
        Option.some({
          reservation: bookedNow(id),
          customer: dotyposCustomerFixture(DotyposCustomerIdSchema.make(id)),
        })
      ),
  });
};

// Each order has a booker of its own.
const paidOfficeOrder = (id: WorkspaceReservationId) =>
  workspaceReservationFixture({
    id,
    dotyposReservationId: DotyposReservationIdSchema.make(id),
    dotyposCustomerId: DotyposCustomerIdSchema.make(`booker-${id}`),
    authorAccountId: customerAccountIdSchema.make(`booker-${id}`),
    reservationDetails: { kind: "office", seats: 1, dayCount: 1 },
  });

const invitedOrders = ["invited-1", "invited-2"].map((id) =>
  workspaceReservationIdSchema.make(id)
);

const openSite = async () => {
  const budget = makeMemoryRequestBudget();
  const dotyposLayer = makeLimitedDotypos();
  const codes = await Effect.runPromise(
    Effect.map(Effect.service(DotyposService), (dotypos) =>
      makeReservationAccessReader({
        authorizeViewer: () => Effect.succeed(Option.some("customer" as const)),
        findById: (id) => Effect.succeed(paidOfficeOrder(id)),
        isWithdrawn: () => Effect.succeed(false),
        dotypos,
        accessCodes: {
          resolveCustomerAccessCode: ({ reservedFrom, reservedUntil }) =>
            Effect.succeed({
              code: "synthetic",
              accessStartsAt: reservedFrom,
              accessEndsAt: reservedUntil,
            }),
        },
      })
    ).pipe(Effect.provide(dotyposLayer))
  );
  const customer = (name: string) => {
    const accountId = customerAccountIdSchema.make(name);
    const email = testEmailAddress(name);
    const createdAt = Temporal.Instant.from("2026-01-01T08:00:00Z");
    const invitations = CustomerInvitedReservationsService.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          dotyposLayer,
          ReservationRecords.Provider.pipe(Layer.provide(dotyposLayer)),
          Layer.mock(CurrentCustomerAccount, {
            requireActive: Effect.succeed({
              accountId,
              email,
              deletionRequested: false,
              displayName: null,
              accountCreatedAt: createdAt,
              accountUpdatedAt: createdAt,
            }),
          }),
          Layer.mock(CustomerAccountLinkRepository, {
            find: () => Effect.succeed(DotyposCustomerIdSchema.make(name)),
          }),
          Layer.mock(ReservationInvitees, {
            findInvitedReservations: () => Effect.succeed(invitedOrders),
          }),
          Layer.succeed(ReservationAccessService, codes),
          Layer.mock(WorkspaceReservationRepository, {
            findById: (id) => Effect.succeed(paidOfficeOrder(id)),
            findWithdrawn: () => Effect.succeed(new Set()),
          })
        )
      )
    );
    const withinBudget = <A, E>(
      endpoint: string,
      request: Effect.Effect<A, E>
    ) =>
      spendCustomerRequestBudgets({
        session: { accountId, email, locale: null },
        group: "reservations",
        endpoint,
      }).pipe(
        Effect.matchEffect({
          onFailure: () => Effect.succeed("refused" as const),
          onSuccess: () => request,
        }),
        Effect.provide(budget.layer),
        Effect.runPromise
      );

    return {
      readInvitations: () =>
        withinBudget(
          "listInvitedReservations",
          Effect.flatMap(
            Effect.service(CustomerInvitedReservationsService),
            (service) => service.load("en-US")
          ).pipe(
            Effect.provide(invitations),
            Effect.map(({ current }) => current.length)
          )
        ),
      openDoorCode: () =>
        withinBudget(
          "getReservationAccess",
          codes
            .getAccess({
              orderId: workspaceReservationIdSchema.make(`order-${name}`),
              locale: "en-US",
            })
            .pipe(Effect.map(({ state }) => state))
        ),
    };
  };
  return { customer };
};

describe("one account's reads beside another's door code", () => {
  test("an account that repeats its reads and door code until refused leaves the next account its door code", async () => {
    const site = await openSite();
    const first = site.customer("first");

    // Invitations from two bookers cost three Dotypos requests a read.
    const reads: unknown[] = [];
    while (reads.at(-1) !== "refused")
      reads.push(await first.readInvitations());
    const codes: unknown[] = [];
    while (codes.at(-1) !== "refused") codes.push(await first.openDoorCode());

    expect(reads[0]).toBe(2);
    expect(codes[0]).toBe("available");
    expect(await site.customer("second").openDoorCode()).toBe("available");
  });
});
