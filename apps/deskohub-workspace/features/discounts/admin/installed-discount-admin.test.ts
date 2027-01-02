import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { DotyposUnavailable } from "@deskohub/dotypos";
import { adminDiscountsRpcHandlersOver } from "@deskohub/workspace-backend/features/discounts/admin/admin-discounts-rpc-handlers";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import { backendRevisionHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { Effect, Layer, Predicate } from "effect";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { administrationHeaders } from "@/features/administration/installed-administration.test-utils";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import {
  customer,
  customerCode,
  customerVoucher,
  discountReads,
  type InstalledDiscountsOptions,
  installedDiscountPreviews,
  recordingAdministration,
  syntheticAdminUser,
  syntheticSessionCookie,
} from "./installed-discount-admin.test-utils";

const access = mockAdministratorAccess("installed-discount-admin");
const requestHeaders = administrationHeaders("/cs-CZ/admin/codes");

const revalidatedTags: string[] = [];
const revalidatedPaths: string[] = [];
const afterCallbacks: Array<() => unknown> = [];
const primedDates: string[] = [];

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: (callback: () => unknown) => {
    afterCallbacks.push(callback);
  },
  connection: async () => undefined,
}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: requestHeaders.read,
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("cs-CZ"),
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  cacheLife: () => undefined,
  cacheTag: () => undefined,
  updateTag: () => undefined,
  revalidateTag: (tag: string) => {
    revalidatedTags.push(tag);
  },
}));
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));
const calendarSource = await import("../calendar-discount-source.server");
mock.module("../calendar-discount-source.server", () => ({
  ...calendarSource,
  loadCalendarDiscountSource: async (date: string) => {
    primedDates.push(date);
    return { sales: [], complete: true };
  },
}));
const { calendarDiscountSourceTag } = calendarSource;

const expectNoWebsiteProviders = await monitorWebsiteProviders();
const {
  DiscountAdministration,
  DiscountAdminConflictError,
  DiscountAdminNotFoundError,
} = await import("./discount-administration.service");
const { AccountRoleGrants } = await import(
  "@/features/administrators/backend/account-role-grants.service"
);

const local = recordingAdministration();
const originalAdministration = DiscountAdministration.Live;
const originalGrants = AccountRoleGrants.Live;
DiscountAdministration.Live = local.layer;
AccountRoleGrants.Live = Layer.mock(AccountRoleGrants, {
  has: () => Effect.succeed(true),
});

const pages = await import("./page-data.server");
const { mutateDiscountAdmin } = await import("./actions");
const previews = installedDiscountPreviews(
  requestHeaders,
  recordAdministratorAccess,
  adminDiscountsRpcHandlersOver
);

afterAll(() => {
  DiscountAdministration.Live = originalAdministration;
  AccountRoleGrants.Live = originalGrants;
});

beforeEach(() => {
  access.reset();
  local.calls.length = 0;
  revalidatedTags.length = 0;
  revalidatedPaths.length = 0;
  afterCallbacks.length = 0;
  primedDates.length = 0;
});

const searchParams = () =>
  Promise.resolve({ notice: "Saved", status: "success" });
const notice = { message: "Saved", status: "success" } as const;
const customerId = customer.id;
const codeId = customerCode.id;
const voucherId = customerVoucher.id;
const actor = syntheticAdminUser.id;

const loaders = [
  {
    method: "loadCodesPage",
    load: () => pages.loadDiscountAdminCodesPageData(searchParams()),
    expected: { dashboard: discountReads.codesPage, notice },
  },
  {
    method: "loadSalesPage",
    load: () => pages.loadDiscountAdminSalesPageData(searchParams()),
    expected: { dashboard: discountReads.salesPage, notice },
  },
  {
    method: "loadVouchersPage",
    load: () => pages.loadDiscountAdminVouchersPageData(searchParams()),
    expected: { dashboard: discountReads.vouchersPage, notice },
  },
  {
    method: "loadCodeDetail",
    input: { codeId },
    load: () => pages.loadDiscountAdminCodePageData(codeId, searchParams()),
    expected: { detail: discountReads.codeDetail, notice },
  },
  {
    method: "loadVoucherDetail",
    input: { voucherId },
    load: () =>
      pages.loadDiscountAdminVoucherPageData(voucherId, searchParams()),
    expected: { detail: discountReads.voucherDetail, notice },
  },
  {
    method: "loadCustomerCodeCreation",
    input: { customerId },
    load: () => pages.loadDiscountAdminCustomerCodeCreationPageData(customerId),
    expected: discountReads.codeCreation,
  },
  {
    method: "loadCustomerVoucherCreation",
    input: { customerId },
    load: () =>
      pages.loadDiscountAdminCustomerVoucherCreationPageData(customerId),
    expected: discountReads.voucherCreation,
  },
  {
    method: "loadCustomerDiscountSections",
    input: { customerId },
    load: () => pages.loadDiscountCustomerSections(customerId, searchParams()),
    expected: { sections: discountReads.sections, notice },
  },
] as const satisfies ReadonlyArray<{
  readonly method: string;
  readonly input?: unknown;
  readonly load: () => Promise<unknown>;
  readonly expected: unknown;
}>;

// Temporal values carry no own fields, so compare what they stand for.
const plain = <A>(value: A) => JSON.parse(JSON.stringify(value));

const deleteDiscount = {
  kind: "delete-discount",
  id: customerCode.discountId,
} as const;
type LoadedPage = Awaited<ReturnType<(typeof loaders)[number]["load"]>>;

const createCustomerCode = {
  kind: "create-customer-code",
  customerId: "synthetic-customer",
  code: {
    code: "SUMMER10",
    enabled: true,
    validFrom: "2026-08-01T00:00:00+02:00",
    validUntil: "2026-09-01T00:00:00+02:00",
    maxUses: 100,
  },
  discount: { kind: "existing", discountId: customerCode.discountId },
} as const;
const setGroup = {
  kind: "set-customer-discount-group",
  customerId: "synthetic-customer",
  discountGroupId: "synthetic-group",
} as const;
const createDiscount = {
  kind: "create-discount",
  discount: {
    labels: customerCode.discountLabels,
    adjustment: customerCode.discountAdjustment,
    products: [{ kind: "entry-pack" }],
  },
} as const;
const enUs = { path: "/en-US/admin/codes" };
const saveFailed = {
  serverError: m.discountsErrorSaveFailed({}, { locale: "en-US" }),
};

const unexpected = {
  serverError: m.discountsActionFailedUnexpectedly({}, { locale: "en-US" }),
};

const settleAfterCallbacks = async () => {
  for (const callback of afterCallbacks.splice(0)) await callback();
};

const expectNoLocalExecution = () => {
  expect(access.reads()).toBe(0);
  expect(local.calls).toEqual([]);
  expect(access.recordedActions()).toEqual([]);
  expect(primedDates).toEqual([]);
  expectNoWebsiteProviders();
};

const expectFailedClosed = async (load: () => Promise<unknown>) => {
  const failure = await load().then(
    () => undefined,
    (cause: unknown) => cause
  );
  expect(failure).toBeDefined();
  // Neither a 404 nor a redirect, which would name an authorization answer.
  const digest = Predicate.hasProperty(failure, "digest")
    ? String(failure.digest)
    : "";
  expect(digest).not.toStartWith("NEXT_");
};

type InstalledPreview = Awaited<ReturnType<typeof previews.open>>;

const failingAnswers = {
  "an HTTP 500": () => new Response("error", { status: 500 }),
  "an HTTP 401": () => new Response("refused", { status: 401 }),
  "another revision's answer": (response: Response) => {
    const headers = new Headers(response.headers);
    headers.set(backendRevisionHeader, "0".repeat(40));
    return new Response(response.body, { status: response.status, headers });
  },
};

/** Lets the paired API see each discount RPC, then breaks its answer. */
const breakAnswers = (
  { world }: InstalledPreview,
  broken: (response: Response) => Response
) => {
  const base = world.provider.answer;
  world.provider.answer = async (request) => {
    if (request.method !== "POST") return base(request);
    return broken(await base(request));
  };
};

const failures = Object.entries(failingAnswers);

describe("installed discount pages", () => {
  test.each(loaders)(
    "reads $method from the paired API as its caller",
    async ({ method, load, expected, ...call }) => {
      access.set("signed-out");
      const preview = await previews.open(own);

      const value = await withAmbientEnv(
        { WORKSPACE_ADMIN_TRANSPORT: "local" },
        () =>
          previews.run<LoadedPage>(preview, load, {
            cookie: `${syntheticSessionCookie}; NEXT_LOCALE=en-US`,
          })
      );

      expect(plain(value)).toEqual(plain(expected));
      expect(preview.api.calls).toEqual([
        { method, ...call, locale: "cs-CZ", actor },
      ]);
      expect(preview.api.forwardedCookies).toEqual([syntheticSessionCookie]);
      expect(preview.api.actionLog.actions()).toEqual([]);
      expectNoLocalExecution();
    }
  );

  test.each([
    ["signed out", { cookie: null }, {}],
    [
      "unverified",
      {},
      {
        getSession: async () => ({
          user: { ...syntheticAdminUser, emailVerified: false },
        }),
      },
    ],
  ] satisfies ReadonlyArray<
    [string, { cookie?: null }, InstalledDiscountsOptions]
  >)(
    "sends a caller who is %s to sign-in from every page",
    async (_, request, options) => {
      const preview = await previews.open(own, options);
      for (const { load } of loaders) {
        expect(
          await previews.run(preview, () => pageOutcome<unknown>(load), request)
        ).toEqual({
          kind: "redirect",
          location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/codes")}`,
        });
      }
      expect(preview.api.calls).toEqual([]);
      expectNoLocalExecution();
    }
  );

  test.each([
    ["without the grant", { hasGrant: () => Effect.succeed(false) }],
    [
      "pending deletion",
      {
        getSession: async () => ({
          user: { ...syntheticAdminUser, deletionRequestedAt: new Date(0) },
        }),
      },
    ],
    ["used for review", { review: true }],
  ] satisfies ReadonlyArray<[string, InstalledDiscountsOptions]>)(
    "answers an account %s with 404 on every page",
    async (_, options) => {
      const preview = await previews.open(own, options);
      for (const { load } of loaders) {
        expect(
          await previews.run(preview, () => pageOutcome<unknown>(load))
        ).toEqual({ kind: "not-found" });
      }
      expect(preview.api.posts).toHaveLength(loaders.length);
      expect(preview.api.calls).toEqual([]);
      expectNoLocalExecution();
    }
  );

  test("reads the grant again for every page and never another preview's", async () => {
    let granted = true;
    const preview = await previews.open(own, {
      hasGrant: () => Effect.succeed(granted),
    });
    const other = await previews.open(sibling, {
      administration: {
        loadCodesPage: () => Effect.succeed({ codes: [], discounts: [] }),
      },
    });
    const load = () => pages.loadDiscountAdminCodesPageData(searchParams());

    const [ownPage, otherPage] = await Promise.all([
      previews.run(preview, load),
      previews.run(other, load),
    ]);
    expect(ownPage.dashboard.codes).toHaveLength(1);
    expect(otherPage.dashboard.codes).toEqual([]);

    granted = false;
    for (const loader of loaders) {
      expect(
        await previews.run(preview, () => pageOutcome<unknown>(loader.load))
      ).toEqual({ kind: "not-found" });
    }
    expect(preview.api.calls).toHaveLength(1);
    expect(preview.api.grantLookups).toHaveLength(1 + loaders.length);
    expectNoLocalExecution();
  });

  test("answers a missing record with 404", async () => {
    const missing = () =>
      Effect.fail(
        new DiscountAdminNotFoundError({
          resource: { kind: "Dotypos customer", id: customerId },
          message: "missing",
        })
      );
    const methods = [
      "loadCodeDetail",
      "loadVoucherDetail",
      "loadCustomerCodeCreation",
      "loadCustomerVoucherCreation",
    ];
    const preview = await previews.open(own, {
      administration: Object.fromEntries(
        methods.map((method) => [method, missing])
      ),
    });
    const recordPages = loaders.filter(({ method }) =>
      methods.includes(method)
    );
    expect(recordPages).toHaveLength(methods.length);
    for (const { load } of recordPages) {
      expect(
        await previews.run(preview, () => pageOutcome<unknown>(load))
      ).toEqual({ kind: "not-found" });
    }
    expect(preview.api.posts).toHaveLength(methods.length);
    expectNoLocalExecution();
  });

  test("shows the customer page without sections the backend can't read, and fails every other page", async () => {
    const unavailable = () =>
      Effect.fail(
        new DotyposUnavailable({ operation: "getCustomer", reason: "timeout" })
      );
    const preview = await previews.open(own, {
      administration: {
        loadCustomerDiscountSections: unavailable,
        loadCustomerCodeCreation: unavailable,
        loadCodesPage: () => Effect.die("synthetic defect"),
      },
    });
    expect(
      await previews.run(preview, () =>
        pages.loadDiscountCustomerSections(customerId, searchParams())
      )
    ).toEqual({ sections: null, notice });
    await expectFailedClosed(() =>
      previews.run(preview, () =>
        pages.loadDiscountAdminCustomerCodeCreationPageData(customerId)
      )
    );
    await expectFailedClosed(() =>
      previews.run(preview, () =>
        pages.loadDiscountAdminCodesPageData(searchParams())
      )
    );
    expectNoLocalExecution();
  });

  test.each(failures)("fails every page closed on %s", async (_, broken) => {
    const preview = await previews.open(own);
    breakAnswers(preview, broken);
    for (const { load } of loaders) {
      await expectFailedClosed(() => previews.run<LoadedPage>(preview, load));
    }
    expectNoLocalExecution();
  });

  test("sends nothing once the installation or its request closes", async () => {
    const preview = await previews.open(own);
    const gate = Promise.withResolvers<void>();
    let late: Promise<void> | undefined;
    await previews.run(preview, async () => {
      late = gate.promise.then(async () => {
        for (const { load } of loaders) await expectFailedClosed(load);
      });
    });
    gate.resolve();
    await late;

    await previews.run(preview, async () => {
      await preview.close();
      for (const { load } of loaders) await expectFailedClosed(load);
    });
    await expectFailedClosed(() => previews.run(preview, loaders[0].load));
    expect(preview.api.posts).toEqual([]);
    expectNoLocalExecution();
  });
});

describe("installed discount changes", () => {
  test("changes discounts through the paired API, which records them", async () => {
    access.set("signed-out");
    const preview = await previews.open(own);

    const results = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () =>
        previews.run(preview, async () => [
          await mutateDiscountAdmin(createCustomerCode),
          await mutateDiscountAdmin(setGroup),
          await mutateDiscountAdmin(deleteDiscount),
          await mutateDiscountAdmin(createDiscount),
        ])
    );
    await settleAfterCallbacks();

    const copy = { locale: "cs-CZ" } as const;
    expect(results).toEqual([
      { data: { notice: m.discountsNoticeCustomerCodeCreated({}, copy) } },
      {
        data: {
          notice: m.discountsNoticeCustomerDiscountGroupUpdated({}, copy),
        },
      },
      { data: { notice: m.discountsNoticeDiscountDeleted({}, copy) } },
      {
        data: {
          createdDiscountId: customerCode.discountId,
          notice: m.discountsNoticeDiscountCreated({}, copy),
        },
      },
    ]);
    const caller = { locale: "cs-CZ", actor };
    expect(preview.api.calls).toMatchObject([
      {
        method: "createCustomerCode",
        input: { customerId: "synthetic-customer" },
        ...caller,
      },
      {
        method: "setCustomerDiscountGroup",
        input: {
          customerId: "synthetic-customer",
          discountGroupId: "synthetic-group",
        },
        ...caller,
      },
      {
        method: "deleteDiscount",
        input: { id: customerCode.discountId },
        ...caller,
      },
      { method: "createDiscount", input: createDiscount.discount, ...caller },
    ]);
    expect(
      preview.api.actionLog.actions().map(({ caller: by, end }) => ({
        actor: String(by.actor.accountId),
        channel: by.channel._tag,
        outcome: end?.outcome,
      }))
    ).toEqual(
      Array.from({ length: 4 }, () => ({
        actor,
        channel: "AdminUi",
        outcome: "succeeded",
      }))
    );
    expect(revalidatedPaths).toEqual([
      administrationHref("/[locale]/admin/customers/[customerId]", {
        customerId: "synthetic-customer",
      }),
    ]);
    // Deleting and creating a discount changed the calendar's source. Priming
    // it would run outside the installation, so the next read fills the cache.
    expect(revalidatedTags).toEqual([
      calendarDiscountSourceTag,
      calendarDiscountSourceTag,
    ]);
    expectNoLocalExecution();
  });

  test("refuses invalid input before calling the API", async () => {
    const preview = await previews.open(own);
    const invalid = { ...deleteDiscount, force: true };
    const result = await previews.run(preview, () =>
      mutateDiscountAdmin(invalid)
    );
    expect(result.validationErrors).toBeDefined();
    expect(preview.api.posts).toEqual([]);
    expectNoLocalExecution();
  });

  test("words the paired API's refusals and refreshes nothing", async () => {
    const preview = await previews.open(own, {
      administration: {
        deleteDiscount: () =>
          Effect.fail(
            new DiscountAdminConflictError({
              reason: "discount-referenced",
              message: "English",
            })
          ),
        createCustomerCode: () =>
          Effect.fail(
            new DiscountAdminNotFoundError({
              resource: { kind: "Dotypos customer", id: customerId },
              message: "English",
            })
          ),
        setCustomerDiscountGroup: () => Effect.die("synthetic defect"),
      },
    });
    const copy = { locale: "cs-CZ" } as const;
    expect(
      await previews.run(preview, async () => [
        await mutateDiscountAdmin(deleteDiscount),
        await mutateDiscountAdmin(createCustomerCode),
        await mutateDiscountAdmin(setGroup),
      ])
    ).toEqual([
      { serverError: m.discountsErrorDiscountReferenced({}, copy) },
      { serverError: m.discountsErrorDotyposCustomerMissing({}, copy) },
      { serverError: m.discountsErrorSaveFailed({}, copy) },
    ]);
    expect(revalidatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
  });

  test("refuses every caller the paired API refuses, including one who just lost the grant", async () => {
    let granted = true;
    const revoked = await previews.open(own, {
      hasGrant: () => Effect.succeed(granted),
    });
    expect(
      await previews.run(
        revoked,
        () => mutateDiscountAdmin(deleteDiscount),
        enUs
      )
    ).toHaveProperty("data");
    granted = false;
    revalidatedTags.length = 0;

    const signedOut = await previews.open(own, {
      getSession: async () => null,
    });
    const review = await previews.open(own, { review: true });
    for (const preview of [revoked, signedOut, review]) {
      expect(
        await previews.run(
          preview,
          () => mutateDiscountAdmin(deleteDiscount),
          enUs
        )
      ).toEqual(saveFailed);
    }
    expect(revoked.api.calls).toHaveLength(1);
    expect(signedOut.api.calls).toEqual([]);
    expect(review.api.calls).toEqual([]);
    expect(revalidatedTags).toEqual([]);
    expectNoLocalExecution();
  });

  test.each(failures)("never repeats a change after %s", async (_, broken) => {
    const preview = await previews.open(own);
    breakAnswers(preview, broken);
    expect(
      await previews.run(
        preview,
        () => mutateDiscountAdmin(deleteDiscount),
        enUs
      )
    ).toEqual(saveFailed);
    expect(preview.api.posts).toHaveLength(1);
    expect(revalidatedTags).toEqual([]);
    expectNoLocalExecution();
  });

  test("sends no change once the installation or its request closes", async () => {
    const preview = await previews.open(own);
    const gate = Promise.withResolvers<void>();
    let late: ReturnType<typeof mutateDiscountAdmin> | undefined;
    await previews.run(
      preview,
      async () => {
        late = gate.promise.then(() => mutateDiscountAdmin(deleteDiscount));
      },
      enUs
    );
    gate.resolve();
    expect(await late).toEqual(unexpected);

    expect(
      await previews.run(
        preview,
        async () => {
          await preview.close();
          return mutateDiscountAdmin(deleteDiscount);
        },
        enUs
      )
    ).toEqual(unexpected);
    expect(preview.api.posts).toEqual([]);
    expect(revalidatedTags).toEqual([]);
    expectNoLocalExecution();
  });
});

describe("discount administration outside an installed preview", () => {
  test("keeps the local gate, reads, change, audit row and calendar prime", async () => {
    await withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, async () => {
      for (const { load, expected } of loaders) {
        expect(plain(await load())).toEqual(plain(expected));
      }
      expect(
        await requestHeaders.run(
          new Headers({ referer: "https://deskohub.test/en-US/admin/codes" }),
          () => mutateDiscountAdmin(deleteDiscount)
        )
      ).toEqual({
        data: {
          notice: m.discountsNoticeDiscountDeleted({}, { locale: "en-US" }),
        },
      });
    });
    await settleAfterCallbacks();

    expect(access.reads()).toBe(loaders.length + 1);
    expect(local.calls.map(({ method }) => method)).toEqual([
      ...loaders.map(({ method }) => method),
      "deleteDiscount",
    ]);
    expect(access.recordedActions()).toMatchObject([
      {
        changedRecordId: customerCode.discountId,
        end: { outcome: "succeeded" },
      },
    ]);
    expect(revalidatedTags).toEqual([calendarDiscountSourceTag]);
    expect(primedDates).toHaveLength(2);
  });
});
