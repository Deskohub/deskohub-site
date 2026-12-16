// Only the new enqueue grants and their downstream links on the queues
// and runtime accounts may extend the just-confirmed service stage.
import {
  previewEnvironmentState,
  previewPublishingDependents,
  previewPublishingLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { StateService, StateStoreError } from "alchemy/State/State";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import {
  type FirstCreateChecks,
  type FirstCreateFailure,
  makeFirstCreateState,
  type SettledFirstCreateStateOptions,
} from "./preview-first-create-state";

const failureMessages = {
  scope:
    "The preview publishing state store refused an operation outside its PR's environment stage",
  unreadable: "The preview publishing state could not be read",
  foreign:
    "The preview environment stage holds an object the publishing deploy does not own",
  malformed: "The preview publishing state holds a malformed object",
  changing: "The preview publishing state changed outside this deploy",
  unwritable: "The preview publishing state could not be written",
  conflict: "A preview publishing row changed outside this deploy",
  closed:
    "Preview publishing row writes are closed after a conflicting or uncertain write",
  undeletable: "The preview publishing lease could not be released",
} as const satisfies Record<FirstCreateFailure, string>;

/** The fixed message of each failure the store's own errors can carry. */
export const previewPublishingStateFailures: Readonly<
  Record<FirstCreateFailure, string>
> = failureMessages;

const publishingState = {
  id: "gcs-preview-publishing",
  userAgent: "Deskohub-Workspace-Preview-Publishing-State",
  failures: failureMessages,
  stack: previewEnvironmentState.stack,
  logicalIds: previewPublishingLogicalIds,
  settled: previewPublishingDependents,
} as const;

/**
 * Alchemy's bucket state for the first publishing deploy of one PR's
 * environment stack, reached only through `request`. Fails with a fixed
 * `StateStoreError` before any request for an invalid PR number, a token
 * that is not a redacted bearer token, a missing transport, or generations
 * that are not exactly the foundation and initial service logical IDs at
 * canonical generations. The lease is bound to the ambient scope.
 *
 * `ownsPending(logicalId)` holds only while that enqueue grant row stands at
 * the `creating` generation this store just wrote, under its live, unexpired
 * lease, in a freshly listed stage where every row stands at the generation
 * this store accounts for. It fails for any settled ID or any ID outside the
 * deploy. `confirmed()` maps every settled and grant logical ID to its
 * generation once each grant row stands `created` by this store's own
 * writes, each settled row was read at its receipt generation, every queue
 * and runtime account recorded exactly its new grants and nothing failed.
 */
export const makePreviewPublishingState = (
  options: SettledFirstCreateStateOptions
): Effect.Effect<
  StateService & FirstCreateChecks,
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
> => makeFirstCreateState(publishingState, options);
