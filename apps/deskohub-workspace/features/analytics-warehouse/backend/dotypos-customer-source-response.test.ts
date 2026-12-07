import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { BackendUnavailable } from "@deskohub/workspace-rpc";
import {
  DotyposCustomerExportBudgetSpent,
  DotyposCustomerExportBudgetUnavailable,
  DotyposCustomerSourceDisabled,
  DotyposCustomerSourceUnauthorized,
  DotyposCustomerSourceUnavailable,
  DotyposCustomersRateLimited,
  DotyposCustomersUnavailable,
  InvalidDotyposCustomerSourceQuery,
} from "@deskohub/workspace-rpc/analytics-warehouse";
import { Effect, Redacted } from "effect";
import { PreviewBackendUnavailable } from "@/shared/rpc/workspace-backend-preview.server";
import {
  type DotyposCustomerSourceReadFailure,
  readDotyposCustomerSourceRequest,
  toDotyposCustomerSourceResponse,
} from "./dotypos-customer-source";

const sourceUrl =
  "https://workspace.example.test/api/analytics-warehouse/dotypos-customers";

const respond = (failure: DotyposCustomerSourceReadFailure) =>
  Effect.runPromise(toDotyposCustomerSourceResponse(Effect.fail(failure)));

describe("Dotypos customer source HTTP mapping", () => {
  test.each([
    { failure: new DotyposCustomerSourceDisabled(), status: 404 },
    { failure: new InvalidDotyposCustomerSourceQuery(), status: 400 },
    { failure: new DotyposCustomerExportBudgetUnavailable(), status: 503 },
    { failure: new DotyposCustomersUnavailable(), status: 502 },
    { failure: new DotyposCustomerSourceUnavailable(), status: 503 },
    { failure: new BackendUnavailable({ reason: "transport" }), status: 503 },
    {
      failure: new PreviewBackendUnavailable({ reason: "transport" }),
      status: 503,
    },
  ])("answers $failure._tag with $status", async ({ failure, status }) => {
    const response = await respond(failure);

    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("Retry-After")).toBeNull();
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
  });

  test("asks for a bearer token on 401", async () => {
    const response = await respond(new DotyposCustomerSourceUnauthorized());

    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  test.each([
    new DotyposCustomerExportBudgetSpent({ retryAfterSeconds: 90 }),
    new DotyposCustomersRateLimited({ retryAfterSeconds: 60 }),
  ])("answers $_tag with 429 and its Retry-After", async (failure) => {
    const response = await respond(failure);

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe(
      `${failure.retryAfterSeconds}`
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  test("answers a page as private JSON", async () => {
    const page = { results: [], next_cursor: null };
    const response = await Effect.runPromise(
      toDotyposCustomerSourceResponse(Effect.succeed(page))
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });
});

describe("readDotyposCustomerSourceRequest", () => {
  test("forwards the authorization header and query values unread", () => {
    const { authorization, ...query } = readDotyposCustomerSourceRequest(
      new Request(`${sourceUrl}?since=not-a-date&cursor=c&other=x`, {
        headers: { authorization: "Bearer synthetic" },
      })
    );

    expect(authorization && Redacted.value(authorization)).toBe(
      "Bearer synthetic"
    );
    expect(query).toEqual({ since: "not-a-date", cursor: "c" });
  });

  test("omits what PostHog leaves out", () => {
    expect(readDotyposCustomerSourceRequest(new Request(sourceUrl))).toEqual(
      {}
    );
  });
});
