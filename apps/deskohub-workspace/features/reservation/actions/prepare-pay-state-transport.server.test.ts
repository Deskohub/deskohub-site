import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { savedConsentCookie } from "@deskohub/workspace-domain/shared/utils/consent-cookie.test-utils";
import {
  PreparePayStateRequest,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";
import { preparePayStateInputSchema } from "./prepare-pay-state.schema";

const accountId = "synthetic-account";
const orderId = "72823c14-d2de-4a19-94ec-8b70ad590242";
const expiresAt = "2099-07-01T10:00:00Z";
const readCookie = mock(() => ({ value: "SYNTHETIC" }));
const setCookie = mock(() => {});
const updateTag = mock((_tag: string) => {});
const requests: (typeof PreparePayStateRequest.Type)[] = [];
let cleanup = false;
let forgetReferral = false;
let analytics = false;
let replyDelay = 0;
let bookedAlready:
  | { readonly payment?: "pending"; readonly noOtherPlace?: true }
  | undefined;
let rejection:
  | {
      readonly reason?: "not_booked" | "entry_pack_unavailable";
      readonly earlierBookingReleased?: true;
    }
  | undefined;
const publish = mock(() => Effect.succeed("published" as const));

mock.module("server-only", () => ({}));
const cache = await import("next/cache");
mock.module("next/cache", () => ({ ...cache, updateTag }));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: readCookie, set: setCookie }),
  headers: async () => new Headers(),
}));
mock.module("@/shared/backend/queue/vercel-queue-publisher", () => ({
  VercelQueuePublisher: Layer.succeed(QueuePublisher, {
    publish,
  }),
}));
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  RequestCaller: { protectedReservation: () => ({}) },
  withWorkspaceRpcClient: (
    _caller: Parameters<
      typeof import("@/shared/rpc/workspace-rpc-client.server").withWorkspaceRpcClient
    >[0],
    _preview: undefined,
    call: (client: {
      readonly preparePayState: typeof preparePayState;
    }) => Effect.Effect<object>
  ) => call({ preparePayState }),
}));

const preparePayState = (payload: typeof PreparePayStateRequest.Type) =>
  Effect.sync(() => {
    requests.push(Schema.decodeUnknownSync(PreparePayStateRequest)(payload));
    if (bookedAlready) {
      return {
        invalidated: [],
        result: {
          status: "existing_booking",
          accountId,
          orderId,
          ...bookedAlready,
        },
      };
    }
    return {
      invalidated: [
        workspaceCacheTags.reservations,
        workspaceCacheTags.reservationRecords,
      ],
      result: rejection
        ? { status: "rejected", reason: "unavailable", ...rejection }
        : {
            status: "ready",
            accountId,
            orderId,
            redirectUrl: "/en-US/checkout/pay",
            payStateToken: "synthetic.iv.payload.tag",
            expiresAt,
            ...(forgetReferral && { forgetReferral: true }),
            ...(cleanup && {
              cleanup: [{ orderId, reservationHoldExpiresAt: expiresAt }],
            }),
            ...(analytics && {
              analytics: [
                {
                  _tag: "ReservationStarted",
                  reservationId: orderId,
                  timestamp: "2099-07-01T09:30:00Z",
                },
              ],
            }),
          },
    };
  }).pipe(Effect.delay(replyDelay));

const { preparePayStateRemotely } = await import(
  "./prepare-pay-state-transport.server"
);
const { CurrentWorkspaceRequestHeaders } = await import(
  "@/shared/backend/workspace-request-context"
);

const { withActionDeadline } = await import(
  "@/shared/backend/workspace-action"
);

const { CheckoutAnalytics } = await import(
  "@/features/checkout/backend/analytics"
);

const book = (
  input: {
    readonly referrals?: boolean;
    readonly cookie?: string;
    readonly absentOptionals?: boolean;
    readonly ownBookingChoice?: { readonly besides?: string };
  } = {}
) =>
  preparePayStateRemotely(
    Schema.decodeUnknownSync(preparePayStateInputSchema)({
      locale: "en-US",
      checkoutSessionId: "synthetic-session",
      checkoutAttemptId: "synthetic-attempt",
      advertisedPriceToken: "synthetic-token",
      ...(input.ownBookingChoice && {
        ownBookingChoice: input.ownBookingChoice,
      }),
      ...(input.absentOptionals && { marketingConsent: undefined }),
      reservation: {
        ...(input.absentOptionals && { stay: undefined }),
        kind: "cowork",
        entryTier: "open-space",
        date: "2099-07-01",
        coffee: false,
        name: "Synthetic Visitor",
        email: testEmailAddress("checkout-rpc"),
        phone: "+420 777 777 777",
      },
    }),
    undefined
  ).pipe(
    Effect.provideService(
      CurrentWorkspaceRequestHeaders,
      new Headers(input.cookie ? { cookie: input.cookie } : {})
    ),
    Effect.provide(ReferralReleaseGate.fromDecision(input.referrals ?? false))
  );

beforeEach(() => {
  readCookie.mockReset();
  readCookie.mockImplementation(() => ({ value: "SYNTHETIC" }));
  setCookie.mockClear();
  updateTag.mockClear();
  requests.length = 0;
  cleanup = false;
  forgetReferral = false;
  analytics = false;
  replyDelay = 0;
  rejection = undefined;
  bookedAlready = undefined;
  publish.mockClear();
});

test("omits explicit undefined fields at both levels of the RPC submission", async () => {
  const result = await Effect.runPromise(book({ absentOptionals: true }));
  expect(result).toMatchObject({ status: "ready", accountId });
  const submission = requests[0]?.submission;
  expect(submission).toBeDefined();
  expect(submission).not.toHaveProperty("marketingConsent");
  expect(submission).not.toHaveProperty("reservation.stay");
});

test("omits an absent consent timestamp and applies returned cache tags", async () => {
  const cookie = savedConsentCookie({ categories: ["necessary"] });
  const result = await Effect.runPromise(book({ cookie }));
  expect(result.status).toBe("ready");
  expect(requests[0]?.analyticsConsent).toMatchObject({
    decision: "withdraw",
    locale: "en-US",
  });
  expect(Object.hasOwn(requests[0]?.analyticsConsent ?? {}, "decidedAt")).toBe(
    false
  );
  expect(updateTag.mock.calls.flat()).toEqual([
    workspaceCacheTags.reservations,
    workspaceCacheTags.reservationRecords,
  ]);
});

test.each([false, true])(
  "forwards a referral cookie only when referrals are released (%s)",
  async (referrals) => {
    await Effect.runPromise(book({ referrals }));
    expect(readCookie).toHaveBeenCalledTimes(referrals ? 1 : 0);
    expect(requests[0]?.referralCode).toBe(referrals ? "SYNTHETIC" : undefined);
  }
);

test("omits an invalid referral code and leaves the cookie alone", async () => {
  readCookie.mockReturnValue({ value: "??" });
  forgetReferral = true;
  const result = await Effect.runPromise(book({ referrals: true }));
  expect(result).not.toHaveProperty("settledReferralCode");
  expect(requests[0]).not.toHaveProperty("referralCode");
  expect(setCookie).not.toHaveBeenCalled();
});

test("normalizes the forwarded code and reports settlement to the browser", async () => {
  readCookie.mockReturnValue({ value: " synthetic " });
  forgetReferral = true;
  const result = await Effect.runPromise(book({ referrals: true }));
  expect(requests[0]?.referralCode).toBe("SYNTHETIC");
  expect(result).toHaveProperty("settledReferralCode", "SYNTHETIC");
  expect(setCookie).not.toHaveBeenCalled();
});

// The backend schedules the hold's cleanup itself; a schedule it still
// returns is not published again here.
test("leaves hold cleanup a backend still returns unscheduled", async () => {
  cleanup = true;
  const result = await Effect.runPromise(book());
  expect(result.status).toBe("ready");
  expect(publish).not.toHaveBeenCalled();
});

test("keeps a late successful RPC reply when the analytics lookup stalls", async () => {
  analytics = true;
  replyDelay = 5999;
  const live = CheckoutAnalytics.Live;
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        CheckoutAnalytics.Live = Layer.mock(CheckoutAnalytics, {
          reservationStarted: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never)
            ),
        });
        const booking = yield* Effect.forkChild(
          Effect.sleep("3 seconds").pipe(
            Effect.andThen(book()),
            withActionDeadline("10 seconds")
          )
        );
        yield* TestClock.adjust("3 seconds");
        yield* TestClock.adjust("5999 millis");
        yield* Deferred.await(started);
        yield* TestClock.adjust("1001 millis");
        expect((yield* Fiber.join(booking)).status).toBe("ready");
      }).pipe(Effect.provide(TestClock.layer()))
    );
  } finally {
    CheckoutAnalytics.Live = live;
  }
});

test("leads to the booking the same submission already made", async () => {
  bookedAlready = {};
  const result = await Effect.runPromise(book());
  if (result.status !== "existing_booking") throw new Error(result.status);
  expect(new URL(result.redirectUrl, "https://deskohub.test").pathname).toBe(
    `/en-US/reservation/status/${orderId}`
  );
  // A backend from before the choice says nothing about the payment.
  expect(result).not.toHaveProperty("payment");
});

test("passes on the customer's booking and their choice to book beside it", async () => {
  bookedAlready = { payment: "pending", noOtherPlace: true };
  expect(
    await Effect.runPromise(book({ ownBookingChoice: { besides: orderId } }))
  ).toMatchObject({
    status: "existing_booking",
    accountId,
    orderId,
    payment: "pending",
    noOtherPlace: true,
  });
  expect(requests.at(-1)?.submission).toMatchObject({
    ownBookingChoice: { besides: orderId },
  });
});

test("tells an edit that lost the earlier booking apart from any other refusal", async () => {
  const released = { earlierBookingReleased: true } as const;
  const messageOf = async (answer: NonNullable<typeof rejection>) => {
    rejection = answer;
    const failure = await Effect.runPromise(Effect.flip(book()));
    if (!(failure instanceof PublicSafeActionError)) throw failure;
    return failure.message;
  };

  const messages = [
    await messageOf({}),
    await messageOf(released),
    await messageOf({ reason: "not_booked", ...released }),
  ];
  expect(new Set(messages).size).toBe(3);
});

test("keeps the release of a booking its pass couldn't cover", async () => {
  rejection = {
    reason: "entry_pack_unavailable",
    earlierBookingReleased: true,
  };

  expect(await Effect.runPromise(Effect.flip(book()))).toMatchObject({
    _tag: "EntryPackUnavailableError",
    earlierBookingReleased: true,
  });
});
