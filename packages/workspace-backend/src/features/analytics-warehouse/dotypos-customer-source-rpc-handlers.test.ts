import { expect, test } from "bun:test";
import { DotyposCustomerSourceUnavailable } from "@deskohub/workspace-rpc/analytics-warehouse";
import { ConfigProvider, Effect, Exit } from "effect";
import { serveDotyposCustomerSource } from "./dotypos-customer-source";

test("answers DotyposCustomerSourceUnavailable when its configuration is missing", async () => {
  const exit = await Effect.runPromiseExit(
    serveDotyposCustomerSource({}).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ WORKSPACE_DEPLOYMENT_STAGE: "production" })
      )
    )
  );

  expect(exit).toEqual(Exit.fail(new DotyposCustomerSourceUnavailable()));
});
