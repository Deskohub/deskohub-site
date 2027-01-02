import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import { AdminPassesUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import {
  installedPassPreviews,
  passDetailFixture,
  syntheticPreviewAdminUser,
  syntheticSessionCookie,
} from "@/features/passes/admin/installed-pass-attention.test-utils";
import type { AdminPassListInput } from "@/features/passes/admin/pass-list-contract";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const { openInstalledPassPreview } = installedPassPreviews(
  recordAdministratorAccess
);
const logs = captureWorkspaceLogs();

const access = mockAdministratorAccess("admin-pass-search");
const release = await import(
  "@/features/passes/backend/cowork-passes-release-gate"
);
const { CoworkPassesReleaseGate } = release;
let open = false;
let gateReads = 0;

mock.module("@/features/passes/backend/cowork-passes-release-gate", () => ({
  ...release,
  CoworkPassesReleaseGateForRun: Layer.unwrap(
    Effect.sync(() => {
      gateReads++;
      return CoworkPassesReleaseGate.fromDecision(open);
    })
  ),
}));

const seen: AdminPassListInput[] = [];
const locales: string[] = [];
const page = {
  passes: [],
  total: 0,
  hasNextPage: false,
  searchIncomplete: false,
};
const transport = await import(
  "@/features/passes/admin/pass-reads-transport.server"
);
mock.module("@/features/passes/admin/pass-reads-transport.server", () => ({
  ...transport,
  listAdministrationPasses: (locale: string, input: AdminPassListInput) =>
    Effect.sync(() => {
      seen.push(input);
      locales.push(locale);
      return page;
    }),
}));

const { POST } = await import("./route");

const request = (body: string, locale = "en-US") =>
  POST(
    new Request(`https://deskohub.test/${locale}/admin/passes/search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
    { params: Promise.resolve({ locale }) }
  );

beforeEach(() => {
  access.reset();
  open = false;
  gateReads = 0;
  seen.length = 0;
  locales.length = 0;
});

test("authorizes staff before evaluating the pass flag or querying", async () => {
  access.set("not-administrator");
  open = true;
  expect((await request("{}")).status).toBe(404);
  expect(gateReads).toBe(0);
  expect(seen).toEqual([]);
});

test("does not parse the private search or query when the pass flag is closed", async () => {
  expect((await request("invalid JSON")).status).toBe(404);
  expect(gateReads).toBe(1);
  expect(seen).toEqual([]);
});

test("validates filters before querying and returns a private response", async () => {
  open = true;
  expect((await request('{"status":"unsupported"}')).status).toBe(400);
  expect(seen).toEqual([]);
  const query = testEmailAddress("admin-pass-search");
  const input = {
    query,
    product: "entry-pack",
    page: 2,
  } satisfies AdminPassListInput;
  const response = await request(JSON.stringify(input));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("vary")).toBe("Cookie");
  expect(await response.json()).toEqual(page);
  expect(seen).toEqual([input]);
});

test("searches in the route's locale and refuses an unknown one", async () => {
  open = true;
  const input = { product: "unlimited" } satisfies AdminPassListInput;
  expect((await request(JSON.stringify(input), "cs-CZ")).status).toBe(200);
  expect(locales).toEqual(["cs-CZ"]);
  expect((await request(JSON.stringify(input), "xx-XX")).status).toBe(404);
  expect(seen).toEqual([input]);
});

test("searches only the paired API after it accepts this caller and opens pass views", async () => {
  access.set("signed-out");
  open = false;
  const listed: AdminPassListInput[] = [];
  let granted = true;
  let released = true;
  let unavailable = false;
  const site = await openInstalledPassPreview(own, {
    getSession: async (headers) =>
      headers.get("cookie") === syntheticSessionCookie
        ? { user: syntheticPreviewAdminUser }
        : null,
    hasGrant: () => Effect.succeed(granted),
    passesOpen: () => Effect.succeed(released),
    views: {
      listPasses: (input) => {
        listed.push(input);
        return unavailable
          ? Effect.fail(new AdminPassesUnavailable())
          : Effect.succeed({
              passes: [passDetailFixture.pass],
              total: 1,
              hasNextPage: false,
              searchIncomplete: false,
            });
      },
    },
  });
  const other = await openInstalledPassPreview(sibling, {
    getSession: async () => null,
    hasGrant: () => Effect.succeed(true),
    passesOpen: () => Effect.succeed(true),
  });
  const search = (
    preview: typeof site,
    body: string,
    locale = "en-US",
    signedIn = true
  ) => {
    const request = new Request(
      `${preview.origin}/${locale}/admin/passes/search`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(signedIn && { cookie: syntheticSessionCookie }),
        },
        body,
      }
    );
    return withPreviewFrontendSession(preview.session, request, () =>
      POST(request, { params: Promise.resolve({ locale }) })
    );
  };

  const filters = { page: 2, query: "synthetic" };
  const response = await search(site, JSON.stringify(filters));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("vary")).toBe("Cookie");
  expect(await response.json()).toMatchObject({
    passes: [{ id: passDetailFixture.pass.id }],
    total: 1,
  });
  expect(site.api.handlerCalls).toEqual([
    { rpc: "AdminPasses.getAvailability", locale: "en-US" },
    { rpc: "AdminPasses.listPasses", locale: "en-US" },
  ]);
  expect((await search(site, "invalid", "unknown")).status).toBe(404);
  expect(site.api.handlerCalls).toHaveLength(2);
  expect((await search(site, "invalid")).status).toBe(400);
  expect((await search(site, '{"status":"invalid"}')).status).toBe(400);
  expect((await search(site, "invalid", "en-US", false)).status).toBe(404);
  expect((await search(other, "{}")).status).toBe(404);
  expect(other.api.handlerCalls).toEqual([]);
  released = false;
  open = true;
  expect((await search(site, "invalid")).status).toBe(404);
  released = true;
  granted = false;
  expect((await search(site, "invalid")).status).toBe(404);
  expect(listed).toEqual([filters]);
  granted = true;
  unavailable = true;
  expect((await search(site, "{}")).status).toBe(503);
  expect(listed).toHaveLength(2);
  expect(site.api.unexpectedRpcCalls).toEqual([]);
  expect(access.reads()).toBe(0);
  expect(gateReads).toBe(0);
  expect(seen).toEqual([]);
  const recorded = JSON.stringify(logs.records());
  expect(recorded).not.toContain(syntheticSessionCookie);
  expect(recorded).not.toContain(syntheticPreviewAdminUser.email);
});
