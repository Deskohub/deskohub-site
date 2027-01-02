import "@/shared/polyfills/temporal";
import { NoReservationInvitations } from "@/features/reservation-invitees/backend/reservation-invitees.test-utils";
import "@/shared/testing/workspace-test-env";
import "@/shared/testing/deployment-config.test-utils";

import { describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import {
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposTableSchema,
} from "@deskohub/dotypos";
import {
  EmailDeliveryIdSchema,
  type EmailMessage,
  type EmailProviderConfig,
  type EmailSendResult,
} from "@deskohub/email";
import type {
  EmailSendError,
  EmailService,
} from "@deskohub/email/backend/service";
import { testEmailAddress } from "@deskohub/test-email";
import { heldReservationLinkMaxAgeSeconds } from "@deskohub/workspace-backend/features/reservation/backend/held-reservation-link";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { getQueriesForElement } from "@testing-library/react";
import { Effect, Layer, Logger, Option, Schema } from "effect";
import type { ReservationAuthor } from "@/features/account/backend/reservation-author-directory.service";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { isLocale, type Locale, m } from "@/features/i18n";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import {
  type WorkspaceReservationDetails,
  WorkspaceReservationService,
} from "@/features/reservation/backend/workspace-reservation.service";
import {
  workspaceReservationDetailsFixture,
  workspaceReservationFixture,
} from "@/features/reservation/backend/workspace-reservation.test-utils";
import { workspaceDefaultFromAddress } from "@/shared/backend/config/email.config";
import {
  resetDeploymentConfig,
  setDeploymentConfig,
} from "@/shared/testing/deployment-config.test-utils";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { workspaceSiteConstants } from "@/shared/utils";
import { fulfillmentReservationId } from "./reservation-fulfillment.test-utils";
import type { IWorkspaceReservationEmailService } from "./workspace-reservation-email.service";

const customerAddress = testEmailAddress("customer");

mock.module("server-only", () => ({}));

/**
 * The test double for the account-owned customer email locale resolver: each
 * send resolves one locale outcome for the reservation's Dotypos customer.
 */
type TestCustomerEmailLocale =
  | { readonly kind: "guest" }
  | { readonly kind: "account"; readonly locale: Locale };

let customerEmailLocaleOutcome:
  | TestCustomerEmailLocale
  | {
      readonly kind: "read-error";
      readonly code: "customer-email-locale.read";
    } = { kind: "guest" };
const customerEmailLocaleReads: string[] = [];

const { CustomerEmailLocaleService, CustomerEmailLocaleReadError } =
  await import("@/features/account/backend/customer-email-locale.service");

const customerEmailLocaleLayer = Layer.mock(CustomerEmailLocaleService, {
  byDotyposCustomer: (dotyposCustomerId) => {
    customerEmailLocaleReads.push(dotyposCustomerId);
    const outcome = customerEmailLocaleOutcome;
    return outcome.kind === "read-error"
      ? Effect.fail(new CustomerEmailLocaleReadError({ code: outcome.code }))
      : Effect.succeed(outcome);
  },
});

// The paid-fulfillment send path must never fetch the location map: fresh
// attachment bytes per attempt would break same-key idempotent retries. Track
// every hypothetical call and return different bytes each time so a regression
// cannot slip past the retry-stability assertions.
const staticMapImageCalls: Buffer[] = [];
mock.module("osm", () => ({
  generateStaticMapImage: mock(() => {
    const image = Buffer.from(
      `workspace-location-map-attempt-${staticMapImageCalls.length}`
    );
    staticMapImageCalls.push(image);
    return Effect.succeed(image);
  }),
}));

const cancelledAt = Temporal.Instant.from("2027-01-10T09:00:00Z");
const customerId = DotyposCustomerIdSchema.make("dotypos-customer-id");
const dotyposReservationId = DotyposReservationIdSchema.make(
  "dotypos-reservation-id"
);
const authorAccountId = customerAccountIdSchema.make("author-account-id");
const customer = dotyposCustomerFixture(customerId, {
  firstName: "Ada",
  lastName: "Lovelace",
  companyName: null,
  email: customerAddress,
  phone: null,
});

const makeReservation = (
  overrides: Partial<WorkspaceReservationDetails> & { readonly locale?: Locale }
) => ({
  ...workspaceReservationDetailsFixture({
    id: fulfillmentReservationId,
    dotyposCustomerId: customerId,
    authorAccountId,
    dotyposReservationId,
    reservationDetails: {
      kind: "cowork",
      entryTier: "basic",
      coffee: false,
    },
    customer,
    reservedFrom: Temporal.Instant.from("2026-06-12T07:00:00Z"),
    reservedUntil: Temporal.Instant.from("2026-06-12T11:00:00Z"),
    ...overrides,
  }),
  locale: overrides.locale ?? "en-US",
});

const sentResult = (id: string): EmailSendResult => ({
  id: EmailDeliveryIdSchema.make(id),
  status: "sent",
  provider: "test",
  timestamp: new Date(),
});

const sendPaidReservationEmail = async (
  reservation: WorkspaceReservationDetails
) => {
  const { locale } = reservation;
  assert(isLocale(locale), "Expected a supported reservation locale");

  const { EmailConfigTag, EmailServiceTag } = await import(
    "@deskohub/email/backend/service"
  );
  const { WorkspaceCheckoutNetworkDetailsService } = await import(
    "./network-details.service"
  );
  const { WorkspaceReservationEmailService } = await import(
    "./workspace-reservation-email.service"
  );
  const sentMessages: EmailMessage[] = [];
  const emailService: EmailService = {
    send: mock((message: EmailMessage) => {
      sentMessages.push(message);
      return Effect.succeed(sentResult(`email-${sentMessages.length}`));
    }),
    sendBatch: () => Effect.die("Reservation email tests do not send batches."),
  };
  const emailConfig: EmailProviderConfig = {
    provider: "console",
    defaultFrom: {
      email: workspaceDefaultFromAddress,
      name: "Deskohub Workspace",
    },
  };
  setDeploymentConfig({
    VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-preview-bypass",
  });

  try {
    await Effect.gen(function* () {
      const service = yield* WorkspaceReservationEmailService;
      yield* service.sendPaidReservationEmails({
        author: null,
        reservation,
        customerEmailLocale: locale,
      });
    }).pipe(
      Effect.provide(
        WorkspaceReservationEmailService.Default.pipe(
          Layer.provide(NoReservationInvitations),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(EmailServiceTag, emailService),
              Layer.succeed(EmailConfigTag, emailConfig),
              WorkspaceCheckoutNetworkDetailsService.Default,
              customerEmailLocaleLayer
            )
          )
        )
      ),
      Effect.runPromise
    );
  } finally {
    resetDeploymentConfig();
  }

  const customerMessage = sentMessages.find((message) =>
    message.tags?.includes("workspace-paid-reservation-access")
  );
  if (!customerMessage) {
    throw new Error("mock customer reservation email was not sent");
  }

  return customerMessage;
};

const renderEmailHtml = (html: string) => {
  const container = document.createElement("div");
  container.innerHTML = html;

  return getQueriesForElement(container);
};

const makeOpenSpaceSnapshotTable = (name: string, index: number) =>
  Schema.decodeSync(DotyposTableSchema)({
    _cloudId: "synthetic-cloud-id",
    id: `synthetic-table-${index}`,
    name,
    display: true,
    enabled: true,
    locationName: "Main room",
    seats: "2",
    tags: ["cowork:open-space"],
  });

const loadOpenSpaceReservationFromSyntheticSnapshot = async () => {
  const providerReads: string[] = [];
  const names = ["9", "10", "11", "12", "15", "16", "wallee", "gromice"];
  const tables = names.map(makeOpenSpaceSnapshotTable);
  const teamBookingId = DotyposReservationIdSchema.make("team-booking-12");
  const dotyposReservation = Schema.decodeSync(DotyposReservationSchema)({
    id: dotyposReservationId,
    _branchId: "synthetic-branch-id",
    _cloudId: "synthetic-cloud-id",
    _customerId: customerId,
    _tableId: "assigned-only-sentinel-raw-table-id",
    startDate: "2026-06-12T07:00:00.000Z",
    endDate: "2026-06-12T11:00:00.000Z",
    seats: "1",
    status: "CONFIRMED",
  });
  const workspaceReservation = workspaceReservationFixture({
    id: fulfillmentReservationId,
    dotyposCustomerId: customerId,
    dotyposReservationId,
    reservationState: "confirmed",
    paymentState: "paid",
    reservationDetails: {
      kind: "cowork",
      entryTier: "open-space",
      coffee: false,
    },
    locale: "en-US",
  });
  const details = await Effect.gen(function* () {
    const service = yield* WorkspaceReservationService;
    return yield* service.getReservation(workspaceReservation.id, {
      requireOpenSpaceTableNames: true,
    });
  }).pipe(
    Effect.provide(
      WorkspaceReservationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(WorkspaceReservationRepository, {
              findById: mock(() => Effect.succeed(workspaceReservation)),
              selectTeamTableDotyposReservationIds: () =>
                Effect.succeed([teamBookingId]),
              selectExpiredHoldDotyposReservationIds: () => Effect.succeed([]),
            }),
            Layer.mock(DotyposService, {
              getReservation: mock(() => {
                providerReads.push("getReservation");
                return Effect.succeed(
                  Option.some({
                    reservation: dotyposReservation,
                    customer,
                  })
                );
              }),
              getTables: mock(() => {
                providerReads.push("getTables");
                return Effect.succeed(tables);
              }),
              listActiveReservationsOverlapping: () => {
                providerReads.push("listActiveReservationsOverlapping");
                return Effect.succeed([
                  {
                    ...dotyposReservation,
                    id: teamBookingId,
                    _tableId: DotyposTableIdSchema.make("synthetic-table-3"),
                    startDate: "2026-06-12T08:00:00.000Z",
                    endDate: "2026-06-12T10:00:00.000Z",
                  },
                ]);
              },
            }),
            SeatingMapReleaseGate.fromDecision(false)
          )
        )
      )
    ),
    Effect.runPromise
  );

  return { details, providerReads };
};

const extractEmailUrls = (body: string) => {
  const hrefs = [...body.matchAll(/\bhref\s*=\s*(['"])(https?:\/\/.*?)\1/gi)]
    .map((match) => match[2])
    .filter((value): value is string => Boolean(value));
  const textUrls = body.match(/https?:\/\/[^\s"'<>]+/gi) ?? [];

  return [
    ...new Set(
      [...hrefs, ...textUrls].map((value) =>
        value
          .replaceAll("&amp;", "&")
          .replaceAll("&quot;", '"')
          .replaceAll("&#39;", "'")
      )
    ),
  ];
};

const extractReservationEmailUrl = (
  message: EmailMessage,
  pathname: string
) => {
  const candidates = extractEmailUrls(
    `${message.text ?? ""}\n${message.html ?? ""}`
  )
    .map((value) => {
      try {
        return new URL(value);
      } catch {
        return undefined;
      }
    })
    .filter((value): value is URL => Boolean(value))
    .filter((value) => value.pathname === pathname);

  if (candidates.length !== 1) {
    throw new Error("customer email must contain one matching reservation URL");
  }

  const [candidate] = candidates;
  if (!candidate) {
    throw new Error("matching reservation URL is missing");
  }

  return candidate;
};

const getHtmlParagraphTexts = (html: string) =>
  [...html.matchAll(/<p\b[^>]*>([^<]*)<\/p>/g)].map((match) => match[1]);

const getTextValueAfterLabel = (text: string, label: string) => {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const labelIndex = lines.indexOf(label);

  return labelIndex === -1 ? undefined : lines[labelIndex + 1];
};

describe("Open Space customer reservation emails", () => {
  test("renders shared table names without the overlapping Team Table in HTML and text", async () => {
    const { details, providerReads } =
      await loadOpenSpaceReservationFromSyntheticSnapshot();
    const message = await sendPaidReservationEmail(details);
    const { createWorkspaceReservationCustomerEmailPreviewHtml } = await import(
      "./workspace-reservation-email.service"
    );
    const previewHtml =
      await createWorkspaceReservationCustomerEmailPreviewHtml({
        locale: "en-US",
        accessUrl:
          "https://workspace.deskohub.cz/en-US/reservation/access/preview",
        invoiceUrl:
          "https://workspace.deskohub.cz/en-US/reservation/invoice/preview",
        reservation: details,
      }).pipe(Effect.runPromise);
    const expectedTableNames = "9-11, 15, 16, wallee, gromice";

    expect(details.placement.table).toEqual({
      mode: "shared",
      name: expectedTableNames,
    });
    expect(providerReads.toSorted()).toEqual([
      "getReservation",
      "getTables",
      "listActiveReservationsOverlapping",
    ]);
    expect(message.html).toContain("Tables");
    expect(message.text).toContain("Tables");
    expect(
      getHtmlParagraphTexts(requireValue(message.html, "customer email HTML"))
    ).toContain(expectedTableNames);
    expect(getTextValueAfterLabel(message.text ?? "", "Tables")).toBe(
      expectedTableNames
    );
    expect(message.html).not.toContain("assigned-only-sentinel-raw-table-id");
    expect(message.text).not.toContain("assigned-only-sentinel-raw-table-id");
    expect(previewHtml).toContain("Tables");
    expect(previewHtml).toContain(expectedTableNames);
    expect(previewHtml).not.toContain("assigned-only-sentinel-raw-table-id");
  });

  test("does not fall back to the assigned name or raw ID when no eligible name is loaded", async () => {
    const message = await sendPaidReservationEmail(
      makeReservation({
        reservationDetails: {
          kind: "cowork",
          entryTier: "open-space",
          coffee: false,
        },
        placement: {},
      })
    );

    expect(message.html).not.toContain(">Table<");
    expect(message.html).not.toContain("Tables");
    expect(message.text).not.toContain("Table");
    expect(message.text).not.toContain("Tables");
    expect(message.html).not.toContain("assigned-only-sentinel-raw-table-id");
    expect(message.text).not.toContain("assigned-only-sentinel-raw-table-id");
  });

  test("keeps one assigned table label for other products", async () => {
    const assignedProducts = [
      {
        kind: "cowork",
        entryTier: "reserved-desk",
        coffee: true,
        monitorOption: "2x27-qhd",
      },
      { kind: "cowork", entryTier: "basic", coffee: false },
      { kind: "cowork", entryTier: "plus", coffee: true },
      {
        kind: "cowork",
        entryTier: "profi",
        coffee: true,
        monitorOption: "2x27-qhd",
      },
      { kind: "meeting-room" },
      { kind: "office" },
    ] satisfies readonly WorkspaceReservationDetails["reservationDetails"][];

    for (const reservationDetails of assignedProducts) {
      const message = await sendPaidReservationEmail(
        makeReservation({
          reservationDetails,
          placement: { table: { mode: "assigned", name: "12" } },
        })
      );

      expect(message.html).toContain(">Table<");
      expect(message.text).toContain("Table");
      expect(message.html).toContain(">12<");
      expect(message.text).toContain("12");
      expect(message.html).not.toContain("Tables");
    }
  });
});

describe("workspace reservation email details", () => {
  test("renders the Dotypos meeting-room interval without cowork details", async () => {
    const { createWorkspaceReservationNotificationEmailPreviewHtml } =
      await import("./workspace-reservation-email.service");
    const { reservationEmailDetails } = await import(
      "@/emails/_components/reservation-email-details"
    );
    const reservation = makeReservation({
      reservationDetails: { kind: "meeting-room" },
    });

    expect(reservationEmailDetails(reservation, "en-US")).toEqual([
      { label: "Reservation", value: "Meeting Room" },
      { label: "Reservation date", value: "Friday, June 12, 2026" },
      { label: "Reservation time", value: "9:00 AM – 1:00 PM" },
      {
        label: "Reservation reference",
        value: "dotypos-reservation-id",
      },
      { label: "Order reference", value: "reservation-id" },
    ]);

    const internalHtml =
      await createWorkspaceReservationNotificationEmailPreviewHtml({
        reservation,
      }).pipe(Effect.runPromise);

    expect(internalHtml).toContain("Zasedací místnost");
    expect(internalHtml).toContain("9:00–13:00");
    expect(internalHtml).not.toContain("Káva");
    expect(internalHtml).not.toContain("Monitory");
  });

  test("renders localized whole-day reservation and cancellation emails", async () => {
    const { WorkspaceReservationEmailService } = await import(
      "./workspace-reservation-email.service"
    );
    const { reservationEmailDetails } = await import(
      "@/emails/_components/reservation-email-details"
    );
    const { EmailConfigTag, EmailServiceTag } = await import(
      "@deskohub/email/backend/service"
    );
    const { WorkspaceCheckoutNetworkDetailsService } = await import(
      "./network-details.service"
    );
    const reservation = makeReservation({
      reservationDetails: { kind: "meeting-room" },
      reservedFrom: Temporal.Instant.from("2027-03-27T23:00:00Z"),
      reservedUntil: Temporal.Instant.from("2027-03-28T22:00:00Z"),
    });

    expect(reservationEmailDetails(reservation, "en-US")).toEqual([
      { label: "Reservation", value: "Meeting Room" },
      { label: "Reservation date", value: "Sunday, March 28, 2027" },
      { label: "Reservation time", value: "whole day" },
      {
        label: "Reservation reference",
        value: "dotypos-reservation-id",
      },
      { label: "Order reference", value: "reservation-id" },
    ]);

    const sentMessages: EmailMessage[] = [];
    const emailService: EmailService = {
      send: mock((message: EmailMessage) => {
        sentMessages.push(message);
        return Effect.succeed(sentResult(`email-${sentMessages.length}`));
      }),
      sendBatch: () =>
        Effect.die("Reservation email tests do not send batches."),
    };
    const emailConfig: EmailProviderConfig = {
      provider: "console",
      defaultFrom: {
        email: workspaceDefaultFromAddress,
        name: "Deskohub Workspace",
      },
    };

    setDeploymentConfig({
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-preview-bypass",
    });
    try {
      await Effect.gen(function* () {
        const service = yield* WorkspaceReservationEmailService;
        yield* service.sendPaidReservationEmails({
          author: null,
          reservation,
          customerEmailLocale: "en-US",
        });
        yield* service.sendCancellationEmail({
          reservation,
          cancelledAt,
          returnedEntry: null,
        });
      }).pipe(
        Effect.provide(
          WorkspaceReservationEmailService.Default.pipe(
            Layer.provide(NoReservationInvitations),
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(EmailServiceTag, emailService),
                Layer.succeed(EmailConfigTag, emailConfig),
                WorkspaceCheckoutNetworkDetailsService.Default,
                customerEmailLocaleLayer
              )
            )
          )
        ),
        Effect.runPromise
      );
    } finally {
      resetDeploymentConfig();
    }

    expect(sentMessages).toHaveLength(3);
    const customerMessage = sentMessages[0];
    expect(customerMessage?.attachments).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ contentType: "application/pdf" }),
      ])
    );
    expect(customerMessage?.html).toContain("Sunday, March 28, 2027");
    expect(customerMessage?.html).toContain("whole day");
    expect(customerMessage?.text).toContain("Sunday, March 28, 2027");
    expect(customerMessage?.text).toContain("whole day");
    expect(customerMessage?.html).not.toContain("12:00 AM");
    expect(customerMessage?.text).not.toContain("12:00 AM");
    expect(customerMessage?.html).toContain("/reservation/access/");
    expect(customerMessage?.text).toContain("/reservation/access/");
    expect(customerMessage?.html).toContain("/reservation/invoice/");
    expect(customerMessage?.text).toContain("/reservation/invoice/");
    expect(customerMessage?.html).toContain("accessToken=");
    expect(customerMessage?.text).toContain("accessToken=");
    expect(customerMessage?.html).not.toContain("statusToken=");
    expect(customerMessage?.text).not.toContain("statusToken=");
    expect(customerMessage?.html).toContain("x-vercel-protection-bypass=");
    expect(customerMessage?.text).toContain("x-vercel-protection-bypass=");
    expect(customerMessage?.html).toContain("x-vercel-set-bypass-cookie=true");
    expect(customerMessage?.text).toContain("x-vercel-set-bypass-cookie=true");
    expect(customerMessage?.html).not.toContain(">1234<");
    expect(customerMessage?.text).not.toContain("1234");

    const internalMessage = sentMessages[1];
    expect(internalMessage?.html).toContain("neděle 28. března 2027");
    expect(internalMessage?.html).toContain("celý den");
    expect(internalMessage?.text).toContain("neděle 28. března 2027");
    expect(internalMessage?.text).toContain("celý den");
    expect(internalMessage?.html).not.toContain("0:00");
    expect(internalMessage?.text).not.toContain("0:00");

    const cancellationMessage = sentMessages[2];
    expect(cancellationMessage?.subject).toBe(
      "Your Deskohub Workspace reservation was cancelled"
    );
    expect(cancellationMessage?.tags).toEqual([
      "workspace-reservation-cancellation",
    ]);
    expect(cancellationMessage?.metadata?.workspaceReservationId).toBe(
      reservation.id
    );
    expect(cancellationMessage?.html).toContain("Sunday, March 28, 2027");
    expect(cancellationMessage?.html).not.toContain("accessToken=");
    expect(cancellationMessage?.text).not.toContain("1234");
  });
});

describe("sendPaidReservationEmails internal notification failure", () => {
  test("keeps the customer send and logs when the internal notification fails", async () => {
    const { EmailConfigTag, EmailServiceError, EmailServiceTag } = await import(
      "@deskohub/email/backend/service"
    );
    const {
      createWorkspaceCheckoutWifiQrPayload,
      WorkspaceCheckoutNetworkDetailsService,
      workspaceCheckoutCustomerNetworkDetails,
    } = await import("./network-details.service");
    const { WorkspaceReservationEmailService } = await import(
      "./workspace-reservation-email.service"
    );
    const reservation = makeReservation({
      customer: { ...customer, phone: "123456789" },
      placement: {
        table: { mode: "assigned", name: "12" },
        tableMap: {
          assignedTableId: DotyposTableIdSchema.make("desk-12"),
          roomName: "Main room",
          tables: [
            {
              _cloudId: DotyposCloudIdSchema.make("cloud-id"),
              id: DotyposTableIdSchema.make("desk-12"),
              name: "12",
              locationName: "Main room",
              positionX: "40",
              positionY: "80",
              type: "SQUARE",
            },
          ],
        },
      },
    });
    const sentMessages: EmailMessage[] = [];
    const send = mock((message: EmailMessage) => {
      sentMessages.push(message);

      return sentMessages.length === 1
        ? Effect.succeed(sentResult("customer-email-id"))
        : Effect.fail(new EmailServiceError("Internal notification failed."));
    });
    const emailService: EmailService = {
      send,
      sendBatch: () =>
        Effect.die("Reservation email tests do not send batches."),
    };
    const emailConfig: EmailProviderConfig = {
      provider: "console",
      defaultFrom: {
        email: workspaceDefaultFromAddress,
        name: "Deskohub Workspace",
      },
    };
    const errorMessages: string[] = [];
    const logger = Logger.make((options) => {
      if (options.logLevel === "Error") {
        errorMessages.push(
          String(
            Array.isArray(options.message)
              ? options.message[0]
              : options.message
          )
        );
      }
    });

    const customerDeliveryId = await Effect.gen(function* () {
      const service = yield* WorkspaceReservationEmailService;
      return yield* service.sendPaidReservationEmails({
        author: null,
        reservation,
        customerEmailLocale: reservation.locale,
      });
    }).pipe(
      Effect.provide(
        WorkspaceReservationEmailService.Default.pipe(
          Layer.provide(NoReservationInvitations),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(EmailServiceTag, emailService),
              Layer.succeed(EmailConfigTag, emailConfig),
              WorkspaceCheckoutNetworkDetailsService.Default,
              customerEmailLocaleLayer
            )
          )
        )
      ),
      Effect.provide(Logger.layer([logger])),
      Effect.runPromise
    );

    expect(customerDeliveryId).toBe(
      EmailDeliveryIdSchema.make("customer-email-id")
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(errorMessages).toContain(
      "Workspace reservation internal email failed"
    );
    const [customerEmail, internalEmail] = sentMessages;
    if (!customerEmail || !internalEmail) {
      throw new Error("customer and internal emails were not both sent");
    }
    expect(customerEmail.tags).toEqual(["workspace-paid-reservation-access"]);
    expect(internalEmail.tags).toEqual(["workspace-paid-reservation-internal"]);
    expect(customerEmail.metadata).toMatchObject({
      deploymentEnvironment: "development",
      source: "workspace-paid-fulfillment",
      workspaceReservationId: "reservation-id",
      dotyposReservationId: "dotypos-reservation-id",
      dotyposCustomerId: "dotypos-customer-id",
      dotyposReservationStartDate: "2026-06-12T07:00:00Z",
      dotyposReservationEndDate: "2026-06-12T11:00:00Z",
    });

    const customerHtml = customerEmail.html ?? "";
    const customerText = customerEmail.text ?? "";
    expect(customerEmail.to).toEqual({ email: customerAddress });
    expect(Object.hasOwn(customerEmail.metadata ?? {}, "customerEmail")).toBe(
      false
    );
    for (const pii of ["Ada", "Lovelace", customerAddress, "123456789"]) {
      expect(customerHtml).not.toContain(pii);
      expect(customerText).not.toContain(pii);
    }

    registerWorkspaceComponentTestEnv();
    try {
      const emailView = renderEmailHtml(customerHtml);
      const locale = "en-US";
      const customerAccessHeadingDate = new Intl.DateTimeFormat(locale, {
        weekday: "long",
        day: "numeric",
        month: "long",
        timeZone: "Europe/Prague",
      }).format(new Date("2026-06-12T07:00:00.000Z"));
      const customerAccessHeading = m.checkoutEmailCustomerAccessHeading(
        { date: customerAccessHeadingDate },
        { locale }
      );
      const accessLink = emailView.getByRole("link", {
        name: m.reservationShowPinCode({}, { locale }),
      });
      const invoiceLink = emailView.getByRole("link", {
        name: m.checkoutEmailCustomerInvoiceDownload({}, { locale }),
      });
      const accessCodeTable = accessLink.closest("table");
      const tableLabel = emailView.getByText(
        m.checkoutEmailTableNumberLabel({}, { locale })
      );
      const networkQrImage = emailView.getByRole("img", {
        name: m.checkoutEmailNetworkHeading({}, { locale }),
      });
      const mapLink = emailView.getByRole("link", {
        name: m.checkoutEmailLocationMapLink({}, { locale }),
      });
      const addressLink = emailView.getByRole("link", {
        name: `${workspaceSiteConstants.location.address.street}, ${workspaceSiteConstants.location.address.postalCode} ${workspaceSiteConstants.location.address.city} - ${workspaceSiteConstants.location.address.cityDistrict}`,
      });
      const expectedMapUrl = `https://www.google.com/maps/dir/?api=1&destination=${workspaceSiteConstants.location.coordinates.lat},${workspaceSiteConstants.location.coordinates.lng}`;

      expect(emailView.getByRole("heading", { level: 1 }).textContent).toBe(
        customerAccessHeading
      );
      expect(customerText).toContain(customerAccessHeading.toUpperCase());
      expect(
        emailView.queryByText(m.reservationEmailNameLabel({}, { locale }))
      ).toBeNull();
      expect(
        emailView.queryByText(m.reservationEmailPhoneLabel({}, { locale }))
      ).toBeNull();
      const fallbackBackground = accessCodeTable?.getAttribute("bgcolor");
      expect(fallbackBackground).toBeTruthy();
      expect(accessCodeTable?.getAttribute("style")).toContain(
        `background-color:${fallbackBackground}`
      );
      expect(accessCodeTable?.contains(invoiceLink)).toBe(false);
      expect(invoiceLink.closest("tr")?.textContent).toContain(
        m.checkoutEmailCustomerInvoiceLabel({}, { locale })
      );
      expect(
        emailView.getByText(m.checkoutEmailNetworkHeading({}, { locale }))
      ).toBeTruthy();
      expect(
        emailView.getByText(workspaceCheckoutCustomerNetworkDetails.ssid)
      ).toBeTruthy();
      expect(
        emailView.getByText(workspaceCheckoutCustomerNetworkDetails.password)
      ).toBeTruthy();
      expect(networkQrImage.getAttribute("src")).toBe("cid:workspace-wifi-qr");
      expect(tableLabel.nextElementSibling?.textContent).toBe("12");
      expect(
        emailView.queryByRole("img", {
          name: m.checkoutStatusTableMapTitle({}, { locale }),
        })
      ).toBeNull();
      expect(customerText).not.toContain(
        m.checkoutStatusTableMapTitle({}, { locale })
      );
      expect(emailView.getByText("dotypos-reservation-id")).toBeTruthy();
      expect(emailView.getByText("reservation-id")).toBeTruthy();
      expect(addressLink.getAttribute("href")).toBe(expectedMapUrl);
      expect(mapLink.getAttribute("href")).toBe(expectedMapUrl);
    } finally {
      await unregisterWorkspaceComponentTestEnv();
    }

    expect(customerEmail.attachments).toHaveLength(1);
    expect(customerEmail.attachments?.[0]).toMatchObject({
      contentId: "workspace-wifi-qr",
      contentType: "image/png",
      filename: "workspace-wifi-qr.png",
    });
    const qrAttachmentContent = customerEmail.attachments?.[0]?.content;
    if (!Buffer.isBuffer(qrAttachmentContent)) {
      throw new Error("Wi-Fi QR attachment content was not a PNG buffer.");
    }
    expect(qrAttachmentContent.subarray(1, 4).toString("ascii")).toBe("PNG");
    expect(
      createWorkspaceCheckoutWifiQrPayload(
        workspaceCheckoutCustomerNetworkDetails
      )
    ).toBe("WIFI:T:WPA;S:Deskohub Workspace;P:Workspace42;;");

    const internalLocale = "cs-CZ";
    const internalHtml = internalEmail.html ?? "";
    const internalText = internalEmail.text ?? "";
    expect(internalEmail.to).toEqual({
      email: testEmailAddress("workspace-internal"),
      name: workspaceSiteConstants.brand.name,
    });
    expect(internalEmail.subject).toBe(
      `[TESTING] ${m.checkoutEmailInternalPaidReservationSubject(
        { product: "Basic Day Pass", date: "12. 6. 2026" },
        { locale: internalLocale }
      )}`
    );
    expect(internalHtml).toContain("/admin/reservations/reservation-id");
    const internalHeading = m.checkoutEmailInternalPaidReservationHeading(
      {},
      { locale: internalLocale }
    );
    expect(internalHtml).toContain(internalHeading);
    expect(internalText).toContain(internalHeading.toUpperCase());
    expect(internalHtml).toContain(customerAddress);
    expect(internalText).toContain(customerAddress);
    for (const accessFragment of ["/reservation/access/", "accessToken="]) {
      expect(internalHtml).not.toContain(accessFragment);
      expect(internalText).not.toContain(accessFragment);
    }
  });

  test("logs without personal data and still sends staff email with unavailable amount and admin link when paid amount cannot be read, then renders the recorded amount on recovery", async () => {
    const { EmailConfigTag, EmailServiceTag } = await import(
      "@deskohub/email/backend/service"
    );
    const { WorkspaceCheckoutNetworkDetailsService } = await import(
      "./network-details.service"
    );
    const { WorkspaceReservationEmailService } = await import(
      "./workspace-reservation-email.service"
    );
    const { CustomerEmailLocaleService } = await import(
      "@/features/account/backend/customer-email-locale.service"
    );

    const customerAddress = testEmailAddress("customer");
    const reservation: WorkspaceReservationDetails = {
      id: fulfillmentReservationId,
      dotyposReservationId: DotyposReservationIdSchema.make(
        "dotypos-reservation-id"
      ),
      dotyposCustomerId: DotyposCustomerIdSchema.make("dotypos-customer-id"),
      authorAccountId: null,
      reservationDetails: {
        kind: "cowork",
        entryTier: "basic",
        coffee: false,
      },
      locale: "en-US",
      reservedFrom: Temporal.Instant.from("2026-06-12T07:00:00.000Z"),
      reservedUntil: Temporal.Instant.from("2026-06-12T11:00:00.000Z"),
      providerStatus: "CONFIRMED",
      seats: 1,
      placement: { kind: "assigned", table: { name: "12" } },
      booking: {
        id: DotyposReservationIdSchema.make("dotypos-reservation-id"),
        status: "CONFIRMED",
        startDate: "2026-06-12T07:00:00.000Z",
        endDate: "2026-06-12T11:00:00.000Z",
        seats: "1",
      },
      customer: {
        id: DotyposCustomerIdSchema.make("dotypos-customer-id"),
        name: "Ada",
        surname: "Lovelace",
        email: customerAddress,
        phone: "+420123456789",
      },
    };

    const runDispatch = async (paidAmount?: {
      readonly value: number;
      readonly exponent: number;
      readonly currency: "CZK";
    }) => {
      const sentMessages: EmailMessage[] = [];
      const warnEntries: string[] = [];
      const logger = Logger.make((options) => {
        if (options.logLevel === "Warn") {
          warnEntries.push(JSON.stringify(options.message));
        }
      });
      const emailService: IEmailService = {
        send: (message) =>
          Effect.sync(() => {
            sentMessages.push(message);
            return {
              id: EmailDeliveryIdSchema.make(`email-${sentMessages.length}`),
              status: "sent" as const,
              provider: "mock",
              timestamp: new Date(),
            };
          }),
        sendBatch: () => Effect.succeed([]),
      };
      const emailConfig: EmailConfig = {
        defaultFrom: { email: testEmailAddress("noreply"), name: "Deskohub" },
      };

      const deliveryId = await Effect.gen(function* () {
        const service = yield* WorkspaceReservationEmailService;
        return yield* service.sendPaidReservationEmails({
          author: null,
          reservation,
          customerEmailLocale: reservation.locale,
          ...(paidAmount && { paidAmount }),
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            WorkspaceReservationEmailService.Default.pipe(
              Layer.provide(NoReservationInvitations),
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(EmailServiceTag, emailService),
                  Layer.succeed(EmailConfigTag, emailConfig),
                  WorkspaceCheckoutNetworkDetailsService.Default,
                  Layer.succeed(CustomerEmailLocaleService, {
                    byDotyposCustomer: () =>
                      Effect.succeed({ kind: "guest" as const }),
                  })
                )
              )
            ),
            Logger.layer([logger])
          )
        ),
        Effect.runPromise
      );

      return { deliveryId, sentMessages, warnEntries };
    };

    // 1. Missing/unreadable paid amount: customer succeeds, staff still receives
    //    unavailable notice + admin link, warning contains zero personal data.
    const unavailableRun = await runDispatch(undefined);
    expect(unavailableRun.deliveryId).toBe(
      EmailDeliveryIdSchema.make("email-1")
    );
    expect(unavailableRun.sentMessages).toHaveLength(2);
    const unavailableStaff = unavailableRun.sentMessages[1];
    expect(unavailableStaff?.html).toContain(
      `/admin/reservations/${fulfillmentReservationId}`
    );
    expect(unavailableStaff?.text).toContain(
      m.withdrawalPaidAmount({}, { locale: "cs-CZ" })
    );
    expect(unavailableStaff?.text).toContain(
      m.checkoutEmailInternalPaidAmountUnavailable({}, { locale: "cs-CZ" })
    );
    expect(unavailableRun.warnEntries.length).toBeGreaterThan(0);
    for (const pii of ["Ada", "Lovelace", customerAddress, "+420123456789"]) {
      expect(unavailableRun.warnEntries.join("\n")).not.toContain(pii);
    }

    // 2. Recovery with loaded amount: renders the recorded price and logs no warning.
    const recoveredRun = await runDispatch({
      value: 89000,
      exponent: 2,
      currency: "CZK",
    });
    expect(recoveredRun.sentMessages).toHaveLength(2);
    const recoveredStaff = recoveredRun.sentMessages[1];
    expect(recoveredStaff?.html).toContain(
      `/admin/reservations/${fulfillmentReservationId}`
    );
    expect(recoveredStaff?.text).toContain("890");
    expect(recoveredStaff?.text).not.toContain(
      m.checkoutEmailInternalPaidAmountUnavailable({}, { locale: "cs-CZ" })
    );
    expect(recoveredRun.warnEntries).toHaveLength(0);
  });
});

describe("sendPaidReservationEmails author confirmation", () => {
  const authorAddress = testEmailAddress("author");
  const authorConfirmationTag = "workspace-reservation-author-confirmation";
  const activeAuthor = (
    overrides: Partial<Extract<ReservationAuthor, { kind: "active" }>> = {}
  ): ReservationAuthor => ({
    kind: "active",
    accountId: authorAccountId,
    dotyposCustomerId: DotyposCustomerIdSchema.make(
      "author-dotypos-customer-id"
    ),
    email: authorAddress,
    locale: "cs-CZ",
    ...overrides,
  });

  const sendWithAuthor = async (input: {
    readonly author: ReservationAuthor | null;
    readonly reservation?: WorkspaceReservationDetails;
    readonly failAuthorSend?: boolean;
  }) => {
    const { EmailConfigTag, EmailServiceError, EmailServiceTag } = await import(
      "@deskohub/email/backend/service"
    );
    const { WorkspaceCheckoutNetworkDetailsService } = await import(
      "./network-details.service"
    );
    const { WorkspaceReservationEmailService } = await import(
      "./workspace-reservation-email.service"
    );
    const reservation = input.reservation ?? makeReservation({});
    const sentMessages: EmailMessage[] = [];
    const emailService: EmailService = {
      send: mock((message: EmailMessage) => {
        sentMessages.push(message);
        return input.failAuthorSend &&
          message.tags?.includes(authorConfirmationTag)
          ? Effect.fail(new EmailServiceError("Author send failed."))
          : Effect.succeed(sentResult(`email-${sentMessages.length}`));
      }),
      sendBatch: () =>
        Effect.die("Reservation email tests do not send batches."),
    };
    const emailConfig: EmailProviderConfig = {
      provider: "console",
      defaultFrom: {
        email: workspaceDefaultFromAddress,
        name: "Deskohub Workspace",
      },
    };
    const errorMessages: string[] = [];
    const logger = Logger.make((options) => {
      if (options.logLevel === "Error") {
        errorMessages.push(
          String(
            Array.isArray(options.message)
              ? options.message[0]
              : options.message
          )
        );
      }
    });

    const customerDeliveryId = await Effect.gen(function* () {
      const service = yield* WorkspaceReservationEmailService;
      return yield* service.sendPaidReservationEmails({
        reservation,
        customerEmailLocale: "en-US",
        author: input.author,
      });
    }).pipe(
      Effect.provide(
        WorkspaceReservationEmailService.Default.pipe(
          Layer.provide(NoReservationInvitations),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(EmailServiceTag, emailService),
              Layer.succeed(EmailConfigTag, emailConfig),
              WorkspaceCheckoutNetworkDetailsService.Default,
              customerEmailLocaleLayer
            )
          )
        )
      ),
      Effect.provide(Logger.layer([logger])),
      Effect.runPromise
    );

    return {
      customerDeliveryId,
      errorMessages,
      tags: sentMessages.map((message) => message.tags),
      authorMessage: sentMessages.find((message) =>
        message.tags?.includes(authorConfirmationTag)
      ),
    };
  };

  test("sends only the customer and staff emails for the customer's own booking", async () => {
    const sent = await sendWithAuthor({
      author: activeAuthor({ dotyposCustomerId: customerId }),
    });

    expect(sent.tags).toEqual([
      ["workspace-paid-reservation-access"],
      ["workspace-paid-reservation-internal"],
    ]);
  });

  test("sends no author confirmation for a deleted author or an authorless reservation", async () => {
    for (const author of [
      { kind: "deleted", accountId: authorAccountId } as const,
      null,
    ]) {
      const sent = await sendWithAuthor({ author });

      expect(sent.authorMessage).toBeUndefined();
      expect(sent.tags).toHaveLength(2);
    }
  });

  test("confirms a booking for someone else to the author's login email in the author's language, linking only the status page", async () => {
    const sent = await sendWithAuthor({ author: activeAuthor() });
    const message = sent.authorMessage;
    if (!message) throw new Error("author confirmation was not sent");

    expect(sent.tags).toEqual([
      ["workspace-paid-reservation-access"],
      [authorConfirmationTag],
      ["workspace-paid-reservation-internal"],
    ]);
    expect(message.to).toEqual({ email: authorAddress });
    expect(message.subject).toBe(
      m.checkoutEmailAuthorSubject(
        { customer: "Ada Lovelace" },
        { locale: "cs-CZ" }
      )
    );
    expect(message.idempotencyKey).toBe(
      "workspace-reservation-author-confirmation-reservation-id"
    );
    expect(message.metadata).toEqual({
      deploymentEnvironment: "development",
      source: "workspace-paid-fulfillment",
      workspaceReservationId: "reservation-id",
    });

    const html = message.html ?? "";
    const text = message.text ?? "";
    for (const content of [html, text]) {
      expect(content).not.toContain("accessToken");
      expect(content).not.toContain("/reservation/access/");
      expect(content).not.toContain("/reservation/invoice/");
    }

    registerWorkspaceComponentTestEnv();
    try {
      const emailView = renderEmailHtml(html);
      expect(
        emailView.getByText(
          m.checkoutEmailAuthorHeading(
            {
              customer: "Ada Lovelace",
              product: m.reservationTierBasicTitle({}, { locale: "cs-CZ" }),
            },
            { locale: "cs-CZ" }
          )
        )
      ).toBeDefined();
      const statusLink = emailView.getByRole("link", {
        name: m.reservationView({}, { locale: "cs-CZ" }),
      });
      const statusUrl = new URL(statusLink.getAttribute("href") ?? "");
      expect(statusUrl.pathname).toBe(
        "/cs-CZ/reservation/status/reservation-id"
      );
      expect(statusUrl.searchParams.has("accessToken")).toBe(false);
      for (const link of emailView.getAllByRole("link")) {
        const href = link.getAttribute("href") ?? "";
        expect(href).not.toContain("/reservation/access/");
        expect(href).not.toContain("/reservation/invoice/");
      }
    } finally {
      await unregisterWorkspaceComponentTestEnv();
    }
  });

  test("falls back to the reservation language and a neutral customer name", async () => {
    const sent = await sendWithAuthor({
      author: activeAuthor({ locale: null }),
      reservation: makeReservation({
        customer: { ...customer, firstName: null, lastName: null },
      }),
    });
    const message = sent.authorMessage;
    if (!message) throw new Error("author confirmation was not sent");

    const someoneElse = m.checkoutEmailAuthorCustomerFallback(
      {},
      { locale: "en-US" }
    );
    expect(message.subject).toBe(
      m.checkoutEmailAuthorSubject(
        { customer: someoneElse },
        { locale: "en-US" }
      )
    );
    expect(message.html).toContain(
      m.checkoutEmailAuthorHeading(
        {
          customer: someoneElse,
          product: m.reservationTierBasicTitle({}, { locale: "en-US" }),
        },
        { locale: "en-US" }
      )
    );
    expect(message.text).toContain("/en-US/reservation/status/reservation-id");
  });

  test("renders the author confirmation preview in each shipped locale", async () => {
    const { createReservationAuthorEmailPreviewHtml } = await import(
      "./workspace-reservation-email.service"
    );

    for (const locale of ["en-US", "cs-CZ"] as const) {
      const statusUrl = `https://workspace.deskohub.test/${locale}/reservation/status/reservation-id`;
      const html = await createReservationAuthorEmailPreviewHtml({
        locale,
        statusUrl,
        reservation: makeReservation({ locale }),
      }).pipe(Effect.runPromise);

      expect(html).toContain(`lang="${locale}"`);
      expect(html).toContain(
        m.checkoutEmailAuthorHeading(
          {
            customer: "Ada Lovelace",
            product: m.reservationTierBasicTitle({}, { locale }),
          },
          { locale }
        )
      );
      expect(html).toContain(`href="${statusUrl}"`);
      expect(html).toContain(m.reservationView({}, { locale }));
    }
  });

  test("keeps the customer delivery and logs when the author confirmation fails", async () => {
    const sent = await sendWithAuthor({
      author: activeAuthor(),
      failAuthorSend: true,
    });

    expect(sent.customerDeliveryId).toBe(EmailDeliveryIdSchema.make("email-1"));
    expect(sent.errorMessages).toContain(
      "Workspace reservation author confirmation failed"
    );
    expect(sent.tags).toEqual([
      ["workspace-paid-reservation-access"],
      [authorConfirmationTag],
      ["workspace-paid-reservation-internal"],
    ]);
  });
});

describe("sendPaidReservationEmails idempotency", () => {
  test("passes the explicit initial customer key to the provider message only", async () => {
    const { WorkspaceReservationEmailService } = await import(
      "./workspace-reservation-email.service"
    );
    const { createCustomerEmailInitialIdempotencyKey } = await import(
      "./customer-email-idempotency-key"
    );
    const { EmailConfigTag, EmailServiceTag } = await import(
      "@deskohub/email/backend/service"
    );
    const { WorkspaceCheckoutNetworkDetailsService } = await import(
      "./network-details.service"
    );
    const reservation = makeReservation({});
    const sentMessages: EmailMessage[] = [];
    const emailService: EmailService = {
      send: mock((message: EmailMessage) => {
        sentMessages.push(message);
        return Effect.succeed(sentResult(`email-${sentMessages.length}`));
      }),
      sendBatch: () =>
        Effect.die("Reservation email tests do not send batches."),
    };
    const emailConfig: EmailProviderConfig = {
      provider: "console",
      defaultFrom: {
        email: workspaceDefaultFromAddress,
        name: "Deskohub Workspace",
      },
    };

    setDeploymentConfig({
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-preview-bypass",
    });
    try {
      await Effect.gen(function* () {
        const service = yield* WorkspaceReservationEmailService;
        yield* service.sendPaidReservationEmails({
          author: null,
          reservation,
          customerEmailLocale: "en-US",
          customerEmailIdempotencyKey: createCustomerEmailInitialIdempotencyKey(
            reservation.id
          ),
        });
      }).pipe(
        Effect.provide(
          WorkspaceReservationEmailService.Default.pipe(
            Layer.provide(NoReservationInvitations),
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(EmailServiceTag, emailService),
                Layer.succeed(EmailConfigTag, emailConfig),
                WorkspaceCheckoutNetworkDetailsService.Default,
                customerEmailLocaleLayer
              )
            )
          )
        ),
        Effect.runPromise
      );
    } finally {
      resetDeploymentConfig();
    }

    expect(sentMessages).toHaveLength(2);
    const [customerMessage, internalMessage] = sentMessages;
    expect(customerMessage?.tags).toEqual([
      "workspace-paid-reservation-access",
    ]);
    expect(customerMessage?.metadata?.workspaceReservationId).toBe(
      reservation.id
    );
    expect(customerMessage?.idempotencyKey).toBe(
      "workspace-paid-reservation-access-reservation-id"
    );
    expect(internalMessage?.idempotencyKey).toBeUndefined();
  });
});

describe("sendPaidReservationEmails idempotent retry stability", () => {
  test("sends byte-identical complete customer requests under one idempotency key while the clock advances", async () => {
    const { WorkspaceReservationEmailService } = await import(
      "./workspace-reservation-email.service"
    );
    const { createCustomerEmailInitialIdempotencyKey } = await import(
      "./customer-email-idempotency-key"
    );
    const { EmailConfigTag, EmailServiceTag } = await import(
      "@deskohub/email/backend/service"
    );
    const { WorkspaceCheckoutNetworkDetailsService } = await import(
      "./network-details.service"
    );
    const { details: reservation } =
      await loadOpenSpaceReservationFromSyntheticSnapshot();
    const idempotencyKey = createCustomerEmailInitialIdempotencyKey(
      reservation.id
    );
    const sentMessages: EmailMessage[] = [];
    const emailService: EmailService = {
      send: mock((message: EmailMessage) => {
        sentMessages.push(message);
        return Effect.succeed(sentResult(`email-${sentMessages.length}`));
      }),
      sendBatch: () =>
        Effect.die("Reservation email tests do not send batches."),
    };
    const emailConfig: EmailProviderConfig = {
      provider: "console",
      defaultFrom: {
        email: workspaceDefaultFromAddress,
        name: "Deskohub Workspace",
      },
    };

    const originalDateNow = Date.now;
    setDeploymentConfig({
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-preview-bypass",
    });
    try {
      const sendOnce = () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceReservationEmailService;
          yield* service.sendPaidReservationEmails({
            author: null,
            reservation,
            customerEmailLocale: "en-US",
            customerEmailIdempotencyKey: idempotencyKey,
          });
        }).pipe(
          Effect.provide(
            WorkspaceReservationEmailService.Default.pipe(
              Layer.provide(NoReservationInvitations),
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(EmailServiceTag, emailService),
                  Layer.succeed(EmailConfigTag, emailConfig),
                  WorkspaceCheckoutNetworkDetailsService.Default,
                  customerEmailLocaleLayer
                )
              )
            )
          ),
          Effect.runPromise
        );

      Date.now = () =>
        Temporal.Instant.from("2026-06-20T08:00:00Z").epochMilliseconds;
      await sendOnce();
      Date.now = () =>
        Temporal.Instant.from("2026-06-20T09:37:12Z").epochMilliseconds;
      await sendOnce();
    } finally {
      Date.now = originalDateNow;
      resetDeploymentConfig();
    }

    expect(sentMessages).toHaveLength(4);
    const [firstCustomer, firstInternal, secondCustomer, secondInternal] =
      sentMessages;
    expect(firstCustomer?.idempotencyKey).toBe(idempotencyKey);
    expect(secondCustomer?.idempotencyKey).toBe(idempotencyKey);
    expect(firstCustomer?.html).toContain("accessToken=");
    expect(firstCustomer?.text).toContain("accessToken=");
    expect(firstCustomer?.html).toContain("9-11, 15, 16, wallee, gromice");
    expect(firstCustomer?.text).toContain("9-11, 15, 16, wallee, gromice");
    expect(secondCustomer).toEqual(firstCustomer);
    expect(secondInternal).toEqual(firstInternal);
    const firstQr = firstCustomer?.attachments?.find(
      (attachment) => attachment.filename === "workspace-wifi-qr.png"
    );
    const secondQr = secondCustomer?.attachments?.find(
      (attachment) => attachment.filename === "workspace-wifi-qr.png"
    );
    const firstQrBytes = firstQr?.content;
    const secondQrBytes = secondQr?.content;
    assert(Buffer.isBuffer(firstQrBytes), "Expected the first Wi-Fi QR buffer");
    assert(
      Buffer.isBuffer(secondQrBytes),
      "Expected the second Wi-Fi QR buffer"
    );
    expect(Buffer.compare(firstQrBytes, secondQrBytes)).toBe(0);
    expect(
      firstCustomer?.attachments?.map((attachment) => attachment.filename)
    ).toEqual(["workspace-wifi-qr.png"]);
    expect(firstCustomer?.html).toContain(
      "https://workspace.deskohub.cz/workspace-location-map.jpeg"
    );
    expect(staticMapImageCalls).toHaveLength(0);
  });
});

describe("sendPaidReservationEmails reservation access capability", () => {
  test("issues the invoice link in the reservation locale when the email follows a different preference", async () => {
    const { EmailConfigTag, EmailServiceTag } = await import(
      "@deskohub/email/backend/service"
    );
    const { WorkspaceReservationEmailService } = await import(
      "./workspace-reservation-email.service"
    );
    const { WorkspaceCheckoutNetworkDetailsService } = await import(
      "./network-details.service"
    );
    const { openReservationAccessToken: openSignedReservationAccessToken } =
      await import(
        "@deskohub/workspace-backend/features/reservation/backend/reservation-access-token"
      );
    const { reservationAccessTokenQueryParam, reservationAccessTokenSchema } =
      await import("@/features/reservation/reservation-access-token");
    const { workspaceReservationIdSchema } = await import(
      "@/features/reservation/persistence-contracts"
    );

    // An English reservation whose owner later saved Czech as their language.
    const reservation = makeReservation({
      id: workspaceReservationIdSchema.make("preference-email-1"),
      locale: "en-US",
    });
    const sentMessages: EmailMessage[] = [];
    const emailService: EmailService = {
      send: mock((message: EmailMessage) => {
        sentMessages.push(message);
        return Effect.succeed(sentResult("preference-email-1"));
      }),
      sendBatch: () =>
        Effect.die("Reservation email tests do not send batches."),
    };
    const emailConfig: EmailProviderConfig = {
      provider: "console",
      defaultFrom: {
        email: workspaceDefaultFromAddress,
        name: "Deskohub Workspace",
      },
    };

    await Effect.gen(function* () {
      const service = yield* WorkspaceReservationEmailService;
      yield* service.sendPaidReservationEmails({
        author: null,
        reservation,
        customerEmailLocale: "cs-CZ",
      });
    }).pipe(
      Effect.provide(
        WorkspaceReservationEmailService.Default.pipe(
          Layer.provide(NoReservationInvitations),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(EmailServiceTag, emailService),
              Layer.succeed(EmailConfigTag, emailConfig),
              WorkspaceCheckoutNetworkDetailsService.Default,
              customerEmailLocaleLayer
            )
          )
        )
      ),
      Effect.runPromise
    );

    const customerMessage = sentMessages.find((message) =>
      message.tags?.includes("workspace-paid-reservation-access")
    );
    if (!customerMessage) {
      throw new Error("captured customer reservation email is missing");
    }
    expect(customerMessage.subject).toBe(
      m.checkoutEmailCustomerAccessSubject({}, { locale: "cs-CZ" })
    );

    // The invoice page validates its token and the reservation's locale
    // against the URL locale, so the link is issued in the reservation's.
    const invoiceUrl = extractReservationEmailUrl(
      customerMessage,
      `/en-US/reservation/invoice/${reservation.id}`
    );
    const invoiceToken = invoiceUrl.searchParams.get(
      reservationAccessTokenQueryParam
    );
    if (invoiceToken === null) {
      throw new Error("captured invoice token is missing");
    }
    const invoiceClaims = await Effect.runPromise(
      openSignedReservationAccessToken({
        token: reservationAccessTokenSchema.make(invoiceToken),
        orderId: reservation.id,
        locale: reservation.locale,
      })
    );
    expect(invoiceClaims.locale).toBe("en-US");

    // The access link only needs its token and URL to agree; it follows the
    // email language and the proxy exchanges it before any locale decision.
    const accessUrl = extractReservationEmailUrl(
      customerMessage,
      `/cs-CZ/reservation/access/${reservation.id}`
    );
    const accessToken = accessUrl.searchParams.get(
      reservationAccessTokenQueryParam
    );
    if (accessToken === null) {
      throw new Error("captured access token is missing");
    }
    const accessClaims = await Effect.runPromise(
      openSignedReservationAccessToken({
        token: reservationAccessTokenSchema.make(accessToken),
        orderId: reservation.id,
        locale: "cs-CZ",
      })
    );
    expect(accessClaims.locale).toBe("cs-CZ");
  });

  test("captures real signed access and invoice links for both locales and exchanges the access link", async () => {
    const { EmailConfigTag, EmailServiceTag } = await import(
      "@deskohub/email/backend/service"
    );
    const { NextRequest } = await import("next/server");
    const { WorkspaceReservationEmailService } = await import(
      "./workspace-reservation-email.service"
    );
    const { WorkspaceCheckoutNetworkDetailsService } = await import(
      "./network-details.service"
    );
    const { proxy } = await import("@/proxy");
    const { getReservationAccessCookieName } = await import(
      "@/features/reservation/backend/reservation-access-cookie"
    );
    const { openReservationAccessToken: openSignedReservationAccessToken } =
      await import(
        "@deskohub/workspace-backend/features/reservation/backend/reservation-access-token"
      );
    const { reservationAccessTokenQueryParam, reservationAccessTokenSchema } =
      await import("@/features/reservation/reservation-access-token");
    const { workspaceReservationIdSchema } = await import(
      "@/features/reservation/persistence-contracts"
    );

    // Keep the service and its token signer real; only the email transport is captured.
    const reservations = (["en-US", "cs-CZ"] as const).map((locale, index) =>
      makeReservation({
        id: workspaceReservationIdSchema.make(`captured-email-${index + 1}`),
        locale,
      })
    );
    const sentMessages: EmailMessage[] = [];
    const emailService: EmailService = {
      send: mock((message: EmailMessage) => {
        sentMessages.push(message);
        return Effect.succeed(
          sentResult(`captured-email-${sentMessages.length}`)
        );
      }),
      sendBatch: () =>
        Effect.die("Reservation email tests do not send batches."),
    };
    const emailConfig: EmailProviderConfig = {
      provider: "console",
      defaultFrom: {
        email: workspaceDefaultFromAddress,
        name: "Deskohub Workspace",
      },
    };

    await Effect.gen(function* () {
      const service = yield* WorkspaceReservationEmailService;
      for (const reservation of reservations) {
        yield* service.sendPaidReservationEmails({
          author: null,
          reservation,
          customerEmailLocale: reservation.locale,
        });
      }
    }).pipe(
      Effect.provide(
        WorkspaceReservationEmailService.Default.pipe(
          Layer.provide(NoReservationInvitations),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(EmailServiceTag, emailService),
              Layer.succeed(EmailConfigTag, emailConfig),
              WorkspaceCheckoutNetworkDetailsService.Default,
              customerEmailLocaleLayer
            )
          )
        )
      ),
      Effect.runPromise
    );

    const customerMessages = sentMessages.filter((message) =>
      message.tags?.includes("workspace-paid-reservation-access")
    );
    expect(sentMessages.length).toBe(reservations.length * 2);
    expect(customerMessages.length).toBe(reservations.length);

    for (const reservation of reservations) {
      const customerMessage = customerMessages.find(
        (message) => message.metadata?.workspaceReservationId === reservation.id
      );
      if (!customerMessage) {
        throw new Error("captured customer reservation email is missing");
      }

      const accessUrl = extractReservationEmailUrl(
        customerMessage,
        `/${reservation.locale}/reservation/access/${reservation.id}`
      );
      const invoiceUrl = extractReservationEmailUrl(
        customerMessage,
        `/${reservation.locale}/reservation/invoice/${reservation.id}`
      );
      const accessTokenValue = accessUrl.searchParams.get(
        reservationAccessTokenQueryParam
      );
      const invoiceTokenValue = invoiceUrl.searchParams.get(
        reservationAccessTokenQueryParam
      );

      expect(accessUrl.hash === "").toBe(true);
      expect(invoiceUrl.hash === "").toBe(true);
      expect(
        accessUrl.searchParams.getAll(reservationAccessTokenQueryParam).length
      ).toBe(1);
      expect(
        invoiceUrl.searchParams.getAll(reservationAccessTokenQueryParam).length
      ).toBe(1);
      expect(
        accessTokenValue !== null &&
          accessTokenValue.length > 0 &&
          accessTokenValue.split(".").length === 2
      ).toBe(true);
      expect(
        invoiceTokenValue !== null && invoiceTokenValue === accessTokenValue
      ).toBe(true);

      if (accessTokenValue === null) {
        throw new Error("captured reservation access token is missing");
      }
      const accessToken = reservationAccessTokenSchema.make(accessTokenValue);
      const claims = await Effect.runPromise(
        openSignedReservationAccessToken({
          token: accessToken,
          orderId: reservation.id,
          locale: reservation.locale,
        })
      );
      expect({
        orderMatches: claims.orderId === reservation.id,
        localeMatches: claims.locale === reservation.locale,
        purposeMatches: claims.purpose === "reservation-access",
      }).toEqual({
        orderMatches: true,
        localeMatches: true,
        purposeMatches: true,
      });

      const response = await proxy(new NextRequest(accessUrl));
      expect(response.status).toBe(307);

      const location = response.headers.get("location");
      if (!location) {
        throw new Error("reservation access exchange redirect is missing");
      }
      let cleanUrl: URL;
      try {
        cleanUrl = new URL(location);
      } catch {
        throw new Error("reservation access exchange redirect is invalid");
      }
      expect(cleanUrl.origin === accessUrl.origin).toBe(true);
      expect(cleanUrl.pathname === accessUrl.pathname).toBe(true);
      expect(cleanUrl.search === "" && cleanUrl.hash === "").toBe(true);

      const cookieName = getReservationAccessCookieName(reservation.id);
      const setCookie = response.headers.get("set-cookie") ?? "";
      const cookieHeaderStart = setCookie.indexOf(`${cookieName}=`);
      const cookieHeader =
        cookieHeaderStart === -1 ? "" : setCookie.slice(cookieHeaderStart);
      const hasCookieAttribute = (attribute: string) =>
        new RegExp(`;\\s*${attribute}(?:;|,|$)`, "i").test(cookieHeader);
      const maxAge = Number(/Max-Age=(\d+)/i.exec(cookieHeader)?.[1]);
      expect({
        namedCookie: cookieHeaderStart !== -1,
        signedValue: Boolean(response.cookies.get(cookieName)?.value),
        path: hasCookieAttribute("Path=/"),
        secure: hasCookieAttribute("Secure"),
        httpOnly: hasCookieAttribute("HttpOnly"),
        sameSite: hasCookieAttribute("SameSite=Lax"),
        maxAge: maxAge === heldReservationLinkMaxAgeSeconds,
      }).toEqual({
        namedCookie: true,
        signedValue: true,
        path: true,
        secure: true,
        httpOnly: true,
        sameSite: true,
        maxAge: true,
      });
    }
  });
});

const runCustomerNoticeScenario = async (
  outcome: typeof customerEmailLocaleOutcome,
  send: (
    service: IWorkspaceReservationEmailService
  ) => Effect.Effect<void, EmailSendError>
) => {
  customerEmailLocaleOutcome = outcome;
  customerEmailLocaleReads.length = 0;
  const { WorkspaceReservationEmailService } = await import(
    "./workspace-reservation-email.service"
  );
  const { EmailConfigTag, EmailServiceTag } = await import(
    "@deskohub/email/backend/service"
  );
  const { WorkspaceCheckoutNetworkDetailsService } = await import(
    "./network-details.service"
  );

  const sentMessages: EmailMessage[] = [];
  const emailService: EmailService = {
    send: mock((message: EmailMessage) => {
      sentMessages.push(message);
      return Effect.succeed(sentResult(`email-${sentMessages.length}`));
    }),
    sendBatch: () => Effect.die("Reservation email tests do not send batches."),
  };
  const emailConfig: EmailProviderConfig = {
    provider: "console",
    defaultFrom: {
      email: workspaceDefaultFromAddress,
      name: "Deskohub Workspace",
    },
  };

  setDeploymentConfig({
    VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-preview-bypass",
  });
  try {
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* send(yield* WorkspaceReservationEmailService);
      }).pipe(
        Effect.provide(
          WorkspaceReservationEmailService.Default.pipe(
            Layer.provide(NoReservationInvitations),
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(EmailServiceTag, emailService),
                Layer.succeed(EmailConfigTag, emailConfig),
                WorkspaceCheckoutNetworkDetailsService.Default,
                customerEmailLocaleLayer
              )
            )
          )
        )
      )
    );
    return { exit, sentMessages, reads: customerEmailLocaleReads };
  } finally {
    resetDeploymentConfig();
  }
};

describe("reservation customer email language", () => {
  // The paid-fulfillment workflow owns paid-send locale resolution through the
  // exported resolver; the service itself applies the locale it receives.
  const runResolverScenario = async (
    outcome: typeof customerEmailLocaleOutcome,
    reservation: WorkspaceReservationDetails
  ) => {
    customerEmailLocaleOutcome = outcome;
    customerEmailLocaleReads.length = 0;
    const { createCustomerEmailLocaleResolver } = await import(
      "./workspace-reservation-email.service"
    );

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const emailLocale = yield* CustomerEmailLocaleService;
        return yield* createCustomerEmailLocaleResolver(emailLocale)(
          reservation
        );
      }).pipe(Effect.provide(customerEmailLocaleLayer))
    );
    return { exit, reads: customerEmailLocaleReads };
  };

  test("uses the linked account's saved preference over the reservation locale", async () => {
    const reservation = makeReservation({ locale: "en-US" });

    const { exit, reads } = await runResolverScenario(
      { kind: "account", locale: "cs-CZ" },
      reservation
    );

    expect(exit._tag).toBe("Success");
    expect(exit._tag === "Success" && exit.value).toBe("cs-CZ");
    expect(reads).toEqual([reservation.dotyposCustomerId]);
  });

  test("keeps the reservation locale for an unlinked guest reservation", async () => {
    const reservation = makeReservation({ locale: "en-US" });

    const { exit, reads } = await runResolverScenario(
      { kind: "guest" },
      reservation
    );

    expect(exit._tag).toBe("Success");
    expect(exit._tag === "Success" && exit.value).toBe("en-US");
    expect(reads).toEqual([reservation.dotyposCustomerId]);
  });

  test("fails instead of guessing a language when the preference read fails", async () => {
    const reservation = makeReservation({ locale: "en-US" });

    const { exit, reads } = await runResolverScenario(
      { kind: "read-error", code: "customer-email-locale.read" },
      reservation
    );

    expect(exit._tag).toBe("Failure");
    expect(reads).toEqual([reservation.dotyposCustomerId]);
  });

  test("uses the linked account's saved preference for cancellation emails", async () => {
    const { m } = await import("@/features/i18n");
    const reservation = makeReservation({ locale: "en-US" });

    const { exit, sentMessages, reads } = await runCustomerNoticeScenario(
      { kind: "account", locale: "cs-CZ" },
      (service) =>
        service.sendCancellationEmail({
          reservation,
          cancelledAt,
          returnedEntry: null,
        })
    );

    expect(exit._tag).toBe("Success");
    expect(reads).toEqual([reservation.dotyposCustomerId]);
    const cancellationMessage = sentMessages[0];
    expect(cancellationMessage?.subject).toBe(
      m.reservationCancellationEmailSubject({}, { locale: "cs-CZ" })
    );
    expect(cancellationMessage?.html).toContain(
      `href="mailto:${workspaceSiteConstants.contact.infoEmail}"`
    );
    expect(cancellationMessage?.html).toContain(
      `/cs-CZ/reservation/status/${reservation.id}`
    );
  });

  test("renders the recorded partial refund amount in the cancellation email", async () => {
    const reservation = makeReservation({ locale: "en-US" });
    const { exit, sentMessages } = await runCustomerNoticeScenario(
      { kind: "guest" },
      (service) =>
        service.sendCancellationEmail({
          reservation,
          cancelledAt,
          returnedEntry: null,
          refund: {
            kind: "partial",
            amount: { value: 25000, exponent: 2, currency: "CZK" },
          },
        })
    );

    expect(exit._tag).toBe("Success");
    const cancellationMessage = sentMessages[0];
    expect(cancellationMessage?.text).toContain("250");
    expect(cancellationMessage?.html).toContain(
      `/en-US/reservation/status/${reservation.id}`
    );
    expect(cancellationMessage?.html).toContain(
      `href="mailto:${workspaceSiteConstants.contact.infoEmail}"`
    );
  });
});

describe("sendRestorationEmail", () => {
  test("sends the customer the restoration with its own tag and the reservation IDs", async () => {
    const reservation = makeReservation({ locale: "en-US" });

    const { exit, sentMessages, reads } = await runCustomerNoticeScenario(
      { kind: "guest" },
      (service) =>
        service.sendRestorationEmail({
          reservation,
          cancelledAt,
          accessReissued: true,
          entryRetaken: false,
        })
    );

    expect(exit._tag).toBe("Success");
    expect(reads).toEqual([reservation.dotyposCustomerId]);
    expect(sentMessages).toHaveLength(1);
    const message = sentMessages[0];
    expect(message?.to).toEqual({ email: customerAddress });
    expect(message?.subject).toBe(
      m.reservationRestorationEmailSubject({}, { locale: "en-US" })
    );
    expect(message?.tags).toEqual(["workspace-reservation-restoration"]);
    expect(message?.metadata?.workspaceReservationId).toBe(reservation.id);
    expect(message?.metadata?.dotyposReservationId).toBe(
      reservation.dotyposReservationId
    );
    expect(message?.html).toContain(
      `/en-US/reservation/access/${reservation.id}?accessToken=`
    );
    expect(message?.text).toContain("/reservation/access/");
    expect(message?.text).not.toContain("1234");
  });

  test("links no access page when the restoration issued no new access code", async () => {
    const reservation = makeReservation({ locale: "en-US" });

    const { exit, sentMessages } = await runCustomerNoticeScenario(
      { kind: "guest" },
      (service) =>
        service.sendRestorationEmail({
          reservation,
          cancelledAt,
          accessReissued: false,
          entryRetaken: false,
        })
    );

    expect(exit._tag).toBe("Success");
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.html).not.toContain("/reservation/access/");
    expect(sentMessages[0]?.html).not.toContain("accessToken=");
    expect(sentMessages[0]?.text).not.toContain("accessToken=");
  });

  test("writes in the linked account's saved language and links the access page in it", async () => {
    const reservation = makeReservation({ locale: "en-US" });

    const { exit, sentMessages } = await runCustomerNoticeScenario(
      { kind: "account", locale: "cs-CZ" },
      (service) =>
        service.sendRestorationEmail({
          reservation,
          cancelledAt,
          accessReissued: true,
          entryRetaken: false,
        })
    );

    expect(exit._tag).toBe("Success");
    expect(sentMessages[0]?.subject).toBe(
      m.reservationRestorationEmailSubject({}, { locale: "cs-CZ" })
    );
    expect(sentMessages[0]?.html).toContain(
      `/cs-CZ/reservation/access/${reservation.id}?accessToken=`
    );
  });

  test("fails without sending when the customer has no email address", async () => {
    const reservation = makeReservation({
      customer: { ...customer, email: " " },
    });

    const { exit, sentMessages } = await runCustomerNoticeScenario(
      { kind: "guest" },
      (service) =>
        service.sendRestorationEmail({
          reservation,
          cancelledAt,
          accessReissued: true,
          entryRetaken: false,
        })
    );

    expect(exit._tag).toBe("Failure");
    expect(sentMessages).toHaveLength(0);
  });

  test("fails without sending when the customer's language cannot be read", async () => {
    const reservation = makeReservation({});

    const { exit, sentMessages } = await runCustomerNoticeScenario(
      { kind: "read-error", code: "customer-email-locale.read" },
      (service) =>
        service.sendRestorationEmail({
          reservation,
          cancelledAt,
          accessReissued: false,
          entryRetaken: false,
        })
    );

    expect(exit._tag).toBe("Failure");
    expect(sentMessages).toHaveLength(0);
  });
});
