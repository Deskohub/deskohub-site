import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { discountAdminMutationSchema } from "@deskohub/workspace-domain/features/discounts/admin/contracts";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { cacheInvalidationTopic } from "../../shared/frontend-invalidation-queue";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import { DiscountCacheInvalidationSettlement } from "../discounts/admin/discount-cache-invalidation-settlement";
import { DiscountMutationSettlement } from "../discounts/admin/discount-operations.service";

test("the admin API's discount settlement creates a cache-invalidation task", async () => {
  const taskRequests: string[] = [];
  const fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("computeMetadata"))
        return Response.json({ access_token: "test-token", expires_in: 3600 });
      taskRequests.push(url);
      return Response.json({});
    },
    { preconnect: globalThis.fetch.preconnect }
  );

  await Effect.runPromise(
    Effect.flatMap(DiscountMutationSettlement, (settlement) =>
      settlement.start(
        Schema.decodeSync(discountAdminMutationSchema)({
          kind: "delete-discount",
          id: "01980000-0000-7000-8000-000000000003",
        })
      )
    ).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provide(
        DiscountCacheInvalidationSettlement.pipe(
          Layer.provide(StandaloneBackendHost),
          Layer.provideMerge(
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({
                WORKSPACE_TASKS_PROJECT_ID: "deskohub-test",
                WORKSPACE_TASKS_LOCATION: "europe-west3",
                WORKSPACE_TASKS_AUDIENCE: "https://worker.example.test",
                WORKSPACE_TASKS_INVOKER_EMAIL: testEmailAddress(
                  "discount-settlement-invoker"
                ),
              })
            )
          )
        )
      )
    )
  );

  expect(taskRequests).toHaveLength(1);
  expect(taskRequests[0]).toContain(`/queues/${cacheInvalidationTopic}/tasks`);
});
