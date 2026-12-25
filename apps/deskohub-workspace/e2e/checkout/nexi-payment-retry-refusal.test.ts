import { expect, test } from "bun:test";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  findNexiLookupOutage,
  isNexiLookupOutage,
  isNexiVerificationOutage,
} from "./nexi-payment-retry-refusal";

// The app's log line of the failed action, as the preview's log returns it.
const failureLine = (
  answer: Record<string, unknown>,
  { cause = "PaymentProviderError", operation = "prepare-payment-retry" } = {}
) =>
  `timestamp=2026-11-02T10:00:01.000Z level=Error fiber=#1 message="Action failed" boundary=action operation=checkout.${operation} failureKind=failure error="${JSON.stringify(
    {
      _tag: "PaymentRetryUnavailableError",
      cause: { _tag: cause, cause: { _tag: "ExternalAPIError", ...answer } },
    }
  ).replaceAll('"', '\\"')}"`;

test("blames Nexi for a refused retry only when Nexi couldn't answer for the payment", () => {
  expect(isNexiLookupOutage(failureLine({ statusCode: 503 }))).toBe(true);
  for (const line of [
    failureLine({ statusCode: 503, errorCode: "PS0001" }),
    failureLine({ statusCode: 500, reason: "invalid.terminal" }),
    failureLine({ statusCode: 401 }),
    failureLine({ _tag: "NetworkError" }),
    failureLine({ statusCode: 503 }, { cause: "DatabaseError" }),
    failureLine({ statusCode: 503 }, { operation: "submit-reservation" }),
    failureLine({ statusCode: 503 }).replace("Action failed", "Action slow"),
  ]) {
    expect(isNexiLookupOutage(line)).toBe(false);
  }
});

const at = Temporal.Instant.from("2026-11-02T10:00:00Z");
const access = {
  baseUrl: "https://deskohub-workspace-site-synthetic.vercel.app",
  expectedHost: "deskohub-workspace-site-synthetic.vercel.app",
  vercelProjectId: "workspace-preview-project",
  vercelToken: "synthetic-token",
};

test.each([
  ["this request", "fra1::iad1::request-synthetic", true],
  ["another request", "fra1::iad1::request-other", false],
])("takes only the log of %s", async (_case, vercelId, outage) => {
  const fetch = Object.assign(
    async (input: URL | RequestInfo) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return Response.json(
        url.hostname === "api.vercel.com"
          ? {
              id: "dpl-synthetic",
              ownerId: "team-synthetic",
              projectId: access.vercelProjectId,
            }
          : {
              hasMoreRows: false,
              rows: [
                {
                  deploymentId: "dpl-synthetic",
                  logs: [{ message: failureLine({ statusCode: 503 }) }],
                  requestId: "request-synthetic",
                  timestamp: "2026-11-02T10:00:01.000Z",
                },
              ],
            }
      );
    },
    { preconnect: () => {} }
  );

  expect(
    await Effect.runPromise(
      findNexiLookupOutage(access, { at, vercelId }, 200).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch)
      )
    )
  ).toBe(outage);
});

test("proves nothing without a log or the request's own ID", async () => {
  expect(
    await Effect.runPromise(
      findNexiLookupOutage(undefined, { at, vercelId: "fra1::synthetic" })
    )
  ).toBe(false);
  expect(
    await Effect.runPromise(
      findNexiLookupOutage(access, { at, vercelId: undefined })
    )
  ).toBe(false);
});

test("blames Nexi for an unchecked notification only when Nexi didn't answer", () => {
  const line = (
    answer: Record<string, unknown>,
    { message = "Nexi order lookup failed", operation = "nexiWebhook" } = {}
  ) =>
    `level=Error message="${message}" message="${JSON.stringify({
      error: { _tag: "ExternalAPIError", ...answer },
    }).replaceAll(
      '"',
      '\\"'
    )}" boundary=route operation=${operation} method=POST`;

  expect(isNexiVerificationOutage(line({ statusCode: 503 }))).toBe(true);
  for (const other of [
    line({ statusCode: 503, errorCode: "GW0001" }),
    line({ statusCode: 401 }),
    line({ statusCode: 503 }, { operation: "checkout.status.load" }),
    line({ statusCode: 503 }, { message: "Webhook processing failed" }),
  ]) {
    expect(isNexiVerificationOutage(other)).toBe(false);
  }
});
