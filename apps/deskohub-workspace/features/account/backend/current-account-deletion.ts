import { requestAccountDeletion } from "@deskohub/workspace-backend/features/account/backend/current-account-deletion";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";

export type {
  CustomerAccountDeletionOutcome,
  CustomerAccountDeletionResult,
} from "@deskohub/workspace-backend/features/account/backend/current-account-deletion";

/** Deletes the current request's account through Better Auth. */
export const requestCurrentAccountDeletion = requestAccountDeletion(
  currentRequestHeaders
);
