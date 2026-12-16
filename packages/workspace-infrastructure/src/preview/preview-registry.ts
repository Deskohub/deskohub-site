// The image repository of one PR's on-demand preview environment, as an
// Alchemy declaration for that PR's registry stack. Images must exist before
// the first service rollout and outlive its last revision, so the repository
// lives in its own pre-build stack, never in the service stack.
//
// Its name, location, format and labels derive from the Deskohub repository
// and the PR number alone, so every head of a PR declares the same immutable
// repository and no two PRs share one. Registration is in memory only: it
// holds no provider, credentials or state, and plans and applies nothing.

import * as ArtifactRegistry from "@alchemy.run/gcp/ArtifactRegistry";
import {
  previewEnvironmentResources,
  previewRegistryLogicalId,
  previewRegistryProps,
  previewRegistryStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Alchemy from "alchemy";
import { AdoptPolicy } from "alchemy/AdoptPolicy";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
  registerStackDeclaration,
  type StackRegistration,
} from "../stack-registration";

/** The registry stack's name and stage of one PR. */
export const previewRegistryStage = (prNumber: number) => {
  const { environment_id } = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  return { name: previewRegistryStack, stage: environment_id };
};

/**
 * Declares one PR's image repository at the top level of its registry
 * stack. The stage must be exactly that PR's environment ID and the stack
 * the registry stack, so one PR's state never records another's repository.
 * The repository is never adopted: an existing repository that the stack
 * does not own fails the deploy. An invalid PR number declares nothing.
 */
export const declarePreviewRegistry = Effect.fn("PreviewRegistry.declare")(
  function* (prNumber: number) {
    if (!Number.isSafeInteger(prNumber)) {
      return yield* Effect.die("Invalid preview PR number");
    }
    const { props, state } = yield* Effect.try(() => ({
      props: previewRegistryProps({
        repositoryId: deskohubRepositoryId,
        prNumber,
      }),
      state: previewRegistryStage(prNumber),
    })).pipe(Effect.orDie);
    const stage = yield* Alchemy.Stage;
    const stack = yield* Stack;
    if (
      stage !== state.stage ||
      stack.stage !== stage ||
      stack.name !== state.name
    ) {
      return yield* Effect.die(
        "The preview registry requires its PR's own registry stage"
      );
    }
    // Returning the resource would persist __stack_output__.json alongside
    // the row. The registry stage has no cross-stack outputs or dependants.
    yield* ArtifactRegistry.Repository(previewRegistryLogicalId, props).pipe(
      Effect.provideService(AdoptPolicy, false)
    );
  }
);

/**
 * Registers one PR's image repository into a fresh in-memory stack bound to
 * the PR's registry stack and stage. Resolves to `undefined` for an invalid
 * PR number, any registration failure, or a registration holding anything
 * but the repository. The registration is for offline
 * checks only, never evidence for a writer.
 */
export const registerPreviewRegistry = async (
  prNumber: number
): Promise<StackRegistration | undefined> => {
  if (!Number.isSafeInteger(prNumber)) return undefined;
  let state: ReturnType<typeof previewRegistryStage>;
  try {
    state = previewRegistryStage(prNumber);
  } catch {
    return undefined;
  }
  const { exit, resources } = await registerStackDeclaration(
    declarePreviewRegistry(prNumber).pipe(
      Effect.provideService(Alchemy.Stage, state.stage)
    ),
    state
  );
  const ids = Object.keys(resources);
  return Exit.isSuccess(exit) &&
    ids.length === 1 &&
    ids[0] === previewRegistryLogicalId
    ? resources
    : undefined;
};
