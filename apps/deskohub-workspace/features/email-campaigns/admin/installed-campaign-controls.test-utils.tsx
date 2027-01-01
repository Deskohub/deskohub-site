import { previewServiceOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import { openScopedSession } from "@/shared/rpc/preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";

export type InstalledPreviewFixture = {
  readonly origin: string;
  readonly close: () => Promise<void>;
  readonly run: <A>(path: string, work: () => Promise<A>) => Promise<A>;
  readonly runAfterClose: <A>(
    path: string,
    work: () => Promise<A>
  ) => Promise<A>;
  readonly runInStaleContinuation: <A>(
    path: string,
    work: () => Promise<A>
  ) => Promise<A>;
};

export const createInstalledPreviewScope = () => {
  const disposables: (() => Promise<void>)[] = [];

  const open = async (): Promise<InstalledPreviewFixture> => {
    const world = frontendWorld(own);
    const fixture = await openScopedSession(world);
    const origin = originOf(own);
    disposables.push(async () => {
      await fixture.close();
      await world.dispose();
    });

    async function run<A>(path: string, work: () => Promise<A>): Promise<A> {
      const pending = runWithPreviewFrontendRequest(
        fixture.session,
        new Request(`${origin}${path}`),
        work
      );
      if (pending === undefined) {
        throw new Error("Expected installed preview request scope to open");
      }
      return await pending;
    }

    async function runAfterClose<A>(
      path: string,
      work: () => Promise<A>
    ): Promise<A> {
      return run(path, async () => {
        await fixture.close();
        return await work();
      });
    }

    async function runInStaleContinuation<A>(
      path: string,
      work: () => Promise<A>
    ): Promise<A> {
      const trigger = Promise.withResolvers<void>();
      let continuation: Promise<A> | undefined;
      await run(path, async () => {
        continuation = trigger.promise.then(() => work());
      });
      trigger.resolve();
      if (continuation === undefined) {
        throw new Error("Expected stale preview continuation to be scheduled");
      }
      return await continuation;
    }

    return {
      origin,
      close: fixture.close,
      run,
      runAfterClose,
      runInStaleContinuation,
    };
  };

  const dispose = async () => {
    await Promise.all(disposables.splice(0).map((clean) => clean()));
  };

  return { open, dispose };
};

export async function withManualPreviewEnv<A>(
  work: () => Promise<A>
): Promise<A> {
  const previousVercelEnv = process.env.VERCEL_ENV;
  const previousStage = process.env.WORKSPACE_DEPLOYMENT_STAGE;
  const previousApiOrigin = process.env.WORKSPACE_API_ORIGIN;
  process.env.VERCEL_ENV = "preview";
  process.env.WORKSPACE_DEPLOYMENT_STAGE = "preview";
  process.env.WORKSPACE_API_ORIGIN = previewServiceOrigin("api");
  try {
    return await work();
  } finally {
    if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousVercelEnv;
    if (previousStage === undefined)
      delete process.env.WORKSPACE_DEPLOYMENT_STAGE;
    else process.env.WORKSPACE_DEPLOYMENT_STAGE = previousStage;
    if (previousApiOrigin === undefined)
      delete process.env.WORKSPACE_API_ORIGIN;
    else process.env.WORKSPACE_API_ORIGIN = previousApiOrigin;
  }
}
