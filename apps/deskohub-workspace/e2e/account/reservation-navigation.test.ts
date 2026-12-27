import { expect, test } from "bun:test";
import { DotyposReservationIdSchema } from "@deskohub/dotypos";
import { Effect } from "effect";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { m } from "@/features/i18n";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { reservationAccessGrantIdSchema } from "@/features/reservation-access/reservation-access";
import { WorkspaceE2EError } from "../errors";
import {
  makeWorkspaceE2EReservationHistoryUrls,
  type ReservationHistoryLocator,
  type ReservationHistoryPage,
  toWorkspaceE2EReservationHistoryFailure,
  verifyReservationHistoryNavigation,
  type WorkspaceE2EReservationHistoryFailureKind,
  type WorkspaceE2EReservationHistorySubstage,
} from "./reservation-navigation";

interface FixtureLocator extends ReservationHistoryLocator<FixtureLocator> {
  readonly count: () => Promise<number>;
}

const expectFixtureLocator = (locator: FixtureLocator) => ({
  toBeVisible: async () => expect(await locator.count()).toBe(1),
  toHaveCount: async (count: number) =>
    expect(await locator.count()).toBe(count),
});

type NavigationHarnessOptions = {
  readonly accessReturnPresentation?: "modal" | "page";
  readonly failureMarker?: string;
  readonly failureStage?: WorkspaceE2EReservationHistorySubstage;
  readonly leakedAccessCode?: boolean;
  readonly missingActiveStatusAccessLink?: boolean;
  /** What a signed-out visit to the access page shows; the reopen page if unset. */
  readonly signedOutAccess?: SignedOutAccess;
};

/** The removed guest's page, or the reopen page with a detail of the booking on it. */
type SignedOutAccess =
  | "removed-guest"
  | "access-code"
  | "booked-by"
  | "reservation-id"
  | "upcoming";

type NavigationScope = "dialog" | "main" | "page";
type NavigationQuery =
  | "account"
  | "account-access"
  | "access"
  | "access-code"
  | "access-status"
  | "booked-by"
  | "close"
  | "dialog"
  | "history-link"
  | "invalid-heading"
  | "main"
  | "none"
  | "not-found-heading"
  | "reopen-heading"
  | "reservation-id"
  | "sign-in-heading"
  | "status-access"
  | "upcoming"
  | "upcoming-heading";

const makeNavigationHarness = (options: NavigationHarnessOptions = {}) => {
  const reservationId = workspaceReservationIdSchema.make(
    "account-history-reservation"
  );
  const urls = makeWorkspaceE2EReservationHistoryUrls(
    "https://workspace.example.test",
    reservationId
  );
  const navigationOperations: Promise<unknown>[] = [];
  const failureMarker =
    options.failureMarker ??
    "https://private.example.test/reservation/private-id?cookie=private-cookie-token";
  const failFor = (stage: WorkspaceE2EReservationHistorySubstage) => {
    if (options.failureStage === stage) throw new Error(failureMarker);
  };
  const runNavigationOperation = <A>(
    operation: () => A | Promise<A>
  ): Promise<A> => {
    const promise = (async () => operation())();
    navigationOperations.push(promise.catch(() => undefined));
    return promise;
  };
  type NavigationMode =
    | "account"
    | "access-signed-out"
    | "access-modal"
    | "access-upcoming"
    | "modal"
    | "not-found"
    | "sign-in"
    | "status";
  type BackgroundOrigin = "account" | "standalone";
  type Entry = {
    readonly backgroundOrigin: BackgroundOrigin;
    readonly mode: NavigationMode;
    readonly url: string;
  };

  const makePage = (privatePage = false) => {
    let accountLoaded = false;
    const history: Entry[] = [
      {
        backgroundOrigin: privatePage ? "standalone" : "account",
        mode: privatePage ? "not-found" : "account",
        url: urls.accountUrl,
      },
    ];
    let historyIndex = 0;
    const current = () => {
      const entry = history[historyIndex];
      if (entry === undefined) {
        throw new Error("Reservation history fixture index is out of range");
      }
      return entry;
    };
    let backgroundOrigin = current().backgroundOrigin;
    const syncBackgroundOrigin = () => {
      backgroundOrigin = current().backgroundOrigin;
    };
    const push = (entry: Entry) => {
      history.splice(historyIndex + 1);
      history.push(entry);
      historyIndex += 1;
      syncBackgroundOrigin();
    };
    const modeForUrl = (url: string): NavigationMode => {
      if (privatePage) {
        if (url === urls.accessUrl) return "access-signed-out";
        return "not-found";
      }
      if (url === urls.accountUrl) return "account";
      if (url === urls.accessUrl) return "access-upcoming";
      if (url === urls.statusUrl) return "status";
      return "not-found";
    };
    const notFoundTitle = m.checkoutStatusNotFoundTitle(
      {},
      { locale: "en-US" }
    );
    const reservationSignInTitle = m.accountSignInReservationTitle(
      {},
      { locale: "en-US" }
    );
    const invalidLinkTitle = m.reservationAccessInvalidLinkTitle(
      {},
      { locale: "en-US" }
    );
    const reopenLinkTitle = m.reservationAccessReopenLinkTitle(
      {},
      { locale: "en-US" }
    );
    const upcomingTitle = m.reservationAccessUpcomingTitle(
      {},
      { locale: "en-US" }
    );
    const countFor = (scope: NavigationScope, query: NavigationQuery) => {
      const mode = current().mode;
      const accountBackgroundMounted =
        !privatePage && accountLoaded && backgroundOrigin === "account";
      const modalOpen = mode === "modal" || mode === "access-modal";
      if (
        mode === "access-signed-out" &&
        scope === "page" &&
        query === options.signedOutAccess
      )
        return 1;
      if (query === "dialog")
        return (scope === "page" || scope === "dialog") && modalOpen ? 1 : 0;
      if (query === "main")
        return (scope === "page" || scope === "main") &&
          (mode === "status" || accountBackgroundMounted)
          ? 1
          : 0;
      if (query === "close") return scope === "dialog" && modalOpen ? 1 : 0;
      if (query === "account")
        return scope === "page" && accountBackgroundMounted ? 1 : 0;
      if (query === "account-access")
        return scope === "page" && accountBackgroundMounted ? 1 : 0;
      if (query === "history-link") {
        if (scope === "dialog" && mode === "access-modal") return 1;
        return scope === "page" &&
          ((accountBackgroundMounted && mode === "account") ||
            mode === "access-upcoming")
          ? 1
          : 0;
      }
      if (query === "reservation-id") {
        if (mode === "modal") {
          if (scope === "dialog") return 1;
          if (scope === "page") return 2;
          return 0;
        }
        return mode === "status" && (scope === "main" || scope === "page")
          ? 1
          : 0;
      }
      if (query === "status-access") {
        if (mode === "modal") {
          if (scope === "dialog")
            return options.missingActiveStatusAccessLink ? 0 : 1;
          return scope === "page" ? 1 : 0;
        }
        return mode === "status" && (scope === "main" || scope === "page")
          ? 1
          : 0;
      }
      if (query === "access-status") {
        if (mode === "access-modal") return scope === "dialog" ? 1 : 0;
        return mode === "access-upcoming" &&
          (scope === "main" || scope === "page")
          ? 1
          : 0;
      }
      if (query === "access-code")
        return scope === "page" && options.leakedAccessCode && mode === "modal"
          ? 1
          : 0;
      if (query === "access")
        return (scope === "page" || scope === "dialog") &&
          (mode === "access-signed-out" ||
            mode === "access-upcoming" ||
            mode === "access-modal")
          ? 1
          : 0;
      if (query === "not-found-heading")
        return scope === "page" && mode === "not-found" ? 1 : 0;
      if (query === "sign-in-heading")
        return scope === "page" && mode === "sign-in" ? 1 : 0;
      if (query === "invalid-heading" || query === "reopen-heading") {
        const shown =
          options.signedOutAccess === "removed-guest"
            ? "invalid-heading"
            : "reopen-heading";
        return scope === "page" &&
          mode === "access-signed-out" &&
          query === shown
          ? 1
          : 0;
      }
      if (query === "upcoming-heading")
        return scope === "page" && mode === "access-upcoming" ? 1 : 0;
      return 0;
    };
    const makeLocator = (
      scope: NavigationScope,
      query: NavigationQuery
    ): FixtureLocator => ({
      click: () =>
        runNavigationOperation(async () => {
          if (query === "history-link") {
            failFor("history-open-click");
            const presentation =
              current().mode === "account" ||
              (current().mode === "access-modal" &&
                current().backgroundOrigin === "account")
                ? "modal"
                : (options.accessReturnPresentation ?? "page");
            push({
              backgroundOrigin:
                current().mode === "account" ||
                (current().mode === "access-modal" &&
                  current().backgroundOrigin === "account")
                  ? "account"
                  : "standalone",
              mode: presentation === "modal" ? "modal" : "status",
              url: urls.statusUrl,
            });
            return;
          }
          if (query === "account-access") {
            push({
              backgroundOrigin: "account",
              mode: "access-modal",
              url: urls.accessUrl,
            });
            return;
          }
          if (query === "status-access") {
            push({
              backgroundOrigin:
                current().mode === "modal" &&
                current().backgroundOrigin === "account"
                  ? "account"
                  : "standalone",
              mode:
                current().mode === "modal" &&
                current().backgroundOrigin === "account"
                  ? "access-modal"
                  : "access-upcoming",
              url: urls.accessUrl,
            });
            return;
          }
          if (query === "access-status") {
            const accountModal =
              current().mode === "access-modal" &&
              current().backgroundOrigin === "account";
            const presentation = accountModal
              ? "modal"
              : (options.accessReturnPresentation ?? "page");
            push({
              backgroundOrigin: accountModal ? "account" : "standalone",
              mode: presentation === "modal" ? "modal" : "status",
              url: urls.statusUrl,
            });
            return;
          }
          if (query === "close") {
            historyIndex -= 1;
            syncBackgroundOrigin();
            return;
          }
        }),
      count: async () => countFor(scope, query),
      getByRole: (role, roleOptions) => {
        if (role === "dialog") return makeLocator("dialog", "dialog");
        if (role === "main") return makeLocator("main", "main");
        const name = String(roleOptions?.name ?? "");
        if (role === "link") {
          if (name === "Access instructions") {
            return makeLocator(
              scope,
              scope === "dialog" ? "status-access" : "account-access"
            );
          }
          if (name === "Reservation details") {
            return makeLocator(
              scope,
              scope === "dialog" ? "access-status" : "history-link"
            );
          }
        }
        if (role === "button") {
          return makeLocator(scope, name === "Close" ? "close" : "none");
        }
        if (role === "heading") {
          let headingQuery: NavigationQuery = "none";
          if (name === notFoundTitle) headingQuery = "not-found-heading";
          else if (name === reservationSignInTitle)
            headingQuery = "sign-in-heading";
          else if (name === invalidLinkTitle) headingQuery = "invalid-heading";
          else if (name === reopenLinkTitle) headingQuery = "reopen-heading";
          else if (name === upcomingTitle) headingQuery = "upcoming-heading";
          return makeLocator(scope, headingQuery);
        }
        return makeLocator(scope, "none");
      },
      getByText: (text) =>
        makeLocator(scope, text === reservationId ? "reservation-id" : "none"),
      locator: (selector) => {
        if (selector === "#checkout-status-access") {
          return makeLocator(scope, "status-access");
        }
        if (selector === "[data-reservation-access]")
          return makeLocator(scope, "access");
        if (selector === "[data-reservation-access-code]")
          return makeLocator(scope, "access-code");
        if (selector === "[data-reservation-access-booked-by]")
          return makeLocator(scope, "booked-by");
        if (selector === "[data-reservation-access-upcoming]")
          return makeLocator(scope, "upcoming");
        if (selector === `a[href="${urls.statusPath}"]`)
          return makeLocator(scope, "history-link");
        return makeLocator(scope, "none");
      },
    });
    return {
      ...makeLocator("page", "none"),
      goBack: () =>
        runNavigationOperation(async () => {
          historyIndex -= 1;
          syncBackgroundOrigin();
          return null;
        }),
      goForward: () =>
        runNavigationOperation(async () => {
          historyIndex += 1;
          syncBackgroundOrigin();
          return null;
        }),
      goto: (url: string) =>
        runNavigationOperation(async () => {
          if (!privatePage && url === urls.accountUrl && !accountLoaded)
            failFor("history-load");
          if (privatePage && url === urls.statusUrl)
            failFor("anonymous-status-load");
          if (privatePage && url === urls.accessUrl)
            failFor("anonymous-access-load");
          if (url === urls.accountUrl) accountLoaded = true;
          // A signed-out status visit streams a redirect to sign-in.
          if (privatePage && url === urls.statusUrl) {
            push({
              backgroundOrigin: "standalone",
              mode: "sign-in",
              url: new URL(
                `/en-US/auth/sign-in?${new URLSearchParams({
                  returnTo: urls.statusPath,
                  for: "reservation",
                })}`,
                url
              ).toString(),
            });
            return { status: () => 200 };
          }
          push({
            backgroundOrigin:
              url === urls.accountUrl ? "account" : "standalone",
            mode:
              privatePage && url === urls.accessUrl
                ? "access-signed-out"
                : modeForUrl(url),
            url,
          });
          return { status: () => 200 };
        }),
      reload: () =>
        runNavigationOperation(async () => {
          const url = current().url;
          history[historyIndex] = {
            backgroundOrigin:
              url === urls.accountUrl ? "account" : "standalone",
            mode:
              privatePage && url === urls.accessUrl
                ? "access-signed-out"
                : modeForUrl(url),
            url,
          };
          syncBackgroundOrigin();
          return null;
        }),
      url: () => current().url,
      waitForFunction: (_predicate, statusPath) =>
        runNavigationOperation(async () => {
          if (statusPath === urls.statusPath)
            failFor(
              historyIndex === 1 && current().mode === "account"
                ? "history-open-hydration"
                : "history-reopen-hydration"
            );
        }),
      waitForURL: () =>
        runNavigationOperation(async () => {
          failFor("history-open-url");
        }),
    } satisfies ReservationHistoryPage<FixtureLocator>;
  };

  const page = makePage();
  const browser = {
    newContext: async () => {
      const privatePage = makePage(true);
      return {
        addCookies: async () => undefined,
        close: async () => undefined,
        newPage: async () => privatePage,
      };
    },
  };

  return {
    browser,
    page,
    reservationId,
    urls,
    waitForNavigationOperations: async () => {
      await Promise.all(navigationOperations);
    },
  };
};

const runVerifier = (harness: ReturnType<typeof makeNavigationHarness>) =>
  verifyReservationHistoryNavigation(
    {
      baseUrl: "https://workspace.example.test",
      browser: harness.browser,
      bypassSecret: undefined,
      captureStatusReview: async () => undefined,
      fixture: {
        accessGrantId: reservationAccessGrantIdSchema.make("grant"),
        dotyposReservationId: DotyposReservationIdSchema.make(
          "dotypos-reservation"
        ),
        paymentAttemptId: paymentAttemptIdSchema.make("payment"),
        reservationId: harness.reservationId,
      },
      page: harness.page,
    },
    expectFixtureLocator
  );

const runMappedVerifierFailure = async (options: NavigationHarnessOptions) => {
  const harness = makeNavigationHarness(options);
  const failure = await Effect.runPromise(
    Effect.tryPromise({
      catch: toWorkspaceE2EReservationHistoryFailure,
      try: () => runVerifier(harness),
    })
  ).then(
    () => {
      throw new Error("expected reservation history verification to fail");
    },
    (cause: unknown) => cause
  );
  await harness.waitForNavigationOperations();
  if (!(failure instanceof WorkspaceE2EError)) {
    throw new Error("Expected a mapped reservation history failure", {
      cause: failure,
    });
  }
  return { failure, harness };
};

const assertMappedVerifierFailure = (
  failure: WorkspaceE2EError,
  stage: WorkspaceE2EReservationHistorySubstage,
  kind: WorkspaceE2EReservationHistoryFailureKind,
  marker: string
) => {
  expect(failure.message).toBe(
    `verify account reservation history navigation failed at ${stage} (${kind})`
  );
  expect(failure.operation).toBe(
    `verify account reservation history navigation at ${stage}`
  );
  expect(failure.message).not.toContain(marker);
  expect(failure.operation).not.toContain(marker);
  expect(JSON.stringify(failure)).not.toContain(marker);
  expect(String(failure)).not.toContain(marker);
  expect(failure.cause).toBeUndefined();
};

test("rejects an access-origin modal and accepts the canonical page", async () => {
  const canonicalPage = makeNavigationHarness();
  await expect(runVerifier(canonicalPage)).resolves.toBeUndefined();

  const marker = "access-return-modal-marker";
  const wrongModal = await runMappedVerifierFailure({
    accessReturnPresentation: "modal",
    failureMarker: marker,
  });
  assertMappedVerifierFailure(
    wrongModal.failure,
    "access-details-return-dialog",
    "assertion",
    marker
  );
});

test("rejects status assertions that escape the active presentation root", async () => {
  const missingAccessLink = await runMappedVerifierFailure({
    missingActiveStatusAccessLink: true,
  });
  expect(
    await missingAccessLink.harness.page
      .locator("#checkout-status-access")
      .count()
  ).toBe(1);
  expect(
    await missingAccessLink.harness.page
      .getByRole("dialog")
      .locator("#checkout-status-access")
      .count()
  ).toBe(0);
  assertMappedVerifierFailure(
    missingAccessLink.failure,
    "modal-assert-content",
    "assertion",
    "https://private.example.test"
  );

  const leakedCode = await runMappedVerifierFailure({ leakedAccessCode: true });
  expect(
    await leakedCode.harness.page
      .getByRole("dialog")
      .locator("[data-reservation-access-code]")
      .count()
  ).toBe(0);
  expect(
    await leakedCode.harness.page
      .locator("[data-reservation-access-code]")
      .count()
  ).toBe(1);
  assertMappedVerifierFailure(
    leakedCode.failure,
    "modal-assert-content",
    "assertion",
    "https://private.example.test"
  );
});

test.each<SignedOutAccess>([
  "removed-guest",
  "access-code",
  "booked-by",
  "reservation-id",
  "upcoming",
])(
  "rejects a signed-out access page that shows %s",
  async (signedOutAccess) => {
    const marker = "signed-out-access-marker";
    const { failure } = await runMappedVerifierFailure({
      failureMarker: marker,
      signedOutAccess,
    });
    assertMappedVerifierFailure(
      failure,
      "anonymous-access-assert",
      "assertion",
      marker
    );
  }
);

test("retains the original failure on the navigation stage error", async () => {
  const marker = "synthetic history load failure";
  const harness = makeNavigationHarness({
    failureMarker: marker,
    failureStage: "history-load",
  });

  await expect(runVerifier(harness)).rejects.toMatchObject({
    stage: "history-load",
    cause: expect.objectContaining({ message: marker }),
  });
});

test("maps serial and navigation-pair failures from the actual verifier", async () => {
  const marker =
    "https://private.example.test/reservation/private-id?cookie=private-cookie-token";
  const cases: readonly {
    readonly stage: WorkspaceE2EReservationHistorySubstage;
    readonly kind: WorkspaceE2EReservationHistoryFailureKind;
  }[] = [
    { kind: "error", stage: "history-load" },
    { kind: "error", stage: "history-open-url" },
    { kind: "error", stage: "history-open-click" },
  ];

  for (const failureCase of cases) {
    const result = await runMappedVerifierFailure({
      failureMarker: marker,
      failureStage: failureCase.stage,
    });
    assertMappedVerifierFailure(
      result.failure,
      failureCase.stage,
      failureCase.kind,
      marker
    );
  }
});
