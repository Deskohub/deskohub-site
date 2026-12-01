import {
  appendVercelPreviewProtectionBypass as appendBypass,
  resolveVercelPreviewProtectionBypassSecret,
} from "@deskohub/workspace-domain/shared/deployment/vercel-preview-protection-bypass";
import { Config, Effect, Option } from "effect";
import { deploymentStageConfig } from "../../../../shared/deployment/deployment-stage.config";

/** The bypass secret outside production, where preview protection applies. */
export const vercelPreviewProtectionBypassSecret = Effect.gen(function* () {
  const deploymentEnvironment = yield* deploymentStageConfig;
  const automationBypassSecret = yield* Config.option(
    Config.String("VERCEL_AUTOMATION_BYPASS_SECRET")
  );
  return resolveVercelPreviewProtectionBypassSecret({
    deploymentEnvironment,
    automationBypassSecret: Option.getOrUndefined(automationBypassSecret),
  });
}).pipe(Effect.orDie);

/** Lets a link through the running deployment's preview protection. */
export const withVercelPreviewProtectionBypass = (
  url: URL,
  options: { readonly setBypassCookie?: boolean | undefined } = {}
) =>
  Effect.map(vercelPreviewProtectionBypassSecret, (bypassSecret) => {
    appendBypass(url, bypassSecret, options);
    return url;
  });

/**
 * The bypass secret for a link built outside an Effect, such as a request
 * proxy or a path builder.
 */
export const readVercelPreviewProtectionBypassSecret = () =>
  Effect.runSync(vercelPreviewProtectionBypassSecret);

/** Lets a link built outside an Effect through preview protection. */
export const appendVercelPreviewProtectionBypass = (
  url: URL,
  options: { readonly setBypassCookie?: boolean | undefined } = {}
) => appendBypass(url, readVercelPreviewProtectionBypassSecret(), options);
