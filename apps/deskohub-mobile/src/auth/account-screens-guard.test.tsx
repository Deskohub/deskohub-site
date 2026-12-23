import { afterEach, describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Platform } from "react-native";
import { clientRoot } from "../testing/client-root";
import { useAccountScreensOpen } from "./account-screens-guard";
import type { AuthSessionState } from "./auth-session-state";

const nativeOS = Platform.OS;
afterEach(() => {
  Platform.OS = nativeOS;
});

const signedIn: AuthSessionState = {
  status: "signed-in",
  user: { id: "user-ada", email: testEmailAddress("ada") },
  signedInAt: new Date(Date.UTC(2026, 11, 1)),
  sessionId: "session-ada",
};

describe("useAccountScreensOpen", () => {
  const { render } = clientRoot();
  let open = false;
  function Guard({ session }: { readonly session: AuthSessionState }) {
    open = useAccountScreensOpen(session);
    return null;
  }
  /** Whether the routes are open after each session state in turn. */
  const follow = async (
    os: typeof Platform.OS,
    states: ReadonlyArray<AuthSessionState>
  ) => {
    Platform.OS = os;
    await render(null);
    const seen: Array<boolean> = [];
    for (const session of states) {
      await render(<Guard session={session} />);
      seen.push(open);
    }
    return seen;
  };

  test("a browser keeps the route from a failed first read through its retry", async () => {
    expect(
      await follow("web", [
        { status: "restoring" },
        { status: "unconfirmed" },
        { status: "restoring" },
        signedIn,
      ])
    ).toEqual([true, true, true, true]);
  });

  test("a signed-out answer goes to sign-in, and a later failed read stays there", async () => {
    expect(
      await follow("web", [
        { status: "unconfirmed" },
        { status: "signed-out" },
        { status: "unconfirmed" },
      ])
    ).toEqual([true, false, false]);
  });

  test("a refused session never opens the routes", async () => {
    expect(await follow("web", [{ status: "refused" }])).toEqual([false]);
  });

  test("the phone app without a stored session goes to sign-in when offline", async () => {
    expect(await follow("android", [{ status: "unconfirmed" }])).toEqual([
      false,
    ]);
  });
});
