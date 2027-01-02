import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { verifyPreviewRuntime } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { previewTaskRouting } from "@deskohub/workspace-cloud-run/preview-task-destination";
import { type Config, Context, Effect, Layer, Option, Predicate } from "effect";
import { configurationSourceError } from "../../env/inherited-configuration";
import {
  isPreviewApplicationRole,
  type PreviewApplicationRole,
  previewRuntimeSettings,
} from "../../preview-application-runtime";
import { GoogleAccessToken } from "../google-cloud/google-access-token";
import { PreviewTaskPublisher } from "./preview-task-publisher";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
  type QueuePublishOutcome,
} from "./queue-publisher";

/** The PR runtimes that publish tasks. */
export type PreviewTaskPublisherRole = PreviewApplicationRole;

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

interface PublicationSettings {
  readonly expected: PreviewProofTarget;
  readonly role: PreviewTaskPublisherRole;
  /** Undefined when the installation publishes no tasks on purpose. */
  readonly delivery:
    | {
        readonly access: GoogleAccessToken["Service"];
        readonly transport: typeof globalThis.fetch;
      }
    | undefined;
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

  static #readSettings(target: PreviewTaskTarget) {
    return Predicate.isObject(target) && #settings in target
      ? target.#settings
      : undefined;
  }

  /**
   * Prove that this publication belongs to the API runtime that reads it. An
   * installation that disabled publishing still names itself; missing,
   * malformed and another installation's publications are refused.
   */
  static verifyApi(
    target: PreviewTaskTarget
  ): Effect.Effect<void, Config.ConfigError> {
    const settings = PreviewTaskTarget.#readSettings(target);
    const refused = configurationSourceError(
      "Preview task publication does not belong to this runtime."
    );
    if (settings?.role !== "api") return Effect.fail(refused);
    const { expected, role } = settings;
    return previewRuntimeSettings.pipe(
      Effect.mapError(() => refused),
      Effect.flatMap(({ env, databaseUrl }) =>
        verifyPreviewRuntime({ expected, role, env, databaseUrl })
          ? Effect.void
          : Effect.fail(refused)
      )
    );
  }

  /** Check that the worker can route the follow-up before it commits a payment. */
  static workerPublisher(target: PreviewTaskTarget, topic: string) {
    const settings = PreviewTaskTarget.#readSettings(target);
    const refused = new QueueMessageSendError({ topic });
    if (settings?.role !== "tasks-worker" || !settings.delivery)
      return Effect.fail(refused);
    const { expected, role } = settings;
    return previewRuntimeSettings.pipe(
      Effect.mapError(() => refused),
      Effect.flatMap(({ env, databaseUrl }) => {
        const route = previewTaskRouting({ expected, role, env, databaseUrl });
        if (!route?.(topic)) return Effect.fail(refused);
        return Effect.succeed(
          QueuePublisher.of({
            publish: (message) => PreviewTaskTarget.publish(target, message),
          })
        );
      })
    );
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
    const settings = PreviewTaskTarget.#readSettings(target);
    const refused = new QueueMessageSendError({ topic: publication.topic });
    if (!settings?.delivery) return Effect.fail(refused);
    const { expected, role } = settings;
    const { access, transport } = settings.delivery;
    return previewRuntimeSettings.pipe(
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

/** Proves that the publication belongs to the active preview API. */
export const verifyPreviewTaskPublication = PreviewTaskTarget.verifyApi;

/** Require a verified worker publisher even if startup installed a disabled one. */
export const previewWorkerPublisher = (topic: string) =>
  Layer.effect(
    QueuePublisher,
    Effect.gen(function* () {
      const publication = yield* Effect.serviceOption(PreviewTaskPublication);
      if (Option.isNone(publication))
        return yield* new QueueMessageSendError({ topic });
      return yield* PreviewTaskTarget.workerPublisher(publication.value, topic);
    })
  );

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

/**
 * States that a PR runtime publishes no tasks on purpose. It refuses every
 * topic, as a malformed publication does, but names its own installation.
 */
export const disabledPreviewTaskPublication = ({
  binding,
  role,
}: Pick<
  PreviewTaskPublicationInput,
  "binding" | "role"
>): Layer.Layer<PreviewTaskPublication> => {
  const record = decodePreviewEnvironmentBinding(binding);
  return Layer.succeed(
    PreviewTaskPublication,
    new PreviewTaskTarget(
      record && isPreviewApplicationRole(role)
        ? Object.freeze({
            expected: record.expected,
            role,
            delivery: undefined,
          })
        : undefined
    )
  );
};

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
    isPreviewApplicationRole(role) &&
    Effect.isEffect(get) &&
    Predicate.isFunction(invalidate) &&
    Predicate.isFunction(transport)
    ? Object.freeze({
        expected: record.expected,
        role,
        delivery: Object.freeze({
          access: Object.freeze(
            GoogleAccessToken.of({ get, invalidate: invalidate.bind(access) })
          ),
          transport,
        }),
      })
    : undefined;
};
