import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  type DotyposReservation,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import {
  createReservationAccessToken,
  openReservationAccessToken,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-token";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import {
  capturedCloudLog,
  databaseFailure,
  databaseFailureCauses,
  expectNothingPersonal,
  personal,
} from "@deskohub/workspace-backend/shared/testing/cloud-log-fixtures";
import { Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  type IWorkspaceCheckoutAccessCodeService,
  WorkspaceCheckoutAccessCodeService,
} from "@/features/checkout/backend/reservation/access-code.service";
import type { Locale } from "@/features/i18n";
import {
  type ReservationAuthorizationInput,
  ReservationAuthorizationService,
} from "@/features/reservation/backend/reservation-authorization.service";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import type { ReservationAccessToken } from "@/features/reservation/reservation-access-token";
import { ReservationAccessIssuanceError } from "@/features/reservation-access";

mock.module("server-only", () => ({}));

const now = Temporal.Instant.from("2026-06-20T08:00:00Z");
const orderId = workspaceReservationIdSchema.make("reservation-access-test");
const resolvedCode = ["fixture", "access"].join("-");
const resolvedAccess = {
  code: resolvedCode,
  accessStartsAt: Temporal.Instant.from("2026-06-20T08:00:00Z"),
  accessEndsAt: Temporal.Instant.from("2026-06-20T09:00:00Z"),
};

type ReservationOverrides = Partial<
  Pick<
    WorkspaceReservation,
    | "dotyposReservationId"
    | "locale"
    | "paymentState"
    | "reservationDetails"
    | "reservationState"
  >
>;

const makeReservation = (overrides: ReservationOverrides = {}) => ({
  id: orderId,
  checkoutSessionKey: "session-key",
  checkoutAttemptKey: "attempt-key",
  correlationId: "correlation-id",
  dotyposCustomerId: "customer-id",
  dotyposReservationId: "provider-reservation-id",
  reservationDetails: {
    kind: "cowork",
    entryTier: "basic",
    coffee: false,
  },
  productTier: "basic",
  productCoffee: false,
  productMonitorOption: null,
  locale: "en-US",
  reservationState: "confirmed",
  reservationHoldExpiresAt: null,
  reservationHoldExpiredAt: null,
  reservationCreatedAt: now.subtract({ hours: 24 }),
  reservationCancelledAt: null,
  paidAt: now.subtract({ hours: 1 }),
  fulfillmentState: "fulfilled",
  fulfilledAt: now.subtract({ hours: 1 }),
  fulfillmentFailedAt: null,
  reservationConfirmedAt: now.subtract({ hours: 1 }),
  paymentState: "paid",
  activePaymentAttemptId: null,
  failureCode: null,
  fulfillmentFailureCode: null,
  fulfillmentEmailFailed: false,
  holdOutcome: null,
  createdAt: now.subtract({ hours: 24 }),
  updatedAt: now.subtract({ hours: 1 }),
  ...overrides,
});

type ProviderReservationOverrides = Partial<
  Pick<DotyposReservation, "_tableId" | "endDate" | "startDate" | "status">
>;

const makeProviderReservation = (
  overrides: ProviderReservationOverrides = {}
) => ({
  reservation: {
    id: "provider-reservation-id",
    _customerId: "customer-id",
    startDate: "2026-06-20T08:15:00Z",
    endDate: "2026-06-20T09:00:00Z",
    seats: "1",
    status: "CONFIRMED",
    ...overrides,
  },
  customer: { id: "customer-id" },
});

type HarnessOptions = {
  readonly accessToken?: ReservationAccessToken;
  /** When the request arrives; long after every reservation by default. */
  readonly at?: Temporal.Instant;
  readonly authorized?: boolean;
  readonly authorizationFails?: boolean;
  readonly viewer?: "customer" | "invitee";
  readonly inputLocale?: Locale;
  readonly reservation?: ReturnType<typeof makeReservation> | null;
  readonly reservationFails?: boolean;
  /** Whether the customer withdrew from the booking, or that read fails. */
  readonly withdrawn?: boolean | "unreadable";
  readonly providerReservation?: ReturnType<
    typeof makeProviderReservation
  > | null;
  readonly providerFails?: boolean;
  readonly tables?: ReturnType<DotyposService["Service"]["getTables"]>;
  readonly resolver?: IWorkspaceCheckoutAccessCodeService["resolveCustomerAccessCode"];
  /**
   * Asks with this live provider record through `getAccessWithLiveRecord`
   * instead of letting `getAccess` read Dotypos.
   */
  readonly liveRecord?: ReturnType<
    typeof makeProviderReservation
  >["reservation"];
};

const runAccess = async (options: HarnessOptions = {}) => {
  const log = capturedCloudLog();
  const { ReservationAccessService } = await import(
    "./reservation-access.service"
  );
  const isAuthorized = mock((input: ReservationAuthorizationInput) => {
    if (options.authorized !== undefined) {
      return Effect.succeed(options.authorized);
    }
    if (!input.accessToken) return Effect.succeed(false);
    return openReservationAccessToken({
      token: input.accessToken,
      orderId: input.orderId,
      locale: input.locale,
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    );
  });
  const findById = mock(() =>
    options.reservationFails
      ? Effect.fail(databaseFailure())
      : Effect.succeed(
          options.reservation === undefined
            ? makeReservation()
            : options.reservation
        )
  );
  const getReservation = mock(() =>
    options.providerFails
      ? Effect.fail(databaseFailure())
      : Effect.succeed(
          Option.some(options.providerReservation ?? makeProviderReservation())
        )
  );
  const resolveCustomerAccessCode = mock(
    options.resolver ?? (() => Effect.succeed(resolvedAccess))
  );
  const accessCodes: IWorkspaceCheckoutAccessCodeService = {
    resolveCustomerAccessCode,
  };

  const access = await Effect.gen(function* () {
    const service = yield* ReservationAccessService;
    const request = {
      orderId,
      locale: options.inputLocale ?? "en-US",
      accessToken: options.accessToken,
    } as const;
    return yield* options.liveRecord
      ? service.getAccessWithLiveRecord({
          ...request,
          record: options.liveRecord,
        })
      : service.getAccess(request);
  }).pipe(
    Effect.provide(ReservationAccessService.Default),
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(WorkspaceReservationRepository, {
          findById,
          isWithdrawn: () =>
            options.withdrawn === "unreadable"
              ? Effect.fail(databaseFailure())
              : Effect.succeed(options.withdrawn ?? false),
        }),
        Layer.mock(DotyposService, {
          getReservation,
          getTables: () => options.tables ?? Effect.succeed([]),
        }),
        Layer.succeed(WorkspaceCheckoutAccessCodeService, accessCodes),
        Layer.succeed(ReservationAuthorizationService, {
          isAuthorized,
          authorizeViewer: (input) =>
            options.authorizationFails
              ? Effect.fail(databaseFailure())
              : isAuthorized(input).pipe(
                  Effect.map((authorized) =>
                    authorized
                      ? Option.some(options.viewer ?? "customer")
                      : Option.none()
                  )
                ),
        })
      )
    ),
    (effect) =>
      TestClock.setTime(
        (options.at ?? Temporal.Instant.from("2027-01-01T00:00:00Z"))
          .epochMilliseconds
      ).pipe(Effect.andThen(effect)),
    Effect.provide(TestClock.layer()),
    Effect.provide(log.layer),
    Effect.runPromise
  );

  return {
    access,
    problems: log.lines.filter((line) =>
      ["ERROR", "WARNING"].includes(JSON.parse(line).severity)
    ),
    findById,
    getReservation,
    isAuthorized,
    resolveCustomerAccessCode,
  };
};

const createAccessToken = () =>
  createReservationAccessToken({
    orderId,
    locale: "en-US",
  }).pipe(Effect.runPromise);

describe("ReservationAccessService", () => {
  test("returns the assigned Team Table and its exact quarter-hour PIN window", async () => {
    const tableId = DotyposTableIdSchema.make("team-table");
    const startDate = "2026-06-20T08:15:00Z";
    const endDate = "2026-06-20T08:45:00Z";
    const accessStartsAt = Temporal.Instant.from(startDate);
    const accessEndsAt = Temporal.Instant.from(endDate);
    const { access, resolveCustomerAccessCode } = await runAccess({
      authorized: true,
      reservation: makeReservation({
        reservationDetails: { kind: "table", seats: 2, durationMinutes: 30 },
      }),
      providerReservation: makeProviderReservation({
        _tableId: tableId,
        startDate,
        endDate,
      }),
      tables: Effect.succeed([
        {
          id: tableId,
          _cloudId: DotyposCloudIdSchema.make("fixture"),
          name: "Team Table 12",
          enabled: true,
          display: true,
          tags: [],
          seats: "2",
        },
      ]),
      resolver: () =>
        Effect.succeed({ code: resolvedCode, accessStartsAt, accessEndsAt }),
    });
    expect(resolveCustomerAccessCode).toHaveBeenCalledWith(
      expect.objectContaining({
        reservedFrom: accessStartsAt,
        reservedUntil: accessEndsAt,
      })
    );
    expect(access).toEqual({
      state: "available",
      code: resolvedCode,
      accessStartsAt,
      accessEndsAt,
      viewer: "customer",
      teamTable: { name: "Team Table 12" },
    });
  });

  test("returns an invalid-link state without reads when the request is not authorized", async () => {
    const result = await runAccess({ authorized: false });

    expect(result.access).toEqual({
      state: "invalid_link",
      reopenLink: true,
    });
    expect(result.findById).not.toHaveBeenCalled();
    expect(result.getReservation).not.toHaveBeenCalled();
    expect(result.resolveCustomerAccessCode).not.toHaveBeenCalled();
  });

  test("asks for the access-code permission, not the status permission", async () => {
    const result = await runAccess({ authorized: false });

    expect(result.isAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({ orderId, permission: "view-access-code" })
    );
  });

  test("fails closed when the local reservation is missing or cannot be read", async () => {
    const accessToken = await createAccessToken();

    for (const [options, reason] of [
      [{ accessToken, reservation: null }, "reservation-state"],
      [{ accessToken, reservationFails: true }, "lookup-failed"],
    ] as const) {
      const result = await runAccess(options);

      expect(result.access).toEqual({ state: "unavailable", reason });
      expect(result.getReservation).not.toHaveBeenCalled();
      expect(result.resolveCustomerAccessCode).not.toHaveBeenCalled();
    }
  });

  test.each([
    ["unpaid", { paymentState: "pending" }],
    ["not locally confirmed", { reservationState: "held" }],
    ["missing provider reservation id", { dotyposReservationId: null }],
  ] as const)(
    "fails closed when the reservation is %s",
    async (_label, overrides) => {
      const accessToken = await createAccessToken();
      const result = await runAccess({
        accessToken,
        reservation: makeReservation(overrides),
      });

      expect(result.access).toEqual({
        state: "unavailable",
        reason: "reservation-state",
      });
      expect(result.getReservation).not.toHaveBeenCalled();
      expect(result.resolveCustomerAccessCode).not.toHaveBeenCalled();
    }
  );

  test.each([
    ["a page", undefined],
    ["the account history", makeProviderReservation().reservation],
  ] as const)(
    "gives %s no code of a confirmed booking the customer withdrew from",
    async (_label, liveRecord) => {
      for (const [withdrawn, reason] of [
        [true, "reservation-state"],
        ["unreadable", "lookup-failed"],
      ] as const) {
        const result = await runAccess({
          authorized: true,
          withdrawn,
          liveRecord,
        });

        expect(result.access).toEqual({ state: "unavailable", reason });
        expect(result.getReservation).not.toHaveBeenCalled();
        expect(result.resolveCustomerAccessCode).not.toHaveBeenCalled();
      }
    }
  );

  test("fails closed when the provider is unavailable, cancelled, or returns invalid timing", async () => {
    const accessToken = await createAccessToken();
    const cases: readonly (readonly [HarnessOptions, string])[] = [
      [{ accessToken, providerFails: true }, "lookup-failed"],
      [
        {
          accessToken,
          providerReservation: makeProviderReservation({ status: "CANCELLED" }),
        },
        "reservation-state",
      ],
      [
        {
          accessToken,
          providerReservation: makeProviderReservation({
            startDate: "invalid-start",
          }),
        },
        "lookup-failed",
      ],
    ];

    for (const [options, reason] of cases) {
      const result = await runAccess(options);
      expect(result.access).toEqual({ state: "unavailable", reason });
      expect(result.resolveCustomerAccessCode).not.toHaveBeenCalled();
    }
  });

  test("resolves the current code from the day access starts", async () => {
    const accessToken = await createAccessToken();
    const result = await runAccess({ accessToken });

    expect(result.access).toEqual({
      state: "available",
      ...resolvedAccess,
      viewer: "customer",
    });
    expect(result.resolveCustomerAccessCode).toHaveBeenCalledTimes(1);
    expect(result.resolveCustomerAccessCode).toHaveBeenCalledWith({
      reservationId: orderId,
      dotyposReservationId: "provider-reservation-id",
      reservedFrom: Temporal.Instant.from("2026-06-20T08:15:00Z"),
      reservedUntil: Temporal.Instant.from("2026-06-20T09:00:00Z"),
    });
  });

  test("retains the authorized invitee view when the provider lookup fails", async () => {
    const { access } = await runAccess({
      authorized: true,
      viewer: "invitee",
      providerFails: true,
    });

    expect(access).toEqual({
      state: "unavailable",
      reason: "lookup-failed",
      viewer: "invitee",
    });
  });

  describe("before the day access starts", () => {
    // [case, provider start, provider end, last moment hidden]
    const cases = [
      [
        "a later day",
        "2026-06-20T08:15:00Z",
        "2026-06-20T09:00:00Z",
        "2026-06-19T21:59:59.999Z",
      ],
      [
        "several days",
        "2026-06-19T22:00:00Z",
        "2026-06-23T22:00:00Z",
        "2026-06-19T21:59:59.999Z",
      ],
      [
        "a start just after midnight",
        "2026-06-19T22:15:00Z",
        "2026-06-20T09:00:00Z",
        "2026-06-19T21:59:59.999Z",
      ],
      [
        "a start just before midnight",
        "2026-06-19T21:45:00Z",
        "2026-06-20T01:00:00Z",
        "2026-06-18T21:59:59.999Z",
      ],
      [
        "the 23-hour day",
        "2026-03-29T10:00:00Z",
        "2026-03-29T12:00:00Z",
        "2026-03-28T22:59:59.999Z",
      ],
      [
        "the 25-hour day",
        "2026-10-25T10:00:00Z",
        "2026-10-25T12:00:00Z",
        "2026-10-24T21:59:59.999Z",
      ],
    ] as const;

    for (const [name, startDate, endDate, lastHidden] of cases) {
      for (const live of [false, true]) {
        test(`${name}: ${live ? "a live record" : "the access page"} says when the code shows and shows it from Prague midnight`, async () => {
          const provider = makeProviderReservation({ startDate, endDate });
          const request = {
            authorized: true,
            ...(live
              ? { liveRecord: provider.reservation }
              : { providerReservation: provider }),
          };
          const before = Temporal.Instant.from(lastHidden);
          const hidden = await runAccess({ ...request, at: before });
          const shown = await runAccess({
            ...request,
            at: before.add({ milliseconds: 1 }),
          });

          expect(hidden.access).toMatchObject({
            state: "upcoming",
            codeShownFrom: before.add({ milliseconds: 1 }),
            accessStartsAt: Temporal.Instant.from(startDate),
            accessEndsAt: Temporal.Instant.from(endDate),
          });
          expect(hidden.access).not.toHaveProperty("code");
          expect(hidden.resolveCustomerAccessCode).not.toHaveBeenCalled();
          expect(shown.access).toMatchObject({
            state: "available",
            code: resolvedCode,
          });
        });
      }
    }

    test("an early-setup meeting room just after midnight opens on the setup's day", async () => {
      // Booked from 00:15 on 20 June, held for setup from 23:45 the day before.
      const { access } = await runAccess({
        authorized: true,
        at: Temporal.Instant.from("2026-06-18T21:59:59Z"),
        reservation: makeReservation({
          reservationDetails: {
            kind: "meeting-room",
            duration: "hour:1",
            earlySetup: true,
          },
        }),
        providerReservation: makeProviderReservation({
          startDate: "2026-06-19T21:45:00Z",
          endDate: "2026-06-19T23:15:00Z",
        }),
      });
      expect(access).toMatchObject({
        state: "upcoming",
        codeShownFrom: Temporal.Instant.from("2026-06-18T22:00:00Z"),
        accessStartsAt: Temporal.Instant.from("2026-06-19T21:45:00Z"),
      });
    });

    test.each([
      "not_started",
      "processing",
      "awaiting_delivery",
      "failed",
    ] as const)(
      "a finished booking that moved keeps its code hidden while its new access details are %s",
      async (fulfillmentState) => {
        const request = {
          authorized: true,
          reservation: makeReservation({
            fulfillmentState,
            fulfilledAt: Temporal.Instant.from("2026-06-01T08:00:00Z"),
          }),
        };
        const midnight = Temporal.Instant.from("2026-06-19T22:00:00Z");
        const hidden = await runAccess({
          ...request,
          at: midnight.subtract({ milliseconds: 1 }),
        });
        const shown = await runAccess({ ...request, at: midnight });

        expect(hidden.access).toMatchObject({
          state: "upcoming",
          codeShownFrom: midnight,
        });
        expect(hidden.access).not.toHaveProperty("code");
        expect(hidden.resolveCustomerAccessCode).not.toHaveBeenCalled();
        expect(shown.access).toMatchObject({
          state: "available",
          code: resolvedCode,
        });
      }
    );

    test("shows no opening time for a reservation cancelled here or in Dotypos", async () => {
      const at = Temporal.Instant.from("2026-06-01T08:00:00Z");
      for (const options of [
        { reservation: makeReservation({ reservationState: "cancelled" }) },
        {
          providerReservation: makeProviderReservation({ status: "CANCELLED" }),
        },
      ]) {
        const { access } = await runAccess({
          authorized: true,
          at,
          ...options,
        });
        expect(access).toEqual({
          state: "unavailable",
          reason: "reservation-state",
        });
      }
    });
  });

  test("resolves the code after its provider interval", async () => {
    const accessToken = await createAccessToken();
    const result = await runAccess({
      accessToken,
      providerReservation: makeProviderReservation({
        startDate: "2026-06-20T06:00:00Z",
        endDate: "2026-06-20T07:00:00Z",
      }),
    });

    expect(result.access).toEqual({
      state: "available",
      ...resolvedAccess,
      viewer: "customer",
    });
    expect(result.resolveCustomerAccessCode).toHaveBeenCalledWith({
      reservationId: orderId,
      dotyposReservationId: "provider-reservation-id",
      reservedFrom: Temporal.Instant.from("2026-06-20T06:00:00Z"),
      reservedUntil: Temporal.Instant.from("2026-06-20T07:00:00Z"),
    });
  });

  test("fails closed when code resolution fails or returns an empty value", async () => {
    const accessToken = await createAccessToken();
    const resolvers: ReadonlyArray<
      IWorkspaceCheckoutAccessCodeService["resolveCustomerAccessCode"]
    > = [
      () =>
        Effect.fail(
          new ReservationAccessIssuanceError({
            reservationId: orderId,
            outcome: "uncertain",
            message: "resolver unavailable",
          })
        ),
      () => Effect.succeed({ ...resolvedAccess, code: "" }),
    ];

    for (const resolver of resolvers) {
      const result = await runAccess({
        accessToken,
        resolver,
      });

      expect(result.access).toEqual({
        state: "unavailable",
        reason: "lookup-failed",
      });
    }
  });

  test("blames the reservation when issuance refuses it", async () => {
    const accessToken = await createAccessToken();

    for (const refusal of [
      "reservation-ended",
      "reservation-not-confirmed",
      "unrepresentable-interval",
    ] as const) {
      const result = await runAccess({
        accessToken,
        resolver: () =>
          Effect.fail(
            new ReservationAccessIssuanceError({
              reservationId: orderId,
              outcome: "rejected",
              message: "refused",
              refusal,
            })
          ),
      });

      expect(result.access).toEqual({
        state: "unavailable",
        reason: "reservation-state",
      });
    }
  });

  test("treats a failed issuance as a failed lookup, even after the reservation ended", async () => {
    const accessToken = await createAccessToken();

    // The fixture reservation ended in June 2026; a stored code could still
    // be shown, so a storage failure reading it is no refusal.
    const result = await runAccess({
      accessToken,
      resolver: () =>
        Effect.fail(
          new ReservationAccessIssuanceError({
            reservationId: orderId,
            outcome: "uncertain",
            message: "Reservation access grant could not be loaded.",
          })
        ),
    });

    expect(result.access).toEqual({
      state: "unavailable",
      reason: "lookup-failed",
    });
  });

  test.each<readonly [string, HarnessOptions]>([
    ["authorization", { authorizationFails: true }],
    ["reservation read", { reservationFails: true }],
    ["withdrawal read", { withdrawn: "unreadable" }],
    ["provider read", { providerFails: true }],
    [
      "code issuance",
      {
        resolver: () =>
          Effect.fail(
            new ReservationAccessIssuanceError({
              reservationId: orderId,
              outcome: "rejected",
              message: personal.accessCode,
              cause: databaseFailure(),
            })
          ),
      },
    ],
  ])(
    "logs why the %s failed, without the link or anything personal",
    async (_, options) => {
      const accessToken = await createAccessToken();
      const { access, problems } = await runAccess({
        authorized: true,
        accessToken,
        ...options,
      });

      expect(access).toEqual({ state: "unavailable", reason: "lookup-failed" });
      expect(problems).toHaveLength(1);
      expect(JSON.parse(problems[0] ?? "")).toMatchObject({
        severity: "ERROR",
        details: [{ answer: "lookup-failed" }],
      });
      for (const cause of databaseFailureCauses) {
        expect(problems[0]).toContain(`"${cause}"`);
      }
      expect(problems[0]).not.toContain(accessToken);
      expectNothingPersonal(problems);
    }
  );

  test("logs no error for a refused issuance or one already running", async () => {
    for (const refusal of [
      { refusal: "reservation-ended" },
      { refusal: "reservation-not-confirmed" },
      { provisioning: "in_progress" },
      { provisioning: "claim_changed" },
    ] as const) {
      const { problems } = await runAccess({
        authorized: true,
        resolver: () =>
          Effect.fail(
            new ReservationAccessIssuanceError({
              reservationId: orderId,
              outcome: "uncertain",
              message: "refused",
              ...refusal,
            })
          ),
      });
      expect(problems).toEqual([]);
    }
  });

  describe("with a live record", () => {
    const liveRecord = (overrides: ProviderReservationOverrides = {}) =>
      makeProviderReservation(overrides).reservation;

    test("resolves the code over the record's span without reading Dotypos", async () => {
      const accessToken = await createAccessToken();
      const result = await runAccess({ accessToken, liveRecord: liveRecord() });

      expect(result.access).toEqual({
        state: "available",
        ...resolvedAccess,
        viewer: "customer",
      });
      expect(result.getReservation).not.toHaveBeenCalled();
      expect(result.resolveCustomerAccessCode).toHaveBeenCalledWith({
        reservationId: orderId,
        dotyposReservationId: "provider-reservation-id",
        reservedFrom: Temporal.Instant.from("2026-06-20T08:15:00Z"),
        reservedUntil: Temporal.Instant.from("2026-06-20T09:00:00Z"),
      });
    });

    test("answers an order the requester may not see as an invalid link, as for a review sandbox order", async () => {
      const result = await runAccess({
        authorized: false,
        liveRecord: liveRecord(),
      });

      expect(result.access).toEqual({
        state: "invalid_link",
        reopenLink: true,
      });
      expect(result.isAuthorized).toHaveBeenCalledWith(
        expect.objectContaining({ orderId, permission: "view-access-code" })
      );
      expect(result.findById).not.toHaveBeenCalled();
      expect(result.resolveCustomerAccessCode).not.toHaveBeenCalled();
    });

    test("shows no code for an order that isn't paid and confirmed, or a record that isn't confirmed", async () => {
      const accessToken = await createAccessToken();
      const cases: readonly HarnessOptions[] = [
        {
          accessToken,
          reservation: makeReservation({ paymentState: "pending" }),
          liveRecord: liveRecord(),
        },
        {
          accessToken,
          reservation: makeReservation({ reservationState: "held" }),
          liveRecord: liveRecord(),
        },
        {
          accessToken,
          reservation: makeReservation({ dotyposReservationId: null }),
          liveRecord: liveRecord(),
        },
        { accessToken, liveRecord: liveRecord({ status: "NEW" }) },
        { accessToken, liveRecord: liveRecord({ status: "CANCELLED" }) },
      ];

      for (const options of cases) {
        const result = await runAccess(options);
        expect(result.access).toEqual({
          state: "unavailable",
          reason: "reservation-state",
        });
        expect(result.getReservation).not.toHaveBeenCalled();
        expect(result.resolveCustomerAccessCode).not.toHaveBeenCalled();
      }
    });

    test("blames the reservation once issuance refuses it as ended", async () => {
      const accessToken = await createAccessToken();
      const result = await runAccess({
        accessToken,
        liveRecord: liveRecord(),
        resolver: () =>
          Effect.fail(
            new ReservationAccessIssuanceError({
              reservationId: orderId,
              outcome: "rejected",
              message: "refused",
              refusal: "reservation-ended",
            })
          ),
      });

      expect(result.access).toEqual({
        state: "unavailable",
        reason: "reservation-state",
      });
    });

    test("never takes another reservation's record for the order's", async () => {
      const accessToken = await createAccessToken();
      const result = await runAccess({
        accessToken,
        liveRecord: { ...liveRecord(), id: "other-provider-reservation-id" },
      });

      expect(result.access).toEqual({
        state: "unavailable",
        reason: "lookup-failed",
      });
      expect(result.resolveCustomerAccessCode).not.toHaveBeenCalled();
    });
  });
});
