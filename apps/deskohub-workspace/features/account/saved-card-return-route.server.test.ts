import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import { testCustomerSession } from "./backend/account-operations.test-utils";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import { SavedCardError, SavedCardService } from "./backend/saved-card.service";
import { CustomerAccountAccessError } from "./customer-account";
import { getSavedCardFlowPath, getSessionExpiredSignInPath } from "./routes";
import {
  makeSavedCardCancelGet,
  makeSavedCardReturnGet,
} from "./saved-card-return-route.server";

type SavedCardOutcome = "confirmed" | "pending" | "cancelled" | "failed";
type SettledOutcome = SavedCardOutcome | "not_found";

const workspaceLogs = captureWorkspaceLogs();

const orderId = "card-order-7";

let settle: Effect.Effect<
  SettledOutcome,
  SavedCardError | CustomerAccountAccessError
>;
const settled: {
  readonly exit: "verify" | "cancel";
  readonly accountId: string;
  readonly orderId: string;
}[] = [];

beforeEach(() => {
  settle = Effect.succeed("confirmed");
  settled.length = 0;
  workspaceLogs.reset();
});

const savedCards = Layer.mock(SavedCardService, {
  verifyEnrollment: (accountId, orderId) =>
    Effect.suspend(() => {
      settled.push({ exit: "verify", accountId, orderId });
      return settle;
    }),
  cancelEnrollment: (accountId, orderId) =>
    Effect.suspend(() => {
      settled.push({ exit: "cancel", accountId, orderId });
      return settle;
    }),
});

const signedIn = Layer.mock(CurrentCustomerAccount, {
  requireActive: Effect.succeed(testCustomerSession),
});

const refusedSession = (reason: CustomerAccountAccessError["reason"]) =>
  Layer.mock(CurrentCustomerAccount, {
    requireActive: Effect.fail(new CustomerAccountAccessError({ reason })),
  });

const routes = {
  return: makeSavedCardReturnGet,
  cancel: makeSavedCardCancelGet,
} as const;

const visit = (
  exit: keyof typeof routes,
  {
    locale = "en-US",
    order = orderId,
    currentAccount = signedIn,
    service = savedCards,
  }: {
    readonly locale?: string;
    readonly order?: string;
    readonly currentAccount?: Layer.Layer<CurrentCustomerAccount, unknown>;
    readonly service?: Layer.Layer<SavedCardService, unknown>;
  } = {}
) =>
  routes[exit]({ savedCards: service, currentAccount })(
    new Request(
      `https://workspace.test/${locale}/account/billing/cards/${exit}/${order}`
    ),
    { params: Promise.resolve({ locale, orderId: order }) }
  );

/** The redirect's same-origin path, after checking it stays private. */
const redirectPath = (response: Response) => {
  expect(response.status).toBe(307);
  expectPrivate(response);
  const location = new URL(response.headers.get("Location") ?? "");
  return `${location.pathname}${location.search}`;
};

const expectPrivate = (response: Response) => {
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
};

const loggedText = () =>
  JSON.stringify(
    workspaceLogs.records().map(({ body, attributes }) => ({
      body,
      attributes,
    }))
  );

describe("saved card return route", () => {
  test.each<SavedCardOutcome>(["confirmed", "pending", "cancelled", "failed"])(
    "verifies the session account's enrollment and reports %s on billing",
    async (outcome) => {
      settle = Effect.succeed(outcome);

      const response = await visit("return");

      expect(redirectPath(response)).toBe(
        getSavedCardFlowPath("en-US", outcome)
      );
      expect(settled).toEqual([
        { exit: "verify", accountId: testCustomerSession.accountId, orderId },
      ]);
    }
  );

  test("opens billing without a flow for an order the account doesn't own", async () => {
    settle = Effect.succeed("not_found");

    const response = await visit("return");

    expect(redirectPath(response)).toBe(getSavedCardFlowPath("en-US"));
  });

  test("keeps the route's locale in the billing redirect", async () => {
    const response = await visit("return", { locale: "cs-CZ" });

    expect(redirectPath(response)).toBe(
      getSavedCardFlowPath("cs-CZ", "confirmed")
    );
  });
});

describe("saved card cancel route", () => {
  test.each<SavedCardOutcome>(["cancelled", "confirmed", "failed"])(
    "cancels the session account's enrollment and reports %s on billing",
    async (outcome) => {
      settle = Effect.succeed(outcome);

      const response = await visit("cancel");

      expect(redirectPath(response)).toBe(
        getSavedCardFlowPath("en-US", outcome)
      );
      expect(settled).toEqual([
        { exit: "cancel", accountId: testCustomerSession.accountId, orderId },
      ]);
    }
  );

  test("opens billing without a flow for an order the account doesn't own", async () => {
    settle = Effect.succeed("not_found");

    const response = await visit("cancel");

    expect(redirectPath(response)).toBe(getSavedCardFlowPath("en-US"));
  });
});

describe.each(["return", "cancel"] as const)(
  "saved card %s session",
  (exit) => {
    test("sends a signed-out customer to sign in, continuing to billing", async () => {
      const response = await visit(exit, {
        currentAccount: refusedSession("unauthenticated"),
      });

      const path = redirectPath(response);
      expect(path).toBe(
        getSessionExpiredSignInPath("en-US", getSavedCardFlowPath("en-US"))
      );
      const signIn = new URL(path, "https://workspace.test");
      expect(signIn.searchParams.get("notice")).toBe("session-expired");
      expect(signIn.searchParams.get("returnTo")).toBe(
        getSavedCardFlowPath("en-US")
      );
      expect(settled).toEqual([]);
    });

    test.each<CustomerAccountAccessError["reason"]>([
      "unverified-email",
      "link-required",
      "not-configured",
      "unavailable",
    ])(
      "opens billing without a flow and settles nothing for a %s session",
      async (reason) => {
        const response = await visit(exit, {
          currentAccount: refusedSession(reason),
        });

        expect(redirectPath(response)).toBe(getSavedCardFlowPath("en-US"));
        expect(settled).toEqual([]);
      }
    );

    test("opens billing without a flow when the session can't be read", async () => {
      const response = await visit(exit, {
        currentAccount: Layer.effect(
          CurrentCustomerAccount,
          Effect.fail(new Error("synthetic authentication outage"))
        ),
      });

      expect(redirectPath(response)).toBe(getSavedCardFlowPath("en-US"));
      expect(settled).toEqual([]);
      const logged = loggedText();
      expect(logged).toContain("account.saved-card.session-unread");
      expect(logged).not.toContain("synthetic authentication outage");
    });
  }
);

describe.each(["return", "cancel"] as const)(
  "saved card %s service failure",
  (exit) => {
    test.each([
      [
        "a provider outage",
        Effect.fail(new SavedCardError({ code: "unavailable" })),
      ],
      [
        "a lost account lock",
        Effect.fail(new CustomerAccountAccessError({ reason: "unavailable" })),
      ],
      ["a defect", Effect.die(new Error("synthetic settlement defect"))],
    ] as const)(
      "reports pending on billing after %s",
      async (_failure, failing) => {
        settle = failing;

        const response = await visit(exit);

        expect(redirectPath(response)).toBe(
          getSavedCardFlowPath("en-US", "pending")
        );
        const logged = loggedText();
        expect(logged).toContain("account.saved-card.unsettled");
        expect(logged).not.toContain("synthetic settlement defect");
      }
    );

    test("reports pending on billing when the service can't be built", async () => {
      const response = await visit(exit, {
        service: Layer.effect(
          SavedCardService,
          Effect.fail(new Error("synthetic Nexi configuration failure"))
        ),
      });

      expect(redirectPath(response)).toBe(
        getSavedCardFlowPath("en-US", "pending")
      );
      const logged = loggedText();
      expect(logged).toContain("account.saved-card.unsettled");
      expect(logged).not.toContain("synthetic Nexi configuration failure");
    });

    test("logs the saved-card failure's code", async () => {
      settle = Effect.fail(new SavedCardError({ code: "card_failed" }));

      await visit(exit);

      expect(loggedText()).toContain("card_failed");
    });
  }
);

describe.each(["return", "cancel"] as const)("saved card %s params", (exit) => {
  test.each([
    ["an unsupported locale", { locale: "xx-XX" }],
    ["an empty order", { order: "" }],
  ] as const)(
    "answers a private 404 and reads nothing for %s",
    async (_case, params) => {
      let sessionRead = false;
      const response = await visit(exit, {
        ...params,
        currentAccount: Layer.mock(CurrentCustomerAccount, {
          requireActive: Effect.sync(() => {
            sessionRead = true;
            return testCustomerSession;
          }),
        }),
      });

      expect(response.status).toBe(404);
      expectPrivate(response);
      expect(response.headers.get("Location")).toBeNull();
      expect(sessionRead).toBe(false);
      expect(settled).toEqual([]);
    }
  );
});
