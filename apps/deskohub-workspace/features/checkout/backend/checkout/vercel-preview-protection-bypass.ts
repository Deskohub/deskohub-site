import {
  appendVercelPreviewProtectionBypass as appendBypass,
  resolveVercelPreviewProtectionBypassSecret,
} from "@deskohub/workspace-domain/shared/deployment/vercel-preview-protection-bypass";
import { env } from "@/env";

/** The bypass secret outside production, where preview protection applies. */
export const vercelPreviewProtectionBypassSecret = () =>
  resolveVercelPreviewProtectionBypassSecret({
    deploymentEnvironment: env.VERCEL_ENV,
    automationBypassSecret: env.VERCEL_AUTOMATION_BYPASS_SECRET,
  });

/** Lets a link through the running deployment's preview protection. */
export const appendVercelPreviewProtectionBypass = (
  url: URL,
  options: { readonly setBypassCookie?: boolean } = {}
) => appendBypass(url, vercelPreviewProtectionBypassSecret(), options);
