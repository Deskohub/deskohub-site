import type { Credentials, GcpEnvironment } from "@alchemy.run/gcp";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Stage } from "alchemy/Stage";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  configuredWorkspaceStack,
  ImageDigest,
  type WorkspaceStackConfig,
} from "../config/stack-config";
import { standaloneAlchemyAuth, workspaceGoogleApiAccess } from "../gcp-access";
import { isStateBucketOutage, verifyStackTarget } from "../stack-target";
import { alchemyServiceApply } from "./alchemy-service-apply";
import { artifactRegistryImagePinsLayer } from "./artifact-registry-image-pins";
import { cloudRunServiceReadbackLayer } from "./cloud-run-readback";
import {
  gcsReleaseRecordStoreLayer,
  releaseRecordLocation,
} from "./gcs-release-store";
import {
  applyReleaseFoundation,
  CoordinatedReleaseState,
  confirmRelease,
  deliverRelease,
  outageSchedule,
  promoteRelease,
  recoverRelease,
  releaseBaseline,
  restoreCoordinatedRelease,
  restoreRelease,
  runStack,
  stageRelease,
} from "./release-delivery";
import { GitSha, ReleaseId } from "./release-record";
import { ReleaseRecordStore } from "./release-record-store";
import { describeStoredRecord, unlockReleaseWriter } from "./release-writer";

/** The verified stack every release command acts on. */
export class ReleaseStack extends Context.Service<
  ReleaseStack,
  WorkspaceStackConfig
>()("@deskohub/workspace-infrastructure/ReleaseStack") {}

type ReleaseCommandOutput =
  | Effect.Success<ReturnType<typeof stageRelease>>
  | Effect.Success<ReturnType<typeof promoteRelease>>
  | Effect.Success<typeof releaseBaseline>
  | Effect.Success<ReturnType<typeof recoverRelease>>
  | { readonly cleared: Effect.Success<ReturnType<typeof unlockReleaseWriter>> }
  | ReturnType<typeof describeStoredRecord>;

const printJson = (value: ReleaseCommandOutput) =>
  Console.log(JSON.stringify(value, null, 2));

const generationFlag = Flag.Int("expected-generation");
const releaseIdFlag = Flag.String("release-id");

const stageCommand = Command.make(
  "stage",
  {
    sha: Flag.String("sha"),
    imageDigest: Flag.String("image-digest"),
    expectedGeneration: generationFlag,
  },
  Effect.fn("WorkspaceReleaseCommand.stage")(function* ({
    sha,
    imageDigest,
    expectedGeneration,
  }) {
    yield* printJson(
      yield* stageRelease(yield* ReleaseStack, {
        sha: yield* Schema.decodeEffect(GitSha)(sha),
        imageDigest: yield* Schema.decodeEffect(ImageDigest)(imageDigest),
        expectedGeneration,
      })
    );
  })
);

const promoteCommand = Command.make(
  "promote",
  { releaseId: releaseIdFlag, expectedGeneration: generationFlag },
  Effect.fn("WorkspaceReleaseCommand.promote")(function* ({
    releaseId,
    expectedGeneration,
  }) {
    yield* printJson(
      yield* promoteRelease(yield* ReleaseStack, {
        releaseId: yield* Schema.decodeEffect(ReleaseId)(releaseId),
        expectedGeneration,
      })
    );
  })
);

const confirmCommand = Command.make(
  "confirm",
  { releaseId: releaseIdFlag },
  Effect.fn("WorkspaceReleaseCommand.confirm")(function* ({ releaseId }) {
    yield* printJson(
      yield* confirmRelease(
        yield* ReleaseStack,
        yield* Schema.decodeEffect(ReleaseId)(releaseId)
      )
    );
  })
).pipe(
  Command.withDescription(
    "Record that a promoted release passed its checks, so later releases may return to it. Run it only after the checks"
  )
);

const baselineCommand = Command.make("baseline", {}, () =>
  Effect.flatMap(releaseBaseline, printJson)
);

const foundationCommand = Command.make("foundation", {}, () =>
  Effect.flatMap(ReleaseStack, applyReleaseFoundation)
);

const Baseline = Schema.Struct({
  generation: Schema.Int,
  webhooksPresent: Schema.Boolean,
  active: Schema.NullOr(
    Schema.Struct({
      releaseId: ReleaseId,
      revision: Schema.String,
      imageDigest: ImageDigest,
    })
  ),
});
const Staged = Schema.Struct({ generation: Schema.Int, releaseId: ReleaseId });
const readJson = (path: string) =>
  Effect.tryPromise({
    try: (): Promise<unknown> => Bun.file(path).json(),
    catch: () =>
      new CoordinatedReleaseState({
        reason: "Could not read release evidence JSON",
      }),
  });

const readCutoverEvidence = Effect.fn(
  "WorkspaceReleaseCommand.readCutoverEvidence"
)(function* (baselinePath: string, stagedPath: string) {
  const baseline = yield* Schema.decodeUnknownEffect(Baseline)(
    yield* readJson(baselinePath)
  );
  const staged = yield* Schema.decodeUnknownEffect(Staged)(
    yield* readJson(stagedPath)
  );
  if (staged.generation !== baseline.generation + 1) {
    return yield* new CoordinatedReleaseState({
      reason:
        "The staged release generation does not follow the recorded baseline",
    });
  }
  return { baseline, staged };
});

const verifyCutoverEvidenceCommand = Command.make(
  "verify-cutover-evidence",
  {
    baseline: Flag.String("baseline"),
    staged: Flag.String("staged"),
  },
  Effect.fn("WorkspaceReleaseCommand.verifyCutoverEvidence")(function* ({
    baseline,
    staged,
  }) {
    const evidence = yield* readCutoverEvidence(baseline, staged);
    const live = yield* releaseBaseline;
    const captured = evidence.baseline.active;
    if (
      live.generation !== evidence.staged.generation ||
      live.active?.releaseId !== captured?.releaseId ||
      live.active?.revision !== captured?.revision ||
      live.active?.imageDigest !== captured?.imageDigest
    ) {
      return yield* new CoordinatedReleaseState({
        reason: "Cloud Run differs from the recorded rollback evidence",
      });
    }
  })
);

const deliverCommand = Command.make(
  "deliver",
  {
    sha: Flag.String("sha").pipe(
      Flag.withDescription("Full commit SHA the image was built from")
    ),
    imageDigest: Flag.String("image-digest").pipe(
      Flag.withDescription("The image's sha256 digest in Artifact Registry")
    ),
  },
  Effect.fn("WorkspaceReleaseCommand.deliver")(function* ({
    sha,
    imageDigest,
  }) {
    const input = {
      sha: yield* Schema.decodeEffect(GitSha)(sha),
      imageDigest: yield* Schema.decodeEffect(ImageDigest)(imageDigest),
    };
    const config = yield* ReleaseStack;
    yield* printJson(yield* deliverRelease(config, input));
  })
).pipe(
  Command.withDescription(
    'Stage a digest-pinned build, verify its zero-traffic revision and promote it. It serves unverified until "confirm" records that its checks passed'
  )
);

const restoreCommand = Command.make(
  "restore",
  {
    releaseId: Flag.optional(releaseIdFlag),
    expectedGeneration: Flag.optional(generationFlag),
    baseline: Flag.optional(Flag.String("baseline")),
    staged: Flag.optional(Flag.String("staged")),
  },
  Effect.fn("WorkspaceReleaseCommand.restore")(function* ({
    releaseId,
    expectedGeneration,
    baseline,
    staged,
  }) {
    const config = yield* ReleaseStack;
    if (
      Option.isSome(baseline) &&
      Option.isSome(staged) &&
      Option.isNone(releaseId) &&
      Option.isNone(expectedGeneration)
    ) {
      yield* printJson(
        yield* restoreCoordinatedRelease(
          config,
          yield* readCutoverEvidence(baseline.value, staged.value)
        )
      );
      return;
    }
    if (
      Option.isNone(baseline) &&
      Option.isNone(staged) &&
      Option.isSome(releaseId) &&
      Option.isSome(expectedGeneration)
    ) {
      yield* printJson(
        yield* restoreRelease(config, {
          releaseId: yield* Schema.decodeEffect(ReleaseId)(releaseId.value),
          expectedGeneration: expectedGeneration.value,
        })
      );
      return;
    }
    return yield* new CoordinatedReleaseState({
      reason:
        "Use --baseline and --staged together, or --release-id and --expected-generation together",
    });
  })
).pipe(
  Command.withDescription(
    "Move traffic back to an earlier verified release and settle it"
  )
);

const recoverCommand = Command.make(
  "recover",
  {},
  Effect.fn("WorkspaceReleaseCommand.recover")(function* () {
    const config = yield* ReleaseStack;
    yield* printJson(yield* recoverRelease(config));
  })
).pipe(
  Command.withDescription(
    "Re-apply and settle a traffic change an interrupted run left pending"
  )
);

const stackCommand = (action: "deploy" | "plan", description: string) =>
  Command.make(
    action,
    {},
    Effect.fn(`WorkspaceReleaseCommand.${action}`)(function* () {
      yield* runStack(yield* ReleaseStack, action);
    })
  ).pipe(Command.withDescription(description));

const unlockCommand = Command.make(
  "unlock",
  {
    holder: Flag.String("holder").pipe(
      Flag.withDescription(
        "The fingerprint `status` shows for the lock. Confirm first that its CI run or process has ended: a Cloud Run, Alchemy state or foundation resource write it already sent may still land after the unlock."
      )
    ),
  },
  Effect.fn("WorkspaceReleaseCommand.unlock")(function* ({ holder }) {
    const cleared = yield* unlockReleaseWriter(yield* ReleaseStack, holder);
    yield* printJson({ cleared });
  })
).pipe(
  Command.withDescription(
    "Break-glass: clear the writer lock of a run you confirmed has stopped. Writes that run already sent (Cloud Run services carry no etag; its Alchemy state and foundation resource writes are not fenced) can still land after the unlock, over a newer release decision. Hosted workflows must run each stage under a concurrency group that never cancels a run in progress."
  )
);

const statusCommand = Command.make(
  "status",
  {},
  Effect.fn("WorkspaceReleaseCommand.status")(function* () {
    const store = yield* ReleaseRecordStore;
    yield* printJson(describeStoredRecord(yield* store.read));
  })
).pipe(
  Command.withDescription(
    "Print the release record, its writer lock and its store version"
  )
);

export const releaseCommand = Command.make("workspace-release").pipe(
  Command.withDescription(
    "Operate Workspace releases and stack runs through the release record and its writer lock"
  ),
  Command.withSubcommands([
    deliverCommand,
    baselineCommand,
    foundationCommand,
    stageCommand,
    promoteCommand,
    confirmCommand,
    verifyCutoverEvidenceCommand,
    restoreCommand,
    recoverCommand,
    stackCommand(
      "deploy",
      "Apply the whole stack, such as an infrastructure change, as the stage's only writer"
    ),
    stackCommand("plan", "Preview the whole stack as the stage's only writer"),
    unlockCommand,
    statusCommand,
  ])
);

/** What the release runtime reads Google Cloud with. */
export type ReleaseCloudAccess =
  | Credentials
  | GcpEnvironment
  | HttpClient.HttpClient;

/**
 * The release runtime for one stack over the given Google Cloud access. It
 * refuses to start unless the effective GCP project and the state bucket's
 * region are the config's (`verifyStackTarget`), so one stage's
 * credentials never touch another stage's record, and a lock is never
 * taken, cleared or recovered while Cloud Run is read in another region.
 *
 * Every command starts with that check, so it sits out a Cloud Storage
 * outage as long as `confirm` does. Failing at once would leave a release
 * that passed its checks unrecorded.
 */
export const releaseRuntime = <E, R>(
  config: WorkspaceStackConfig,
  access: Layer.Layer<ReleaseCloudAccess, E, R>
) => {
  const verified = Layer.effectDiscard(
    verifyStackTarget(config).pipe(
      Effect.provideService(Stage, config.stage),
      Effect.tapError((error) =>
        isStateBucketOutage(error)
          ? Effect.logWarning(error.message)
          : Effect.void
      ),
      Effect.retry({ while: isStateBucketOutage, schedule: outageSchedule() })
    )
  );
  const platform = Layer.mergeAll(
    gcsReleaseRecordStoreLayer(releaseRecordLocation(config)),
    cloudRunServiceReadbackLayer(config),
    artifactRegistryImagePinsLayer(config)
  );
  return Layer.mergeAll(
    Layer.succeed(ReleaseStack, config),
    platform,
    alchemyServiceApply(config).pipe(Layer.provide(BunServices.layer))
  ).pipe(Layer.provideMerge(verified), Layer.provide(access));
};

/** The live release runtime for the configured stack. */
export const liveReleaseRuntime = Layer.unwrap(
  Effect.map(configuredWorkspaceStack, (config) =>
    releaseRuntime(config, workspaceGoogleApiAccess)
  )
).pipe(Layer.provide(standaloneAlchemyAuth));
