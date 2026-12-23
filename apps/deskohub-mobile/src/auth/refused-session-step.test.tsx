import { afterEach, describe, expect, mock, test } from "bun:test";
import { Effect } from "effect";
import { act, type ReactNode } from "react";
import { AppLocaleProvider } from "../i18n/locale-context";
import { clientRoot } from "../testing/client-root";
import { quietly } from "../testing/eventually";
import { Button } from "../ui/controls";
import { findAll } from "../ui/testing/element-tree";
import type { AuthSessionState } from "./auth-session-state";
import { askWhoseSession, openSessionQuestion } from "./session-question";
import { WebSignInFailure } from "./web-sign-in-failure";

let browser: "ada" | "unknown" = "unknown";
let signOuts = 0;
mock.module("./auth-client.web", () => ({
  authClient: {
    getSession: async () =>
      browser === "ada"
        ? { data: { user: { id: "ada" }, session: { id: "s" } }, error: null }
        : { data: null, error: { status: 503 } },
    signOut: async () => {
      signOuts += 1;
      return { data: {}, error: null };
    },
    $store: { atoms: {} },
  },
}));
const { RefusedSessionStep, useAsksToSignOut } = await import(
  "./refused-session-step"
);

const { render } = clientRoot();
afterEach(async () => {
  await act(async () => openSessionQuestion()?.answer(null));
  await render(null);
});

describe("useAsksToSignOut", () => {
  const asks = async (
    session: AuthSessionState,
    attempting: boolean,
    failure?: WebSignInFailure
  ) => {
    let asked: boolean | undefined;
    const Probe = () => {
      asked = useAsksToSignOut(session, attempting, failure);
      return null;
    };
    await render(<Probe />);
    return asked;
  };
  const refused: AuthSessionState = { status: "refused" };
  const switched = (signedOut: boolean) =>
    new WebSignInFailure({
      operation: "confirm-account",
      reason: "account-switch",
      signedOut,
    });

  test("asks about a refused session that is still there", async () => {
    expect(await asks(refused, false)).toBe(true);
    expect(await asks(refused, false, switched(false))).toBe(true);
    expect(await asks({ status: "unconfirmed" }, false)).toBe(false);
  });

  test("doesn't ask while an attempt signs it out, nor once it has", async () => {
    expect(await asks(refused, true)).toBe(false);
    // The page still holds the ended session until its next read answers.
    expect(await asks(refused, false, switched(true))).toBe(false);
  });

  test("asks for as long as nothing says whose session it is, whatever the page last read", async () => {
    const signedIn: AuthSessionState = {
      status: "signed-in",
      user: { id: "ada", email: "" },
      signedInAt: new Date(0),
      sessionId: "session-ada",
    };
    const asking = Effect.runPromise(askWhoseSession(() => Effect.void));
    expect(await asks(signedIn, true)).toBe(true);
    await act(async () => openSessionQuestion()?.answer(null));
    await asking;
    expect(await asks(signedIn, true)).toBe(false);
  });
});

describe("RefusedSessionStep", () => {
  let shown: ReactNode = null;
  const show = () => {
    const Probe = () => {
      shown = RefusedSessionStep();
      return null;
    };
    return render(
      <AppLocaleProvider locale="en-US">
        <Probe />
      </AppLocaleProvider>
    );
  };
  const buttons = () => findAll(shown, Button);

  test("offers only the sign-out of a refused session", async () => {
    await show();
    expect(buttons()).toHaveLength(1);
  });

  test("offers the read again beside the sign-out while it asks", async () => {
    let answer: unknown = "none";
    const asking = Effect.runPromise(
      askWhoseSession((session) =>
        Effect.sync(() => {
          answer = session?.user.id ?? null;
        })
      )
    );
    await show();
    expect(buttons()).toHaveLength(2);
    const readAgain = () =>
      act(async () => {
        buttons()[0]?.props.onPress();
        await Effect.runPromise(quietly);
      });
    await readAgain();
    expect(answer).toBe("none");
    browser = "ada";
    await readAgain();
    await asking;
    expect(answer).toBe("ada");
    expect(signOuts).toBe(0);
  });
});
