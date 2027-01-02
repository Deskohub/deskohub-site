import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { QueuePublisher } from "../../shared/backend/queue/queue-publisher";
import { HostFeatureFlagSources } from "../feature-flags/backend/host-feature-flag-sources";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";

/** The process services shared by the customer API and its nested handlers. */
export type CustomerContainerServices =
  | WorkspaceDatabase
  | WorkspaceDatabaseAdvisoryLock
  | QueuePublisher
  | HostFeatureFlagSources
  | ReviewAccounts;

// A full startup context would also capture request middleware, configuration
// and per-request providers that must come from the serving handler.
export const customerContainerServices = Effect.map(
  Effect.context<CustomerContainerServices>(),
  (context) =>
    Layer.succeedContext(
      context.pipe(
        Context.pick(
          WorkspaceDatabase,
          WorkspaceDatabaseAdvisoryLock,
          QueuePublisher,
          HostFeatureFlagSources,
          ReviewAccounts
        )
      )
    )
);
