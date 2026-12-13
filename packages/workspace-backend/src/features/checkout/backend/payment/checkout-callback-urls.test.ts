import { expect, test } from "bun:test";
import { nativeApp } from "@deskohub/workspace-domain/features/account/native-app";
import { ConfigProvider, Effect, Exit } from "effect";
import {
  checkoutWebhooksOrigin,
  makeCheckoutCallbackUrls,
} from "./checkout-callback-urls";

const origin = "https://workspace.example.test";

test("adds the preview bypass to Nexi callbacks and status links only", () => {
  const urls = makeCheckoutCallbackUrls({ origin, bypassSecret: "synthetic" });
  expect(urls.notificationUrl("nexi")).toBe(
    `${origin}/api/preview-payments/nexi?x-vercel-protection-bypass=synthetic`
  );
  expect(urls.notificationUrl("mock")).toBe(
    `${origin}/api/preview-payments/mock-payment`
  );
  expect(
    urls.payReturnUrl("cs-CZ", "order-1", "nexi", "cancelled", "native-app")
  ).toBe(
    `${origin}/cs-CZ/checkout/pay/return/order-1?outcome=cancelled&passReturnTarget=native-app&x-vercel-protection-bypass=synthetic`
  );
  expect(
    urls.reservationStatusPath({
      locale: "en-US",
      orderId: "order-1",
      outcome: "success",
      setBypassCookie: true,
    })
  ).toBe(
    "/en-US/reservation/status/order-1?outcome=success&x-vercel-protection-bypass=synthetic&x-vercel-set-bypass-cookie=true"
  );
});

test("omits the bypass and an unknown outcome outside preview", () => {
  const urls = makeCheckoutCallbackUrls({ origin });
  expect(urls.payReturnUrl("cs-CZ", "order-1", "nexi")).toBe(
    `${origin}/cs-CZ/checkout/pay/return/order-1`
  );
  expect(
    urls.reservationStatusPath({
      locale: "cs-CZ",
      orderId: "order-1",
      outcome: "unknown",
    })
  ).toBe("/cs-CZ/reservation/status/order-1");
});

test("returns an app checkout's pass purchase to its status screen", () => {
  const urls = makeCheckoutCallbackUrls({ origin, bypassSecret: "synthetic" });
  expect(urls.passPurchaseReturnDestination("native-app", "order-1")).toBe(
    `${nativeApp.scheme}://passes/purchases/order-1?after=payment`
  );
  expect(urls.passPurchaseReturnDestination("web-app", "order-1")).toBe(
    `${origin}/app/passes/purchases/order-1?after=payment&x-vercel-protection-bypass=synthetic&x-vercel-set-bypass-cookie=true`
  );
});

test("sends provider notifications to the webhooks service when it has an origin", () => {
  const webhooksOrigin = "https://webhooks.workspace.example.test";
  const urls = makeCheckoutCallbackUrls({
    origin,
    bypassSecret: "synthetic",
    webhooksOrigin,
  });
  expect(urls.notificationUrl("nexi")).toBe(`${webhooksOrigin}/webhooks/nexi`);
  expect(urls.notificationUrl("mock")).toBe(
    `${webhooksOrigin}/webhooks/mock-payment`
  );
  expect(urls.payReturnUrl("cs-CZ", "order-1", "nexi")).toBe(
    `${origin}/cs-CZ/checkout/pay/return/order-1?x-vercel-protection-bypass=synthetic`
  );
});

const readWebhooksOrigin = (environment: Record<string, string>) =>
  Effect.runPromiseExit(
    checkoutWebhooksOrigin.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(environment))
      )
    )
  );

test("reads the webhooks service's origin, counting an empty setting as unset", async () => {
  expect(await readWebhooksOrigin({})).toEqual(Exit.succeed(undefined));
  expect(await readWebhooksOrigin({ WORKSPACE_WEBHOOKS_ORIGIN: "" })).toEqual(
    Exit.succeed(undefined)
  );
  expect(
    await readWebhooksOrigin({
      WORKSPACE_WEBHOOKS_ORIGIN: "https://webhooks.workspace.example.test",
    })
  ).toEqual(Exit.succeed("https://webhooks.workspace.example.test"));
  expect(
    Exit.isFailure(
      await readWebhooksOrigin({
        WORKSPACE_WEBHOOKS_ORIGIN: "http://webhooks.workspace.example.test",
      })
    )
  ).toBe(true);
});
