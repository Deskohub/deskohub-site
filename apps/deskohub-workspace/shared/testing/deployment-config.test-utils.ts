import { mock } from "bun:test";
import { appendVercelPreviewProtectionBypass as appendBypass } from "@deskohub/workspace-domain/shared/deployment/vercel-preview-protection-bypass";
import { ConfigProvider, Effect } from "effect";
import * as bypass from "@/features/checkout/backend/checkout/vercel-preview-protection-bypass";
import * as selection from "@/features/checkout/backend/payment/payment-provider-selection";

const selectionPath =
  "@/features/checkout/backend/payment/payment-provider-selection";
const bypassPath =
  "@/features/checkout/backend/checkout/vercel-preview-protection-bypass";

let environment: Record<string, string | undefined> = { ...process.env };

/**
 * Sets, or for `undefined` unsets, the variables the payment provider and
 * preview bypass settings read. Effect's environment reader keeps the
 * process environment it first saw, so tests steer these settings here.
 */
export const setDeploymentConfig = (
  values: Record<string, string | undefined>
) => {
  environment = { ...environment, ...values };
};

/** Restores the settings to the process environment. */
export const resetDeploymentConfig = () => {
  environment = { ...process.env };
};

export const withTestDeploymentConfig = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.suspend(() =>
    effect.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(environment))
      )
    )
  );

const bypassSecret = withTestDeploymentConfig(
  bypass.vercelPreviewProtectionBypassSecret
);
const readBypassSecret = () => Effect.runSync(bypassSecret);

mock.module(selectionPath, () => ({
  ...selection,
  paymentProviderSettings: withTestDeploymentConfig(
    selection.paymentProviderSettings
  ),
  checkoutPaymentProviderMode: withTestDeploymentConfig(
    selection.checkoutPaymentProviderMode
  ),
}));

mock.module(bypassPath, () => ({
  ...bypass,
  vercelPreviewProtectionBypassSecret: bypassSecret,
  readVercelPreviewProtectionBypassSecret: readBypassSecret,
  appendVercelPreviewProtectionBypass: (
    url: URL,
    options: { readonly setBypassCookie?: boolean | undefined } = {}
  ) => appendBypass(url, readBypassSecret(), options),
  withVercelPreviewProtectionBypass: (
    url: URL,
    options: { readonly setBypassCookie?: boolean | undefined } = {}
  ) =>
    Effect.map(bypassSecret, (secret) => {
      appendBypass(url, secret, options);
      return url;
    }),
}));
