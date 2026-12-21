import { DotyposService } from "@deskohub/dotypos";
import { GoogleCalendarService } from "@deskohub/google-calendar";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  previewRuntimeVariables,
  verifyPreviewRuntime,
} from "@deskohub/workspace-cloud-run/preview-environment-proof";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  Config,
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect";
import { CalendarResourceConfig } from "./calendar-resource-config";

/** The PR runtimes that use preview external providers. */
export type PreviewExternalProviderRole = "api" | "tasks-worker";

const providerKeys = {
  dotypos: DotyposService,
  calendarResources: CalendarResourceConfig,
  calendar: GoogleCalendarService,
};

export type PreviewExternalProviderName = keyof typeof providerKeys;

export type PreviewExternalLayers = {
  readonly [Provider in PreviewExternalProviderName]?: Layer.Layer<
    ExternalProviderServiceMap[Provider],
    unknown
  >;
};

/** A trusted host derives the identity from its installed record. */
export interface PreviewExternalProvidersInput extends PreviewExternalLayers {
  readonly binding: Uint8Array;
  readonly role: PreviewExternalProviderRole;
}

/** Copy the provider dependencies without calling an accessor or accepting
 * a second source of identity alongside them. */
export const previewExternalLayers = (
  input: PreviewExternalLayers
): PreviewExternalLayers | undefined => {
  const layers = Predicate.isObject(input) && ownDataFields(input);
  if (
    !layers ||
    !Object.entries(layers).every(
      ([key, layer]) => Object.hasOwn(providerKeys, key) && Layer.isLayer(layer)
    )
  )
    return;
  return Object.freeze(layers);
};

const runtimeSettings = Config.all({
  env: Config.all(
    Object.fromEntries(
      previewRuntimeVariables.map((name) => [name, Config.String(name)])
    )
  ),
  databaseUrl: Config.Redacted("DATABASE_URL"),
});

const isExternalProviderRole = Schema.is(
  Schema.Literals(["api", "tasks-worker"])
);

const disabledProviderError = (
  provider: PreviewExternalProviderName
): Config.ConfigError =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({
      message: `Preview external provider "${provider}" is disabled for this runtime.`,
    })
  );

interface ExternalProviderServiceMap {
  readonly dotypos: DotyposService;
  readonly calendarResources: CalendarResourceConfig;
  readonly calendar: GoogleCalendarService;
}

interface ExternalProviderSettings {
  readonly expected: PreviewProofTarget;
  readonly role: PreviewExternalProviderRole;
  readonly providers: {
    readonly [Provider in PreviewExternalProviderName]:
      | Layer.Layer<ExternalProviderServiceMap[Provider], Config.ConfigError>
      | undefined;
  };
}

/**
 * One PR runtime's external provider set. Only `previewExternalProviders`
 * constructs one, and its settings stay private so no caller can forge a
 * provider set or read the binding back.
 */
class PreviewExternalProviderTarget {
  readonly #settings: ExternalProviderSettings | undefined;

  constructor(settings: ExternalProviderSettings | undefined) {
    this.#settings = settings;
  }

  /**
   * Resolve one provider layer under the active runtime's `ConfigProvider`.
   * The runtime must match the binding, role and database endpoint exactly;
   * omitted or unverified providers fail closed without ambient fallback.
   */
  static resolve<Provider extends PreviewExternalProviderName>(
    target: PreviewExternalProviderTarget,
    provider: Provider
  ): Effect.Effect<
    Layer.Layer<ExternalProviderServiceMap[Provider], Config.ConfigError>,
    Config.ConfigError
  > {
    const settings =
      Predicate.isObject(target) && #settings in target
        ? target.#settings
        : undefined;
    const refused = disabledProviderError(provider);
    if (!settings) return Effect.fail(refused);
    const layer:
      | Layer.Layer<ExternalProviderServiceMap[Provider], Config.ConfigError>
      | undefined = settings.providers[provider];
    if (!layer) return Effect.fail(refused);
    const { expected, role } = settings;
    return runtimeSettings.pipe(
      Effect.mapError(() => refused),
      Effect.flatMap(({ env, databaseUrl }) =>
        verifyPreviewRuntime({ expected, role, env, databaseUrl })
          ? Effect.succeed(layer)
          : Effect.fail(refused)
      )
    );
  }
}

/**
 * Optional per-PR external providers for Dotypos and Google Calendar. When
 * present, the container provider layers resolve exclusively through it and
 * refuse omitted, invalid, or unverified providers without ambient fallback.
 */
export class PreviewExternalProviders extends Context.Service<
  PreviewExternalProviders,
  PreviewExternalProviderTarget
>()("@deskohub-workspace/PreviewExternalProviders") {}

/**
 * Wraps an ordinary container provider layer so it resolves exclusively from
 * `PreviewExternalProviders` when that capability is installed, and falls back
 * to `ordinary` only when the capability is absent.
 */
export const withPreviewExternalProvider = <
  Provider extends PreviewExternalProviderName,
  E,
>(
  provider: Provider,
  ordinary: Layer.Layer<ExternalProviderServiceMap[Provider], E>
): Layer.Layer<
  ExternalProviderServiceMap[Provider],
  E | Config.ConfigError
> => {
  type ResolvedLayer = Layer.Layer<
    ExternalProviderServiceMap[Provider],
    E | Config.ConfigError
  >;
  const select = Effect.serviceOption(PreviewExternalProviders).pipe(
    Effect.flatMap(
      (preview): Effect.Effect<ResolvedLayer, Config.ConfigError> =>
        Option.isSome(preview)
          ? PreviewExternalProviderTarget.resolve(preview.value, provider)
          : Effect.succeed(ordinary)
    )
  );
  return Layer.unwrap(select);
};

/**
 * Provides a PR runtime's external providers. Offline: decodes and freezes the
 * input once, here. Any omitted or malformed input still provides the service,
 * which then refuses every provider without ambient fallback.
 */
export const previewExternalProviders = (
  input: PreviewExternalProvidersInput | undefined
): Layer.Layer<PreviewExternalProviders> =>
  Layer.succeed(
    PreviewExternalProviders,
    new PreviewExternalProviderTarget(
      input !== undefined
        ? Option.getOrUndefined(Option.liftThrowable(snapshot)(input))
        : undefined
    )
  );

const narrowProviderLayer = <Identifier, Service>(
  key: Context.Key<Identifier, Service>,
  provider: PreviewExternalProviderName,
  layer: Layer.Layer<Identifier, unknown>
): Layer.Layer<Identifier, Config.ConfigError> =>
  Layer.fromBuild((memoMap, scope) =>
    Layer.buildWithMemoMap(layer, memoMap, scope).pipe(
      Effect.mapError(() => disabledProviderError(provider)),
      Effect.flatMap((built) => {
        const found = Context.getOption(built, key);
        return Option.isSome(found) && Predicate.isObject(found.value)
          ? Effect.succeed(Context.make(key, found.value))
          : Effect.fail(disabledProviderError(provider));
      })
    )
  );

const snapshot = (
  input: PreviewExternalProvidersInput
): ExternalProviderSettings | undefined => {
  const fields = ownDataFields(input);
  if (
    !fields ||
    !Object.hasOwn(fields, "binding") ||
    !Object.hasOwn(fields, "role")
  )
    return;
  const { binding, role, ...provided } = fields;
  const record = decodePreviewEnvironmentBinding(binding);
  const layers = previewExternalLayers(provided);
  if (!record || !isExternalProviderRole(role) || !layers) return;
  const { dotypos, calendarResources, calendar } = layers;
  return Object.freeze({
    expected: record.expected,
    role,
    providers: Object.freeze({
      dotypos:
        dotypos &&
        narrowProviderLayer(providerKeys.dotypos, "dotypos", dotypos),
      calendarResources:
        calendarResources &&
        narrowProviderLayer(
          providerKeys.calendarResources,
          "calendarResources",
          calendarResources
        ),
      calendar:
        calendar &&
        narrowProviderLayer(providerKeys.calendar, "calendar", calendar),
    }),
  });
};
