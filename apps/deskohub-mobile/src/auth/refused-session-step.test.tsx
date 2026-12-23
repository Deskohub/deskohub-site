import { describe, expect, mock, test } from "bun:test";
import type { AuthSessionState } from "./auth-session-state";
import { WebSignInFailure } from "./web-sign-in-failure";

mock.module("./auth-client.web", () => ({ authClient: {} }));
const { asksForSignOut } = await import("./refused-session-step");

describe("asksForSignOut", () => {
  const refused: AuthSessionState = { status: "refused" };
  const switched = (signedOut: boolean) =>
    new WebSignInFailure({
      operation: "confirm-account",
      reason: "account-switch",
      signedOut,
    });

  test("asks about a refused session that is still there", () => {
    expect(asksForSignOut(refused, false, undefined)).toBe(true);
    expect(asksForSignOut(refused, false, switched(false))).toBe(true);
    expect(asksForSignOut({ status: "unconfirmed" }, false, undefined)).toBe(
      false
    );
  });

  test("doesn't ask while an attempt signs it out, nor once it has", () => {
    expect(asksForSignOut(refused, true, undefined)).toBe(false);
    // The page still holds the ended session until its next read answers.
    expect(asksForSignOut(refused, false, switched(true))).toBe(false);
  });
});
