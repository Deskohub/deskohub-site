import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { previewServiceOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { ConfigProvider, Effect } from "effect";
import { WorkspaceRouteFailure } from "@/shared/backend/workspace-route";
import * as routing from "@/shared/rpc/workspace-backend-preview.server";

const frontend = "https://frontend.workspace.test";
const tasksEmail = testEmailAddress("tasks");
const apiEmail = testEmailAddress("api");
const revalidateTag = mock(() => undefined);
const revalidatePath = mock(() => undefined);

const requireGoogleInvoker = mock<
  typeof import("@/shared/backend/service-route").requireGoogleInvoker
>(() => Effect.void);

const production = {
  WORKSPACE_API_ORIGIN: undefined,
  VERCEL_BRANCH_URL: undefined,
  VERCEL_URL: undefined,
  VERCEL_ENV: "production",
  WORKSPACE_CACHE_INVALIDATORS: ` ${apiEmail}, ${tasksEmail},`,
  WORKSPACE_PUBLIC_ORIGIN: frontend,
};
const environment = { ...production };
mock.module("@/env", () => ({
  env: environment,
}));
const transport = routing.previewTransport;
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...routing,
  previewTransport: Effect.suspend(() =>
    Effect.provideService(
      transport,
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(environment)
    )
  ),
}));
mock.module("@/shared/backend/service-route", () => ({ requireGoogleInvoker }));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidatePath,
  revalidateTag,
}));

const { POST } = await import("./route");

const request = (tags: readonly string[], paths?: readonly string[]) =>
  new Request("http://localhost/api/internal/cache-invalidations", {
    method: "POST",
    body: JSON.stringify({ tags, paths }),
  });

beforeEach(() => {
  Object.assign(environment, production);
  revalidateTag.mockClear();
  revalidatePath.mockClear();
  requireGoogleInvoker.mockClear();
  requireGoogleInvoker.mockImplementation(() => Effect.void);
});

test("authenticates for the configured origin and expires accepted tags immediately", async () => {
  const tags = [workspaceCacheTags.tables, workspaceCacheTags.reservations];
  const input = request(tags);
  const response = await POST(input);

  expect(requireGoogleInvoker).toHaveBeenCalledWith(input, {
    audience: frontend,
    emails: new Set([apiEmail, tasksEmail]),
  });
  expect(response.status).toBe(204);
  expect(response.headers.get("cache-control")).toBe("no-store");
  for (const tag of tags) {
    expect(revalidateTag).toHaveBeenCalledWith(tag, { expire: 0 });
  }
});

test("revalidates accepted paths alongside tags", async () => {
  const response = await POST(
    request([workspaceCacheTags.tables], ["/en-US/faq", "/cs-CZ/faq"])
  );
  expect(response.status).toBe(204);
  expect(revalidateTag).toHaveBeenCalledWith(workspaceCacheTags.tables, {
    expire: 0,
  });
  expect(revalidatePath.mock.calls).toEqual([["/en-US/faq"], ["/cs-CZ/faq"]]);
});

test("rejects invalid paths without applying any invalidations", async () => {
  for (const paths of [[], ["https://attacker.invalid/"], ["faq"]]) {
    const response = await POST(request([workspaceCacheTags.tables], paths));
    expect(response.status).toBe(400);
  }
  expect(revalidateTag).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
});

test("rejects unknown tags without applying any invalidations", async () => {
  const response = await POST(request([workspaceCacheTags.tables, "unknown"]));
  expect(response.status).toBe(400);
  expect(revalidateTag).not.toHaveBeenCalled();
});

for (const statusCode of [401, 403]) {
  test(`preserves Google authentication failure status ${statusCode}`, async () => {
    requireGoogleInvoker.mockImplementation(() =>
      Effect.fail(
        new WorkspaceRouteFailure({ statusCode, publicMessage: "Rejected" })
      )
    );
    const response = await POST(request([workspaceCacheTags.tables]));
    expect(response.status).toBe(statusCode);
    expect(revalidateTag).not.toHaveBeenCalled();
  });
}

test.each([
  {
    api: previewServiceOrigin("api"),
    expected: "https://workspace-immutable-b.vercel.app",
  },
  { api: undefined, expected: "https://workspace-git-feature.vercel.app" },
])(
  "uses the matching cache callback audience $expected",
  async ({ api, expected }) => {
    Object.assign(environment, {
      WORKSPACE_PUBLIC_ORIGIN: undefined,
      VERCEL_ENV: "preview",
      VERCEL_URL: "workspace-immutable-b.vercel.app",
      VERCEL_BRANCH_URL: "workspace-git-feature.vercel.app",
      WORKSPACE_API_ORIGIN: api,
      WORKSPACE_CACHE_INVALIDATORS: tasksEmail,
    });
    const input = request([workspaceCacheTags.tables]);
    const response = await POST(input);
    expect(requireGoogleInvoker).toHaveBeenCalledWith(input, {
      audience: expected,
      emails: new Set([tasksEmail]),
    });
    expect(response.status).toBe(204);
  }
);
