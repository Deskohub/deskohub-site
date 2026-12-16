// The Alchemy state store of one PR's registry stack, for its first deploy.
//
// The stage lives in the shared preview state bucket at
// `${previewRegistryStack}/${environmentId}/` and may hold only the image
// repository's row and the stage's deploy lease. The create-only bucket
// backend in `preview-first-create-state.ts` confines every request: the row
// is only created, then replaced at the generation this store last wrote;
// only the held lease is ever deleted; stack outputs, siblings, the parent
// folder, the bucket, its IAM policy and other stacks are never touched. A
// row write that conflicts, fails or ends without a clear answer closes row
// writes for the store's lifetime, and nothing is retried here. Errors carry
// fixed messages only.

import {
  previewRegistryLogicalId,
  previewRegistryStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { StateService, StateStoreError } from "alchemy/State/State";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import {
  type FirstCreateFailure,
  type FirstCreateStateOptions,
  type FirstCreateStateRequest,
  makeFirstCreateState,
} from "./preview-first-create-state";

/** Sends one request; the store builds every URL and option. */
export type PreviewRegistryStateRequest = FirstCreateStateRequest;

export type PreviewRegistryStateOptions = FirstCreateStateOptions;

const failureMessages = {
  scope:
    "The preview registry state store refused an operation outside its PR's registry stage",
  unreadable: "The preview registry state could not be read",
  foreign: "The preview registry stage holds an object its stack does not own",
  malformed: "The preview registry state holds a malformed object",
  changing: "The preview registry state changed while it was read",
  unwritable: "The preview registry state could not be written",
  conflict: "The preview registry row changed outside this deploy",
  closed:
    "Preview registry row writes are closed after a conflicting or uncertain write",
  undeletable: "The preview registry lease could not be released",
} as const satisfies Record<FirstCreateFailure, string>;

/** The fixed message of each failure the store's own errors can carry. */
export const previewRegistryStateFailures: Readonly<
  Record<FirstCreateFailure, string>
> = failureMessages;

const registryState = {
  id: "gcs-preview-registry",
  userAgent: "Deskohub-Workspace-Preview-Registry-State",
  failures: failureMessages,
  stack: previewRegistryStack,
  logicalIds: [previewRegistryLogicalId],
} as const;

/**
 * Alchemy's bucket state for one PR's registry stack, reached only through
 * `request`. Fails with a fixed `StateStoreError` for an invalid PR number,
 * a token that is not a redacted bearer token, or a missing transport,
 * before any request. The lease is bound to the ambient scope.
 */
export const makePreviewRegistryState = (
  options: PreviewRegistryStateOptions
): Effect.Effect<
  StateService & {
    readonly ownsPending: Effect.Effect<boolean, StateStoreError>;
    readonly confirmed: () => string | undefined;
  },
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
> =>
  makeFirstCreateState(registryState, options).pipe(
    Effect.map(({ ownsPending, confirmed, ...service }) => ({
      ...service,
      ownsPending: ownsPending(previewRegistryLogicalId),
      confirmed: () => confirmed()?.[previewRegistryLogicalId],
    }))
  );
