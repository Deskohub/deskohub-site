import {
  generatePostHogFeatureFlagContract,
  generatePostHogFeatureFlagContractFromDefinitions,
  generatePostHogFeatureFlagSnapshot,
  PostHogFeatureFlagError,
  type PostHogFeatureFlagSyncResult,
  writePostHogFeatureFlagSnapshot,
} from "@deskohub/analytics-posthog/feature-flags/codegen";
import {
  listPostHogFeatureFlagDefinitions,
  postHogFeatureFlagFailureLogFields,
} from "@deskohub/analytics-posthog/feature-flags/management";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { featureFlagSnapshotMaxAge } from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-classification";
import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { postHogFeatureFlagSnapshot } from "@deskohub/workspace-domain/features/feature-flags/generated/flag-snapshot";
import { Console, Duration, Effect, Option, Schema } from "effect";
import { runStandaloneWorkspaceEffect } from "@/shared/backend/standalone-workspace-effect";
import { releaseFeatureFlagSnapshotMarker } from "./release-feature-flag-snapshot";

const outputFile = new URL(
  "../../../packages/workspace-domain/src/features/feature-flags/generated/contract.ts",
  import.meta.url
);
const snapshotFile = new URL(
  "../../../packages/workspace-domain/src/features/feature-flags/generated/flag-snapshot.ts",
  import.meta.url
);
const workspacePostHogProjectId = PostHogProjectId.make("204184");

const PostHogFeatureFlagGenerationEnv = Schema.Struct({
  POSTHOG_API_KEY: Schema.NonEmptyString,
  POSTHOG_API_HOST: Schema.URLFromString,
  POSTHOG_PROJECT_ID: PostHogProjectId,
});

const loadPostHogFeatureFlagGenerationEnv = (
  environment: Readonly<Record<string, string | undefined>> = process.env
) =>
  Schema.decodeUnknownEffect(PostHogFeatureFlagGenerationEnv)({
    POSTHOG_API_KEY: environment.POSTHOG_API_KEY,
    POSTHOG_API_HOST: environment.POSTHOG_API_HOST,
    POSTHOG_PROJECT_ID: environment.POSTHOG_PROJECT_ID,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new PostHogFeatureFlagError({
          message:
            "Invalid Workspace PostHog feature flag generation environment.",
          cause,
        })
    )
  );

const syncPostHogFeatureFlags = Effect.fn(function* () {
  const env = yield* loadPostHogFeatureFlagGenerationEnv();
  const result = yield* generatePostHogFeatureFlagContract({
    apiKey: env.POSTHOG_API_KEY,
    host: env.POSTHOG_API_HOST,
    outputFile,
    projectId: env.POSTHOG_PROJECT_ID,
    snapshotFile,
  });

  yield* Effect.logInfo("Workspace PostHog feature flags synchronized", {
    flagCount: result.flagCount,
    status: result.status,
  });

  return result;
});

interface RefreshPostHogFeatureFlagSnapshotOptions {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly keys: readonly string[];
  readonly snapshotFile: string | URL;
}

/**
 * Refreshes the committed contract's definitions snapshot during a Vercel
 * build, so a deployment's snapshot is as fresh as the deployment. Outside
 * Vercel it leaves the committed snapshot alone, and any failure keeps it:
 * the build never depends on the management API. A refreshed snapshot is also
 * logged, for the backend release that follows the website's production build.
 */
export const refreshPostHogFeatureFlagSnapshotForBuild = Effect.fn(function* ({
  environment,
  keys,
  snapshotFile,
}: RefreshPostHogFeatureFlagSnapshotOptions) {
  if (!environment.VERCEL) {
    yield* Effect.logInfo(
      "Kept the committed PostHog feature flag snapshot outside a Vercel build"
    );
    return;
  }

  yield* loadPostHogFeatureFlagGenerationEnv(environment).pipe(
    Effect.flatMap((env) =>
      generatePostHogFeatureFlagSnapshot({
        apiKey: env.POSTHOG_API_KEY,
        host: env.POSTHOG_API_HOST,
        keys,
        projectId: env.POSTHOG_PROJECT_ID,
        snapshotFile,
      })
    ),
    Effect.tap(() =>
      Effect.logInfo("Workspace PostHog feature flag snapshot refreshed", {
        flagCount: keys.length,
      })
    ),
    Effect.flatMap((snapshot) =>
      Console.log(
        `${releaseFeatureFlagSnapshotMarker} ${JSON.stringify(snapshot)}`
      )
    ),
    Effect.catch((error) =>
      Effect.logWarning(
        "Kept the committed PostHog feature flag snapshot after a failed refresh",
        postHogFeatureFlagFailureLogFields(error)
      )
    )
  );
});

interface ApplyReleaseFeatureFlagSnapshotOptions {
  /** The snapshot the release's website build logged; empty when it had none. */
  readonly handedOver: string | undefined;
  readonly committed: { readonly generatedAt: string };
  readonly keys: readonly string[];
  readonly snapshotFile: string | URL;
}

/**
 * Gives the backend release the snapshot its website build read from PostHog.
 * Without a usable one it keeps the committed snapshot and warns, and the
 * release goes on: the runtime ignores a snapshot past its age limit. Until
 * then, a feature switched off after the read can still open for a process
 * that starts during an outage, as with every snapshot.
 */
export const applyReleaseFeatureFlagSnapshot = Effect.fn(function* ({
  committed,
  handedOver,
  keys,
  snapshotFile,
}: ApplyReleaseFeatureFlagSnapshotOptions) {
  const snapshot = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        generatedAt: Schema.String.check(
          Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)))
        ),
        constantValues: Schema.Record(
          Schema.Literals(keys),
          Schema.NullOr(Schema.Boolean)
        ),
      })
    )
  )(handedOver).pipe(Effect.option);

  if (Option.isSome(snapshot)) {
    yield* writePostHogFeatureFlagSnapshot({
      snapshot: snapshot.value,
      snapshotFile,
    });
    yield* Effect.logInfo(
      "The backend release carries the website build's feature flag snapshot",
      { generatedAt: snapshot.value.generatedAt }
    );
    return;
  }

  const usableUntil = new Date(
    Date.parse(committed.generatedAt) +
      Duration.toMillis(featureFlagSnapshotMaxAge)
  ).toISOString();
  yield* Console.log(
    `::warning title=Backend released without fresh feature flags::The website build handed over no feature flags read from PostHog, so this backend carries the committed ones from ${committed.generatedAt}. From ${usableUntil}, a backend that starts while PostHog is unreachable closes the features behind them. Run this workflow again from main once PostHog answers.`
  );
});

const PostHogCliProject = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
});

const PostHogCliFeatureFlagSummary = Schema.Struct({
  id: Schema.Int,
  key: Schema.String,
});

const PostHogCliFeatureFlagPage = Schema.Struct({
  count: Schema.Int,
  results: Schema.Array(PostHogCliFeatureFlagSummary),
});

const PostHogCliFeatureFlagDefinition = Schema.Struct({
  id: Schema.Int,
  key: Schema.String,
  filters: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  active: Schema.optionalKey(Schema.Boolean),
  archived: Schema.optionalKey(Schema.Boolean),
  deleted: Schema.optionalKey(Schema.Boolean),
  ensure_experience_continuity: Schema.optionalKey(
    Schema.Union([Schema.Boolean, Schema.Null])
  ),
});

const PostHogFeatureFlagCliEnv = Schema.Struct({
  POSTHOG_PROJECT_ID: PostHogProjectId,
});

const loadPostHogFeatureFlagCliEnv = () =>
  Schema.decodeUnknownEffect(PostHogFeatureFlagCliEnv)({
    POSTHOG_PROJECT_ID: process.env.POSTHOG_PROJECT_ID,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new PostHogFeatureFlagError({
          message: "Invalid Workspace PostHog feature flag CLI environment.",
          cause,
        })
    )
  );

export type PostHogCliInput = {
  readonly "project-get": { readonly id: PostHogProjectId };
  readonly "feature-flag-get-all": {
    readonly limit: number;
    readonly offset: number;
  };
  readonly "feature-flag-get-definition": { readonly id: number };
};

export type PostHogCliOperation = keyof PostHogCliInput;

export type ReadPostHogCliJson = <Operation extends PostHogCliOperation>(
  operation: Operation,
  input: PostHogCliInput[Operation]
) => Effect.Effect<unknown, PostHogFeatureFlagError>;

const readPostHogCliJson: ReadPostHogCliJson = (operation, input) =>
  Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn(
        [
          "posthog-cli",
          "api",
          "call",
          "--json",
          operation,
          JSON.stringify(input),
        ],
        { stderr: "pipe", stdout: "pipe" }
      );
      const [stdout, _stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      if (exitCode !== 0) {
        throw new Error(`PostHog CLI exited with status ${exitCode}.`);
      }

      const output: unknown = JSON.parse(stdout);
      return output;
    },
    catch: () =>
      new PostHogFeatureFlagError({
        message: `Could not read PostHog ${operation} data through the CLI.`,
      }),
  });

const loadPostHogCliProject = (
  projectId: PostHogProjectId,
  readCliJson: ReadPostHogCliJson
) =>
  readCliJson("project-get", { id: projectId }).pipe(
    Effect.flatMap((response) =>
      Schema.decodeUnknownEffect(PostHogCliProject)(response)
    ),
    Effect.mapError(
      () =>
        new PostHogFeatureFlagError({
          message: "Invalid PostHog project response from the CLI.",
        })
    )
  );

const loadPostHogCliFeatureFlagPage = (
  offset: number,
  readCliJson: ReadPostHogCliJson
): Effect.Effect<
  typeof PostHogCliFeatureFlagPage.Type,
  PostHogFeatureFlagError
> =>
  readCliJson("feature-flag-get-all", {
    limit: 100,
    offset,
  }).pipe(
    Effect.flatMap((response) =>
      Schema.decodeUnknownEffect(PostHogCliFeatureFlagPage)(response)
    ),
    Effect.mapError(
      () =>
        new PostHogFeatureFlagError({
          message: "Invalid PostHog feature flag list response from the CLI.",
        })
    )
  );

const loadPostHogCliFeatureFlagDefinition = (
  id: number,
  readCliJson: ReadPostHogCliJson
) =>
  readCliJson("feature-flag-get-definition", { id }).pipe(
    Effect.flatMap((response) =>
      Schema.decodeUnknownEffect(PostHogCliFeatureFlagDefinition)(response)
    ),
    Effect.mapError(
      () =>
        new PostHogFeatureFlagError({
          message: "Invalid PostHog feature flag response from the CLI.",
        })
    )
  );

const loadPostHogFeatureFlagDefinitionsFromCli = Effect.fn(function* (options: {
  readonly projectId: PostHogProjectId;
  readonly readCliJson: ReadPostHogCliJson;
}) {
  const { projectId, readCliJson } = options;
  const project = yield* loadPostHogCliProject(projectId, readCliJson);

  if (
    projectId !== workspacePostHogProjectId ||
    String(project.id) !== workspacePostHogProjectId ||
    project.name !== "Deskohub Workspace"
  ) {
    return yield* new PostHogFeatureFlagError({
      message:
        "The PostHog CLI is not pointed at the Deskohub Workspace project 204184.",
    });
  }

  const summaries: Array<typeof PostHogCliFeatureFlagSummary.Type> = [];
  let totalCount: number | undefined;
  for (let offset = 0; ; ) {
    const page = yield* loadPostHogCliFeatureFlagPage(offset, readCliJson);
    if (totalCount === undefined) totalCount = page.count;
    if (page.count !== totalCount) {
      return yield* new PostHogFeatureFlagError({
        message: "PostHog CLI returned inconsistent feature flag counts.",
      });
    }
    if (summaries.length + page.results.length > page.count) {
      return yield* new PostHogFeatureFlagError({
        message: "PostHog CLI returned too many feature flags.",
      });
    }

    summaries.push(...page.results);
    if (summaries.length === page.count) break;
    if (page.results.length === 0) {
      return yield* new PostHogFeatureFlagError({
        message: "PostHog CLI returned an incomplete feature flag list.",
      });
    }
    offset += page.results.length;
  }

  const definitions: Array<typeof PostHogCliFeatureFlagDefinition.Type> = [];
  for (const summary of summaries) {
    const definition = yield* loadPostHogCliFeatureFlagDefinition(
      summary.id,
      readCliJson
    );
    if (definition.id !== summary.id || definition.key !== summary.key) {
      return yield* new PostHogFeatureFlagError({
        message: "PostHog CLI returned a mismatched feature flag definition.",
      });
    }
    definitions.push(definition);
  }

  return yield* listPostHogFeatureFlagDefinitions(projectId, () =>
    Effect.succeed({
      count: definitions.length,
      results: definitions,
    })
  );
});

export interface SyncPostHogFeatureFlagsFromCliOptions {
  readonly projectId: PostHogProjectId;
  readonly outputFile: string | URL;
  readonly snapshotFile: string | URL;
  readonly readCliJson?: ReadPostHogCliJson;
}

export const syncPostHogFeatureFlagsFromCli = ({
  projectId,
  outputFile,
  snapshotFile,
  readCliJson = readPostHogCliJson,
}: SyncPostHogFeatureFlagsFromCliOptions): Effect.Effect<
  PostHogFeatureFlagSyncResult,
  PostHogFeatureFlagError
> =>
  Effect.gen(function* () {
    const definitions = yield* loadPostHogFeatureFlagDefinitionsFromCli({
      projectId,
      readCliJson,
    });
    const result = yield* generatePostHogFeatureFlagContractFromDefinitions({
      definitions,
      outputFile,
      snapshotFile,
    });

    yield* Effect.logInfo("Workspace PostHog feature flags synchronized", {
      flagCount: result.flagCount,
      status: result.status,
    });

    return result;
  });

const selectSync = () => {
  if (process.argv.includes("--build")) {
    return refreshPostHogFeatureFlagSnapshotForBuild({
      environment: process.env,
      keys: postHogFeatureFlags.keys,
      snapshotFile,
    });
  }
  if (process.argv.includes("--release")) {
    return applyReleaseFeatureFlagSnapshot({
      committed: postHogFeatureFlagSnapshot,
      handedOver: process.env.RELEASE_FEATURE_FLAG_SNAPSHOT,
      keys: postHogFeatureFlags.keys,
      snapshotFile,
    });
  }
  if (process.argv.includes("--cli")) {
    return loadPostHogFeatureFlagCliEnv().pipe(
      Effect.flatMap(({ POSTHOG_PROJECT_ID: projectId }) =>
        syncPostHogFeatureFlagsFromCli({ projectId, outputFile, snapshotFile })
      )
    );
  }
  return syncPostHogFeatureFlags();
};

if (import.meta.main) {
  await selectSync().pipe(runStandaloneWorkspaceEffect("feature-flags.sync"));
}
