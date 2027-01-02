import { dhwVersionHeader } from "@deskohub/workspace-admin-api";
import {
  Config,
  Context,
  Data,
  Effect,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
} from "effect";
import { isReleaseBuild } from "../build-info";
import { rememberProcessSecret } from "../error-reporting";

export const productionOrigin = new URL("https://workspace.deskohub.cz");
const managedRequestHeaders = new Set([
  "authorization",
  "content-length",
  "content-type",
  "host",
  dhwVersionHeader,
]);

const RequestHeaders = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.RedactedFromValue(Schema.String, { disallowEncode: true })
  )
);

interface IDhwConfig {
  readonly baseUrl: URL;
  readonly requestHeaders: Readonly<Record<string, Redacted.Redacted<string>>>;
  readonly isCi: boolean;
  readonly stateDirectory: string;
  readonly updateChecksDisabled: boolean;
}

export class DhwConfig extends Context.Service<DhwConfig, IDhwConfig>()(
  "DhwConfig"
) {
  /**
   * Released binaries default to production. Every other build needs an
   * explicit `DHW_BASE`, so a run from source never reaches production by
   * accident.
   */
  static layer = (build: { readonly isRelease: boolean }) =>
    Layer.effect(
      this,
      Effect.suspend(() => loadDhwConfig(build))
    );

  static Default = this.layer({ isRelease: isReleaseBuild });
}

export class DhwConfigError extends Data.TaggedError("DhwConfigError")<{
  readonly message: string;
}> {}

const loadDhwConfig = Effect.fn("DhwConfig.load")(function* (build: {
  readonly isRelease: boolean;
}) {
  const path = yield* Path.Path;
  const selectedBaseUrl = yield* Config.option(Config.URL("DHW_BASE")).pipe(
    Effect.mapError(
      () =>
        new DhwConfigError({
          message:
            "DHW_BASE must be an HTTPS origin, or an HTTP localhost origin.",
        })
    )
  );
  const baseUrl = yield* Option.match(selectedBaseUrl, {
    onNone: () =>
      build.isRelease
        ? Effect.succeed(productionOrigin)
        : Effect.fail(
            new DhwConfigError({
              message: `This dhw build has no default Workspace. Set DHW_BASE to the Workspace origin, such as http://localhost:3000. Set DHW_BASE=${productionOrigin.origin} only to work against production on purpose.`,
            })
          ),
    onSome: Effect.succeed,
  });
  const requestHeaders = yield* Config.schema(
    RequestHeaders,
    "DHW_REQUEST_HEADERS"
  ).pipe(
    Config.withDefault({}),
    Effect.mapError(
      () =>
        new DhwConfigError({
          message:
            "DHW_REQUEST_HEADERS must be a JSON object of string header values.",
        })
    )
  );
  const isCi = yield* Config.Boolean("CI").pipe(Config.withDefault(false));
  const stateDirectoryOverride = yield* Config.option(
    Config.NonEmptyString("DHW_STATE_DIR")
  );
  const stateDirectory = yield* Option.match(stateDirectoryOverride, {
    onNone: () =>
      Config.NonEmptyString("HOME").pipe(
        Effect.map((homeDirectory) =>
          path.join(homeDirectory, ".local", "state", "dhw")
        )
      ),
    onSome: (directory) => Effect.succeed(directory),
  });
  const updateChecksDisabled = yield* Config.Boolean(
    "DHW_NO_UPDATE_CHECK"
  ).pipe(Config.withDefault(false));

  yield* validateBaseUrl(baseUrl);
  yield* validateRequestHeaders(requestHeaders);

  for (const value of Object.values(requestHeaders)) {
    rememberProcessSecret(Redacted.value(value));
  }

  return {
    baseUrl,
    requestHeaders,
    isCi,
    stateDirectory,
    updateChecksDisabled,
  };
});

const validateBaseUrl = (baseUrl: URL) => {
  const isLocalHttp =
    baseUrl.protocol === "http:" &&
    (baseUrl.hostname === "localhost" || baseUrl.hostname === "127.0.0.1");
  const isOrigin = baseUrl.pathname === "/" && !baseUrl.search && !baseUrl.hash;

  return isOrigin && (baseUrl.protocol === "https:" || isLocalHttp)
    ? Effect.void
    : Effect.fail(
        new DhwConfigError({
          message:
            "DHW_BASE must be an HTTPS origin, or an HTTP localhost origin.",
        })
      );
};

const validateRequestHeaders = (
  requestHeaders: Readonly<Record<string, Redacted.Redacted<string>>>
) => {
  const managedHeader = Object.keys(requestHeaders).find((name) =>
    managedRequestHeaders.has(name.toLowerCase())
  );

  return managedHeader === undefined
    ? Effect.void
    : Effect.fail(
        new DhwConfigError({
          message: `DHW_REQUEST_HEADERS cannot set the managed ${managedHeader} header.`,
        })
      );
};
