import { describe, expect, test } from "bun:test";
import { refusedSessionStanding } from "./refused-session-step";

describe("refusedSessionStanding", () => {
  test("asks to sign out of the recorded session, whatever failed", () => {
    expect(refusedSessionStanding("refused", undefined).asksToSignOut).toBe(
      true
    );
    expect(
      refusedSessionStanding("unconfirmed", "account-switch").asksToSignOut
    ).toBe(false);
  });

  test("asks to sign out of an unread session only until a read answers", () => {
    const asks = (status: Parameters<typeof refusedSessionStanding>[0]) =>
      refusedSessionStanding(status, "reauthentication-not-signed-out")
        .asksToSignOut;
    expect(asks("unconfirmed")).toBe(true);
    expect(asks("restoring")).toBe(true);
    // Another tab may have signed in correctly meanwhile.
    expect(asks("signed-in")).toBe(false);
    expect(asks("signed-out")).toBe(false);
  });

  test("says the browser was signed out only once it is", () => {
    const reason = (status: Parameters<typeof refusedSessionStanding>[0]) =>
      refusedSessionStanding(status, "reauthentication-not-signed-out").reason;
    expect(reason("signed-out")).toBe("reauthentication-unconfirmed");
    expect(reason("signed-in")).toBe("reauthentication-not-signed-out");
  });
});
