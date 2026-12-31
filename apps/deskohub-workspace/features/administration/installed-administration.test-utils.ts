import { AsyncLocalStorage } from "node:async_hooks";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Redacted } from "effect";
import { HttpRouter } from "effect/http";
import {
  originOf,
  syntheticDatabaseUrl,
} from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import {
  conflictingAmbientConfig,
  requestFixtures,
} from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  apiEnv,
  bindingFor,
} from "@/shared/rpc/preview-frontend-startup.test-utils";

export const administrationHeaders = (defaultPath: string) => {
  const storage = new AsyncLocalStorage<Headers>();
  return {
    read: async () =>
      storage.getStore() ??
      new Headers({ "x-deskohub-administration-path": defaultPath }),
    run: <A>(headers: Headers, run: () => Promise<A>) =>
      storage.run(headers, run),
  };
};

export const serveAdministrationApi = (
  expected: PreviewProofTarget,
  disposables: (() => Promise<void>)[],
  routes: Parameters<typeof previewApiRoutes<never, HttpRouter.HttpRouter>>[1]
) => {
  const server = HttpRouter.toWebHandler(
    previewApiRoutes(
      {
        expected,
        env: apiEnv(expected),
        databaseUrl: Redacted.make(syntheticDatabaseUrl),
      },
      routes
    ),
    { disableLogger: true }
  );
  disposables.push(() => server.dispose());
  return (request: Request) => server.handler(request);
};

export const administrationPreviewFixtures = () => {
  const { openBootSession, disposables } = requestFixtures();
  const openAdministrationPreview = async <
    A extends { readonly answer: (request: Request) => Promise<Response> },
  >(
    target: PreviewProofTarget,
    api: A
  ) => {
    const records = recordsFor(bindingFor(own), bindingFor(sibling));
    const world = bootWorld(target, records);
    world.provider.answer = api.answer;
    const { session, close } = await openBootSession(
      world,
      world.dependencies,
      conflictingAmbientConfig
    );
    return { world, api, session, close, origin: originOf(target) };
  };
  return { disposables, openBootSession, openAdministrationPreview };
};
