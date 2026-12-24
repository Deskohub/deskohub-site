import { Effect, Layer } from "effect";
import type { PostHogProjectId } from "../identifiers";
import type { PostHogFeatureFlagSnapshot } from "./contract";
import {
  loadPostHogFeatureFlagDefinitions,
  type PostHogFeatureFlagDefinition,
  PostHogFeatureFlagService,
} from "./definitions";
import type { PostHogFeatureFlagError } from "./errors";
import { renderPostHogFeatureFlagSnapshot } from "./render";
import {
  makeGeneratedFile,
  PostHogFeatureFlagContractFile,
  PostHogFeatureFlagSnapshotFile,
  PostHogFeatureFlagSync,
  type PostHogFeatureFlagSyncResult,
  refreshPostHogFeatureFlagSnapshot,
  runPostHogFeatureFlagSync,
} from "./sync";

interface PostHogFeatureFlagManagementOptions {
  readonly apiKey: string;
  readonly host: URL;
  readonly projectId: PostHogProjectId;
}

interface PostHogFeatureFlagOutputFiles {
  readonly outputFile: string | URL;
  /** Where the definitions snapshot (`PostHogFeatureFlagSnapshot`) goes. */
  readonly snapshotFile: string | URL;
}

export interface GeneratePostHogFeatureFlagContractOptions
  extends PostHogFeatureFlagManagementOptions,
    PostHogFeatureFlagOutputFiles {}

export interface GeneratePostHogFeatureFlagContractFromDefinitionsOptions
  extends PostHogFeatureFlagOutputFiles {
  readonly definitions: readonly PostHogFeatureFlagDefinition[];
}

export interface GeneratePostHogFeatureFlagSnapshotOptions
  extends PostHogFeatureFlagManagementOptions {
  /** The keys of the contract the snapshot belongs to. */
  readonly keys: readonly string[];
  readonly snapshotFile: string | URL;
}

export const generatePostHogFeatureFlagContract = Effect.fn(
  "generatePostHogFeatureFlagContract"
)(
  (
    options: GeneratePostHogFeatureFlagContractOptions
  ): Effect.Effect<PostHogFeatureFlagSyncResult, PostHogFeatureFlagError> => {
    return loadPostHogFeatureFlagDefinitions(options).pipe(
      Effect.flatMap((definitions) =>
        generatePostHogFeatureFlagContractFromDefinitions({
          definitions,
          outputFile: options.outputFile,
          snapshotFile: options.snapshotFile,
        })
      )
    );
  }
);

export const generatePostHogFeatureFlagContractFromDefinitions = Effect.fn(
  "generatePostHogFeatureFlagContractFromDefinitions"
)(
  (
    options: GeneratePostHogFeatureFlagContractFromDefinitionsOptions
  ): Effect.Effect<PostHogFeatureFlagSyncResult, PostHogFeatureFlagError> =>
    runPostHogFeatureFlagSync.pipe(
      Effect.provide(
        featureFlagContractGenerationLayer({
          definitions: Effect.succeed(options.definitions),
          outputFile: options.outputFile,
          snapshotFile: options.snapshotFile,
        })
      )
    )
);

/**
 * Rewrites only the definitions snapshot of an existing contract's `keys`,
 * leaving the contract itself as it is, and returns it.
 */
export const generatePostHogFeatureFlagSnapshot = Effect.fn(
  "generatePostHogFeatureFlagSnapshot"
)(
  function* (options: GeneratePostHogFeatureFlagSnapshotOptions) {
    const snapshotFile = yield* PostHogFeatureFlagSnapshotFile;
    return yield* refreshPostHogFeatureFlagSnapshot({
      definitions: loadPostHogFeatureFlagDefinitions(options),
      keys: options.keys,
      snapshotFile,
    });
  },
  (effect, options) =>
    effect.pipe(
      Effect.provide(PostHogFeatureFlagSnapshotFile.from(options.snapshotFile))
    )
);

/** Writes a snapshot that was read elsewhere, as the refresh would. */
export const writePostHogFeatureFlagSnapshot = ({
  snapshot,
  snapshotFile,
}: {
  readonly snapshot: PostHogFeatureFlagSnapshot;
  readonly snapshotFile: string | URL;
}): Effect.Effect<void, PostHogFeatureFlagError> =>
  renderPostHogFeatureFlagSnapshot(snapshot).pipe(
    Effect.flatMap(makeGeneratedFile(snapshotFile).write)
  );

const featureFlagContractGenerationLayer = ({
  definitions,
  outputFile,
  snapshotFile,
}: PostHogFeatureFlagOutputFiles & {
  readonly definitions: Effect.Effect<
    readonly PostHogFeatureFlagDefinition[],
    PostHogFeatureFlagError
  >;
}) =>
  PostHogFeatureFlagSync.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(PostHogFeatureFlagService, {
          listDefinitions: definitions,
        }),
        PostHogFeatureFlagContractFile.from(outputFile),
        PostHogFeatureFlagSnapshotFile.from(snapshotFile)
      )
    )
  );

export type { PostHogFeatureFlagDefinition } from "./definitions";
export { PostHogFeatureFlagError } from "./errors";
export type { PostHogFeatureFlagSyncResult } from "./sync";
