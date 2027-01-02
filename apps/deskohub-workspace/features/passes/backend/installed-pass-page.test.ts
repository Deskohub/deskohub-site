import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { unusedWorkspaceDatabase } from "@deskohub/workspace-backend/db/recording-database.test-utils";
import {
  refusedCheckoutProviders,
  withNexiCredentials,
} from "@deskohub/workspace-backend/features/checkout/checkout-payment-host.test-utils";
import { onlyReleased } from "@deskohub/workspace-backend/features/feature-flags/backend/fixed-release-switches.test-utils";
import { dotyposEnvironment } from "@deskohub/workspace-backend/shared/backend/config/dotypos.config.test-utils";
import {
  type PreviewExternalProviders,
  previewExternalProviders,
} from "@deskohub/workspace-backend/shared/preview-external-providers";
import { makePreviewHarness } from "@deskohub/workspace-backend/shared/preview-external-providers.test-utils";
import {
  installedPreviewStatement,
  ordinaryHostStatement,
} from "@deskohub/workspace-backend/shared/preview-host-markers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import {
  type WorkspaceHost,
  type WorkspaceHostKind,
  workspaceHost,
} from "@deskohub/workspace-backend/shared/workspace-host";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { canonicalPromotionCodeSchema } from "@deskohub/workspace-domain/features/discounts/contracts";
import { reservationContactEmailSchema } from "@deskohub/workspace-domain/features/reservation/reservation-contact";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  Caller,
  PassCheckoutRefused,
  type PassCheckoutRequests,
  type PassCheckoutResults,
  PassesCheckoutRpcs,
  RequireCustomer,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { RpcServer } from "effect/rpc";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { orderIdSchema } from "@/features/order";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { own } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  previewCallerLayer,
  previewPassPageHostLayer,
} from "@/shared/rpc/preview-frontend-startup.test-utils";
import {
  publicApiPreviews,
  runInInstalledPreview,
  runInStalePreviewContinuation,
} from "@/shared/rpc/preview-public-inventory.test-utils";

const session = "better-auth.session_token=synthetic-session";
type PassPageRequest = typeof PassCheckoutRequests.readPage.Type;
type PassPage = typeof PassCheckoutResults.readPage.Type;

interface PassApiHost {
  /** What the API states it is. */
  readonly statement: Layer.Layer<WorkspaceHost>;
  readonly settings: Settings;
  readonly providers?: Layer.Layer<PreviewExternalProviders> | undefined;
}

const sealedStateKey = `k1:${Buffer.alloc(32, 1).toString("base64url")}`;
const checkoutSettings: Settings = {
  WORKSPACE_PUBLIC_ORIGIN: "https://workspace.example.test",
  CHECKOUT_PAY_STATE_KEYS: sealedStateKey,
};

/** A PR's own API with its verified providers and mock payments. */
const installedPassApi = (): PassApiHost => {
  const runtime = runtimeFor(1878, "api");
  const { dotypos, calendarResources, calendar } = makePreviewHarness("pages");
  return {
    statement: installedPreviewStatement(bindingFor(runtime)),
    settings: runtimeSettingsFor(runtime),
    providers: previewExternalProviders({
      binding: bindingFor(runtime),
      role: "api",
      dotypos,
      calendarResources,
      calendar,
      checkoutPayment: "mock",
    }),
  };
};

/** A shared API: no installation, but every setting its own reads need. */
const sharedPassApi = (
  kind: WorkspaceHostKind,
  stage: "preview" | "production" | "sandbox"
): PassApiHost => ({
  statement: kind === "ordinary" ? ordinaryHostStatement : workspaceHost(kind),
  settings: withNexiCredentials({
    ...dotyposEnvironment,
    GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: testEmailAddress("pages-calendar"),
    GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-private-key",
    GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "synthetic-limitations",
    GOOGLE_CALENDAR_SALES_ID: "synthetic-sales",
    WORKSPACE_DEPLOYMENT_STAGE: stage,
    DATABASE_URL: runtimeSettingsFor(runtimeFor(1878, "api")).DATABASE_URL,
  }),
});

const unusedCheckout = () => Effect.die("unexpected checkout step");

/** Opens installed websites whose paired API answers their pass page reads. */
const passPagePreviews = () => {
  const open = publicApiPreviews();
  const unusedCustomer = Layer.succeed(RequireCustomer, () => unusedCheckout());

  return {
    /** The real handlers on `host`. No read may reach a database unspied. */
    onHost: async ({ statement, settings, providers }: PassApiHost) => {
      // Loaded late, once the test has replaced the reads behind the handlers.
      const { PassesCheckoutRpcHandlers } = await import(
        "@deskohub/workspace-backend/features/passes/passes-checkout-rpc-handlers"
      );
      return open(own, (path) =>
        RpcServer.layerHttp({
          group: PassesCheckoutRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              PassesCheckoutRpcHandlers,
              previewCallerLayer,
              unusedCustomer,
              WorkspaceRpcSerialization
            )
          ),
          Layer.provide(
            onlyReleased("cowork_passes", "cowork_unlimited_auto_renewal")
          ),
          Layer.provide(
            Layer.mergeAll(
              unusedWorkspaceDatabase,
              Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
              statement,
              providers ?? Layer.empty,
              configured({ ...checkoutSettings, ...settings })
            )
          ),
          Layer.orDie
        )
      );
    },
    /** An API that records each request and its caller, then gives `answer`. */
    answering: async (
      answer: (
        request: PassPageRequest
      ) => Effect.Effect<PassPage, PassCheckoutRefused>
    ) => {
      const requests: PassPageRequest[] = [];
      const cookies: (string | undefined)[] = [];
      const handlers = PassesCheckoutRpcs.toLayer({
        "PassesCheckout.beginEntryPack": unusedCheckout,
        "PassesCheckout.beginUnlimited": unusedCheckout,
        "PassesCheckout.reprice": unusedCheckout,
        "PassesCheckout.pay": unusedCheckout,
        "PassesCheckout.refreshPurchaseStatus": unusedCheckout,
        "PassesCheckout.readPage": (request) =>
          Effect.gen(function* () {
            requests.push(request);
            cookies.push((yield* Caller).cookie);
            return { result: yield* answer(request), invalidated: [] };
          }),
      });
      const preview = await open(own, (path) =>
        RpcServer.layerHttp({
          group: PassesCheckoutRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              handlers,
              previewPassPageHostLayer,
              previewCallerLayer,
              unusedCustomer,
              WorkspaceRpcSerialization
            )
          )
        )
      );
      return { preview, requests, cookies };
    },
  };
};

const refusesPages = () => Effect.fail(new PassCheckoutRefused());

const orderId = orderIdSchema.make("5413f44e-80ef-430e-9663-ddd7242a2ed0");
const otherOrderId = orderIdSchema.make("5413f44e-80ef-430e-9663-ddd7242a2ed1");
const passId = orderIdSchema.make("5413f44e-80ef-430e-9663-ddd7242a2ed2");
const attemptId = paymentAttemptIdSchema.make("synthetic-attempt");
const referralCode = canonicalPromotionCodeSchema.make("RFL12345");
const day = (value: string) => plainDateStringSchema.make(value);
const buyer = {
  kind: "linked",
  name: "Fixture Buyer",
  email: testEmailAddress("installed-pass-buyer"),
} as const;
const holderEmail = reservationContactEmailSchema.make(
  testEmailAddress("installed-pass-holder")
);
const product = { kind: "entry-pack", tier: "open-space", size: 5 } as const;
const selection = {
  tier: "open-space",
  coffee: true,
  startDate: day("2026-12-15"),
} as const;
const czk = (value: number) => ({ value, exponent: 2, currency: "CZK" });
const price = {
  fingerprint: "a".repeat(64),
  subtotal: czk(115_000),
  total: czk(115_000),
  discounts: [],
};
const billing = { purpose: "personal", invoice: "none" } as const;
const terms = expect.arrayContaining([
  expect.objectContaining({ locale: "en-US" }),
]);

const nextServer = await import("next/server");
mock.module("next/server", () => ({ ...nextServer, after: () => undefined }));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () =>
    new Headers({ cookie: `${session}; synthetic-private=secret` }),
}));

// The website and its API run the same reads. Replaced here, one that ran on
// the website for an installed page would show up as a second call.
const buyers = await import(
  "@deskohub/workspace-backend/features/passes/backend/pass-purchase-buyer"
);
const readBuyer = mock<typeof buyers.readPassPurchaseBuyer>();
mock.module(
  "@deskohub/workspace-backend/features/passes/backend/pass-purchase-buyer",
  () => ({ ...buyers, readPassPurchaseBuyer: readBuyer })
);
const orders = await import(
  "@deskohub/workspace-backend/features/passes/backend/entry-pack-order"
);
const readLocale = mock<typeof orders.readOwnedPassPurchaseOrderLocale>();
mock.module(
  "@deskohub/workspace-backend/features/passes/backend/entry-pack-order",
  () => ({ ...orders, readOwnedPassPurchaseOrderLocale: readLocale })
);
const entryPacks = await import(
  "@deskohub/workspace-backend/features/passes/backend/entry-pack-purchase"
);
const readDraft = mock<typeof entryPacks.readEntryPackCheckoutDraft>();
const readPayment = mock<typeof entryPacks.readEntryPackCheckoutPayment>();
mock.module(
  "@deskohub/workspace-backend/features/passes/backend/entry-pack-purchase",
  () => ({
    ...entryPacks,
    readEntryPackCheckoutDraft: readDraft,
    readEntryPackCheckoutPayment: readPayment,
  })
);
const handoffs = await import(
  "@deskohub/workspace-backend/features/passes/backend/pass-checkout-handoff"
);
const readHandoff = mock<typeof handoffs.readPassCheckoutHandoffForPage>();
mock.module(
  "@deskohub/workspace-backend/features/passes/backend/pass-checkout-handoff",
  () => ({ ...handoffs, readPassCheckoutHandoffForPage: readHandoff })
);
const unlimited = await import(
  "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase"
);
const readContinuation =
  mock<typeof unlimited.loadUnlimitedCheckoutContinuation>();
const readRenewal = mock<typeof unlimited.readUnlimitedCheckoutRenewal>();
mock.module(
  "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase",
  () => ({
    ...unlimited,
    loadUnlimitedCheckoutContinuation: readContinuation,
    readUnlimitedCheckoutRenewal: readRenewal,
  })
);
const reads = [
  readBuyer,
  readLocale,
  readDraft,
  readPayment,
  readHandoff,
  readContinuation,
  readRenewal,
];
const readCount = () =>
  reads.reduce((total, read) => total + read.mock.calls.length, 0);

const expectNoWebsiteProviders = await monitorWebsiteProviders();
const pages = await import("./pass-page-transport.server");
const previews = passPagePreviews();
type Preview = Awaited<ReturnType<typeof previews.onHost>>;

const run = runWorkspaceEffect("passes.installed-page-test", {
  boundary: "page",
});
const visit = async <A, E>(preview: Preview, read: Effect.Effect<A, E>) => {
  const page = await runInInstalledPreview(preview, "/en-US/passes", () =>
    run(Effect.result(read))
  );
  expectNoWebsiteProviders();
  return page;
};
const visitInstalled = async <A, E>(read: Effect.Effect<A, E>) =>
  visit(await previews.onHost(installedPassApi()), read);
const failed = { _tag: "Failure" };

/** Every read a pass purchase page can ask for. */
const everyRead: readonly Effect.Effect<unknown, unknown>[] = [
  pages.readPassOrderLocale(orderId, "entry-pack"),
  pages.readEntryPackPage({
    order: { orderId, step: "details" },
    handoffToken: undefined,
  }),
  pages.readEntryPackPage({
    order: { orderId, step: "pay" },
    handoffToken: undefined,
  }),
  pages.readUnlimitedPage("opaque"),
  pages.readUnlimitedContinuation(orderId, "payment"),
  pages.readUnlimitedRenewal(passId, true),
];

beforeEach(() => {
  for (const read of reads) {
    read.mockReset();
    read.mockImplementation(() => Effect.die("unexpected pass read"));
  }
  readBuyer.mockImplementation(() => Effect.succeed(buyer));
});

describe("an installed pass page shows what its own API read", () => {
  test.each(["entry-pack", "unlimited"] as const)(
    "the language of the buyer's own %s order",
    async (kind) => {
      readLocale.mockImplementation((id) =>
        Effect.succeed(id === orderId ? "de-DE" : undefined)
      );
      expect(
        await visitInstalled(pages.readPassOrderLocale(orderId, kind))
      ).toMatchObject({ success: "de-DE" });
      expect(readLocale.mock.calls).toEqual([[orderId, kind]]);
      expect(
        await visitInstalled(pages.readPassOrderLocale(otherOrderId, kind))
      ).toMatchObject({ _tag: "Success", success: undefined });
      expect(readCount()).toBe(2);
    }
  );

  test("an Entry Pack draft", async () => {
    const draft = {
      kind: "draft",
      locale: "en-US",
      product,
      validUntil: "2099-03-10",
      holderEmail,
    } as const;
    readDraft.mockImplementation(() => Effect.succeed(draft));
    expect(
      await visitInstalled(
        pages.readEntryPackPage({
          order: { orderId, step: "details" },
          handoffToken: undefined,
        })
      )
    ).toMatchObject({ success: { buyer, draft, handoff: undefined } });
    expect(readDraft.mock.calls).toEqual([[orderId]]);
    expect(readCount()).toBe(2);
  });

  test("an Entry Pack order that isn't the buyer's as missing", async () => {
    readDraft.mockImplementation(() =>
      Effect.fail(
        new entryPacks.EntryPackPurchaseError({ reason: "unavailable" })
      )
    );
    expect(
      await visitInstalled(
        pages.readEntryPackPage({
          order: { orderId: otherOrderId, step: "details" },
          handoffToken: undefined,
        })
      )
    ).toMatchObject({ success: { buyer, draft: { kind: "missing" } } });
  });

  test("an Entry Pack payment to retry, with its price and disclosure but not its quote", async () => {
    readPayment.mockImplementation(() =>
      Effect.succeed({
        kind: "retry",
        locale: "en-US",
        product,
        billing,
        quote: {
          product,
          totalDiscount: czk(0),
          discountableSubtotal: czk(115_000),
          discountedSubtotal: czk(115_000),
          discounts: [],
          selection: { referralCode },
        },
        validFrom: day("2099-01-10"),
        validUntil: day("2099-03-10"),
        priorPaymentAttemptId: attemptId,
        holderEmail: undefined,
      })
    );
    const page = await visitInstalled(
      pages.readEntryPackPage({
        order: { orderId, step: "pay" },
        handoffToken: undefined,
      })
    );
    expect(page).toMatchObject({
      success: {
        buyer,
        draft: {
          kind: "retry",
          product,
          billing,
          price: { total: czk(115_000), discounts: [] },
          validFrom: "2099-01-10",
          validUntil: "2099-03-10",
          priorPaymentAttemptId: attemptId,
          disclosure: { earlyStartRequest: expect.any(String) },
        },
      },
    });
    expect(JSON.stringify(page)).not.toContain(referralCode);
    expect(readPayment.mock.calls).toEqual([[orderId]]);
    expect(readCount()).toBe(2);
  });

  test("a sealed link without the account and referral it seals", async () => {
    const buyerAccountId = customerAccountIdSchema.make("synthetic-sealed");
    const statusPath = `/en-US/reservation/status/${orderId}`;
    readHandoff.mockImplementation((_token, kind) =>
      Effect.succeed({
        buyerAccountId,
        referralCode,
        orderId,
        holderEmail,
        product: kind === "entry-pack" ? product : { kind, selection },
        predecessorOrderIds: [otherOrderId],
        statusPath,
      })
    );
    const shown = {
      orderId,
      holderEmail,
      predecessorOrderIds: [otherOrderId],
      statusPath,
    };

    expect(
      await visitInstalled(
        pages.readEntryPackPage({ order: undefined, handoffToken: "opaque" })
      )
    ).toMatchObject({
      success: { buyer, handoff: { ...shown, product }, draft: undefined },
    });
    const { success } = Object(
      await visitInstalled(pages.readUnlimitedPage("opaque"))
    );
    expect(success).toEqual({
      buyer,
      handoff: { ...shown, product: { kind: "unlimited", selection } },
    });
    expect(readHandoff.mock.calls).toEqual([
      ["opaque", "entry-pack"],
      ["opaque", "unlimited"],
    ]);
  });

  test("an Unlimited payment with the renewal it authorizes", async () => {
    const renewal = {
      amount: czk(418_000),
      nextRenewalOn: day("2027-01-14"),
      termsHash: "b".repeat(64),
      termsPath: "/en-US/terms#section-16",
    };
    const details = {
      locale: "en-US",
      selection,
      renewsPassId: passId,
      autoRenew: true,
      holderEmail: undefined,
    } as const;
    const payment = {
      billing,
      price,
      priorPaymentAttemptId: attemptId,
      validFrom: day("2026-12-15"),
      lastUsableDate: "2027-01-13",
    };
    readContinuation.mockImplementation(() =>
      Effect.succeed({
        kind: "pay",
        ...details,
        payment: { ...payment, earlyStartRequired: true, renewal },
      })
    );
    expect(
      await visitInstalled(pages.readUnlimitedContinuation(orderId, "payment"))
    ).toMatchObject({
      success: {
        kind: "pay",
        ...details,
        payment: {
          ...payment,
          disclosure: { renewal, earlyStartRequest: expect.any(String) },
        },
      },
    });
    expect(readContinuation.mock.calls).toEqual([[orderId, "payment"]]);
    expect(readCount()).toBe(1);
  });

  test("an Unlimited draft, a settled order and an order that isn't the buyer's", async () => {
    const draft = {
      kind: "details",
      locale: "cs-CZ",
      selection,
      renewsPassId: null,
      holderEmail,
    } as const;
    readContinuation
      .mockImplementationOnce(() => Effect.succeed(draft))
      .mockImplementationOnce(() =>
        Effect.succeed({ kind: "status", locale: "cs-CZ" })
      )
      .mockImplementationOnce(() => Effect.undefined);
    const read = pages.readUnlimitedContinuation(orderId, "submitted");
    expect(await visitInstalled(read)).toMatchObject({ success: draft });
    expect(await visitInstalled(read)).toMatchObject({
      success: { kind: "status", locale: "cs-CZ" },
    });
    expect(await visitInstalled(read)).toMatchObject({
      _tag: "Success",
      success: undefined,
    });
  });

  test("a pass's renewal, its pending order or a renewal already running", async () => {
    readRenewal
      .mockImplementationOnce(() =>
        Effect.succeed({
          kind: "open",
          selection,
          pendingOrderId: otherOrderId,
        })
      )
      .mockImplementationOnce(() => Effect.succeed({ kind: "in-progress" }))
      .mockImplementationOnce(() => Effect.undefined);
    const read = pages.readUnlimitedRenewal(passId, true);
    expect(await visitInstalled(read)).toMatchObject({
      success: { kind: "open", selection, pendingOrderId: otherOrderId },
    });
    expect(await visitInstalled(read)).toMatchObject({
      success: { kind: "in-progress" },
    });
    expect(await visitInstalled(read)).toMatchObject({
      _tag: "Success",
      success: undefined,
    });
    expect(readRenewal.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [passId, true])
    );
  });

  test("a signed-out visitor, whose link opens nothing", async () => {
    readBuyer.mockImplementation(() => Effect.succeed({ kind: "signed-out" }));
    expect(
      await visitInstalled(
        pages.readEntryPackPage({
          order: { orderId, step: "pay" },
          handoffToken: "opaque",
        })
      )
    ).toMatchObject({
      success: {
        buyer: { kind: "signed-out" },
        draft: undefined,
        handoff: undefined,
      },
    });
    expect(readCount()).toBe(1);
  });
});

test("installed requests name no buyer and carry only the session cookie", async () => {
  const site = await previews.answering(({ kind }) =>
    kind === "entry-pack" || kind === "unlimited"
      ? Effect.succeed({ kind, buyer })
      : Effect.succeed({ kind })
  );
  for (const read of everyRead) {
    expect(await visit(site.preview, read)).toMatchObject({ _tag: "Success" });
  }
  expect(site.requests).toEqual([
    { kind: "order-locale", orderId, product: "entry-pack" },
    { kind: "entry-pack", order: { orderId, step: "details" } },
    { kind: "entry-pack", order: { orderId, step: "pay" } },
    { kind: "unlimited", handoffToken: "opaque" },
    { kind: "unlimited-continuation", orderId, mode: "payment", terms },
    { kind: "unlimited-renewal", passId, resumePending: true },
  ]);
  expect(new Set(site.cookies)).toEqual(new Set([session]));
  expect(readCount()).toBe(0);
});

describe("an installed pass page never falls back to the website", () => {
  test("when its API refuses, crashes or answers another read", async () => {
    const refusing = await previews.answering(refusesPages);
    const crashing = await previews.answering(() => Effect.die("synthetic"));
    const confused = await previews.answering(({ kind }) =>
      Effect.succeed({
        kind: kind === "order-locale" ? "unlimited-renewal" : "order-locale",
      })
    );
    for (const { preview } of [refusing, crashing, confused]) {
      for (const read of everyRead) {
        expect(await visit(preview, read)).toMatchObject(failed);
      }
    }
    expect(readCount()).toBe(0);
  });

  test("when its API answers billing the page can't read", async () => {
    const { preview } = await previews.answering(() =>
      Effect.succeed({
        kind: "entry-pack",
        buyer,
        draft: {
          kind: "ready",
          locale: "en-US",
          product,
          billing: { purpose: "synthetic" },
          price,
          validFrom: "2099-01-10",
          validUntil: "2099-03-10",
        },
      })
    );
    expect(
      await visit(
        preview,
        pages.readEntryPackPage({
          order: { orderId, step: "pay" },
          handoffToken: undefined,
        })
      )
    ).toMatchObject(failed);
  });

  test("once its request or installation has ended", async () => {
    const { preview, requests } = await previews.answering(refusesPages);
    const readEvery = () =>
      Promise.all(everyRead.map((read) => run(Effect.result(read))));
    const stale = await runInStalePreviewContinuation(
      preview,
      "/en-US/passes",
      readEvery
    );
    const closed = await runInInstalledPreview(
      preview,
      "/en-US/passes",
      async () => {
        await preview.close();
        return readEvery();
      }
    );
    for (const page of [...stale, ...closed]) {
      expect(page).toMatchObject(failed);
    }
    expect(requests).toEqual([]);
    expect(readCount()).toBe(0);
    expectNoWebsiteProviders();
  });

  const refusedHosts: readonly (readonly [string, PassApiHost])[] = [
    [
      "an API without its providers",
      { ...installedPassApi(), providers: undefined },
    ],
    [
      "an API that names no task publication",
      { ...installedPassApi(), statement: workspaceHost("installed-preview") },
    ],
    [
      "an ordinary API holding an installation",
      { ...installedPassApi(), statement: ordinaryHostStatement },
    ],
    ["an API that proves no host", sharedPassApi("unproven", "preview")],
    ...refusedCheckoutProviders().map(
      (host, index) =>
        [
          `unproven installation ${index + 1}`,
          { ...host, statement: installedPassApi().statement },
        ] as const
    ),
  ];
  test.each(refusedHosts)(
    "when it asks %s, which reads nothing",
    async (_name, host) => {
      const preview = await previews.onHost(host);
      for (const read of everyRead) {
        expect(await visit(preview, read)).toMatchObject(failed);
      }
      expect(readCount()).toBe(0);
    }
  );
});

test.each(["sandbox", "production"] as const)(
  "an ordinary %s API answers every page read",
  async (stage) => {
    const signedOut = { kind: "signed-out" } as const;
    readBuyer.mockImplementation(() => Effect.succeed(signedOut));
    readLocale.mockImplementation(() => Effect.succeed("de-DE"));
    readContinuation.mockImplementation(() =>
      Effect.succeed({ kind: "status", locale: "cs-CZ" })
    );
    readRenewal.mockImplementation(() =>
      Effect.succeed({ kind: "in-progress" })
    );
    const api = await previews.onHost(sharedPassApi("ordinary", stage));
    const answers: unknown[] = [];
    for (const read of everyRead) {
      answers.push(Object(await visit(api, read)).success);
    }
    expect(answers).toMatchObject([
      "de-DE",
      { buyer: signedOut },
      { buyer: signedOut },
      { buyer: signedOut },
      { kind: "status", locale: "cs-CZ" },
      { kind: "in-progress" },
    ]);
  }
);

test("an ordinary page keeps reading on the website", async () => {
  readRenewal.mockImplementation(() =>
    Effect.succeed({ kind: "open", selection, pendingOrderId: undefined })
  );
  expect(await run(pages.readUnlimitedRenewal(passId, false))).toEqual({
    kind: "open",
    selection,
    pendingOrderId: undefined,
  });
  expect(
    await run(
      pages.readEntryPackPage({ order: undefined, handoffToken: undefined })
    )
  ).toMatchObject({ buyer, draft: undefined, handoff: undefined });
  expect(readCount()).toBe(2);
});
