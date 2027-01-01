import { afterAll, afterEach, expect, spyOn } from "bun:test";
import { ConfigProvider, Effect, Exit, Layer, Scope } from "effect";
import { previewFrontendBootstrap } from "./preview-frontend-bootstrap";
import type { bootWorld } from "./preview-frontend-bootstrap.test-utils";
import {
  type PreviewFrontendSession,
  previewFrontendSession,
} from "./preview-frontend-session";
import type { frontendWorld } from "./preview-frontend-session.test-utils";

export const conflictingAmbientConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    VERCEL_ENV: "production",
    WORKSPACE_DEPLOYMENT_STAGE: "production",
    WORKSPACE_CUSTOMER_API_TRANSPORT: "local",
    WORKSPACE_AUTH_TRANSPORT: "local",
    WORKSPACE_API_ORIGIN: "https://wrong-ambient.example.test",
    VERCEL_URL: "wrong-git-branch.vercel.app",
    VERCEL_DEPLOYMENT_ID: "dpl_WrongAmbient",
    VERCEL_GIT_COMMIT_SHA: "f".repeat(40),
    VERCEL_GIT_COMMIT_REF: "wrong/ambient-branch",
    DATABASE_URL: "not-a-valid-database-url",
  })
);

// The tests can close a session while a handler is still running.
const openSession = async <E>(
  startup: Effect.Effect<PreviewFrontendSession, E, Scope.Scope>
) => {
  const scope = Scope.makeUnsafe();
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  try {
    const session = await Effect.runPromise(
      startup.pipe(Effect.provideService(Scope.Scope, scope))
    );
    return { session, close };
  } catch (error) {
    await close();
    throw error;
  }
};

export const openScopedSession = (world: ReturnType<typeof frontendWorld>) =>
  openSession(previewFrontendSession(world.input, world.dependencies));

export const requestFixtures = () => {
  const disposables: (() => Promise<void>)[] = [];
  const untrustedFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        throw new Error("ambient fetch");
      },
      { preconnect: () => {} }
    )
  );

  afterAll(() => {
    untrustedFetch.mockRestore();
  });
  afterEach(async () => {
    await Promise.all(disposables.splice(0).map((dispose) => dispose()));
    expect(untrustedFetch).not.toHaveBeenCalled();
  });

  const openBootSession = async (
    world: ReturnType<typeof bootWorld>,
    dependencies: Parameters<
      typeof previewFrontendBootstrap
    >[1] = world.dependencies,
    configuration: Layer.Layer<never> = Layer.empty
  ) => {
    try {
      const fixture = await openSession(
        previewFrontendBootstrap(world.input, dependencies).pipe(
          Effect.provide(configuration)
        )
      );
      disposables.push(async () => {
        await fixture.close();
        await world.dispose();
      });
      return fixture;
    } catch (error) {
      await world.dispose();
      throw error;
    }
  };
  return { disposables, openBootSession };
};

/** Hold both simulated requests until they are inside the two host scopes. */
export const makeGate = () => {
  const both = Promise.withResolvers<void>();
  let arrived = 0;
  return () => {
    arrived += 1;
    if (arrived === 2) both.resolve();
    return both.promise;
  };
};
