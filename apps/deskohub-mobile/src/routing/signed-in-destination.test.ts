import { describe, expect, test } from "bun:test";
import { signedInDestination } from "./signed-in-destination";

describe("the signed-in rail", () => {
  test.each(["today", "book", "reservations", "account"])(
    "highlights the %s tab",
    (tab) => {
      expect(signedInDestination(["(account)", "(tabs)", tab])).toBe(tab);
    }
  );
  test.each([
    "cowork",
    "meeting-room",
    "office",
    "table",
    "checkout",
    "profile",
  ])("keeps Find space selected during %s", (screen) => {
    expect(signedInDestination(["(account)", "book", screen])).toBe("book");
  });
  test("keeps detail routes under their owner and onboarding independent", () => {
    expect(
      signedInDestination(["(account)", "reservations", "[orderId]", "access"])
    ).toBe("reservations");
    expect(
      signedInDestination(["(account)", "(tabs)", "account", "profile"])
    ).toBe("account");
    expect(signedInDestination(["(account)", "passes", "entry-pack"])).toBe(
      "account"
    );
    expect(
      signedInDestination(["(account)", "onboarding", "billing"])
    ).toBeUndefined();
  });
});
