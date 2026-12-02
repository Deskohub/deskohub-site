import { toPublicUrl } from "@deskohub/workspace-domain/shared/deployment/public-origin";
import { env } from "@/env";

export {
  containerPublicOrigin,
  type PublicOriginSettings,
  toPublicUrl,
  withOrigin,
} from "@deskohub/workspace-domain/shared/deployment/public-origin";

/**
 * A URL of this deployment that clients can reach, resolved like
 * `new URL(input, base)` from a request's URL.
 */
export const publicUrl = (input: string | URL, base?: string | URL): URL =>
  toPublicUrl(new URL(input, base), env);
