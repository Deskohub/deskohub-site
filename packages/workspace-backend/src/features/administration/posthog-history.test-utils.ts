import { expect, spyOn } from "bun:test";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import type { Settings } from "../../shared/preview-runtime.test-utils";
export const usablePostHogSettings: Settings = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  POSTHOG_API_KEY: "synthetic-posthog-key",
  POSTHOG_API_HOST: "https://eu.posthog.test",
  POSTHOG_PROJECT_ID: "42",
  POSTHOG_SERVICE_NAME: "deskohub-workspace",
  NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "phc_synthetic",
};
export const historyReservationRow = (reservationId: WorkspaceReservationId) =>
  [
    reservationId,
    null, // passId
    null, // activePaymentAttemptId
    "synthetic-customer",
    null, // dotyposReservationId
    "confirmed",
    "paid",
    "completed",
    { kind: "cowork", entryTier: "open-space", coffee: false },
    null, // reservationPurpose
    "2026-08-04T12:00:00Z", // reservationCreatedAt
    "2026-08-04T12:05:00Z", // reservationConfirmedAt
    null, // reservationCancelledAt
    null, // cancellationCause
    null, // reservationHoldExpiredAt
    "2026-08-04T12:04:00Z", // paidAt
    "2026-08-04T12:06:00Z", // fulfilledAt
    null, // fulfillmentFailedAt
    null, // failureCode
    null, // holdOutcome
    "2026-08-04T11:59:00Z", // createdAt
    "2026-08-04T12:06:00Z", // updatedAt
    false, // accessUpdateFailed
    false, // withdrawn
    false, // withdrawalFailing
    false, // refundOwed
    false, // latePaymentRecovering
    false, // latePaymentNeedsReview
    false, // latePaymentRefundOwed
    false, // latePaymentRefunded
    false, // restorationEmailOwed
    false, // restorationInvoiceOwed
    false, // providerMoneyUnsettled
    null, // authorAccountId
    null, // dotyposCancellationSeenAt
    null, // cancellationEmailSentAt
    "synthetic-checkout-session", // checkoutSessionKey
  ] as const;
export const makeRecordingTransport = () => {
  const requests: {
    readonly url: string;
    readonly authorization: string | null;
  }[] = [];
  const fetchImpl: typeof globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const url = request.url;
      const authorization = request.headers.get("Authorization");
      requests.push({ url, authorization });
      if (url.startsWith("https://eu.posthog.test/api/projects/")) {
        return Response.json({
          results: [
            [
              "payment started",
              "2026-08-04T12:30:00.000",
              "synthetic-event-uuid",
              "synthetic-attempt-id",
              "nexi",
            ],
          ],
        });
      }
      if (url.startsWith("https://dotypos.test.invalid/")) {
        if (url.includes("/token")) {
          return Response.json({ accessToken: "synthetic-access-token" });
        }
        if (url.includes("/customers/")) {
          return new Response(null, { status: 404 });
        }
        return Response.json({ data: [] });
      }
      return Promise.reject(new Error("Unexpected transport destination"));
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  return {
    requests,
    get postHogRequests() {
      return requests.filter((request) =>
        request.url.startsWith("https://eu.posthog.test/api/projects/")
      );
    },
    layer: Layer.succeed(FetchHttpClient.Fetch, fetchImpl),
  };
};

export const withForbiddenGlobalFetch = async <A>(run: () => Promise<A>) => {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      () => Promise.reject(new Error("the global fetch must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    )
  );
  try {
    const result = await run();
    expect(fetchSpy).not.toHaveBeenCalled();
    return result;
  } finally {
    fetchSpy.mockRestore();
  }
};
