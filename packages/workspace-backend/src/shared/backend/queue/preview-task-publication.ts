import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewRuntimeVariables } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect";
import { GoogleAccessToken } from "../google-cloud/google-access-token";
import { PreviewTaskPublisher } from "./preview-task-publisher";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
  type QueuePublishOutcome,
} from "./queue-publisher";

/** The PR runtimes that publish tasks. */
export type PreviewTaskPublisherRole = "api" | "tasks-worker";

/** What a trusted startup adapter hands over for one PR runtime. */
export interface PreviewTaskPublicationInput {
  /** The controller's environment record, as trusted bytes. */
  readonly binding: Uint8Array;
  readonly role: PreviewTaskPublisherRole;
  /** The runtime's own token service; nothing falls back to the metadata server. */
  readonly access: GoogleAccessToken["Service"];
  /** The only transport tasks are created through. */
  readonly transport: typeof globalThis.fetch;
}

const runtimeSettings = Config.all({
  env: Config.all(
    Object.fromEntries(
      previewRuntimeVariables.map((name) => [name, Config.String(name)])
    )
  ),
  databaseUrl: Config.Redacted("DATABASE_URL"),
});

const isPublisherRole = Schema.is(Schema.Literals(["api", "tasks-worker"]));

interface PublicationSettings {
  readonly expected: PreviewProofTarget;
  readonly role: PreviewTaskPublisherRole;
  readonly access: GoogleAccessToken["Service"];
  readonly transport: typeof globalThis.fetch;
}

/**
 * One PR runtime's task publication. Only `previewTaskPublication` makes
 * one, and its settings stay private, so no caller can substitute a
 * publisher or read the token service back.
 */
class PreviewTaskTarget {
  readonly #settings: PublicationSettings | undefined;

  constructor(settings: PublicationSettings | undefined) {
    this.#settings = settings;
  }

  /**
   * Publish under the settings the publication runs with. The runtime must
   * match the record and role exactly; it can refuse a target but never
   * choose one.
   */
  static publish(
    target: PreviewTaskTarget,
    publication: QueuePublication
  ): Effect.Effect<QueuePublishOutcome, QueueMessageSendError> {
    const settings =
      Predicate.isObject(target) && #settings in target
        ? target.#settings
        : undefined;
    const refused = new QueueMessageSendError({ topic: publication.topic });
    if (!settings) return Effect.fail(refused);
    const { expected, role, access, transport } = settings;
    return runtimeSettings.pipe(
      Effect.mapError(() => refused),
      Effect.flatMap(({ env, databaseUrl }) =>
        Effect.flatMap(QueuePublisher, (publisher) =>
          publisher.publish(publication)
        ).pipe(
          Effect.provide(
            PreviewTaskPublisher(
              { expected, role, env, databaseUrl },
              transport
            ).pipe(Layer.provide(Layer.succeed(GoogleAccessToken, access)))
          )
        )
      )
    );
  }
}

/**
 * The optional per-PR task publication. When present,
 * `ConfiguredCloudTasksPublisher` publishes only through it and refuses
 * whatever it cannot verify, never using the deployment's default settings.
 */
export class PreviewTaskPublication extends Context.Service<
  PreviewTaskPublication,
  PreviewTaskTarget
>()("@deskohub-workspace/PreviewTaskPublication") {}

/** Publishes one message through a PR runtime's publication. */
export const publishPreviewTask = PreviewTaskTarget.publish;

/**
 * Provides a PR runtime's task publication. Offline: decodes and freezes the
 * input once, here. Any malformed input still provides the service, which
 * then refuses every topic.
 */
export const previewTaskPublication = (
  input: PreviewTaskPublicationInput | undefined
): Layer.Layer<PreviewTaskPublication> =>
  Layer.succeed(
    PreviewTaskPublication,
    new PreviewTaskTarget(
      input && Option.getOrUndefined(Option.liftThrowable(snapshot)(input))
    )
  );

const snapshot = (
  input: PreviewTaskPublicationInput
): PublicationSettings | undefined => {
  if (
    !Object.hasOwn(input, "binding") ||
    !Object.hasOwn(input, "role") ||
    !Object.hasOwn(input, "access") ||
    !Object.hasOwn(input, "transport")
  )
    return undefined;
  const { binding, role, access, transport } = input;
  if (!Object.hasOwn(access, "get") || !Object.hasOwn(access, "invalidate"))
    return undefined;
  const record = decodePreviewEnvironmentBinding(binding);
  const { get, invalidate } = access;
  return record &&
    isPublisherRole(role) &&
    Effect.isEffect(get) &&
    Predicate.isFunction(invalidate) &&
    Predicate.isFunction(transport)
    ? Object.freeze({
        expected: record.expected,
        role,
        access: Object.freeze(
          GoogleAccessToken.of({ get, invalidate: invalidate.bind(access) })
        ),
        transport,
      })
    : undefined;
};
