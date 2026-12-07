import type { DeploymentStage } from "./deployment-stage";

/** The bypass secret outside production, where preview protection applies. */
export const resolveVercelPreviewProtectionBypassSecret = ({
  deploymentEnvironment,
  automationBypassSecret,
}: {
  readonly deploymentEnvironment: DeploymentStage;
  readonly automationBypassSecret: string | undefined;
}) =>
  deploymentEnvironment === "production"
    ? undefined
    : automationBypassSecret || undefined;

/**
 * Lets a link through Vercel preview protection. Without a `bypassSecret`
 * the URL is left as it is.
 */
export const appendVercelPreviewProtectionBypass = (
  url: URL,
  bypassSecret: string | undefined,
  options: { readonly setBypassCookie?: boolean | undefined } = {}
) => {
  if (!bypassSecret) return;

  url.searchParams.set("x-vercel-protection-bypass", bypassSecret);

  if (options.setBypassCookie) {
    url.searchParams.set("x-vercel-set-bypass-cookie", "true");
  }
};
