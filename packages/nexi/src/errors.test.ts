import { describe, expect, test } from "bun:test";
import {
  ExternalAPIError,
  isNexiRequestRejection,
  NetworkError,
} from "./errors";

const answered = (statusCode?: number) =>
  new ExternalAPIError({
    service: "Nexi",
    operation: "createHostedPaymentPage",
    ...(statusCode !== undefined && { statusCode }),
  });

describe("isNexiRequestRejection", () => {
  test.each([400, 401, 403, 404, 422])(
    "a %i answer is a definite refusal",
    (statusCode) => {
      expect(isNexiRequestRejection(answered(statusCode))).toBe(true);
    }
  );

  test.each([408, 409, 421, 425, 429, 500, 503, 302])(
    "a %i answer leaves open whether Nexi acted",
    (statusCode) => {
      expect(isNexiRequestRejection(answered(statusCode))).toBe(false);
    }
  );

  test("an answer without a status or a network failure is no refusal", () => {
    expect(isNexiRequestRejection(answered())).toBe(false);
    expect(
      isNexiRequestRejection(
        new NetworkError({ message: "connection reset", requestNotSent: true })
      )
    ).toBe(false);
  });
});
