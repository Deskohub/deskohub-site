import { expect } from "bun:test";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  CustomerPaymentPageClosed,
  CustomerPaymentRetryRefused,
  CustomerReservationNotFound,
  CustomerSessionRequired,
} from "@deskohub/workspace-customer-api";
import {
  type AgentToolMoney,
  toAgentToolMoney,
} from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import {
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { checkoutStatusSnapshotSchema } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { payStateSubmissionSchema } from "@deskohub/workspace-domain/features/checkout/pay-state-submission";
import { payStateTokenQueryParam } from "@deskohub/workspace-domain/features/checkout/pay-state-token-query";
import { preparePayStateResponseSchema } from "@deskohub/workspace-domain/features/checkout/prepare-pay-state-result";
import { buildCoworkReservationQuote } from "@deskohub/workspace-domain/features/checkout/reservation-quote-cowork";
import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { getLegalDocumentVersion } from "@deskohub/workspace-domain/features/legal/legal-document-version";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { getSelectionPath } from "@deskohub/workspace-domain/features/reservation/selection-path";
import {
  type Money,
  moneyWithValue,
} from "@deskohub/workspace-domain/shared/money/money";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  type makeWorkspaceRpcClient,
  OpenPayStateRequest,
} from "@deskohub/workspace-rpc";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Schema } from "effect";
import {
  type PreviewInvoiceMode,
  previewBillingSelection,
  syntheticInvoiceAddress,
} from "./preview-booking-invoice.test-utils";
import type { appAccount } from "./preview-frontend-application.test-utils";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { previewCaller } from "./preview-frontend-startup.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";
import type { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

type WorkspaceRpcClient = Effect.Success<
  ReturnType<typeof makeWorkspaceRpcClient>
>;

interface SimulatedCloudTask {
  readonly topic: string;
  readonly queue: string;
  readonly target: string;
  readonly httpRequest: {
    readonly url: string;
    readonly httpMethod: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly oidcToken: {
      readonly serviceAccountEmail: string;
      readonly audience: string;
    };
  };
}

interface SimulatedTaskEnvelope {
  readonly name: string;
  readonly scheduleTime?: string;
  readonly httpRequest: SimulatedCloudTask["httpRequest"];
}

export interface PreviewTaskQueue {
  readonly duplicates: readonly string[];
  readonly submitted: readonly SimulatedTaskEnvelope[];
  readonly take: (topic: string) => SimulatedCloudTask;
  readonly tokens: readonly string[];
}

interface PreviewOpenSpaceBookingInput {
  readonly routes: Pick<
    PreviewRoutes,
    "paymentReturn" | "mockCheckout" | "mockWebhook"
  >;
  readonly platform: "web" | "native" | "pwa";
  readonly ownApp: AppClient;
  readonly bystanderApp: AppClient;
  readonly firstDecision: "approved" | "declined";
  readonly invoice?: PreviewInvoiceMode;
  readonly signedOutApps: readonly AppClient[];
  readonly withBystanderClient: CheckoutClient;
  readonly withSiblingClient: CheckoutClient;
  readonly session: PreviewFrontendSession;
  readonly expected: PreviewProofTarget;
  readonly deploymentOrigin: string;
  readonly locale: SupportedLocale;
  readonly runId: string;
  readonly date: typeof plainDateStringSchema.Type;
  readonly contact: {
    readonly name: string;
    readonly email: string;
    readonly phone: string;
  };
  readonly withCustomerClient: <A, E>(
    use: (client: WorkspaceRpcClient) => Effect.Effect<A, E>
  ) => Effect.Effect<A, E | PreviewBackendUnavailable>;
  readonly advertisedPriceToken: string;
  readonly tasks: PreviewTaskQueue;
}

/**
 * Non-secret summary of a paid open-space cowork booking on a preview PR,
 * carrying the cleanup and paid tasks so a caller can continue into worker
 * consumption tests without exposing tokens, links, or customer details.
 */
export interface PreviewOpenSpaceBookingResult {
  readonly orderId: WorkspaceReservationId;
  readonly expectedPrice: Money;
  readonly holdExpiresAt: Temporal.Instant;
  readonly holdCleanupTask: SimulatedCloudTask;
  readonly holdCleanupScheduleTime: Temporal.Instant;
  readonly paidFulfillmentTask: SimulatedCloudTask;
  readonly paidTaskName: string;
  readonly paymentId: string;
  readonly declinedPaymentId?: string;
  readonly runId: string;
}

const holdCleanupBodySchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  orderId: Schema.String,
  reservationHoldExpiresAtIso: Schema.String,
  cleanupDeadlineIso: Schema.optionalKey(Schema.String),
});

const paidFulfillmentBodySchema = Schema.Struct({
  orderId: Schema.String,
});

const decodeTaskJson = <A>(
  schema: Schema.Decoder<A>,
  task: SimulatedCloudTask
): A =>
  Schema.decodeUnknownSync(schema)(
    JSON.parse(Buffer.from(task.httpRequest.body, "base64").toString("utf8"))
  );

const parseMockPaymentRedirect = (
  redirectUrl: string,
  expectedOrigin: string
): { readonly paymentId: string; readonly token: string } => {
  const parsed = new URL(redirectUrl);
  expect(parsed.origin).toBe(expectedOrigin);
  expect(parsed.pathname).toBe("/api/checkout/mock-payment");
  const paymentId = parsed.searchParams.get("paymentId");
  const token = parsed.searchParams.get("token");
  if (!paymentId || !token) {
    throw new Error("Expected mock payment redirect capability parameters.");
  }
  return { paymentId, token };
};

const legalDocumentsFor = (locale: SupportedLocale) => ({
  termsAndConditions: {
    path: getLegalDocumentPath(locale, "terms-and-conditions"),
    hash: getLegalDocumentVersion(locale, "terms-and-conditions"),
  },
  operatingRules: {
    path: getLegalDocumentPath(locale, "operating-rules"),
    hash: getLegalDocumentVersion(locale, "operating-rules"),
  },
});

const assertPreviewTaskEnvelope = (
  task: SimulatedCloudTask,
  expected: PreviewProofTarget,
  topic: "workspace-reservation-hold-cleanup" | "workspace-paid-fulfillment",
  routePath: string
) => {
  const identity = previewProofIdentity(expected);
  if (!identity) {
    throw new Error("Expected valid preview proof target.");
  }
  expect(task.topic).toBe(topic);
  expect(task.queue).toBe(identity.desired.resources.queues[topic]);
  expect(task.target).toBe(`${identity.workerOrigin}${routePath}`);
  expect(task.httpRequest.httpMethod).toBe("POST");
  expect(task.httpRequest.oidcToken).toEqual({
    serviceAccountEmail:
      identity.desired.resources.service_accounts["tasks-invoker"],
    audience: identity.desired.resources.service_origins["tasks-worker"],
  });
  expect(task.httpRequest.headers[previewGenerationHeader]).toBe(
    identity.generation
  );
};

/**
 * Picks an ordinary future Prague workspace date beyond the 14-working-day
 * withdrawal window so personal open-space checkout needs no early-performance
 * consent.
 */
export const previewBookingFutureDate = () =>
  plainDateStringSchema.make(
    getCurrentWorkspaceDate().add({ days: 30 }).toString()
  );

export const submitPreviewWebOffer = (
  input: Pick<
    PreviewOpenSpaceBookingInput,
    | "locale"
    | "withCustomerClient"
    | "invoice"
    | "contact"
    | "advertisedPriceToken"
  >,
  openSpaceSelection: {
    kind: "cowork";
    entryTier: "open-space";
    coffee: boolean;
    date: PreviewOpenSpaceBookingInput["date"];
  }
) =>
  Effect.gen(function* () {
    const billing = previewBillingSelection(input.invoice ?? "none");
    const submission = yield* Schema.decodeEffect(payStateSubmissionSchema, {
      onExcessProperty: "error",
    })({
      locale: input.locale,
      checkoutSessionId: checkoutSessionIdSchema.make(crypto.randomUUID()),
      checkoutAttemptId: checkoutAttemptIdSchema.make(crypto.randomUUID()),
      advertisedPriceToken: input.advertisedPriceToken,
      customer: "account",
      reservation: {
        ...openSpaceSelection,
        name: input.contact.name,
        email: input.contact.email,
        phone: input.contact.phone,
        billing,
      },
    });
    const encodedSubmission = yield* Schema.encodeEffect(
      Schema.fromJsonString(payStateSubmissionSchema)
    )(submission).pipe(
      Effect.flatMap(
        Schema.decodeEffect(Schema.fromJsonString(Schema.JsonObject))
      )
    );

    return yield* input.withCustomerClient((client) =>
      client.preparePayState({
        submission: encodedSubmission,
      })
    );
  });

const prepareWebCheckout = (
  input: PreviewOpenSpaceBookingInput,
  openSpaceSelection: Parameters<typeof submitPreviewWebOffer>[1]
) =>
  Effect.gen(function* () {
    const prepareResponse = yield* submitPreviewWebOffer(
      input,
      openSpaceSelection
    );
    expect(prepareResponse.invalidated).toContain(
      workspaceCacheTag(workspaceCacheTags.reservations)
    );
    expect(prepareResponse.invalidated).toContain(
      workspaceCacheTag(workspaceCacheTags.reservationRecords)
    );

    const prepared = yield* Schema.decodeUnknownEffect(
      preparePayStateResponseSchema
    )(prepareResponse.result);
    if (prepared.status !== "ready" || !("payStateToken" in prepared)) {
      throw new Error(
        `Expected ready pay state, received status ${prepared.status}.`
      );
    }

    return {
      orderId: prepared.orderId,
      submit: Effect.gen(function* () {
        const submitResponse = yield* input.withCustomerClient((client) =>
          client.submitReservation({
            payStateToken: prepared.payStateToken,
            legalConsent: true,
            method: "card",
            provider: "mock",
            documents: legalDocumentsFor(input.locale),
          })
        );
        expect(submitResponse.result.checkout.status).toBe("redirect");
        if (submitResponse.result.checkout.status !== "redirect") {
          throw new Error("Expected redirect checkout result.");
        }
        return submitResponse.result.checkout.redirectUrl;
      }),
    };
  });

const prepareAppCheckout = (
  input: PreviewOpenSpaceBookingInput,
  platform: "native" | "pwa"
) =>
  Effect.gen(function* () {
    const { ownApp, locale, date, advertisedPriceToken, contact } = input;
    const billing = previewBillingSelection(input.invoice ?? "none");
    const checkout = yield* ownApp.createCheckout(platform, {
      locale,
      advertisedPriceToken,
      checkoutSessionId: crypto.randomUUID(),
      checkoutAttemptId: crypto.randomUUID(),
      selection: { family: "cowork", tier: "open-space", date, coffee: false },
      bookingFor: "self",
      contact: {
        name: contact.name,
        email: contact.email,
        phone: contact.phone,
      },
      billing,
    });
    if (checkout.status !== "ready")
      throw new Error("The app checkout did not open.");
    expect(checkout.earlyPerformanceConsent.required).toBe(false);
    const orderId = workspaceReservationIdSchema.make(checkout.orderId);
    const returnTarget = platform === "native" ? "native-app" : "web-app";
    const acceptedLegalDocuments = (
      ["terms-and-conditions", "operating-rules"] as const
    ).map((key) => ({ key, hash: getLegalDocumentVersion(locale, key) }));
    return {
      orderId,
      submit: Effect.gen(function* () {
        const payment = {
          locale,
          payStateToken: checkout.payStateToken,
          acceptedLegalDocuments,
          returnTarget,
        } as const;
        const denied = yield* ownApp
          .submitCheckout(platform, { ...payment, legalConsent: false })
          .pipe(Effect.flip);
        expect(denied).toMatchObject({
          _tag: "CustomerConsentRequired",
          consent: "legal",
        });
        const result = yield* ownApp.submitCheckout(platform, {
          ...payment,
          legalConsent: true,
        });
        if (result.status !== "payment_required")
          throw new Error("The app did not receive a hosted checkout.");
        expect(result.orderId).toBe(orderId);
        expect(result.statusUrl).toBe(reservationDestination(input, orderId));
        return result.paymentUrl;
      }),
    };
  });

const reservationDestination = (
  input: PreviewOpenSpaceBookingInput,
  orderId: WorkspaceReservationId
) => {
  const path = `reservations/${orderId}?after=payment`;
  if (input.platform === "native") return `deskohub://${path}`;
  if (input.platform === "pwa") return `${input.deploymentOrigin}/app/${path}`;
  return `${input.deploymentOrigin}/${input.locale}/reservation/status/${orderId}`;
};

export const settlePreviewPayment = (input: {
  readonly booking: Pick<
    PreviewOpenSpaceBookingInput,
    "deploymentOrigin" | "locale" | "routes"
  >;
  readonly expectedDestination: string;
  readonly passReturnTarget?: "web-app" | "native-app";
  readonly orderId: string;
  readonly redirectUrl: string;
  readonly decision: "approved" | "declined";
  readonly eventId: string;
}) =>
  Effect.gen(function* () {
    const capability = parseMockPaymentRedirect(
      input.redirectUrl,
      input.booking.deploymentOrigin
    );
    const { routes, deploymentOrigin } = input.booking;
    const hosted = yield* Effect.promise(() =>
      routes.mockCheckout(new Request(input.redirectUrl))
    );
    expect(hosted.status).toBe(200);
    expect(hosted.headers.get("cache-control")).toContain("no-store");
    const invalid = new URL(input.redirectUrl);
    invalid.searchParams.set("token", "0".repeat(64));
    const rejected = yield* Effect.promise(() =>
      routes.mockCheckout(new Request(invalid))
    );
    expect(rejected.status).toBe(404);

    const decided = yield* Effect.promise(() =>
      routes.mockCheckout(
        new Request(new URL("/api/checkout/mock-payment", deploymentOrigin), {
          method: "POST",
          body: new URLSearchParams({
            ...capability,
            decision: input.decision,
          }),
        })
      )
    );
    expect(decided.status).toBe(303);
    expect(decided.headers.get("cache-control")).toContain("no-store");
    const returnUrl = decided.headers.get("location");
    if (!returnUrl) throw new Error("Missing hosted payment return.");
    const expectedReturn = new URL(
      `/${input.booking.locale}/checkout/pay/return/${input.orderId}`,
      deploymentOrigin
    );
    if (input.passReturnTarget)
      expectedReturn.searchParams.set(
        "passReturnTarget",
        input.passReturnTarget
      );
    expect(returnUrl).toBe(expectedReturn.href);

    const returned = yield* Effect.promise(() =>
      input.booking.routes.paymentReturn(
        returnUrl,
        input.booking.locale,
        input.orderId
      )
    );
    expect(returned.status).toBe(307);
    expect(returned.headers.get("cache-control")).toContain("no-store");
    expect(returned.headers.get("location")).toBe(input.expectedDestination);

    const url = new URL("/api/preview-payments/mock-payment", deploymentOrigin);
    const body = JSON.stringify({ ...capability, eventId: input.eventId });
    const notify = (status: "accepted" | "duplicate") =>
      Effect.promise(async () => {
        const response = await routes.mockWebhook(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          })
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          message: "Webhook received",
          status,
        });
      });
    yield* notify("accepted");
    return { paymentId: capability.paymentId, replay: notify("duplicate") };
  });

const settleMockPayment = (input: {
  readonly booking: PreviewOpenSpaceBookingInput;
  readonly orderId: WorkspaceReservationId;
  readonly redirectUrl: string;
  readonly decision: "approved" | "declined";
  readonly eventId: string;
}) =>
  settlePreviewPayment({
    ...input,
    expectedDestination: reservationDestination(input.booking, input.orderId),
  });

const assertReopenPaymentPageOpened = (
  input: PreviewOpenSpaceBookingInput,
  orderId: WorkspaceReservationId,
  redirectUrl: string
) =>
  Effect.gen(function* () {
    if (input.platform === "web") {
      const reopened = yield* input.withCustomerClient((client) =>
        client.reopenPaymentPage({ orderId, mockPayments: true })
      );
      expect(reopened.result.state).toBe("opened");
      if (reopened.result.state === "opened") {
        expect(reopened.result.providerRedirectUrl === redirectUrl).toBe(true);
      }
      return;
    }
    const denied = yield* input.bystanderApp
      .reopenPaymentPage(orderId, input.platform)
      .pipe(
        Effect.match({
          onSuccess: () => "opened",
          onFailure: (error) => error._tag,
        })
      );
    expect(denied).toBe("CustomerReservationNotFound");
    const reopened = yield* input.ownApp.reopenPaymentPage(
      orderId,
      input.platform
    );
    expect(reopened.url === redirectUrl).toBe(true);
  });

const assertReopenPaymentPageClosed = (
  input: PreviewOpenSpaceBookingInput,
  orderId: WorkspaceReservationId,
  reason: "no_active_attempt" | "paid"
) =>
  Effect.gen(function* () {
    if (input.platform === "web") {
      const closed = yield* input.withCustomerClient((client) =>
        client.reopenPaymentPage({ orderId, mockPayments: true })
      );
      expect(closed.result.state).toBe("closed");
      if (closed.result.state === "closed") {
        expect(closed.result.reason).toBe(reason);
      }
      return;
    }
    const failure = yield* input.ownApp
      .reopenPaymentPage(orderId, input.platform)
      .pipe(Effect.flip);
    expect(failure).toEqual(new CustomerPaymentPageClosed({ reason }));
  });

const checkRetryUnavailable = (
  input: PreviewOpenSpaceBookingInput,
  orderId: WorkspaceReservationId,
  reason: "payment_in_progress" | "paid"
) =>
  Effect.gen(function* () {
    if (input.platform === "web") {
      const prepared = yield* input.withCustomerClient((client) =>
        client.preparePaymentRetry({
          orderId,
          mockPayments: true,
        })
      );
      expect(prepared.result.retry).toEqual({ state: "refused", reason });
    } else {
      const refused = yield* input.ownApp
        .retryPayment(orderId, input.locale, input.platform)
        .pipe(Effect.flip);
      expect(refused).toEqual(new CustomerPaymentRetryRefused({ reason }));
    }
    expect(input.tasks.duplicates).toEqual([]);
  });

const checkDecline = (
  input: PreviewOpenSpaceBookingInput,
  orderId: WorkspaceReservationId
) =>
  Effect.gen(function* () {
    // A declined payment must emit no fulfillment task and close the first page.
    expect(input.tasks.submitted).toHaveLength(0);
    expect(input.tasks.duplicates).toEqual([]);
    expect(input.tasks.tokens).toEqual(["api"]);
    yield* assertReopenPaymentPageClosed(input, orderId, "no_active_attempt");

    const failedStatus = yield* readCheckout(orderId, input.withCustomerClient);
    expect(failedStatus.authorized).toBe(true);
    const failedSnapshot = yield* Schema.decodeUnknownEffect(
      checkoutStatusSnapshotSchema
    )(failedStatus.status);
    expect(failedSnapshot.status).toBe("payment_failed");
    if (
      failedSnapshot.status === "not_found" ||
      failedSnapshot.kind !== "cowork"
    ) {
      throw new Error("Expected failed cowork checkout status.");
    }
    expect(failedSnapshot.orderId).toBe(orderId);
    expect(failedSnapshot.paymentStatus).toBe("failed");
    expect(failedSnapshot.fulfillmentStatus).toBe("not_started");
    expect(failedSnapshot.summary).toBeUndefined();
    expect(failedSnapshot.paymentPageReopenable).toBeUndefined();

    for (const appPlatform of ["native", "pwa"] as const) {
      const appFailedStatus = yield* input.ownApp.getReservationStatus(
        orderId,
        appPlatform
      );
      expect(appFailedStatus).toMatchObject({
        orderId,
        kind: "cowork",
        status: "payment_failed",
        paymentStatus: "failed",
        fulfillmentStatus: "not_started",
      });
      expect(appFailedStatus.total).toBeUndefined();
      expect(appFailedStatus.paymentPageReopenable).toBeUndefined();
    }

    // Non-owners and signed-out callers cannot prepare a payment retry.
    if (input.platform === "web") {
      const signedOut: CheckoutClient = (use) =>
        input.session.withClient(
          { ...previewCaller, locale: input.locale },
          use
        );
      for (const unauthorized of [
        input.withBystanderClient,
        input.withSiblingClient,
        signedOut,
      ]) {
        const refused = yield* unauthorized((client) =>
          client.preparePaymentRetry({
            orderId,
            mockPayments: true,
          })
        );
        expect(refused.result.retry).toStrictEqual({ state: "refused" });
      }
    } else {
      expect(
        yield* input.bystanderApp
          .retryPayment(orderId, input.locale, input.platform)
          .pipe(Effect.flip)
      ).toEqual(new CustomerReservationNotFound());
      for (const otherApp of input.signedOutApps) {
        expect(
          yield* otherApp
            .retryPayment(orderId, input.locale, input.platform)
            .pipe(Effect.flip)
        ).toEqual(new CustomerSessionRequired());
      }
    }
    expect(input.tasks.submitted).toHaveLength(0);
    expect(input.tasks.duplicates).toEqual([]);
  });

const resubmitPayment = (
  input: PreviewOpenSpaceBookingInput,
  orderId: WorkspaceReservationId
) =>
  Effect.gen(function* () {
    // Recover the same order through the client's ordinary payment retry interface
    // and enforce legal consent before starting the replacement mock payment.
    if (input.platform === "web") {
      const retryPrepared = yield* input.withCustomerClient((client) =>
        client.preparePaymentRetry({
          orderId,
          mockPayments: true,
        })
      );
      expect(retryPrepared.result.retry.state).toBe("ready");
      if (retryPrepared.result.retry.state !== "ready") {
        throw new Error(
          `Expected ready payment retry, received ${retryPrepared.result.retry.state}.`
        );
      }
      const parsedPayUrl = new URL(
        retryPrepared.result.retry.payUrl,
        input.deploymentOrigin
      );
      expect(parsedPayUrl.pathname).toBe(`/${input.locale}/checkout/pay`);
      const rawRetryPayStateToken = parsedPayUrl.searchParams.get(
        payStateTokenQueryParam
      );
      if (!rawRetryPayStateToken) {
        throw new Error("Missing payState token in payment retry URL.");
      }
      const retryPayStateToken = yield* Schema.decodeUnknownEffect(
        OpenPayStateRequest.fields.payState
      )(rawRetryPayStateToken);
      const openedRetryPayState = yield* input.withCustomerClient((client) =>
        client.openPayState({
          payState: retryPayStateToken,
          reservationKind: "cowork",
        })
      );
      expect(openedRetryPayState).toMatchObject({
        orderId,
        binding: "order",
      });

      const consentDenied = yield* input.withCustomerClient((client) =>
        client.submitReservation({
          payStateToken: retryPayStateToken,
          legalConsent: false,
          method: "card",
          provider: "mock",
          documents: legalDocumentsFor(input.locale),
        })
      );
      expect(consentDenied.result.checkout).toEqual({
        status: "rejected",
        reason: "legal_consent_required",
      });
      expect(input.tasks.submitted).toHaveLength(0);

      const retrySubmitted = yield* input.withCustomerClient((client) =>
        client.submitReservation({
          payStateToken: retryPayStateToken,
          legalConsent: true,
          method: "card",
          provider: "mock",
          documents: legalDocumentsFor(input.locale),
        })
      );
      expect(retrySubmitted.result.checkout.status).toBe("redirect");
      if (retrySubmitted.result.checkout.status !== "redirect") {
        throw new Error("Expected redirect checkout result on payment retry.");
      }
      return retrySubmitted.result.checkout.redirectUrl;
    } else {
      const retryCheckout = yield* input.ownApp.retryPayment(
        orderId,
        input.locale,
        input.platform
      );
      if (retryCheckout.status !== "ready") {
        throw new Error(
          `Expected ready app payment retry, received ${retryCheckout.status}.`
        );
      }
      expect(retryCheckout.orderId).toBe(orderId);
      expect(retryCheckout.earlyPerformanceConsent.required).toBe(false);
      expect(retryCheckout.details).toEqual({
        bookingFor: "self",
        contact: {
          name: input.contact.name,
          email: input.contact.email,
        },
        billing:
          input.invoice === "requested"
            ? {
                purpose: "personal",
                invoice: "requested",
                city: syntheticInvoiceAddress.city,
              }
            : { purpose: "personal", invoice: "none" },
      });
      const returnTarget =
        input.platform === "native" ? "native-app" : "web-app";
      const acceptedLegalDocuments = (
        ["terms-and-conditions", "operating-rules"] as const
      ).map((key) => ({
        key,
        hash: getLegalDocumentVersion(input.locale, key),
      }));
      const retryPaymentInput = {
        locale: input.locale,
        payStateToken: retryCheckout.payStateToken,
        acceptedLegalDocuments,
        returnTarget,
      } as const;
      const consentDenied = yield* input.ownApp
        .submitCheckout(input.platform, {
          ...retryPaymentInput,
          legalConsent: false,
        })
        .pipe(Effect.flip);
      expect(consentDenied).toMatchObject({
        _tag: "CustomerConsentRequired",
        consent: "legal",
      });
      expect(input.tasks.submitted).toHaveLength(0);

      const retrySubmitted = yield* input.ownApp.submitCheckout(
        input.platform,
        {
          ...retryPaymentInput,
          legalConsent: true,
        }
      );
      if (retrySubmitted.status !== "payment_required") {
        throw new Error(
          "The app did not receive a hosted checkout for payment retry."
        );
      }
      expect(retrySubmitted.orderId).toBe(orderId);
      expect(retrySubmitted.statusUrl).toBe(
        reservationDestination(input, orderId)
      );
      return retrySubmitted.paymentUrl;
    }
  });

const retryDeclinedPayment = (
  input: PreviewOpenSpaceBookingInput,
  orderId: WorkspaceReservationId,
  firstRedirectUrl: string
) =>
  Effect.gen(function* () {
    const declined = yield* settleMockPayment({
      booking: input,
      orderId,
      redirectUrl: firstRedirectUrl,
      decision: "declined",
      eventId: `preview-booking-declined-${input.runId}`,
    });

    yield* checkDecline(input, orderId);
    const retryRedirectUrl = yield* resubmitPayment(input, orderId);
    // Reusing the live hold must not schedule duplicate hold-cleanup tasks,
    // and the newly issued checkout must point to a fresh mock payment page.
    expect(retryRedirectUrl === firstRedirectUrl).toBe(false);
    // A redelivery of the first decline must leave its replacement open.
    yield* declined.replay;
    expect(input.tasks.submitted).toHaveLength(0);
    expect(input.tasks.duplicates).toEqual([]);
    expect(input.tasks.tokens).toEqual(["api"]);

    yield* assertReopenPaymentPageOpened(input, orderId, retryRedirectUrl);
    expect(input.tasks.submitted).toHaveLength(0);

    return {
      redirectUrl: retryRedirectUrl,
      declinedPaymentId: declined.paymentId,
    };
  });

/** Share the same checkout, payment return and worker handoff across both journeys. */
export const runPreviewOpenSpaceBooking = (
  input: PreviewOpenSpaceBookingInput
): Effect.Effect<PreviewOpenSpaceBookingResult, unknown, never> =>
  Effect.gen(function* () {
    const { date } = input;
    const openSpaceSelection = {
      kind: "cowork" as const,
      entryTier: "open-space" as const,
      coffee: false,
      date,
    };
    const quote = yield* buildCoworkReservationQuote(openSpaceSelection);

    const prepared = yield* input.platform === "web"
      ? prepareWebCheckout(input, openSpaceSelection)
      : prepareAppCheckout(input, input.platform);
    const { orderId } = prepared;

    const rawHoldCleanup = input.tasks.submitted[0];
    if (!rawHoldCleanup?.scheduleTime) {
      throw new Error("Expected scheduled hold cleanup Cloud Task.");
    }
    const holdCleanupScheduleTime = Temporal.Instant.from(
      rawHoldCleanup.scheduleTime
    );
    const holdCleanupTask = input.tasks.take(
      "workspace-reservation-hold-cleanup"
    );
    assertPreviewTaskEnvelope(
      holdCleanupTask,
      input.expected,
      "workspace-reservation-hold-cleanup",
      "/api/queues/workspace/reservation-hold-cleanup"
    );
    const holdCleanupPayload = decodeTaskJson(
      holdCleanupBodySchema,
      holdCleanupTask
    );
    expect(holdCleanupPayload.orderId).toBe(orderId);
    const holdExpiresAt = Temporal.Instant.from(
      holdCleanupPayload.reservationHoldExpiresAtIso
    );
    const scheduledDelayMs = holdExpiresAt
      .until(holdCleanupScheduleTime)
      .total("milliseconds");
    expect(scheduledDelayMs).toBeGreaterThan(-1);
    expect(scheduledDelayMs).toBeLessThan(2_000);
    expect(input.tasks.submitted).toHaveLength(0);

    const firstRedirectUrl = yield* prepared.submit;
    expect(input.tasks.submitted).toHaveLength(0);

    yield* assertReopenPaymentPageOpened(input, orderId, firstRedirectUrl);
    expect(input.tasks.submitted).toHaveLength(0);

    yield* checkRetryUnavailable(input, orderId, "payment_in_progress");
    expect(input.tasks.submitted).toHaveLength(0);
    const retry =
      input.firstDecision === "declined"
        ? yield* retryDeclinedPayment(input, orderId, firstRedirectUrl)
        : undefined;
    const approved = yield* settleMockPayment({
      booking: input,
      orderId,
      redirectUrl: retry?.redirectUrl ?? firstRedirectUrl,
      decision: "approved",
      eventId: `preview-booking-${input.runId}`,
    });
    if (retry)
      expect(approved.paymentId === retry.declinedPaymentId).toBe(false);

    yield* assertReopenPaymentPageClosed(input, orderId, "paid");
    yield* checkRetryUnavailable(input, orderId, "paid");
    const paidTaskName = input.tasks.submitted[0]?.name;
    if (!paidTaskName) throw new Error("Missing paid fulfillment task name");
    expect(input.tasks.duplicates).toEqual([]);
    const paidFulfillmentTask = input.tasks.take("workspace-paid-fulfillment");
    assertPreviewTaskEnvelope(
      paidFulfillmentTask,
      input.expected,
      "workspace-paid-fulfillment",
      "/api/queues/workspace/paid-fulfillment"
    );
    expect(
      decodeTaskJson(paidFulfillmentBodySchema, paidFulfillmentTask)
    ).toEqual({
      orderId,
    });
    expect(input.tasks.submitted).toHaveLength(0);
    expect(input.tasks.tokens).toEqual(["api", "api"]);

    // The paid task has left the queue but the worker hasn't finished it.
    // A duplicate notification may only retry that same named task.
    yield* approved.replay;
    expect(input.tasks.duplicates).toEqual([paidTaskName]);
    expect(input.tasks.submitted).toHaveLength(0);

    return {
      orderId,
      expectedPrice: quote.payment.expectedPrice,
      holdExpiresAt,
      holdCleanupTask,
      holdCleanupScheduleTime,
      paidFulfillmentTask,
      paidTaskName,
      runId: input.runId,
      paymentId: approved.paymentId,
      ...(retry && { declinedPaymentId: retry.declinedPaymentId }),
    };
  });

type CheckoutClient = PreviewOpenSpaceBookingInput["withCustomerClient"];

const readCheckout = (
  orderId: WorkspaceReservationId,
  withClient: CheckoutClient
) =>
  withClient((client) =>
    client.refreshReservationStatus({
      orderId,
      provider: "mock",
      returnOutcome: "success",
      includeSupportContact: false,
    })
  ).pipe(Effect.map(({ result }) => result));

export const expectHiddenCheckout = (
  orderId: WorkspaceReservationId,
  withClient: CheckoutClient
) =>
  Effect.gen(function* () {
    const result = yield* readCheckout(orderId, withClient);
    expect(result.authorized).toBe(false);
    expect(result.status).toEqual({
      orderId,
      returnOutcome: "success",
      status: "not_found",
    });
    expect(result.analytics).toEqual([]);
  });

export const previewCheckoutStatus = (
  booking: PreviewOpenSpaceBookingResult,
  withClient: CheckoutClient,
  expected: "paid_waiting_fulfillment" | "fulfilled"
) =>
  Effect.gen(function* () {
    const result = yield* readCheckout(booking.orderId, withClient);
    expect(result.authorized).toBe(true);
    const snapshot = yield* Schema.decodeUnknownEffect(
      checkoutStatusSnapshotSchema
    )(result.status);
    expect(snapshot.status).toBe(expected);
    if (
      snapshot.status === "not_found" ||
      snapshot.kind !== "cowork" ||
      !snapshot.summary
    ) {
      throw new Error("Missing cowork checkout summary");
    }
    expect(snapshot.orderId).toBe(booking.orderId);
    expect(snapshot.paymentStatus).toBe("paid");
    expect(snapshot.fulfillmentStatus).toBe(
      expected === "fulfilled" ? "fulfilled" : "not_started"
    );
    expect(snapshot.summary.price).toEqual(booking.expectedPrice);
    return {
      start: snapshot.summary.reservedFrom,
      end: snapshot.summary.reservedUntil,
    };
  });

type AppClient = ReturnType<typeof appAccount>;

export const readAppOpenSpaceCatalog = (input: {
  readonly date: typeof plainDateStringSchema.Type;
  readonly locale: SupportedLocale;
  readonly mcpQuoted: AgentToolMoney;
  readonly ownApp: AppClient;
  readonly signedOut: readonly AppClient[];
}) =>
  Effect.gen(function* () {
    const expectedSelectionPath = getSelectionPath(input.locale, {
      kind: "cowork",
      entryTier: "open-space",
      coffee: false,
      date: input.date,
    });
    const prices: Money[] = [];
    const discounts: Money[] = [];
    let advertisedPriceToken: string | undefined;

    for (const platform of ["native", "pwa"] as const) {
      for (const otherApp of input.signedOut) {
        expect(
          yield* otherApp
            .listOfferings(platform, input.locale)
            .pipe(Effect.flip)
        ).toEqual(new CustomerSessionRequired());
        expect(
          yield* otherApp
            .getOpenSpaceAvailability(input.date, platform)
            .pipe(Effect.flip)
        ).toEqual(new CustomerSessionRequired());
        expect(
          yield* otherApp
            .getOpenSpaceQuote(input.date, input.locale, platform)
            .pipe(Effect.flip)
        ).toEqual(new CustomerSessionRequired());
      }

      const offerings = yield* input.ownApp.listOfferings(
        platform,
        input.locale
      );
      expect(offerings.openingHours.trim().length).toBeGreaterThan(0);
      const openSpaceOffering = offerings.offerings.find(
        (offering) =>
          offering.family === "cowork" && offering.tier === "open-space"
      );
      if (!openSpaceOffering) {
        throw new Error("Missing open-space cowork offering.");
      }
      expect(
        input.date >= openSpaceOffering.bookableDates.earliest &&
          input.date <= openSpaceOffering.bookableDates.latest
      ).toBe(true);

      const availability = yield* input.ownApp.getOpenSpaceAvailability(
        input.date,
        platform
      );
      expect(availability.date).toBe(input.date);
      expect(availability.from).toBe(input.date);
      expect(availability.to).toBe(input.date);
      expect(availability.unavailableDates).toEqual([]);
      expect(availability.unavailableCoworkTiers).not.toContain("open-space");
      expect(availability.notices).toEqual([]);

      const quote = yield* input.ownApp.getOpenSpaceQuote(
        input.date,
        input.locale,
        platform
      );
      expect(quote.family).toBe("cowork");
      expect(quote.websiteSelectionPath).toBe(expectedSelectionPath);
      expect(quote.advertisedPriceToken.length).toBeGreaterThan(0);

      // Submit a real API quote to checkout, keeping the value inside
      // the booking flow. The application must open its own advertised price.
      if (platform === "native")
        advertisedPriceToken = quote.advertisedPriceToken;
      prices.push(
        openSpaceOffering.price,
        openSpaceOffering.advertisedPrice.price,
        quote.total,
        quote.regularPrice,
        quote.summary.total
      );
      discounts.push(
        openSpaceOffering.advertisedPrice.discount,
        quote.discount
      );
    }

    if (!advertisedPriceToken) throw new Error("Missing customer quote");
    return {
      advertisedPriceToken,
      checkPrice: (expected: Money) => {
        for (const price of prices) {
          expect(toAgentToolMoney(price)).toEqual(input.mcpQuoted);
          expect(price).toEqual(expected);
        }
        const zero = moneyWithValue(0, expected);
        for (const discount of discounts) expect(discount).toEqual(zero);
      },
    };
  });

export const expectAppReservations = (
  orderId: WorkspaceReservationId,
  clients: {
    readonly empty: readonly AppClient[];
    readonly signedOut: readonly AppClient[];
    readonly owner?: {
      readonly app: AppClient;
      readonly locale: SupportedLocale;
      readonly price: Money;
      readonly interval: {
        readonly start: Temporal.Instant;
        readonly end: Temporal.Instant;
      };
    };
  }
) =>
  Effect.gen(function* () {
    const { owner } = clients;
    for (const platform of ["native", "pwa"] as const) {
      for (const app of clients.signedOut) {
        expect(yield* app.listReservations(platform).pipe(Effect.flip)).toEqual(
          new CustomerSessionRequired()
        );
        expect(
          yield* app.getReservationStatus(orderId, platform).pipe(Effect.flip)
        ).toEqual(new CustomerSessionRequired());
      }
      for (const app of clients.empty) {
        expect(yield* app.listReservations(platform)).toEqual({
          current: [],
          past: [],
          unavailable: [],
        });
        expect(
          yield* app.getReservationStatus(orderId, platform).pipe(Effect.flip)
        ).toEqual(new CustomerReservationNotFound());
      }
      if (!owner) continue;
      const history = yield* owner.app.listReservations(platform, owner.locale);
      expect(history.past).toEqual([]);
      expect(history.unavailable).toEqual([]);
      expect(history.current).toHaveLength(1);
      const [listed] = history.current;
      if (!listed) throw new Error("Missing confirmed cowork reservation");
      expect(listed).toMatchObject({
        orderId,
        status: "confirmed",
        settlement: "paid",
        product: { kind: "cowork", tier: "open-space", stay: "day" },
        seats: 1,
      });
      expect(listed.todayAccess).toBeUndefined();
      const status = yield* owner.app.getReservationStatus(orderId, platform);
      expect(status).toMatchObject({
        orderId,
        kind: "cowork",
        status: "fulfilled",
        paymentStatus: "paid",
        fulfillmentStatus: "fulfilled",
        total: owner.price,
      });
      for (const item of [listed, status]) {
        if (!item.startsAt || !item.endsAt)
          throw new Error("Missing reservation interval");
        expect(
          owner.interval.start.equals(Temporal.Instant.from(item.startsAt))
        ).toBe(true);
        expect(
          owner.interval.end.equals(Temporal.Instant.from(item.endsAt))
        ).toBe(true);
      }
    }
  });
