import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { Effect } from "effect";
import { WorkspaceRouteFailure } from "@/shared/backend/workspace-route";

const frontend = "https://frontend.workspace.test";
const tasksEmail = testEmailAddress("tasks");
const apiEmail = testEmailAddress("api");
const revalidateTag = mock(() => undefined);
const revalidatePath = mock(() => undefined);

const requireGoogleInvoker = mock<
  typeof import("@/shared/backend/service-route").requireGoogleInvoker
>(() => Effect.void);

mock.module("@/env", () => ({
  env: {
    VERCEL_ENV: "production",
    WORKSPACE_CACHE_INVALIDATORS: ` ${apiEmail}, ${tasksEmail},`,
    WORKSPACE_PUBLIC_ORIGIN: frontend,
  },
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
