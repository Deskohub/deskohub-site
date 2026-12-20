import { expect } from "bun:test";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import { cloudRunRevisionHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  PreviewProbeTransportService,
  preparePreviewRpcTarget,
} from "@deskohub/workspace-cloud-run/preview-probe-exchange";
import {
  BackendUnavailable,
  Caller,
  CallerContext,
  CampaignUnsubscribeRejected,
  CampaignUnsubscribeToken,
  decodeCallerHeaders,
  EmailPreferencesRpcs,
  layerCallerContextClient,
  layerWorkspaceRpcProtocol,
  makeWorkspaceRpcClient,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Redacted } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";

const caller = {
  correlationId: "72823c14-d2de-4a19-94ec-8b70ad590242",
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
} satisfies typeof Caller.Service;

const callerLayer = Layer.succeed(CallerContext)((effect, { headers }) =>
  decodeCallerHeaders(headers).pipe(
    Effect.flatMap((value) => Effect.provideService(effect, Caller, value))
  )
);

type Runtime = Parameters<typeof previewApiRoutes>[0];
type Frontend = Parameters<typeof preparePreviewRpcTarget>[0];

const serve = (runtime: Runtime) => {
  const calls: string[] = [];
  const handlers = EmailPreferencesRpcs.toLayer({
    "EmailPreferences.openPreferences": () =>
      Effect.fail(new CampaignUnsubscribeRejected()),
    "EmailPreferences.unsubscribeOneClick": ({ token }) =>
      Effect.gen(function* () {
        expect(yield* Caller).toEqual(caller);
        calls.push(token);
        return "withdrawn" as const;
      }),
  });
  const routes = previewApiRoutes(runtime, (path) =>
    RpcServer.layerHttp({
      group: EmailPreferencesRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(callerLayer, handlers, WorkspaceRpcSerialization)
      )
    )
  );
  return { calls, ...HttpRouter.toWebHandler(routes, { disableLogger: true }) };
};

type Server = Pick<ReturnType<typeof serve>, "handler">;

export const invokePreviewUnsubscribe = async (
  frontend: Frontend,
  source: Server,
  destination: Server,
  corrupt = false
) => {
  const target = await Effect.runPromise(
    preparePreviewRpcTarget(frontend).pipe(
      Effect.provideService(PreviewProbeTransportService, ({ url, init }) =>
        source.handler(new Request(url, init))
      )
    )
  );
  const protocol = layerWorkspaceRpcProtocol({
    ...target,
    authorization: Effect.succeed(Redacted.make("synthetic")),
    invalidateAuthorization: () => Effect.void,
  }).pipe(Layer.provide(FetchHttpClient.layer));
  const send = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.url).toBe(`${target.url}/rpc/preview`);
      const response = await destination.handler(request);
      if (!corrupt) return response;
      const headers = new Headers(response.headers);
      headers.set(cloudRunRevisionHeader, "wrong-revision");
      return new Response(response.body, { status: response.status, headers });
    },
    { preconnect: () => {} }
  );
  return Effect.runPromise(
    makeWorkspaceRpcClient().pipe(
      Effect.flatMap((client) =>
        client.unsubscribeOneClick({
          token: CampaignUnsubscribeToken.make(
            `synthetic-${frontend.expected.prNumber}`
          ),
        })
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(protocol, layerCallerContextClient(caller))
      ),
      Effect.provideService(FetchHttpClient.Fetch, send),
      Effect.catch((error) => Effect.succeed(error))
    )
  );
};

export const checkPreviewRpcIsolation = async (
  first: { frontend: Frontend; runtime: Runtime },
  second: { frontend: Frontend; runtime: Runtime }
) => {
  const left = serve(first.runtime);
  const right = serve(second.runtime);
  try {
    const pairs = [
      [first, left, right],
      [second, right, left],
    ] as const;
    await Promise.all(
      pairs.map(async ([{ frontend }, own, sibling]) => {
        expect(await invokePreviewUnsubscribe(frontend, own, own)).toBe(
          "withdrawn"
        );
        expect(await invokePreviewUnsubscribe(frontend, own, sibling)).toEqual(
          new BackendUnavailable({ reason: "http-status", status: 503 })
        );
      })
    );
    for (const [{ frontend }, own] of pairs) {
      expect(own.calls).toEqual([`synthetic-${frontend.expected.prNumber}`]);
      expect(await invokePreviewUnsubscribe(frontend, own, own, true)).toEqual(
        new BackendUnavailable({ reason: "protocol", status: 200 })
      );
    }
  } finally {
    await Promise.all([left.dispose(), right.dispose()]);
  }
};
