import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, test } from "bun:test";
import type { CustomerAccountStanding } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import { Effect, Layer } from "effect";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import { isUnmatchedLocalePath } from "@/shared/utils/locale-routes";
import {
  testCustomerSession,
  testLinkedAccount,
} from "./backend/account-operations.test-utils";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import {
  NexiOrderIdSchema,
  SavedCardError,
  SavedCardService,
  savedCardCancelPath,
  savedCardReturnPath,
} from "./backend/saved-card.service";
import {
  CustomerAccountAccessError,
  customerAccountUnavailable,
} from "./customer-account";
import {
  getSavedCardFlowPath,
  getSessionExpiredSignInPath,
  getUnlimitedRenewalCardReplacementPath,
} from "./routes";
import {
  makeSavedCardCancelGet,
  makeSavedCardReturnGet,
} from "./saved-card-return-route.server";

type SavedCardOutcome = "confirmed" | "pending" | "cancelled" | "failed";
type SettledOutcome = SavedCardOutcome | "not_found";

const workspaceLogs = captureWorkspaceLogs();

const orderId = "card-order-7";
const replacementOrderId = NexiOrderIdSchema.make("dhswap-test-order");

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

type PeekedStanding = Exclude<
  CustomerAccountStanding,
  { readonly kind: "profile-missing" | "support-required" }
>;

const linkedStanding: PeekedStanding = {
  kind: "linked",
  session: testCustomerSession,
  reviewMarker: "absent",
  account: testLinkedAccount,
  autoLinked: false,
};

const peeking = (
  peek: Effect.Effect<PeekedStanding, CustomerAccountAccessError>
) => Layer.mock(CurrentCustomerAccount, { peek });

const signedIn = peeking(Effect.succeed(linkedStanding));

const routes = {
  return: makeSavedCardReturnGet,
  cancel: makeSavedCardCancelGet,
} as const;

const visit = (
  exit: keyof typeof routes,
  {
    locale = "en-US",
    order = orderId,
    target,
    currentAccount = signedIn,
    service = savedCards,
    signal,
  }: {
    readonly locale?: string;
    readonly order?: string;
    readonly target?: string;
    readonly currentAccount?: Layer.Layer<CurrentCustomerAccount, unknown>;
    readonly service?: Layer.Layer<SavedCardService, unknown>;
    readonly signal?: AbortSignal;
  } = {}
) =>
  routes[exit]({ savedCards: service, currentAccount })(
    new Request(
      `https://workspace.test/${locale}/account/billing/cards/${exit}/${order}${target ? `?returnTarget=${target}` : ""}`,
      signal ? { signal } : {}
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
  test.each(["return", "cancel"] as const)(
    "returns to the app for authenticated verification on %s",
    async (exit) => {
      const order = "dhcard123456789abc";
      const query = `?enrollment=${order}${exit === "cancel" ? "&cancelled=1" : ""}`;
      const native = await visit(exit, { order, target: "native-app" });
      expectPrivate(native);
      expect(native.headers.get("location")).toBe(
        `deskohub://account/payment-methods${query}`
      );
      const web = await visit(exit, { order, target: "web-app" });
      expect(redirectPath(web)).toBe(`/app/account/payment-methods${query}`);
      expect(settled).toEqual([]);
    }
  );

  test("an app return hint cannot divert a renewal replacement", async () => {
    expect(
      redirectPath(
        await visit("return", {
          order: replacementOrderId,
          target: "native-app",
        })
      )
    ).toBe(getUnlimitedRenewalCardReplacementPath("en-US", replacementOrderId));
  });

  test.each<SavedCardOutcome>(["confirmed", "pending", "cancelled", "failed"])(
    "routes a verified renewal card replacement with %s feedback to memberships",
    async (outcome) => {
      settle = Effect.succeed(outcome);

      const response = await visit("return", { order: replacementOrderId });

      expect(redirectPath(response)).toBe(
        getUnlimitedRenewalCardReplacementPath("en-US", replacementOrderId)
      );
      expect(settled).toEqual([
        {
          exit: "verify",
          accountId: testLinkedAccount.accountId,
          orderId: replacementOrderId,
        },
      ]);
    }
  );

  test("does not attach replacement feedback to an unowned order", async () => {
    settle = Effect.succeed("not_found");

    const response = await visit("return", { order: replacementOrderId });

    expect(redirectPath(response)).toBe(
      getUnlimitedRenewalCardReplacementPath("en-US")
    );
  });

  test.each<SavedCardOutcome>(["confirmed", "pending", "cancelled", "failed"])(
    "verifies the session account's enrollment and reports %s on billing",
    async (outcome) => {
      settle = Effect.succeed(outcome);

      const response = await visit("return");

      expect(redirectPath(response)).toBe(
        getSavedCardFlowPath("en-US", outcome)
      );
      expect(settled).toEqual([
        { exit: "verify", accountId: testLinkedAccount.accountId, orderId },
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
  test("routes a cancelled renewal card replacement to memberships", async () => {
    settle = Effect.succeed("cancelled");

    const response = await visit("cancel", { order: replacementOrderId });

    expect(redirectPath(response)).toBe(
      getUnlimitedRenewalCardReplacementPath("en-US", replacementOrderId)
    );
    expect(settled).toEqual([
      {
        exit: "cancel",
        accountId: testLinkedAccount.accountId,
        orderId: replacementOrderId,
      },
    ]);
  });

  test.each<SavedCardOutcome>(["cancelled", "confirmed", "failed"])(
    "cancels the session account's enrollment and reports %s on billing",
    async (outcome) => {
      settle = Effect.succeed(outcome);

      const response = await visit("cancel");

      expect(redirectPath(response)).toBe(
        getSavedCardFlowPath("en-US", outcome)
      );
      expect(settled).toEqual([
        { exit: "cancel", accountId: testLinkedAccount.accountId, orderId },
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
    test("keeps an owned replacement order through sign-in", async () => {
      const response = await visit(exit, {
        order: replacementOrderId,
        currentAccount: peeking(Effect.succeed({ kind: "signed-out" })),
      });

      const path = redirectPath(response);
      const returnTo = getUnlimitedRenewalCardReplacementPath(
        "en-US",
        replacementOrderId
      );
      expect(path).toBe(getSessionExpiredSignInPath("en-US", returnTo));
      expect(
        new URL(path, "https://workspace.test").searchParams.get("returnTo")
      ).toBe(returnTo);
      expect(settled).toEqual([]);
    });

    test("sends a signed-out customer to sign in, continuing to billing", async () => {
      const response = await visit(exit, {
        currentAccount: peeking(Effect.succeed({ kind: "signed-out" })),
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

    test.each<
      readonly [
        string,
        Effect.Effect<PeekedStanding, CustomerAccountAccessError>,
      ]
    >([
      ["an unverified", Effect.succeed({ kind: "unverified" })],
      [
        "a deletion-pending",
        Effect.succeed({
          kind: "deletion-pending",
          session: testCustomerSession,
          reviewMarker: "absent",
        }),
      ],
      [
        "a review",
        Effect.succeed({ kind: "review", session: testCustomerSession }),
      ],
      [
        "an unlinked",
        Effect.succeed({
          kind: "unlinked",
          session: testCustomerSession,
          reviewMarker: "absent",
        }),
      ],
      [
        "a linked but unreadable review marker",
        Effect.succeed({ ...linkedStanding, reviewMarker: "unreadable" }),
      ],
      [
        "an unavailable",
        Effect.succeed({
          kind: "unavailable",
          session: testCustomerSession,
          reviewMarker: "absent",
          failure: customerAccountUnavailable("account-link.read"),
        }),
      ],
      [
        "a failed",
        Effect.fail(new CustomerAccountAccessError({ reason: "unavailable" })),
      ],
    ])(
      "opens billing without a flow and settles nothing for %s standing",
      async (_standing, peek) => {
        const response = await visit(exit, { currentAccount: peeking(peek) });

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
      expect(workspaceLogs.fields()).toEqual([
        {
          severityText: "error",
          failureCode: "account.saved-card.session-unread",
          exit,
        },
      ]);
      expect(loggedText()).not.toContain("synthetic authentication outage");
    });
  }
);

describe.each(["return", "cancel"] as const)(
  "saved card %s service failure",
  (exit) => {
    test.each([
      [
        "a provider outage",
        new SavedCardError({ code: "unavailable" }),
        { errorCode: "unavailable" },
      ],
      [
        "a card Nexi refused",
        new SavedCardError({ code: "card_failed" }),
        { errorCode: "card_failed" },
      ],
      [
        "a lost account lock",
        new CustomerAccountAccessError({ reason: "unavailable" }),
        { reason: "unavailable" },
      ],
    ] as const)(
      "reports pending on billing after %s, warning with its code",
      async (_failure, failure, fields) => {
        settle = Effect.fail(failure);

        const response = await visit(exit);

        expect(redirectPath(response)).toBe(
          getSavedCardFlowPath("en-US", "pending")
        );
        expect(workspaceLogs.fields()).toEqual([
          {
            severityText: "warn",
            failureCode: "account.saved-card.unsettled",
            exit,
            ...fields,
          },
        ]);
      }
    );

    test.each([
      [
        "a defect",
        { settling: Effect.die(new Error("synthetic settlement defect")) },
      ],
      [
        "a service that can't be built",
        {
          service: Layer.effect(
            SavedCardService,
            Effect.fail(new Error("synthetic settlement defect"))
          ),
        },
      ],
    ] as const)(
      "reports pending on billing after %s, logging an error",
      async (_failure, {
        settling,
        service,
      }: {
        readonly settling?: typeof settle;
        readonly service?: Layer.Layer<SavedCardService, unknown>;
      }) => {
        if (settling) settle = settling;

        const response = await visit(exit, service ? { service } : {});

        expect(redirectPath(response)).toBe(
          getSavedCardFlowPath("en-US", "pending")
        );
        expect(workspaceLogs.fields()).toEqual([
          {
            severityText: "error",
            failureCode: "account.saved-card.settle-unexpected",
            exit,
          },
        ]);
        expect(loggedText()).not.toContain("synthetic settlement defect");
      }
    );

    test("keeps the order and the account out of the logs", async () => {
      settle = Effect.fail(new SavedCardError({ code: "unavailable" }));

      await visit(exit);

      const logged = loggedText();
      expect(logged).toContain("account.saved-card.unsettled");
      expect(logged).not.toContain(orderId);
      expect(logged).not.toContain(testCustomerSession.accountId);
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
          peek: Effect.sync(() => {
            sessionRead = true;
            return linkedStanding;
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

describe.each(["return", "cancel"] as const)(
  "saved card %s disconnect",
  (exit) => {
    test("finishes settling the enrollment after the browser disconnects", async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let finished = false;
      settle = Effect.sync(() => started.resolve()).pipe(
        Effect.andThen(Effect.promise(() => release.promise)),
        Effect.andThen(
          Effect.sync(() => {
            finished = true;
            return "confirmed" as const;
          })
        )
      );
      const browser = new AbortController();

      const answered = visit(exit, { signal: browser.signal });
      await started.promise;
      browser.abort();
      release.resolve();
      const response = await answered;

      expect(finished).toBe(true);
      expect(redirectPath(response)).toBe(
        getSavedCardFlowPath("en-US", "confirmed")
      );
    });
  }
);

describe("saved card hosted verification paths", () => {
  test.each(["en-US", "cs-CZ"])(
    "serves the %s return and cancel paths the enrollment gives Nexi",
    (locale) => {
      expect(isUnmatchedLocalePath(savedCardReturnPath(locale, orderId))).toBe(
        false
      );
      expect(isUnmatchedLocalePath(savedCardCancelPath(locale, orderId))).toBe(
        false
      );
      expect(
        isUnmatchedLocalePath(`/${locale}/account/billing/cards/${orderId}`)
      ).toBe(true);
    }
  );
});
