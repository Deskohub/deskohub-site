import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import {
  AdminPassChangeRefused,
  AdminPassesUnavailable,
  AdminPassWithdrawalNotFound,
  workspaceCacheTag,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { administrationHeaders } from "@/features/administration/installed-administration.test-utils";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import { orderIdSchema } from "@/features/order";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  type InstalledPassHandlers,
  installedPassPreviews,
  syntheticPreviewAdminUser,
  syntheticSessionCookie,
} from "./installed-pass-attention.test-utils";
import { describePassChangeRefusal } from "./pass-change-refusal";

const access = mockAdministratorAccess("installed-pass-actions");
const requestHeaders = administrationHeaders("/en-US/admin/passes");
const revalidated: string[] = [];
const expired: string[] = [];

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: async () => undefined,
}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: requestHeaders.read,
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  updateTag: (tag: string) => expired.push(tag),
}));
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: (path: string) => revalidated.push(path),
}));
const expectNoWebsiteProviders = await monitorWebsiteProviders();

const { submitPassAction } = await import("./pass-action");
const { retryAdministrationPassWithdrawal } = await import(
  "./pass-withdrawal-action"
);
const { openInstalledPassPreview } = installedPassPreviews(
  recordAdministratorAccess
);

const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000041");
const passPath = administrationHref("/[locale]/admin/passes/[passId]", {
  passId,
});
const cancellation = {
  requestId: "00000000-0000-4000-8000-000000000043",
  reason: "Synthetic cancellation",
  change: {
    _tag: "cancel",
    passId,
    expectedValidUntil: "2027-02-01",
    refundValue: 0,
    sendCancellationEmail: false,
  },
} as const;

const open = async (
  views: Partial<InstalledPassHandlers>,
  hasGrant = true,
  target: typeof own = own
) => {
  const options = {
    getSession: async (headers: Headers) =>
      headers.get("cookie") === syntheticSessionCookie
        ? { user: syntheticPreviewAdminUser }
        : null,
    hasGrant: () => Effect.succeed(hasGrant),
    views,
  };
  const preview = await openInstalledPassPreview(target, options);
  return {
    api: preview.api,
    run: <A>(action: () => Promise<A>, cookie = syntheticSessionCookie) =>
      withPreviewFrontendSession(
        preview.session,
        new Request(`${preview.origin}/en-US/admin/passes`),
        () =>
          requestHeaders.run(
            new Headers({
              cookie,
              referer: `${preview.origin}/en-US/admin/passes`,
            }),
            action
          )
      ),
  };
};

beforeEach(() => {
  // The website's own session would admit the caller, if anything read it.
  access.set("administrator");
  revalidated.length = 0;
  expired.length = 0;
});

test("changes a pass on its own paired API, which records who asked", async () => {
  const requests: unknown[] = [];
  const changePass: InstalledPassHandlers["changePass"] = (input) =>
    Effect.sync(() => {
      requests.push(input);
      return { passId, status: "completed" };
    });
  const preview = await open({ changePass });
  const other = await open({ changePass }, true, sibling);

  const answer = await preview.run(() => submitPassAction(cancellation));

  expect(answer.data).toEqual({ passId, status: "completed" });
  expect(requests).toEqual([{ ...cancellation, locale: "en-US" }]);
  expect(
    preview.api.actionLog.actions().map(({ operation }) => operation)
  ).toHaveLength(1);
  expect(other.api.handlerCalls).toEqual([]);
  expect(revalidated).toEqual([
    administrationHref("/[locale]/admin/passes"),
    passPath,
  ]);
  expect(access.reads()).toBe(0);
  expectNoWebsiteProviders();
});

test("words a refused or unavailable change and refreshes nothing", async () => {
  for (const [failure, message] of [
    [
      new AdminPassChangeRefused({ reason: "pending-claims" }),
      describePassChangeRefusal("pending-claims", "en-US"),
    ],
    [
      new AdminPassesUnavailable(),
      m.passActionsUnavailable({}, { locale: "en-US" }),
    ],
  ] as const) {
    const preview = await open({ changePass: () => Effect.fail(failure) });
    expect(await preview.run(() => submitPassAction(cancellation))).toEqual({
      serverError: message,
    });
  }
  expect(revalidated).toEqual([]);
  expectNoWebsiteProviders();
});

test("changes nothing for a caller without a session or grant on the paired API", async () => {
  for (const [granted, cookie] of [
    [false, syntheticSessionCookie],
    [true, ""],
  ] as const) {
    const preview = await open({}, granted);
    for (const action of [
      () => submitPassAction(cancellation),
      () => retryAdministrationPassWithdrawal({ passId }),
    ]) {
      const answer = await preview.run<Awaited<ReturnType<typeof action>>>(
        action,
        cookie
      );
      expect(answer.data).toBeUndefined();
      expect(answer.serverError).toBeString();
    }
    expect(preview.api.unexpectedRpcCalls).toEqual([]);
    expect(preview.api.actionLog.actions()).toEqual([]);
  }
  expect(revalidated).toEqual([]);
  expect(access.reads()).toBe(0);
  expectNoWebsiteProviders();
});

test("retries a withdrawal on the paired API while passes are closed", async () => {
  const withdrawal = {
    passId,
    product: "unlimited",
    submittedAt: "2026-12-01T08:00:00Z",
    refundAmount: { value: 450_000, exponent: 2, currency: "CZK" },
    settlement: "settled",
    steps: [],
    isHeldUp: false,
    blocker: null,
    days: [],
    givenAwayDays: [],
  } as const;
  const preview = await open({
    retryWithdrawal: () =>
      Effect.succeed({
        result: { outcome: "settled", withdrawal },
        invalidated: [workspaceCacheTag("workspace-reservation-records")],
      }),
  });
  expect(
    (await preview.run(() => retryAdministrationPassWithdrawal({ passId })))
      .data
  ).toEqual({ outcome: "settled" });
  expect(expired).toEqual(["workspace-reservation-records"]);
  expect(revalidated).toContain(passPath);

  const absent = await open({
    retryWithdrawal: () => Effect.fail(new AdminPassWithdrawalNotFound()),
  });
  expect(
    await absent.run(() => retryAdministrationPassWithdrawal({ passId }))
  ).toEqual({
    serverError: m.passesWithdrawalNotFound({}, { locale: "en-US" }),
  });
  expectNoWebsiteProviders();
});
