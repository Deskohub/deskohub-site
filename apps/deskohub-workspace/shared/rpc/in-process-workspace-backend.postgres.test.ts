import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect, Exit } from "effect";

// Off in the committed snapshot, so only the override can open it.
process.env.POSTHOG_FEATURE_FLAG_OVERRIDES = JSON.stringify({
  referrals: true,
});

const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () => new Headers(),
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, cacheLife: () => undefined }));

// Previews load the backend as a bundle of its own, with its own copy of every
// library, so these run against that bundle rather than its source.
const { buildInProcessBackend } = await import(
  "@/scripts/build-in-process-backend"
);
const { inProcessBackendBundle } = await import(
  "./in-process-backend-build.js"
);
const deployment = await mkdtemp(join(tmpdir(), "in-process-backend-"));
mock.module("./in-process-backend-modules.server", () => ({
  loadInProcessBackend: async () => {
    await buildInProcessBackend(deployment, { VERCEL_ENV: "preview" });
    return import(join(deployment, inProcessBackendBundle));
  },
}));
afterAll(() => rm(deployment, { recursive: true }));

const { registerRuntimeHost } = await import(
  "@/shared/deployment/runtime-lifecycle"
);
const { connectWorkspacePostgresTestDatabase, requireTestDatabase } =
  await import("@/shared/testing/workspace-postgres-test-database.test-utils");
const { workspaceFixtures } = await import(
  "@/shared/testing/workspace-fixtures.test-utils"
);
const { RequestCaller } = await import("./workspace-rpc-client.server");
const { callWorkspaceBackend } = await import(
  "./workspace-backend-call.server"
);

const testDatabase = await connectWorkspacePostgresTestDatabase();

type Use<A, E> = Parameters<typeof callWorkspaceBackend<A, E>>[2];

const ask = <A, E>(cookie: string, use: Use<A, E>) =>
  Effect.runPromiseExit(
    callWorkspaceBackend(
      RequestCaller.customer(new Headers({ cookie }), "en-US"),
      "20 seconds",
      use
    )
  );
const isSignedIn = (cookie: string) =>
  ask(cookie, (client) => client.accountIsSignedIn());

describe.skipIf(!testDatabase)(
  "the backend an ordinary deployment serves itself",
  () => {
    let releases = 0;
    const attachedPools = new Set<object>();
    let cookie = "";
    let signOut: () => Promise<unknown>;

    beforeAll(async () => {
      registerRuntimeHost({
        waitUntil: () => undefined,
        attachDatabasePool: (pool) => {
          attachedPools.add(pool);
          pool.on("release", () => {
            releases += 1;
          });
        },
      });
      const { auth } = await import("@/features/account/server/auth.server");
      const { makeSignature } = await import("better-auth/crypto");
      const context = await auth.$context;
      const accountId = customerAccountIdSchema.make(crypto.randomUUID());
      const { db } = requireTestDatabase(testDatabase);
      await Effect.runPromise(
        workspaceFixtures(db).account("in-process-backend", {
          id: accountId,
          linkedCustomer: DotyposCustomerIdSchema.make(crypto.randomUUID()),
        })
      );
      const { token } = await context.internalAdapter.createSession(accountId);
      const signed = encodeURIComponent(
        `${token}.${await makeSignature(token, context.secret)}`
      );
      cookie = `${context.authCookies.sessionToken.name}=${signed}`;
      signOut = () => context.internalAdapter.deleteSession(token);
    });
    afterAll(async () => {
      await requireTestDatabase(testDatabase).close();
    });

    test("knows a signed-in customer from the website's own sign-in and database", async () => {
      expect(await isSignedIn(cookie)).toEqual(Exit.succeed(true));
      expect(await isSignedIn(`${cookie}tampered`)).toEqual(
        Exit.succeed(false)
      );
    });

    test("answers the reads that need a host to say it is ordinary", async () => {
      expect(
        await ask(cookie, (client) => client.accountAgentSession())
      ).toEqual(Exit.succeed("signed-in"));
    });

    test("applies the deployment's flag overrides", async () => {
      expect(
        await ask(cookie, (client) => client.acknowledgeSignupReferralNotice())
      ).toMatchObject({
        _tag: "Success",
        value: { result: { status: "acknowledged" } },
      });
    });

    test("releases the website's pooled connections", async () => {
      const before = releases;
      await isSignedIn(cookie);
      expect(releases).toBeGreaterThan(before);
      expect(attachedPools.size).toBe(1);
    });

    test("stops knowing a customer whose session ended", async () => {
      await signOut();
      expect(await isSignedIn(cookie)).toEqual(Exit.succeed(false));
    });
  }
);
