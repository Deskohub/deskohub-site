import { env } from "@/env";

/** The bypass secret outside production, where preview protection applies. */
export const vercelPreviewProtectionBypassSecret = () =>
  env.VERCEL_ENV === "production"
    ? undefined
    : env.VERCEL_AUTOMATION_BYPASS_SECRET || undefined;

export const appendVercelPreviewProtectionBypass = (
  url: URL,
  options: { readonly setBypassCookie?: boolean } = {}
) => {
  const secret = vercelPreviewProtectionBypassSecret();
  if (!secret) return;

  url.searchParams.set("x-vercel-protection-bypass", secret);

  if (options.setBypassCookie) {
    url.searchParams.set("x-vercel-set-bypass-cookie", "true");
  }
};
