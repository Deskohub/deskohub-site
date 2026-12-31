import { isProxy } from "node:util/types";
import {
  CloudinaryService,
  type ICloudinaryService,
} from "@deskohub/cloudinary/runtime";
import { DotyposService } from "@deskohub/dotypos";
import { GoogleCalendarService } from "@deskohub/google-calendar";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { verifyPreviewRuntime } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { type Config, Context, Effect, Layer, Option, Predicate } from "effect";
import { PreviewTaskPublication } from "./backend/queue/preview-task-publication";
import { CalendarResourceConfig } from "./calendar-resource-config";
import {
  configurationSourceError,
  explicitConfiguration,
} from "./env/inherited-configuration";
import {
  isPreviewApplicationRole,
  type PreviewApplicationRole,
  previewRuntimeSettings,
} from "./preview-application-runtime";

const providerKeys = {
  dotypos: DotyposService,
  calendarResources: CalendarResourceConfig,
  calendar: GoogleCalendarService,
  cloudinary: CloudinaryService,
};

export type PreviewExternalProviderName = keyof typeof providerKeys;

export type PreviewCheckoutPaymentProvider = "mock";

export type PreviewPaymentFinalizationProvider = "mock";

type PreviewExternalCapabilityName =
  | PreviewExternalProviderName
  | "checkoutPayment"
  | "paymentFinalization";

export type PreviewExternalLayers = {
  readonly [Provider in PreviewExternalProviderName]?: Layer.Layer<
    ExternalProviderServiceMap[Provider],
    unknown
  >;
} & {
  readonly checkoutPayment?: PreviewCheckoutPaymentProvider;
  readonly paymentFinalization?: PreviewPaymentFinalizationProvider;
};

/** A trusted host derives the identity from its installed record. */
export interface PreviewExternalProvidersInput extends PreviewExternalLayers {
  readonly binding: Uint8Array;
  readonly role: PreviewApplicationRole;
}

const isExternalLayerEntry = ([key, value]: readonly [string, unknown]) =>
  key === "checkoutPayment" || key === "paymentFinalization"
    ? value === "mock"
    : Object.hasOwn(providerKeys, key) && Layer.isLayer(value);

/** Copy the provider dependencies without calling an accessor or accepting
 * a second source of identity alongside them. */
export const previewExternalLayers = (
  input: PreviewExternalLayers,
  role: PreviewApplicationRole
): PreviewExternalLayers | undefined => {
  const layers = Predicate.isObject(input) && ownDataFields(input);
  if (
    !layers ||
    !isPreviewApplicationRole(role) ||
    !Object.entries(layers).every(isExternalLayerEntry) ||
    (role !== "api" &&
      (Object.hasOwn(layers, "cloudinary") ||
        Object.hasOwn(layers, "checkoutPayment"))) ||
    (role !== "tasks-worker" && Object.hasOwn(layers, "paymentFinalization"))
  )
    return;
  return Object.freeze(layers);
};

const disabledProviderError = (
  provider: PreviewExternalCapabilityName
): Config.ConfigError =>
  configurationSourceError(
    `Preview external provider "${provider}" is disabled for this runtime.`
  );

interface ExternalProviderServiceMap {
  readonly dotypos: DotyposService;
  readonly calendarResources: CalendarResourceConfig;
  readonly calendar: GoogleCalendarService;
  readonly cloudinary: CloudinaryService;
}

interface ExternalProviderSettings {
  readonly expected: PreviewProofTarget;
  readonly role: PreviewApplicationRole;
  readonly checkoutPayment: PreviewCheckoutPaymentProvider | undefined;
  readonly paymentFinalization: PreviewPaymentFinalizationProvider | undefined;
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

  static #readSettings(
    target: PreviewExternalProviderTarget
  ): ExternalProviderSettings | undefined {
    return Predicate.isObject(target) && #settings in target
      ? target.#settings
      : undefined;
  }

  static #verifyRuntime<A>(
    settings: ExternalProviderSettings,
    provider: PreviewExternalCapabilityName,
    value: A
  ): Effect.Effect<A, Config.ConfigError> {
    const refused = disabledProviderError(provider);
    const { expected, role } = settings;
    return previewRuntimeSettings.pipe(
      Effect.mapError(() => refused),
      Effect.flatMap(({ env, databaseUrl }) =>
        verifyPreviewRuntime({ expected, role, env, databaseUrl })
          ? Effect.succeed(value)
          : Effect.fail(refused)
      )
    );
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
    const settings = PreviewExternalProviderTarget.#readSettings(target);
    const layer = settings?.providers[provider];
    if (
      !settings ||
      !layer ||
      (provider === "cloudinary" && settings.role !== "api")
    )
      return Effect.fail(disabledProviderError(provider));
    return PreviewExternalProviderTarget.#verifyRuntime(
      settings,
      provider,
      layer
    );
  }

  static verifyApi(target: PreviewExternalProviderTarget) {
    const settings = PreviewExternalProviderTarget.#readSettings(target);
    if (settings?.role !== "api") {
      return Effect.fail(
        configurationSourceError("An installed preview API is required.")
      );
    }
    return Effect.asVoid(
      PreviewExternalProviderTarget.resolve(target, "dotypos")
    );
  }

  /**
   * Resolve the preview checkout payment capability under the active runtime's
   * `ConfigProvider`. Only the installed `api` role with an explicit
   * `checkoutPayment: "mock"` opt-in and matching runtime verification
   * succeeds; omitted, worker, or unverified contexts fail closed.
   */
  static resolveCheckoutPayment(
    target: PreviewExternalProviderTarget
  ): Effect.Effect<PreviewCheckoutPaymentProvider, Config.ConfigError> {
    const settings = PreviewExternalProviderTarget.#readSettings(target);
    if (settings?.role !== "api" || settings.checkoutPayment !== "mock") {
      return Effect.fail(disabledProviderError("checkoutPayment"));
    }
    return PreviewExternalProviderTarget.#verifyRuntime(
      settings,
      "checkoutPayment",
      settings.checkoutPayment
    );
  }

  /**
   * Resolve the preview payment finalization capability under the active
   * runtime's `ConfigProvider`. Only the installed `tasks-worker` role with an
   * explicit `paymentFinalization: "mock"` opt-in and matching runtime
   * verification succeeds; omitted, API, or unverified contexts fail closed.
   */
  static resolvePaymentFinalization(
    target: PreviewExternalProviderTarget
  ): Effect.Effect<PreviewPaymentFinalizationProvider, Config.ConfigError> {
    const settings = PreviewExternalProviderTarget.#readSettings(target);
    if (
      settings?.role !== "tasks-worker" ||
      settings.paymentFinalization !== "mock"
    ) {
      return Effect.fail(disabledProviderError("paymentFinalization"));
    }
    return PreviewExternalProviderTarget.#verifyRuntime(
      settings,
      "paymentFinalization",
      settings.paymentFinalization
    );
  }
}

/**
 * Per-PR Dotypos, Calendar, Cloudinary and mock payment dependencies. When
 * present, the container provider layers resolve exclusively through it and
 * refuse omitted, invalid, or unverified providers without ambient fallback.
 */
export class PreviewExternalProviders extends Context.Service<
  PreviewExternalProviders,
  PreviewExternalProviderTarget
>()("@deskohub-workspace/PreviewExternalProviders") {}

/**
 * Run a customer read only with the installed API's own database binding
 * and customer provider. Verify before resolving a session's linked data.
 * Absent host settings must never be supplied by the process.
 */
export const onPreviewCustomerApi = Effect.fnUntraced(function* <A, E, R>(
  read: Effect.Effect<A, E, R>
) {
  const services = yield* Effect.context<never>();
  const preview = Context.getOption(services, PreviewExternalProviders);
  if (Option.isNone(preview)) {
    return yield* Effect.fail(
      configurationSourceError("An installed preview API is required.")
    );
  }
  return yield* PreviewExternalProviderTarget.verifyApi(preview.value).pipe(
    Effect.andThen(read),
    Effect.provide(explicitConfiguration(services))
  );
});

/**
 * Wraps an ordinary container provider layer so it resolves exclusively from
 * `PreviewExternalProviders` when an installed preview host is present
 * (marked by either `PreviewExternalProviders` or `PreviewTaskPublication`),
 * and falls back to `ordinary` only when neither marker is present.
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
  const select = Effect.context<never>().pipe(
    Effect.flatMap(
      (services): Effect.Effect<ResolvedLayer, Config.ConfigError> => {
        const preview = Context.getOption(services, PreviewExternalProviders);
        if (Option.isSome(preview)) {
          return PreviewExternalProviderTarget.resolve(
            preview.value,
            provider
          ).pipe(Effect.provide(explicitConfiguration(services)));
        }
        if (
          Option.isSome(Context.getOption(services, PreviewTaskPublication))
        ) {
          return Effect.fail(disabledProviderError(provider));
        }
        return Effect.succeed(ordinary);
      }
    )
  );
  return Layer.unwrap(select);
};

/**
 * Resolves the checkout payment provider for a container runtime. When
 * `PreviewExternalProviders` is absent, returns `Option.none()` so the caller
 * keeps its ordinary provider default. When present, permits `"mock"` solely
 * for a verified `api` runtime whose host explicitly supplied
 * `checkoutPayment: "mock"`, failing closed without ambient fallback
 * otherwise.
 */
export const previewCheckoutPaymentProvider: Effect.Effect<
  Option.Option<PreviewCheckoutPaymentProvider>,
  Config.ConfigError
> = Effect.serviceOption(PreviewExternalProviders).pipe(
  Effect.flatMap((preview) =>
    Option.isSome(preview)
      ? Effect.asSome(
          PreviewExternalProviderTarget.resolveCheckoutPayment(preview.value)
        )
      : Effect.succeedNone
  )
);

/**
 * Resolves the worker payment finalization provider for an installed preview
 * runtime. Requires `PreviewExternalProviders` and permits `"mock"` solely for
 * a verified `tasks-worker` runtime whose host explicitly supplied
 * `paymentFinalization: "mock"`, failing closed without ambient fallback
 * otherwise.
 */
export const previewPaymentFinalizationProvider: Effect.Effect<
  PreviewPaymentFinalizationProvider,
  Config.ConfigError,
  PreviewExternalProviders
> = Effect.serviceOption(PreviewExternalProviders).pipe(
  Effect.flatMap((preview) =>
    Option.isSome(preview)
      ? PreviewExternalProviderTarget.resolvePaymentFinalization(preview.value)
      : Effect.fail(disabledProviderError("paymentFinalization"))
  )
);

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

// The API shares this service across gallery reads, uploads and deletion.
// A working read alone cannot establish that the account can be cleaned up.
const mediaOperations = Object.keys({
  getByPublicId: true,
  searchByFolder: true,
  listFolderAssets: true,
  searchAll: true,
  searchByExpression: true,
  listTaggedAssets: true,
  uploadImage: true,
  signImageUpload: true,
  destroyAsset: true,
  deleteResourcesByPublicIdPrefix: true,
  renameAsset: true,
} satisfies Record<keyof ICloudinaryService, true>);

const hasMediaOperations = (service: ICloudinaryService) => {
  if (!Predicate.isObject(service) || isProxy(service)) return false;
  const fields = ownDataFields(service);
  return (
    fields !== undefined &&
    mediaOperations.every(
      (method) =>
        Object.hasOwn(fields, method) && Predicate.isFunction(fields[method])
    )
  );
};

const narrowProviderLayer = <Identifier, Service>(
  key: Context.Key<Identifier, Service>,
  provider: PreviewExternalProviderName,
  layer: Layer.Layer<Identifier, unknown>,
  accepts: (service: Service) => boolean = Predicate.isObject
): Layer.Layer<Identifier, Config.ConfigError> =>
  Layer.fromBuild((memoMap, scope) =>
    Layer.buildWithMemoMap(layer, memoMap, scope).pipe(
      Effect.mapError(() => disabledProviderError(provider)),
      Effect.flatMap((built) => {
        const found = Context.getOption(built, key);
        return Option.isSome(found) && accepts(found.value)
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
  if (!record || !isPreviewApplicationRole(role)) return;
  const layers = previewExternalLayers(provided, role);
  if (!layers) return;
  const {
    dotypos,
    calendarResources,
    calendar,
    cloudinary,
    checkoutPayment,
    paymentFinalization,
  } = layers;
  return Object.freeze({
    expected: record.expected,
    role,
    checkoutPayment,
    paymentFinalization,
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
      cloudinary:
        cloudinary &&
        narrowProviderLayer(
          providerKeys.cloudinary,
          "cloudinary",
          cloudinary,
          hasMediaOperations
        ),
    }),
  });
};
