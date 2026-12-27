// The Alchemy state store of one PR's environment stack, for the first
// deploy of its foundation: the service accounts, queues, database and settings
// secrets and their direct grants that must exist before any service.
//
// The stage lives in the shared preview state bucket at
// `${previewEnvironmentState.stack}/${environmentId}/` and may hold only the
// foundation's rows and the stage's deploy lease. The create-only bucket
// backend in `preview-first-create-state.ts` confines every request: each
// row is only created, then replaced at the generation this store last
// wrote for it; only the held lease is ever deleted; stack outputs, other
// keys, the parent folder, the bucket, its IAM policy and other stacks are
// never touched. Writes of distinct rows may run together. Any row write
// that overlaps a write of the same row, conflicts, fails, is refused or
// ends without a clear answer closes every row write and confirmation for
// the store's lifetime, and nothing is retried here. Errors carry fixed
// messages only.

import {
  previewEnvironmentState,
  previewFoundationLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { StateService, StateStoreError } from "alchemy/State/State";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import {
  type FirstCreateChecks,
  type FirstCreateFailure,
  type FirstCreateStateOptions,
  type FirstCreateStateRequest,
  makeFirstCreateState,
} from "./preview-first-create-state";

/** Sends one request; the store builds every URL and option. */
export type PreviewFoundationStateRequest = FirstCreateStateRequest;

export type PreviewFoundationStateOptions = FirstCreateStateOptions;

const failureMessages = {
  scope:
    "The preview foundation state store refused an operation outside its PR's environment stage",
  unreadable: "The preview foundation state could not be read",
  foreign:
    "The preview environment stage holds an object the foundation does not own",
  malformed: "The preview foundation state holds a malformed object",
  changing: "The preview foundation state changed while it was read",
  unwritable: "The preview foundation state could not be written",
  conflict: "A preview foundation row changed outside this deploy",
  closed:
    "Preview foundation row writes are closed after a conflicting or uncertain write",
  undeletable: "The preview foundation lease could not be released",
} as const satisfies Record<FirstCreateFailure, string>;

/** The fixed message of each failure the store's own errors can carry. */
export const previewFoundationStateFailures: Readonly<
  Record<FirstCreateFailure, string>
> = failureMessages;

const foundationState = {
  id: "gcs-preview-foundation",
  userAgent: "Deskohub-Workspace-Preview-Foundation-State",
  failures: failureMessages,
  stack: previewEnvironmentState.stack,
  logicalIds: previewFoundationLogicalIds,
} as const;

/**
 * Alchemy's bucket state for the foundation of one PR's environment stack,
 * reached only through `request`. Fails with a fixed `StateStoreError` for
 * an invalid PR number, a token that is not a redacted bearer token, or a
 * missing transport, before any request. The lease is bound to the ambient
 * scope.
 *
 * `ownsPending(logicalId)` holds only while that foundation row stands at
 * the `creating` generation this store just wrote, under its live lease, in
 * a freshly listed stage that holds nothing this store does not account
 * for. It fails for an ID outside the foundation. `confirmed()` maps every
 * foundation logical ID to its generation once each stands `created` by this
 * store's own writes and no write failed.
 */
export const makePreviewFoundationState = (
  options: PreviewFoundationStateOptions
): Effect.Effect<
  StateService & FirstCreateChecks,
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
> => makeFirstCreateState(foundationState, options);
