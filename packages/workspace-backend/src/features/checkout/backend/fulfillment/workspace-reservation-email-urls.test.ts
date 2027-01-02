import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import {
  DotyposCloudIdSchema,
  type DotyposCustomer,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import {
  EmailConfigTag,
  EmailDeliveryIdSchema,
  type EmailMessage,
  EmailServiceTag,
} from "@deskohub/email";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { reservationInviteeIdSchema } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-invitee";
import { InviteeEmail } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-people";
import {
  reservationAccessTokenQueryParam,
  reservationAccessTokenSchema,
  reservationInvitationTokenQueryParam,
  reservationInvitationTokenSchema,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Exit, Layer } from "effect";
import { CustomerEmailLocaleService } from "../../../account/backend/customer-email-locale.service";
import type { ReservationAuthor } from "../../../account/backend/reservation-author-directory.service";
import { openReservationAccessToken } from "../../../reservation/backend/reservation-access-token";
import { openReservationInvitationToken } from "../../../reservation/backend/reservation-invitation-capability";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";
import type { WorkspaceReservationDetails } from "../../../reservation/backend/workspace-reservation.service";
import { ReservationInvitations } from "../../../reservation-invitees/backend/reservation-invitations.service";
import {
  type ReservationInvitee,
  ReservationInvitees,
} from "../../../reservation-invitees/backend/reservation-invitees.service";
import { WorkspaceCheckoutNetworkDetailsService } from "./network-details.service";
import { WorkspaceReservationEmailService } from "./workspace-reservation-email.service";

const reservationId = workspaceReservationIdSchema.make("synthetic-res-1878");
const customerId = DotyposCustomerIdSchema.make("synthetic-customer-1878");
const authorAccountId = customerAccountIdSchema.make("synthetic-author-1878");
const authorCustomerId = DotyposCustomerIdSchema.make("synthetic-author-cust");
const dotyposReservationId = DotyposReservationIdSchema.make(
  "synthetic-dotypos-res-1878"
);

const customer: DotyposCustomer = {
  id: customerId,
  _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
  firstName: "Ada",
  lastName: "Sample",
  companyName: null,
  email: testEmailAddress("scoped-urls-customer"),
  phone: null,
  points: null,
  flags: "0",
  display: true,
  deleted: false,
};

const reservation: WorkspaceReservationDetails = {
  id: reservationId,
  dotyposCustomerId: customerId,
  authorAccountId,
  dotyposReservationId,
  reservationDetails: { kind: "office", seats: 3, dayCount: 1 },
  locale: "cs-CZ",
  customer,
  booking: {
    id: dotyposReservationId,
    status: "CONFIRMED",
    startDate: "2026-11-17T08:00:00Z",
    endDate: "2026-11-17T16:00:00Z",
    seats: "3",
  },
  reservedFrom: Temporal.Instant.from("2026-11-17T08:00:00Z"),
  reservedUntil: Temporal.Instant.from("2026-11-17T16:00:00Z"),
  providerStatus: "CONFIRMED",
  seats: 3,
  placement: {},
};

const author: ReservationAuthor = {
  kind: "active",
  accountId: authorAccountId,
  dotyposCustomerId: authorCustomerId,
  email: testEmailAddress("scoped-urls-author"),
  locale: "cs-CZ",
};

const invitee: ReservationInvitee & { readonly email: InviteeEmail } = {
  id: reservationInviteeIdSchema.make("synthetic-invitee-1878"),
  reservationId,
  position: 0,
  email: InviteeEmail.make(testEmailAddress("scoped-urls-invitee")),
  lastInvitationSentAt: null,
  invitationSendCount: 0,
};

const previewWithBypass = {
  VERCEL_ENV: "preview",
  VERCEL_URL: "preview-alpha.deskohub.test",
  VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass-alpha",
  RESERVATION_ACCESS_TOKEN_SECRET: "synthetic-access-token-secret-alpha-0001",
} as const;

const previewWithoutBypass = {
  VERCEL_ENV: "preview",
  VERCEL_URL: "preview-beta.deskohub.test",
  RESERVATION_ACCESS_TOKEN_SECRET: "synthetic-access-token-secret-beta-00002",
} as const;

const productionWithBypass = {
  VERCEL_ENV: "production",
  VERCEL_PROJECT_PRODUCTION_URL: "workspace.deskohub.test",
  VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass-ignored-in-production",
  RESERVATION_ACCESS_TOKEN_SECRET: "synthetic-access-token-secret-prod-00003",
} as const;

const developmentWithBypass = {
  VERCEL_ENV: "development",
  VERCEL_URL: "localhost:3000",
  VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass-development",
  RESERVATION_ACCESS_TOKEN_SECRET: "synthetic-access-token-secret-dev-000004",
} as const;

const developmentWithoutBypass = {
  VERCEL_ENV: "development",
  VERCEL_URL: "localhost:3000",
  RESERVATION_ACCESS_TOKEN_SECRET: "synthetic-access-token-secret-dev-000005",
} as const;

const manualPreviewCustomOrigin = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  WORKSPACE_PUBLIC_ORIGIN: "https://manual-preview.deskohub.test",
  VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass-manual",
  RESERVATION_ACCESS_TOKEN_SECRET: "synthetic-access-token-secret-manual-006",
} as const;

const configLayer = (environment: Readonly<Record<string, string>>) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown(environment));

const extractUrls = (message: EmailMessage) => {
  const body = `${message.text ?? ""}\n${message.html ?? ""}`;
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
  ]
    .map((raw) => URL.parse(raw))
    .filter((url): url is URL => url !== null);
};

const requireUrlByPath = (message: EmailMessage, pathname: string) => {
  const matches = extractUrls(message).filter(
    (url) => url.pathname === pathname
  );
  assert.equal(matches.length, 1);
  const [match] = matches;
  assert(match);
  return match;
};

const makeEmailServiceLayer = (sentMessages: EmailMessage[]) =>
  WorkspaceReservationEmailService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(EmailConfigTag, {
          defaultFrom: {
            email: testEmailAddress("scoped-urls-sender"),
            name: "Deskohub Workspace",
          },
        }),
        Layer.mock(EmailServiceTag, {
          send: (message) =>
            Effect.sync(() => {
              sentMessages.push(message);
              return {
                id: EmailDeliveryIdSchema.make(`msg-${sentMessages.length}`),
                status: "sent" as const,
                provider: "fixture",
                timestamp: new Date(reservation.reservedFrom.epochMilliseconds),
              };
            }),
        }),
        WorkspaceCheckoutNetworkDetailsService.Default,
        Layer.mock(CustomerEmailLocaleService, {
          byDotyposCustomer: () =>
            Effect.succeed({ kind: "account" as const, locale: "en-US" }),
        }),
        Layer.mock(ReservationInvitations, {
          bookerPeople: () => Effect.succeedNone,
        })
      )
    )
  );

const makeInvitationsLayer = () =>
  ReservationInvitations.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(EmailConfigTag, {
          defaultFrom: {
            email: testEmailAddress("scoped-urls-sender"),
            name: "Deskohub Workspace",
          },
        }),
        Layer.mock(ReservationInvitees, {
          findBookedPeople: () => Effect.succeedNone,
        }),
        Layer.mock(WorkspaceReservationRepository, {
          findById: () => Effect.succeed(null),
        })
      )
    )
  );

const sendPaidInScope = (environment: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const sentMessages: EmailMessage[] = [];
    yield* Effect.flatMap(WorkspaceReservationEmailService, (service) =>
      service.sendPaidReservationEmails({
        reservation,
        customerEmailLocale: "en-US",
        author,
      })
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeEmailServiceLayer(sentMessages),
          configLayer(environment)
        )
      )
    );
    const customerMessage = sentMessages.find((message) =>
      message.tags?.includes("workspace-paid-reservation-access")
    );
    const authorMessage = sentMessages.find((message) =>
      message.tags?.includes("workspace-reservation-author-confirmation")
    );
    assert(customerMessage);
    assert(authorMessage);
    return {
      accessUrl: requireUrlByPath(
        customerMessage,
        `/en-US/reservation/access/${reservationId}`
      ),
      invoiceUrl: requireUrlByPath(
        customerMessage,
        `/cs-CZ/reservation/invoice/${reservationId}`
      ),
      authorStatusUrl: requireUrlByPath(
        authorMessage,
        `/cs-CZ/reservation/status/${reservationId}`
      ),
    };
  });

const sendRestorationInScope = (
  environment: Readonly<Record<string, string>>
) =>
  Effect.gen(function* () {
    const sentMessages: EmailMessage[] = [];
    yield* Effect.flatMap(WorkspaceReservationEmailService, (service) =>
      service.sendRestorationEmail({
        reservation,
        cancelledAt: Temporal.Instant.from("2026-11-16T10:00:00Z"),
        accessReissued: true,
        entryRetaken: false,
      })
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeEmailServiceLayer(sentMessages),
          configLayer(environment)
        )
      )
    );
    const [restorationMessage] = sentMessages;
    assert(restorationMessage);
    return requireUrlByPath(
      restorationMessage,
      `/en-US/reservation/access/${reservationId}`
    );
  });

const renderInvitationInScope = (
  environment: Readonly<Record<string, string>>,
  kind: "invitation" | "restoration"
) =>
  Effect.flatMap(ReservationInvitations, (invitations) =>
    invitations.renderNotice({
      reservation,
      invitee,
      kind,
      noticeId: `notice-${kind}`,
      ...(kind === "restoration" && { restoredAccess: "issued" as const }),
    })
  ).pipe(
    Effect.provide(
      Layer.mergeAll(makeInvitationsLayer(), configLayer(environment))
    ),
    Effect.map((message) => ({
      message,
      invitationUrl: requireUrlByPath(
        message,
        `/cs-CZ/reservation/access/${reservationId}`
      ),
    }))
  );

const expectEmailTarget = (url: URL, origin: string, bypass?: string) => {
  expect(url.origin).toBe(origin);
  // A failure should identify the setting without printing the link.
  expect(
    url.searchParams.get("x-vercel-protection-bypass") === (bypass ?? null)
  ).toBe(true);
  expect(url.searchParams.get("x-vercel-set-bypass-cookie")).toBe(
    bypass ? "true" : null
  );
};

const expectAlpha = (url: URL) =>
  expectEmailTarget(
    url,
    "https://preview-alpha.deskohub.test",
    previewWithBypass.VERCEL_AUTOMATION_BYPASS_SECRET
  );
const expectBeta = (url: URL) =>
  expectEmailTarget(url, "https://preview-beta.deskohub.test");

describe("reservation email URLs follow the active ConfigProvider", () => {
  test("isolates access, invoice, and author status URLs across two scoped ConfigProviders in one process", async () => {
    const [alpha, beta] = await Effect.runPromise(
      Effect.all(
        [
          sendPaidInScope(previewWithBypass),
          sendPaidInScope(previewWithoutBypass),
        ],
        { concurrency: "unbounded" }
      )
    );

    for (const url of Object.values(alpha)) expectAlpha(url);
    for (const url of Object.values(beta)) expectBeta(url);

    expect(
      alpha.authorStatusUrl.searchParams.has(reservationAccessTokenQueryParam)
    ).toBe(false);
    expect(
      beta.authorStatusUrl.searchParams.has(reservationAccessTokenQueryParam)
    ).toBe(false);

    const alphaTokenRaw = alpha.accessUrl.searchParams.get(
      reservationAccessTokenQueryParam
    );
    const betaTokenRaw = beta.accessUrl.searchParams.get(
      reservationAccessTokenQueryParam
    );
    assert(alphaTokenRaw);
    assert(betaTokenRaw);

    const alphaToken = reservationAccessTokenSchema.make(alphaTokenRaw);
    const betaToken = reservationAccessTokenSchema.make(betaTokenRaw);

    const alphaOpenedInAlpha = await Effect.runPromiseExit(
      openReservationAccessToken({
        token: alphaToken,
        orderId: reservationId,
        locale: "en-US",
      }).pipe(Effect.provide(configLayer(previewWithBypass)))
    );
    const alphaOpenedInBeta = await Effect.runPromiseExit(
      openReservationAccessToken({
        token: alphaToken,
        orderId: reservationId,
        locale: "en-US",
      }).pipe(Effect.provide(configLayer(previewWithoutBypass)))
    );
    const betaOpenedInBeta = await Effect.runPromiseExit(
      openReservationAccessToken({
        token: betaToken,
        orderId: reservationId,
        locale: "en-US",
      }).pipe(Effect.provide(configLayer(previewWithoutBypass)))
    );

    expect(Exit.isSuccess(alphaOpenedInAlpha)).toBe(true);
    expect(Exit.isFailure(alphaOpenedInBeta)).toBe(true);
    expect(Exit.isSuccess(betaOpenedInBeta)).toBe(true);
  });

  test("isolates restoration access URLs across scoped ConfigProviders", async () => {
    const [alphaUrl, betaUrl] = await Effect.runPromise(
      Effect.all(
        [
          sendRestorationInScope(previewWithBypass),
          sendRestorationInScope(previewWithoutBypass),
        ],
        { concurrency: "unbounded" }
      )
    );

    expectAlpha(alphaUrl);
    expectBeta(betaUrl);
  });

  test("isolates invitation and invitee-restoration URLs across scoped ConfigProviders", async () => {
    for (const kind of ["invitation", "restoration"] as const) {
      const [alpha, beta] = await Effect.runPromise(
        Effect.all(
          [
            renderInvitationInScope(previewWithBypass, kind),
            renderInvitationInScope(previewWithoutBypass, kind),
          ],
          { concurrency: "unbounded" }
        )
      );

      expectAlpha(alpha.invitationUrl);
      expectBeta(beta.invitationUrl);

      const alphaTokenRaw = alpha.invitationUrl.searchParams.get(
        reservationInvitationTokenQueryParam
      );
      const betaTokenRaw = beta.invitationUrl.searchParams.get(
        reservationInvitationTokenQueryParam
      );
      assert(alphaTokenRaw);
      assert(betaTokenRaw);

      const open = (value: string, environment: Record<string, string>) =>
        Effect.runPromiseExit(
          openReservationInvitationToken({
            token: reservationInvitationTokenSchema.make(value),
            orderId: reservationId,
            locale: "cs-CZ",
          }).pipe(Effect.provide(configLayer(environment)))
        );
      for (const [value, own, other] of [
        [alphaTokenRaw, previewWithBypass, previewWithoutBypass],
        [betaTokenRaw, previewWithoutBypass, previewWithBypass],
      ] as const) {
        expect(Exit.isSuccess(await open(value, own))).toBe(true);
        expect(Exit.isFailure(await open(value, other))).toBe(true);
      }
    }
  });

  test("preserves production, development, and manual custom-origin preview URL contracts", async () => {
    const production = await Effect.runPromise(
      sendPaidInScope(productionWithBypass)
    );
    const invitation = await Effect.runPromise(
      renderInvitationInScope(productionWithBypass, "invitation")
    );
    for (const url of [
      ...Object.values(production),
      invitation.invitationUrl,
    ]) {
      expectEmailTarget(url, "https://workspace.deskohub.test");
    }

    const [devWith, devWithout, manual, ordinary] = await Effect.runPromise(
      Effect.all(
        [
          sendPaidInScope(developmentWithBypass),
          sendPaidInScope(developmentWithoutBypass),
          sendPaidInScope(manualPreviewCustomOrigin),
          sendPaidInScope(previewWithoutBypass),
        ],
        { concurrency: "unbounded" }
      )
    );
    for (const url of Object.values(devWith)) {
      expectEmailTarget(
        url,
        "http://localhost:3000",
        developmentWithBypass.VERCEL_AUTOMATION_BYPASS_SECRET
      );
    }
    for (const url of Object.values(devWithout)) {
      expectEmailTarget(url, "http://localhost:3000");
    }
    for (const url of Object.values(manual)) {
      expectEmailTarget(
        url,
        "https://manual-preview.deskohub.test",
        manualPreviewCustomOrigin.VERCEL_AUTOMATION_BYPASS_SECRET
      );
    }
    for (const url of Object.values(ordinary)) expectBeta(url);
  });

  const teamTable: WorkspaceReservationDetails = {
    ...reservation,
    reservationDetails: { kind: "table", seats: 3, durationMinutes: 30 },
    reservedUntil: reservation.reservedFrom.add({ minutes: 30 }),
    placement: { table: { mode: "assigned", name: "Blue Table" } },
  };

  test.each([
    ["office", "invitation"],
    ["table", "invitation"],
    ["table", "restoration"],
    ["table", "cancellation"],
  ] as const)(
    "uses the active deployment for %s %s emails on a shared invitation service",
    async (product, kind) => {
      const [alpha, beta] = await Effect.runPromise(
        Effect.gen(function* () {
          const invitations = yield* ReservationInvitations;
          const notice = (noticeId: string) =>
            invitations.renderNotice({
              reservation: product === "table" ? teamTable : reservation,
              invitee,
              kind,
              noticeId,
              ...(kind === "restoration" && {
                restoredAccess: "link" as const,
              }),
            });
          return yield* Effect.all(
            [
              notice("shared-instance-alpha").pipe(
                Effect.provide(configLayer(previewWithBypass))
              ),
              notice("shared-instance-beta").pipe(
                Effect.provide(configLayer(productionWithBypass))
              ),
            ],
            { concurrency: "unbounded" }
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              makeInvitationsLayer(),
              configLayer(previewWithBypass)
            )
          )
        )
      );

      expect(alpha.metadata?.deploymentEnvironment).toBe("preview");
      expect(beta.metadata?.deploymentEnvironment).toBe("production");
      if (kind === "cancellation") {
        for (const message of [alpha, beta]) {
          expect(
            extractUrls(message).some((url) =>
              url.searchParams.has(reservationInvitationTokenQueryParam)
            )
          ).toBe(false);
        }
        return;
      }
      const alphaUrl = requireUrlByPath(
        alpha,
        `/cs-CZ/reservation/access/${reservationId}`
      );
      const betaUrl = requireUrlByPath(
        beta,
        `/cs-CZ/reservation/access/${reservationId}`
      );
      expectAlpha(alphaUrl);

      expectEmailTarget(betaUrl, "https://workspace.deskohub.test");
    }
  );
});
