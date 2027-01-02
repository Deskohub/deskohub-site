import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  previewGenerationHeader,
  previewServiceOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { ConfigProvider, Effect } from "effect";
import { WorkspaceRouteFailure } from "@/shared/backend/workspace-route";
import {
  generationOf,
  originOf,
} from "@/shared/rpc/preview-cache-receiver.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { openScopedSession } from "@/shared/rpc/preview-frontend-request.test-utils";
import {
  frontendWorld,
  own,
  sibling,
} from "@/shared/rpc/preview-frontend-session.test-utils";
import * as routing from "@/shared/rpc/workspace-backend-preview.server";

const frontend = "https://frontend.workspace.test";
const tasksEmail = testEmailAddress("tasks");
const apiEmail = testEmailAddress("api");
const revalidateTag = mock(
  (_tag: string, _profile: { expire: number }) => undefined
);
const revalidatePath = mock((_path: string) => undefined);

const requireGoogleInvoker = mock<
  typeof import("@/shared/backend/service-route").requireGoogleInvoker
>(() => Effect.succeed(undefined));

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
  requireGoogleInvoker.mockImplementation(() => Effect.succeed(undefined));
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

test("delegates scoped cache invalidations to the active preview session receiver without ordinary providers", async () => {
  const world = frontendWorld(own);
  const { session, close } = await openScopedSession(world);
  try {
    const callback = await world.callback(own);
    const response = await withPreviewFrontendSession(session, callback, () =>
      POST(callback)
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(world.expiry.calls).toEqual(["tag:workspace-availability-tables"]);
    expect(requireGoogleInvoker).not.toHaveBeenCalled();
    expect(revalidateTag).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  } finally {
    await close();
    await world.dispose();
  }
});

test("refuses denied scoped cache invalidations without calling ordinary handlers or expiry", async () => {
  const world = frontendWorld(own);
  const { session, close } = await openScopedSession(world);
  const ownOrigin = originOf(own);
  const ownGeneration = generationOf(own);
  try {
    // Sibling PR worker identity is refused (403).
    const siblingCallback = await world.callback(sibling);
    const siblingResponse = await withPreviewFrontendSession(
      session,
      siblingCallback,
      () => POST(siblingCallback)
    );
    expect(siblingResponse.status).toBe(403);
    expect(siblingResponse.headers.get("cache-control")).toBe(
      "private, no-store"
    );

    // Missing Authorization header is refused (401).
    const missingAuth = new Request(
      `${ownOrigin}/api/internal/cache-invalidations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [previewGenerationHeader]: ownGeneration,
        },
        body: JSON.stringify({ tags: [workspaceCacheTags.tables] }),
      }
    );
    const missingAuthResponse = await withPreviewFrontendSession(
      session,
      missingAuth,
      () => POST(missingAuth)
    );
    expect(missingAuthResponse.status).toBe(401);
    expect(missingAuthResponse.headers.get("www-authenticate")).toBe("Bearer");

    // Wrong generation header is refused (503).
    const validForClone = await world.callback(own);
    const wrongGenHeaders = new Headers(validForClone.headers);
    wrongGenHeaders.set(previewGenerationHeader, "stale-generation");
    const wrongGen = new Request(validForClone.url, {
      method: "POST",
      headers: wrongGenHeaders,
      body: await validForClone.text(),
    });
    const wrongGenResponse = await withPreviewFrontendSession(
      session,
      wrongGen,
      () => POST(wrongGen)
    );
    expect(wrongGenResponse.status).toBe(503);

    // Extra query string on callback URL is refused (503).
    const validForQuery = await world.callback(own);
    const wrongUrl = new Request(`${validForQuery.url}?extra=1`, {
      method: "POST",
      headers: validForQuery.headers,
      body: await validForQuery.text(),
    });
    const wrongUrlResponse = await withPreviewFrontendSession(
      session,
      wrongUrl,
      () => POST(wrongUrl)
    );
    expect(wrongUrlResponse.status).toBe(503);

    // Unknown tag in JSON payload is refused (400).
    const validForBadBody = await world.callback(own);
    const badPayload = new Request(validForBadBody.url, {
      method: "POST",
      headers: validForBadBody.headers,
      body: JSON.stringify({ tags: ["unknown-tag"] }),
    });
    const badPayloadResponse = await withPreviewFrontendSession(
      session,
      badPayload,
      () => POST(badPayload)
    );
    expect(badPayloadResponse.status).toBe(400);

    expect(world.expiry.calls).toEqual([]);
    expect(requireGoogleInvoker).not.toHaveBeenCalled();
    expect(revalidateTag).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  } finally {
    await close();
    await world.dispose();
  }
});

test("fails closed with 503 and never falls back to ordinary cache providers when the scope or session closes", async () => {
  const world = frontendWorld(own);
  const { session, close } = await openScopedSession(world);
  try {
    // 1. Escaped async callback after scope exit fails closed without calling receiver or ordinary handlers.
    let releaseEscape: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseEscape = resolve;
    });
    const entryCallback = await world.callback(own);
    const escapedCallback = await world.callback(own);
    let escapedPromise: Promise<Response> | undefined;
    await withPreviewFrontendSession(session, entryCallback, async () => {
      escapedPromise = gate.then(() => POST(escapedCallback));
    });
    releaseEscape?.();
    if (!escapedPromise) throw new Error("Expected escaped callback");
    const escapedResponse = await escapedPromise;
    expect(escapedResponse.status).toBe(503);
    expect(escapedResponse.headers.get("cache-control")).toBe(
      "private, no-store"
    );

    // 2. Session closing mid-request fails closed without falling back.
    const midCloseCallback = await world.callback(own);
    const midCloseResponse = await withPreviewFrontendSession(
      session,
      midCloseCallback,
      async () => {
        await close();
        return POST(midCloseCallback);
      }
    );
    expect(midCloseResponse.status).toBe(503);
    expect(midCloseResponse.headers.get("cache-control")).toBe(
      "private, no-store"
    );

    expect(world.expiry.calls).toEqual([]);
    expect(requireGoogleInvoker).not.toHaveBeenCalled();
    expect(revalidateTag).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();

    // 3. Outside the scope, ordinary cache invalidation still works normally.
    const unscopedResponse = await POST(request([workspaceCacheTags.tables]));
    expect(unscopedResponse.status).toBe(204);
    expect(requireGoogleInvoker).toHaveBeenCalledTimes(1);
    expect(revalidateTag).toHaveBeenCalledWith(workspaceCacheTags.tables, {
      expire: 0,
    });
  } finally {
    await close();
    await world.dispose();
  }
});
