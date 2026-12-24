import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  type DotyposReservation,
  DotyposService,
} from "@deskohub/dotypos";
import { reservationPaymentAuthorization } from "@deskohub/workspace-backend/features/checkout/reopen-payment-page-rpc";
import { issueReservationInvitationCookie } from "@deskohub/workspace-backend/features/reservation/backend/reservation-invitation-capability";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  CurrentCustomerAccount,
  CustomerAccountAccessError,
} from "@/features/account";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import { CustomerAccountReservationOwnership } from "@/features/account/backend/customer-account-reservation-ownership";
import { WorkspaceCheckoutAccessCodeService } from "@/features/checkout/backend/reservation/access-code.service";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { reservationInviteeIdSchema } from "@/features/reservation-invitees/reservation-invitee";
import { ReviewSandbox } from "@/features/review-accounts";
import { ReservationAccessService } from "./reservation-access.service";
import {
  createReservationAccessCookieCapability,
  sealReservationAccessCookie,
} from "./reservation-access-cookie";
import { ReservationAuthorizationService } from "./reservation-authorization.service";

const orderId = workspaceReservationIdSchema.make("held-reservation-link");
const inviteeId = reservationInviteeIdSchema.make(
  "72823c14-d2de-4a19-94ec-8b70ad590242"
);
const code = ["synthetic", "code"].join("-");
const at = (instant: string) => Temporal.Instant.from(instant);

/** The link is opened three days before a booking on 20 June, 10:00 Prague. */
const openedAt = at("2026-06-17T10:00:00Z");
const openingDay = at("2026-06-19T22:00:00Z");
const booking = {
  startDate: "2026-06-20T08:00:00Z",
  endDate: "2026-06-20T10:00:00Z",
  status: "CONFIRMED",
} satisfies Partial<DotyposReservation>;

const viewers = ["customer", "invitee"] as const;
type Viewer = (typeof viewers)[number];

const setCookieOf = async (viewer: Viewer) => {
  const options = { now: () => openedAt.epochMilliseconds };
  if (viewer === "invitee") {
    const { value } = await Effect.runPromise(
      issueReservationInvitationCookie(
        { orderId, inviteeId, locale: "en-US" },
        options
      )
    );
    return { invitationCookie: value };
  }
  const capability = await Effect.runPromise(
    createReservationAccessCookieCapability(
      { orderId, locale: "en-US" },
      options
    )
  );
  return {
    accessCookie: await Effect.runPromise(
      sealReservationAccessCookie({ orderId, capability }, options)
    ),
  };
};

type Visit = {
  readonly now: Temporal.Instant;
  /** The visitor's cookie; none for a browser that lost or never had one. */
  readonly cookie: Awaited<ReturnType<typeof setCookieOf>> | undefined;
  readonly live?: Partial<DotyposReservation>;
  readonly removedGuest?: boolean;
  /** The customer withdrew, and the cancellation is still under way. */
  readonly withdrawn?: boolean;
};

const provideVisit = ({
  now,
  live,
  removedGuest = false,
  withdrawn = false,
}: Visit) => {
  const signedOut = Effect.fail(
    new CustomerAccountAccessError({ reason: "unauthenticated" })
  );
  const record = { ...booking, ...live };
  const dependencies = Layer.mergeAll(
    Layer.succeed(CustomerAccountReservationOwnership, {
      activeAccountId: signedOut,
      activeAccount: signedOut,
      resolve: signedOut,
    }),
    Layer.mock(ReservationInvitees, {
      hasInvitation: (_orderId, id) =>
        Effect.succeed(!removedGuest && id === inviteeId),
      findInvitedReservations: () => Effect.succeed([]),
    }),
    Layer.mock(ReviewSandbox, { isOrderOf: () => Effect.succeed(false) }),
    Layer.mock(WorkspaceReservationRepository, {
      findById: () =>
        Effect.succeed({
          id: orderId,
          paymentState: "paid",
          reservationState: "confirmed",
          dotyposReservationId: "provider-reservation-id",
          dotyposCustomerId: DotyposCustomerIdSchema.make("customer-id"),
          reservationDetails: {
            kind: "cowork",
            entryTier: "basic",
            coffee: false,
          },
        }),
      isWithdrawn: () => Effect.succeed(withdrawn),
      isBookingRunning: () =>
        Effect.succeed(
          record.status === "CONFIRMED" &&
            !withdrawn &&
            Temporal.Instant.compare(now, at(record.endDate)) < 0
        ),
    }),
    Layer.mock(DotyposService, {
      getReservation: () =>
        Effect.succeed(
          Option.some({
            reservation: {
              id: "provider-reservation-id",
              seats: "1",
              ...record,
            },
          })
        ),
      getCustomer: () => Effect.succeed(Option.none()),
    }),
    Layer.succeed(WorkspaceCheckoutAccessCodeService, {
      resolveCustomerAccessCode: ({ reservedFrom, reservedUntil }) =>
        Effect.succeed({
          code,
          accessStartsAt: reservedFrom,
          accessEndsAt: reservedUntil,
        }),
    })
  );
  const authorization = ReservationAuthorizationService.Default.pipe(
    Layer.provide(dependencies)
  );
  return Layer.mergeAll(
    dependencies,
    Layer.mock(CurrentCustomerAccount, { requireActive: signedOut }),
    Layer.mock(CustomerAccountLinkRepository, {}),
    Layer.mock(WorkspaceDatabase, {}),
    authorization,
    ReservationAccessService.Default.pipe(
      Layer.provide(Layer.merge(dependencies, authorization))
    )
  );
};

/** Runs with the cookies' clock at `now`. */
const atTime = async <A>(now: Temporal.Instant, run: () => Promise<A>) => {
  const realNow = Date.now;
  Date.now = () => now.epochMilliseconds;
  try {
    return await run();
  } finally {
    Date.now = realNow;
  }
};

/** Opens the access page, with the application and the cookie at one time. */
const visit = (input: Visit) =>
  atTime(input.now, () =>
    TestClock.setTime(input.now.epochMilliseconds).pipe(
      Effect.andThen(
        Effect.flatMap(ReservationAccessService, (service) =>
          service.getAccess({ orderId, locale: "en-US", ...input.cookie })
        )
      ),
      Effect.provide(provideVisit(input)),
      Effect.provide(TestClock.layer()),
      Effect.runPromise
    )
  );

/** Opens the status page, which only the customer's link does. */
const seesStatus = (input: Visit) =>
  atTime(input.now, () =>
    Effect.flatMap(ReservationAuthorizationService, (service) =>
      service.isAuthorized({
        orderId,
        locale: "en-US",
        permission: "view-status",
        ...input.cookie,
      })
    ).pipe(Effect.provide(provideVisit(input)), Effect.runPromise)
  );

describe.each(viewers)("a %s who opened their emailed link", (viewer) => {
  test("comes back days later until the booking ends", async () => {
    const cookie = await setCookieOf(viewer);

    for (const [now, state] of [
      [openedAt.add({ hours: 1 }), "upcoming"],
      [openedAt.add({ hours: 25 }), "upcoming"],
      [openingDay, "available"],
      [at("2026-06-20T09:59:59Z"), "available"],
    ] as const) {
      expect(await visit({ now, cookie })).toMatchObject({ state, viewer });
    }
    expect(await visit({ now: at(booking.endDate), cookie })).toEqual({
      state: "invalid_link",
      reopenLink: true,
    });
  });

  test("follows the booking when it is moved or extended", async () => {
    const cookie = await setCookieOf(viewer);
    const moved = {
      startDate: "2026-07-20T08:00:00Z",
      endDate: "2026-07-20T10:00:00Z",
    };

    expect(
      await visit({ now: at("2026-07-01T10:00:00Z"), cookie, live: moved })
    ).toMatchObject({ state: "upcoming" });
    expect(
      await visit({ now: at("2026-07-20T09:00:00Z"), cookie, live: moved })
    ).toMatchObject({ state: "available" });
    expect(
      await visit({
        now: at("2026-06-20T11:00:00Z"),
        cookie,
        live: { endDate: "2026-06-20T12:00:00Z" },
      })
    ).toMatchObject({ state: "available" });
  });

  test("sees no PIN once the booking is cancelled", async () => {
    const cookie = await setCookieOf(viewer);

    expect(
      await visit({ now: openingDay, cookie, live: { status: "CANCELLED" } })
    ).toMatchObject({ state: "unavailable", reason: "reservation-state" });
  });

  test("sees no PIN and no date for it once the customer withdrew", async () => {
    const cookie = await setCookieOf(viewer);

    for (const now of [openedAt.add({ hours: 1 }), openingDay]) {
      expect(await visit({ now, cookie, withdrawn: true })).toEqual({
        state: "unavailable",
        reason: "reservation-state",
        ...(viewer === "invitee" && { viewer }),
      });
    }
  });
});

test("a removed guest loses access at once and isn't sent back to their link", async () => {
  const cookie = await setCookieOf("invitee");

  for (const now of [openedAt.add({ hours: 1 }), openingDay]) {
    expect(await visit({ now, cookie, removedGuest: true })).toEqual({
      state: "invalid_link",
    });
  }
});

test("a browser that dropped its 24-hour cookie is asked to open the link again", async () => {
  expect(await visit({ now: openingDay, cookie: undefined })).toEqual({
    state: "invalid_link",
    reopenLink: true,
  });
});

test("the customer's link opens the status page until the booking ends or is cancelled", async () => {
  const cookie = await setCookieOf("customer");

  expect(await seesStatus({ now: openingDay, cookie })).toBe(true);
  expect(await seesStatus({ now: at(booking.endDate), cookie })).toBe(false);
  expect(
    await seesStatus({
      now: openingDay,
      cookie,
      live: { status: "CANCELLED" },
    })
  ).toBe(false);
  expect(await seesStatus({ now: openingDay, cookie, withdrawn: true })).toBe(
    false
  );
});

test("the backend's status and payment reads follow the same rule", async () => {
  const cookie = await setCookieOf("customer");
  const mayRead = (now: Temporal.Instant) =>
    atTime(now, () =>
      Effect.flatMap(reservationPaymentAuthorization, (authorize) =>
        authorize({ orderId, ...cookie })
      ).pipe(Effect.provide(provideVisit({ now, cookie })), Effect.runPromise)
    );

  expect(await mayRead(openedAt.add({ hours: 1 }))).toBe(true);
  expect(await mayRead(openingDay)).toBe(true);
  expect(await mayRead(at(booking.endDate))).toBe(false);
});
