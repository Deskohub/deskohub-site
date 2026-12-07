import { getNexiRequestWorstCaseDuration } from "@deskohub/nexi";
import { getNexiRequestTimeoutMilliseconds } from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-request-timeout";
import { Duration } from "effect";
import { env } from "@/env";

export {
  makeWorkspaceNexiLayer,
  WorkspaceNexiLayer,
} from "@deskohub/workspace-backend/shared/backend/config/nexi.config";
export { getNexiRequestTimeoutMilliseconds };

/** The per-request Nexi timeout of this deployment. */
export const nexiRequestTimeout = Duration.millis(
  getNexiRequestTimeoutMilliseconds(env.VERCEL_ENV)
);

/**
 * The longest a retried Nexi request of this deployment can take when every
 * attempt times out.
 */
export const nexiRequestWorstCaseDuration =
  getNexiRequestWorstCaseDuration(nexiRequestTimeout);
