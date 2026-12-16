// The Alchemy state store of one PR's environment stack, for the first
// deploy of its services onto the foundation that deploy just confirmed.
//
// The stage lives in the shared preview state bucket at
// `${previewEnvironmentState.stack}/${environmentId}/` and may hold only the
// foundation's rows, the services' rows and the stage's deploy lease. The
// bucket backend in `preview-first-create-state.ts` confines every request:
//
// - each foundation row must stand `created` at the exact generation the
//   foundation's receipt names, under its own logical ID and FQN, and may be
//   written at most once, at that generation, only to add the downstream
//   edges of the services and grants that depend on it (Alchemy's noop
//   commit of new dependents);
// - each service row and grant row is only created, then replaced at the
//   generation this store last wrote for it;
// - only the held lease is ever deleted.
//
// Stack outputs, other keys, the parent folder, the bucket, its IAM policy
// and other stacks are never touched. Any listing that shows a row this
// store does not account for, and any row write that overlaps a write of
// the same row, conflicts, fails, is refused or ends without a clear answer,
// closes every row write and confirmation for the store's lifetime. Nothing
// is retried here. Errors carry fixed messages only.

import {
  previewEnvironmentState,
  previewInitialServiceDependents,
  previewInitialServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { StateService, StateStoreError } from "alchemy/State/State";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import {
  type FirstCreateChecks,
  type FirstCreateFailure,
  type FirstCreateStateRequest,
  makeFirstCreateState,
  type SettledFirstCreateStateOptions,
} from "./preview-first-create-state";

/** Sends one request; the store builds every URL and option. */
export type PreviewInitialServiceStateRequest = FirstCreateStateRequest;

/**
 * The PR, the token and transport, and the confirmed foundation: exactly
 * every foundation logical ID, each at the generation its receipt names.
 */
export type PreviewInitialServiceStateOptions = SettledFirstCreateStateOptions;

const failureMessages = {
  scope:
    "The preview service state store refused an operation outside its PR's environment stage",
  unreadable: "The preview service state could not be read",
  foreign:
    "The preview environment stage holds an object the service deploy does not own",
  malformed: "The preview service state holds a malformed object",
  changing: "The preview service state changed outside this deploy",
  unwritable: "The preview service state could not be written",
  conflict: "A preview service row changed outside this deploy",
  closed:
    "Preview service row writes are closed after a conflicting or uncertain write",
  undeletable: "The preview service lease could not be released",
} as const satisfies Record<FirstCreateFailure, string>;

/** The fixed message of each failure the store's own errors can carry. */
export const previewInitialServiceStateFailures: Readonly<
  Record<FirstCreateFailure, string>
> = failureMessages;

const initialServiceState = {
  id: "gcs-preview-initial-services",
  userAgent: "Deskohub-Workspace-Preview-Initial-Service-State",
  failures: failureMessages,
  stack: previewEnvironmentState.stack,
  logicalIds: previewInitialServiceLogicalIds,
  settled: previewInitialServiceDependents,
} as const;

/**
 * Alchemy's bucket state for the first service deploy of one PR's
 * environment stack, reached only through `request`. Fails with a fixed
 * `StateStoreError` before any request for an invalid PR number, a token
 * that is not a redacted bearer token, a missing transport, or generations
 * that are not exactly the foundation's logical IDs at canonical
 * generations. The lease is bound to the ambient scope.
 *
 * `ownsPending(logicalId)` holds only while that service or grant row stands
 * at the `creating` generation this store just wrote, under its live,
 * unexpired lease, in a freshly listed stage where every row stands at the
 * generation this store accounts for. It fails for a foundation ID or any ID
 * outside the deploy. `confirmed()` maps every foundation and service
 * logical ID to its generation once each new row stands `created` by this
 * store's own writes, each foundation row was read at its receipt
 * generation, all new dependencies were recorded and nothing failed.
 */
export const makePreviewInitialServiceState = (
  options: PreviewInitialServiceStateOptions
): Effect.Effect<
  StateService & FirstCreateChecks,
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
> => makeFirstCreateState(initialServiceState, options);
