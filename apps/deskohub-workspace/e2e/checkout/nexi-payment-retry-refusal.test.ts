import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  findNexiLookupOutage,
  isNexiLookupOutage,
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

test("proves nothing without a log or the request's own ID", async () => {
  const at = Temporal.Instant.from("2026-11-02T10:00:00Z");
  const access = {
    baseUrl: "https://deskohub-workspace-site-synthetic.vercel.app",
    expectedHost: "deskohub-workspace-site-synthetic.vercel.app",
    vercelProjectId: "workspace-preview-project",
    vercelToken: "synthetic-token",
  };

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
