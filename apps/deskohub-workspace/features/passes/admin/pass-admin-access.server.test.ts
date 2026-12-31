import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { Predicate } from "effect";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import { openScopedSession } from "@/shared/rpc/preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";

const access = mockAdministratorAccess("pass-admin-access");

let globalReleaseState: "on" | "off" = "on";
let globalReleaseReads = 0;
let connectionCalls = 0;
let headerReads = 0;

mock.module("server-only", () => ({}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: async () => {
    headerReads += 1;
    return new Headers({
      "x-deskohub-administration-path": "/cs-CZ/admin/passes",
    });
  },
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: () => {
    connectionCalls += 1;
    return Promise.resolve();
  },
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("en-US"),
}));
mock.module("@/features/feature-flags/backend/global-release.server", () => ({
  loadGlobalRelease: async () => {
    globalReleaseReads += 1;
    return globalReleaseState;
  },
}));

const { isAdminPassViewsOpen } = await import("./pass-admin-access.server");

const passViewOutcome = async () => {
  try {
    return { kind: "ok" as const, open: await isAdminPassViewsOpen() };
  } catch (signal) {
    const digest = Predicate.hasProperty(signal, "digest")
      ? signal.digest
      : undefined;
    if (!Predicate.isString(digest)) throw signal;
    const redirect = /^NEXT_REDIRECT;\w+;(.*);\d+;$/.exec(digest);
    if (redirect) return { kind: "redirect" as const, location: redirect[1] };
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") {
      return { kind: "not-found" as const };
    }
    throw signal;
  }
};

const disposables: (() => Promise<void>)[] = [];
const ambientFetch = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(
    async () => {
      throw new Error("unexpected ambient fetch");
    },
    { preconnect: () => {} }
  )
);

beforeEach(() => {
  access.reset();
  globalReleaseState = "on";
  globalReleaseReads = 0;
  connectionCalls = 0;
  headerReads = 0;
  ambientFetch.mockClear();
});

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
  expect(ambientFetch).not.toHaveBeenCalled();
});

afterAll(() => {
  ambientFetch.mockRestore();
});

const openInstalledPreview = async () => {
  const world = frontendWorld(own);
  const fixture = await openScopedSession(world);
  disposables.push(async () => {
    await fixture.close();
    await world.dispose();
  });
  return {
    origin: originOf(own),
    session: fixture.session,
    close: fixture.close,
  };
};

const runInInstalledPreview = async <A>(
  preview: Awaited<ReturnType<typeof openInstalledPreview>>,
  path: string,
  run: () => Promise<A>
): Promise<A> => {
  const pending = runWithPreviewFrontendRequest(
    preview.session,
    new Request(`${preview.origin}${path}`),
    run
  );
  if (!pending) throw new Error("expected an active installed preview request");
  return pending;
};

describe("isAdminPassViewsOpen", () => {
  test("suppresses pass navigation on active installed preview scopes before local authorization or local flags", async () => {
    const preview = await openInstalledPreview();

    const result = await runInInstalledPreview(
      preview,
      "/en-US/admin/administrators",
      passViewOutcome
    );

    expect(result).toEqual({ kind: "ok", open: false });
    expect(connectionCalls).toBe(0);
    expect(access.reads()).toBe(0);
    expect(globalReleaseReads).toBe(0);
    expect(headerReads).toBe(0);
  });

  test("suppresses pass navigation on expired and late-running installed preview scopes without failing or contacting local host", async () => {
    const preview = await openInstalledPreview();

    let lateResult:
      | Promise<Awaited<ReturnType<typeof passViewOutcome>>>
      | undefined;

    await runInInstalledPreview(
      preview,
      "/en-US/admin/administrators",
      async () => {
        await preview.close();

        expect(await passViewOutcome()).toEqual({ kind: "ok", open: false });

        const release = Promise.withResolvers<void>();
        lateResult = release.promise.then(passViewOutcome);
        queueMicrotask(() => release.resolve());
      }
    );

    expect(await lateResult).toEqual({ kind: "ok", open: false });
    expect(connectionCalls).toBe(0);
    expect(access.reads()).toBe(0);
    expect(globalReleaseReads).toBe(0);
    expect(headerReads).toBe(0);
  });

  test("admits a verified local administrator when the cowork passes release gate is open outside installed preview scope", async () => {
    globalReleaseState = "on";

    expect(await passViewOutcome()).toEqual({ kind: "ok", open: true });
    expect(connectionCalls).toBe(1);
    expect(access.reads()).toBe(1);
    expect(globalReleaseReads).toBe(1);
  });

  test("respects a closed cowork passes release gate for a verified local administrator outside installed preview scope", async () => {
    globalReleaseState = "off";

    expect(await passViewOutcome()).toEqual({ kind: "ok", open: false });
    expect(connectionCalls).toBe(1);
    expect(access.reads()).toBe(1);
    expect(globalReleaseReads).toBe(1);
  });

  test("keeps signed-out redirects and non-administrator 404s outside installed preview scope without reading local flags", async () => {
    access.set("signed-out");
    expect(await passViewOutcome()).toEqual({
      kind: "redirect",
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent(
        "/cs-CZ/admin/passes"
      )}`,
    });

    access.set("not-administrator");
    expect(await passViewOutcome()).toEqual({ kind: "not-found" });
    expect(globalReleaseReads).toBe(0);
  });
});
