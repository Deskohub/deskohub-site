import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Predicate, Schema } from "effect";
import {
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import type { ExternalAPIError, NetworkError } from "../errors";
import { mapNexiClientError } from "./api";

const mustNotLeakEmail = testEmailAddress("must-not-leak");
const request = HttpClientRequest.get("https://nexi.example.test/orders/1");

const responseWithStatus = (status: number) =>
  HttpClientResponse.fromWeb(request, new Response("{}", { status }));

const statusCodeFailure = (status: number, description: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({
      request,
      response: responseWithStatus(status),
      description,
    }),
  });

const providerBody = {
  status: 422,
  message: "Provider rejected",
  errors: [{ description: "Invalid amount" }],
};

const expectExternalApiError = (error: ExternalAPIError | NetworkError) => {
  if (!Predicate.isTagged(error, "ExternalAPIError")) {
    throw new Error(`Expected ExternalAPIError, got ${error._tag}`);
  }
  return error;
};

const expectNetworkError = (error: ExternalAPIError | NetworkError) => {
  if (!Predicate.isTagged(error, "NetworkError")) {
    throw new Error(`Expected NetworkError, got ${error._tag}`);
  }
  return error;
};

describe("mapNexiClientError", () => {
  test("reports an undecodable response as an invalid provider response", () => {
    const schemaError = Effect.runSync(
      Effect.flip(Schema.decodeUnknownEffect(Schema.String)(1))
    );

    const error = expectExternalApiError(
      mapNexiClientError(schemaError, "Get order")
    );

    expect(error).toMatchObject({ service: "Nexi", operation: "Get order" });
    expect(error.statusCode).toBeUndefined();
    expect(error.message).toBe("Nexi returned an invalid response.");
  });

  test("reports transport and invalid URL failures as unreachable Nexi", () => {
    for (const reason of [
      new HttpClientError.TransportError({ request, description: "{}" }),
      new HttpClientError.InvalidUrlError({ request }),
    ]) {
      const failure = new HttpClientError.HttpClientError({ reason });

      const error = expectNetworkError(
        mapNexiClientError(failure, "Get order")
      );

      expect(error.url).toBe(request.url);
      expect(error.cause).toBe(failure);
    }
  });

  const refused = { code: "ECONNREFUSED", syscall: "connect" };

  test.each([
    [refused, true],
    [{ code: "ENOTFOUND", syscall: "getaddrinfo" }, true],
    [{ code: "EHOSTUNREACH", syscall: "connect" }, true],
    [{ code: "EHOSTUNREACH", syscall: "write" }, undefined],
    [{ code: "ENETUNREACH", syscall: "write" }, undefined],
    [{ code: "ECONNRESET", syscall: "read" }, undefined],
    [{ code: "ETIMEDOUT", syscall: "read" }, undefined],
    [{ code: "UND_ERR_CONNECT_TIMEOUT" }, true],
    [new AggregateError([refused, refused]), true],
    [new AggregateError([refused, { code: "ECONNRESET" }]), undefined],
  ] as const)(
    "identifies connection establishment errors (%s)",
    (cause, expected) => {
      const failure = new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, cause }),
      });
      const error = expectNetworkError(
        mapNexiClientError(failure, "Create hosted payment page", true)
      );
      expect(error.requestNotSent).toBe(expected);
      expect(
        expectNetworkError(
          mapNexiClientError(failure, "Create hosted payment page")
        ).requestNotSent
      ).toBeUndefined();
    }
  );

  test("reads the provider error body from an HTTP status failure", () => {
    const failure = statusCodeFailure(400, JSON.stringify(providerBody));
    const error = expectExternalApiError(
      mapNexiClientError(failure, "Get order")
    );

    expect(error.statusCode).toBe(400);
    expect(error.message).toBe("Provider rejected");
    expect(error.reason).toBe("invalid.amount");
    expect(error.cause).toEqual([{ description: "Invalid amount" }]);
  });

  test("keeps the response status and reason cause when an HTTP failure has no provider body", () => {
    const cause = new Error("body stream broke");
    for (const reason of [
      new HttpClientError.StatusCodeError({
        request,
        response: responseWithStatus(503),
        description: "Service Unavailable",
        cause,
      }),
      new HttpClientError.DecodeError({
        request,
        response: responseWithStatus(503),
        cause,
      }),
    ]) {
      const error = expectExternalApiError(
        mapNexiClientError(
          new HttpClientError.HttpClientError({ reason }),
          "Get order"
        )
      );

      expect(error.statusCode).toBe(503);
      expect(error.message).toBeUndefined();
      expect(error.cause).toBe(cause);
    }
  });

  test("uses the provider error code and the first error description when the body has no message", () => {
    const failure = statusCodeFailure(
      409,
      JSON.stringify({ error: "DUPLICATE_ORDER" })
    );
    const descriptionFailure = statusCodeFailure(
      400,
      JSON.stringify({ errors: [{ description: "Bad order" }] })
    );

    const codeOnly = expectExternalApiError(
      mapNexiClientError(failure, "Create hosted payment page")
    );
    const descriptionOnly = expectExternalApiError(
      mapNexiClientError(descriptionFailure, "Get order")
    );

    expect(codeOnly.statusCode).toBe(409);
    expect(codeOnly.cause).toBe("DUPLICATE_ORDER");
    expect(codeOnly.message).toBeUndefined();
    expect(descriptionOnly.statusCode).toBe(400);
    expect(descriptionOnly.message).toBe("Bad order");
    expect(descriptionOnly.cause).toEqual([{ description: "Bad order" }]);
  });

  test.each([
    [
      { errors: [{ code: "GW0001", description: "Invalid merchant URL" }] },
      "GW0001",
      "invalid.merchant-url",
    ],
    [
      {
        errors: [
          {
            code: "PS0026",
            description: `Invalid parameter for ${mustNotLeakEmail}`,
          },
        ],
      },
      "PS0026",
      "invalid",
    ],
    [
      {
        errors: [
          { code: "GW0001", description: "Missing order.amount" },
          { code: "PS0026", description: "Invalid terminal" },
        ],
      },
      "GW0001",
      "required.order.amount",
    ],
    [
      {
        errors: [
          { description: "Missing code" },
          { code: mustNotLeakEmail, description: "Invalid terminal" },
          { code: "PS0017", description: "Invalid contractid" },
        ],
      },
      "PS0017",
      "invalid.contractId",
    ],
    [
      { error: "PS0120", message: "Invalid merchant configuration" },
      "PS0120",
      "invalid.merchant",
    ],
  ] as const)(
    "keeps a safe code and the corresponding reason for %p",
    (body, code, reason) => {
      const error = expectExternalApiError(
        mapNexiClientError(
          statusCodeFailure(400, JSON.stringify(body)),
          "Create hosted payment page"
        )
      );
      expect(error).toMatchObject({ statusCode: 400, errorCode: code, reason });
    }
  );

  test.each(["HF0001", "GW00150", "ps0001", "PS0001\n", mustNotLeakEmail])(
    "drops unrecognized provider codes in both error fields (%s)",
    (code) => {
      const body = {
        error: code,
        errors: [{ code, description: mustNotLeakEmail }],
      };
      const error = expectExternalApiError(
        mapNexiClientError(
          statusCodeFailure(400, JSON.stringify(body)),
          "Create hosted payment page"
        )
      );
      expect(error.errorCode).toBeUndefined();
      expect(error.reason).toBeUndefined();
    }
  );
});
