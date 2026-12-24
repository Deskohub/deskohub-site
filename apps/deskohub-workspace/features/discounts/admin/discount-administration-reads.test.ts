import { describe, expect, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  type Customer as DotyposCustomer,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import {
  type GoogleCalendarEvent,
  GoogleCalendarEventIdSchema,
  GoogleCalendarService,
} from "@deskohub/google-calendar";
import { testEmailAddress } from "@deskohub/test-email";
import { AdministrationCustomerSearchResult } from "@deskohub/workspace-admin-api";
import {
  getAdminDiscountCodeUsage,
  makeDiscountAdministrationReads,
  toAdminDotyposCustomer,
} from "@deskohub/workspace-backend/features/discounts/admin/discount-administration-reads";
import { Effect, Layer, Option, Schema } from "effect";
import type { WorkspaceDatabase } from "@/db/database.service";
import { AdministrationCustomerDirectory } from "@/features/administration/customer-directory.service";
import { inactiveCustomerDisplayNames } from "@/features/administration/customer-name";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "@/shared/backend/config/calendar-resource.config";
import { makeRecordingWorkspaceDatabase } from "@/shared/testing/workspace-recording-database.test-utils";
import {
  discountCodeIdSchema,
  storedDiscountIdSchema,
} from "../persistence-contracts";

describe("discount administration read models", () => {
  test("counts reserved and redeemed claims against capacity but excludes releases", () => {
    expect(
      getAdminDiscountCodeUsage({
        maxUses: 5,
        states: ["reserved", "redeemed", "released", "released"],
      })
    ).toEqual({
      reservedUses: 1,
      redeemedUses: 1,
      releasedUses: 2,
      remainingUses: 3,
    });
  });

  test("keeps unlimited capacity and floors exhausted codes at zero", () => {
    expect(
      getAdminDiscountCodeUsage({
        maxUses: null,
        states: ["redeemed"],
      }).remainingUses
    ).toBeNull();
    expect(
      getAdminDiscountCodeUsage({
        maxUses: 1,
        states: ["reserved", "redeemed"],
      }).remainingUses
    ).toBe(0);
  });
});

const customerDefaults = {
  _cloudId: DotyposCloudIdSchema.make("cloud-synthetic"),
  points: null,
  flags: "0",
  display: true,
  deleted: false,
};

describe("discount administration customers", () => {
  const unnamed: DotyposCustomer = {
    ...customerDefaults,
    id: DotyposCustomerIdSchema.make("dotypos-customer"),
  };
  const now = new Date("2026-11-17T12:00:00Z");
  const former: DotyposCustomer = {
    ...customerDefaults,
    id: DotyposCustomerIdSchema.make("dotypos-customer"),
    firstName: "Synthetic",
    lastName: "Former",
    email: testEmailAddress("discount-former"),
    phone: "+420 123 456 789",
  };

  test("signals a customer without a name or contact detail", () => {
    expect(toAdminDotyposCustomer(unnamed, now)).toMatchObject({
      displayName: "Unnamed customer",
      hasName: false,
    });
    expect(
      toAdminDotyposCustomer({ ...unnamed, phone: " +420 123 456 789 " }, now)
    ).toMatchObject({ displayName: "+420 123 456 789", hasName: true });
  });

  test("keeps the administration API customer shape unchanged", () => {
    const encoded = Schema.encodeSync(AdministrationCustomerSearchResult)({
      kind: "matched",
      customers: [toAdminDotyposCustomer(unnamed, now)],
    });

    expect(encoded.customers[0]).toEqual({
      id: "dotypos-customer",
      displayName: "Unnamed customer",
      email: null,
      phone: null,
      discountGroupId: null,
    });
  });

  test.each([
    ["deleted", { deleted: true }],
    ["expired", { expireDate: "2020-01-01T00:00:00Z" }],
  ] as const)(
    "carries a %s customer's placeholder on the unchanged API shape, without contact details",
    (lifecycle, fields) => {
      const customer = toAdminDotyposCustomer({ ...former, ...fields }, now);
      expect(customer).toMatchObject({
        displayName: inactiveCustomerDisplayNames[lifecycle],
        hasName: false,
        lifecycle,
        email: null,
        phone: null,
      });
      expect(
        Schema.encodeSync(AdministrationCustomerSearchResult)({
          kind: "matched",
          customers: [customer],
        }).customers[0]
      ).toEqual({
        id: "dotypos-customer",
        displayName: inactiveCustomerDisplayNames[lifecycle],
        email: null,
        phone: null,
        discountGroupId: null,
      });
    }
  );
});

/** The reads over a substituted Dotypos and database; the directory is the real one. */
const readsLayer = (
  database: Layer.Layer<WorkspaceDatabase>,
  dotypos: Layer.Layer<DotyposService>,
  calendar: Layer.Layer<GoogleCalendarService> = Layer.mock(
    GoogleCalendarService,
    {}
  )
) =>
  Layer.mergeAll(
    database,
    AdministrationCustomerDirectory.Default.pipe(Layer.provide(dotypos)),
    dotypos,
    calendar,
    Layer.mock(CalendarResourceConfig, {
      salesCalendarId: salesCalendarIdSchema.make("sales-calendar"),
      workspaceLimitationsCalendarId: workspaceLimitationsCalendarIdSchema.make(
        "limitations-calendar"
      ),
    })
  );

describe("discount administration audiences", () => {
  test("lists audience customers in audience order when the batch read fails", async () => {
    const codeId = discountCodeIdSchema.make("code");
    const promotionCodeId = "promotion";
    const discountId = "discount";
    const timestamp = "2026-11-17T12:00:00Z";
    const audience = ["failing", "deleted", "expired", "active", "missing"].map(
      (id) => ({
        promotionCodeId,
        dotyposCustomerId: DotyposCustomerIdSchema.make(id),
      })
    );
    const customers = new Map<DotyposCustomerId, DotyposCustomer>(
      (
        [
          {
            ...customerDefaults,
            id: DotyposCustomerIdSchema.make("active"),
            firstName: "Jana",
          },
          {
            ...customerDefaults,
            id: DotyposCustomerIdSchema.make("deleted"),
            firstName: "Petr",
            deleted: true,
          },
          {
            ...customerDefaults,
            id: DotyposCustomerIdSchema.make("expired"),
            firstName: "Eva",
            expireDate: "2020-01-01T00:00:00Z",
          },
        ] satisfies DotyposCustomer[]
      ).map((customer) => [customer.id, customer])
    );
    const unavailable = new DotyposUnavailable({
      operation: "getCustomer",
      reason: "server",
    });
    const promotion = {
      id: promotionCodeId,
      kind: "discount",
      code: "SYNTHETIC",
      enabled: true,
      validFrom: null,
      validUntil: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      customers: audience,
    };
    const discount = {
      id: discountId,
      labels: { "en-US": "Synthetic", "cs-CZ": "Syntetická sleva" },
      percentageBasisPoints: 1000,
      fixedAmountValue: null,
      fixedAmountExponent: null,
      fixedAmountCurrency: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const recording = await makeRecordingWorkspaceDatabase();
    // The relational query reads discount code columns followed by its JSON relations.
    const discountCode = {
      id: codeId,
      code: promotion.code,
      enabled: promotion.enabled,
      validFrom: null,
      validUntil: null,
      promotionCodeId,
      promotionKind: promotion.kind,
      discountId,
      maxUses: null,
      maxUsesPerCustomer: null,
      serviceDateFrom: null,
      serviceDateUntil: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    recording.setRows([
      [[...Object.values(discountCode), promotion, discount, []]],
    ]);

    const detail = await Effect.gen(function* () {
      const reads = yield* makeDiscountAdministrationReads;
      return yield* reads.loadCodeDetail({
        codeId,
      });
    }).pipe(
      Effect.provide(
        readsLayer(
          recording.layer,
          Layer.mock(DotyposService, {
            getCustomersByIds: () => Effect.fail(unavailable),
            getCustomer: (id) =>
              id === "failing"
                ? Effect.fail(unavailable)
                : Effect.succeed(Option.fromNullishOr(customers.get(id))),
          })
        )
      ),
      Effect.runPromise
    );

    expect(
      detail.customers.map(({ customerId, customer }) => [
        customerId,
        customer?.id ?? null,
      ])
    ).toEqual([
      ["failing", null],
      ["deleted", "deleted"],
      ["expired", "expired"],
      ["active", "active"],
      ["missing", null],
    ]);
    const shown = new Map(
      detail.customers.map(({ customerId, customer }) => [customerId, customer])
    );
    for (const lifecycle of ["deleted", "expired"] as const)
      expect(shown.get(DotyposCustomerIdSchema.make(lifecycle))).toMatchObject({
        displayName: inactiveCustomerDisplayNames[lifecycle],
        hasName: false,
        lifecycle,
        email: null,
        phone: null,
      });
    expect(shown.get(DotyposCustomerIdSchema.make("active"))).toMatchObject({
      displayName: "Jana",
      lifecycle: "active",
    });
  });
});

describe("discount administration calendar sales", () => {
  const discountId = storedDiscountIdSchema.make(
    "019c91dd-c560-7e55-b9d8-c95065efd51d"
  );
  const timestamp = "2026-11-17T12:00:00Z";
  const today = Temporal.Now.plainDateISO("Europe/Prague");
  const saleEvent = (
    id: string,
    overrides: Partial<GoogleCalendarEvent> = {}
  ): GoogleCalendarEvent => ({
    id: GoogleCalendarEventIdSchema.make(id),
    summary: "Synthetic sale",
    description: discountId,
    status: "confirmed",
    start: { date: today.toString() },
    end: { date: today.add({ days: 1 }).toString() },
    ...overrides,
  });
  const loadSales = async (events: readonly GoogleCalendarEvent[]) => {
    const recording = await makeRecordingWorkspaceDatabase();
    // The relational query reads discount columns followed by its JSON relations.
    recording.setRows([
      [
        [
          discountId,
          { "en-US": "Synthetic", "cs-CZ": "Syntetická sleva" },
          1000,
          null,
          null,
          null,
          timestamp,
          timestamp,
          [],
          [],
        ],
      ],
    ]);
    const { calendar } = await Effect.gen(function* () {
      const reads = yield* makeDiscountAdministrationReads;
      return yield* reads.loadSalesPage();
    }).pipe(
      Effect.provide(
        readsLayer(
          recording.layer,
          Layer.mock(DotyposService, {}),
          Layer.mock(GoogleCalendarService, {
            listEvents: () => Effect.succeed(events),
          })
        )
      ),
      Effect.runPromise
    );
    return calendar;
  };

  test("ends an all-day sale on its last day", async () => {
    const calendar = await loadSales([
      saleEvent("one-day"),
      saleEvent("three-days", {
        end: { date: today.add({ days: 3 }).toString() },
      }),
    ]);

    expect(
      calendar.events.map(({ eventReference, start, end }) => ({
        eventReference,
        start,
        end,
      }))
    ).toEqual([
      {
        eventReference: "one-day",
        start: today.toString(),
        end: today.toString(),
      },
      {
        eventReference: "three-days",
        start: today.toString(),
        end: today.add({ days: 2 }).toString(),
      },
    ]);
  });

  test("marks the associated sales customers never get", async () => {
    const calendar = await loadSales([
      saleEvent("valid"),
      saleEvent("timed", {
        start: { dateTime: `${today}T09:00:00Z` },
        end: { dateTime: `${today}T17:00:00Z` },
      }),
      saleEvent("untitled", { summary: "  " }),
      saleEvent("moved-out-of-a-timed-series", {
        recurringEventId: GoogleCalendarEventIdSchema.make("timed-series"),
        originalStartTime: { dateTime: `${today}T09:00:00Z` },
      }),
    ]);

    expect(
      Object.fromEntries(
        calendar.events.map(({ eventReference, association }) => [
          eventReference,
          association,
        ])
      )
    ).toEqual({
      valid: { kind: "associated", discountId, discountLabel: "Synthetic" },
      ...Object.fromEntries(
        ["timed", "untitled", "moved-out-of-a-timed-series"].map((id) => [
          id,
          {
            kind: "associated",
            discountId,
            discountLabel: "Synthetic",
            withheldFromCustomers: true,
          },
        ])
      ),
    });
  });

  test("lists only events that touch the range it names", async () => {
    const from = today.subtract({ days: 30 });
    const to = today.add({ years: 1 });
    const allDay = (start: Temporal.PlainDate, end: Temporal.PlainDate) => ({
      start: { date: start.toString() },
      end: { date: end.toString() },
    });
    const pragueMidnight = (date: Temporal.PlainDate) =>
      date.toZonedDateTime({ timeZone: "Europe/Prague" }).toInstant();
    const timed = (start: Temporal.Instant, end: Temporal.Instant) => ({
      start: { dateTime: start.toString() },
      end: { dateTime: end.toString() },
    });
    const calendar = await loadSales([
      saleEvent("day-before", allDay(from.subtract({ days: 1 }), from)),
      saleEvent(
        "evening-before",
        timed(pragueMidnight(from).subtract({ hours: 2 }), pragueMidnight(from))
      ),
      saleEvent(
        "into-first-day",
        allDay(from.subtract({ days: 5 }), from.add({ days: 1 }))
      ),
      saleEvent("last-day", allDay(to, to.add({ days: 4 }))),
      saleEvent("day-after", allDay(to.add({ days: 1 }), to.add({ days: 2 }))),
      saleEvent(
        "midnight-after",
        timed(
          pragueMidnight(to.add({ days: 1 })),
          pragueMidnight(to.add({ days: 1 })).add({ hours: 2 })
        )
      ),
    ]);

    expect({ from: calendar.from, to: calendar.to }).toEqual({
      from: from.toString(),
      to: to.toString(),
    });
    expect(calendar.events.map(({ eventReference }) => eventReference)).toEqual(
      [
        GoogleCalendarEventIdSchema.make("into-first-day"),
        GoogleCalendarEventIdSchema.make("last-day"),
      ]
    );
  });
});
