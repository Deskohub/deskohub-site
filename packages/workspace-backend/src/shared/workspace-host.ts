import { previewSettingPrefix } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import { type Config, Context, Data, Effect, Layer, Option } from "effect";
import {
  PreviewTaskPublication,
  verifyPreviewTaskPublication,
} from "./backend/queue/preview-task-publication";
import {
  type Configuration,
  configurationSourceError,
  explicitConfiguration,
  inheritedConfiguration,
  settingNamesStartingWith,
} from "./env/inherited-configuration";
import { onPreviewCustomerApi } from "./preview-external-providers";
import { previewHostConfiguration } from "./preview-host-configuration";
import { startRequestTime } from "./request-time";

/**
 * - `ordinary`: a host such as production that reads with its own settings.
 * - `installed-preview`: a PR's own API, which must prove its installation.
 * - `unproven`: any other host. It answers no guarded customer read.
 */
export type WorkspaceHostKind = "ordinary" | "installed-preview" | "unproven";

/**
 * What the host serving the handlers is. Its composition root states it once,
 * from what it knows about itself. The guarded handlers require it, so a host
 * that forgets does not compile, and none is taken as ordinary because
 * something is missing.
 */
export class WorkspaceHost extends Context.Service<
  WorkspaceHost,
  WorkspaceHostKind
>()("@deskohub-workspace/WorkspaceHost") {}

/**
 * An ordinary host was given preview settings. That is a deployment mistake:
 * the host would start, look healthy and refuse customers' reads.
 */
export class OrdinaryHostHasPreviewSettings extends Data.TaggedError(
  "OrdinaryHostHasPreviewSettings"
)<{
  /** Names only, never values. */
  readonly settings: ReadonlyArray<string>;
}> {
  override get message() {
    return `An ordinary host cannot start with preview settings. Remove ${this.settings.join(", ")}.`;
  }
}

/**
 * States that a composition root's host is ordinary. This is the only way to
 * say so, and it fails while the host has any setting named as a preview's.
 */
export const ordinaryWorkspaceHost: Layer.Layer<
  WorkspaceHost,
  OrdinaryHostHasPreviewSettings | Config.ConfigError
> = Layer.effect(
  WorkspaceHost,
  Effect.flatMap(
    settingNamesStartingWith(previewSettingPrefix),
    (
      settings
    ): Effect.Effect<WorkspaceHostKind, OrdinaryHostHasPreviewSettings> =>
      settings.length === 0
        ? Effect.succeed("ordinary")
        : Effect.fail(new OrdinaryHostHasPreviewSettings({ settings }))
  )
);

/** States what any other composition root's host is. */
export const workspaceHost = (kind: Exclude<WorkspaceHostKind, "ordinary">) =>
  Layer.succeed(WorkspaceHost, kind);

const refusedHost = (message: string) =>
  Effect.fail(configurationSourceError(message));

/** Both parts of an installation must prove the runtime that reads them. */
const installedPreviewConfiguration = Effect.gen(function* () {
  const services = yield* Effect.context<never>();
  const publication = Context.getOption(services, PreviewTaskPublication);
  if (Option.isNone(publication)) {
    return yield* refusedHost("The preview names no task publication.");
  }
  yield* verifyPreviewTaskPublication(publication.value).pipe(
    Effect.provide(explicitConfiguration(services))
  );
  return yield* onPreviewCustomerApi(inheritedConfiguration);
});

/** The settings a customer read runs with, once its host is proven. */
const customerReadConfiguration: (
  kind: WorkspaceHostKind
) => Effect.Effect<Configuration, Config.ConfigError> = Effect.fnUntraced(
  function* (kind) {
    switch (kind) {
      case "ordinary":
        return previewHostConfiguration(yield* Effect.context<never>()) ===
          undefined
          ? yield* inheritedConfiguration
          : yield* refusedHost(
              "An ordinary host holds a preview installation."
            );
      case "installed-preview":
        return yield* installedPreviewConfiguration;
      case "unproven":
        return yield* refusedHost("This host has not proven what it is.");
    }
  }
);

/**
 * Wraps a call in the host check, for an RPC middleware outside
 * `CallerContext`: a refused host reads no session. It is the first to see the
 * call, so it starts the request's time. `refuse` words the refusal in the
 * call's own error.
 */
export const requireProvenHost = <Refusal>(
  refuse: (
    check: Effect.Effect<Configuration, Config.ConfigError>
  ) => Effect.Effect<Configuration, Refusal>
) =>
  Effect.map(
    WorkspaceHost,
    (kind) =>
      <A, E, R>(call: Effect.Effect<A, E, R>) =>
        customerReadConfiguration(kind).pipe(
          refuse,
          Effect.flatMap((configuration) =>
            call.pipe(Effect.provide(configuration))
          ),
          startRequestTime
        )
  );
