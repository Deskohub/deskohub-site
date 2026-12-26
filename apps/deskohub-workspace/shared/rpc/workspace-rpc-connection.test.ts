import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { BackendUnavailable } from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Result } from "effect";
import { AnalyticsConsentUnavailable } from "@/features/legal/backend/analytics-consent-ledger";
import { readAccountAnalyticsPreference } from "@/features/legal/backend/legal-transport.server";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";
import { suppliedWorkspaceRpcClient } from "@/shared/testing/workspace-rpc-client.test-utils";

type SuppliedClient = Parameters<typeof suppliedWorkspaceRpcClient>[0];

const readPreference = (client: SuppliedClient) =>
  Effect.runPromise(
    Effect.result(readAccountAnalyticsPreference("en-US")).pipe(
      Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
      Effect.provide(
        Layer.merge(
          suppliedWorkspaceRpcClient(client),
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              VERCEL_ENV: "production",
              WORKSPACE_LEGAL_TRANSPORT: "rpc",
            })
          )
        )
      )
    )
  );

test("a website call reads its answer from the supplied client", async () => {
  const preference = { status: "available", granted: true } as const;

  expect(
    await readPreference({
      analyticsPreference: () => Effect.succeed(preference),
    })
  ).toEqual(Result.succeed(preference));
});

test("a supplied client's failure takes the live call's failure path", async () => {
  const lost = new BackendUnavailable({ reason: "transport" });

  expect(
    await readPreference({ analyticsPreference: () => Effect.fail(lost) })
  ).toEqual(Result.fail(new AnalyticsConsentUnavailable({ cause: lost })));
});

test("a supplied client that lacks the method is a protocol failure", async () => {
  expect(await readPreference({})).toEqual(
    Result.fail(
      new AnalyticsConsentUnavailable({
        cause: new BackendUnavailable({ reason: "protocol" }),
      })
    )
  );
});
